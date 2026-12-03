import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  labAgent, labMockProvider, loadScenario, measureRun, reportLab, runLab, synthesizeScenario, timeline,
} from '../apps/lab/src/index.ts';
import { CronPolicy, ImmediatePolicy, policyFromName, recordFeedItem, runRuntime } from '../apps/runtime/src/runtime.ts';
import { LifeKernel, VirtualClock } from '../packages/kernel/src/index.ts';
import { MockCognitionProvider } from '../packages/providers/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';

test('the cron policy wakes once per elapsed interval, skips empty intervals, and caps the batch', () => {
  const policy = new CronPolicy(60_000, 2);
  const pending = [1, 2, 3].map((observationSeq) => ({ observationSeq, at: 0 }));
  assert.equal(policy.id, 'cron-1m');
  assert.equal(policy.plan(pending, 0), undefined);
  assert.equal(policy.plan(pending, 59_999), undefined);
  assert.deepEqual(policy.plan(pending, 60_000), { observationSeqs: [1, 2], reason: 'interval' });
  assert.equal(policy.plan(pending, 60_001), undefined);
  // 空格点被消耗，不会在下一次有观察时补发
  assert.equal(policy.plan([], 120_000), undefined);
  assert.equal(policy.plan(pending, 150_000), undefined);
  // 错过多个格点只唤醒一次
  assert.deepEqual(policy.plan(pending, 400_000)?.observationSeqs, [1, 2]);
  assert.equal(policy.plan(pending, 410_000), undefined);

  assert.deepEqual(new ImmediatePolicy().plan(pending), { observationSeqs: [1], reason: 'observation' });
  assert.equal(policyFromName('perennis').id, 'attention');
  assert.equal(policyFromName('perennis-noattn').id, 'immediate');
  assert.equal(policyFromName('cron-15m').id, 'cron-15m');
  assert.throws(() => policyFromName('cron-0m'), /Unknown decision policy/);
});

test('one batched wake routes goals and snapshot reads by observation ID', { timeout: 5_000 }, async (t) => {
  const clock = new VirtualClock();
  const storage = new Storage(':memory:');
  t.after(() => storage.close());
  new LifeKernel(storage, clock).initialize('perennis-batch', 20);
  const items = ['alpha', 'beta', 'gamma'].map((name) => recordFeedItem(storage, {
    source: 'fixture', url: `https://example.invalid/${name}`, title: name, content: `${name} body text`,
  }, clock.now()));
  const [alpha, beta] = items;
  const tools: string[][] = [];
  const provider = new MockCognitionProvider(({ turn, outcomes, toolNames }) => {
    tools.push([...toolNames]);
    switch (turn) {
      case 0:
        return { toolCalls: [
          // 多条观察时必须指明 observationId
          { name: 'propose_goal', args: { title: 'Missing ID', rationale: 'r', capability: 'read_source_snapshot' } },
          { name: 'propose_goal', args: { observationId: alpha.id, title: 'Review alpha', rationale: 'r', capability: 'read_source_snapshot' } },
          { name: 'propose_goal', args: { observationId: beta.id, title: 'Review beta', rationale: 'r', capability: 'read_source_snapshot' } },
        ] };
      case 1:
        assert.match(outcomes[0].error ?? '', /Specify the observationId/);
        return { toolCalls: [
          // 读取没有目标的观察会被拒绝；alpha、beta 各自完成
          { name: 'read_source_snapshot', args: { observationId: items[2].id } },
          { name: 'read_source_snapshot', args: { observationId: alpha.id } },
          { name: 'read_source_snapshot', args: { observationId: beta.id } },
        ] };
      default:
        assert.match(outcomes[0].error ?? '', /must match an active feed observation|accepted goal is required/);
        assert.equal((outcomes[1].result as { untrusted_source: string }).untrusted_source, 'alpha body text');
        return { text: 'done' };
    }
  });

  const stop = new AbortController();
  const running = runRuntime(storage, { clock, signal: stop.signal, autonomy: {
    provider, allowSourceSnapshots: true, policy: new CronPolicy(60_000),
  } });
  try {
    for (let tick = 0; tick < 300 && !storage.readEvents(0, 1_000).some((event) => event.type === 'cognition.completed'); tick += 1) {
      clock.advance(250);
      await setImmediate();
    }
    await setImmediate();
  } finally {
    stop.abort();
    await running;
  }

  assert.deepEqual(tools[0], ['propose_goal', 'read_source_snapshot']);
  const goals = storage.db.prepare('SELECT title, status FROM goals ORDER BY title').all();
  assert.deepEqual(goals.map((goal) => [goal.title, goal.status]), [['Review alpha', 'completed'], ['Review beta', 'completed']]);
  const wakes = storage.db.prepare('SELECT id, policy, status FROM wakes').all();
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].policy, 'cron-1m');
  assert.equal(wakes[0].status, 'completed');
  assert.equal(storage.db.prepare('SELECT COUNT(*) AS count FROM wake_items').get()?.count, 3);
  const work = storage.db.prepare('SELECT status FROM cognition_work ORDER BY observation_seq').all();
  assert.deepEqual(work.map((row) => row.status), ['completed', 'completed', 'skipped']);
  // 批量唤醒的认知事件以唤醒 ID 关联，时间线能展开整条链
  const lines = timeline(storage, { wake: String(wakes[0].id) });
  assert.ok(lines.some((line) => line.includes('cognition.requested')));
  assert.ok(lines.filter((line) => line.includes('goal.completed')).length === 2);
});

