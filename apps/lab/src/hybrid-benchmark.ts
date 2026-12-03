import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { cpus, platform, totalmem } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout } from 'node:timers/promises';
import { VirtualClock } from '@perennis/kernel';
import type { CognitiveQuery, EmbeddingAdapter } from '@perennis/protocol';
import { CognitiveMemory, defaultSearchBudget, HybridSearch } from '@perennis/runtime';
import { MemoryGraph, Storage, VectorIndex } from '@perennis/storage';

const owner = 'hybrid-fixture';
const identity = { agentId: owner, principal: owner };
const at = Date.UTC(2026, 2, 1);
const shardCount = 24;
const topics = 4 * shardCount;
const qps = 10;
const seed = 8_119;
const dimension = topics + 2;
const epoch = 'fixture-cosine-v1';
const scenarios = ['lexical', 'paraphrase', 'crossDomain'] as const;
interface Measurement {
  ms: number;
  scenario: typeof scenarios[number];
  warnings: string[];
  hit: boolean;
  partial: boolean;
  timeout: boolean;
  budgetViolation: boolean;
  attempted: string[];
  fallback: string[];
  routeCovered: boolean;
  initialCovered: boolean;
}
const domain = (shard: number) => `family${Math.floor(shard / 6)}/area${shard}`;

function parameters(n: number) { return { topic: (n - 1) % topics, position: Math.floor((n - 1) / topics) }; }

function embedding(position: number, topic: number, rowsPerTopic: number): Float32Array {
  const angle = 2 * Math.PI * position / rowsPerTopic;
  const vector = new Float32Array(dimension);
  vector[topic] = 0.86;
  vector[topics] = 0.51 * Math.cos(angle);
  vector[topics + 1] = 0.51 * Math.sin(angle);
  return vector;
}

/** Exhaustive flat oracle. It reads the original fixture coordinates and never consults IVF or a route directory. */
function exact(query: Float32Array, corpus: Float32Array, objects: number): number[] {
  const top: { seq: number; score: number }[] = [];
  for (let seq = 1; seq <= objects; seq++) {
    let dot = 0;
    const offset = (seq - 1) * dimension;
    for (let i = 0; i < dimension; i++) dot += query[i] * corpus[offset + i];
    const score = Math.min(1, dot);
    if (top.length === 10 && score <= top[9].score) continue;
    const index = top.findIndex((hit) => hit.score < score);
    top.splice(index === -1 ? top.length : index, 0, { seq, score });
    if (top.length > 10) top.pop();
  }
  return top.map(({ seq }) => seq);
}

function unit(vector: Float32Array): Float32Array {
  const length = Math.hypot(...vector);
  return vector.map((value) => value / length);
}

function populate(store: Storage, objects: number): void {
  const { db } = store;
  const events = db.prepare(`
    WITH RECURSIVE series(n) AS (SELECT CAST(? AS INTEGER) UNION ALL SELECT n+1 FROM series WHERE n<?)
    INSERT INTO events(seq,id,type,source,timestamp,priority,payload,schema_version)
    SELECT n,'fixture-'||n,'memory.record_committed','memory.catalog',?,0,
      json_object('ownerId',?,'ref',json_object('id','m'||n,'version',1),'commitSeq',CAST(n AS TEXT)),1 FROM series
  `);
  const versions = db.prepare(`
    INSERT INTO memory_versions(owner_id,id,version,commit_seq,committed_at,revision)
    SELECT ?, 'm'||seq,1,seq,?,json_object('ownerId',?,'ref',json_object('id','m'||seq,'version',1),
      'schemaVersion',1,'kind','belief','status','verified',
      'title','key'||((seq-1)%${topics})||'v'||((seq-1)/${topics}),
      'summary','observation'||seq, 'contentRef','fixture:'||seq, 'sourceRefs',json('[]'),
      'evidenceManifestRef','synthetic:'||seq,'entityIds',json('[]'),
      'domainIds',json_array('family'||(((seq-1)%${topics})/24)||'/area'||(((seq-1)%${topics})/4)),
      'observedAt',?,'validFrom',?,'accessPolicyId','owner','retentionPolicyId','benchmark',
      'confidence',0.92,'confidenceMethod','fixture') FROM events WHERE seq BETWEEN ? AND ?
  `);
  const heads = db.prepare('INSERT INTO memory_heads SELECT owner_id,id,version FROM memory_versions WHERE commit_seq BETWEEN ? AND ?');
  const queue = db.prepare('INSERT INTO memory_outbox(event_seq) SELECT seq FROM events WHERE seq BETWEEN ? AND ?');
  for (let start = 1; start <= objects; start += 20_000) {
    const end = Math.min(objects, start + 19_999);
    store.transaction(() => {
      events.run(start, end, at, owner);
      versions.run(owner, at, owner, at, at, start, end);
      heads.run(start, end);
      queue.run(start, end);
    });
  }
  while (store.memory.flushIndex(8_192) === 8_192) { /* use the runtime FTS5 projection */ }
  const graph = new MemoryGraph(store);
  for (let n = 1; n <= shardCount; n++) {
    graph.link(owner, { id: `m${n}`, version: 1 }, { id: `m${n + topics}`, version: 1 }, 'related_to', at);
  }
}

