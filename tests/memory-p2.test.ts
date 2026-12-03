import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { runCognition } from '../apps/runtime/src/cognition.ts';
import { CognitiveMemory, defaultSearchBudget, ruleActivation } from '../apps/runtime/src/memory.ts';
import { ModelBudget, reconcileModelUsage } from '../apps/runtime/src/model-budget.ts';
import type { ModelBudgetLimits } from '../apps/runtime/src/model-budget.ts';
import { recordFeedItem } from '../apps/runtime/src/snapshots.ts';
import { LifeKernel, VirtualClock } from '../packages/kernel/src/index.ts';
import { ModelBudgetError, newEvent } from '../packages/protocol/src/index.ts';
import type { CognitionProvider, CognitionRequest, MemoryRevision, VerifiedModelProfile } from '../packages/protocol/src/index.ts';
import { cassetteFetch, MockCognitionProvider, PiCognitionProvider } from '../packages/providers/src/index.ts';
import { ConcurrentResourceLedger, ResourceManager } from '../packages/security/src/index.ts';
import { SqliteMemoryRepository, Storage } from '../packages/storage/src/index.ts';
import { retrievalMigration } from '../packages/storage/src/retrieval-schema.ts';
import { migrations } from '../packages/storage/src/schema.ts';

const owner = 'p2-owner';
const january = Date.UTC(2026, 0, 1);
const february = Date.UTC(2026, 1, 1);
const march = Date.UTC(2026, 2, 1);

test('AC-03 concurrent foreground and background leases survive migration and crash/reopen', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-p2-lease-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'db.sqlite');
  const raw = new DatabaseSync(dbPath);
  const prior = migrations.indexOf(retrievalMigration);
  for (const migration of migrations.slice(0, prior)) raw.exec(migration);
  raw.exec(`
    PRAGMA application_id=0x50455201;
    PRAGMA user_version=${prior};
    INSERT INTO runtime_state(singleton,identity_id,created_at,lifecycle,mode,state_version,daily_budget)
    VALUES (1,'${owner}',0,'IDLE','running',1,100);
    INSERT INTO resource_leases VALUES ('historical','2026-01-01','legacy',15,11);
  `);
  const legacyBelief = belief('legacy-belief', 1, 'before P2');
  raw.prepare(`INSERT INTO events(id,type,source,timestamp,priority,payload,schema_version)
    VALUES ('p1-event','memory.record_committed','test',?,0,'{}',1)`).run(february);
  raw.prepare('INSERT INTO memory_versions VALUES (?,?,?,?,?,?)')
    .run(owner, legacyBelief.ref.id, 1, 1, february, JSON.stringify(legacyBelief));
  raw.close();
  const clock = new VirtualClock(february);
  const priorReader = new Storage(dbPath, { readOnly: true });
  try { assert.equal(new SqliteMemoryRepository(priorReader, clock).readVersion(owner, legacyBelief.ref)?.summary, 'before P2'); }
  finally { priorReader.close(); }
  let storage = new Storage(dbPath);
  t.after(() => storage.close());
  const sessionId = new LifeKernel(storage, clock).claim();
  const capabilities = new Set(['search', 'compile']);
  const usage = () => Number(storage.db.prepare(`
    SELECT sum(COALESCE(actual,reserved)) AS total FROM resource_leases WHERE period='2026-02-01' AND parent_id IS NULL
  `).get()?.total ?? 0);
  const request = (requestId: string, units: number, lane: 'foreground' | 'background' = 'foreground', parentLeaseId?: string) => ({
    requestId, sessionId, lane, parentLeaseId, capability: lane === 'background' ? 'compile' : 'search',
    expiresAt: clock.now() + 1_000, amounts: { units, usdMicros: String(units * 10) },
  });
  let ledger = new ConcurrentResourceLedger(storage, () => clock.now(), capabilities, { daily: { usdMicros: '1000' } });
  assert.equal(storage.db.prepare("SELECT actual FROM resource_leases WHERE id='historical'").get()?.actual, 11);
  const background = ledger.reserve(request('background', 20, 'background'));
  const foreground = ledger.reserve(request('foreground', 70));
  assert.equal(ledger.reserve(request('foreground', 70)).id, foreground.id);
  assert.throws(() => ledger.reserve(request('foreground', 69)), /Conflicting resource request/);
  assert.throws(() => ledger.reserve(request('extra', 11)), /Daily budget/);
  assert.throws(() => ledger.reserve(request('beyond-background', 1, 'background')), /Daily budget/);
  const child = ledger.reserve(request('child', 40, 'foreground', foreground.id));
  assert.equal(usage(), 90);
  assert.throws(() => ledger.reserve(request('over-parent', 31, 'foreground', foreground.id)), /Daily budget/);
  const legacy = new ResourceManager(storage, () => clock.now(), capabilities);
  const legacyId = legacy.reserve(sessionId, 'search', 5);
  assert.throws(() => legacy.reserve(sessionId, 'search', 1), /unsettled/);
  legacy.settle(legacyId, 0);
  ledger.cancel(foreground.id);
  assert.equal(foreground.signal.aborted, true);
  assert.equal(child.signal.aborted, true);
  assert.equal(usage(), 90, 'unconfirmed work stays reserved');
  storage.close();
  storage = new Storage(dbPath);
  ledger = new ConcurrentResourceLedger(storage, () => clock.now(), capabilities, { daily: { usdMicros: '1000' } });
  assert.throws(() => ledger.requireActive(foreground.id), /inactive/);
  assert.equal(usage(), 90);
  ledger.settle(child.id, { units: 12, usdMicros: '120' });
  assert.throws(() => ledger.settle(foreground.id, { units: 11, usdMicros: '110' }), /omits consumed child/);
  ledger.settle(foreground.id, { units: 12, usdMicros: '120' });
  ledger.settle(foreground.id, { units: 12, usdMicros: '120' });
  const resumed = ledger.reserve(request('extra', 11));
  assert.equal(usage(), 43);
  ledger.settle(background.id, { units: 8, usdMicros: '80' });
  ledger.settle(resumed.id, { units: 7, usdMicros: '70' });
  storage.close();
  storage = new Storage(dbPath);
  assert.equal(usage(), 27);
});

