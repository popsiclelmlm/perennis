// SDK 两阶段行动：授权拒绝、schema、频率、intended 先于执行提交、失败与超时
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { VirtualClock } from '../packages/kernel/src/index.ts';
import { createAgentHost } from '../packages/sdk/src/index.ts';
import type { ToolOutcome } from '../packages/sdk/src/index.ts';
import { drive, policy, probe, query, readEvents, tempDir } from './sdk/support.ts';

const unwrap = <T>(result: { status: string; value?: T }): T => {
  assert.equal(result.status, 'completed', JSON.stringify(result));
  return result.value as T;
};

test('验收 3：策略未列出的工具返回 denied/policy，execute 调用 0 次，恰好一条 action.denied', async (t) => {
  const database = join(tempDir(t), 'a.sqlite');
  const host = createAgentHost({ database, identity: 'deny', policy: policy({ tools: {} }) });
  t.after(() => host.close());
  const tool = probe();
  host.registerTool(tool);
  await host.start();
  const outcome = unwrap<ToolOutcome>(await host.run('deny', (ctx) => ctx.callTool('probe', { n: 1 })));
  assert.equal(outcome.status, 'denied');
  assert.equal(outcome.status === 'denied' && outcome.reason, 'policy');
  assert.equal(tool.calls, 0);
  const events = readEvents(database);
  assert.equal(events.filter((event) => event.type === 'action.denied').length, 1);
  assert.equal(events.filter((event) => event.type === 'action.intended').length, 0);
  assert.equal(query(database, 'SELECT 1 FROM resource_leases WHERE capability=?', 'tool.probe').length, 0);
});

test('SDK 行动：未注册工具、allow:false、参数不合 schema 都拒绝且不执行', async (t) => {
  const database = join(tempDir(t), 'a.sqlite');
  const host = createAgentHost({
    database, identity: 'schema', policy: policy({ tools: { probe: { allow: true }, blocked: { allow: false } } }),
  });
  t.after(() => host.close());
  const tool = probe();
  const blocked = probe({ name: 'blocked' });
  host.registerTool(tool);
  host.registerTool(blocked);
  await host.start();
  const outcomes = unwrap<ToolOutcome[]>(await host.run('schema', async (ctx) => [
    await ctx.callTool('ghost', {}),
    await ctx.callTool('blocked', {}),
    await ctx.callTool('probe', { n: -1 }),
    await ctx.callTool('probe', { extra: true }),
    await ctx.callTool('probe', 'not an object'),
    await ctx.callTool('probe', { n: 2 }),
  ]));
  assert.deepEqual(outcomes.map((item) => item.status === 'denied' ? item.reason : item.status),
    ['policy', 'policy', 'schema', 'schema', 'schema', 'completed']);
  assert.match(outcomes[2].status === 'denied' ? outcomes[2].detail : '', /\$\.n is below the minimum/);
  assert.equal(tool.calls, 1);
  assert.equal(blocked.calls, 0);
  assert.equal(readEvents(database).filter((event) => event.type === 'action.denied').length, 5);
});

test('SDK 行动：maxPerHour 生效，超限拒绝为 rate_limit，过一小时恢复', async (t) => {
  const database = join(tempDir(t), 'a.sqlite');
  const clock = new VirtualClock(Date.UTC(2026, 11, 1, 1));
  const host = createAgentHost({
    database, identity: 'rate', clock, timing: { heartbeatMs: 1_000, leaseMs: 120_000 },
    policy: policy({ tools: { probe: { allow: true, maxPerHour: 2 } } }),
  });
  t.after(() => host.close());
  const tool = probe();
  host.registerTool(tool);
  await host.start();
  const first = unwrap<string[]>(await host.run('rate', async (ctx) => {
    const results = [];
    for (let i = 0; i < 3; i += 1) {
      const outcome = await ctx.callTool('probe', {});
      results.push(outcome.status === 'denied' ? outcome.reason : outcome.status);
    }
    return results;
  }));
  assert.deepEqual(first, ['completed', 'completed', 'rate_limit']);
  await drive(clock, () => clock.now() >= Date.UTC(2026, 11, 1, 2) + 1, { stepMs: 60_000, maxSteps: 70 });
  const later = unwrap<ToolOutcome>(await host.run('rate', (ctx) => ctx.callTool('probe', {})));
  assert.equal(later.status, 'completed');
  assert.equal(tool.calls, 3);
});

