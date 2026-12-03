import { performance } from 'node:perf_hooks';
import { setTimeout } from 'node:timers/promises';
import { cognitiveQuerySchema, newEvent, newId, newMemoryEvent, objectRefSchema } from '@perennis/protocol';
import type { CognitiveQuery, EvidenceRef, MemoryController, MemoryRecord, ObjectRef, RecallItem, RecallResult } from '@perennis/protocol';
import { lexicalTerms, MemoryGraph, RecallCatalog, searchableForRecall, SqliteMemoryRepository } from '@perennis/storage';
import type { ArchivedCandidate, RecallSource, Storage } from '@perennis/storage';
import { ContextPlanner } from './context-planner.ts';
import type { CountTokens } from './context-planner.ts';
import { diffuseGraph } from './graph-diffusion.ts';
import { HybridSearch, hybridDiagnostics } from './hybrid-search.ts';
import type { HybridSearchOptions, HybridSelection } from './hybrid-search.ts';

const lexicalEpoch = 'fts5:unicode61-han-v1';
const day = 86_400_000;
export const defaultSearchBudget = {
  deadlineMs: 500, maxShards: 16, maxCandidates: 2_000, maxGraphNodes: 2_000, maxArchiveBytes: 4_194_304,
  maxInputTokens: 3_072, maxRetrievalRounds: 3, maxUsdMicros: '0',
};

interface Session {
  id: string;
  source: RecallSource;
  query: CognitiveQuery;
  expiry: number;
  seen: Map<string, ObjectRef>;
  warnings: Set<string>;
  candidates: number;
  expanded: number;
  archiveBytes: number;
  inputTokens: number;
  workMs: number;
  shards: number;
  rounds: number;
  governanceGeneration: number;
  hybrid?: NonNullable<RecallResult['hybrid']>;
  counterevidence?: Set<string>;
}
type Candidate = { record: MemoryRecord; evidence: EvidenceRef[] } | { archive: ArchivedCandidate };
interface Ranked { candidate: Candidate; rank: number }

function identity(candidate: Candidate): ObjectRef {
  return 'record' in candidate ? candidate.record.ref : { id: candidate.archive.id, version: 1 };
}

function matchesMode(candidate: Candidate, { mode, environmentVersion }: CognitiveQuery): boolean {
  if (environmentVersion && 'record' in candidate && candidate.record.environmentVersion &&
    candidate.record.environmentVersion !== environmentVersion) return false;
  if (mode === 'skill') return 'record' in candidate && candidate.record.kind === 'skill';
  if (mode === 'episodic') return 'archive' in candidate || candidate.record.kind === 'episode' || candidate.record.kind === 'experience';
  return true;
}

export function ruleActivation(observedAt: number, validAt: number): number {
  return 1 / Math.sqrt(1 + Math.max(0, validAt - observedAt) / day);
}

export class CognitiveMemory implements MemoryController {
  private readonly sessions = new Map<string, Session>();
  private readonly catalog: RecallCatalog;
  private readonly repository: SqliteMemoryRepository;
  private readonly planner: ContextPlanner;
  private readonly storage: Storage;
  private readonly clock: { now(): number };
  private readonly identity: { agentId: string; principal: string };
  private readonly signal?: AbortSignal;
  private readonly audit: boolean;
  private readonly hybrid?: HybridSearch;
  private readonly graph?: MemoryGraph;

  constructor(storage: Storage, clock: { now(): number }, identity: { agentId: string; principal: string },
    options: { countTokens?: CountTokens; signal?: AbortSignal; audit?: boolean; hybrid?: HybridSearchOptions } = {}) {
    this.storage = storage;
    this.clock = clock;
    this.identity = identity;
    this.signal = options.signal;
    this.audit = options.audit ?? !storage.readOnly;
    this.catalog = new RecallCatalog(storage);
    this.repository = new SqliteMemoryRepository(storage, clock);
    this.planner = new ContextPlanner(options.countTokens);
    if (options.hybrid) {
      this.hybrid = new HybridSearch(storage, options.hybrid);
      this.graph = new MemoryGraph(storage);
    }
  }

