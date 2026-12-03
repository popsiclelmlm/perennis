import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runRuntime } from '../apps/runtime/src/runtime.ts';
import { LifeKernel, VirtualClock } from '../packages/kernel/src/index.ts';
import { seededIdSource, useIdSource } from '../packages/protocol/src/index.ts';
import {
  CassetteMissError, cassetteFetch, MockCognitionProvider, PiCognitionProvider,
} from '../packages/providers/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';

const baseUrl = 'http://127.0.0.1:3425';
const toolName = 'read_runtime_status';

function sse(delta: object, finishReason: 'tool_calls' | 'stop', usage?: object) {
  const chunk = {
    id: 'chatcmpl-fixture',
    model: 'fixture-model',
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

/** 脚本化的“网关”：第一次请求调用状态工具，拿到结果后回复身份 ID */
const gateway: typeof fetch = async (_input, init) => {
  const request = JSON.parse(String(init?.body));
  const toolResult = request.messages.findLast((message: { role: string }) => message.role === 'tool');
  const usage = { prompt_tokens: 120, completion_tokens: 8, total_tokens: 128 };
  if (toolResult) return sse({ content: JSON.parse(toolResult.content).id }, 'stop', usage);
  return sse({ tool_calls: [{
    index: 0, id: `call_${toolName}`, type: 'function', function: { name: toolName, arguments: '{}' },
  }] }, 'tool_calls', usage);
};

async function reasonOnce(fetchImpl: typeof fetch) {
  const restore = useIdSource(seededIdSource('providers-test'));
  const clock = new VirtualClock();
  const storage = new Storage(':memory:');
  try {
    new LifeKernel(storage, clock).initialize('perennis-cassette', 4);
    const provider = new PiCognitionProvider({ gatewayUrl: baseUrl, modelId: 'fixture-model', fetch: fetchImpl });
    let text = '';
    let error: string | undefined;
    try {
      await runRuntime(storage, { clock, cognition: {
        provider, prompt: 'Read runtime status.', allowRuntimeStatus: true,
        onResult: (result) => { text = result.text; },
      } });
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
    }
    const usage = storage.db.prepare('SELECT model, request_index, input_tokens, output_tokens FROM usage_ledger ORDER BY request_index').all();
    return { text, error, events: storage.readEvents(0, 1_000), usage };
  } finally {
    storage.close();
    restore();
  }
}

test('a recorded cassette replays the same run without touching the network', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-cassette-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const recorded = await reasonOnce(cassetteFetch({ dir, mode: 'record', inner: gateway }));
  assert.equal(recorded.text, 'perennis-cassette');
  // 每个请求一份响应录制，外加一份按顺序记下全部尝试的日志
  assert.equal(readdirSync(dir).filter((name) => !name.endsWith('.attempts.json')).length, 2);
  assert.equal(readdirSync(dir).filter((name) => name.endsWith('.attempts.json')).length, 2);

  const offline: typeof fetch = async () => assert.fail('replay must not reach the network');
  const replayed = await reasonOnce(cassetteFetch({ dir, mode: 'replay', inner: offline }));
  assert.equal(replayed.text, recorded.text);
  // 种子 ID + 虚拟时钟：事件序列（含 ID 与时间戳）完全一致
  assert.deepEqual(replayed.events, recorded.events);
  assert.deepEqual(replayed.usage, recorded.usage);
  assert.deepEqual(recorded.usage.map((row) => [row.request_index, row.input_tokens, row.output_tokens]), [[0, 120, 8], [1, 120, 8]]);
});

test('cassette replay misses are explicit, failures are not recorded, and secrets stay off disk', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-cassette-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const body = JSON.stringify({ model: 'fixture-model', messages: [{ role: 'user', content: 'hi' }] });
  const init = { method: 'POST', body, headers: { Authorization: 'Bearer secret-gateway-key' } };

  const replay = cassetteFetch({ dir, mode: 'replay', inner: async () => assert.fail('no network in replay') });
  await assert.rejects(replay(`${baseUrl}/v1/chat/completions`, init), CassetteMissError);

  let calls = 0;
  const flaky = cassetteFetch({ dir, mode: 'replay-or-record', inner: async () => {
    calls += 1;
    return calls === 1 ? new Response('busy', { status: 503 }) : new Response('{"ok":true}', { status: 200 });
  } });
  assert.equal((await flaky(`${baseUrl}/v1/chat/completions`, init)).status, 503);
  assert.equal(readdirSync(dir).length, 0);
  assert.equal(await (await flaky(`${baseUrl}/v1/chat/completions`, init)).text(), '{"ok":true}');
  assert.equal(await (await flaky(`${baseUrl}/v1/chat/completions`, init)).text(), '{"ok":true}');
  assert.equal(calls, 2);

  // 键只看路径和规范化后的请求体：换主机、调整字段顺序仍命中
  const reordered = JSON.stringify({ messages: [{ content: 'hi', role: 'user' }], model: 'fixture-model' });
  const hit = await replay('http://10.0.0.8:9999/v1/chat/completions', { method: 'POST', body: reordered });
  assert.equal(await hit.text(), '{"ok":true}');

  const [file] = readdirSync(dir);
  assert.doesNotMatch(readFileSync(join(dir, file), 'utf8'), /secret-gateway-key/);
});

