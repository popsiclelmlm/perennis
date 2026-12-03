import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startConsole } from '../apps/console/src/server.ts';
import {
  ConfigError, configWatcher, emptyConfig, parseRuntimeConfig, readConfigState, recordConfigApplied, recordConfigRejected,
  requestConfig, runRuntime,
} from '../apps/runtime/src/runtime.ts';
import type { RuntimeConfig } from '../apps/runtime/src/runtime.ts';
import { LifeKernel, VirtualClock } from '../packages/kernel/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';

function setup(budget = 0) {
  const clock = new VirtualClock(Date.parse('2026-12-01T00:00:00Z'));
  const storage = new Storage(':memory:');
  const kernel = new LifeKernel(storage, clock);
  kernel.initialize('perennis-config', budget);
  return { clock, storage, kernel };
}

function ofType(storage: Storage, type: string) {
  return storage.readEvents(0, 100_000).filter((event) => event.type === type);
}

async function settle(clock: VirtualClock, until: () => boolean, ticks = 80) {
  for (let tick = 0; tick < ticks && !until(); tick += 1) {
    clock.advance(250);
    await setImmediate();
  }
}

function fieldOf(input: unknown): string | undefined {
  try {
    parseRuntimeConfig(input);
    return undefined;
  } catch (error) {
    assert.ok(error instanceof ConfigError, String(error));
    return error.field;
  }
}

test('parseRuntimeConfig fills defaults and rejects unsafe or inconsistent settings field by field', () => {
  assert.deepEqual(parseRuntimeConfig({}), emptyConfig());
  const full = parseRuntimeConfig({
    capabilities: { runtimeStatus: true, sourceSnapshots: true, notes: true },
    notesWorkspace: ' ./ws ',
    feeds: [{ id: 'node-releases', url: 'https://github.com/nodejs/node/releases.atom', pollMinutes: 60 }],
    watch: { workspace: '/tmp/files', files: ['baseline.md', 'docs/a.md'] },
    model: { gateway: 'http://127.0.0.1:3425/', model: 'grok/grok-4.7@500k', profile: null },
    decision: 'cron-15m',
  });
  assert.equal(full.notesWorkspace, './ws');
  assert.equal(full.model.gateway, 'http://127.0.0.1:3425');
  assert.deepEqual(full.feeds[0], { id: 'node-releases', url: 'https://github.com/nodejs/node/releases.atom', pollMinutes: 60 });
  // 空的监控文件列表视为不监控
  assert.equal(parseRuntimeConfig({ watch: { workspace: '/tmp', files: [] } }).watch, null);

  assert.equal(fieldOf({ capabilites: {} }), 'config.capabilites');
  assert.equal(fieldOf({ capabilities: { shell: true } }), 'capabilities.shell');
  assert.equal(fieldOf({ capabilities: { runtimeStatus: 'yes' } }), 'capabilities.runtimeStatus');
  assert.equal(fieldOf({ capabilities: { notes: true } }), 'notesWorkspace');
  assert.equal(fieldOf({ capabilities: { memory: true } }), 'model.profile');
  assert.equal(fieldOf({ capabilities: { skills: true } }), 'model.profile');
  assert.equal(fieldOf({ feeds: [{ id: 'a', url: 'https://example.com/feed' }] }), 'feeds');
  const feeds = (feed: Record<string, unknown>) => ({ capabilities: { sourceSnapshots: true }, feeds: [feed] });
  assert.equal(fieldOf(feeds({ id: 'Bad ID', url: 'https://example.com/feed' })), 'feeds[0].id');
  assert.equal(fieldOf(feeds({ id: 'a', url: 'file:///etc/passwd' })), 'feeds[0].url');
  assert.equal(fieldOf(feeds({ id: 'a', url: 'https://example.com/feed', pollMinutes: 1 })), 'feeds[0].pollMinutes');
  assert.equal(fieldOf({ capabilities: { sourceSnapshots: true }, feeds: [
    { id: 'a', url: 'https://example.com/1' }, { id: 'a', url: 'https://example.com/2' },
  ] }), 'feeds');
  assert.equal(fieldOf({ watch: { workspace: '/tmp', files: ['../etc/passwd'] } }), 'watch.files[0]');
  assert.equal(fieldOf({ watch: { workspace: '/tmp', files: ['/etc/passwd'] } }), 'watch.files[0]');
  assert.equal(fieldOf({ watch: { workspace: '', files: ['a.md'] } }), 'watch.workspace');
  assert.equal(fieldOf({ model: { gateway: 'ftp://host' } }), 'model.gateway');
  assert.equal(fieldOf({ model: { model: 'has space' } }), 'model.model');
  assert.equal(fieldOf({ decision: 'cron-0m' }), 'decision');
});

