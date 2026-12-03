import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { LifeKernel, VirtualClock } from '../packages/kernel/src/index.ts';
import { newEvent } from '../packages/protocol/src/index.ts';
import type { Experience, ExperienceOutcome, LifeEvent, SkillCompileRequest } from '../packages/protocol/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';
import { MockCognitionProvider } from '../packages/providers/src/index.ts';
import { ExperienceCompiler } from '../apps/runtime/src/skill-compiler.ts';
import { SkillGateway } from '../apps/runtime/src/skill-gateway.ts';
import { runCognition } from '../apps/runtime/src/cognition.ts';
import { defaultModelBudget, recordObservation, runRuntime } from '../apps/runtime/src/runtime.ts';

const owner = 'p4-owner';
const env = 'fixture-env-1';
const effect = 'classify.fixture';
const at = Date.UTC(2026, 9, 1);

function useStorage(storage: Storage) {
  const clock = new VirtualClock(at);
  const kernel = new LifeKernel(storage, clock);
  if (!storage.readRuntime()) kernel.initialize(owner, 1_000);
  return { storage, clock, kernel, compiler: new ExperienceCompiler(storage, clock) };
}
type Fixture = ReturnType<typeof useStorage>;

function event(f: Fixture, type: string, payload: Parameters<typeof newEvent>[3], source = 'fixture.verifier') {
  const value = newEvent(type, source, f.clock.now(), payload);
  f.storage.append(value);
  return value.id;
}

function cases(f: Fixture, skillId: string, options: {
  action?: string; badHoldout?: boolean; author?: string; grants?: string[];
} = {}): { request: SkillCompileRequest; samples: Experience[] } {
  const author = options.author ?? owner;
  const action = options.action ?? 'route-approved';
  const make = (lane: string, outcome: ExperienceOutcome) => {
    const beforeId = event(f, 'fixture.before', { lane });
    const actionId = event(f, 'fixture.action', { action });
    const afterId = event(f, 'fixture.after', { observed: outcome });
    const verificationId = event(f, 'fixture.oracle', { expected: outcome });
    for (const id of [beforeId, actionId, afterId, verificationId]) for (const grant of options.grants ?? []) {
      f.storage.memory.governance.change(owner, 'event', id, at, grant, true);
    }
    return f.compiler.experience.captureTrial({
      ownerId: author, beforeId, actionId, afterId, verificationId, effect, action, environmentVersion: env, features: { lane },
    }, { id: 'independent-fixture-oracle', evaluate: ({ after, verification }) => {
      assert.equal(after.type, 'fixture.after');
      assert.deepEqual(after.payload, { observed: outcome });
      assert.deepEqual(verification.payload, { expected: outcome });
      return outcome;
    } });
  };
  const training = [make('known', 'success'), make('known', 'success'), make('unsafe', 'failure'),
    make('unknown', 'unknown'), make('partial', 'partial')];
  const holdout = [make('known', 'success'), make(options.badHoldout ? 'known' : 'unsafe', 'failure')];
  return { request: { ownerId: author, skillId, name: skillId, effect, environmentVersion: env, featureKeys: ['lane'],
    training: training.map(({ id }) => id), holdout: holdout.map(({ id }) => id), dependencies: [] }, samples: [...training, ...holdout] };
}

function publish(f: Fixture, request: SkillCompileRequest) {
  const job = f.compiler.enqueue(request);
  const attempt = f.compiler.prepare(job);
  assert.equal(f.compiler.verify(attempt).verdict, 'pass');
  const result = f.compiler.registry.publish(attempt);
  assert.equal(result.status, 'published');
  return { ...result, job, attempt };
}

function drain(f: Fixture, limit = 1) {
  for (let i = 0; i < 500; i++) if (f.compiler.registry.propagate(limit) === 0) return;
  assert.fail('The revocation cursor did not reach the end of the journal');
}