test('cassettes match requests by ID position and map recorded IDs back to the current request', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-cassette-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const recordedId = '11111111-1111-4111-8111-111111111111';
  const currentId = '22222222-2222-4222-8222-222222222222';
  const body = (id: string) => JSON.stringify({ messages: [{ role: 'user', content: `Observation ${id}` }] });
  const record = cassetteFetch({ dir, mode: 'record', inner: async () =>
    new Response(JSON.stringify({ tool: 'read_source_snapshot', observationId: recordedId, call: 'call-33333333-3333-4333-8333-333333333333' }), { status: 200 }) });
  await record(`${baseUrl}/v1/chat/completions`, { method: 'POST', body: body(recordedId) });

  const replay = cassetteFetch({ dir, mode: 'replay', inner: async () => assert.fail('no network in replay') });
  const replayed = await (await replay(`${baseUrl}/v1/chat/completions`, { method: 'POST', body: body(currentId) })).json();
  // 请求中出现过的 ID 换成本次的值；只在响应中出现的 ID（如模型生成的调用 ID）原样保留
  assert.deepEqual(replayed, { tool: 'read_source_snapshot', observationId: currentId, call: 'call-33333333-3333-4333-8333-333333333333' });
  await assert.rejects(replay(`${baseUrl}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ messages: [] }) }), CassetteMissError);
});

test('the mock provider honors tool permissions, budget charging, and usage reporting', async (t) => {
  const clock = new VirtualClock();
  const storage = new Storage(':memory:');
  t.after(() => storage.close());
  new LifeKernel(storage, clock).initialize('perennis-mock', 4);
  const provider = new MockCognitionProvider(({ turn, outcomes }) => {
    if (turn === 0) return { toolCalls: [{ name: toolName, args: {} }] };
    return { text: outcomes[0].error ? 'DENIED' : String((outcomes[0].result as { id: string }).id) };
  });

  const results: string[] = [];
  for (const allowRuntimeStatus of [true, false]) {
    await runRuntime(storage, { clock, cognition: {
      provider, prompt: 'Read runtime status.', allowRuntimeStatus,
      onResult: (result) => { results.push(result.text); },
    } });
  }
  assert.deepEqual(results, ['perennis-mock', 'DENIED']);
  const events = storage.readEvents(0, 1_000);
  assert.equal(events.filter((event) => event.type === 'action.completed').length, 1);
  assert.equal(events.filter((event) => event.type === 'action.denied').length, 1);
  assert.equal(events.filter((event) => event.type === 'resource.settled').length, 4);
  assert.equal(storage.db.prepare('SELECT COUNT(*) AS count FROM usage_ledger').get()?.count, 4);
});

test('the usage command totals tokens per UTC day and prices known models', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'runtime.sqlite');
  const storage = new Storage(db, { create: true });
  const day = Date.parse('2026-12-01T10:00:00Z');
  storage.recordUsage({ at: day, model: 'priced', usage: [
    { inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 200_000 },
    { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
  ] });
  storage.recordUsage({ at: day + 86_400_000, model: 'unpriced', usage: [{ inputTokens: 10, outputTokens: 2, cacheReadTokens: 0 }] });
  storage.close();
  const prices = join(dir, 'models.json');
  writeFileSync(prices, JSON.stringify({ priced: { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.5 }, unpriced: null }));

  const cli = fileURLToPath(new URL('../apps/cli/src/main.ts', import.meta.url));
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'usage', '--db', db, '--prices', prices, ...args],
      { encoding: 'utf8', timeout: 4_000 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };

  const all = run();
  assert.equal(all.rows.length, 2);
  assert.deepEqual(all.rows[0], {
    day: '2026-12-01', model: 'priced', requests: 2, input_tokens: 1_000_000, output_tokens: 500_000,
    cache_read_tokens: 200_000, cost_usd: 7.1,
  });
  assert.equal(all.rows[1].cost_usd, null);
  assert.equal(all.totalCostUsd, 7.1);
  assert.equal(all.unpricedRequests, 1);
  assert.equal(run('--from', '2026-12-02').rows.length, 1);
  assert.equal(run('--to', '2026-12-01').rows.length, 1);
});

test('record mode logs failed attempts in order and strict replay reproduces them without the network', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-cassette-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const body = JSON.stringify({ model: 'fixture-model', messages: [{ role: 'user', content: 'hi' }] });
  const url = `${baseUrl}/v1/chat/completions`;
  const init = { method: 'POST', body };
  // 同一请求体依次遇到：503、传输错误、读响应体时断流、成功
  let calls = 0;
  const record = cassetteFetch({ dir, mode: 'record', inner: async () => {
    calls += 1;
    if (calls === 1) return new Response('busy', { status: 503 });
    if (calls === 2) throw Object.assign(new Error('socket hang up'), { name: 'TypeError' });
    if (calls === 3) {
      return new Response(new ReadableStream({ start: (controller) => controller.error(new Error('stream reset')) }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return new Response('{"ok":true}', { status: 200 });
  } });
  assert.equal((await record(url, init)).status, 503);
  await assert.rejects(record(url, init), /socket hang up/);
  await assert.rejects(record(url, init), /stream reset/);
  assert.equal(await (await record(url, init)).text(), '{"ok":true}');

  const replay = cassetteFetch({ dir, mode: 'replay', inner: async () => assert.fail('no network in strict replay') });
  const first = await replay(url, init);
  assert.deepEqual([first.status, await first.text()], [503, 'busy']);
  await assert.rejects(replay(url, init), (error: Error) => error.name === 'TypeError' && /socket hang up/.test(error.message));
  const third = await replay(url, init);
  assert.equal(third.status, 200);
  await assert.rejects(third.text(), /stream reset/);
  assert.equal(await (await replay(url, init)).text(), '{"ok":true}');
  // 原始运行只发了 4 次：第 5 次属于回放多出来的请求，明确报未命中
  await assert.rejects(replay(url, init), CassetteMissError);
});

test('a provider run with a gateway failure replays strictly to the same events', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-cassette-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let calls = 0;
  const flaky: typeof fetch = async (input, init) => {
    calls += 1;
    return calls === 2 ? new Response('upstream timeout', { status: 504 }) : gateway(input, init);
  };
  const recorded = await reasonOnce(cassetteFetch({ dir, mode: 'record', inner: flaky }));
  const replayed = await reasonOnce(cassetteFetch({ dir, mode: 'replay', inner: async () => assert.fail('no network') }));
  // 进程指标来自真实进程，比较时去掉
  const strip = (events: typeof recorded.events) => events.map((event) => event.source === 'system' ? { ...event, payload: null } : event);
  assert.match(recorded.error ?? '', /gateway_http_504/);
  assert.equal(replayed.error, recorded.error);
  assert.ok(recorded.events.some((event) => event.type === 'cognition.failed'));
  assert.deepEqual(strip(replayed.events), strip(recorded.events));
  assert.deepEqual(replayed.usage, recorded.usage);
});

test('PiCognitionProvider 的 timeoutMs：可放宽或收紧单次推理时限，超时报可重试的 gateway_timeout', async () => {
  assert.throws(() => new PiCognitionProvider({ gatewayUrl: baseUrl, modelId: 'fixture-model', timeoutMs: 10 }), RangeError);
  const hanging: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
  });
  const provider = new PiCognitionProvider({ gatewayUrl: baseUrl, modelId: 'fixture-model', fetch: hanging, timeoutMs: 1_000 });
  const started = Date.now();
  await assert.rejects(provider.reason({
    prompt: 'Hello', tools: [], signal: new AbortController().signal, beforeModelRequest: () => undefined, checkTool: () => undefined,
  }), (error: unknown) => (error as { code?: string }).code === 'gateway_timeout');
  assert.ok(Date.now() - started < 10_000);
});
