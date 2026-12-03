import { randomUUID } from 'node:crypto';
import { embeddingFingerprint, embeddingProfileSchema, newMemoryEvent } from '@perennis/protocol';
import type { EmbeddingAdapter, EmbeddingProfile } from '@perennis/protocol';
import { SqliteMemoryRepository } from './memory-repository.ts';
import { centroid, decodeVector, encodeVector, nearest, prepareVector, trainCells, vectorScore } from './vector-math.ts';
import type { Storage } from './index.ts';

export interface VectorEpoch {
  owner: string;
  epoch: string;
  profile: EmbeddingProfile;
  fingerprint: string;
  sourceSeq: string;
  governanceGeneration: number;
  records: number;
}
export interface RouteNode { path: string; isShard: boolean; center: Float32Array }
export interface VectorHit { seq: number; score: number; shard: string }
type WeightedVector = { sum: Float64Array; count: number; first: Float32Array };
const buildLeaseMs = 90_000;

export function domainShardPath(domain?: string): string {
  return domain?.split('/').slice(0, 6).map((part) => part.trim().normalize('NFKC').toLowerCase().slice(0, 160))
    .filter(Boolean).map((part) => encodeURIComponent(Buffer.from(part).toString('utf8'))).join('/') || 'general';
}

export async function embedBatch(adapter: EmbeddingAdapter, texts: readonly string[], signal: AbortSignal,
  expected = embeddingFingerprint(adapter.profile)): Promise<Float32Array[]> {
  if (embeddingFingerprint(adapter.profile) !== expected) throw new Error('Embedding profile changed');
  signal.throwIfAborted();
  const returned = await adapter.embed(texts, signal);
  signal.throwIfAborted();
  if (returned.length !== texts.length || embeddingFingerprint(adapter.profile) !== expected) throw new Error('Embedding batch or profile changed');
  return returned.map((vector) => prepareVector(vector, adapter.profile));
}