test('readConfigState tracks applied, pending and rejected requests', () => {
  const { clock, storage } = setup();
  assert.deepEqual(readConfigState(storage), { applied: null, pending: null, rejected: null });

  // 进程离线时提交：待生效
  const offline = requestConfig(storage, { capabilities: { runtimeStatus: true } }, clock.now());
  assert.equal(readConfigState(storage).pending?.seq, offline.seq);

  // 带能力参数启动：启动参数取代之前的请求
  recordConfigApplied(storage, emptyConfig(), 'start', null, clock.now());
  assert.equal(readConfigState(storage).pending, null);

  // 新请求被拒绝：不再待生效，并报告原因
  const bad = requestConfig(storage, { decision: 'perennis' }, clock.now());
  recordConfigRejected(storage, bad.seq, new Error('boom'), clock.now());
  const rejected = readConfigState(storage);
  assert.equal(rejected.pending, null);
  assert.deepEqual([rejected.rejected?.requestSeq, rejected.rejected?.error], [bad.seq, 'boom']);

  // 生效配置来自请求 A，而 A 之后、生效之前又来了 B：B 仍待生效
  const first = requestConfig(storage, { capabilities: { runtimeStatus: true } }, clock.now());
  const second = requestConfig(storage, { capabilities: { runtimeStatus: false } }, clock.now());
  recordConfigApplied(storage, first.config, 'request', first.seq, clock.now());
  const state = readConfigState(storage);
  assert.equal(state.applied?.origin, 'request');
  assert.equal(state.pending?.seq, second.seq);
  assert.throws(() => requestConfig(storage, { feeds: 'x' }, clock.now()), ConfigError);
});

test('setDailyBudget takes effect immediately without changing the state version', () => {
  const { storage, kernel } = setup(5);
  const before = kernel.status();
  const after = kernel.setDailyBudget(1_000_000);
  assert.equal(after.dailyBudget, 1_000_000);
  assert.equal(after.version, before.version);
  assert.deepEqual(ofType(storage, 'life.budget_changed').map((event) => event.payload), [{ from: 5, to: 1_000_000 }]);
  kernel.setDailyBudget(1_000_000);
  assert.equal(ofType(storage, 'life.budget_changed').length, 1);
  assert.throws(() => kernel.setDailyBudget(-1), RangeError);
  assert.throws(() => kernel.setDailyBudget(1.5), RangeError);
});

test('the config watcher rejects configs that fail to build and waits for the current wake before switching', async () => {
  const { clock, storage } = setup();
  const controller = new AbortController();
  let busy = true;
  const accepted: { config: RuntimeConfig; seq: number }[] = [];
  const watcher = configWatcher({
    afterSeq: 0,
    validate: (config) => { if (config.decision === 'perennis') throw new Error('cannot build'); },
    isBusy: () => busy,
    onAccept: (config, seq) => accepted.push({ config, seq }),
  });
  const running = watcher.run({ storage, clock, sessionId: 'session', signal: controller.signal });

  const bad = requestConfig(storage, { decision: 'perennis' }, clock.now());
  await settle(clock, () => ofType(storage, 'config.rejected').length > 0);
  assert.equal(ofType(storage, 'config.rejected')[0].payload && (ofType(storage, 'config.rejected')[0].payload as { requestSeq: number }).requestSeq, bad.seq);

  const good = requestConfig(storage, { decision: 'cron-15m' }, clock.now());
  await settle(clock, () => false, 10);
  assert.equal(accepted.length, 0, 'switched while a wake was still running');
  // 等待期间来了更新的请求：以最新的为准
  const newer = requestConfig(storage, { decision: 'cron-60m' }, clock.now());
  busy = false;
  await settle(clock, () => accepted.length > 0);
  await running;
  assert.deepEqual(accepted.map((entry) => [entry.seq, entry.config.decision]), [[newer.seq, 'cron-60m']]);
  assert.ok(good.seq < newer.seq);
  controller.abort();
});

