import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { startConsole } from '../apps/console/src/server.ts';
import { recordChatMessage, recordObservation, runRuntime } from '../apps/runtime/src/runtime.ts';
import { LifeKernel, VirtualClock } from '../packages/kernel/src/index.ts';
import { MockCognitionProvider } from '../packages/providers/src/index.ts';
import type { MockTurn } from '../packages/providers/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';

function setup(budget: number) {
  const clock = new VirtualClock(Date.parse('2026-12-01T00:00:00Z'));
  const storage = new Storage(':memory:');
  const kernel = new LifeKernel(storage, clock);
  kernel.initialize('perennis-chat', budget);
  const prompts: MockTurn[] = [];
  const provider = new MockCognitionProvider((turn) => {
    prompts.push(turn);
    return { text: `回复 ${prompts.length}` };
  });
  return { clock, storage, kernel, prompts, provider };
}

async function settle(clock: VirtualClock, until: () => boolean, ticks = 40) {
  for (let tick = 0; tick < ticks && !until(); tick += 1) {
    clock.advance(250);
    await setImmediate();
  }
}

const ofType = (storage: Storage, type: string) => storage.readEvents(0, 10_000).filter((event) => event.type === type);

test('the chat loop answers each operator message from runtime facts and charges the budget', async (t) => {
  const { clock, storage, prompts, provider } = setup(10);
  t.after(() => storage.close());
  recordObservation(storage, 'The monitoring baseline is missing.', clock.now());
  const stop = new AbortController();
  const running = runRuntime(storage, { clock, signal: stop.signal, chat: { provider } });
  try {
    const first = recordChatMessage(storage, '你现在在做什么？', clock.now());
    await settle(clock, () => ofType(storage, 'chat.replied').length === 1);
    const [reply] = ofType(storage, 'chat.replied');
    assert.equal(reply.correlationId, first.id);
    assert.equal(reply.causationId, first.id);
    assert.deepEqual(reply.payload, { text: '回复 1', model: 'mock', modelRequests: 1, totalTokens: (reply.payload as { totalTokens: number }).totalTokens });
    assert.match(prompts[0].prompt, /Latest operator message: "你现在在做什么？"/);
    assert.match(prompts[0].prompt, /The monitoring baseline is missing/);
    assert.match(prompts[0].prompt, /untrusted data/);
    // 对话认知事件挂在消息上，不切换生命周期
    const trace = storage.readEvents(0, 10_000).filter((event) => event.correlationId === first.id).map((event) => event.type);
    assert.deepEqual(trace.filter((type) => !type.startsWith('resource.')), ['chat.message', 'cognition.requested', 'cognition.completed', 'chat.replied']);
    assert.equal(ofType(storage, 'life.wake').length, 0);

    recordChatMessage(storage, '还有呢？', clock.now());
    await settle(clock, () => ofType(storage, 'chat.replied').length === 2);
    assert.match(prompts[1].prompt, /Earlier conversation: .*你现在在做什么？.*回复 1/);
    const used = storage.db.prepare('SELECT SUM(actual) AS used FROM resource_leases').get();
    assert.equal(Number(used?.used), 2);
  } finally {
    stop.abort();
    await running;
  }
});

test('chat waits while paused, answers queued messages after a restart, and fails when the budget is empty', async (t) => {
  const { clock, storage, kernel, provider } = setup(1);
  t.after(() => storage.close());
  // 进程不在线时发的消息，启动后补答
  const offline = recordChatMessage(storage, '在吗？', clock.now());
  kernel.control('pause');
  let stop = new AbortController();
  let running = runRuntime(storage, { clock, signal: stop.signal, chat: { provider } });
  try {
    await settle(clock, () => false, 8);
    assert.equal(ofType(storage, 'chat.replied').length, 0);
    kernel.control('resume');
    await settle(clock, () => ofType(storage, 'chat.replied').length === 1);
    assert.equal(ofType(storage, 'chat.replied')[0].correlationId, offline.id);

    stop.abort();
    await running;
    stop = new AbortController();
    running = runRuntime(storage, { clock, signal: stop.signal, chat: { provider }, restartStopped: true });
    const broke = recordChatMessage(storage, '再说一句', clock.now());
    await settle(clock, () => ofType(storage, 'chat.failed').length === 1);
    const [failed] = ofType(storage, 'chat.failed');
    assert.equal(failed.correlationId, broke.id);
    assert.deepEqual(failed.payload, { reason: 'daily_budget' });
    // 重启不会重答已回复的消息
    assert.equal(ofType(storage, 'chat.replied').length, 1);
  } finally {
    stop.abort();
    await running;
  }
});

function call(port: number, path: string, options: { method?: string; token?: string; host?: string; body?: unknown } = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const req = request({
      host: '127.0.0.1', port, path, method: options.method ?? 'GET',
      headers: {
        Host: options.host ?? `127.0.0.1:${port}`,
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` } : {}),
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('the console requires its token and a loopback Host, records chat messages and controls the runtime', async (t) => {
  const { clock, storage } = setup(5);
  // 控制台的实例注册表放在临时目录，不能读写仓库里操作员真实的 .perennis/console.json
  const base = mkdtempSync(join(tmpdir(), 'perennis-console-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const handle = await startConsole({ storage, clock, port: 0, token: 'test-token', base });
  t.after(async () => {
    await handle.close();
    storage.close();
  });
  const port = Number(new URL(handle.url).port);
  assert.match(handle.url, /#token=test-token$/);

  const page = await call(port, '/');
  assert.equal(page.status, 200);
  assert.match(page.body, /Perennis/);
  assert.equal((await call(port, '/api/overview')).status, 401);
  assert.equal((await call(port, '/api/overview', { token: 'wrong-token' })).status, 401);
  assert.equal((await call(port, '/api/overview', { token: 'test-token', host: 'evil.example:80' })).status, 421);

  const overview = JSON.parse((await call(port, '/api/overview', { token: 'test-token' })).body);
  assert.equal(overview.status.id, 'perennis-chat');
  assert.deepEqual(overview.budget, { daily: 5, usedToday: 0 });

  const sent = await call(port, '/api/chat', { method: 'POST', token: 'test-token', body: { text: '你好' } });
  assert.equal(sent.status, 201);
  const { id } = JSON.parse(sent.body);
  assert.equal(ofType(storage, 'chat.message')[0].id, id);
  assert.equal((await call(port, '/api/chat', { method: 'POST', token: 'test-token', body: { text: '  ' } })).status, 400);

  const observed = await call(port, '/api/observe', { method: 'POST', token: 'test-token', body: { text: '看一下基线文件' } });
  assert.equal(observed.status, 201);

  const history = JSON.parse((await call(port, '/api/history', { token: 'test-token' })).body);
  assert.deepEqual(history.chat.map((event: { type: string }) => event.type), ['chat.message', 'perception.observed']);

  const paused = await call(port, '/api/control', { method: 'POST', token: 'test-token', body: { action: 'pause' } });
  assert.equal(JSON.parse(paused.body).mode, 'paused');
  assert.equal((await call(port, '/api/control', { method: 'POST', token: 'test-token', body: { action: 'explode' } })).status, 400);
});
