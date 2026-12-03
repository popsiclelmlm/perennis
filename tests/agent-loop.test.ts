import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { activeGoal, agentStatus, episodePlannedSchema, episodeReflectedSchema, events } from '../packages/agent/src/index.ts';
import { VirtualClock } from '../packages/kernel/src/index.ts';
import { episodeFixture, episodeScript } from './agent/support.ts';
import { tempDir } from './sdk/support.ts';

test('S1 验收 1：mock 运行三轮，计划与反思通过 schema，关联证据与实际 token 用量', async (t) => {
  const fixture = episodeFixture(join(tempDir(t), 'agent.sqlite'));
  t.after(() => fixture.close());
  fixture.setGoal();
  await fixture.host.start();
  for (let count = 0; count < 3; count++) assert.equal((await fixture.episode()).status, 'completed');
  assert.equal(events(fixture.storage, 'app.episode.planned').length, 3);
  const reflected = events(fixture.storage, 'app.episode.reflected');
  assert.equal(reflected.length, 3);
  for (const event of events(fixture.storage, 'app.episode.planned')) episodePlannedSchema.parse(event.payload);
  for (const event of reflected) {
    const payload = episodeReflectedSchema.parse(event.payload);
    assert.ok(payload.tokens > 0);
    assert.equal(payload.evidenceIds.length, 1);
    assert.equal(events(fixture.storage, 'action.completed').find(({ id }) => id === payload.evidenceIds[0])?.correlationId, event.correlationId);
  }
});

test('S1 验收 2：无效计划结束当前轮，下一轮仍正常', async (t) => {
  let invalid = true;
  const fixture = episodeFixture(join(tempDir(t), 'agent.sqlite'), { script: (turn) =>
    invalid && turn.prompt.startsWith('PLAN:') ? { text: '{"strategyId":false}' } : episodeScript(turn) });
  t.after(() => fixture.close());
  fixture.setGoal();
  await fixture.host.start();
  const first = await fixture.episode();
  assert.equal(first.status === 'completed' && first.value.status, 'invalid_plan');
  assert.equal(events(fixture.storage, 'app.plan.invalid').length, 1);
  // 无效时留下诊断：哪个字段错了、回复原文摘录，便于排查真实模型的输出
  const diagnostic = events(fixture.storage, 'app.plan.invalid')[0].payload as { error: string; excerpt: string };
  assert.match(diagnostic.error, /strategyId/);
  assert.equal(diagnostic.excerpt, '{"strategyId":false}');
  assert.equal(events(fixture.storage, 'action.intended').length, 0);
  invalid = false;
  const second = await fixture.episode();
  assert.equal(second.status === 'completed' && second.value.status, 'reflected');
});

test('S1 验收 3：搜索条数与模型判断不一致，由代码覆盖', async (t) => {
  const fixture = episodeFixture(join(tempDir(t), 'agent.sqlite'));
  t.after(() => fixture.close());
  fixture.setGoal();
  await fixture.host.start();
  await fixture.episode();
  const [overruled] = events(fixture.storage, 'app.reflection.overruled');
  assert.equal((overruled.payload as { actual: boolean }).actual, false);
  assert.equal(episodeReflectedSchema.parse(events(fixture.storage, 'app.episode.reflected')[0].payload).reflection.succeeded, false);
});

test('S1 验收 8：轮次中途 SIGKILL，接管后标记中断，前轮事件和目标保留', async (t) => {
  const database = join(tempDir(t), 'agent.sqlite');
  const startAt = Date.UTC(2026, 10, 29);
  const first = episodeFixture(database, { clock: new VirtualClock(startAt) });
  const goal = first.setGoal();
  await first.host.start();
  await first.episode();
  const stateBefore = agentStatus(first.storage);
  await first.close();
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'tests/fault/agent-child.ts', database, String(startAt)], {
    timeout: 10_000, encoding: 'utf8',
  });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const recovered = episodeFixture(database, { clock: new VirtualClock(startAt + 1000) });
  t.after(() => recovered.close());
  await recovered.host.start();
  assert.equal(activeGoal(recovered.storage)?.goalId, goal.goalId);
  assert.deepEqual(agentStatus(recovered.storage), stateBefore);
  assert.equal(events(recovered.storage, 'app.episode.reflected').length, 1);
  assert.deepEqual(events(recovered.storage, 'run.finished').map(({ payload }) => (payload as { status: string }).status),
    ['completed', 'interrupted']);
  assert.equal((await recovered.episode()).status, 'completed');
  assert.equal(events(recovered.storage, 'app.episode.reflected').length, 2);
});