test('a reload ends the run by releasing the lease instead of recording a stop', async () => {
  const { clock, storage, kernel } = setup();
  const reload = new AbortController();
  const running = runRuntime(storage, { clock, reload: reload.signal });
  await settle(clock, () => kernel.status().runtimeOnline);
  assert.equal(kernel.status().runtimeOnline, true);
  reload.abort();
  await running;
  const status = kernel.status();
  assert.equal(status.mode, 'running');
  assert.equal(status.runtimeOnline, false);
  assert.equal(ofType(storage, 'life.shutdown').length, 0);
  assert.equal(ofType(storage, 'life.session_released').length, 1);
  // 随即可以按新配置重新运行，不需要 --restart-stopped
  const stop = new AbortController();
  const again = runRuntime(storage, { clock, signal: stop.signal });
  await settle(clock, () => kernel.status().runtimeOnline);
  assert.equal(kernel.status().runtimeOnline, true);
  stop.abort();
  await again;
  assert.equal(kernel.status().mode, 'stopped');
});

test('the console requests configs, changes the budget and reports live status', async (t) => {
  const { clock, storage, kernel } = setup(0);
  // 控制台的实例注册表放在临时目录，不能读写仓库里操作员真实的 .perennis/console.json
  const base = mkdtempSync(join(tmpdir(), 'perennis-console-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const handle = await startConsole({ storage, clock, port: 0, token: 'test-token', base });
  t.after(async () => {
    await handle.close();
    storage.close();
  });
  const port = Number(new URL(handle.url).port);
  const call = (path: string, body?: unknown) => new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const req = request({
      host: '127.0.0.1', port, path, method: text ? 'POST' : 'GET',
      headers: { Host: `127.0.0.1:${port}`, Authorization: 'Bearer test-token', ...(text ? { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` } : {}) },
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: data.startsWith('{') ? JSON.parse(data) : { text: data } }));
    });
    req.on('error', reject);
    req.end(text);
  });

  const asset = await call('/panels.js');
  assert.equal(asset.status, 200);
  assert.match(String(asset.json.text), /setupConfig/);

  const invalid = await call('/api/config', { confirmed: true, config: { capabilities: { notes: true } } });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.field, 'notesWorkspace');
  assert.equal(ofType(storage, 'config.requested').length, 0);

  const saved = await call('/api/config', { confirmed: true, config: { capabilities: { runtimeStatus: true }, decision: 'cron-15m' } });
  assert.equal(saved.status, 201);
  assert.equal(ofType(storage, 'config.requested')[0].seq, saved.json.seq);

  assert.equal((await call('/api/budget', { units: -1 })).status, 400);
  assert.equal((await call('/api/budget', { units: 'many' })).status, 400);
  const budget = await call('/api/budget', { units: 1_000_000, confirmed: true });
  assert.equal(budget.status, 200);
  assert.equal(kernel.status().dailyBudget, 1_000_000);

  storage.append({ ...(await import('../packages/protocol/src/index.ts')).newEvent('sensor.failed', 'feed.sensor', clock.now(),
    { feed: 'node-releases', error: 'HTTP 503' }) });
  const overview = (await call('/api/overview')).json as {
    config: { pending: { seq: number } | null }; budget: { daily: number };
    health: { online: boolean; failures: { text: string }[]; failuresLastHour: number };
    activity: { queue: { ready: number }; current: unknown }; usage: { hours: unknown[] };
  };
  assert.equal(overview.config.pending?.seq, saved.json.seq);
  assert.equal(overview.budget.daily, 1_000_000);
  assert.equal(overview.health.online, false);
  assert.equal(overview.health.failuresLastHour, 1);
  assert.match(overview.health.failures[0].text, /node-releases.*HTTP 503/);
  assert.equal(overview.activity.current, null);
  assert.equal(overview.usage.hours.length, 24);
});

const cli = fileURLToPath(new URL('../apps/cli/src/main.ts', import.meta.url));
const nodeArgs = ['--disable-warning=ExperimentalWarning', cli];

test('start hot-reloads a requested config in the same process and a plain start resumes the stored one', { timeout: 30_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'perennis-config-'));
  const db = join(directory, 'runtime.sqlite');
  const files = join(directory, 'files');
  mkdirSync(files);
  writeFileSync(join(files, 'baseline.md'), 'v=1\n');
  const children = new Set<ChildProcess>();
  const start = async (...args: string[]) => {
    const child = spawn(process.execPath, [...nodeArgs, 'start', '--db', db, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    const [output] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(6_000) });
    assert.match(String(output), /"runtimeOnline":true/);
    return child;
  };
  const init = spawnSync(process.execPath, [...nodeArgs, 'init', '--id', 'perennis-hot', '--db', db], { encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const storage = new Storage(db);
  const applied = () => ofType(storage, 'config.applied').map((event) => event.payload as unknown as { origin: string; requestSeq: number | null; config: RuntimeConfig });
  const waitFor = async (until: () => boolean, message: string) => {
    const deadline = Date.now() + 10_000;
    while (!until()) {
      assert.ok(Date.now() < deadline, message);
      await setTimeout(100);
    }
  };
  try {
    const child = await start('--allow-runtime-status');
    assert.equal(applied()[0].origin, 'start');
    assert.equal(applied()[0].config.capabilities.runtimeStatus, true);

    const request = requestConfig(storage, { capabilities: { runtimeStatus: false }, watch: { workspace: files, files: ['baseline.md'] } }, Date.now());
    await waitFor(() => applied().length === 2, 'the runtime did not apply the requested config');
    assert.deepEqual([applied()[1].origin, applied()[1].requestSeq], ['request', request.seq]);
    assert.equal(child.exitCode, null, 'the runtime process exited instead of reloading');
    await waitFor(() => new LifeKernel(storage, new VirtualClock(Date.now())).status().runtimeOnline, 'the runtime did not come back online');
    assert.equal(ofType(storage, 'life.shutdown').length, 0);
    // 新配置里的监控文件已经生效
    writeFileSync(join(files, 'baseline.md'), 'v=2\n');
    await waitFor(() => ofType(storage, 'perception.observed').some((event) => (event.payload as { type?: string }).type === 'file.changed'),
      'the watched file from the new config was not observed');

    // 构建失败的配置被拒绝，进程沿用原配置
    const broken = requestConfig(storage, { watch: { workspace: join(directory, 'missing'), files: ['a.md'] } }, Date.now());
    await waitFor(() => readConfigState(storage).rejected?.requestSeq === broken.seq, 'the broken config was not rejected');
    assert.equal(applied().length, 2);

    const stopped = once(child, 'exit');
    child.kill('SIGTERM');
    assert.deepEqual(await stopped, [0, null]);

    // 离线时提交，下次不带能力参数启动时生效
    const offline = requestConfig(storage, { capabilities: { runtimeStatus: true }, decision: 'cron-15m' }, Date.now());
    const resumed = await start('--restart-stopped');
    assert.deepEqual([applied().at(-1)?.origin, applied().at(-1)?.requestSeq, applied().at(-1)?.config.decision], ['request', offline.seq, 'cron-15m']);
    const exited = once(resumed, 'exit');
    resumed.kill('SIGTERM');
    await exited;
    // 再次不带参数启动：沿用上次生效的配置
    const again = await start('--restart-stopped');
    assert.deepEqual([applied().at(-1)?.origin, applied().at(-1)?.config.decision], ['stored', 'cron-15m']);
    const done = once(again, 'exit');
    again.kill('SIGTERM');
    await done;
  } finally {
    await Promise.all([...children].filter((child) => child.exitCode === null && child.signalCode === null)
      .map(async (child) => {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }));
    storage.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
