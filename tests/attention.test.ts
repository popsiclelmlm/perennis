import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  AttentionPolicy, budgetRemaining, minhash, NotesWorkspace, recordFeedItem, recordObservation, runRuntime, similarity,
} from '../apps/runtime/src/runtime.ts';
import type { PendingItem } from '../apps/runtime/src/runtime.ts';
import { LifeKernel, VirtualClock } from '../packages/kernel/src/index.ts';
import { MockCognitionProvider } from '../packages/providers/src/index.ts';
import type { MockStep, MockTurn } from '../packages/providers/src/index.ts';
import { ResourceManager } from '../packages/security/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';

const article = (topic: string) => `${topic} rewrote its query planner so that nested transactions no longer deadlock ` +
  `under heavy load; operators should rebuild indexes after upgrading ${topic}.`;
const roundup = (topic: string, index: number) =>
  `A roundup of links and discussions about ${topic}. Item ${index}. Nothing in this roundup changes existing behavior.`;

test('MinHash similarity tracks word overlap', () => {
  const base = minhash(article('sqlite'));
  assert.equal(similarity(base, minhash(article('sqlite'))), 1);
  assert.ok(similarity(minhash(roundup('rust', 1)), minhash(roundup('node', 2))) > 0.6);
  assert.ok(similarity(base, minhash('Kubernetes certificates expire after clock skew in multi-region clusters')) < 0.2);
});

function setup(t: { after(fn: () => void): void }, budget = 100) {
  const clock = new VirtualClock(Date.parse('2026-12-01T00:00:00Z'));
  const storage = new Storage(':memory:');
  t.after(() => storage.close());
  new LifeKernel(storage, clock).initialize('perennis-attention', budget);
  const pending = (): PendingItem[] => (storage.db.prepare(`
    SELECT seq, timestamp, source, payload FROM events WHERE type = 'perception.observed' AND source IN ('feed.sensor', 'operator') ORDER BY seq
  `).all() as { seq: number; timestamp: number; source: string; payload: string }[])
    .map((row) => ({ observationSeq: row.seq, at: row.timestamp, source: row.source, payload: JSON.parse(row.payload) }));
  return { clock, storage, pending };
}

test('the attention gate drops near-duplicates, batches the rest, and wakes at once for operator messages', (t) => {
  const { clock, storage, pending } = setup(t);
  // 关闭“高分立即唤醒”，单独检查攒批行为
  const policy = new AttentionPolicy({ windowMs: 10 * 60_000, batchSize: 3, urgentScore: 2 });
  const context = { storage, budgetRemaining: 1 };
  const feed = (title: string, content: string) =>
    recordFeedItem(storage, { source: 'fixture', url: 'https://example.invalid', title, content }, clock.now());

  feed('[noise] rust roundup', roundup('rust', 1));
  feed('[noise] node roundup', roundup('node', 2));
  feed('SQLite planner change', article('sqlite'));
  const first = policy.plan(pending(), clock.now(), context)!;
  // 第二条综述与第一条几乎相同，被丢弃；其余两条入队但还没攒满、也没到时间窗
  assert.deepEqual(first.observationSeqs, []);
  assert.equal(first.dropped?.length, 1);
  const scores = storage.db.prepare('SELECT decision, score FROM attention_items ORDER BY observation_seq').all();
  assert.deepEqual(scores.map((row) => row.decision), ['queued', 'dropped', 'queued']);
  // 分数达到 urgentScore 的条目不等时间窗
  const eager = new AttentionPolicy({ urgentScore: Number(scores[2].score) }).plan(pending(), clock.now(), context)!;
  assert.equal(eager.reason, 'urgent');

  const queued = () => pending().filter((item) => !first.dropped!.some((drop) => drop.observationSeq === item.observationSeq));
  clock.advance(9 * 60_000);
  assert.equal(policy.plan(queued(), clock.now(), context)?.observationSeqs.length ?? 0, 0);
  clock.advance(60_000);
  const windowed = policy.plan(queued(), clock.now(), context)!;
  assert.equal(windowed.reason, 'window_elapsed');
  assert.equal(windowed.observationSeqs.length, 2);

  recordObservation(storage, 'Please check the runtime identity.', clock.now());
  const urgent = policy.plan(queued(), clock.now(), context)!;
  assert.equal(urgent.reason, 'urgent');
  assert.equal(urgent.observationSeqs.length, 3);

  // 预算不足 20% 时提高阈值：同样新颖的条目也会被丢弃
  feed('Kubernetes certificates', 'Kubernetes certificates expire after clock skew in multi-region clusters with strict mode.');
  const degraded = new AttentionPolicy({ batchSize: 1 }).plan(pending(), clock.now(), { storage, budgetRemaining: 0.1 })!;
  assert.equal(degraded.dropped?.length, 1);
  assert.equal(policy.plan(queued(), clock.now(), { storage, budgetRemaining: 0 })?.observationSeqs.length ?? 0, 0);
});

