import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LifeKernel, VirtualClock } from '../packages/kernel/src/index.ts';
import { recallResultSchema } from '../packages/protocol/src/index.ts';
import type { CognitiveQuery, EmbeddingAdapter, MemoryRevision } from '../packages/protocol/src/index.ts';
import { HttpEmbeddingAdapter } from '../packages/providers/src/index.ts';
import { MemoryGraph, SqliteMemoryRepository, Storage, VectorIndex } from '../packages/storage/src/index.ts';
import { CognitiveMemory, defaultSearchBudget } from '../apps/runtime/src/memory.ts';

const owner = 'p3-owner';
const at = Date.UTC(2026, 3, 1);
const scope = { agentId: owner, principal: owner };
const clock = new VirtualClock(at);

function adapter(revision = '1'): EmbeddingAdapter {
  return {
    profile: { modelId: 'test-embedding', modelRevision: revision, dimension: revision === '1' ? 2 : 3,
      metric: 'cosine', preprocessingHash: 'a'.repeat(64) },
    async embed(texts) {
      return texts.map((text) => {
        const near = /needle|alias/.test(text);
        if (revision === '1' && text.startsWith('keyword')) return [0, 1];
        return revision === '1' ? [near ? 1 : -1, 0] : [0, 0, near ? 1 : -1];
      });
    },
  };
}

function revision(id: string, title: string, domain: string): MemoryRevision {
  return {
    ownerId: owner, ref: { id, version: 1 }, kind: 'belief', title, summary: id, schemaVersion: 1, status: 'verified',
    contentRef: `test:${id}`, evidenceManifestRef: `fixture:${id}`, sourceRefs: [], entityIds: [], domainIds: [domain],
    observedAt: at, validFrom: at, accessPolicyId: 'owner', retentionPolicyId: 'fixture', confidence: 0.95, confidenceMethod: 'fixture',
  };
}

function fixture(): { storage: Storage; repository: SqliteMemoryRepository; index: VectorIndex } {
  const storage = new Storage(':memory:');
  new LifeKernel(storage, clock).initialize(owner, 100);
  return { storage, repository: new SqliteMemoryRepository(storage, clock), index: new VectorIndex(storage) };
}

function query(text: string, extra: Partial<CognitiveQuery> = {}): CognitiveQuery {
  return { ...scope, text, mode: 'factual', budget: defaultSearchBudget, ...extra };
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((open) => { resolve = open; });
  return { promise, resolve };
}