const fixtureProfile: VerifiedModelProfile = {
  id: 'fixture-chat-byte-tokenizer-v1', modelId: 'fixture-budget-model', contextWindow: 50_000, maxOutputTokens: 200,
  countInput: (serialized) => Buffer.byteLength(serialized), countText: (text) => Buffer.byteLength(text),
};
const modelLimits: ModelBudgetLimits = {
  maxInputTokens: 10_000, maxOutputTokens: 100, totalInputTokens: 30_000, totalOutputTokens: 400, maxCalls: 3,
};

function gateway(profile: VerifiedModelProfile, received: Record<string, unknown>[]): typeof fetch {
  return async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: { role: string }[] };
    received.push(body);
    const tool = body.messages.some((message) => message.role === 'tool');
    const input = profile.countInput(String(init?.body));
    const delta = tool ? { content: 'done' } : { tool_calls: [{
      index: 0, id: 'call_read', type: 'function', function: { name: 'memory_read', arguments: '{}' },
    }] };
    const output = JSON.stringify({
      id: 'fixture', model: profile.modelId, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: tool ? 'stop' : 'tool_calls' }],
      usage: { prompt_tokens: input, completion_tokens: 5, total_tokens: input + 5 },
    });
    return new Response(`data: ${output}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
  };
}

async function budgetRun(provider: CognitionProvider, limits: ModelBudgetLimits, body: string, expectedError?: string) {
  const storage = new Storage(':memory:');
  const clock = new VirtualClock(february);
  try {
    const kernel = new LifeKernel(storage, clock);
    kernel.initialize(owner, 50);
    const session = kernel.claim();
    const budget = new ModelBudget(storage, provider, session, () => clock.now(), limits);
    const request: CognitionRequest = {
      prompt: 'Read the referenced evidence.', signal: new AbortController().signal,
      tools: [{ name: 'memory_read', description: 'Read evidence including long passages',
        parameters: { type: 'object', properties: { passage: { type: 'string' } } },
        execute: () => { clock.advance(1); return { evidence: body }; },
      }],
      modelBudget: { remainingOutputTokens: () => budget.remainingOutputTokens() },
      beforeModelRequest: (prepared) => budget.dispatch(prepared),
      checkTool: () => undefined, reportUsage: (usage) => budget.record(usage, 'case'),
    };
    if (expectedError) await assert.rejects(provider.reason(request),
      (error: unknown) => error instanceof ModelBudgetError && error.code === expectedError);
    else assert.equal((await provider.reason(request)).text, 'done');
    const rows = storage.db.prepare(`
      SELECT d.input_reserved,d.output_reserved,d.dispatched_at,d.status,u.at,l.actual
      FROM model_dispatches d JOIN resource_leases l ON l.id=d.lease_id
      LEFT JOIN usage_ledger u ON u.dispatch_id=d.id ORDER BY d.dispatched_at
    `).all();
    return rows;
  } finally { storage.close(); }
}

test('AC-04 oversized tool result is blocked before transport for Pi, cassette and Mock', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-p2-cassette-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bodies: Record<string, unknown>[] = [];
  const buildPi = (fetch: typeof globalThis.fetch) => new PiCognitionProvider({
    modelId: fixtureProfile.modelId, gatewayUrl: 'http://127.0.0.1:1', modelProfile: fixtureProfile, fetch,
  });
  const body = '核'.repeat(4_000);
  const recorded = await budgetRun(buildPi(cassetteFetch({ dir, mode: 'record', inner: gateway(fixtureProfile, bodies) })),
    { ...modelLimits, maxInputTokens: 20_000 }, body);
  assert.equal(recorded.length, 2);
  assert.equal(recorded[0].status, 'settled');
  assert.equal(recorded[1].at, february + 1);
  assert.match(JSON.stringify(bodies[0]), /system.*Read evidence including long passages/);
  const toolResult = (bodies[1].messages as { role: string; content: string; tool_call_id?: string }[])
    .find((message) => message.role === 'tool');
  assert.equal(toolResult?.tool_call_id, 'call_read');
  assert.equal(JSON.parse(toolResult?.content ?? '{}').evidence, body);

  const transport: Record<string, unknown>[] = [];
  const denied = await budgetRun(buildPi(gateway(fixtureProfile, transport)), modelLimits, body, 'model_budget_exceeded');
  assert.equal(transport.length, 1);
  assert.equal(denied.length, 1);
  assert.equal(denied[0].actual, 1);

  let cassetteCalls = 0;
  const replay = cassetteFetch({ dir, mode: 'replay', inner: async () => assert.fail('Cassette went to the gateway') });
  const blockedReplay = await budgetRun(buildPi(async (...args) => { cassetteCalls++; return replay(...args); }), modelLimits, body,
    'model_budget_exceeded');
  assert.equal(cassetteCalls, 1);
  assert.equal(blockedReplay.length, 1);

  const shortened: Record<string, unknown>[] = [];
  const accepted = await budgetRun(buildPi(gateway(fixtureProfile, shortened)), modelLimits, body.slice(0, 20));
  assert.equal(shortened.length, 2);
  assert.equal(accepted[1].input_reserved, fixtureProfile.countInput(JSON.stringify(shortened[1])));

  let turns = 0;
  const mock = new MockCognitionProvider(() => { turns++; return { toolCalls: [{ name: 'memory_read', args: {} }] }; },
    fixtureProfile.modelId, fixtureProfile);
  const mockBlocked = await budgetRun(mock, modelLimits, body, 'model_budget_exceeded');
  assert.equal(turns, 1);
  assert.equal(mockBlocked.length, 1);
});

test('P2 late model usage reconciles once using the original UTC dispatch time', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-p2-pending-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'runtime.sqlite');
  let storage = new Storage(path, { create: true });
  t.after(() => storage.close());
  const clock = new VirtualClock(march - 1);
  const kernel = new LifeKernel(storage, clock);
  kernel.initialize(owner, 10);
  const provider = new MockCognitionProvider(() => ({ text: 'done' }), fixtureProfile.modelId, fixtureProfile);
  const budget = new ModelBudget(storage, provider, kernel.claim(), () => clock.now(), modelLimits);
  budget.dispatch({ dispatchId: 'unknown-send', modelProfileId: fixtureProfile.id, inputTokens: 500, maxOutputTokens: 50 },
    undefined, 'original-run');
  assert.deepEqual(storage.unresolvedModelDispatches(), { pending: 1, reconcile: 0 });
  storage.close();
  storage = new Storage(path);
  clock.advance(1_000);
  const receipt = { dispatchId: 'unknown-send', inputTokens: 470, cacheReadTokens: 30, outputTokens: 25 };
  assert.equal(reconcileModelUsage(storage, () => clock.now(), receipt), 'settled');
  assert.equal(reconcileModelUsage(storage, () => clock.now(), receipt), 'settled');
  assert.throws(() => reconcileModelUsage(storage, () => clock.now(), { ...receipt, outputTokens: 26 }), /Conflicting/);
  assert.equal(storage.db.prepare("SELECT at FROM usage_ledger WHERE correlation_id='original-run'").get()?.at, march - 1);
  assert.equal(storage.readUsage(march).length, 0);
  assert.equal(storage.readUsage(january, march)[0].requests, 1);
});

test('AC-04 cumulative input, exact boundary, context output reserve, call count and missing profile', async () => {
  const profile = {
    ...fixtureProfile, id: 'fixture-exact-v1', contextWindow: 7_050,
    countInput(serialized: string) { return serialized.includes('"role":"tool"') ? 6_000 : 7_000; },
  };
  const build = (received: Record<string, unknown>[]) => new PiCognitionProvider({
    modelId: profile.modelId, gatewayUrl: 'http://127.0.0.1:1', modelProfile: profile, fetch: gateway(profile, received),
  });
  const cumulative: Record<string, unknown>[] = [];
  const limits = { ...modelLimits, maxInputTokens: 7_000, totalInputTokens: 12_000 };
  const blocked = await budgetRun(build(cumulative), limits, 'short', 'model_budget_exceeded');
  assert.equal(cumulative.length, 1);
  assert.equal(cumulative[0].max_tokens, 50);
  assert.equal(blocked[0].input_reserved, 7_000);
  assert.equal(blocked[0].output_reserved, 50);
  const callCap: Record<string, unknown>[] = [];
  assert.equal((await budgetRun(build(callCap), { ...limits, maxCalls: 1, totalInputTokens: 20_000 },
    'short', 'model_budget_exceeded')).length, 1);
  assert.equal(callCap.length, 1);
  const unloaded = new PiCognitionProvider({
    modelId: profile.modelId, gatewayUrl: 'http://127.0.0.1:1', fetch: async () => assert.fail('Unverified profile attempted transport'),
  });
  await assert.rejects(budgetRun(unloaded, limits, 'short'), /model_profile_unavailable/);
});

function belief(id: string, version: number, summary: string, observedAt = february): MemoryRevision {
  return {
    ownerId: owner, ref: { id, version }, kind: 'belief', schemaVersion: 1, status: 'verified',
    title: '修复检查 repair', summary, contentRef: `fact:${id}:${version}`, sourceRefs: [], evidenceManifestRef: `manifest:${id}`,
    entityIds: ['runtime'], domainIds: ['diagnostics'], observedAt, validFrom: january,
    accessPolicyId: 'local', retentionPolicyId: 'history', confidence: 0.9, confidenceMethod: 'verified-case',
  };
}

test('AC-06 late corrections, FTS, exact read, evidence expansion and playback use one knowledge cutoff', async (t) => {
  const storage = new Storage(':memory:');
  t.after(() => storage.close());
  const clock = new VirtualClock(february);
  new LifeKernel(storage, clock).initialize(owner, 40);
  const addSource = (body: string) => {
    const item = recordFeedItem(storage, { source: 'fixture', url: 'https://example.invalid', title: 'Case evidence', content: body }, clock.now());
    return { ownerId: owner, eventId: item.id, sha256: item.snapshot };
  };
  const repository = new SqliteMemoryRepository(storage, clock);
  const evidence1 = addSource('同一事实的原证据。 early-only');
  const old = repository.appendRevision(belief('one', 1, '原结论 repair early-only'), null, [evidence1]);
  storage.memory.flushIndex();
  const oldCut = repository.currentCommitSeq();
  clock.advance(march - february);
  const evidence2 = addSource('三月观察后给出的追溯更正。 future-only');
  const latest = repository.appendRevision(belief('one', 2, '更正 repair future-only', march), 1, [evidence2]);
  const engine = new CognitiveMemory(storage, clock, { agentId: owner, principal: owner }, { audit: false });
  const recall = (knownThroughCommitSeq: string, text = 'repair', mode: 'factual' | 'exact' = 'factual') =>
    engine.recall({ agentId: owner, principal: owner, validAt: february, knownThroughCommitSeq, text, mode, budget: defaultSearchBudget });
  // Incremental projection sees the newly committed belief, even before the FTS consumer catches up.
  assert.equal((await recall(latest.commitSeq)).items[0]?.ref.version, 2);
  storage.memory.flushIndex();
  const historical = await recall(oldCut);
  const current = await recall(latest.commitSeq);
  assert.deepEqual(historical.items[0].ref, old.ref);
  assert.deepEqual(current.items[0].ref, latest.ref);
  assert.doesNotMatch(JSON.stringify(historical), /future-only/);
  assert.deepEqual((await recall(oldCut, 'one', 'exact')).items[0].ref, old.ref);
  assert.equal((await engine.read(old.ref, historical.sessionId)).ref.version, 1);
  await assert.rejects(engine.read(latest.ref, historical.sessionId), /unavailable/);
  const oldExpansion = await engine.expand(old.ref, 'evidence', historical.sessionId);
  assert.match(oldExpansion.items[0].excerpt, /early-only/);
  const newExpansion = await engine.expand(latest.ref, 'evidence', current.sessionId);
  assert.match(newExpansion.items[0].excerpt, /future-only/);
  assert.equal((await recall(oldCut, 'future-only')).items.length, 0);
  assert.equal((await recall('999999')).warnings[0], 'snapshot_unavailable');
  storage.memory.governance.change(owner, 'event', evidence1.eventId, clock.now(), owner, false);
  assert.equal(repository.readAt(owner, old.ref.id, historical.snapshot!), undefined);
  await assert.rejects(engine.read(old.ref, historical.sessionId), /unavailable/);
  assert.equal((await recall(oldCut)).items.length, 0);
  assert.equal((await engine.expand(old.ref, 'evidence', historical.sessionId)).items.length, 0);
});

test('P2 runtime exposes verified memory tools, accounts rounds and bounds Context Planner output', async (t) => {
  const storage = new Storage(':memory:');
  t.after(() => storage.close());
  const clock = new VirtualClock(february);
  const kernel = new LifeKernel(storage, clock);
  kernel.initialize(owner, 40);
  const repository = new SqliteMemoryRepository(storage, clock);
  repository.appendRevision(belief('runtime-note', 1, '修复 repair 用例'), null);
  storage.memory.flushIndex();
  assert.ok(ruleActivation(february, march) > ruleActivation(january, march));
  const memory = new CognitiveMemory(storage, clock, { agentId: owner, principal: owner }, { audit: false });
  const result = await memory.recall({
    agentId: owner, principal: owner, mode: 'factual', text: 'repair', entityIds: ['runtime'],
    budget: { ...defaultSearchBudget, maxInputTokens: 10 },
  });
  assert.equal(result.items.length, 0);
  assert.ok(result.warnings.includes('context_token_limit'));
  const provider = new MockCognitionProvider(({ turn, outcomes }) => {
    if (turn === 0) return { toolCalls: [{ name: 'memory_search', args: { query: 'repair' } }] };
    if (turn === 1) {
      const page = outcomes[0].result as { sessionId: string; items: { ref: { id: string; version: number } }[] };
      assert.equal(page.items[0].ref.id, 'runtime-note');
      return { toolCalls: [{ name: 'memory_read', args: { sessionId: page.sessionId, ref: page.items[0].ref } }] };
    }
    assert.match(JSON.stringify(outcomes[0].result), /修复/);
    return { text: 'done' };
  });
  const report = await runCognition(storage, kernel.claim(), () => clock.now(), new AbortController().signal, {
    prompt: 'Find the repair record', provider, tokenBudget: { ...modelLimits, maxOutputTokens: 500, totalOutputTokens: 2_000 },
    memorySearch: true,
  });
  assert.equal(report.text, 'done');
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM model_dispatches').get()?.n, 3);
  assert.equal(storage.db.prepare("SELECT count(*) AS n FROM resource_leases WHERE capability LIKE 'memory_%' AND actual=0").get()?.n, 2);
});

test('P2 rule activation reads only reinforcement committed inside the knowledge snapshot', async (t) => {
  const storage = new Storage(':memory:');
  t.after(() => storage.close());
  const clock = new VirtualClock(february);
  new LifeKernel(storage, clock).initialize(owner, 40);
  const repository = new SqliteMemoryRepository(storage, clock);
  repository.appendRevision(belief('reinforcement-case', 1, 'repair'), null);
  storage.memory.flushIndex();
  const memory = new CognitiveMemory(storage, clock, { agentId: owner, principal: owner }, { audit: false });
  const cut = repository.currentCommitSeq();
  const query = (knownThroughCommitSeq: string) => memory.recall({
    agentId: owner, principal: owner, goalId: 'g1', mode: 'factual', text: 'repair', validAt: march, knownThroughCommitSeq,
    budget: defaultSearchBudget,
  });
  const initial = await query(cut);
  clock.advance(1000);
  const outcome = newEvent('experience.recorded', 'fixture', clock.now(), { goalId: 'g1', result: 'verified' });
  storage.append(outcome);
  await memory.feedback(initial.sessionId, outcome.id);
  await memory.feedback(initial.sessionId, outcome.id);
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM memory_reinforcement').get()?.n, 1);
  assert.equal((await query(cut)).items[0].score, initial.items[0].score);
  assert.ok((await query(repository.currentCommitSeq())).items[0].score > initial.items[0].score);
});
