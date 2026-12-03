import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LifeKernel, VirtualClock } from '../packages/kernel/src/index.ts';
import { describeExperience, newEvent } from '../packages/protocol/src/index.ts';
import type { ExperienceOutcome, SkillCompileRequest, SkillFeatures } from '../packages/protocol/src/index.ts';
import { SqliteMemoryRepository, Storage } from '../packages/storage/src/index.ts';
import { ContinuousLearning } from '../apps/runtime/src/continuous-learning.ts';
import { CognitiveMemory, defaultSearchBudget } from '../apps/runtime/src/memory.ts';
import { SchemaInduction } from '../apps/runtime/src/schema-induction.ts';
import { ExperienceCompiler } from '../apps/runtime/src/skill-compiler.ts';
import { SkillGateway } from '../apps/runtime/src/skill-gateway.ts';
import { SkillRevalidation } from '../apps/runtime/src/skill-revalidation.ts';

const owner = 'learning-fixture';
const env = 'env-2026-1';
const effect = 'classify.fixture';
const at = Date.UTC(2026, 10, 1);
const scope = { ownerId: owner, effect, environmentVersion: env };

function fixture(storage = new Storage(':memory:'), clock = new VirtualClock(at)) {
  const kernel = new LifeKernel(storage, clock);
  if (!storage.readRuntime()) kernel.initialize(owner, 1_000);
  return { storage, clock, kernel, learning: new ContinuousLearning(storage, clock), memory: new SqliteMemoryRepository(storage, clock),
    schema: new SchemaInduction(storage, clock), compiler: new ExperienceCompiler(storage, clock),
    revalidation: new SkillRevalidation(storage, clock) };
}
type Fixture = ReturnType<typeof fixture>;

function event(f: Fixture, type: string, payload: Parameters<typeof newEvent>[3]) {
  const value = newEvent(type, 'independent-fixture', f.clock.now(), payload);
  f.storage.append(value);
  return value.id;
}

function stage(f: Fixture, features: SkillFeatures, action: string, outcome: ExperienceOutcome, environmentVersion = env) {
  const input = {
    ...scope, environmentVersion, features, action, beforeId: event(f, 'fixture.before', {}),
    actionId: event(f, 'fixture.action', { action }), afterId: event(f, 'fixture.after', {}),
    verificationId: event(f, 'fixture.verified', { measured: outcome }),
  };
  return (current = f) => current.learning.experiences.captureTrial(input, { id: 'fixture-verifier', evaluate: ({ verification }) => {
    assert.equal(verification.type, 'fixture.verified');
    return outcome;
  } });
}

function drain(f: Fixture, limit = 8) {
  for (let i = 0; i < 100; i++) if (!f.learning.process(limit)) return;
  assert.fail('Learning projection did not catch up');
}

function schemaCases(f: Fixture, features: SkillFeatures, action = 'route-a', environment = env) {
  const training = Array.from({ length: 10 }, () => stage(f, features, action, 'success', environment)());
  f.clock.advance(10);
  const trainUntil = f.clock.now();
  const holdout = [stage(f, features, action, 'success', environment)(), stage(f, features, action, 'success', environment)(),
    stage(f, features, 'alternate', 'failure', environment)()];
  return { input: { ownerId: owner, clusterId: describeExperience(training[0]).id, trainUntil }, training, holdout };
}

function skillCases(f: Fixture, action: string, environmentVersion = env) {
  const features = { lane: 'normal' };
  const training = ['normal', 'normal'].map(() => stage(f, features, action, 'success', environmentVersion)().id);
  f.clock.advance(1);
  const holdout = [stage(f, features, action, 'success', environmentVersion)().id,
    stage(f, { lane: 'excluded' }, action, 'failure', environmentVersion)().id];
  return { training, holdout };
}

function publishSkill(f: Fixture, input: SkillCompileRequest) {
  const attempt = f.compiler.prepare(f.compiler.enqueue(input));
  assert.equal(f.compiler.verify(attempt).verdict, 'pass');
  assert.equal(f.compiler.registry.publish(attempt).status, 'published');
}

