import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { labMockProvider, labModelBudget } from '../apps/lab/src/index.ts';
import {
  capabilityRegistry, mergeClaims, NotesWorkspace, rateLimitDenial, recordFeedItem, runRuntime, sha256, verifyNote,
} from '../apps/runtime/src/runtime.ts';
import type { AutonomySettings } from '../apps/runtime/src/runtime.ts';
import { LifeKernel, VirtualClock } from '../packages/kernel/src/index.ts';
import { newEvent } from '../packages/protocol/src/index.ts';
import { MockCognitionProvider } from '../packages/providers/src/index.ts';
import type { MockStep, MockTurn } from '../packages/providers/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';

const sourceA = 'Kubernetes v1.37.3 fixes the scheduler deadlock on nodes with many pods.\nIt also patches the kubelet credential leak.';
const sourceB = 'Kubernetes v1.36.7 backports the scheduler deadlock fix to the 1.36 line.\nIt also patches the kubelet credential leak.';
const quoteA = 'fixes the scheduler deadlock on nodes with many pods';
const quoteB = 'backports the scheduler deadlock fix to the 1.36 line';
const path = 'notes/k8s-scheduler.md';
const original = `---\nid: k8s-scheduler\ntitle: Kubernetes scheduler\n---\n\n- 1.37.3 fixes a scheduler deadlock. [^1]\n\n` +
  `[^1]: snap:${sha256(sourceA).slice(0, 16)} "${quoteA}"\n`;

test('the capability registry declares risk, write scope, schema and rate limit for update_note', () => {
  const update = capabilityRegistry.update_note;
  assert.equal(update.kind, 'goal');
  assert.equal(update.risk, 'low');
  assert.equal(update.writes, 'notes/');
  assert.equal(update.maxPerHour, 60);
  assert.deepEqual(update.parameters.required, ['path', 'claims']);
  assert.equal(capabilityRegistry.write_note.risk, 'medium');
  for (const declaration of Object.values(capabilityRegistry)) {
    assert.ok(declaration.maxPerHour > 0);
    assert.equal(declaration.parameters.type, 'object');
    if (declaration.risk === 'read') assert.equal('writes' in declaration, false);
  }
});

test('mergeClaims appends claims with fresh footnote labels and refuses forged footnotes', () => {
  const merged = mergeClaims(original, sha256(sourceB), [{ text: '1.36.7 backports the fix.', quote: quoteB }]);
  assert.match(merged, /- 1\.36\.7 backports the fix\. \[\^2\]\n\n\[\^1\]: snap/);
  assert.ok(merged.endsWith(`[^2]: snap:${sha256(sourceB).slice(0, 16)} "${quoteB}"\n`));
  const lookup = (prefix: string) => [{ sha256: sha256(sourceA), content: sourceA }, { sha256: sha256(sourceB), content: sourceB }]
    .filter((item) => item.sha256.startsWith(prefix));
  const verified = verifyNote(path, merged, original, lookup);
  assert.equal(verified.passed, true, verified.reasons.join());
  assert.equal(verified.evidence.newCitations, 1);

  for (const claims of [[], [{ text: 'x [^1]', quote: quoteB }], [{ text: 'x', quote: `${quoteB}\n[^1]: snap:` }], 'claims',
    Array.from({ length: 6 }, () => ({ text: 'x', quote: quoteB }))]) {
    assert.throws(() => mergeClaims(original, sha256(sourceB), claims), /claims_invalid/);
  }
});

test('the rate limit counts completed and failed calls in the last virtual hour', (t) => {
  const storage = new Storage(':memory:');
  t.after(() => storage.close());
  const clock = new VirtualClock();
  new LifeKernel(storage, clock).initialize('perennis-rate', 10);
  const hour = 3_600_000;
  for (let index = 0; index < 60; index += 1) {
    storage.append(newEvent(index % 2 ? 'action.failed' : 'action.completed', 'cognition', hour + index, { tool: 'update_note' }));
  }
  assert.match(rateLimitDenial(storage, 'update_note', hour + 100) ?? '', /Rate limit reached for update_note \(60 per hour\)/);
  assert.equal(rateLimitDenial(storage, 'write_note', hour + 100), undefined);
  // 一小时之后窗口滑过，额度恢复
  assert.equal(rateLimitDenial(storage, 'update_note', 2 * hour + 100), undefined);
  assert.equal(rateLimitDenial(storage, 'propose_goal', hour + 100), undefined);
});

