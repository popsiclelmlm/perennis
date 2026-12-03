import { performance } from 'node:perf_hooks';
import { embeddingFingerprint } from '@perennis/protocol';
import type { CognitiveQuery, EmbeddingAdapter, RecallResult } from '@perennis/protocol';
import { domainShardPath, embedBatch, VectorIndex, vectorScore } from '@perennis/storage';
import type { RecallSource, Storage, VectorEpoch, VectorHit } from '@perennis/storage';

type ShardResult = ReturnType<VectorIndex['searchShard']>;
export type ShardExecutor = (shard: string, signal: AbortSignal, search: () => ShardResult) => ShardResult | Promise<ShardResult>;
export interface HybridSearchOptions {
  adapters: readonly EmbeddingAdapter[];
  shadowEpoch?: string;
  shardTimeoutMs?: number;
  executeShard?: ShardExecutor;
}

export interface HybridSelection { manifest: VectorEpoch; adapter: EmbeddingAdapter }
type HybridDiagnostics = NonNullable<RecallResult['hybrid']>;
interface SearchResult {
  hits: VectorHit[];
  diagnostics: HybridDiagnostics;
  charged: number;
  warnings: string[];
}

export function hybridDiagnostics(): HybridDiagnostics {
  return { attemptedShards: [], fallbackShards: [], failedShards: [], scannedVectors: 0, graphNodes: 0 };
}

class SearchTimeout extends Error {}

async function bounded<T>(deadline: number, parent: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T> | T): Promise<T> {
  parent?.throwIfAborted();
  const remaining = deadline - performance.now();
  if (remaining <= 0) throw new SearchTimeout();
  const controller = new AbortController();
  const abort = () => controller.abort(parent!.reason);
  parent?.addEventListener('abort', abort, { once: true });
  const interrupted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
  });
  const timer = setTimeout(() => controller.abort(new SearchTimeout()), Math.ceil(remaining));
  try {
    const result = await Promise.race([interrupted, Promise.resolve().then(() => work(controller.signal))]);
    parent?.throwIfAborted();
    if (performance.now() >= deadline) throw new SearchTimeout();
    return result;
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', abort);
    controller.abort();
  }
}

export class HybridSearch {
  private readonly index: VectorIndex;
  private readonly storage: Storage;
  private readonly options: HybridSearchOptions;
  private readonly adapters = new Map<string, EmbeddingAdapter>();
  private readonly shardTimeout: number;

  constructor(storage: Storage, options: HybridSearchOptions) {
    this.index = new VectorIndex(storage);
    this.storage = storage;
    this.options = options;
    this.shardTimeout = options.shardTimeoutMs ?? 65;
    if (!Number.isSafeInteger(this.shardTimeout) || this.shardTimeout < 1 || this.shardTimeout > 500) {
      throw new Error('Invalid vector shard timeout');
    }
    for (const adapter of options.adapters) {
      const fingerprint = embeddingFingerprint(adapter.profile);
      if (this.adapters.has(fingerprint) || (adapter.maxQueryUsdMicros ?? 0n) < 0n) throw new Error('Invalid embedding adapter');
      this.adapters.set(fingerprint, adapter);
    }
  }

  select(source: RecallSource, query: CognitiveQuery): HybridSelection | string {
    if (source.owner !== source.principal) return 'vector_scope_unavailable';
    const cut = source.snapshot.knownThroughCommitSeq;
    let manifest: VectorEpoch | undefined;
    try {
      manifest = this.options.shadowEpoch === undefined ? this.index.active(source.owner, cut) : this.index.epoch(source.owner, this.options.shadowEpoch);
    } catch {
      return 'vector_index_unavailable';
    }
    if (!manifest || BigInt(manifest.sourceSeq) > BigInt(cut)) return 'vector_index_unavailable';
    if (manifest.governanceGeneration !== this.storage.memory.governance.generation()) return 'vector_governance_lag';
    const adapter = this.adapters.get(manifest.fingerprint);
    if (!adapter) return 'vector_model_unavailable';
    if ((adapter.maxQueryUsdMicros ?? 0n) > BigInt(query.budget.maxUsdMicros)) return 'vector_cost_limit';
    return { manifest, adapter };
  }