test('the lab replays a scenario deterministically and the report compares agents', { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-lab-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scenarioDir = join(dir, 'scenario');
  const generated = synthesizeScenario(scenarioDir, {
    id: 'lab-test', start: '2026-12-01T00:00:00Z', days: 2, itemsPerDay: 20, dailyBudget: 500,
  });
  const scenario = loadScenario(scenarioDir);
  assert.equal(scenario.stream.length, generated.items);
  assert.equal(scenario.oracle.size, generated.important);

  const run = (out: string) => runLab({
    scenarioDir, agents: ['perennis-noattn', 'cron-60m', 'perennis'], runs: 1, outDir: join(dir, out), provider: () => labMockProvider(),
  });
  const first = await run('first');
  const second = await run('second');

  // 种子 ID + 虚拟时钟：同一组合两次运行的事件逐条一致（除进程指标外）
  for (const [index, record] of first.entries()) {
    const read = (path: string) => {
      const storage = new Storage(path, { readOnly: true });
      try {
        // 进程指标（内存、CPU）来自真实进程，本身不可重复，比较时去掉
        return storage.readEvents(0, 100_000).map((event) => event.source === 'system' ? { ...event, payload: null } : event);
      } finally {
        storage.close();
      }
    };
    assert.deepEqual(read(second[index].database), read(record.database));
  }

  const prices = { 'lab-mock': { inputPerMTok: 1, outputPerMTok: 2 } };
  const report = reportLab(join(dir, 'first'), prices, scenario.oracle);
  const [immediate, cron, attention] = ['perennis-noattn', 'cron-60m', 'perennis']
    .map((agent) => report.runs.find((entry) => entry.agent === agent)!);
  const signal = scenario.stream.filter((item) => item.kind === 'feed.item' && !item.title.includes('[noise]')).length;

  assert.equal(immediate.observations, generated.items);
  assert.equal(immediate.wakes, generated.items);
  assert.equal(attention.observations, generated.items);
  assert.ok(attention.wakes > 0 && attention.wakes < immediate.wakes);
  assert.ok(cron.wakes <= 48 && cron.wakes > 0);
  for (const metrics of [immediate, cron]) {
    assert.equal(metrics.goalsCompleted, signal);
    assert.equal(metrics.goalSuccessRate, 1);
    assert.equal(metrics.oracleRecall, 1);
    assert.equal(metrics.unpricedRequests, 0);
    assert.ok(metrics.costUsd !== null && metrics.costUsd > 0);
  }
  // 每条观察单独唤醒：反应快，但请求多、空转多；cron 相反
  assert.ok(immediate.modelRequests > cron.modelRequests);
  assert.ok(immediate.idleWakeRate! > cron.idleWakeRate!);
  assert.ok(immediate.reactionMinutesP50! < 1);
  assert.ok(cron.reactionMinutesP50! > 5);
  assert.ok(cron.validGoalsPerUsd! > immediate.validGoalsPerUsd!);

  const single = measureRun(first[0].database, 'perennis-noattn', 0, {}, scenario.oracle);
  assert.equal(single.costUsd, null);
  assert.equal(single.validGoalsPerUsd, null);
});