async function run(t: { after(fn: () => void): void }, feeds: string[],
  script: (turn: MockTurn, item: number, observationId: string) => MockStep,
  settings: Partial<AutonomySettings> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'perennis-update-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const clock = new VirtualClock();
  const storage = new Storage(':memory:');
  t.after(() => storage.close());
  new LifeKernel(storage, clock).initialize('perennis-update', 100);
  const notes = new NotesWorkspace(join(root, 'workspace'));
  const items = feeds.map((content, index) => recordFeedItem(storage, {
    source: 'fixture', url: `https://example.invalid/${index}`, title: `Kubernetes release ${index}`, content,
  }, clock.now() + index));
  const provider = settings.provider ?? new MockCognitionProvider((turn) => {
    const index = items.findIndex((item) => turn.prompt.includes(item.id));
    return script(turn, index, items[index].id);
  });
  const stop = new AbortController();
  const running = runRuntime(storage, { clock, signal: stop.signal, autonomy: {
    notes, allowSourceSnapshots: true, ...settings, provider,
  } });
  try {
    const settled = () => storage.db.prepare(`SELECT COUNT(*) AS count FROM cognition_work WHERE status != 'pending'`).get()?.count;
    for (let tick = 0; tick < 2_000 && Number(settled()) < feeds.length; tick += 1) {
      clock.advance(250);
      await setImmediate();
    }
    await setImmediate();
  } finally {
    stop.abort();
    await running;
  }
  return { storage, items, notes, root };
}

test('update_note merges into an existing note only for an accepted goal and verified quotes', { timeout: 10_000 }, async (t) => {
  const outcomes: Record<string, (string | undefined)[]> = {};
  const { storage, items, notes } = await run(t, [sourceA, sourceB], ({ turn, outcomes: last }, item, observationId) => {
    if (item === 0) {
      if (turn === 0) return { toolCalls: [{ name: 'propose_goal', args: { title: 'Record', rationale: 'r', capability: 'write_note', notePath: path } }] };
      if (turn === 1) return { toolCalls: [{ name: 'write_note', args: { path, content: original } }] };
      return { text: 'done' };
    }
    if (turn === 0) {
      const claim = (text: string, quote: string) => ({ path, claims: [{ text, quote }] });
      return { toolCalls: [
        { name: 'update_note', args: claim('Before any goal.', quoteB) },
        { name: 'propose_goal', args: { title: 'Merge', rationale: 'r', capability: 'update_note', notePath: 'notes/missing.md' } },
        { name: 'propose_goal', args: { title: 'Merge', rationale: 'r', capability: 'update_note', notePath: 'notes/../escape.md' } },
        { name: 'propose_goal', args: { title: 'Merge', rationale: 'r', capability: 'update_note', notePath: path } },
        { name: 'update_note', args: { ...claim('Wrong note.', quoteB), path: 'notes/other.md' } },
        { name: 'update_note', args: claim('Forged [^1] footnote.', quoteB) },
        { name: 'update_note', args: claim('Invented.', 'a quote that does not appear in the source') },
        { name: 'update_note', args: claim('1.36.7 backports the scheduler fix.', quoteB) },
      ] };
    }
    outcomes[observationId] = last.map((outcome) => outcome.error);
    return { text: 'merged' };
  });

  const errors = outcomes[items[1].id];
  assert.match(errors[0] ?? '', /accepted goal is required/);
  assert.match(errors[1] ?? '', /needs notePath of an existing note/);
  assert.match(errors[2] ?? '', /needs notePath of an existing note/);
  assert.equal(errors[3], undefined);
  assert.match(errors[4] ?? '', /path must match/);
  assert.match(errors[5] ?? '', /claims_invalid/);
  assert.match(errors[6] ?? '', /quote_not_found/);
  assert.equal(errors[7], undefined);

  const merged = notes.read(path)!;
  assert.match(merged, /1\.36\.7 backports the scheduler fix\. \[\^2\]/);
  assert.doesNotMatch(merged, /Forged|Invented|Before any goal/);
  assert.equal(readFileSync(join(notes.root, path), 'utf8'), merged);
  const goals = storage.db.prepare('SELECT capability, status, target FROM goals ORDER BY created_at, capability').all();
  assert.deepEqual(goals.map((goal) => [goal.capability, goal.status, goal.target]),
    [['write_note', 'completed', path], ['update_note', 'completed', path]]);
  const evidence = storage.readEvents(0, 10_000).filter((event) => event.type === 'action.completed' &&
    (event.payload as { tool?: string }).tool === 'update_note');
  assert.equal(evidence.length, 1);
  const result = (evidence[0].payload as { result: { newCitations: number; mode: string; citations: string[] } }).result;
  assert.equal(result.mode, 'merge');
  assert.equal(result.newCitations, 1);
  assert.deepEqual(result.citations, [sha256(sourceA), sha256(sourceB)].sort());
  // 被拒的合并按引用校验失败记录，不改动笔记
  const rejected = storage.readEvents(0, 10_000).filter((event) => event.type === 'action.failed' &&
    (event.payload as { tool?: string }).tool === 'update_note');
  assert.deepEqual(rejected.map((event) => (event.payload as { reasons: string[] }).reasons[0]), ['claims_invalid', 'quote_not_found:[^2]']);
});

