import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { newEvent } from '../packages/protocol/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';
import { fixture, waitFor } from './console/fixture.ts';
import { writeConfig } from './console/agent.ts';

const row = { id: 'agent', kind: 'agent', name: '运维夹具', database: 'agent.sqlite', agentConfig: 'agent.json' };
const endpoint = (resource: string) => `/api/i/agent/${resource}`;

test('C4 以 CLI 后台启动 mock，暂停、恢复、停止、重启，单轮退出并记录 PID 和日志', { timeout: 25_000 }, async (t) => {
  const f = fixture(t);
  const config = writeConfig(f.base);
  const pids = new Set<number>();
  f.cleanup.push(async () => {
    for (const pid of pids) {
      try { process.kill(pid, 'SIGTERM'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    }
    if (pids.size) await new Promise((resolve) => setTimeout(resolve, 100));
  });
  const api = await f.start();
  await api.json(api.post('/api/instances', row), 201);
  const action = (name: string, confirmed = false) => api.post(endpoint('process'), { action: name, confirmed });
  const status = () => api.json(api.get(endpoint('process')));
  const spawn = async (name: string, confirmed = false) => {
    const launched = await api.json(action(name, confirmed));
    pids.add(launched.pid);
    assert.equal(launched.detached, true);
    assert.deepEqual(launched.logs, { out: 'agent.sqlite.out.log', err: 'agent.sqlite.err.log' });
    return launched.pid as number;
  };
  const stop = async (pid: number) => {
    await api.json(action('stop', true));
    await waitFor(status, (value) => value.pid === null && value.status.mode === 'stopped');
    pids.delete(pid);
  };

  assert.equal((await status()).status, null);
  const single = await spawn('once');
  await waitFor(status, (value) => value.pid === null && value.status);
  pids.delete(single);
  const out = await api.json(api.get(endpoint('logs?stream=out&q=reflected')));
  assert.ok(out.lines.some((line: string) => line.includes('reflected')));
  const first = await spawn('start');
  const running = await waitFor(status, (value) => value.status?.runtimeOnline);
  assert.equal(running.pid, first);
  assert.ok(running.launchedAt > 0);
  assert.equal((await action('start')).status, 409);
  assert.equal((await api.json(action('pause'))).mode, 'paused');
  assert.equal((await api.json(action('resume'))).mode, 'running');
  assert.equal((await action('stop')).status, 409);
  await stop(first);
  assert.equal((await action('start')).status, 409);
  assert.equal((await action('restart')).status, 409);
  const restarted = await spawn('restart', true);
  assert.notEqual(first, restarted);
  assert.equal((await waitFor(status, (value) => value.status?.runtimeOnline)).status.mode, 'running');
  await stop(restarted);
  const storage = new Storage(config.database, { readOnly: true });
  try {
    const actions = storage.queryEvents({ type: 'app.console.action' }).events.map(({ payload }) => (payload as { action: string }).action);
    assert.deepEqual(actions, ['process.once', 'process.start', 'process.pause', 'process.resume', 'process.stop', 'process.restart', 'process.stop']);
    assert.equal(storage.queryEvents({ type: 'app.agent.closed' }).events.length, 3);
  } finally { storage.close(); }
});

test('C4 配置要求确认和当前哈希，拒绝非法值和凭据字段，备份后写入', async (t) => {
  const f = fixture(t);
  f.database('agent', 'agent-fixture');
  writeConfig(f.base);
  const configFile = join(f.base, 'agent.json');
  const before = readFileSync(configFile, 'utf8');
  const api = await f.start();
  await api.json(api.post('/api/instances', row), 201);
  const config = await api.json(api.get(endpoint('config')));
  const post = (patch: unknown, confirmed = true) => api.post(endpoint('config'), { sha256: config.sha256, confirmed, config: patch });
  assert.equal(config.config.database, 'agent.sqlite');
  assert.equal(config.editable, true);
  assert.equal((await post({ intervalMs: 1500 }, false)).status, 409);
  assert.equal((await post({ intervalMs: 0 })).status, 400);
  assert.equal((await post({ modelLimits: { maxCalls: -1 } })).status, 400);
  assert.equal((await post({ search: { credentialEnv: 'FIXTURE_SECRET' } })).status, 400);
  assert.equal((await post({ search: { endpoint: 'https://fixture.invalid/?token=private-fixture' } })).status, 400);
  assert.equal(readFileSync(configFile, 'utf8'), before);
  const saved = await api.json(post({ intervalMs: 1500, modelLimits: { maxCalls: 2 } }));
  assert.equal(saved.restartRequired, true);
  assert.equal(readFileSync(join(f.base, saved.backup), 'utf8'), before);
  assert.equal(JSON.parse(readFileSync(configFile, 'utf8')).intervalMs, 1500);
  assert.equal((await post({ intervalMs: 1501 })).status, 409);
});

test('C4 恢复经二次确认，调用 CLI 恢复路径并保留原库', async (t) => {
  const f = fixture(t);
  const storage = f.database('runtime', 'backup-fixture');
  const at = f.clock.now();
  storage.append(newEvent('app.fixture.keep', 'fixture', at, { text: '恢复后仍在' }));
  const api = await f.start();
  const base = '/api/i/main';
  const backup = await api.json(api.post(`${base}/backup`));
  assert.deepEqual((await api.json(api.get(`${base}/backups`))).map(({ id }: { id: string }) => id), [backup.id]);
  assert.equal((await api.post(`${base}/restore`, { backup: backup.id })).status, 409);
  assert.equal(existsSync(join(f.base, '.perennis/console-restores')), false);
  storage.append(newEvent('app.fixture.after_backup', 'fixture', at + 1, { text: '仅留原库' }));
  const restored = await api.json(api.post(`${base}/restore`, { backup: backup.id, confirmed: true }));
  assert.match(restored.database, /^\.perennis\/console-restores\/main\//);
  const copy = new Storage(join(f.base, restored.database), { readOnly: true });
  try {
    assert.equal(copy.queryEvents({ type: 'app.fixture.keep' }).events.length, 1);
    assert.equal(copy.queryEvents({ type: 'app.fixture.after_backup' }).events.length, 0);
    assert.equal(storage.queryEvents({ type: 'app.fixture.after_backup' }).events.length, 1);
    assert.deepEqual(storage.queryEvents({ type: 'app.console.action' }).events.map(({ payload }) => (payload as { action: string }).action),
      ['database.backup', 'database.restore']);
  } finally { copy.close(); }
});

test('C4 假网关和隧道失败会阻止启动，本地隧道处理器需确认并重新探测', async (t) => {
  const f = fixture(t);
  let repairs = 0;
  let probes = 0;
  const check = async () => { probes++; throw new Error('fixture health failure'); };
  const storage = f.database('agent', 'agent-fixture');
  writeConfig(f.base, { network: 'configured', model: {
    mode: 'gateway', endpoint: 'http://127.0.0.1:9', modelId: 'mock-model', profileModule: 'unused.mjs',
  } });
  const api = await f.start({ health: { gateway: check, search: check }, rebuildTunnel: async () => { repairs++; } });
  await api.json(api.post('/api/instances', row), 201);
  const post = (action: string, confirmed = false) => api.post(endpoint('process'), { action, confirmed });
  assert.equal((await post('start')).status, 409);
  assert.equal((await api.json(api.get(endpoint('process')))).pid, null);
  assert.equal((await post('tunnel-rebuild')).status, 409);
  const response = await api.json(post('tunnel-rebuild', true));
  assert.equal(repairs, 1);
  assert.equal(probes, 4);
  assert.ok(response.dependencies.some(({ name, status }: { name: string; status: string }) => name === 'search' && status === 'warning'));
  assert.ok(storage.queryEvents({ type: 'app.console.action' }).events.some(({ payload }) => (payload as { action: string }).action === 'tunnel.rebuild'));
});
