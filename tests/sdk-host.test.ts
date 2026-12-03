// SDK 宿主：身份与租约、工具注册规则、pause / resume / stop、close、运行到期、自定义审计事件
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { VirtualClock } from '../packages/kernel/src/index.ts';
import { createAgentHost } from '../packages/sdk/src/index.ts';
import type { RunResult, ToolOutcome } from '../packages/sdk/src/index.ts';
import { drive, policy, probe, query, readEvents, tempDir, typesOf } from './sdk/support.ts';

test('SDK 宿主：首次打开初始化身份；身份不符、非法身份、心跳不短于租约都报错；同一库同时只能有一个宿主', async (t) => {
  const database = join(tempDir(t), 'a.sqlite');
  assert.throws(() => createAgentHost({ database, identity: 'bad id', policy: policy() }), /Invalid identity/);
  assert.throws(() => createAgentHost({ database, identity: 'x', policy: policy(), timing: { heartbeatMs: 5_000, leaseMs: 5_000 } }), /shorter/);
  const first = createAgentHost({ database, identity: 'alpha', policy: policy() });
  t.after(() => first.close());
  assert.equal(first.status().identity, 'alpha');
  assert.throws(() => createAgentHost({ database, identity: 'beta', policy: policy() }), /belongs to identity alpha/);
  const status = await first.start();
  assert.deepEqual([status.online, status.mode, status.lifecycle], [true, 'running', 'IDLE']);
  const second = createAgentHost({ database, identity: 'alpha', policy: policy() });
  await assert.rejects(second.start(), /already owns this database/);
  await second.close();
});

test('SDK 宿主：工具名、重复注册、不支持的 schema 关键字、start 之后注册都被拒绝', async (t) => {
  const host = createAgentHost({ database: join(tempDir(t), 'a.sqlite'), identity: 'register', policy: policy() });
  t.after(() => host.close());
  assert.throws(() => host.registerTool(probe({ name: 'Bad Name' })), /Invalid tool name/);
  assert.throws(() => host.registerTool(probe({ risk: 'root' as never })), /risk level/);
  assert.throws(() => host.registerTool(probe({
    parameters: { type: 'object', properties: { path: { type: 'string', format: 'uri' } } },
  })), /Unsupported JSON Schema keyword format/);
  assert.throws(() => host.registerTool(probe({
    parameters: { type: 'object', properties: {}, oneOf: [] } as never,
  })), /Unsupported JSON Schema keyword oneOf/);
  host.registerTool(probe());
  assert.throws(() => host.registerTool(probe()), /already registered/);
  await host.start();
  assert.throws(() => host.registerTool(probe({ name: 'late' })), /before start/);
});

test('SDK 宿主：stop 之后重启需要 restartStopped；control 不需要先 start', async (t) => {
  const database = join(tempDir(t), 'a.sqlite');
  const host = createAgentHost({ database, identity: 'restart', policy: policy() });
  await host.start();
  await host.close();
  const operator = createAgentHost({ database, identity: 'restart', policy: policy() });
  assert.equal(operator.control('stop').mode, 'stopped');
  await operator.close();
  const again = createAgentHost({ database, identity: 'restart', policy: policy() });
  await assert.rejects(again.start(), /stopped/);
  await again.close();
  const restarted = createAgentHost({ database, identity: 'restart', policy: policy(), restartStopped: true });
  t.after(() => restarted.close());
  assert.equal((await restarted.start()).mode, 'running');
});