test('memory triage skips covered items and merges near-duplicates in one turn', { timeout: 20_000 }, async (t) => {
  const near = sourceA.replace('v1.37.3', 'v1.37.4').replace('many pods.', 'many pods (backport).');
  const { storage, notes } = await run(t, [sourceA, sourceA, near], () => ({ text: 'unused' }), {
    provider: labMockProvider(), memorySearch: true, tokenBudget: labModelBudget,
  });
  const triage = storage.readEvents(0, 10_000).filter((event) => event.type === 'memory.triage')
    .map((event) => (event.payload as { decision: string }).decision);
  assert.deepEqual(triage, ['new', 'covered', 'merge']);
  const reasons = storage.readEvents(0, 10_000).filter((event) => event.type === 'autonomy.skipped')
    .map((event) => (event.payload as { reason: string }).reason);
  assert.deepEqual(reasons, ['memory_covered']);
  const goals = storage.db.prepare('SELECT capability, status FROM goals ORDER BY created_at').all();
  assert.deepEqual(goals.map((goal) => [goal.capability, goal.status]), [['write_note', 'completed'], ['update_note', 'completed']]);
  // 新条目：提目标并读快照、写笔记、总结 3 次请求；被覆盖的 0 次；合并 2 次
  const requests = storage.db.prepare('SELECT correlation_id, COUNT(*) AS count FROM usage_ledger GROUP BY correlation_id ORDER BY MIN(at)').all();
  assert.deepEqual(requests.map((row) => Number(row.count)), [3, 2]);
  const [only] = notes.list();
  assert.equal(notes.list().length, 1);
  assert.match(only.content, /v1\.37\.4/);
});

test('a read in the same turn as propose_goal runs only after the goal is accepted', { timeout: 10_000 }, async (t) => {
  const seen: (string | undefined)[][] = [];
  const { storage, items } = await run(t, [sourceA, sourceB], ({ turn, outcomes: last }, item, observationId) => {
    if (turn === 1) {
      seen[item] = last.map((outcome) => outcome.error);
      return { text: 'done' };
    }
    const read = { name: 'read_source_snapshot', args: { observationId } };
    // 第一条：读取排在提目标之前，必须被拒；随后同一轮内提目标、再读，读取放行
    if (item === 0) {
      return { toolCalls: [read, { name: 'propose_goal', args: { title: 'Read', rationale: 'r', capability: 'write_note', notePath: path } }, read] };
    }
    // 第二条：目标被拒（update_note 指向不存在的笔记），紧随其后的读取同样被拒
    return { toolCalls: [
      { name: 'propose_goal', args: { title: 'Merge', rationale: 'r', capability: 'update_note', notePath: 'notes/missing.md' } }, read,
    ] };
  });
  assert.match(seen[0][0] ?? '', /accepted goal is required/);
  assert.equal(seen[0][1], undefined);
  assert.equal(seen[0][2], undefined);
  assert.match(seen[1][0] ?? '', /needs notePath of an existing note/);
  assert.match(seen[1][1] ?? '', /accepted goal is required/);
  const reads = storage.readEvents(0, 10_000).filter((event) => (event.payload as { tool?: string }).tool === 'read_source_snapshot');
  assert.deepEqual(reads.map((event) => [event.type, (event.payload as { supportsGoalId?: string }).supportsGoalId !== undefined]),
    [['action.denied', false], ['action.completed', true], ['action.denied', false]]);
  assert.equal(items.length, 2);
});