test('remaining budget is read per UTC day from settled and pending leases', (t) => {
  const { clock, storage } = setup(t, 10);
  const kernel = new LifeKernel(storage, clock);
  const session = kernel.claim();
  const resources = new ResourceManager(storage, () => clock.now(), new Set(['cognition.pi']));
  resources.charge(session, 'cognition.pi', 3);
  assert.equal(budgetRemaining(storage, clock.now()), 0.7);
  clock.advance(86_400_000);
  assert.equal(budgetRemaining(storage, clock.now()), 1);
});

async function runNoteGoals(t: { after(fn: () => void): void }, script: (turn: MockTurn) => MockStep, titles: string[],
  goalRules: Record<string, number> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'perennis-goal-rules-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { clock, storage } = setup(t);
  for (const title of titles) {
    recordFeedItem(storage, { source: 'fixture', url: 'https://example.invalid', title, content: article(title) }, clock.now());
  }
  const stop = new AbortController();
  const running = runRuntime(storage, { clock, signal: stop.signal, autonomy: {
    provider: new MockCognitionProvider(script), notes: new NotesWorkspace(root), allowSourceSnapshots: true, goalRules,
  } });
  try {
    for (let tick = 0; tick < 400 && storage.readEvents(0, 10_000).filter((event) => event.type === 'cognition.completed').length <
      titles.length; tick += 1) {
      clock.advance(250);
      await setImmediate();
    }
    await setImmediate();
  } finally {
    stop.abort();
    await running;
  }
  return storage;
}

test('failed note goals cool down their note, and repeated identical failures open the circuit breaker', { timeout: 5_000 }, async (t) => {
  const proposals: string[] = [];
  // 每次唤醒都为同一篇笔记提目标，接受后不写笔记就结束
  const storage = await runNoteGoals(t, ({ turn, outcomes }) => {
    if (turn === 0) {
      return { toolCalls: [{ name: 'propose_goal', args: {
        // 第二次唤醒复用第一次失败的笔记路径，应被冷却拒绝；之后换路径，失败三次后熔断
        title: 'Record', rationale: 'r', capability: 'write_note', notePath: `notes/topic-${['a', 'a', 'b', 'c', 'd', 'e'][proposals.length]}.md`,
      } }] };
    }
    const result = outcomes[0]?.result as { status?: string; reason?: string } | undefined;
    proposals.push(result?.status === 'rejected' ? `rejected: ${result.reason}` : String(result?.status));
    return { text: 'Stopping without a note.' };
  }, ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta']);

  const failed = storage.readEvents(0, 10_000).filter((event) => event.type === 'goal.failed');
  assert.ok(failed.length >= 3);
  assert.equal((failed[0].payload as { signature: string }).signature, 'write_note:no_verified_action');
  const breaker = storage.readEvents(0, 10_000).find((event) => event.type === 'regulation.breaker_opened');
  assert.ok(breaker, 'three identical failures should open the breaker');
  assert.ok(proposals.some((entry) => /cooling down/.test(entry)), proposals.join('\n'));
  assert.ok(proposals.some((entry) => /paused until/.test(entry)), proposals.join('\n'));
  assert.equal(storage.db.prepare('SELECT capability FROM circuit_breakers').get()?.capability, 'write_note');
});

test('the active goal limit rejects goals beyond the limit within one wake', { timeout: 5_000 }, async (t) => {
  let outcome = '';
  await runNoteGoals(t, ({ turn, outcomes }) => {
    if (turn === 0) {
      return { toolCalls: [{ name: 'propose_goal', args: { title: 'One', rationale: 'r', capability: 'write_note', notePath: 'notes/one.md' } }] };
    }
    outcome = String((outcomes[0]?.result as { reason?: string })?.reason ?? (outcomes[0]?.result as { status?: string })?.status);
    return { text: 'done' };
  }, ['alpha'], { maxActiveGoals: 0 });
  assert.match(outcome, /Too many goals are in progress \(limit 0\)/);
});