  async recall(input: CognitiveQuery, requestSignal?: AbortSignal): Promise<RecallResult> {
    const query = cognitiveQuerySchema.parse(input);
    if (query.agentId !== this.identity.agentId || query.principal !== this.identity.principal) throw new Error('Unknown recall identity');
    const signal = this.signal && requestSignal ? AbortSignal.any([this.signal, requestSignal]) : requestSignal ?? this.signal;
    signal?.throwIfAborted();
    const started = performance.now();
    const id = newId();
    const auditRequest = () => this.log(newMemoryEvent('memory.recall_requested', 'memory.recall', this.clock.now(),
      { queryId: id, goalId: query.goalId, leaseId: id }, { correlationId: id }));
    let snapshot = this.repository.bindSnapshot(query);
    // A read-your-writes lower bound can arrive after the request. An explicit historical cutoff is never moved.
    if (query.minCommitSeq !== undefined && query.knownThroughCommitSeq === undefined) {
      const until = started + Math.min(defaultSearchBudget.deadlineMs, query.budget.deadlineMs);
      while (!snapshot && performance.now() < until) {
        await setTimeout(Math.max(1, Math.min(10, until - performance.now())), undefined, { signal });
        snapshot = this.repository.bindSnapshot(query);
      }
    }
    if (!snapshot) {
      const usage = { latencyMs: Math.floor(performance.now() - started), inputTokens: 0, archiveBytes: 0 };
      auditRequest();
      this.log(newMemoryEvent('memory.recall_completed', 'memory.recall', this.clock.now(),
        { sessionId: id, status: 'unknown', refs: [], usage }, { correlationId: id }));
      return { sessionId: id, status: 'unknown', items: [], evidenceSufficient: false, searchedShards: 0, indexEpochs: [],
        usage, warnings: ['snapshot_unavailable'] };
    }
    const session: Session = {
      id, source: { owner: query.agentId, principal: query.principal, snapshot }, query, expiry: this.clock.now() + 120_000,
      seen: new Map(), warnings: new Set(), candidates: 0, expanded: 0, archiveBytes: 0, inputTokens: 0, workMs: 0, shards: 0,
      rounds: 0, governanceGeneration: this.storage.memory.governance.generation(),
    };
    if (this.sessions.size >= 64) this.sessions.delete(this.sessions.keys().next().value!);
    this.sessions.set(id, session);
    auditRequest();
    const stop = this.deadline(session, started, signal);
    if (query.budget.maxShards === 0 || query.budget.maxRetrievalRounds === 0 || this.remainingCandidates(session) === 0) {
      session.warnings.add('search_budget_exhausted');
      return this.finish(session, [], started);
    }
    session.shards = 1;
    session.rounds = 1;
    let ranked: Ranked[];
    if (query.mode === 'exact') {
      session.candidates += 1;
      const candidate = stop() ? undefined : this.find(session.source, query.text);
      ranked = candidate && matchesMode(candidate, query) ? [{ candidate, rank: 1 }] : [];
    } else if (this.hybrid) {
      const selection = this.hybrid.select(session.source, query);
      if (typeof selection === 'string') {
        session.hybrid = hybridDiagnostics();
        session.warnings.add(selection);
        ranked = this.rank(session, stop);
      } else ranked = await this.rankHybrid(session, selection, started, signal);
    } else ranked = this.rank(session, stop);
    const items: RecallItem[] = [];
    // Bounded oversampling keeps the planner's diversification independent of total corpus size.
    for (const { candidate, rank } of ranked.slice(0, 80)) {
      if (stop()) break;
      const item = this.page(session, candidate, rank);
      if (item) items.push(item);
    }
    signal?.throwIfAborted();
    return this.finish(session, items, started);
  }

  async read(ref: ObjectRef, sessionId: string): Promise<RecallItem> {
    const { items } = this.contents(ref, 'self', sessionId);
    if (!items.length) throw new Error('Memory item is unavailable');
    return items[0];
  }

  async expand(ref: ObjectRef, relation: string, sessionId: string): Promise<RecallResult> {
    if (relation !== 'evidence' && relation !== 'source') throw new Error('Unknown evidence relation');
    return this.contents(ref, relation, sessionId);
  }