export class VectorIndex {
  private readonly storage: Storage;
  readonly supported: boolean;
  constructor(storage: Storage) {
    this.storage = storage;
    this.supported = Boolean(storage.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_vector_epochs'").get());
  }

  epoch(owner: string, epoch: string): VectorEpoch | undefined {
    if (!this.supported) return undefined;
    const row = this.storage.db.prepare(`
      SELECT profile,fingerprint,CAST(source_seq AS TEXT) AS sourceSeq,governance_generation AS generation,records
      FROM memory_vector_epochs WHERE owner=? AND epoch=? AND status='ready'
    `).get(owner, epoch);
    if (!row) return undefined;
    const profile = embeddingProfileSchema.parse(JSON.parse(String(row.profile)));
    if (embeddingFingerprint(profile) !== row.fingerprint) throw new Error('Vector manifest fingerprint mismatch');
    return { owner, epoch, profile, fingerprint: String(row.fingerprint), sourceSeq: String(row.sourceSeq),
      governanceGeneration: Number(row.generation), records: Number(row.records) };
  }

  active(owner: string, knownThroughCommitSeq: string): VectorEpoch | undefined {
    if (!this.supported) return undefined;
    const selected = this.storage.db.prepare(`
      SELECT epoch FROM memory_vector_activations WHERE owner=? AND seq<=? ORDER BY seq DESC LIMIT 1
    `).get(owner, BigInt(knownThroughCommitSeq));
    return typeof selected?.epoch === 'string' ? this.epoch(owner, selected.epoch) : undefined;
  }

  activate(owner: string, epoch: string, at: number, expectedEpoch?: string | null): string {
    return this.storage.transaction(() => {
      const next = this.epoch(owner, epoch);
      if (!next || next.governanceGeneration !== this.storage.memory.governance.generation()) throw new Error('Vector epoch unavailable for activation');
      const previous = this.storage.db.prepare(`
        SELECT epoch,CAST(seq AS TEXT) AS seq FROM memory_vector_activations WHERE owner=? ORDER BY seq DESC LIMIT 1
      `).get(owner);
      if (expectedEpoch !== undefined && (previous?.epoch ?? null) !== expectedEpoch) throw new Error('Vector activation changed');
      if (previous?.epoch === epoch) return String(previous.seq);
      const event = newMemoryEvent('memory.index_epoch_changed', 'memory.vector', at, {
        indexId: owner, ...(previous ? { oldEpoch: String(previous.epoch) } : {}), newEpoch: epoch,
      });
      const seq = this.storage.append(event);
      this.storage.db.prepare('INSERT INTO memory_vector_activations VALUES (?,?,?)').run(owner, seq, epoch);
      return String(seq);
    });
  }

  async build(owner: string, epoch: string, adapter: EmbeddingAdapter, signal?: AbortSignal): Promise<VectorEpoch> {
    if (!epoch.trim() || epoch.length > 100 || !owner.trim()) throw new Error('Epoch and owner are required');
    signal?.throwIfAborted();
    const { db } = this.storage;
    const profile = embeddingProfileSchema.parse(adapter.profile);
    const fingerprint = embeddingFingerprint(profile);
    const repository = new SqliteMemoryRepository(this.storage, { now: () => Date.now() });
    const cut = repository.currentCommitSeq();
    const generation = this.storage.memory.governance.generation();
    const buildId = randomUUID();
    let expires = Date.now() + buildLeaseMs;
    this.storage.transaction(() => {
      db.prepare("DELETE FROM memory_vector_epochs WHERE owner=? AND epoch=? AND status='building' AND build_until<=?")
        .run(owner, epoch, Date.now());
      db.prepare("INSERT INTO memory_vector_epochs VALUES (?,?,?,?,?,?,'building',0,?,?)")
        .run(owner, epoch, JSON.stringify(profile), fingerprint, BigInt(cut), generation, buildId, expires);
    });
    const renew = db.prepare(`
      UPDATE memory_vector_epochs SET build_until=?
      WHERE owner=? AND epoch=? AND status='building' AND build_id=? AND build_until>?
    `);
    const verifySource = () => {
      signal?.throwIfAborted();
      if (this.storage.memory.governance.generation() !== generation) throw new Error('Visibility changed during vector build');
      const now = Date.now();
      if (expires - now < buildLeaseMs / 2) {
        expires = now + buildLeaseMs;
        if (!renew.run(expires, owner, epoch, buildId, now).changes) throw new Error('Vector build lease expired');
      }
    };
    const totals = new Map<string, WeightedVector>();
    let count = 0;
    try {
      const revisions = db.prepare(`
        SELECT id,version,commit_seq AS seq FROM memory_versions WHERE owner_id=? AND commit_seq>? AND commit_seq<=?
        ORDER BY commit_seq LIMIT 32
      `);
      const insert = db.prepare('INSERT INTO memory_vectors VALUES (?,?,?,?,-1,0.0,?)');
      for (let after = 0;;) {
        verifySource();
        const rows = revisions.all(owner, after, BigInt(cut)) as { id: string; version: number; seq: number }[];
        if (!rows.length) break;
        after = rows.at(-1)!.seq;
        const batch = rows.flatMap(({ id, version, seq }) => {
          const record = repository.readVersion(owner, { id, version }, cut);
          return record && (record.status === 'verified' || record.status === 'disputed')
            ? [{ seq, shard: domainShardPath(record.domainIds[0]), text: `${record.title}\n${record.summary}`.slice(0, 8_192) }] : [];
        });
        if (!batch.length) continue;
        verifySource();
        const timeout = new AbortController();
        const timer = setTimeout(() => timeout.abort(new Error('Embedding batch timed out')), 30_000);
        const batchSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
        let abortBatch!: () => void;
        const aborted = new Promise<never>((_resolve, reject) => {
          abortBatch = () => reject(batchSignal.reason);
          batchSignal.addEventListener('abort', abortBatch, { once: true });
        });
        let vectors: Float32Array[];
        try { vectors = await Promise.race([aborted, embedBatch(adapter, batch.map(({ text }) => text), batchSignal, fingerprint)]); }
        finally {
          clearTimeout(timer);
          batchSignal.removeEventListener('abort', abortBatch);
        }
        verifySource();
        this.storage.transaction(() => {
          verifySource();
          for (const [i, row] of batch.entries()) {
            const vector = vectors[i];
            insert.run(owner, epoch, row.seq, row.shard, encodeVector(vector));
            const segments = row.shard.split('/');
            for (let level = 1; level <= segments.length; level++) {
              const path = segments.slice(0, level).join('/');
              let aggregate = totals.get(path);
              if (!aggregate) {
                aggregate = { count: 0, sum: new Float64Array(profile.dimension), first: vector };
                totals.set(path, aggregate);
              }
              for (let d = 0; d < vector.length; d++) aggregate.sum[d] += vector[d];
              aggregate.count++;
            }
          }
        });
        count += batch.length;
      }
      const shards = new Set((db.prepare('SELECT DISTINCT shard FROM memory_vectors WHERE owner=? AND epoch=?')
        .all(owner, epoch) as { shard: string }[]).map(({ shard }) => shard));
      if (!shards.size) throw new Error('No authorized records to embed');
      for (const shard of shards) {
        verifySource();
        this.train(owner, epoch, shard, profile, verifySource);
      }
      this.storage.transaction(() => {
        verifySource();
        const route = db.prepare('INSERT INTO memory_vector_routes VALUES (?,?,?,?,?,?)');
        for (const [path, aggregate] of totals) {
          route.run(owner, epoch, path, path.slice(0, Math.max(0, path.lastIndexOf('/'))), Number(shards.has(path)),
            encodeVector(centroid(aggregate.sum, aggregate.count, profile, aggregate.first)));
        }
        db.prepare("UPDATE memory_vector_epochs SET status='ready',records=?,build_id=NULL,build_until=NULL WHERE owner=? AND epoch=?")
          .run(count, owner, epoch);
      });
      return this.epoch(owner, epoch)!;
    } catch (error) {
      db.prepare("DELETE FROM memory_vector_epochs WHERE owner=? AND epoch=? AND status='building' AND build_id=?")
        .run(owner, epoch, buildId);
      throw error;
    }
  }

  private train(owner: string, epoch: string, shard: string, profile: EmbeddingProfile, verifySource: () => void): void {
    const { db } = this.storage;
    const samples = db.prepare(`
      SELECT vector FROM memory_vectors WHERE owner=? AND epoch=? AND shard=? ORDER BY (seq*50627)%104729,seq LIMIT 128
    `).all(owner, epoch, shard) as { vector: Uint8Array }[];
    const centers = trainCells(samples.map(({ vector }) => decodeVector(vector, profile.dimension)), profile);
    const insert = db.prepare('INSERT INTO memory_vector_cells VALUES (?,?,?,?,?)');
    const pending = db.prepare(`
      SELECT seq,vector FROM memory_vectors WHERE owner=? AND epoch=? AND shard=? AND seq>? ORDER BY seq LIMIT 512
    `);
    const assign = db.prepare('UPDATE memory_vectors SET cell=?,radius=? WHERE owner=? AND epoch=? AND seq=?');
    this.storage.transaction(() => {
      verifySource();
      for (const [cell, center] of centers.entries()) insert.run(owner, epoch, shard, cell, encodeVector(center));
    });
    for (let after = 0;;) {
      const rows = pending.all(owner, epoch, shard, after) as { seq: number; vector: Uint8Array }[];
      if (!rows.length) break;
      this.storage.transaction(() => {
        verifySource();
        for (const row of rows) {
          const vector = decodeVector(row.vector, profile.dimension);
          const cell = nearest(vector, centers, profile.metric);
          assign.run(cell, vectorScore(vector, centers[cell], profile.metric), owner, epoch, row.seq);
        }
      });
      after = rows.at(-1)!.seq;
    }
  }

  children(manifest: VectorEpoch, parent: string, limit: number): RouteNode[] {
    const rows = this.storage.db.prepare(`
      SELECT path,is_shard,centroid FROM memory_vector_routes WHERE owner=? AND epoch=? AND parent=? ORDER BY path LIMIT ?
    `).all(manifest.owner, manifest.epoch, parent, limit) as { path: string; is_shard: number; centroid: Uint8Array }[];
    return rows.map((row) => ({ path: row.path, isShard: row.is_shard === 1, center: decodeVector(row.centroid, manifest.profile.dimension) }));
  }

  representatives(manifest: VectorEpoch, limit: number): { shard: string; center: Float32Array }[] {
    const rows = this.storage.db.prepare(`
      SELECT shard,centroid FROM memory_vector_cells WHERE owner=? AND epoch=? ORDER BY cell,shard LIMIT ?
    `).all(manifest.owner, manifest.epoch, limit) as { shard: string; centroid: Uint8Array }[];
    return rows.map((row) => ({ shard: row.shard, center: decodeVector(row.centroid, manifest.profile.dimension) }));
  }

  hasNewRevisions(manifest: VectorEpoch, knownThrough: string): boolean {
    return !!this.storage.db.prepare(`
      SELECT 1 FROM memory_versions WHERE owner_id=? AND commit_seq>? AND commit_seq<=? LIMIT 1
    `).get(manifest.owner, BigInt(manifest.sourceSeq), BigInt(knownThrough));
  }

  searchShard(manifest: VectorEpoch, shard: string, vector: Float32Array, budget: number, allowed: (seq: number) => boolean,
    signal: AbortSignal): { hits: VectorHit[]; visited: number; limited: boolean } {
    const { profile, owner, epoch } = manifest;
    const cells = (this.storage.db.prepare(
      'SELECT cell,centroid FROM memory_vector_cells WHERE owner=? AND epoch=? AND shard=?',
    ).all(owner, epoch, shard) as { cell: number; centroid: Uint8Array }[]).map(({ cell, centroid }) => ({
      cell, score: vectorScore(vector, decodeVector(centroid, profile.dimension), profile.metric),
    })).sort((a, b) => b.score - a.score || a.cell - b.cell).slice(0, 3);
    const postings = [
      this.storage.db.prepare(`SELECT seq,vector FROM memory_vectors WHERE owner=? AND epoch=? AND shard=? AND cell=?
        AND radius>=? ORDER BY radius,seq LIMIT ?`),
      this.storage.db.prepare(`SELECT seq,vector FROM memory_vectors WHERE owner=? AND epoch=? AND shard=? AND cell=?
        AND radius<? ORDER BY radius DESC,seq DESC LIMIT ?`),
    ];
    const hits: VectorHit[] = [];
    let visited = 0;
    let limited = false;
    for (const [index, { cell, score }] of cells.entries()) {
      signal.throwIfAborted();
      const quota = Math.ceil((budget - visited) * (index === 0 && cells.length > 1 ? 0.6 : 1 / (cells.length - index)));
      if (!quota) break;
      let unspent = quota;
      for (const [side, rows] of postings.entries()) {
        const limit = side === 0 ? Math.ceil(quota / 2) : unspent;
        if (!limit) continue;
        const before = visited;
        const cursor = rows.iterate(owner, epoch, shard, cell, score, limit) as NodeJS.Iterator<{ seq: number; vector: Uint8Array }>;
        for (const row of cursor) {
          signal.throwIfAborted();
          visited++;
          if (allowed(row.seq)) hits.push({ seq: row.seq, shard,
            score: vectorScore(vector, decodeVector(row.vector, profile.dimension), profile.metric) });
        }
        unspent -= visited - before;
        limited ||= visited - before === limit;
      }
    }
    return { hits: hits.sort((a, b) => b.score - a.score || a.seq - b.seq).slice(0, 32), visited, limited };
  }
}