test('SDK 行动：action.intended 在执行前已提交，结果在第二个事务写入并带因果链和证据 ID', async (t) => {
  const database = join(tempDir(t), 'a.sqlite');
  const host = createAgentHost({ database, identity: 'twophase', policy: policy() });
  t.after(() => host.close());
  let seenDuringExecute: string[] = [];
  host.registerTool(probe({}, async (_args, ctx) => {
    // 另一个连接只看得到已提交的数据
    const other = new DatabaseSync(database, { readOnly: true });
    seenDuringExecute = (other.prepare(`SELECT type FROM events WHERE json_extract(payload,'$.callId')=?`).all(ctx.callId) as { type: string }[])
      .map((row) => row.type);
    other.close();
    return { value: { ok: true } };
  }));
  await host.start();
  const run = await host.run('twophase', (ctx) => ctx.callTool('probe', { n: 3 }), { correlationId: 'corr-1' });
  const outcome = unwrap<ToolOutcome>(run);
  assert.deepEqual(seenDuringExecute, ['action.intended']);
  assert.equal(outcome.status, 'completed');
  const events = readEvents(database);
  const intended = events.find((event) => event.type === 'action.intended')!;
  const completed = events.find((event) => event.type === 'action.completed')!;
  const started = events.find((event) => event.type === 'run.started')!;
  assert.equal(outcome.status === 'completed' && outcome.evidenceId, completed.id);
  assert.equal(completed.causation_id, intended.id);
  assert.equal(intended.causation_id, started.id);
  assert.ok(events.filter((event) => event.payload.runId === run.runId).every((event) => event.correlation_id === 'corr-1'));
  assert.equal(intended.payload.idempotencyKey, completed.payload.idempotencyKey);
  assert.match(String(intended.payload.argsSha256), /^[0-9a-f]{64}$/);
  // 子租约挂在运行的父租约下，二者都已结算
  const leases = query<{ capability: string; parent_id: string | null; actual: number | null }>(database,
    'SELECT capability,parent_id,actual FROM resource_leases ORDER BY capability');
  assert.deepEqual(leases.map((row) => [row.capability, row.parent_id === null, row.actual]), [['sdk.run', true, 1], ['tool.probe', false, 1]]);
});

test('SDK 行动：工具抛错记 action.failed(code)，返回值不是 JSON 记 invalid_result，租约按预留结算', async (t) => {
  const database = join(tempDir(t), 'a.sqlite');
  const host = createAgentHost({ database, identity: 'fail', policy: policy({ tools: { probe: { allow: true }, weird: { allow: true } } }) });
  t.after(() => host.close());
  host.registerTool(probe({ reserve: { units: 2 } }, async () => {
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  }));
  host.registerTool(probe({ name: 'weird' }, async () => ({ value: undefined as never })));
  await host.start();
  const outcomes = unwrap<ToolOutcome[]>(await host.run('fail', async (ctx) => [await ctx.callTool('probe', {}), await ctx.callTool('weird', {})]));
  assert.deepEqual(outcomes, [{ status: 'failed', code: 'ENOSPC' }, { status: 'failed', code: 'invalid_result' }]);
  const failed = readEvents(database).filter((event) => event.type === 'action.failed');
  assert.deepEqual(failed.map((event) => event.payload.code), ['ENOSPC', 'invalid_result']);
  assert.equal(query(database, 'SELECT 1 FROM resource_leases WHERE actual IS NULL').length, 0);
  assert.deepEqual(query(database, "SELECT actual FROM resource_leases WHERE capability='tool.probe'"), [{ actual: 2 }]);
});

test('SDK 行动：超过 timeoutMs 记 action.failed(timeout)，工具的 signal 被中止', async (t) => {
  const database = join(tempDir(t), 'a.sqlite');
  const clock = new VirtualClock(Date.UTC(2026, 11, 1));
  const host = createAgentHost({ database, identity: 'timeout', clock, timing: { heartbeatMs: 100, leaseMs: 1_000 }, policy: policy() });
  t.after(() => host.close());
  let aborted = false;
  host.registerTool(probe({ timeoutMs: 500 }, (_args, ctx) => new Promise((resolve) => {
    ctx.signal.addEventListener('abort', () => { aborted = true; resolve({ value: 'late' }); });
  })));
  await host.start();
  let finished: ToolOutcome | undefined;
  const run = host.run('timeout', (ctx) => ctx.callTool('probe', {})).then((result) => { finished = unwrap<ToolOutcome>(result); });
  await drive(clock, () => finished !== undefined);
  await run;
  assert.deepEqual(finished, { status: 'failed', code: 'timeout' });
  assert.equal(aborted, true);
});

test('SDK 行动：工具上报的实际用量低于预留按实际结算，超过预留按预留结算并标记', async (t) => {
  const database = join(tempDir(t), 'a.sqlite');
  const host = createAgentHost({ database, identity: 'consumed', policy: policy({ tools: { probe: { allow: true }, greedy: { allow: true } } }) });
  t.after(() => host.close());
  host.registerTool(probe({ reserve: { units: 5 } }, async () => ({ value: 1, consumed: { units: 2 } })));
  host.registerTool(probe({ name: 'greedy', reserve: { units: 1 } }, async () => ({ value: 1, consumed: { units: 9, cpuMs: 4 } })));
  await host.start();
  unwrap(await host.run('consumed', async (ctx) => [await ctx.callTool('probe', {}), await ctx.callTool('greedy', {})]));
  const completed = readEvents(database).filter((event) => event.type === 'action.completed');
  assert.deepEqual(completed.map((event) => [event.payload.consumed, event.payload.consumedClamped ?? false]),
    [[{ units: 2 }, false], [{ units: 1, cpuMs: 0 }, true]]);
  assert.deepEqual(query(database, "SELECT consumed FROM resource_leases WHERE capability='sdk.run'"), [{ consumed: JSON.stringify({ units: 3, cpuMs: 0 }) }]);
});
