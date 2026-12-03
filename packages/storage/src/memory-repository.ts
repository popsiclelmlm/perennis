import { createHash } from 'node:crypto';
import {
  bindMemorySnapshot, commitSeqSchema, memoryRecordSchema, memoryRevisionSchema, memorySnapshotSchema,
  evidenceRefSchema, newMemoryEvent, objectRefSchema, sha256Schema,
} from '@perennis/protocol';
import type {
  EvidenceRef, LifeEvent, MemoryRecord, MemoryRevision, MemorySnapshot, MemorySnapshotRequest, ObjectRef,
} from '@perennis/protocol';
import type { Storage } from './index.ts';

export interface LegacyMemoryEvent {
  evidence: EvidenceRef;
  commitSeq: string;
  observedAt: number;
  event: LifeEvent;
  encoding: 'life-event-json-v1' | 'source-snapshot-utf8-v1';
}

/** 供受信存储调用。控制器负责在向调用方披露前检查当前可见性。 */
export interface MemoryRepository {
  currentCommitSeq(): string;
  bindSnapshot(request: MemorySnapshotRequest): MemorySnapshot | undefined;
  appendRevision(revision: MemoryRevision, expectedVersion: number | null, evidence?: readonly EvidenceRef[]): MemoryRecord;
  readVersion(ownerId: string, ref: ObjectRef, knownThroughCommitSeq?: string): MemoryRecord | undefined;
  readAt(ownerId: string, id: string, snapshot: MemorySnapshot): MemoryRecord | undefined;
  readLegacyEvent(ownerId: string, eventId: string, knownThroughCommitSeq?: string): LegacyMemoryEvent | undefined;
}

export class MemoryVersionConflict extends Error {
  constructor() {
    super('The expected memory head or immutable revision does not match');
    this.name = 'MemoryVersionConflict';
  }
}

interface RevisionRow {
  revision: string;
  committed_at: number;
  commit_seq: string;
}

function record(row: RevisionRow | undefined): MemoryRecord | undefined {
  return row && memoryRecordSchema.parse({
    ...JSON.parse(row.revision),
    committedAt: row.committed_at,
    commitSeq: row.commit_seq,
  });
}

export class SqliteMemoryRepository implements MemoryRepository {
  private readonly storage: Storage;
  private readonly clock: { now(): number };
  private readonly hasEvidenceProjection: boolean;