test('真实模型常见的回复形式：JSON 包在代码块里、前后带说明，计划和反思照样能解析', async (t) => {
  const fixture = episodeFixture(join(tempDir(t), 'agent.sqlite'), { script: (turn) => {
    const reply = episodeScript(turn);
    if (!('text' in reply) || !(turn.prompt.startsWith('PLAN:') || turn.prompt.startsWith('REFLECT:'))) return reply;
    return { text: `Here is my answer.\n\n\`\`\`json\n${reply.text}\n\`\`\`\nLet me know if you need more.` };
  } });
  t.after(() => fixture.close());
  fixture.setGoal();
  await fixture.host.start();
  const result = await fixture.episode();
  assert.equal(result.status === 'completed' && result.value.status, 'reflected');
  assert.equal(events(fixture.storage, 'app.plan.invalid').length, 0);
});

test('计划里的金额给数字、置信度给数字字符串，也能接受并规范成规格里的类型', async (t) => {
  const fixture = episodeFixture(join(tempDir(t), 'agent.sqlite'), { script: (turn) => {
    const reply = episodeScript(turn);
    if (!('text' in reply) || !turn.prompt.startsWith('PLAN:')) return reply;
    const plan = JSON.parse(reply.text ?? "{}");
    plan.prediction.expectedProgressUsd = 0;
    plan.prediction.confidence = String(plan.prediction.confidence);
    return { text: JSON.stringify(plan) };
  } });
  t.after(() => fixture.close());
  fixture.setGoal();
  await fixture.host.start();
  const result = await fixture.episode();
  assert.equal(result.status === 'completed' && result.value.status, 'reflected');
  const planned = events(fixture.storage, 'app.episode.planned')[0].payload as { plan: { prediction: { expectedProgressUsd: unknown; confidence: unknown } } };
  assert.equal(planned.plan.prediction.expectedProgressUsd, '0');
  assert.equal(typeof planned.plan.prediction.confidence, 'number');
});

test('modelLimits：限额会传到每次推理（执行阶段要 3 次模型调用，maxCalls 2 时本轮按预算中止，缺省时完成）', async (t) => {
  const script: Parameters<typeof episodeFixture>[1] extends infer O ? O extends { script?: infer S } ? S : never : never = (turn) => {
    if (turn.prompt.startsWith('EXECUTE:')) return turn.turn < 2 ? { toolCalls: [{ name: 'lookup', args: {} }] } : { text: 'done' };
    return episodeScript(turn);
  };
  const strict = episodeFixture(join(tempDir(t), 'strict.sqlite'), { script, modelLimits: { maxCalls: 2 } });
  t.after(() => strict.close());
  strict.setGoal();
  await strict.host.start();
  const limited = await strict.episode();
  assert.equal(limited.status === 'aborted' && limited.reason, 'budget', JSON.stringify(limited));

  const relaxed = episodeFixture(join(tempDir(t), 'relaxed.sqlite'), { script });
  t.after(() => relaxed.close());
  relaxed.setGoal();
  await relaxed.host.start();
  const done = await relaxed.episode();
  assert.equal(done.status === 'completed' && done.value.status, 'reflected', JSON.stringify(done));
});

test('反思的 strategyUpdate 写成一句话、proposedTool 带空格时，归一化后照样记录，原句保留在 strategyNote', async (t) => {
  const fixture = episodeFixture(join(tempDir(t), 'agent.sqlite'), { script: (turn) => {
    if (!turn.prompt.startsWith('REFLECT:')) return episodeScript(turn);
    return { text: JSON.stringify({
      succeeded: true, predictionError: 'Low.', lesson: 'Do not re-fetch domains that 403.',
      strategyUpdate: 'Treat constraint mapping as done. Next step is operator enablement only.',
      capabilityGaps: [
        { need: 'Read pages that return 403', why: 'Two fetches failed', proposedTool: 'web.fetch browser fallback' },
        { need: 'Something', why: 'Because', proposedTool: '!!!' },
      ],
    }) };
  } });
  t.after(() => fixture.close());
  fixture.setGoal();
  await fixture.host.start();
  const result = await fixture.episode();
  assert.equal(result.status === 'completed' && result.value.status, 'reflected', JSON.stringify(result));
  const reflected = events(fixture.storage, 'app.episode.reflected')[0].payload as { reflection: { strategyUpdate: string; strategyNote?: string; capabilityGaps: { proposedTool?: string }[] } };
  assert.equal(reflected.reflection.strategyUpdate, 'adjust');
  assert.match(reflected.reflection.strategyNote ?? '', /^Treat constraint mapping as done/);
  assert.deepEqual(reflected.reflection.capabilityGaps.map((gap) => gap.proposedTool), ['web.fetch.browser.fallback', undefined]);
});
