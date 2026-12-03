import assert from 'node:assert/strict';
import { test } from 'node:test';
import { launchAgent } from '../apps/agent/src/runner.ts';
import { agentNow, confirmIncome, currentIdleBackoff, episodeStory, events, IdleBackoff, incomeClaim,
  recordAgentEvent, recordOperatorMessage } from '../packages/agent/src/index.ts';
import type { EpisodeNarrative, IdleNotice } from '../packages/agent/src/index.ts';
import { MockCognitionProvider } from '../packages/providers/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';
import { testPlan } from './agent/support.ts';
import { writeConfig } from './console/agent.ts';
import { fixture, waitFor } from './console/fixture.ts';

test('08 验收 7：默认三轮及四小时上限，非空转、消息和进度会打断连续计数', () => {
  const baseline = { messageSeq: 0, progress: 'goal:0' };
  const idle = new IdleBackoff(60 * 60 * 1000, {}, baseline);
  const episode: EpisodeNarrative = { runId: 'fixture', index: 1, startedAt: 0, endedAt: 1,
    status: 'reflected', headline: '空转夹具', conclusion: '需要操作员反馈', actions: [], outputs: [], gaps: [],
    messages: { read: 0, replied: 0 }, strategyUpdate: 'adjust' };
  assert.equal(idle.complete(episode, false), null);
  assert.equal(idle.complete({ ...episode, strategyUpdate: 'continue' }, false), null);
  assert.equal(idle.complete(episode, false), null);
  assert.equal(idle.complete({ ...episode, status: 'invalid_plan' }, false), null);
  assert.deepEqual(idle.complete(episode, false), { episodes: 3, nextIntervalMs: 7_200_000, reason: '需要操作员反馈' });
  assert.equal(idle.complete(episode, false)?.nextIntervalMs, 14_400_000);
  assert.equal(idle.complete(episode, false), null);
  assert.equal(idle.interval, 14_400_000);
  assert.deepEqual(idle.observe({ ...baseline, progress: 'goal:1' }), { reason: 'progress', resumed: true });
  assert.equal(idle.interval, 3_600_000);
  assert.equal(idle.complete({ ...episode, messages: { read: 1, replied: 0 } }, false), null);
  assert.equal(idle.complete(episode, true), null);
  assert.equal(idle.complete(episode, false), null);
  assert.equal(idle.complete(episode, false), null);
  assert.equal(idle.complete(episode, false)?.episodes, 3);
  assert.deepEqual(idle.observe({ messageSeq: 1, progress: 'goal:1' }), { reason: 'message', resumed: true });
});

test('08 验收 7：mock 常驻进程退避、自动回复、总览预计时间以及消息和账本恢复', { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  const config = writeConfig(f.base, { intervalMs: 120, idleBackoff: { maxIntervalMs: 480 } });
  const initialized = new Storage(config.database, { create: true });
  initialized.close();
  const storage = new Storage(config.database);
  const controller = new AbortController();
  const provider = new MockCognitionProvider(({ prompt }) => {
    if (prompt.startsWith('PLAN:')) return { text: JSON.stringify({ ...testPlan, steps: [] }) };
    return { text: JSON.stringify({ succeeded: false, predictionError: '', lesson: '等待夹具操作员确认',
      strategyUpdate: 'adjust', capabilityGaps: [] }) };
  });
  const running = launchAgent(config, 's1', false, false, { signal: controller.signal, adapters: { provider } });
  f.cleanup.push(() => storage.close(), async () => { controller.abort(); await running; });
  const idleEvents = () => events(storage, 'app.agent.idle');
  const resumes = () => events(storage, 'app.agent.resumed');
  await waitFor(idleEvents, (rows) => rows.length >= 2);
  const waiting = await waitFor(() => agentNow(storage, config), (now) => now.state === 'waiting');
  assert.equal(waiting.headline, '等待操作员：等待夹具操作员确认');
  assert.equal(waiting.nextAt, waiting.recent!.endedAt! + 480);
  assert.deepEqual(idleEvents().map(({ payload }) => payload), [
    { episodes: 3, nextIntervalMs: 240, reason: '等待夹具操作员确认' },
    { episodes: 4, nextIntervalMs: 480, reason: '等待夹具操作员确认' },
  ]);
  await waitFor(() => episodeStory(storage), (rows) => rows.some((row) => row.index >= 5 && row.endedAt !== undefined));
  const rounds = episodeStory(storage);
  for (const [index, delay] of [[3, 240], [4, 480]]) {
    const finished = rounds.find((row) => row.index === index)!;
    const next = rounds.find((row) => row.index === index + 1)!;
    assert.ok(next.startedAt >= finished.endedAt! + delay);
  }
  assert.equal(idleEvents().length, 2);
  const replies = events(storage, 'app.operator.reply');
  assert.equal(replies.length, 2);
  for (const reply of replies) assert.match((reply.payload as { text: string }).text, /我在等你：等待夹具操作员确认；下一轮 \d{2}:\d{2}/);

  const message = recordOperatorMessage(storage, '请继续');
  const [resumed] = await waitFor(resumes, (rows) => rows.length >= 1);
  assert.deepEqual(resumed.payload, { reason: 'message', intervalMs: 120 });
  assert.deepEqual((await waitFor(() => events(storage, 'app.agent.woken'), (rows) => rows.length >= 1))[0].payload,
    { messageId: message.messageId });
  await waitFor(idleEvents, (rows) => rows.length >= 3);
  assert.equal((idleEvents()[2].payload as unknown as IdleNotice).nextIntervalMs, 240);

  const claim = incomeClaim('1', '夹具账本进度');
  recordAgentEvent(storage, 'app.income.claimed', claim);
  confirmIncome(storage, claim.claimId);
  const [, progress] = await waitFor(resumes, (rows) => rows.length >= 2);
  assert.deepEqual(progress.payload, { reason: 'progress', intervalMs: 120 });
  assert.equal(currentIdleBackoff(storage), null);
});