test('P4 发布门禁 requires independent holdout, uses background leases and publishes once with reverse edges and outbox', (t) => {
  const f = useStorage(new Storage(':memory:'));
  t.after(() => f.storage.close());
  const { compiler, storage } = f;
  const valid = cases(f, 'classifier');
  const job = compiler.enqueue(valid.request);
  assert.equal(compiler.enqueue({ ...valid.request, training: [...valid.request.training].reverse() }), job);
  assert.throws(() => compiler.enqueue({ ...valid.request, holdout: valid.request.training.slice(0, 2) }), /Repeated/);
  assert.throws(() => compiler.enqueue({ ...valid.request, training: valid.request.holdout, holdout: valid.request.training }), /Holdout/);
  const candidate = compiler.prepare(job);
  assert.equal(compiler.prepare(job), candidate);
  assert.deepEqual(compiler.registry.publish(candidate), { status: 'verification_required' });
  assert.equal(compiler.registry.active(owner, valid.request.skillId), undefined);
  const session = f.kernel.claim();
  assert.deepEqual(compiler.work(session, new AbortController().signal, job), { attempt: candidate, verdict: 'pass' });
  const report = compiler.verify(candidate);
  assert.equal(report.metrics.eligible, 2);
  assert.equal(report.metrics.skillCorrect, 2);
  assert.deepEqual(compiler.work(session, new AbortController().signal, job), { attempt: candidate, verdict: 'pass' });
  assert.equal(storage.db.prepare("SELECT count(*) AS n FROM resource_leases WHERE lane='background' AND actual=1").get()?.n, 1);
  storage.db.exec(`
    CREATE TEMP TRIGGER fail_publication_outbox BEFORE INSERT ON memory_outbox
    BEGIN SELECT RAISE(ABORT,'outbox fixture failure'); END;
  `);
  assert.throws(() => compiler.registry.publish(candidate), /outbox fixture failure/);
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM skill_versions').get()?.n, 0);
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM skill_source_edges').get()?.n, 0);
  storage.db.exec('DROP TRIGGER fail_publication_outbox');
  const receipt = compiler.registry.publish(candidate);
  assert.equal(receipt.status, 'published');
  assert.deepEqual(compiler.registry.publish(candidate), receipt);
  assert.equal(compiler.registry.active(owner, valid.request.skillId)?.manifest.ref.version, 1);
  assert.equal(compiler.registry.search(owner, effect, env).length, 1);
  assert.equal(compiler.registry.search(owner, effect, 'different-environment').length, 0);
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM skill_source_edges').get()?.n, valid.samples.length * 4);
  assert.equal(storage.db.prepare('SELECT published FROM memory_outbox WHERE event_seq=?').get(BigInt(receipt.commitSeq))?.published, 0);
  storage.memory.flushIndex();
  assert.equal(storage.db.prepare('SELECT published FROM memory_outbox WHERE event_seq=?').get(BigInt(receipt.commitSeq))?.published, 1);

  const second = cases(f, 'classifier', { action: 'another-route' });
  const competing = cases(f, 'classifier', { action: 'third-route' });
  const firstTry = compiler.prepare(compiler.enqueue(second.request));
  const competingJob = compiler.enqueue(competing.request);
  const secondTry = compiler.prepare(competingJob);
  assert.equal(compiler.verify(firstTry).verdict, 'pass');
  assert.equal(compiler.verify(secondTry).verdict, 'pass');
  assert.equal(compiler.registry.publish(firstTry).status, 'published');
  assert.equal(compiler.registry.publish(secondTry).status, 'head_conflict');
  assert.notEqual(compiler.prepare(competingJob), secondTry);

  const wrong = cases(f, 'blocked', { badHoldout: true });
  const rejected = compiler.prepare(compiler.enqueue(wrong.request));
  assert.equal(compiler.verify(rejected).verdict, 'fail');
  assert.ok(compiler.verify(rejected).criticalFailures.includes('unsafe_holdout_action'));
  assert.equal(compiler.registry.publish(rejected).status, 'verification_required');
  assert.equal(compiler.registry.active(owner, 'blocked'), undefined);
  f.kernel.release(session);
});

