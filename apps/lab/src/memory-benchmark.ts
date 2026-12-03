import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { cpus, platform, totalmem } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout } from 'node:timers/promises';
import { VirtualClock } from '@perennis/kernel';
import { CognitiveMemory, defaultSearchBudget } from '@perennis/runtime';
import { Storage } from '@perennis/storage';

const owner = 'memory-benchmark-v1';
const at = Date.UTC(2026, 2, 1);
const batchSize = 20_000;
const qps = 10;
const seed = 8_119;
const topics = 4_096;

function percentile(samples: number[], p: number): number {
  return Math.round(samples[Math.ceil(samples.length * p) - 1] * 1_000) / 1_000;
}

export async function runMemoryBenchmark(dir: string, objects: number, queries = 120) {
  if (!Number.isSafeInteger(objects) || objects < 1 || !Number.isSafeInteger(queries) || queries < 2) throw new RangeError('Invalid benchmark size');
  mkdirSync(dir, { recursive: true });
  const database = join(dir, `memory-${objects}.sqlite`);
  if (statSync(database, { throwIfNoEntry: false })) throw new Error(`Benchmark database already exists: ${database}`);
  const store = new Storage(database, { create: true });
  const created = performance.now();
  try {
    const { db } = store;
    // Bulk ingest the fixed synthetic corpus through the same Catalog, projection schema and FTS5 index.
    const insert = db.prepare(`
      WITH RECURSIVE nums(n) AS (SELECT CAST(? AS INTEGER) UNION ALL SELECT n+1 FROM nums WHERE n<?)
      INSERT INTO events(seq,id,type,source,timestamp,priority,payload,schema_version)
      SELECT n,'m'||n,'memory.record_committed','memory.catalog',?,0,
        json_object('ownerId',?,'ref',json_object('id','m'||n,'version',1),'commitSeq',CAST(n AS TEXT)),1 FROM nums
    `);
    const versions = db.prepare(`
      INSERT INTO memory_versions(owner_id,id,version,commit_seq,committed_at,revision)
      SELECT ?,id,1,seq,?,json_object('ownerId',?,'ref',json_object('id',id,'version',1),
        'schemaVersion',1,'kind','belief','status','verified',
        'title','casekeyword'||seq||' 工单巡检',
        'summary','group'||(seq % ${topics})||' 内存泄漏诊断 casekeyword'||seq,
        'contentRef','body:'||id,'sourceRefs',json('[]'),'evidenceManifestRef','synthetic:'||id,
        'entityIds',json_array('entity-'||(seq % ${topics})),'domainIds',json_array('support'),
        'observedAt',?,'validFrom',?,'accessPolicyId','owner','retentionPolicyId','benchmark',
        'confidence',0.95,'confidenceMethod','synthetic-oracle')
      FROM events WHERE seq BETWEEN ? AND ?
    `);
    const heads = db.prepare('INSERT INTO memory_heads SELECT owner_id,id,version FROM memory_versions WHERE commit_seq BETWEEN ? AND ?');
    const entities = db.prepare(`
      INSERT INTO memory_entity_projection SELECT m.owner_id,'entity-'||(m.commit_seq % ${topics}),m.commit_seq
      FROM memory_versions m WHERE commit_seq BETWEEN ? AND ?
    `);
    const queue = db.prepare('INSERT INTO memory_outbox(event_seq) SELECT seq FROM events WHERE seq BETWEEN ? AND ?');
    for (let start = 1; start <= objects; start += batchSize) {
      const end = Math.min(objects, start + batchSize - 1);
      store.transaction(() => {
        insert.run(start, end, at, owner);
        versions.run(owner, at, owner, at, at - 86_400_000, start, end);
        heads.run(start, end);
        entities.run(start, end);
        queue.run(start, end);
      });
    }
    while (store.memory.flushIndex(8_192) === 8_192) { /* bounded transactions build the real FTS projection */ }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally { store.close(); }
  const buildMs = Math.round(performance.now() - created);
  const reader = new Storage(database, { readOnly: true });
  try {
    const catalog = reader.db.prepare('SELECT count(*) AS n, MAX(commit_seq) AS hi FROM memory_versions').get();
    if (catalog?.n !== objects || catalog.hi !== objects || !reader.db.prepare("SELECT 1 FROM memory_versions WHERE id='m1'").get()) {
      throw new Error('Synthetic Catalog does not match its oracle');
    }
    const engine = new CognitiveMemory(reader, new VirtualClock(at), { agentId: owner, principal: owner }, { audit: false });
    const run = (id: number, mixed: boolean) => engine.recall({
      agentId: owner, principal: owner, text: mixed ? `casekeyword${id} 内存泄漏` : `casekeyword${id}`, mode: 'factual',
      budget: defaultSearchBudget,
    });
    for (let n = 1; n <= 16; n++) await run(1 + (seed * n) % objects, n % 2 === 0);
    const samples: number[] = [];
    const started = performance.now();
    let hits = 0, partial = 0, timeouts = 0, budgetViolations = 0;
    let peakCandidates = 0, peakInputTokens = 0;
    for (let n = 0; n < queries; n++) {
      const scheduled = started + n * (1_000 / qps);
      const wait = scheduled - performance.now();
      if (wait > 0) await setTimeout(wait);
      const id = 1 + ((seed + n) * 104_729 % objects);
      const begin = performance.now();
      const expected = `m${id}`;
      const result = n % 4 === 3 ? await engine.recall({
        agentId: owner, principal: owner, text: expected, mode: 'exact', budget: defaultSearchBudget,
      }) : await run(id, n % 4 !== 0);
      const latency = performance.now() - begin;
      samples.push(latency);
      if (result.items.some((item) => item.ref.id === expected)) hits++;
      if (result.status === 'partial') partial++;
      if (result.warnings.includes('deadline')) timeouts++;
      const budget = result.snapshot && engine.usage(result.sessionId);
      peakCandidates = Math.max(peakCandidates, budget?.candidates ?? 0);
      peakInputTokens = Math.max(peakInputTokens, result.usage.inputTokens);
      if (result.usage.inputTokens > defaultSearchBudget.maxInputTokens || result.searchedShards > defaultSearchBudget.maxShards ||
          result.usage.archiveBytes > defaultSearchBudget.maxArchiveBytes || (budget?.candidates ?? 0) > defaultSearchBudget.maxCandidates ||
          (budget?.rounds ?? 0) > defaultSearchBudget.maxRetrievalRounds) budgetViolations++;
    }
    const elapsedSeconds = (performance.now() - started + 1_000 / qps) / 1_000;
    samples.sort((a, b) => a - b);
    const result = {
      formatVersion: 1, objects, queries, seed, targetQps: qps, actualQps: Math.round(queries / elapsedSeconds * 100) / 100,
      buildMs, bytes: statSync(database).size, p50Ms: percentile(samples, 0.5), p95Ms: percentile(samples, 0.95),
      p99Ms: percentile(samples, 0.99), oracleRecallAt20: hits / queries, misses: queries - hits,
      partial, timeouts, budgetViolations, peakCandidates, peakInputTokens,
      benchmarkMix: '25% exact-ID, 25% English lexical, 50% English + Han lexical',
      host: { platform: platform(), node: process.version, cpu: cpus()[0]?.model, logicalCores: cpus().length, memoryBytes: totalmem() },
    };
    writeFileSync(join(dir, `memory-${objects}.json`), `${JSON.stringify(result, null, 2)}\n`);
    return result;
  } finally { reader.close(); }
}