test('P5 时间切分回放 freezes scope and known-through, includes the cut in holdout, and resumes clusters after reopening', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'perennis-training-'));
  const path = join(root, 'catalog.sqlite');
  let f = fixture(new Storage(path, { create: true }));
  t.after(() => { f.storage.close(); rmSync(root, { recursive: true, force: true }); });
  const set = schemaCases(f, { lane: 'normal', latency: 100 });
  stage(f, { lane: 'normal', latency: 110 }, 'route-a', 'unknown')();
  const late = stage(f, { lane: 'normal', latency: 110 }, 'route-a', 'failure');
  const cut = f.memory.currentCommitSeq();
  assert.equal(f.learning.process(3), 3);
  assert.throws(() => f.schema.replay({ ...set.input, knownThrough: cut }), /catching up/);
  f.storage.close();
  f = fixture(new Storage(path), f.clock);
  drain(f, 2);
  const report = f.schema.replay({ ...set.input, knownThrough: cut });
  assert.equal(report.status, 'pass');
  assert.equal(report.training, 10);
  assert.equal(report.heldOut, 3);
  assert.equal(report.heldOutSupport, 2);
  assert.equal(report.alternativeFailures, 1);
  const stats = f.learning.cluster(owner, set.input.clusterId)!;
  assert.deepEqual(stats.outcomes, { success: 12, failure: 1, partial: 0, unknown: 1 });
  assert.ok(stats.variance.latency > 0);
  assert.ok(stats.samples.failure.includes(set.holdout[2].id));
  const available = late(f);
  assert.ok(BigInt(available.commitSeq) <= BigInt(cut), 'the verifier event was already in the Catalog');
  assert.equal(late(f).id, available.id, 'the ingestion receipt is immutable on retry');
  drain(f);
  assert.equal(f.learning.cluster(owner, set.input.clusterId)?.count, 15);
  assert.deepEqual(f.schema.replay({ ...set.input, knownThrough: cut }), report, 'the late derived experience cannot leak into the old cutoff');
  assert.equal(f.schema.replay(set.input).status, 'disputed');
  assert.throws(() => f.schema.publish({ ...set.input, knownThrough: cut }), /historical replay/);
  const future = stage(f, { lane: 'future' }, 'later', 'success')();
  drain(f);
  assert.throws(() => f.schema.replay({ ...set.input, knownThrough: cut, clusterId: describeExperience(future).id }),
    /unavailable at this snapshot/);
});

test('P5 反例 propagates through pinned schema ancestors, lowers confidence, and requires fresh revalidation', async (t) => {
  const f = fixture();
  t.after(() => f.storage.close());
  const base = schemaCases(f, { lane: 'base' });
  drain(f);
  const root = f.schema.publish(base.input);
  assert.equal(root.report.status, 'pass');
  assert.ok(root.ref && root.commitSeq);
  assert.deepEqual(f.schema.publish(base.input).ref, root.ref);
  const middleCases = schemaCases(f, { lane: 'child' });
  drain(f);
  const middle = f.schema.publish({ ...middleCases.input, dependencies: [root.ref] });
  assert.ok(middle.ref);
  const leafCases = schemaCases(f, { lane: 'leaf' });
  drain(f);
  const leaf = f.schema.publish({ ...leafCases.input, dependencies: [middle.ref] });
  assert.ok(leaf.ref);
  const engine = new CognitiveMemory(f.storage, f.clock, { agentId: owner, principal: owner });
  const recall = (id: string, environmentVersion = env, knownThroughCommitSeq?: string, validAt?: number) => engine.recall({
    agentId: owner, principal: owner, text: id, mode: 'exact', environmentVersion, knownThroughCommitSeq, validAt, budget: defaultSearchBudget,
  });
  const initial = await recall(leaf.ref.id);
  assert.ok(initial.evidenceSufficient);
  assert.equal((await recall(leaf.ref.id, 'wrong-env')).items.length, 0);
  const confidence = initial.items[0].confidence!;
  stage(f, { lane: 'base' }, 'route-a', 'success')();
  assert.ok((await recall(root.ref.id)).items[0].confidence! > confidence);
  stage(f, { lane: 'base' }, 'route-a', 'failure', 'other-env')();
  stage(f, { lane: 'base' }, 'route-a', 'partial')();
  assert.ok((await recall(leaf.ref.id)).evidenceSufficient);
  const unpublished = schemaCases(f, { lane: 'pending' });
  drain(f);
  const historical = f.memory.currentCommitSeq();
  const businessTime = f.clock.now();
  f.clock.advance(1);
  const counter = stage(f, { lane: 'base' }, 'route-a', 'failure')();
  const disputed = await recall(leaf.ref.id);
  assert.ok(disputed.items[0].caveats.includes('disputed'));
  assert.equal(disputed.items[0].confidence, 0.5);
  assert.ok(disputed.items[0].evidenceRefs.some(({ eventId }) => eventId === counter.verification.eventId));
  assert.equal(disputed.evidenceSufficient, false);
  assert.equal((await recall(leaf.ref.id, env, historical)).evidenceSufficient, true);
  drain(f, 1);
  assert.throws(() => f.schema.publish({ ...unpublished.input, knownThrough: historical, dependencies: [leaf.ref!] }),
    /Schema dependency unavailable/);
  const jobs = f.learning.revalidations(owner);
  assert.deepEqual(new Set(jobs.map(({ target }) => target)), new Set([root.ref.id, middle.ref.id, leaf.ref.id]));
  const rootJob = jobs.find(({ target }) => target === root.ref!.id)!;
  const fresh = schemaCases(f, { lane: 'base' }, 'route-repaired');
  drain(f);
  const revalidated = f.schema.publish(fresh.input, rootJob.id);
  assert.deepEqual(revalidated.ref, { id: root.ref.id, version: 2 });
  assert.equal((await recall(root.ref.id)).evidenceSufficient, true);
  assert.equal((await recall(root.ref.id, env, undefined, businessTime)).items[0]?.ref.version, 1);
  assert.equal((await recall(leaf.ref.id)).evidenceSufficient, false, 'dependents must independently revalidate against the replacement version');
  f.storage.memory.governance.change(owner, 'event', base.training[0].before.eventId, f.clock.now(), owner, false);
  f.storage.memory.governance.change(owner, 'event', base.training[0].before.eventId, f.clock.now(), owner, true);
  assert.equal((await recall(leaf.ref.id, env, historical)).items.length, 0, 'live source revocation also protects cached and historical views');
  await assert.rejects(engine.read(leaf.ref, initial.sessionId), /unavailable/);
  assert.ok((await recall(root.ref.id)).evidenceSufficient);
});