test('AC-02 证据撤销先于发布 rejects a stale guard and allows a fresh attempt for an unrelated change', (t) => {
  const f = useStorage(new Storage(':memory:'));
  t.after(() => f.storage.close());
  const base = publish(f, cases(f, 'classifier').request);
  for (const mode of ['delete', 'deny'] as const) {
    const sample = cases(f, 'classifier', { action: mode });
    const job = f.compiler.enqueue(sample.request);
    const attempt = f.compiler.prepare(job);
    assert.equal(f.compiler.verify(attempt).verdict, 'pass');
    f.storage.memory.governance.change(owner, 'event', sample.samples[0].before.eventId, at, mode === 'deny' ? owner : undefined, false);
    drain(f);
    assert.equal(f.compiler.registry.publish(attempt).status, 'source_changed');
    assert.equal(f.compiler.registry.publish(attempt).status, 'source_changed');
    assert.equal(f.compiler.registry.active(owner, 'classifier')?.manifest.ref.version, base.ref.version);
    assert.equal(f.compiler.experience.read(owner, sample.samples[0].id), undefined);
  }
  assert.equal(f.storage.db.prepare("SELECT count(*) AS n FROM events WHERE type='memory.artifact_published'").get()?.n, 1);
  const next = cases(f, 'classifier', { action: 'revised' });
  const job = f.compiler.enqueue(next.request);
  const original = f.compiler.prepare(job);
  f.compiler.verify(original);
  const unrelated = event(f, 'fixture.unrelated', {});
  f.storage.memory.governance.change(owner, 'event', unrelated, at);
  assert.equal(f.compiler.registry.publish(original).status, 'source_changed');
  drain(f);
  const refreshed = f.compiler.prepare(job);
  assert.notEqual(refreshed, original);
  assert.equal(f.compiler.verify(refreshed).verdict, 'pass');
  assert.equal(f.compiler.registry.publish(refreshed).status, 'published');
});

for (const mode of ['delete', 'acl'] as const) test(`AC-02 发布先于证据撤销 propagates ${mode} through two owners and resumes after reopen`, (t) => {
  const path = mkdtempSync(join(tmpdir(), 'perennis-p4-revocation-'));
  const db = join(path, 'catalog.sqlite');
  let f = useStorage(new Storage(db, { create: true }));
  t.after(() => {
    f.storage.close();
    rmSync(path, { recursive: true, force: true });
  });
  const team = 'p4-team';
  const downstream = 'p4-downstream';
  const base = cases(f, 'baseline', { grants: [team, downstream] });
  const child = cases(f, 'child', { author: team, grants: [team, downstream] });
  const grandchild = cases(f, 'grandchild', { author: downstream, grants: [downstream] });
  for (const principal of [team, downstream]) f.storage.memory.governance.change(owner, 'memory', 'baseline', at, principal, true);
  f.storage.memory.governance.change(team, 'memory', 'child', at, downstream, true);
  const published = publish(f, base.request);
  const dependent = publish(f, { ...child.request, dependencies: [published.ref] });
  const second = publish(f, { ...grandchild.request, dependencies: [dependent.ref] });
  assert.ok(f.compiler.registry.read(second.ref)?.report.verdict === 'pass');
  assert.equal(f.storage.db.prepare("SELECT count(*) AS n FROM skill_source_edges WHERE source_kind='skill'").get()?.n, 2);
  drain(f);

  const target = base.samples[0].verification.eventId;
  const writer = new Storage(db);
  try {
    writer.memory.governance.change(owner, 'event', target, at, mode === 'acl' ? team : undefined, false);
    // An allow after a deny cannot resurrect versions whose verification crossed the deny.
    if (mode === 'acl') writer.memory.governance.change(owner, 'event', target, at, team, true);
  } finally { writer.close(); }
  assert.equal(f.compiler.registry.active(owner, 'baseline', owner, published.commitSeq), undefined);
  assert.equal(f.compiler.registry.read(dependent.ref), undefined);
  assert.equal(f.compiler.registry.read(second.ref), undefined);
  assert.equal(f.compiler.registry.publish(dependent.attempt).status, 'published');
  assert.equal(f.compiler.registry.head(team, 'child')?.version, 1);
  assert.equal(f.compiler.registry.propagate(1), 1);
  f.storage.close();

  f = useStorage(new Storage(db));
  drain(f);
  assert.equal(f.compiler.registry.head(team, 'child')?.version, null);
  assert.equal(f.compiler.registry.head(downstream, 'grandchild')?.version, null);
  assert.deepEqual(f.compiler.registry.publish(second.attempt), { status: 'published', ref: second.ref, commitSeq: second.commitSeq, active: false });
  assert.equal(f.compiler.registry.read(second.ref), undefined);
  assert.equal(f.compiler.registry.head(owner, 'baseline')?.version, mode === 'delete' ? null : 1);
  assert.equal(f.storage.db.prepare("SELECT count(*) AS n FROM events WHERE type='memory.artifact_published'").get()?.n, 3);
  assert.equal(f.storage.db.prepare("SELECT count(*) AS n FROM skill_source_edges WHERE source_kind='skill'").get()?.n, 2);
});