test('P3 index epoch switch, shadow isolation, in-flight snapshot, historical read and rollback', async (t) => {
  const { storage, repository, index } = fixture();
  t.after(() => storage.close());
  const one = adapter();
  const hit = repository.appendRevision(revision('red', 'needle object', 'colors/red'), null);
  storage.memory.flushIndex();
  await index.build(owner, 'epoch-a', one);
  const a = index.activate(owner, 'epoch-a', at, null);
  assert.equal(index.activate(owner, 'epoch-a', at, 'epoch-a'), a);

  const two = adapter('2');
  const stageStarted = gate();
  const continueStage = gate();
  const build = index.build(owner, 'epoch-b', { ...two, async embed(texts, signal) {
    stageStarted.resolve();
    await continueStage.promise;
    return two.embed(texts, signal);
  } });
  await stageStarted.promise;
  assert.equal(index.active(owner, repository.currentCommitSeq())?.epoch, 'epoch-a');
  assert.equal(index.epoch(owner, 'epoch-b'), undefined);
  assert.throws(() => index.activate(owner, 'epoch-b', at, 'epoch-a'), /unavailable/);
  await assert.rejects(index.build(owner, 'epoch-b', two), /UNIQUE/);
  continueStage.resolve();
  assert.equal((await build).records, 1);

  const shadow = new CognitiveMemory(storage, clock, scope, { hybrid: { adapters: [one, two], shadowEpoch: 'epoch-b' } });
  assert.equal((await shadow.recall(query('alias'))).hybrid?.epoch, 'epoch-b');
  assert.equal(index.active(owner, repository.currentCommitSeq())?.epoch, 'epoch-a');
  const queryStarted = gate();
  const continueQuery = gate();
  const engine = new CognitiveMemory(storage, clock, scope, { hybrid: { adapters: [{ ...one, async embed(texts, signal) {
    queryStarted.resolve();
    await continueQuery.promise;
    return one.embed(texts, signal);
  } }, two] } });
  const pending = engine.recall(query('alias'));
  await queryStarted.promise;
  const b = index.activate(owner, 'epoch-b', at, 'epoch-a');
  assert.throws(() => index.activate(owner, 'epoch-a', at, 'epoch-a'), /changed/);
  continueQuery.resolve();
  const old = recallResultSchema.parse(await pending);
  assert.equal(old.hybrid?.epoch, 'epoch-a');
  assert.deepEqual(old.items[0]?.ref, hit.ref);
  assert.equal((await engine.recall(query('alias'))).hybrid?.epoch, 'epoch-b');
  assert.equal((await engine.recall(query('alias', { knownThroughCommitSeq: a }))).hybrid?.epoch, 'epoch-a');

  const noCompatibleModel = new CognitiveMemory(storage, clock, scope, { hybrid: { adapters: [one] } });
  const fallback = await noCompatibleModel.recall(query('needle'));
  assert.ok(fallback.warnings.includes('vector_model_unavailable'));
  assert.deepEqual(fallback.items[0]?.ref, hit.ref);
  const paid = new CognitiveMemory(storage, clock, scope, { hybrid: { adapters: [{
    ...two, maxQueryUsdMicros: 1n, async embed() { assert.fail('a zero budget must not dispatch embeddings'); },
  }] } });
  assert.ok((await paid.recall(query('needle'))).warnings.includes('vector_cost_limit'));
  const c = index.activate(owner, 'epoch-a', at, 'epoch-b');
  assert.ok(BigInt(c) > BigInt(b));
  assert.equal((await engine.recall(query('alias'))).hybrid?.epoch, 'epoch-a');
  assert.equal((await engine.recall(query('alias', { knownThroughCommitSeq: b }))).hybrid?.epoch, 'epoch-b');

  await assert.rejects(index.build(owner, 'failed', { ...two, async embed() { return [[0, 1]]; } }), /dimension/);
  assert.equal(index.epoch(owner, 'failed'), undefined);
  assert.equal((await index.build(owner, 'failed', two)).records, 1);
});

test('P3 shard timeout aborts late work, falls back across domains and preserves results within the parent budget', async (t) => {
  const { storage, repository, index } = fixture();
  t.after(() => storage.close());
  const model = adapter();
  const hit = repository.appendRevision(revision('right-answer', 'needle object', 'verified/right'), null);
  const wrong = Array.from({ length: 4 }, (_, i) => `misleading/wrong${i}`);
  for (const [i, path] of wrong.entries()) repository.appendRevision(revision(`wrong-${i}`, 'keyword control', path), null);
  storage.memory.flushIndex();
  await index.build(owner, 'epoch-a', model);
  index.activate(owner, 'epoch-a', at);
  let aborts = 0;
  let lateCall: (() => unknown) | undefined;
  const engine = new CognitiveMemory(storage, clock, scope, { hybrid: {
    adapters: [model], shardTimeoutMs: 18,
    executeShard(shard, signal, search) {
      if (shard !== wrong[0]) return search();
      signal.addEventListener('abort', () => { aborts++; }, { once: true });
      lateCall = search;
      return new Promise(() => {});
    },
  } });
  const budget = { ...defaultSearchBudget, maxCandidates: 80, maxShards: 6, maxRetrievalRounds: 2 };
  const result = recallResultSchema.parse(await engine.recall(query('alias', { domainIds: wrong, budget })));
  assert.equal(aborts, 1);
  assert.throws(() => lateCall!());
  assert.deepEqual(result.hybrid?.failedShards, [{ shard: wrong[0], reason: 'timeout' }]);
  assert.deepEqual(result.hybrid?.fallbackShards, ['verified/right']);
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.items[0]?.ref, hit.ref);
  assert.equal(result.searchedShards, 6);
  assert.ok(result.usage.latencyMs < budget.deadlineMs);
  assert.equal(engine.usage(result.sessionId).rounds, 2);
  assert.ok(engine.usage(result.sessionId).candidates <= budget.maxCandidates);

  const failed = new CognitiveMemory(storage, clock, scope, { hybrid: { adapters: [model], shardTimeoutMs: 15,
    executeShard: async () => new Promise(() => {}),
  } });
  const fts = await failed.recall(query('needle', { budget: { ...budget, maxRetrievalRounds: 1 } }));
  assert.deepEqual(fts.items[0]?.ref, hit.ref);
  assert.ok(fts.warnings.includes('fallback_budget_exhausted'));
  assert.ok(fts.warnings.includes('shard_timeout'));
  assert.equal(fts.hybrid?.fallbackShards.length, 0);
});

