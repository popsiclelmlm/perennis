// SDK 预算：运行级父租约、子租约、日上限、模型请求挂在父租约下
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { MockCognitionProvider } from '../packages/providers/src/index.ts';
import { createAgentHost } from '../packages/sdk/src/index.ts';
import type { ToolOutcome } from '../packages/sdk/src/index.ts';
import { policy, probe, query, readEvents, tempDir } from './sdk/support.ts';

const statuses = (outcomes: ToolOutcome[]) => outcomes.map((item) => item.status === 'denied' ? `denied/${item.reason}` : item.status);

test('验收 4：perRun.units = 3、每次预留 1，第 4 次 denied/budget，该运行子租约合计 ≤ 3', async (t) => {
  const database = join(tempDir(t), 'a.sqlite');
  const host = createAgentHost({ database, identity: 'perrun', policy: policy({ budget: { daily: { units: 100 }, perRun: { units: 3 } } }) });
  t.after(() => host.close());
  const tool = probe({ reserve: { units: 1 } });
  host.registerTool(tool);
  await host.start();
  const run = await host.run('perrun', async (ctx) => {
    const outcomes: ToolOutcome[] = [];
    for (let i = 0; i < 4; i += 1) outcomes.push(await ctx.callTool('probe', { n: i }));
    return outcomes;
  });
  assert.equal(run.status, 'completed');
  assert.deepEqual(statuses(run.status === 'completed' ? run.value : []), ['completed', 'completed', 'completed', 'denied/budget']);
  assert.equal(tool.calls, 3);
  const parent = query<{ id: string; reserved: number }>(database, "SELECT id,reserved FROM resource_leases WHERE capability='sdk.run'")[0];
  assert.equal(parent.reserved, 3);
  const children = query<{ total: number }>(database, 'SELECT COALESCE(SUM(COALESCE(actual,reserved)),0) AS total FROM resource_leases WHERE parent_id=?', parent.id)[0];
  assert.ok(children.total <= 3);
  assert.equal(children.total, 3);
  const denied = readEvents(database).filter((event) => event.type === 'action.denied');
  assert.deepEqual(denied.map((event) => event.payload.reason), ['budget']);
});

test('SDK 预算：RunOptions.budget 与策略 perRun 逐维取小', async (t) => {
  const database = join(tempDir(t), 'a.sqlite');
  const host = createAgentHost({
    database, identity: 'min', policy: policy({ budget: { daily: { units: 100 }, perRun: { units: 5, cpuMs: 10 } } }),
  });
  t.after(() => host.close());
  host.registerTool(probe());
  await host.start();
  const run = await host.run('min', async (ctx) => [await ctx.callTool('probe', {}), await ctx.callTool('probe', {}), await ctx.callTool('probe', {})],
    { budget: { units: 2, cpuMs: 50 } });
  assert.deepEqual(statuses(run.status === 'completed' ? run.value : []), ['completed', 'completed', 'denied/budget']);
  const started = readEvents(database).find((event) => event.type === 'run.started')!;
  assert.deepEqual({ units: (started.payload.budget as Record<string, number>).units, cpuMs: (started.payload.budget as Record<string, number>).cpuMs },
    { units: 2, cpuMs: 10 });
});

test('SDK 预算：当日额度用完后新的运行以 aborted/budget 结束，运行体不执行；status 报告当日用量', async (t) => {
  const database = join(tempDir(t), 'a.sqlite');
  const host = createAgentHost({ database, identity: 'daily', policy: policy({ budget: { daily: { units: 2 } } }) });
  t.after(() => host.close());
  host.registerTool(probe());
  await host.start();
  const first = await host.run('first', async (ctx) => [await ctx.callTool('probe', {}), await ctx.callTool('probe', {}), await ctx.callTool('probe', {})]);
  assert.deepEqual(statuses(first.status === 'completed' ? first.value : []), ['completed', 'completed', 'denied/budget']);
  let ran = false;
  const second = await host.run('second', async () => { ran = true; });
  assert.deepEqual([second.status, second.status === 'aborted' && second.reason, ran], ['aborted', 'budget', false]);
  const status = host.status();
  assert.equal(status.budgetToday.used.units, 2);
  assert.deepEqual(status.budgetToday.limit, { units: 2 });
});

test('SDK 预算：并发运行各自的父租约都计入日上限', async (t) => {
  const database = join(tempDir(t), 'a.sqlite');
  const host = createAgentHost({ database, identity: 'concurrent', policy: policy({ budget: { daily: { units: 4 }, perRun: { units: 2 } } }) });
  t.after(() => host.close());
  host.registerTool(probe());
  await host.start();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const bodies = [0, 1, 2].map((index) => host.run(`r${index}`, async (ctx) => {
    await gate;
    return ctx.callTool('probe', {});
  }));
  release();
  const results = await Promise.all(bodies);
  // 前两个运行各占 2 个单位的父租约，第三个运行开始时当日剩余为 0
  assert.deepEqual(results.map((result) => result.status === 'aborted' ? `aborted/${result.reason}` : result.status), ['completed', 'completed', 'aborted/budget']);
});

