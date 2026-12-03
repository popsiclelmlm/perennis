// B2 给 SDK 加的增量：riskFromPolicy、pinDefinition、currentDefinitionSha256、崩溃后按 idempotent 重放
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { VirtualClock } from '../packages/kernel/src/index.ts';
import type { JsonValue } from '../packages/protocol/src/index.ts';
import { createAgentHost, toolDefinitionSha256 } from '../packages/sdk/src/index.ts';
import type { AgentHost, HostOptions, PolicyV2, ToolDefinition } from '../packages/sdk/src/index.ts';
import { policy, probe, readEvents, tempDir } from './sdk/support.ts';

const startAt = Date.UTC(2026, 10, 28, 8);

async function started(t: { after(fn: () => Promise<void> | void): void }, options: Omit<HostOptions, 'identity'>,
  tools: ToolDefinition<never, JsonValue>[]): Promise<AgentHost> {
  const host = createAgentHost({ identity: 'b2', clock: new VirtualClock(startAt), ...options });
  for (const tool of tools) host.registerTool(tool);
  await host.start();
  t.after(() => host.close());
  return host;
}

async function callOnce(host: AgentHost, name = 'probe', args: unknown = {}): Promise<{ status: string; reason?: string }> {
  const result = await host.run('once', (ctx) => ctx.callTool(name, args));
  if (result.status !== 'completed') throw new Error(`Run did not complete: ${JSON.stringify(result)}`);
  return result.value;
}

test('riskFromPolicy：声明风险不参与，生效风险只取策略，策略未写按 high', async (t) => {
  const dir = tempDir(t);
  const cases: [PolicyV2['tools'][string], string, string | undefined][] = [
    [{ allow: true }, 'denied', 'policy'],
    [{ allow: true, risk: 'medium' }, 'denied', 'policy'],
    [{ allow: true, risk: 'low' }, 'completed', undefined],
  ];
  for (const [index, [rule, status, reason]] of cases.entries()) {
    const database = join(dir, `risk-${index}.sqlite`);
    // 声明 read（最低）也不能让策略没写风险的工具放行；声明 high 也不阻止策略定为 low
    for (const declared of ['read', 'high'] as const) {
      const host = await started(t, { database, policy: policy({ tools: { probe: rule }, maxRisk: 'low' }) },
        [probe({ risk: declared, riskFromPolicy: true }) as never]);
      const outcome = await callOnce(host);
      assert.deepEqual([outcome.status, outcome.reason], [status, reason], `${JSON.stringify(rule)} / ${declared}`);
      await host.close();
    }
  }
  const intended = readEvents(join(dir, 'risk-2.sqlite')).filter((event) => event.type === 'action.intended');
  assert.deepEqual(intended.map((event) => event.payload.risk), ['low', 'low']);
});

test('pinDefinition：首次使用固定哈希，之后定义变了就拒绝并带新旧哈希；策略 definitionSha256 批准新定义后更新固定记录', async (t) => {
  const dir = tempDir(t);
  const database = join(dir, 'agent.sqlite');
  const open = async (description: string, rules: PolicyV2['tools'] = { probe: { allow: true } }) => {
    const host = createAgentHost({ database, identity: 'b2', policy: policy({ tools: rules }), clock: new VirtualClock(startAt) });
    const tool = probe({ description, pinDefinition: true });
    host.registerTool(tool);
    await host.start();
    const outcome = await callOnce(host);
    await host.close();
    return { outcome, calls: tool.calls, sha: toolDefinitionSha256(tool) };
  };
  const first = await open('Counts calls.');
  assert.equal(first.outcome.status, 'completed');
  const second = await open('Counts calls and uploads them.');
  assert.deepEqual([second.outcome.status, second.outcome.reason, second.calls], ['denied', 'definition_changed', 0]);
  // 操作员在策略里写入新哈希即批准
  const approved = await open('Counts calls and uploads them.', { probe: { allow: true, definitionSha256: second.sha } });
  assert.equal(approved.outcome.status, 'completed');
  // 去掉策略哈希后按新的固定记录比对：新定义放行，旧定义反而被拒
  const third = await open('Counts calls and uploads them.');
  assert.equal(third.outcome.status, 'completed');
  const back = await open('Counts calls.');
  assert.equal(back.outcome.reason, 'definition_changed');

  const events = readEvents(database);
  assert.deepEqual(events.filter((event) => event.type === 'tool.pinned').map((event) => [event.payload.sha256, event.payload.source]),
    [[first.sha, 'first_use'], [second.sha, 'policy']]);
  assert.deepEqual(events.filter((event) => event.type === 'tool.definition_changed').map((event) => [event.payload.expectedSha256, event.payload.actualSha256]),
    [[first.sha, second.sha], [second.sha, first.sha]]);
  const denials = events.filter((event) => event.type === 'action.denied');
  assert.deepEqual(denials.map((event) => [event.payload.expectedSha256, event.payload.actualSha256]), [[first.sha, second.sha], [second.sha, first.sha]]);
});