  constructor(storage: Storage, clock: { now(): number }) {
    this.storage = storage;
    this.clock = clock;
    this.hasEvidenceProjection = Boolean(storage.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_record_evidence'").get());
  }

  currentCommitSeq(): string {
    return String(this.storage.db.prepare('SELECT CAST(COALESCE(MAX(seq), 0) AS TEXT) AS seq FROM events').get()!.seq);
  }

  bindSnapshot(request: MemorySnapshotRequest): MemorySnapshot | undefined {
    return bindMemorySnapshot(request, this.currentCommitSeq(), this.clock.now());
  }

  appendRevision(input: MemoryRevision, expectedVersion: number | null, evidence: readonly EvidenceRef[] = []): MemoryRecord {
    const revision = memoryRevisionSchema.parse(input);
    const { ownerId, ref } = revision;
    if (expectedVersion !== (ref.version === 1 ? null : ref.version - 1)) throw new MemoryVersionConflict();
    const encoded = JSON.stringify(revision);
    if (evidence.length > 32 || revision.entityIds.length > 128) throw new RangeError('Revision exceeds the bounded projection size');
    const sources = evidence.map((ref) => evidenceRefSchema.parse(ref)).sort((a, b) =>
      a.ownerId.localeCompare(b.ownerId) || a.eventId.localeCompare(b.eventId));
    if (new Set(sources.map((ref) => JSON.stringify([ref.ownerId, ref.eventId]))).size !== sources.length) {
      throw new Error('Repeated evidence reference');
    }
    const write = () => {
      const { db } = this.storage;
      const existing = this.versionRow(ownerId, ref, this.currentCommitSeq());
      if (existing) {
        if (existing.revision !== encoded || JSON.stringify(this.evidence(existing.commit_seq)) !== JSON.stringify(sources)) {
          throw new MemoryVersionConflict();
        }
        return record(existing)!;
      }
      const head = db.prepare('SELECT current_version FROM memory_heads WHERE owner_id = ? AND id = ?').get(ownerId, ref.id);
      if ((head?.current_version ?? null) !== expectedVersion) throw new MemoryVersionConflict();

      // 同一写事务的锁覆盖序号分配、事件、版本与 head，复用既有事件总线和备份。
      const commitSeq = String(BigInt(this.currentCommitSeq()) + 1n);
      if (!Number.isSafeInteger(Number(commitSeq))) throw new RangeError('Runtime event sequence exceeds the safe integer range');
      const next = memoryRecordSchema.parse({ ...revision, committedAt: this.clock.now(), commitSeq });
      for (const ref of sources) {
        if (this.readLegacyEvent(ref.ownerId, ref.eventId)?.evidence.sha256 !== ref.sha256 ||
            !this.storage.memory.allows('event', ref.eventId, ref.ownerId, ownerId)) throw new Error('Evidence reference is unavailable');
      }
      const event = newMemoryEvent('memory.record_committed', 'memory.catalog', next.committedAt, { ownerId, ref, commitSeq });
      if (String(this.storage.append(event)) !== commitSeq) throw new Error('Unexpected memory commit sequence');
      db.prepare(`
        INSERT INTO memory_versions (owner_id, id, version, commit_seq, committed_at, revision)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(ownerId, ref.id, ref.version, BigInt(commitSeq), next.committedAt, encoded);
      db.prepare(`
        INSERT INTO memory_heads (owner_id, id, current_version) VALUES (?, ?, ?)
        ON CONFLICT (owner_id, id) DO UPDATE SET current_version = excluded.current_version
      `).run(ownerId, ref.id, ref.version);
      this.storage.memory.enqueue(Number(commitSeq));
      const addEntity = db.prepare('INSERT OR IGNORE INTO memory_entity_projection VALUES (?,?,?)');
      for (const entity of revision.entityIds) addEntity.run(ownerId, entity, BigInt(commitSeq));
      const addEvidence = db.prepare('INSERT INTO memory_record_evidence VALUES (?,?,?,?)');
      for (const ref of sources) addEvidence.run(BigInt(commitSeq), ref.ownerId, ref.eventId, ref.sha256);
      const addEdge = db.prepare(`
        INSERT OR IGNORE INTO memory_graph_edges(owner,source_seq,target_seq,kind,recorded_seq,weight)
        SELECT ?,?,commit_seq,'derived_from',?,1 FROM memory_versions
        WHERE owner_id=? AND id=? AND version=? AND commit_seq<?
      `);
      for (const ref of revision.sourceRefs) {
        addEdge.run(ownerId, BigInt(commitSeq), BigInt(commitSeq), ownerId, ref.id, ref.version, BigInt(commitSeq));
      }
      return next;
    };
    return this.storage.db.isTransaction ? write() : this.storage.transaction(write);
  }

  evidence(commitSeq: string): EvidenceRef[] {
    if (!this.hasEvidenceProjection) return [];
    return this.storage.db.prepare(`
      SELECT owner_id AS ownerId,event_id AS eventId,sha256 FROM memory_record_evidence
      WHERE commit_seq=? ORDER BY owner_id,event_id
    `).all(BigInt(commitSeq)) as EvidenceRef[];
  }

  readVersion(ownerId: string, ref: ObjectRef, knownThroughCommitSeq = this.currentCommitSeq()): MemoryRecord | undefined {
    if (!this.storage.memory.allows('memory', ref.id, ownerId)) return undefined;
    const found = record(this.versionRow(ownerId, objectRefSchema.parse(ref), commitSeqSchema.parse(knownThroughCommitSeq)));
    if (found && this.sourcesVisible(found)) return this.assess(found, { validAt: this.clock.now(), knownThroughCommitSeq });
  }

  readAt(ownerId: string, id: string, snapshot: MemorySnapshot): MemoryRecord | undefined {
    if (!this.storage.memory.allows('memory', id, ownerId)) return undefined;
    const { validAt, knownThroughCommitSeq } = memorySnapshotSchema.parse(snapshot);
    const row = this.storage.db.prepare(`
      SELECT revision, committed_at, CAST(commit_seq AS TEXT) AS commit_seq FROM memory_versions
      WHERE owner_id = ? AND id = ? AND commit_seq <= ? ORDER BY commit_seq DESC LIMIT 1
    `).get(ownerId, id, BigInt(knownThroughCommitSeq)) as RevisionRow | undefined;
    let found = record(row);
    if (found?.kind === 'schema' && found.compilerVersion === 'schema-v1' && found.validFrom !== undefined && found.validFrom > validAt) {
      found = record(this.storage.memory.learning.revisionAt(ownerId, id, snapshot));
    }
    if (found && (found.validFrom === undefined || found.validFrom <= validAt) &&
        (found.validUntil === undefined || validAt < found.validUntil) && this.sourcesVisible(found)) return this.assess(found, snapshot);
  }

  private assess(found: MemoryRecord, snapshot: MemorySnapshot): MemoryRecord | undefined {
    if (found.kind !== 'schema') return found;
    const learned = this.storage.memory.learning.assess(found.commitSeq, found.ownerId, snapshot);
    if (learned === 'unavailable') return undefined;
    return learned ? { ...found, confidence: learned.confidence, status: learned.disputed ? 'disputed' : found.status } : found;
  }

  private sourcesVisible(found: MemoryRecord): boolean {
    return this.evidence(found.commitSeq).every((source) =>
      this.storage.memory.allows('event', source.eventId, source.ownerId, found.ownerId));
  }

  readLegacyEvent(ownerId: string, eventId: string, knownThroughCommitSeq = this.currentCommitSeq()): LegacyMemoryEvent | undefined {
    const cutoff = BigInt(commitSeqSchema.parse(knownThroughCommitSeq));
    if (this.storage.readRuntime()?.identity_id !== ownerId || !this.storage.memory.allows('event', eventId, ownerId)) return undefined;
    const stored = this.storage.readEvent(eventId);
    if (!stored || BigInt(stored.seq) > cutoff) return undefined;
    const { seq, ...event } = stored;
    if (event.source === 'memory.catalog') return undefined;

    const { payload } = event;
    let encoding: LegacyMemoryEvent['encoding'] = 'life-event-json-v1';
    let body = JSON.stringify(event);
    let expectedDigest: string | undefined;
    if (event.type === 'perception.observed' && event.source === 'feed.sensor') {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.type !== 'feed.item' ||
          typeof payload.snapshot !== 'string' || !sha256Schema.safeParse(payload.snapshot).success ||
          typeof payload.bytes !== 'number') return undefined;
      expectedDigest = payload.snapshot;
      let content: string | undefined;
      try {
        if (this.storage.memory.supported) content = this.storage.memory.readFeed(ownerId, eventId, expectedDigest);
        else {
          const snapshot = this.storage.db.prepare('SELECT content FROM source_snapshots WHERE sha256 = ?').get(expectedDigest);
          if (typeof snapshot?.content === 'string') content = snapshot.content;
        }
      } catch { return undefined; }
      if (content === undefined || Buffer.byteLength(content, 'utf8') !== payload.bytes) return undefined;
      body = content;
      encoding = 'source-snapshot-utf8-v1';
    }
    const sha256 = createHash('sha256').update(body).digest('hex');
    if (expectedDigest !== undefined && sha256 !== expectedDigest) return undefined;
    if (expectedDigest === undefined && this.storage.memory.hasEvidence(ownerId, eventId)) {
      try {
        if (!this.storage.memory.readEvidence({ ownerId, eventId, sha256 }, ownerId, knownThroughCommitSeq)) return undefined;
      } catch { return undefined; }
    }
    return { evidence: { ownerId, eventId, sha256 }, commitSeq: String(seq), observedAt: event.timestamp, event, encoding };
  }

  private versionRow(ownerId: string, ref: ObjectRef, cutoff: string): RevisionRow | undefined {
    return this.storage.db.prepare(`
      SELECT revision, committed_at, CAST(commit_seq AS TEXT) AS commit_seq FROM memory_versions
      WHERE owner_id = ? AND id = ? AND version = ? AND commit_seq <= ?
    `).get(ownerId, ref.id, ref.version, BigInt(cutoff)) as RevisionRow | undefined;
  }
}