  async feedback(sessionId: string, outcomeRef: string): Promise<void> {
    const session = this.requireSession(sessionId);
    const event = this.storage.readEvent(outcomeRef);
    const payload = event?.payload;
    if (event?.type !== 'experience.recorded' || !payload || typeof payload !== 'object' || Array.isArray(payload) ||
        payload.result !== 'verified' || !session.query.goalId || payload.goalId !== session.query.goalId ||
        !this.storage.memory.canDiscloseEvent(event)) throw new Error('Verified outcome is unavailable');
    this.storage.transaction(() => {
      if (!this.storage.db.prepare('INSERT OR IGNORE INTO memory_feedback VALUES (?,?)').run(sessionId, outcomeRef).changes) return;
      const committed = this.storage.append(newEvent('memory.reinforced', 'memory.recall', this.clock.now(), { sessionId, outcomeRef }));
      const insert = this.storage.db.prepare('INSERT INTO memory_reinforcement VALUES (?,?,?)');
      for (const ref of session.seen.values()) {
        const found = this.find(session.source, ref.id);
        if (found && 'record' in found && found.record.ref.version === ref.version) {
          insert.run(BigInt(found.record.commitSeq), committed, event.timestamp);
        }
      }
    });
  }

  usage(sessionId: string): { inputTokens: number; archiveBytes: number; cpuMs: number; candidates: number; rounds: number } {
    const session = this.requireSession(sessionId);
    return {
      inputTokens: session.inputTokens, archiveBytes: session.archiveBytes, cpuMs: Math.floor(session.workMs),
      candidates: session.candidates, rounds: session.rounds,
    };
  }