test('the three G1 retest arms share capabilities and the report lists v1 and v2 side by side', { timeout: 60_000 }, async (t) => {
  assert.deepEqual(labAgent('perennis-mem'), { policy: 'perennis', memory: true, triage: true });
  assert.deepEqual(labAgent('perennis-nomem', true), { policy: 'perennis', memory: false, triage: false });
  assert.deepEqual(labAgent('cron-15m'), { policy: 'cron-15m', memory: false, triage: false });
  assert.deepEqual(labAgent('perennis-noattn-mem'), { policy: 'perennis-noattn', memory: true, triage: true });
  assert.deepEqual(labAgent('perennis-triage'), { policy: 'perennis', memory: false, triage: true });

  const dir = mkdtempSync(join(tmpdir(), 'perennis-lab-v2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scenarioDir = join(dir, 'scenario');
  synthesizeScenario(scenarioDir, {
    id: 'lab-v2', start: '2026-12-01T00:00:00Z', days: 2, itemsPerDay: 20, dailyBudget: 500, duplicateRatio: 0.3,
  });
  const scenario = loadScenario(scenarioDir);
  const agents = ['perennis-mem', 'perennis-nomem', 'cron-60m', 'perennis-noattn-mem'];
  await runLab({ scenarioDir, agents, runs: 1, outDir: join(dir, 'out'), provider: () => labMockProvider() });
  const report = reportLab(join(dir, 'out'), {}, scenario.oracle);
  const by = (agent: string) => report.runs.find((run) => run.agent === agent)!;
  for (const run of report.runs) {
    assert.ok(run.validGoalsV2 <= run.validGoals);
    assert.equal(run.validGoalsV2 + run.redundantWrites >= run.validGoals, true);
  }
  // cron 不做去重：平行版本各写一篇，v1 计分、v2 不计
  assert.ok(by('cron-60m').redundantWrites > 0);
  assert.ok(by('cron-60m').validGoalsV2 < by('cron-60m').validGoals);
  // 不开注意力门时，记忆分诊把近重复并入或跳过，不会写出冗余笔记
  assert.equal(by('perennis-noattn-mem').redundantWrites, by('perennis-noattn-mem').validGoals - by('perennis-noattn-mem').validGoalsV2);
  assert.ok(by('perennis-noattn-mem').notes < by('cron-60m').notes);
  assert.equal(report.g1?.metricVersion, 'v1');
  assert.equal(report.g1v2?.metricVersion, 'v2');
  assert.equal(report.g1v2?.subject, 'perennis-mem');
  assert.equal(report.g1v2?.baseline, 'cron-60m');
  const markdown = readFileSync(join(dir, 'out', 'report.md'), 'utf8');
  assert.match(markdown, /## G1 判定（v2 口径/);
  assert.match(markdown, /## G1 判定（v1 口径/);
  assert.match(markdown, /\| perennis-mem \| [\d.]+ \| [\d.]+ \|/);
});