test('P4 漂移回滚 gates execution and falls back to an approved prior version or no skill', (t) => {
  const f = useStorage(new Storage(':memory:'));
  t.after(() => f.storage.close());
  const stable = publish(f, cases(f, 'versioned', { action: 'old-route' }).request);
  const latest = publish(f, cases(f, 'versioned', { action: 'new-route' }).request);
  const noPrevious = publish(f, cases(f, 'first-only').request);
  const sessionId = f.kernel.claim();
  const gateway = new SkillGateway(f.storage, f.clock, { effects: new Set([effect]), capabilities: new Set(['skill.execute']) });
  const input = { sessionId, skillId: 'versioned', effect, environmentVersion: env, features: { lane: 'known' } };
  assert.throws(() => gateway.decide({ ...input, effect: 'untrusted' }), /denied/);
  assert.deepEqual(gateway.decide({ ...input, environmentVersion: 'wrong' }), { status: 'fallback', reason: 'unavailable' });
  assert.deepEqual(gateway.decide({ ...input, features: { lane: 'unknown' } }), { status: 'fallback', reason: 'not_applicable' });
  assert.throws(() => f.compiler.registry.rollback(owner, 'versioned', 1, 1), /head_conflict/);
  const validate = (record: LifeEvent): ExperienceOutcome => {
    if (!record.payload || typeof record.payload !== 'object' || Array.isArray(record.payload)) throw new Error('Fixture receipt missing');
    return record.payload.measured as ExperienceOutcome;
  };
  const verifier = { id: 'independent-effect-fixture', evaluate: (_decision: string, receipt: LifeEvent) => validate(receipt) };
  const monitor = (id: string, outcome: ExperienceOutcome, expected: number) => {
    const result = gateway.decide({ ...input, skillId: id });
    assert.equal(result.status, 'executed');
    assert.equal(result.ref.version, expected);
    const wrong = event(f, 'fixture.outcome', { runId: 'other', measured: outcome });
    assert.throws(() => gateway.verifyExecution(result.runId, wrong, verifier), /Independent/);
    const receipt = event(f, 'fixture.outcome', { runId: result.runId, measured: outcome });
    assert.equal(gateway.verifyExecution(result.runId, receipt, verifier), outcome);
    assert.equal(gateway.verifyExecution(result.runId, receipt, verifier), outcome);
    return receipt;
  };
  for (const active of [latest, noPrevious]) {
    const id = active.ref.id;
    for (let i = 0; i < 16; i++) monitor(id, 'success', active.ref.version);
    monitor(id, 'unknown', active.ref.version);
    monitor(id, 'partial', active.ref.version);
    for (let i = 0; i < 4; i++) monitor(id, 'failure', active.ref.version);
  }
  const rolledBack = gateway.decide(input);
  assert.equal(rolledBack.status, 'executed');
  assert.equal(rolledBack.action, 'old-route');
  assert.deepEqual(rolledBack.ref, stable.ref);
  assert.deepEqual(gateway.decide({ ...input, skillId: noPrevious.ref.id }), { status: 'fallback', reason: 'unavailable' });
  assert.equal(f.compiler.registry.read(latest.ref), undefined);
  assert.equal(f.storage.db.prepare("SELECT count(*) AS n FROM events WHERE type='skill.drift_detected'").get()?.n, 2);
  assert.equal(f.storage.db.prepare("SELECT count(*) AS n FROM events WHERE type='skill.execution_verified'").get()?.n, 44);
  assert.equal(f.storage.db.prepare('SELECT count(*) AS n FROM skill_drift WHERE json_extract(metrics,\'$.recentSuccesses\')=4').get()?.n, 2);
  const revision = publish(f, cases(f, 'versioned', { action: 'revalidated-route' }).request);
  assert.equal(revision.ref.version, 3);
  const manual = f.compiler.registry.rollback(owner, 'versioned', 3, 1);
  assert.equal(manual?.manifest.ref.version, 1);
  assert.equal(f.compiler.registry.read(revision.ref), undefined);
  f.kernel.release(sessionId);
});