  private async rankHybrid(session: Session, selection: HybridSelection, started: number, signal?: AbortSignal): Promise<Ranked[]> {
    const { source, query } = session;
    const cap = this.remainingCandidates(session);
    const shardLimit = Math.min(defaultSearchBudget.maxShards, query.budget.maxShards) - 1;
    const totalMs = Math.min(defaultSearchBudget.deadlineMs, query.budget.deadlineMs);
    if (cap < 4 || shardLimit < 1 || totalMs < 20) {
      session.hybrid = hybridDiagnostics();
      session.warnings.add('vector_budget_exhausted');
      return this.rank(session, this.deadline(session, started, signal));
    }
    const until = started + totalMs - Math.max(8, Math.min(55, totalMs * 0.18));
    const stop = () => {
      signal?.throwIfAborted();
      return performance.now() >= until;
    };
    const lexical = this.rank(session, stop, Math.ceil(cap * 0.4));
    if (stop()) {
      session.hybrid = hybridDiagnostics();
      session.warnings.add('vector_deadline');
      return lexical;
    }
    const domains = new Set<string>();
    const cached = new Map<number, Candidate | undefined>();
    const lexicalSeeds: number[] = [];
    for (const { candidate } of lexical.slice(0, 8)) {
      if ('record' in candidate) {
        const seq = Number(candidate.record.commitSeq);
        cached.set(seq, candidate);
        lexicalSeeds.push(seq);
        for (const domain of candidate.record.domainIds.slice(0, 2)) domains.add(domain);
      }
    }
    const admit = (seq: number) => {
      if (!cached.has(seq)) {
        const candidate = this.loadCandidate(source, seq);
        cached.set(seq, candidate && matchesMode(candidate, query) ? candidate : undefined);
      }
      return !!cached.get(seq);
    };
    const vector = await this.hybrid!.search(selection, source, query, {
      candidates: Math.min(this.remainingCandidates(session), Math.max(1, Math.floor(cap * 0.52))), shards: shardLimit,
      rounds: Math.min(defaultSearchBudget.maxRetrievalRounds, query.budget.maxRetrievalRounds), until,
    }, admit, [...domains], signal);
    session.hybrid = vector.diagnostics;
    session.candidates += vector.charged;
    session.shards += vector.diagnostics.attemptedShards.length;
    if (vector.diagnostics.fallbackShards.length) session.rounds++;
    for (const warning of vector.warnings) session.warnings.add(warning);
    const threshold = selection.manifest.profile.metric === 'cosine' ? 0.45 : 0.12;
    const semantic = vector.hits.filter((hit) => hit.score >= threshold).map((hit) => hit.seq);
    const seeds = [...semantic.slice(0, 8), ...lexicalSeeds];
    const graph = diffuseGraph(seeds, (seq) => this.graph!.neighbors(source, seq), (seq) => {
      if (!cached.has(seq)) {
        if (!this.remainingCandidates(session)) { session.warnings.add('candidate_limit'); return false; }
        session.candidates++;
      }
      return admit(seq);
    }, { nodes: Math.min(defaultSearchBudget.maxGraphNodes, query.budget.maxGraphNodes), stop });
    session.expanded = graph.nodes;
    session.hybrid.graphNodes = graph.nodes;
    if (graph.limited) session.warnings.add('expansion_limit');
    if (stop()) session.warnings.add('vector_deadline');

    const fused = new Map<string, Ranked>();
    const merge = (candidate: Candidate, rank: number) => {
      const id = identity(candidate).id;
      fused.set(id, { candidate, rank: (fused.get(id)?.rank ?? 0) + rank });
    };
    for (const [rank, row] of lexical.entries()) merge(row.candidate, 1 / (61 + rank));
    for (const [rank, seq] of semantic.entries()) {
      const candidate = cached.get(seq);
      if (candidate) merge(candidate, 1 / (61 + rank));
    }
    const seedSet = new Set(seeds);
    const associations = [...graph.scores].filter(([seq]) => !seedSet.has(seq))
      .sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, 32);
    for (const [rank, [seq]] of associations.entries()) {
      const candidate = cached.get(seq);
      if (candidate) merge(candidate, 1 / (61 + rank));
    }
    session.counterevidence = new Set([...graph.counterevidence].flatMap((seq) => {
      const candidate = cached.get(seq);
      return candidate ? [identity(candidate).id] : [];
    }));
    return semantic.length || associations.length ? this.rerank(session, fused) : lexical;
  }

  private rank(session: Session, stop: () => boolean, allowance = this.remainingCandidates(session)): Ranked[] {
    const terms = lexicalTerms(session.query.text);
    const entities = [...new Set(session.query.entityIds ?? [])].slice(0, 8);
    const { source } = session;
    const before = session.candidates;
    const cap = Math.min(allowance, this.remainingCandidates(session));
    const streams: Array<{ cursor: IterableIterator<number>; rank: number; pending?: true; seen: Set<number> }> = [];
    if (terms.length) {
      streams.push({ cursor: this.catalog.lexical(source, terms, true, cap + 1), rank: 0, seen: new Set() },
        { cursor: this.catalog.lexical(source, terms, false, cap + 1), rank: 0, seen: new Set() });
    }
    if (entities.length) streams.push({ cursor: this.catalog.entities(source, entities, cap + 1), rank: 0, seen: new Set() });
    if (terms.length || entities.length) streams.push({
      cursor: this.catalog.pending(source, cap + 1), rank: 0, pending: true, seen: new Set(),
    });
    const fused = new Map<string, Ranked>();
    const materialized = new Map<number, Candidate | undefined>();
    try {
      while (streams.length && !stop()) {
        for (const stream of streams.slice()) {
          if (stop()) break;
          const next = stream.cursor.next();
          if (next.done) { streams.splice(streams.indexOf(stream), 1); continue; }
          if (session.candidates - before >= cap) {
            session.warnings.add('candidate_limit');
            if (stream.pending || streams.some((one) => one.pending)) session.warnings.add('index_lag');
            return this.rerank(session, fused);
          }
          session.candidates += 1;
          if (stream.seen.has(next.value)) continue;
          stream.seen.add(next.value);
          if (!materialized.has(next.value)) materialized.set(next.value, this.loadCandidate(source, next.value));
          const candidate = materialized.get(next.value);
          if (!candidate || !matchesMode(candidate, session.query)) continue;
          if (stream.pending) {
            if ('archive' in candidate) { session.warnings.add('index_lag'); continue; }
            const text = searchableForRecall(`${candidate.record.title} ${candidate.record.summary}`).toLowerCase();
            if (!(terms.length && terms.every((term) => text.includes(term))) &&
                !entities.some((entity) => candidate.record.entityIds.includes(entity))) continue;
          }
          const key = identity(candidate).id;
          const prior = fused.get(key);
          const score = 1 / (60 + ++stream.rank);
          fused.set(key, { candidate, rank: (prior?.rank ?? 0) + score });
        }
      }
      if (streams.some((stream) => stream.pending)) session.warnings.add('index_lag');
    } finally {
      for (const stream of streams) stream.cursor.return?.();
    }
    return this.rerank(session, fused);
  }

  private rerank(session: Session, candidates: Map<string, Ranked>): Ranked[] {
    const recent = this.storage.db.prepare(`
      SELECT observed_at FROM memory_reinforcement WHERE revision_seq=? AND feedback_seq<=? AND observed_at<=?
      ORDER BY feedback_seq DESC LIMIT 32
    `);
    return [...candidates.values()].map(({ candidate, rank }) => {
      const observed = 'record' in candidate ? candidate.record.observedAt : candidate.archive.observedAt;
      const confidence = 'record' in candidate ? candidate.record.confidence : 0.5;
      const { validAt, knownThroughCommitSeq } = session.source.snapshot;
      const reinforcement = 'record' in candidate ? recent.all(BigInt(candidate.record.commitSeq), BigInt(knownThroughCommitSeq), validAt)
        .reduce((sum, touch) => sum + ruleActivation(Number(touch.observed_at), validAt), 0) : 0;
      const activation = Math.min(1, ruleActivation(observed, validAt) * 0.8 + 0.2 * Math.log1p(reinforcement) / Math.log(33));
      const score = 0.55 * Math.min(1, rank * 61 / 3) + 0.25 * activation + 0.2 * confidence;
      return { candidate, rank: score };
    }).sort((a, b) => b.rank - a.rank || identity(a.candidate).id.localeCompare(identity(b.candidate).id));
  }

  private loadCandidate(source: RecallSource, seq: number): Candidate | undefined {
    const record = this.catalog.memoryBySeq(source, seq);
    if (record) return this.withEvidence(source, record);
    const archive = this.catalog.archive(source, { seq });
    if (archive) return { archive };
  }

  private find(source: RecallSource, id: string): Candidate | undefined {
    const record = this.catalog.memory(source, id);
    if (record) return this.withEvidence(source, record);
    const archive = this.catalog.archive(source, { id });
    if (archive) return { archive };
  }

  private withEvidence(source: RecallSource, record: MemoryRecord): Candidate | undefined {
    const refs = this.repository.evidence(record.commitSeq);
    if (record.kind === 'schema') {
      const learned = this.storage.memory.learning.assess(record.commitSeq, source.principal, source.snapshot);
      if (learned === 'unavailable') return undefined;
      if (learned) {
        record = { ...record, confidence: learned.confidence, status: learned.disputed ? 'disputed' : record.status };
        const known = new Set(refs.map(({ ownerId, eventId }) => JSON.stringify([ownerId, eventId])));
        for (const evidence of learned.counterevidence) if (!known.has(JSON.stringify([evidence.ownerId, evidence.eventId]))) refs.push(evidence);
      }
    }
    if (refs.some((ref) => {
      const row = this.storage.readEvent(ref.eventId);
      return !row || BigInt(row.seq) > BigInt(source.snapshot.knownThroughCommitSeq) ||
        !this.storage.memory.allows('event', ref.eventId, ref.ownerId, source.principal);
    })) return undefined;
    return { record, evidence: refs };
  }

  private page(session: Session, candidate: Candidate, score: number): RecallItem | undefined {
    if ('record' in candidate) {
      const { record } = candidate;
      if (!this.storage.memory.allows('memory', record.ref.id, record.ownerId, session.source.principal) ||
          candidate.evidence.some((ref) => !this.storage.memory.allows('event', ref.eventId, ref.ownerId, session.source.principal))) {
        return undefined;
      }
      return { ref: record.ref, kind: record.kind, excerpt: `${record.title}\n${record.summary}`.slice(0, 1_024),
        score, confidence: record.confidence, evidenceRefs: candidate.evidence, validUntil: record.validUntil,
        caveats: [
          ...(record.status === 'disputed' ? ['disputed'] : []),
          ...(record.environmentVersion && !session.query.environmentVersion ? ['environment_scope'] : []),
          ...(session.counterevidence?.has(record.ref.id) ? ['graph_counterevidence'] : []),
        ], tokenCount: 0 };
    }
    const { archive } = candidate;
    if (archive.costBytes > Math.min(defaultSearchBudget.maxArchiveBytes, session.query.budget.maxArchiveBytes) - session.archiveBytes) {
      session.warnings.add('archive_byte_limit');
      return undefined;
    }
    session.archiveBytes += archive.costBytes;
    try {
      const content = this.catalog.load(session.source, archive);
      if (!content) return undefined;
      return { ref: identity(candidate), kind: 'episode', excerpt: `${archive.title}\n${content.subarray(0, 1_024).toString('utf8')}`,
        score, evidenceRefs: [archive.evidence], caveats: [], tokenCount: 0 };
    } catch {
      session.warnings.add('archive_unavailable');
      return undefined;
    }
  }

  private contents(input: ObjectRef, relation: string, sessionId: string): RecallResult {
    const ref = objectRefSchema.parse(input);
    const session = this.requireSession(sessionId);
    const started = performance.now();
    const stop = this.deadline(session, started);
    if (session.seen.get(ref.id)?.version !== ref.version || stop()) return this.finish(session, [], started, false);
    if (session.rounds >= Math.min(defaultSearchBudget.maxRetrievalRounds, session.query.budget.maxRetrievalRounds)) {
      session.warnings.add('search_round_limit');
      return this.finish(session, [], started, false);
    }
    session.rounds += 1;
    session.governanceGeneration = this.storage.memory.governance.generation();
    const candidate = this.find(session.source, ref.id);
    if (!candidate || identity(candidate).version !== ref.version) return this.finish(session, [], started, false);
    if (relation === 'self') {
      const item = this.page(session, candidate, 1);
      return this.finish(session, item ? [item] : [], started, false);
    }
    const sources = 'record' in candidate ? candidate.evidence : [candidate.archive.evidence];
    const items: RecallItem[] = [];
    for (const ref of sources) {
      if (stop()) break;
      if (session.expanded >= Math.min(defaultSearchBudget.maxGraphNodes, session.query.budget.maxGraphNodes)) {
        session.warnings.add('expansion_limit');
        break;
      }
      session.expanded += 1;
      const archive = this.catalog.archive({
        ...session.source, owner: ref.ownerId,
        snapshot: { ...session.source.snapshot, validAt: Number.MAX_SAFE_INTEGER },
      }, { id: ref.eventId });
      if (!archive || archive.evidence.sha256 !== ref.sha256) continue;
      const item = this.page(session, { archive }, 1);
      if (item) items.push(item);
    }
    return this.finish(session, items, started, false);
  }

  private finish(session: Session, ranked: RecallItem[], started: number, audit = true): RecallResult {
    const end = this.deadline(session, started);
    const plan = this.planner.plan(end() ? [] : ranked, Math.max(0,
      Math.min(defaultSearchBudget.maxInputTokens, session.query.budget.maxInputTokens) - session.inputTokens));
    const timedOut = end();
    const visibilityChanged = this.storage.memory.governance.generation() !== session.governanceGeneration;
    if (visibilityChanged) session.warnings.add('visibility_changed');
    const items = timedOut || visibilityChanged ? [] : plan.items;
    if (plan.clipped) session.warnings.add('context_token_limit');
    if (!timedOut && !visibilityChanged) session.inputTokens += plan.tokens;
    for (const item of items) session.seen.set(item.ref.id, item.ref);
    session.workMs += performance.now() - started;
    const result: RecallResult = {
      sessionId: session.id, status: session.warnings.size ? 'partial' : items.length ? 'complete' : 'unknown',
      snapshot: session.source.snapshot, items,
      evidenceSufficient: items.some((item) => item.evidenceRefs.length && !item.caveats.length &&
        (session.query.mode !== 'factual' || item.kind === 'belief' || item.kind === 'schema')),
      indexEpochs: session.shards ? [lexicalEpoch, ...(!visibilityChanged && session.hybrid?.epoch ? [session.hybrid.epoch] : [])] : [],
      searchedShards: session.shards,
      usage: { latencyMs: Math.floor(session.workMs), inputTokens: session.inputTokens, archiveBytes: session.archiveBytes },
      warnings: [...session.warnings],
      ...(audit && session.hybrid && !visibilityChanged ? { hybrid: session.hybrid } : {}),
    };
    if (audit) this.log(newMemoryEvent('memory.recall_completed', 'memory.recall', this.clock.now(), {
      sessionId: session.id, status: result.status, snapshot: result.snapshot, refs: items.map((item) => item.ref), usage: result.usage,
    }, { correlationId: session.id }));
    return result;
  }

  private remainingCandidates(session: Session): number {
    return Math.min(defaultSearchBudget.maxCandidates, session.query.budget.maxCandidates) - session.candidates;
  }

  private deadline(session: Session, started: number, signal = this.signal): () => boolean {
    return () => {
      signal?.throwIfAborted();
      if (performance.now() - started + session.workMs < Math.min(defaultSearchBudget.deadlineMs, session.query.budget.deadlineMs)) return false;
      session.warnings.add('deadline');
      return true;
    };
  }

  private requireSession(id: string): Session {
    this.signal?.throwIfAborted();
    const session = this.sessions.get(id);
    if (!session || session.expiry <= this.clock.now()) throw new Error('Recall session is unavailable');
    return session;
  }

  private log(event: Parameters<Storage['append']>[0]): void {
    if (this.audit) this.storage.append(event);
  }
}