test('P3 local graph uses edge recording time, valid time, version and live revocation', async (t) => {
  const { storage, repository, index } = fixture();
  t.after(() => storage.close());
  const model = adapter();
  const root = repository.appendRevision(revision('anchor', 'needle anchor', 'left/root'), null);
  const opposing = repository.appendRevision(revision('opposing', 'rare alternate', 'right/target'), null);
  const latent = repository.appendRevision(revision('latent', 'second-level observation', 'right/target'), null);
  const graph = new MemoryGraph(storage);
  storage.memory.flushIndex();
  await index.build(owner, 'generation-zero', model);
  const beforeEdges = index.activate(owner, 'generation-zero', at);
  const edge = graph.link(owner, root.ref, opposing.ref, 'contradicts', at, { validFrom: at + 10 });
  assert.equal(graph.link(owner, root.ref, opposing.ref, 'contradicts', at, { validFrom: at + 10 }), edge);
  assert.throws(() => graph.link(owner, root.ref, opposing.ref, 'derived_from', at), /lineage/);
  graph.link(owner, opposing.ref, latent.ref, 'related_to', at);
  const engine = new CognitiveMemory(storage, clock, scope, { hybrid: { adapters: [model] } });
  const early = await engine.recall(query('needle', { validAt: at + 11, knownThroughCommitSeq: beforeEdges }));
  assert.ok(!early.items.some(({ ref }) => ref.id === opposing.ref.id));
  const invalid = await engine.recall(query('needle', { validAt: at }));
  assert.ok(!invalid.items.some(({ ref }) => ref.id === opposing.ref.id));
  const now = await engine.recall(query('needle', { validAt: at + 11 }));
  assert.ok(now.items.find(({ ref }) => ref.id === opposing.ref.id)?.caveats.includes('graph_counterevidence'));
  assert.ok((await engine.read(opposing.ref, now.sessionId)).caveats.includes('graph_counterevidence'));
  assert.ok(now.items.some(({ ref }) => ref.id === latent.ref.id));
  assert.equal(now.hybrid?.graphNodes, 3);
  const bounded = await engine.recall(query('needle', { validAt: at + 11, budget: { ...defaultSearchBudget, maxGraphNodes: 1 } }));
  assert.equal(bounded.hybrid?.graphNodes, 1);
  assert.ok(bounded.warnings.includes('expansion_limit'));
  storage.memory.governance.change(owner, 'memory', opposing.ref.id, at);
  await assert.rejects(engine.read(opposing.ref, now.sessionId), /unavailable/);
  const revoked = await engine.recall(query('needle', { validAt: at + 11 }));
  assert.ok(revoked.warnings.includes('vector_governance_lag'));
  assert.ok(!revoked.items.some(({ ref }) => ref.id === opposing.ref.id || ref.id === latent.ref.id));
  storage.memory.compact();
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM memory_vectors').get()?.n, 0);
  assert.throws(() => index.activate(owner, 'generation-zero', at), /unavailable/);
});