test('SDK 宿主：pause 立即中止在途运行（aborted/paused），暂停期间新运行被拒，resume 后恢复', async (t) => {
  const database = join(tempDir(t), 'a.sqlite');
  const host = createAgentHost({ database, identity: 'pause', policy: policy() });
  t.after(() => host.close());
  let entered!: () => void;
  const inside = new Promise<void>((resolve) => { entered = resolve; });
  host.registerTool(probe({}, (_args, ctx) => new Promise((resolve) => {
    entered();
    ctx.signal.addEventListener('abort', () => resolve({ value: 'interrupted' }));
  })));
  await host.start();
  const running = host.run('pause', (ctx) => ctx.callTool('probe', {}));
  await inside;
  host.control('pause');
  const result = await running;
  assert.deepEqual([result.status, result.status === 'aborted' && result.reason], ['aborted', 'paused']);
  const paused = await host.run('while-paused', async () => 'never');
  assert.deepEqual([paused.status, paused.status === 'aborted' && paused.reason], ['aborted', 'paused']);
  host.control('resume');
  const resumed = await host.run('after', async () => 'ok');
  assert.deepEqual(resumed.status === 'completed' && resumed.value, 'ok', JSON.stringify(resumed));
  await host.close();
  // 在途工具的结果在中止后仍然落库；所有租约都已结算
  const events = readEvents(database);
  assert.equal(events.filter((event) => event.type === 'action.failed' || event.type === 'action.completed').length, 1);
  assert.equal(query(database, 'SELECT 1 FROM resource_leases WHERE actual IS NULL').length, 0);
});

test('SDK 宿主：运行体无视 signal 时，运行仍在中止时结束，之后它发起的调用都被拒绝且没有新的 action.intended', async (t) => {
  const database = join(tempDir(t), 'a.sqlite');
  const host = createAgentHost({ database, identity: 'stubborn', policy: policy() });
  t.after(() => host.close());
  const tool = probe();
  host.registerTool(tool);
  await host.start();
  let resumeBody!: () => void;
  const hold = new Promise<void>((resolve) => { resumeBody = resolve; });
  let late: ToolOutcome | undefined;
  const result = host.run('stubborn', async (ctx) => {
    await ctx.callTool('probe', {});
    await hold;
    late = await ctx.callTool('probe', {});
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  host.control('pause');
  const finished = await result;
  assert.equal(finished.status, 'aborted');
  resumeBody();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(late && late.status === 'denied' && late.reason, 'not_running');
  assert.equal(tool.calls, 1);
  const types = typesOf(database);
  assert.ok(types.lastIndexOf('action.intended') < types.indexOf('life.paused'));
});

test('SDK 宿主：maxDurationMs 到期以 aborted/timeout 结束', async (t) => {
  const database = join(tempDir(t), 'a.sqlite');
  const clock = new VirtualClock(Date.UTC(2026, 11, 1));
  const host = createAgentHost({ database, identity: 'deadline', clock, timing: { heartbeatMs: 100, leaseMs: 1_000 }, policy: policy() });
  t.after(() => host.close());
  await host.start();
  let result: RunResult<void> | undefined;
  const run = host.run('deadline', (ctx) => new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve())),
    { maxDurationMs: 1_000 }).then((value) => { result = value; });
  await drive(clock, () => result !== undefined);
  await run;
  assert.deepEqual(result && result.status === 'aborted' && result.reason, 'timeout');
});

test('SDK 宿主：close 中止在途运行、等工具结果落库、释放租约；record 只接受 app.* 事件', async (t) => {
  const database = join(tempDir(t), 'a.sqlite');
  const host = createAgentHost({ database, identity: 'close', policy: policy() });
  host.registerTool(probe({}, async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { value: 'slow' };
  }));
  await host.start();
  let eventId = '';
  const run = host.run('close', async (ctx) => {
    assert.throws(() => ctx.record('life.fake' as never, {}), /app\.\*/);
    eventId = ctx.record('app.note', { text: 'hello' });
    return ctx.callTool('probe', {});
  }, { correlationId: 'corr-close' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  await host.close();
  const result = await run;
  assert.deepEqual([result.status, result.status === 'aborted' && result.reason], ['aborted', 'lease_lost']);
  const events = readEvents(database);
  const note = events.find((event) => event.id === eventId)!;
  assert.deepEqual([note.type, note.correlation_id, note.payload.text], ['app.note', 'corr-close', 'hello']);
  assert.equal(events.filter((event) => event.type === 'action.completed').length, 1);
  assert.equal(events.at(-1)?.type === 'life.checkpoint' ? events.at(-2)?.type : events.at(-1)?.type, 'life.session_released');
  assert.equal(query(database, 'SELECT 1 FROM resource_leases WHERE actual IS NULL').length, 0);
  assert.equal(query(database, 'SELECT session_id FROM runtime_state')[0].session_id, null);
});