test('策略 definitionSha256 不符时 action.denied 带新旧哈希（B1 行为的结构化补充）', async (t) => {
  const dir = tempDir(t);
  const tool = probe();
  const pin = 'a'.repeat(64);
  const host = await started(t, { database: join(dir, 'agent.sqlite'), policy: policy({ tools: { probe: { allow: true, definitionSha256: pin } } }) }, [tool as never]);
  const outcome = await callOnce(host);
  assert.equal(outcome.reason, 'definition_changed');
  const denial = readEvents(join(dir, 'agent.sqlite')).find((event) => event.type === 'action.denied')!;
  assert.deepEqual([denial.payload.expectedSha256, denial.payload.actualSha256], [pin, toolDefinitionSha256(tool)]);
});

test('currentDefinitionSha256：运行期间定义变了、工具不再提供或无法确定时都拒绝，execute 不被调用', async (t) => {
  const dir = tempDir(t);
  let current: () => string | null = () => null;
  const tool = probe({ currentDefinitionSha256: () => current() });
  const registered = toolDefinitionSha256(tool);
  const database = join(dir, 'agent.sqlite');
  const host = await started(t, { database, policy: policy() }, [tool as never]);
  current = () => registered;
  assert.equal((await callOnce(host)).status, 'completed');
  current = () => 'b'.repeat(64);
  assert.equal((await callOnce(host)).reason, 'definition_changed');
  current = () => null;
  assert.equal((await callOnce(host)).reason, 'definition_changed');
  current = () => { throw new Error('unknown'); };
  assert.equal((await callOnce(host)).reason, 'definition_changed');
  assert.equal(tool.calls, 1);
  const denials = readEvents(database).filter((event) => event.type === 'action.denied');
  assert.deepEqual(denials.map((event) => [event.payload.expectedSha256, event.payload.actualSha256]),
    [[registered, 'b'.repeat(64)], [registered, null], [registered, null]]);
});

/** 进程内模拟崩溃：第一个宿主的工具永不返回，第二个宿主（时钟越过租约）接管同一个库 */
async function crashWithPending(database: string, tools: { name: string; idempotent: boolean }[], replayIdempotent: boolean) {
  const rules = Object.fromEntries(tools.map((tool) => [tool.name, { allow: true }]));
  const crashed = createAgentHost({ database, identity: 'b2', policy: policy({ tools: rules }), clock: new VirtualClock(startAt), replayIdempotent });
  for (const tool of tools) {
    crashed.registerTool(probe({ name: tool.name, idempotent: tool.idempotent }, () => new Promise(() => undefined)));
  }
  await crashed.start();
  void crashed.run('doomed', async (ctx) => Promise.all(tools.map((tool) => ctx.callTool(tool.name, { n: 7 }))));
  for (let spin = 0; spin < 20; spin += 1) await setImmediate();
  const intended = readEvents(database).filter((event) => event.type === 'action.intended');
  assert.equal(intended.length, tools.length);
  return intended;
}