  async search(selection: HybridSelection, source: RecallSource, query: CognitiveQuery, budget: {
    candidates: number; shards: number; rounds: number; until: number;
  }, allowed: (seq: number) => boolean, inferredDomains: readonly string[] = [], parent?: AbortSignal): Promise<SearchResult> {
    const { manifest, adapter } = selection;
    const diagnostics = { ...hybridDiagnostics(), epoch: manifest.epoch };
    const result: SearchResult = { hits: [], diagnostics, charged: 0, warnings: [] };
    const { warnings } = result;
    if (this.index.hasNewRevisions(manifest, source.snapshot.knownThroughCommitSeq)) warnings.push('vector_index_lag');
    if (budget.candidates <= 0 || budget.shards <= 0) {
      warnings.push('vector_budget_exhausted');
      return result;
    }
    let vector: Float32Array;
    try {
      [vector] = await bounded(Math.min(budget.until, performance.now() + 150), parent,
        (signal) => embedBatch(adapter, [query.text.slice(0, 8_192)], signal, manifest.fingerprint));
    } catch (error) {
      parent?.throwIfAborted();
      warnings.push(error instanceof SearchTimeout ? 'embedding_timeout' : 'embedding_unavailable');
      return result;
    }
    if (manifest.governanceGeneration !== this.storage.memory.governance.generation()) {
      warnings.push('vector_governance_lag');
      return result;
    }
    const score = (center: Float32Array) => vectorScore(vector, center, manifest.profile.metric);
    const explicit = (query.domainIds ?? []).map(domainShardPath);
    const inferred = inferredDomains.map(domainShardPath);
    const initialLimit = Math.min(4, budget.shards, budget.candidates);
    const allowFallback = budget.rounds > 1 && budget.shards > 1 && budget.candidates > 1;
    const attempted = new Set<string>();
    const hits = new Map<number, VectorHit>();
    try {
      const initial = this.route(manifest, score, explicit, inferred, budget.until, warnings)
        .slice(0, allowFallback ? Math.min(initialLimit, budget.shards - 1) : initialLimit);
      const initialBudget = allowFallback ? Math.max(initial.length, Math.floor(budget.candidates * 0.68)) : budget.candidates;
      const run = async (shards: string[], candidates: number, fallback: boolean) => {
        const outcomes = await Promise.all(shards.map(async (shard, i) => {
          const quota = Math.floor(candidates / shards.length) + Number(i < candidates % shards.length);
          attempted.add(shard);
          diagnostics.attemptedShards.push(shard);
          if (fallback) diagnostics.fallbackShards.push(shard);
          try {
            const deadline = Math.min(budget.until, performance.now() + this.shardTimeout);
            const value = await bounded(deadline, parent, (signal) => {
              let started = false;
              const search = () => {
                signal.throwIfAborted();
                if (performance.now() >= deadline) throw new SearchTimeout();
                if (started) throw new Error('The shard quota was already dispatched');
                started = true;
                return this.index.searchShard(manifest, shard, vector, quota, (seq) => {
                  if (performance.now() >= deadline) throw new SearchTimeout();
                  return allowed(seq);
                }, signal);
              };
              return this.options.executeShard ? this.options.executeShard(shard, signal, search) : search();
            });
            if (!Number.isSafeInteger(value.visited) || value.visited < value.hits.length || value.visited > quota) {
              throw new Error('Invalid shard accounting');
            }
            return { shard, value };
          } catch (error) {
            return { shard, reason: error instanceof SearchTimeout ? 'timeout' as const : 'unavailable' as const, quota };
          }
        }));
        parent?.throwIfAborted();
        for (const outcome of outcomes) {
          if (outcome.value) {
            const { hits: found, visited, limited } = outcome.value;
            result.charged += visited;
            diagnostics.scannedVectors += visited;
            if (limited && !warnings.includes('ann_candidate_limit')) warnings.push('ann_candidate_limit');
            for (const hit of found) hits.set(hit.seq, hit);
          } else {
            result.charged += outcome.quota;
            diagnostics.failedShards.push({ shard: outcome.shard, reason: outcome.reason });
            const warning = `shard_${outcome.reason}`;
            if (!warnings.includes(warning)) warnings.push(warning);
          }
        }
      };
      await run(initial, initialBudget, false);
      const best = Math.max(-Infinity, ...[...hits.values()].map((hit) => hit.score));
      const weak = best < (manifest.profile.metric === 'cosine' ? 0.75 : 0.25) || hits.size < 10;
      if (weak || query.mode === 'exploratory' || diagnostics.failedShards.length > 0) {
        const remaining = budget.candidates - result.charged;
        const limit = Math.min(budget.shards - attempted.size, remaining);
        if (allowFallback && limit > 0 && performance.now() < budget.until) {
          const directory = this.index.representatives(manifest, 257);
          if (directory.length > 256) warnings.push('fallback_directory_limit');
          const ranked = new Map<string, number>();
          for (const { shard, center } of directory.slice(0, 256)) {
            if (performance.now() >= budget.until) break;
            if (!attempted.has(shard)) ranked.set(shard, Math.max(ranked.get(shard) ?? -Infinity, score(center)));
          }
          const fallback = [...ranked].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .slice(0, limit).map(([shard]) => shard);
          await run(fallback, remaining, true);
        } else warnings.push('fallback_budget_exhausted');
      }
    } catch {
      parent?.throwIfAborted();
      warnings.push('vector_route_unavailable');
    }
    if (performance.now() >= budget.until) warnings.push('vector_deadline');
    result.hits = [...hits.values()].sort((a, b) => b.score - a.score || a.seq - b.seq).slice(0, 80);
    return result;
  }

  private route(manifest: VectorEpoch, similarity: (vector: Float32Array) => number, explicit: string[], inferred: string[],
    until: number, warnings: string[]): string[] {
    let frontier = [''];
    const leaves = new Map<string, number>();
    const related = (path: string, hints: string[]) => hints.some((hint) =>
      hint === path || hint.startsWith(`${path}/`) || path.startsWith(`${hint}/`));
    for (let depth = 0; depth < 6 && frontier.length && performance.now() < until; depth++) {
      const next: { path: string; rank: number }[] = [];
      for (const parent of frontier) {
        if (performance.now() >= until) break;
        const children = this.index.children(manifest, parent, 33);
        if (children.length > 32 && !warnings.includes('route_directory_limit')) warnings.push('route_directory_limit');
        for (const { path, center, isShard } of children.slice(0, 32)) {
          const rank = similarity(center) + (related(path, explicit) ? 1.1 : 0) + (related(path, inferred) ? 0.1 : 0);
          next.push({ path, rank });
          if (isShard) leaves.set(path, rank);
        }
      }
      frontier = next.sort((a, b) => b.rank - a.rank || a.path.localeCompare(b.path)).slice(0, 4).map(({ path }) => path);
    }
    return [...leaves].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([path]) => path);
  }
}