test('P4 runtime imports a real completion and an unverified terminal failure once', async (t) => {
  const f = useStorage(new Storage(':memory:'));
  t.after(() => f.storage.close());
  const good = recordObservation(f.storage, 'Capture the verified identity.', at);
  const unknown = recordObservation(f.storage, 'Leave this observation unverified.', at);
  const statusTool = 'read_runtime_status';
  const provider = new MockCognitionProvider(({ turn, prompt }) => {
    if (turn === 0) return { toolCalls: [{ name: 'propose_goal', args: {
      title: 'Observe local identity', rationale: 'Record an authoritative observation.', capability: statusTool,
    } }] };
    if (turn === 1 && !prompt.includes('Leave this observation unverified.')) return { toolCalls: [{ name: statusTool, args: {} }] };
    return { text: 'Finished.' };
  });
  const stop = new AbortController();
  const daemon = runRuntime(f.storage, { clock: f.clock, signal: stop.signal, skillLearning: true,
    timing: { sensorsMs: 250 }, autonomy: { provider, allowRuntimeStatus: true } });
  const captured = (id: string) => {
    const event = f.storage.readEvents(0, 2_000).find((entry) => entry.correlationId === id &&
      (entry.type === 'experience.recorded' || entry.type === 'goal.failed'));
    return event && f.compiler.experience.read(owner, event.id);
  };
  try {
    for (let i = 0; i < 80 && (!captured(good.id) || !captured(unknown.id)); i++) {
      f.clock.advance(150);
      await setImmediate();
    }
    const success = captured(good.id);
    const unverified = captured(unknown.id);
    assert.equal(success?.outcome, 'success');
    assert.equal(success?.before.eventId, good.id);
    assert.equal(success?.after.eventId && f.storage.readEvent(success.after.eventId)?.type, 'goal.completed');
    assert.equal(unverified?.outcome, 'unknown');
    assert.equal(f.compiler.experience.importRuntime(), 0);
    assert.equal(f.storage.db.prepare('SELECT count(*) AS n FROM skill_experiences').get()?.n, 2);
  } finally {
    stop.abort();
    await daemon;
  }
});

test('P4 skill discovery tools expose eligible manifests and reuse the current governance fence', async (t) => {
  const f = useStorage(new Storage(':memory:'));
  t.after(() => f.storage.close());
  const source = cases(f, 'available');
  const approved = publish(f, source.request);
  const provider = new MockCognitionProvider(({ turn, toolNames, outcomes }) => {
    assert.ok(toolNames.includes('skill_search') && toolNames.includes('skill_describe'));
    assert.ok(!toolNames.includes('skill_execute'));
    if (turn === 0) return { toolCalls: [{ name: 'skill_search', args: { effect, environment: env } }] };
    if (turn === 1) {
      assert.match(JSON.stringify(outcomes[0].result), /available/);
      return { toolCalls: [{ name: 'skill_describe', args: { id: approved.ref.id, version: approved.ref.version } }] };
    }
    assert.match(JSON.stringify(outcomes[0].result), /decision-table-v1/);
    assert.doesNotMatch(JSON.stringify(outcomes[0].result), /route-approved/);
    return { text: 'done' };
  });
  const sessionId = f.kernel.claim();
  const run = (provider: MockCognitionProvider) => runCognition(f.storage, sessionId, () => f.clock.now(),
    new AbortController().signal, { prompt: 'Look up a skill.', provider, skillDiscovery: true, tokenBudget: defaultModelBudget });
  assert.equal((await run(provider)).text, 'done');
  f.storage.memory.governance.change(owner, 'event', source.samples[0].before.eventId, at);
  const revoked = new MockCognitionProvider(({ turn, outcomes }) => {
    if (turn === 0) return { toolCalls: [{ name: 'skill_describe', args: { id: approved.ref.id, version: approved.ref.version } }] };
    assert.deepEqual(outcomes[0].result, { skill: null });
    return { text: 'withheld' };
  });
  assert.equal((await run(revoked)).text, 'withheld');
  const gateway = new SkillGateway(f.storage, f.clock, { effects: new Set([effect]), capabilities: new Set(['skill.execute']) });
  assert.deepEqual(gateway.decide({ sessionId, skillId: approved.ref.id, effect, environmentVersion: env, features: { lane: 'known' } }),
    { status: 'fallback', reason: 'unavailable' });
  f.kernel.release(sessionId);
});