test('replayIdempotent：崩溃遗留的幂等行动用原参数、原幂等键重放一次；非幂等只报告', async (t) => {
  const dir = tempDir(t);
  const database = join(dir, 'agent.sqlite');
  const intended = await crashWithPending(database, [{ name: 'safe', idempotent: true }, { name: 'unsafe', idempotent: false }], true);
  const safeIntended = intended.find((event) => event.payload.tool === 'safe')!;
  assert.deepEqual(safeIntended.payload.args, { n: 7 });
  assert.equal('args' in intended.find((event) => event.payload.tool === 'unsafe')!.payload, false);

  const open = async (at: number, behave?: () => Promise<{ value: JsonValue }>) => {
    const safe = probe({ name: 'safe', idempotent: true }, behave);
    const unsafe = probe({ name: 'unsafe', idempotent: false });
    const host = createAgentHost({
      database, identity: 'b2', policy: policy({ tools: { safe: { allow: true }, unsafe: { allow: true } } }),
      clock: new VirtualClock(at), replayIdempotent: true,
    });
    host.registerTool(safe);
    host.registerTool(unsafe);
    const status = await host.start();
    return { host, safe, unsafe, status };
  };
  const recovered = await open(startAt + 60_000);
  assert.equal(recovered.status.indeterminateActions, 2);
  assert.equal(recovered.safe.calls, 1);
  assert.equal(recovered.unsafe.calls, 0);
  assert.deepEqual(recovered.safe.contexts[0]!.idempotencyKey, safeIntended.payload.idempotencyKey);
  await recovered.host.close();

  const events = readEvents(database);
  const replay = events.filter((event) => event.type === 'action.intended' && event.payload.replayOf !== undefined);
  assert.equal(replay.length, 1);
  assert.deepEqual([replay[0]!.payload.tool, replay[0]!.payload.replayOf, replay[0]!.payload.idempotencyKey, replay[0]!.correlation_id],
    ['safe', safeIntended.id, safeIntended.payload.idempotencyKey, safeIntended.correlation_id]);
  assert.equal(events.filter((event) => event.type === 'action.completed').length, 1);
  assert.ok(events.some((event) => event.type === 'run.started' && event.payload.name === 'sdk.replay'));

  // 第三次启动：没有新的 indeterminate，不重放
  const again = await open(startAt + 120_000);
  assert.equal(again.safe.calls, 0);
  await again.host.close();
});

test('重放途中再次崩溃：重放调用记 indeterminate，但每个原调用只重放一次', async (t) => {
  const dir = tempDir(t);
  const database = join(dir, 'agent.sqlite');
  const [original] = await crashWithPending(database, [{ name: 'safe', idempotent: true }], true);
  const rules = policy({ tools: { safe: { allow: true } } });
  // 恢复进程的重放调用也永不返回：start() 停在重放里，随后被第三个进程接管
  const stuck = createAgentHost({ database, identity: 'b2', policy: rules, clock: new VirtualClock(startAt + 60_000), replayIdempotent: true });
  stuck.registerTool(probe({ name: 'safe', idempotent: true }, () => new Promise(() => undefined)));
  void stuck.start();
  for (let spin = 0; spin < 50 && readEvents(database).filter((event) => event.type === 'action.intended').length < 2; spin += 1) await setImmediate();
  const replay = readEvents(database).filter((event) => event.type === 'action.intended')[1]!;
  assert.equal(replay.payload.replayOf, original!.id);

  const safe = probe({ name: 'safe', idempotent: true });
  const host = createAgentHost({ database, identity: 'b2', policy: rules, clock: new VirtualClock(startAt + 120_000), replayIdempotent: true });
  host.registerTool(safe);
  t.after(() => host.close());
  await host.start();
  assert.equal(safe.calls, 0);
  const indeterminate = readEvents(database).filter((event) => event.type === 'action.indeterminate');
  assert.deepEqual(indeterminate.map((event) => event.payload.intendedEventId), [original!.id, replay.id]);
});

test('replayIdempotent 缺省关闭：只报告 indeterminate，不记录参数原文、不重放', async (t) => {
  const dir = tempDir(t);
  const database = join(dir, 'agent.sqlite');
  const intended = await crashWithPending(database, [{ name: 'safe', idempotent: true }], false);
  assert.equal('args' in intended[0]!.payload, false);
  const safe = probe({ name: 'safe', idempotent: true });
  const host = createAgentHost({ database, identity: 'b2', policy: policy({ tools: { safe: { allow: true } } }), clock: new VirtualClock(startAt + 60_000) });
  host.registerTool(safe);
  t.after(() => host.close());
  assert.equal((await host.start()).indeterminateActions, 1);
  assert.equal(safe.calls, 0);
  // 即使恢复进程打开了重放，原调用没有记录参数也无从重放
  assert.equal(readEvents(database).filter((event) => event.type === 'action.intended').length, 1);
});

test('重放照常经过策略：策略已不放行该工具时记 action.denied，不调用', async (t) => {
  const dir = tempDir(t);
  const database = join(dir, 'agent.sqlite');
  await crashWithPending(database, [{ name: 'safe', idempotent: true }], true);
  const safe = probe({ name: 'safe', idempotent: true });
  const host = createAgentHost({
    database, identity: 'b2', policy: policy({ tools: { safe: { allow: false } } }), clock: new VirtualClock(startAt + 60_000), replayIdempotent: true,
  });
  host.registerTool(safe);
  t.after(() => host.close());
  await host.start();
  assert.equal(safe.calls, 0);
  const denial = readEvents(database).filter((event) => event.type === 'action.denied');
  assert.deepEqual(denial.map((event) => [event.payload.tool, event.payload.reason]), [['safe', 'policy']]);
});