test('P5 环境变化 separates reservoirs and retains the old skill while fresh evidence certifies the new environment', (t) => {
  const f = fixture();
  t.after(() => f.storage.close());
  const former = skillCases(f, 'old-route');
  const definition = { ...scope, skillId: 'classifier', name: 'Classifier', featureKeys: ['lane'], dependencies: [] };
  publishSkill(f, { ...definition, ...former });
  const target = 'env-2026-2';
  const task = f.revalidation.requestEnvironment(owner, 'classifier', target);
  assert.equal(f.revalidation.requestEnvironment(owner, 'classifier', target), task);
  assert.equal(f.compiler.registry.search(owner, effect, target).length, 0);
  assert.throws(() => f.revalidation.enqueue(owner, task, former), /fresh evidence/);
  const current = skillCases(f, 'different-route', target);
  const job = f.revalidation.enqueue(owner, task, current);
  assert.equal(f.revalidation.enqueue(owner, task, current), job);
  const attempt = f.compiler.prepare(job);
  assert.equal(f.compiler.registry.publish(attempt).status, 'verification_required');
  assert.equal(f.compiler.verify(attempt).verdict, 'pass');
  assert.equal(f.compiler.registry.publish(attempt).status, 'published');
  assert.equal(f.compiler.registry.search(owner, effect, env)[0].ref.id, 'classifier');
  const successor = f.compiler.registry.search(owner, effect, target)[0].ref;
  assert.notEqual(successor.id, 'classifier');
  const gateway = new SkillGateway(f.storage, f.clock, { effects: new Set([effect]), capabilities: new Set(['skill.execute']) });
  const sessionId = f.kernel.claim();
  const input = { sessionId, effect, features: { lane: 'normal' } };
  const old = gateway.decide({ ...input, skillId: 'classifier', environmentVersion: env });
  const changed = gateway.decide({ ...input, skillId: successor.id, environmentVersion: target });
  assert.equal(old.status, 'executed');
  assert.equal(changed.status, 'executed');
  assert.equal(old.action, 'old-route');
  assert.equal(changed.action, 'different-route');
  assert.equal(gateway.decide({ ...input, skillId: 'classifier', environmentVersion: target }).status, 'fallback');
  const negative = stage(f, { lane: 'normal' }, 'old-route', 'failure', target)();
  drain(f);
  assert.equal(f.learning.clusters(owner, effect, env).length, 2);
  assert.equal(f.learning.cluster(owner, describeExperience(negative).id)?.outcomes.failure, 1);
  f.kernel.release(sessionId);
});

test('P5 漂移后重验证 uses independent post-trigger data and publishes only a newly verified skill version', (t) => {
  const f = fixture();
  t.after(() => f.storage.close());
  const historical = skillCases(f, 'initial');
  const definition = { ...scope, skillId: 'adaptive-skill', name: 'Adaptive skill', featureKeys: ['lane'], dependencies: [] };
  publishSkill(f, { ...definition, ...historical });
  const sessionId = f.kernel.claim();
  const gateway = new SkillGateway(f.storage, f.clock, { effects: new Set([effect]), capabilities: new Set(['skill.execute']) });
  const run = () => gateway.decide({ sessionId, skillId: definition.skillId, effect, environmentVersion: env, features: { lane: 'normal' } });
  for (let i = 0; i < 20; i++) {
    const entry = run();
    assert.equal(entry.status, 'executed');
    const measured = i < 16 ? 'success' : 'failure';
    const receipt = event(f, 'fixture.receipt', { runId: entry.runId, measured });
    gateway.verifyExecution(entry.runId, receipt, { id: 'independent-outcome', evaluate: () => measured });
  }
  assert.equal(run().status, 'fallback');
  drain(f, 3);
  const task = f.learning.revalidations(owner).find((job) => job.kind === 'skill');
  assert.ok(task);
  assert.throws(() => f.revalidation.enqueue(owner, task.id, historical), /fresh evidence/);
  const cases = skillCases(f, 'repaired');
  const job = f.revalidation.enqueue(owner, task.id, cases);
  const work = f.compiler.work(sessionId, new AbortController().signal, job);
  assert.equal(work?.verdict, 'pass');
  assert.equal(run().status, 'fallback');
  assert.equal(f.compiler.registry.publish(work!.attempt).status, 'published');
  const active = run();
  assert.equal(active.status, 'executed');
  assert.equal(active.ref.version, 2);
  assert.equal(active.action, 'repaired');
  f.kernel.release(sessionId);
});
