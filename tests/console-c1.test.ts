import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { agentStatus } from '../packages/agent/src/status.ts';
import { LifeKernel } from '../packages/kernel/src/index.ts';
import { newEvent } from '../packages/protocol/src/index.ts';
import { verifyAuditText } from '../apps/cli/src/audit.ts';
import { fixture } from './console/fixture.ts';

test('C1 隔离运行时、智能体和 SDK 数据，复用命令行状态', async (t) => {
  const f = fixture(t);
  const runtime = f.database('runtime', 'runtime-fixture', 17);
  const agent = f.database('agent', 'agent-fixture');
  f.database('sdk');
  const api = await f.start();
  const add = (id: string, kind: string) => api.json(api.post('/api/instances', { id, kind, name: id, database: `${id}.sqlite` }), 201);
  await add('agent', 'agent');
  await add('sdk', 'sdk');
  assert.deepEqual((await api.json(api.get('/api/instances'))).map(({ id }: { id: string }) => id), ['main', 'agent', 'sdk']);
  const read = (id: string) => api.json(api.get(`/api/i/${id}/overview`));
  const main = await read('main');
  assert.deepEqual(main.status, new LifeKernel(runtime, f.clock).status());
  assert.deepEqual(main.budget, { daily: 17, usedToday: 0 });
  const second = await read('agent');
  assert.deepEqual(second.status, new LifeKernel(agent, f.clock).status());
  assert.deepEqual(second.agent, agentStatus(agent));
  assert.equal((await read('sdk')).status, null);
  assert.equal((await api.get('/api/i/unknown/overview')).status, 404);
  assert.ok(existsSync(join(f.base, '.perennis/console.json')));
});

test('C1 SSE 在 300 毫秒轮询内持续读取各实例的新事件和状态', async (t) => {
  const f = fixture(t);
  const runtime = f.database('runtime', 'runtime-fixture');
  const agent = f.database('agent', 'agent-fixture');
  const api = await f.start();
  await api.json(api.post('/api/instances', { id: 'agent', kind: 'agent', name: '智能体', database: 'agent.sqlite' }), 201);
  const after = agent.readEvents().at(-1)?.seq;
  const response = await api.get(`/api/i/agent/stream?after=${after}`, { signal: AbortSignal.timeout(3_000) });
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
  runtime.append(newEvent('app.fixture.runtime', 'fixture', f.clock.now(), {}));
  const added = newEvent('app.fixture.agent', 'fixture', f.clock.now(), { text: '新事件' });
  agent.append(added);
  let raw = '';
  for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
    raw += chunk;
    if (raw.includes(added.id) && raw.includes('"kind":"status"')) break;
  }
  assert.match(raw, /id: \d+/);
  assert.match(raw, new RegExp(added.id));
  assert.match(raw, /"kind":"status"/);
  assert.doesNotMatch(raw, /fixture\.runtime/);
});

test('C1 网关和隧道探测失败均有告警且不回显探测异常', async (t) => {
  const f = fixture(t);
  const fail = async () => { throw new Error('内部故障详情'); };
  const api = await f.start({ health: { gateway: fail, search: fail, quota: async () => '7 天剩余 40%' } });
  const result = await api.json(api.get('/api/health'));
  assert.deepEqual(result.dependencies.map(({ name, status }: { name: string; status: string }) => [name, status]),
    [['gateway', 'warning'], ['quota', 'ok'], ['search', 'warning'], ['docker', 'unconfigured']]);
  assert.ok(result.disk.totalBytes > 0);
  assert.doesNotMatch(JSON.stringify(result), /内部故障详情/);
});

test('C1 POST 验证令牌、Origin、确认和路径，删除实例只移出列表', async (t) => {
  const f = fixture(t);
  const storage = f.database('runtime', 'runtime-fixture');
  const api = await f.start();
  assert.equal((await api.get('/api/instances', { headers: { Authorization: '' } })).status, 401);
  assert.equal((await api.get('/api/i/main/control', { method: 'POST' })).status, 403);
  assert.equal((await api.post('/api/i/main/control', { action: 'pause' }, { Origin: 'https://fixture.invalid' })).status, 403);
  assert.equal((await api.get('/api/instances/main', { method: 'DELETE' })).status, 405);
  assert.equal((await api.post('/api/i/main/control', { action: 'stop' })).status, 409);
  assert.equal((await api.post('/api/i/main/config', { config: {} })).status, 409);
  assert.equal((await api.post('/api/instances', { action: 'remove', id: 'main' })).status, 409);
  mkdirSync(join(f.base, 'secrets'));
  symlinkSync(join(f.base, 'secrets'), join(f.base, 'shortcut'));
  assert.equal((await api.post('/api/instances', { id: 'hidden', kind: 'sdk', name: '隐藏', database: 'shortcut/hidden.sqlite' })).status, 400);
  await api.json(api.post('/api/instances', { action: 'remove', id: 'main', confirmed: true }));
  assert.deepEqual(await api.json(api.get('/api/instances')), []);
  assert.ok(existsSync(storage.path));
  assert.deepEqual(storage.queryEvents({ type: 'app.console.action' }).events.map((event) => event.payload),
    [{ action: 'instance.remove', instance: 'main', role: 'operator', parameters: { kind: 'runtime' } }]);
});

test('C1 搜索、HTML 时间线和审计导出复用 CLI 格式并移除凭据', async (t) => {
  const f = fixture(t);
  const storage = f.database('runtime', 'runtime-fixture');
  const api = await f.start();
  const event = newEvent('app.fixture.sample', 'fixture', f.clock.now(), { text: '唯一短语', apiKey: 'dummy-private-value' });
  storage.append(event);
  const result = await api.json(api.get(`/api/i/main/events?type=app.&q=${encodeURIComponent('唯一短语')}`));
  assert.equal(result.events[0].id, event.id);
  assert.doesNotMatch(JSON.stringify(result), /dummy-private-value/);
  const timeline = await api.post('/api/i/main/export/timeline');
  assert.match(timeline.headers.get('content-disposition') ?? '', /timeline\.html/);
  assert.match(await timeline.text(), /Perennis timeline/);
  const audit = await api.post('/api/i/main/export/audit');
  const text = await audit.text();
  const head = audit.headers.get('x-audit-head') ?? undefined;
  assert.doesNotMatch(text, /dummy-private-value/);
  assert.match(text, /唯一短语/);
  assert.deepEqual(await api.json(api.post('/api/audit/verify', { text, head })), verifyAuditText(text, { head }));
  assert.equal(verifyAuditText(text, { head }).ok, true);
});

test('Grok 额度探测读网关的结构化接口，只显示剩余百分比，不带账户信息', async (t) => {
  const { createServer } = await import('node:http');
  const { magpieQuotaProbe } = await import('../apps/console/src/health.ts');
  const server = createServer((request, response) => {
    if (request.url !== '/v1/magpie/quotas') { response.statusCode = 404; response.end(); return; }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ data: [
      { provider: 'cursor', account: 'someone@example.invalid', windows: [{ name: 'Weekly', remaining: 10 }] },
      { provider: 'grok', account: 'someone@example.invalid', windows: [{ name: '7 days', remaining: 58, used: 42 }] },
    ] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const detail = await magpieQuotaProbe(`http://127.0.0.1:${port}`)!();
  assert.equal(detail, '7 天剩余 58%');
  assert.doesNotMatch(String(detail), /@/);
  assert.equal(magpieQuotaProbe(undefined), undefined);
  await assert.rejects(magpieQuotaProbe('http://example.invalid')!());
});