test('SDK 预算：reason() 的模型请求预留挂在运行父租约下，工具调用走同一套两阶段记录', async (t) => {
  const database = join(tempDir(t), 'a.sqlite');
  const host = createAgentHost({
    database, identity: 'reason', policy: policy({ budget: { daily: { units: 100, modelCalls: 10 }, perRun: { units: 10, modelCalls: 3 } } }),
  });
  t.after(() => host.close());
  const tool = probe();
  host.registerTool(tool);
  await host.start();
  const provider = new MockCognitionProvider(({ turn }) => turn === 0
    ? { toolCalls: [{ name: 'probe', args: { n: 7 } }, { name: 'probe', args: { n: -1 } }] } : { text: 'done' });
  const run = await host.run('reason', (ctx) => ctx.reason({ provider, prompt: 'go', tools: ['probe'] }));
  assert.equal(run.status, 'completed');
  const result = run.status === 'completed' ? run.value : undefined;
  assert.equal(result?.text, 'done');
  assert.equal(result?.modelRequests, 2);
  assert.deepEqual(statuses([...result!.outcomes]), ['completed', 'denied/schema']);
  assert.equal(tool.calls, 1);
  const parent = query<{ id: string }>(database, "SELECT id FROM resource_leases WHERE capability='sdk.run'")[0];
  const children = query<{ capability: string }>(database, 'SELECT capability FROM resource_leases WHERE parent_id=? ORDER BY capability', parent.id);
  assert.deepEqual(children.map((row) => row.capability), ['sdk.model', 'sdk.model', 'tool.probe']);
  assert.equal(query(database, 'SELECT 1 FROM resource_leases WHERE actual IS NULL').length, 0);
  assert.equal(query(database, "SELECT 1 FROM model_dispatches WHERE status='settled'").length, 2);
});

test('SDK 预算：模型调用次数超出运行预算时运行以 aborted/budget 结束', async (t) => {
  const database = join(tempDir(t), 'a.sqlite');
  const host = createAgentHost({
    database, identity: 'modelcap', policy: policy({ budget: { daily: { units: 100 }, perRun: { units: 10, modelCalls: 1 } } }),
  });
  t.after(() => host.close());
  host.registerTool(probe());
  await host.start();
  const provider = new MockCognitionProvider(({ turn }) => turn < 3 ? { toolCalls: [{ name: 'probe', args: {} }] } : { text: 'never' });
  const run = await host.run('modelcap', (ctx) => ctx.reason({ provider, prompt: 'loop', tools: ['probe'] }));
  assert.deepEqual([run.status, run.status === 'aborted' && run.reason], ['aborted', 'budget']);
  assert.equal(query(database, 'SELECT 1 FROM resource_leases WHERE actual IS NULL').length, 0);
  const finished = readEvents(database).find((event) => event.type === 'run.finished')!;
  assert.deepEqual([finished.payload.status, finished.payload.reason], ['aborted', 'budget']);
});

test('SDK 预算：运行在子调用在途时结束，父租约收缩到子租约占用的量，子调用结算后父租约随之结算', async (t) => {
  const database = join(tempDir(t), 'a.sqlite');
  const host = createAgentHost({ database, identity: 'shrink', policy: policy({ budget: { daily: { units: 10 } } }) });
  t.after(() => host.close());
  let release!: () => void;
  let entered!: () => void;
  const inside = new Promise<void>((resolve) => { entered = resolve; });
  host.registerTool(probe({ reserve: { units: 2 } }, () => new Promise((resolve) => {
    entered();
    release = () => resolve({ value: 'done', consumed: { units: 1 } });
  })));
  await host.start();
  const run = host.run('shrink', (ctx) => ctx.callTool('probe', {}));
  await inside;
  host.control('pause');
  assert.equal((await run).status, 'aborted');
  const parent = () => query<{ reserved: number; actual: number | null }>(database, "SELECT reserved,actual FROM resource_leases WHERE capability='sdk.run'")[0];
  // 没设 perRun 时父租约先占当日剩余的 10 个单位；运行结束后只保留在途子调用预留的 2 个
  assert.deepEqual({ ...parent() }, { reserved: 2, actual: null });
  assert.equal(host.status().budgetToday.used.units, 2);
  release();
  await host.close();
  assert.deepEqual({ ...parent() }, { reserved: 2, actual: 1 });
  assert.equal(readEvents(database).filter((event) => event.type === 'resource.shrunk').length, 1);
});