export async function runHybridBenchmark(dir: string, objects: number, queries = 120) {
  if (!Number.isSafeInteger(objects) || objects < topics * 2 || objects > 1_000_000 ||
      !Number.isSafeInteger(queries) || queries < 3 || queries > 1_200) throw new RangeError('Invalid hybrid benchmark size');
  mkdirSync(dir, { recursive: true });
  const database = join(dir, `hybrid-${objects}.sqlite`);
  if (statSync(database, { throwIfNoEntry: false })) throw new Error(`Benchmark database already exists: ${database}`);
  const rowsPerTopic = Math.ceil(objects / topics);
  const adapter: EmbeddingAdapter = {
    profile: { modelId: 'fixture-orbits', modelRevision: '1', dimension, metric: 'cosine', preprocessingHash: '1'.repeat(64) },
    async embed(texts) {
      return texts.map((text) => {
        const match = /(?:key|alias)(\d+)v(\d+)/.exec(text);
        if (!match) throw new Error('Unexpected benchmark input');
        return embedding(Number(match[2]), Number(match[1]), rowsPerTopic);
      });
    },
  };
  const started = performance.now();
  let catalogMs: number, indexMs: number;
  const store = new Storage(database, { create: true });
  try {
    populate(store, objects);
    catalogMs = Math.round(performance.now() - started);
    const index = new VectorIndex(store);
    const indexStart = performance.now();
    const manifest = await index.build(owner, epoch, adapter);
    if (manifest.records !== objects) throw new Error('Vector epoch is incomplete');
    index.activate(owner, epoch, at, null);
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    indexMs = Math.round(performance.now() - indexStart);
  } finally { store.close(); }

  const reader = new Storage(database, { readOnly: true });
  try {
    const cases = Array.from({ length: queries }, (_, i) => {
      const target = 1 + (Math.imul(seed + i, 104_729) >>> 0) % objects;
      const { topic, position } = parameters(target);
      const shard = Math.floor(topic / 4);
      const scenario = scenarios[i % scenarios.length];
      const wrongFamily = ((Math.floor(shard / 6) + 1) % 4) * 6;
      const query: CognitiveQuery = {
        ...identity, text: `${scenario === 'lexical' ? 'key' : 'alias'}${topic}v${position}`,
        domainIds: scenario === 'crossDomain' ? Array.from({ length: 4 }, (_, shift) => domain(wrongFamily + shift)) : undefined,
        mode: 'factual', budget: defaultSearchBudget,
      };
      return { target, topic, position, shard: domain(shard), scenario, query };
    });
    const options = { adapters: [adapter] };
    const measure = async (hybrid: boolean) => {
      const engine = new CognitiveMemory(reader, new VirtualClock(at), identity, { audit: false, hybrid: hybrid ? options : undefined });
      for (const { query } of cases.slice(0, 12)) await engine.recall(query);
      const measurements: Measurement[] = [];
      const begin = performance.now();
      for (const [i, item] of cases.entries()) {
        const delay = begin + i * 1_000 / qps - performance.now();
        if (delay > 0) await setTimeout(delay);
        const before = performance.now();
        const result = await engine.recall(item.query);
        const ms = performance.now() - before;
        const usage = engine.usage(result.sessionId);
        const budget = item.query.budget;
        const diag = result.hybrid;
        measurements.push({
          ms, warnings: result.warnings, scenario: item.scenario, hit: result.items.some(({ ref }) => ref.id === `m${item.target}`),
          partial: result.status === 'partial', timeout: result.warnings.includes('deadline'),
          budgetViolation: usage.candidates > budget.maxCandidates || usage.rounds > budget.maxRetrievalRounds ||
            usage.inputTokens > budget.maxInputTokens || usage.archiveBytes > budget.maxArchiveBytes ||
            result.searchedShards > budget.maxShards || (diag?.graphNodes ?? 0) > budget.maxGraphNodes,
          attempted: diag?.attemptedShards ?? [], fallback: diag?.fallbackShards ?? [],
          routeCovered: diag?.attemptedShards.includes(item.shard) ?? false,
          initialCovered: (diag?.attemptedShards.includes(item.shard) && !diag.fallbackShards.includes(item.shard)) ?? false,
        });
      }
      const actualQps = queries / ((performance.now() - begin + 1_000 / qps) / 1_000);
      const sorted = measurements.map(({ ms }) => ms).sort((a, b) => a - b);
      const percentile = (p: number) => Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(3));
      const count = (field: 'hit' | 'partial' | 'timeout' | 'budgetViolation' | 'routeCovered' | 'initialCovered') =>
        measurements.filter((row) => row[field]).length;
      return { actualQps: Number(actualQps.toFixed(2)), p50Ms: percentile(0.5), p95Ms: percentile(0.95), p99Ms: percentile(0.99),
        recallAt20: count('hit') / queries, hits: count('hit'), partial: count('partial'), timeouts: count('timeout'),
        budgetViolations: count('budgetViolation'),
        ...(hybrid ? { initialRouteCoverage: count('initialCovered') / queries, routeCoverage: count('routeCovered') / queries,
          fallbackQueries: measurements.filter((row) => row.fallback.length).length } : {}),
        cohorts: Object.fromEntries(scenarios.map((scenario) => {
          const rows = measurements.filter((item) => item.scenario === scenario);
          return [scenario, { n: rows.length, hits: rows.filter((item) => item.hit).length,
            ...(hybrid ? { covered: rows.filter((item) => item.routeCovered).length } : {}) }];
        })),
        measurements,
      };
    };
    const baseline = await measure(false);
    const hybrid = await measure(true);
    const oracleStart = performance.now();
    const corpus = new Float32Array(dimension * objects);
    for (let seq = 1; seq <= objects; seq++) {
      const { topic, position } = parameters(seq);
      corpus.set(unit(embedding(position, topic, rowsPerTopic)), (seq - 1) * dimension);
    }
    const search = new HybridSearch(reader, options);
    const source = { owner, principal: owner, snapshot: { validAt: at, knownThroughCommitSeq: String(objects + shardCount + 1) } };
    let annHits = 0;
    const oracle = [];
    for (const item of cases) {
      const truth = exact(unit(embedding(item.position, item.topic, rowsPerTopic)), corpus, objects);
      const selected = search.select(source, item.query);
      if (typeof selected === 'string') throw new Error(selected);
      const result = await search.search(selected, source, item.query, {
        candidates: Math.floor(defaultSearchBudget.maxCandidates * 0.52), shards: defaultSearchBudget.maxShards - 1,
        rounds: defaultSearchBudget.maxRetrievalRounds, until: performance.now() + defaultSearchBudget.deadlineMs,
      }, () => true);
      const found = result.hits.slice(0, 10).map(({ seq }) => seq);
      const overlap = found.filter((seq) => truth.includes(seq)).length;
      annHits += overlap;
      oracle.push({ target: item.target, scenario: item.scenario, truth, found, overlap, warnings: result.warnings });
    }
    const report = {
      formatVersion: 1, objects, queries, seed, dimension, shardCount, targetQps: qps, catalogMs, indexMs,
      bytes: statSync(database).size, annHits, annRecallAt10: annHits / (queries * 10), oracleMs: Math.round(performance.now() - oracleStart),
      baseline, hybrid, oracle, host: { platform: platform(), node: process.version, cpu: cpus()[0]?.model,
        logicalCores: cpus().length, memoryBytes: totalmem() },
    };
    writeFileSync(join(dir, `hybrid-${objects}.json`), `${JSON.stringify(report, null, 2)}\n`);
    const { measurements: _baseline, ...baselineSummary } = baseline;
    const { measurements: _hybrid, ...hybridSummary } = hybrid;
    const { oracle: _oracle, ...summary } = report;
    return { ...summary, baseline: baselineSummary, hybrid: hybridSummary };
  } finally { reader.close(); }
}