test('P3 embedding transport validates model, result order and shape, and passes cancellation', async () => {
  const profile = adapter().profile;
  const signal = new AbortController().signal;
  let response = { model: profile.modelId, data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] };
  const http = new HttpEmbeddingAdapter(profile, 'https://example.invalid/v1/embeddings', { maxQueryUsdMicros: 0n,
    fetch: async (_input, init) => {
      assert.equal(init?.signal, signal);
      assert.equal(JSON.parse(String(init?.body)).model, profile.modelId);
      return Response.json(response);
    },
  });
  assert.deepEqual(await http.embed(['first', 'second'], signal), [[1, 0], [0, 1]]);
  response = { ...response, model: 'wrong' };
  await assert.rejects(http.embed(['first', 'second'], signal), /does not match/);
  response = { model: profile.modelId, data: [{ index: 0, embedding: [1, 0] }, { index: 0, embedding: [1, 0] }] };
  await assert.rejects(http.embed(['first', 'second'], signal), /Invalid embedding response/);
});

test('P3 embedding timeout falls back to FTS and runtime cancellation escapes a waiting provider', async (t) => {
  const { storage, repository, index } = fixture();
  t.after(() => storage.close());
  const model = adapter();
  repository.appendRevision(revision('lexical', 'needle object', 'root'), null);
  storage.memory.flushIndex();
  await index.build(owner, 'epoch', model);
  index.activate(owner, 'epoch', at);
  const unavailable = { ...model, async embed() { return new Promise<never>(() => {}); } };
  const engine = new CognitiveMemory(storage, clock, scope, { hybrid: { adapters: [unavailable] } });
  const result = await engine.recall(query('needle'));
  assert.equal(result.items[0]?.ref.id, 'lexical');
  assert.ok(result.warnings.includes('embedding_timeout'));
  const abort = new AbortController();
  const began = gate();
  const cancellable = new CognitiveMemory(storage, clock, scope, { signal: abort.signal, hybrid: { adapters: [{
    ...unavailable, async embed() { began.resolve(); return unavailable.embed(); },
  }] } });
  const pending = cancellable.recall(query('needle'));
  await began.promise;
  abort.abort(new Error('cancelled fixture'));
  await assert.rejects(pending, /cancelled fixture/);
});

test('P3 includes late lexical revisions immediately and preserves active vector snapshots in SQLite backups', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'perennis-p3-backup-'));
  const storage = new Storage(join(directory, 'source.sqlite'), { create: true });
  t.after(() => {
    storage.close();
    rmSync(directory, { recursive: true, force: true });
  });
  new LifeKernel(storage, clock).initialize(owner, 100);
  const repository = new SqliteMemoryRepository(storage, clock);
  const index = new VectorIndex(storage);
  const model = adapter();
  const v1 = revision('versioned', 'needle original', 'root');
  repository.appendRevision(v1, null);
  storage.memory.flushIndex();
  await index.build(owner, 'epoch-v1', model);
  const oldCut = index.activate(owner, 'epoch-v1', at);
  const v2 = repository.appendRevision({ ...v1, ref: { ...v1.ref, version: 2 }, title: 'needle correction' }, 1);
  storage.memory.flushIndex();
  const engine = new CognitiveMemory(storage, clock, scope, { hybrid: { adapters: [model] } });
  const current = await engine.recall(query('correction'));
  assert.ok(current.warnings.includes('vector_index_lag'));
  assert.deepEqual(current.items.map(({ ref }) => ref), [v2.ref]);
  assert.deepEqual((await engine.recall(query('alias', { knownThroughCommitSeq: oldCut }))).items[0]?.ref, v1.ref);

  const backup = join(directory, 'backup.sqlite');
  await storage.backupTo(backup);
  const restored = new Storage(backup, { readOnly: true });
  try {
    const recovered = new CognitiveMemory(restored, clock, scope, { hybrid: { adapters: [model] } });
    const historic = await recovered.recall(query('alias', { knownThroughCommitSeq: oldCut }));
    assert.equal(historic.hybrid?.epoch, 'epoch-v1');
    assert.deepEqual(historic.items[0]?.ref, v1.ref);
  } finally { restored.close(); }
});
