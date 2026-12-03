import type { EvidenceRef, MemoryRecord, MemorySnapshot } from '@perennis/protocol';
import { memoryRecordSchema } from '@perennis/protocol';
import { searchable } from './persistence.ts';
import type { Storage } from './index.ts';

export interface RecallSource {
  owner: string;
  principal: string;
  snapshot: MemorySnapshot;
}
export interface ArchivedCandidate {
  id: string;
  title: string;
  observedAt: number;
  costBytes: number;
  commitSeq: string;
  evidence: EvidenceRef;
}

export function lexicalTerms(text: string): string[] {
  return [...new Set(text.slice(0, 2_048).normalize('NFKC').match(/\p{Script=Han}+|[\p{L}\p{N}]+/gu) ?? [])]
    .slice(0, 12).map((term) => searchable(term).trim().toLowerCase());
}

export class RecallCatalog {
  private readonly storage: Storage;
  constructor(storage: Storage) { this.storage = storage; }

  lexical(source: RecallSource, terms: readonly string[], titleOnly: boolean, limit: number): IterableIterator<number> {
    const phrase = terms.map((term) => `"${term}"`).join(' AND ');
    const sql = this.storage.db.prepare(`
      SELECT rowid AS seq FROM memory_fts WHERE memory_fts MATCH ? AND rowid <= ? ORDER BY rowid DESC LIMIT ?
    `);
    return this.ids(sql.iterate(titleOnly ? `title : (${phrase})` : phrase, BigInt(source.snapshot.knownThroughCommitSeq), limit));
  }

  *entities(source: RecallSource, entities: readonly string[], limit: number): IterableIterator<number> {
    const statement = this.storage.db.prepare(`
      SELECT commit_seq AS seq FROM memory_entity_projection WHERE owner_id=? AND entity_id=? AND commit_seq<=?
      ORDER BY commit_seq DESC LIMIT ?
    `);
    const perEntity = Math.max(1, Math.floor(limit / entities.length));
    for (const entity of entities) {
      yield* this.ids(statement.iterate(source.owner, entity, BigInt(source.snapshot.knownThroughCommitSeq), perEntity));
    }
  }

  pending(source: RecallSource, limit: number): IterableIterator<number> {
    return this.ids(this.storage.db.prepare(`
      SELECT event_seq AS seq FROM memory_outbox WHERE published=0 AND event_seq<=? ORDER BY event_seq DESC LIMIT ?
    `).iterate(BigInt(source.snapshot.knownThroughCommitSeq), limit));
  }

  memoryBySeq(source: RecallSource, seq: number): MemoryRecord | undefined {
    const row = this.storage.db.prepare(`
      SELECT id FROM memory_versions WHERE owner_id=? AND commit_seq=?
    `).get(source.owner, seq);
    if (typeof row?.id !== 'string') return undefined;
    const record = this.memory(source, row.id);
    return record?.commitSeq === String(seq) ? record : undefined;
  }

  memory(source: RecallSource, id: string): MemoryRecord | undefined {
    const { owner, principal, snapshot } = source;
    if (!this.storage.memory.allows('memory', id, owner, principal)) return undefined;
    const row = this.storage.db.prepare(`
      SELECT revision,committed_at,CAST(commit_seq AS TEXT) AS seq FROM memory_versions
      WHERE owner_id=? AND id=? AND commit_seq<=? ORDER BY commit_seq DESC LIMIT 1
    `).get(owner, id, BigInt(snapshot.knownThroughCommitSeq));
    if (typeof row?.revision !== 'string') return undefined;
    let record = memoryRecordSchema.parse({ ...JSON.parse(row.revision), committedAt: row.committed_at, commitSeq: row.seq });
    if (record.kind === 'schema' && record.compilerVersion === 'schema-v1' && record.validFrom !== undefined && record.validFrom > snapshot.validAt) {
      const prior = this.storage.memory.learning.revisionAt(owner, id, snapshot);
      if (!prior) return undefined;
      record = memoryRecordSchema.parse({ ...JSON.parse(prior.revision), committedAt: prior.committed_at, commitSeq: prior.commit_seq });
    }
    return (record.validFrom === undefined || record.validFrom <= snapshot.validAt) &&
      (record.validUntil === undefined || snapshot.validAt < record.validUntil) &&
      (record.status === 'verified' || record.status === 'disputed') ? record : undefined;
  }

  archive(source: RecallSource, key: { seq: number } | { id: string }): ArchivedCandidate | undefined {
    const { owner, principal, snapshot } = source;
    const predicate = 'seq' in key ? 'c.commit_seq=?' : 'c.event_id=?';
    const row = this.storage.db.prepare(`
      SELECT c.event_id AS id,c.title,c.sha256,e.timestamp AS observedAt,MAX(c.bytes,COALESCE(c.frame_length,0)) AS costBytes,
        CAST(c.commit_seq AS TEXT) AS commitSeq FROM event_catalog c JOIN events e ON e.seq=c.commit_seq
      WHERE c.owner_id=? AND c.purged=0 AND c.commit_seq<=? AND e.timestamp<=? AND ${predicate}
    `).get(owner, BigInt(snapshot.knownThroughCommitSeq), snapshot.validAt, 'seq' in key ? key.seq : key.id) as
      (Omit<ArchivedCandidate, 'evidence'> & { sha256: string }) | undefined;
    if (!row || !this.storage.memory.allows('event', row.id, owner, principal)) return undefined;
    return { ...row, evidence: { ownerId: owner, eventId: row.id, sha256: row.sha256 } };
  }

  load(source: RecallSource, archive: ArchivedCandidate): Buffer | undefined {
    return this.storage.memory.readEvidence(archive.evidence, source.principal, source.snapshot.knownThroughCommitSeq);
  }

  private *ids(rows: Iterable<{ seq?: unknown }>): IterableIterator<number> {
    for (const row of rows) yield Number(row.seq);
  }
}
