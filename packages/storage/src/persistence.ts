import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, rmSync } from 'node:fs';
import type { EvidenceRef, LogicalReadRef, SequencedEvent, VisibilityGuard } from '@perennis/protocol';
import { commitSeqSchema, evidenceRefSchema, logicalReadRefSchema } from '@perennis/protocol';
import { checkArchiveDirectory, createSegment, fileForSegment, frameFor, readFrame,
  segmentLimit, segmentName, syncDirectory, truncateTail, writeFrame } from './archive-files.ts';
import type { FrameLocation } from './archive-files.ts';
import { Governance } from './governance.ts';
import { LearningVisibility } from './learning-visibility.ts';
import type { GovernedKind } from './governance.ts';
import type { Storage } from './index.ts';

interface CatalogRow {
  owner_id: string;
  event_id: string;
  commit_seq: number;
  sha256: string;
  bytes: number;
  title: string;
  encoding: 'snapshot' | 'life-event';
  segment_id: string | null;
  frame_offset: number | null;
  frame_length: number | null;
  purged: number;
}
export interface NoteBinding { path: string; sha256: string; body: string | null; sources: string[] }
export interface IndexedEvidence { id: string; kind: 'event' | 'memory'; title: string; snippet: string; commitSeq: string }
export interface SegmentRow { id: string; bytes: number; sealed: number }

export function digestBytes(body: string | Buffer): string {
  return createHash('sha256').update(body).digest('hex');
}

export function searchable(text: string): string {
  return text.normalize('NFKC').replace(/\p{Script=Han}/gu, ' $& ').replace(/ +/g, ' ');
}

export class MemoryPersistence implements VisibilityGuard {
  readonly governance: Governance;
  readonly learning: LearningVisibility;
  readonly root: string;
  private readonly storage: Storage;
  readonly supported: boolean;
  private readonly releases = new Set<() => void>();

  constructor(storage: Storage) {
    this.storage = storage;
    this.root = `${storage.path}.archive`;
    this.supported = Boolean(storage.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='event_catalog'").get());
    this.governance = new Governance(storage, this.supported);
    this.learning = new LearningVisibility(storage, this.governance);
  }

  /** Ingestion supplies the exact source bytes from the same transaction as the LifeEvent. */
  recordFeed(reference: EvidenceRef, seq: number, title: string, body: string): void {
    this.record(reference, seq, title, Buffer.from(body, 'utf8'), 'snapshot');
  }

  recordLifeEvent(ownerId: string, saved: SequencedEvent): void {
    const { seq, ...event } = saved;
    const body = Buffer.from(JSON.stringify(event), 'utf8');
    this.record({ ownerId, eventId: event.id, sha256: digestBytes(body) }, seq, event.source, body, 'life-event');
  }

  private record(reference: EvidenceRef, seq: number, title: string, bytes: Buffer, encoding: CatalogRow['encoding']): void {
    if (!this.storage.db.isTransaction) throw new Error('Feed archive requires the event transaction');
    const ref = evidenceRefSchema.parse(reference);
    if (digestBytes(bytes) !== ref.sha256) throw new Error('Evidence digest mismatch');
    const existing = this.eventRow(ref.ownerId, ref.eventId);
    if (existing) {
      if (existing.sha256 !== ref.sha256 || existing.commit_seq !== seq) throw new Error('Conflicting evidence event');
      return;
    }
    let location: FrameLocation | undefined;
    if (this.storage.path !== ':memory:') {
      this.governance.enable();
      location = this.appendFrame(bytes);
    }
    this.storage.db.prepare(`
      INSERT INTO event_catalog (owner_id,event_id,commit_seq,sha256,bytes,title,encoding,segment_id,frame_offset,frame_length)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    `).run(ref.ownerId, ref.eventId, seq, ref.sha256, bytes.length, title, encoding, location?.segment_id ?? null,
      location?.frame_offset ?? null, location?.frame_length ?? null);
    this.enqueue(seq);
  }

  enqueue(seq: number): void {
    this.storage.db.prepare('INSERT OR IGNORE INTO memory_outbox(event_seq) VALUES (?)').run(seq);
  }

  hasEvidence(owner: string, id: string): boolean {
    return this.supported && this.eventRow(owner, id) !== undefined;
  }

  readEvidence(ref: EvidenceRef, principal = ref.ownerId, cutoff?: string): Buffer | undefined {
    evidenceRefSchema.parse(ref);
    const upper = cutoff === undefined ? undefined : BigInt(commitSeqSchema.parse(cutoff));
    if (!this.allows('event', ref.eventId, ref.ownerId, principal)) return undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const row = this.eventRow(ref.ownerId, ref.eventId);
      if (!row || row.purged || row.sha256 !== ref.sha256 ||
          (upper !== undefined && BigInt(row.commit_seq) > upper)) return undefined;
      try {
        const body = this.readRow(row);
        return this.allows('event', ref.eventId, ref.ownerId, principal) ? body : undefined;
      } catch (error) {
        // A reader racing compaction re-resolves its stable reference after the old name is reclaimed.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || attempt > 0 ||
            this.eventRow(ref.ownerId, ref.eventId)?.segment_id === row.segment_id) throw error;
      }
    }
  }

  readFeed(owner: string, eventId: string, sha256: string): string | undefined {
    return this.readEvidence({ ownerId: owner, eventId, sha256 })?.toString('utf8');
  }

  allows(kind: GovernedKind, id: string, owner = this.storage.readRuntime()?.identity_id ?? '', principal = owner): boolean {
    return this.governance.scope(owner, principal).allows(kind, id);
  }

  async readVisible<T>(principal: string, reference: LogicalReadRef, load: () => Promise<T>):
    Promise<{ status: 'visible'; value: T } | { status: 'unavailable' }> {
    const ref = logicalReadRefSchema.parse(reference);
    const permits = () => {
      if (ref.kind === 'event') {
        return this.storage.readRuntime()?.identity_id === ref.ownerId &&
          this.allows('event', ref.eventId, ref.ownerId, principal) && this.storage.readEvent(ref.eventId) !== undefined;
      }
      if (!this.allows('memory', ref.ref.id, ref.ownerId, principal)) return false;
      const row = this.storage.db.prepare(`SELECT CAST(commit_seq AS TEXT) AS seq,json_extract(revision,'$.kind') AS kind
        FROM memory_versions WHERE owner_id=? AND id=? AND version=?`).get(ref.ownerId, ref.ref.id, ref.ref.version);
      if (!row) return false;
      if (row.kind !== 'schema') return true;
      const learned = this.learning.assess(String(row.seq), principal, { validAt: Date.now(), knownThroughCommitSeq: '9223372036854775807' });
      return learned !== 'unavailable' && !learned?.disputed;
    };
    if (!permits()) return { status: 'unavailable' };
    const value = await load();
    return permits() ? { status: 'visible', value } : { status: 'unavailable' };
  }

  canDiscloseEvent(event: SequencedEvent): boolean {
    if (!this.governance.identity()) return true;
    const owner = this.storage.readRuntime()?.identity_id ?? '';
    const scope = this.governance.scope(owner);
    if ([event.id, event.correlationId, event.causationId].some((id) => id && !scope.allows('event', id))) return false;
    const payload = event.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return true;
    const result = payload.result;
    if (Array.isArray(payload.sourceEventIds) && payload.sourceEventIds.some((id) => typeof id === 'string' && !scope.allows('event', id))) return false;
    const observation = payload.observationId;
    if (typeof observation === 'string' && !scope.allows('event', observation)) return false;
    const goal = typeof payload.goalId === 'string' ? payload.goalId : payload.supportsGoalId;
    if (typeof goal === 'string') {
      const row = this.storage.db.prepare('SELECT e.id FROM goals g JOIN events e ON e.seq=g.observation_seq WHERE g.id=?').get(goal);
      if (typeof row?.id === 'string' && !scope.allows('event', row.id)) return false;
    }
    if (event.correlationId) {
      const sources = this.storage.db.prepare('SELECT e.id FROM wake_items w JOIN events e ON e.seq=w.observation_seq WHERE w.wake_id=?')
        .all(event.correlationId);
      if (sources.some(({ id }) => !scope.allows('event', String(id)))) return false;
    }
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      if (Array.isArray(result.sourceEventIds) && result.sourceEventIds.some((id) => typeof id === 'string' && !scope.allows('event', id))) return false;
      if (typeof result.path === 'string' && result.path.startsWith('notes/')) {
        const note = this.note(owner, result.path);
        if (!scope.allows('note', result.path) || !note || !this.canReadNote(owner, note)) return false;
      }
    }
    return true;
  }

  lookupCitation(owner: string, prefix: string, preferred?: string, pinned: readonly string[] = [], maxSeq = Number.MAX_SAFE_INTEGER):
    { sha256: string; content: string; eventId: string }[] {
    if (!/^[a-f0-9]{16,64}$/.test(prefix)) return [];
    const rows = this.storage.db.prepare(`
      SELECT sha256,event_id FROM event_catalog WHERE owner_id=? AND encoding='snapshot' AND sha256>=? AND sha256<? AND commit_seq<=?
      ORDER BY sha256,event_id
    `).all(owner, prefix, `${prefix}g`, maxSeq) as { sha256: string; event_id: string }[];
    const pinnedRows = rows.filter((row) => pinned.includes(row.event_id));
    const preferredRow = rows.find((row) => row.event_id === preferred);
    const selected = pinnedRows.length ? pinnedRows : preferredRow ? [preferredRow] : rows;
    // Keep ambiguous legacy citations ambiguous even after one observation is deleted.
    if (selected.length !== 1) {
      const scope = this.governance.scope(owner);
      const visible = selected.filter((row) => scope.allows('event', row.event_id));
      return visible.length > 1 ? visible.slice(0, 2).map((row) => ({ sha256: row.sha256, content: '', eventId: row.event_id })) : [];
    }
    const row = selected[0];
    let content: string | undefined;
    try { content = this.readFeed(owner, row.event_id, row.sha256); } catch { return []; }
    return content === undefined ? [] : [{ sha256: row.sha256, content, eventId: row.event_id }];
  }

  note(owner: string, path: string): NoteBinding | undefined {
    if (!this.supported) return undefined;
    const row = this.storage.db.prepare('SELECT path,sha256,body,sources FROM note_bindings WHERE owner_id=? AND path=?')
      .get(owner, path) as { path: string; sha256: string; body: string | null; sources: string } | undefined;
    if (row) return { ...row, sources: JSON.parse(row.sources) as string[] };
  }

  canReadNote(owner: string, note: NoteBinding): boolean {
    const scope = this.governance.scope(owner);
    return note.body !== null && scope.allows('note', note.path) && note.sources.every((id) => scope.allows('event', id));
  }

  notes(owner: string): NoteBinding[] {
    return (this.storage.db.prepare('SELECT path FROM note_bindings WHERE owner_id=? ORDER BY path').all(owner))
      .map(({ path }) => this.note(owner, String(path))!);
  }

  verifyEvidence(): void {
    const { db } = this.storage;
    const rows = db.prepare('SELECT * FROM event_catalog WHERE purged=0 ORDER BY segment_id,frame_offset')
      .iterate() as Iterable<CatalogRow>;
    for (const row of rows) this.readRow(row);
    const notes = db.prepare('SELECT owner_id,path,sha256,body,sources FROM note_bindings WHERE body IS NOT NULL').iterate();
    for (const note of notes) {
      const sources = JSON.parse(String(note.sources)) as string[];
      if (digestBytes(String(note.body)) !== note.sha256 || !sources.length ||
          sources.some((id) => !this.hasEvidence(String(note.owner_id), id))) throw new Error('Backup note digest or source mismatch');
    }
    // Prior SQLite backups may contain audit receipts for files that were never copied into SQLite.
    const missingNote = db.prepare(`
      WITH receipts AS (
        SELECT json_extract(payload,'$.result.path') AS path, json_extract(payload,'$.result.sha256') AS digest,
          row_number() OVER (PARTITION BY json_extract(payload,'$.result.path') ORDER BY seq DESC) AS rank
        FROM events WHERE type='action.completed' AND json_extract(payload,'$.tool') IN ('write_note','update_note')
      )
      SELECT r.path FROM receipts r CROSS JOIN runtime_state s
      WHERE r.rank=1 AND NOT EXISTS (
        SELECT 1 FROM note_bindings n WHERE n.owner_id=s.identity_id AND n.path=r.path AND n.sha256=r.digest
      ) LIMIT 1
    `).get();
    if (missingNote) throw new Error('Backup Catalog does not include a workspace note. Attach its original workspace before backing up.');
  }

  bindNote(owner: string, path: string, body: string, sources: readonly string[]): void {
    const scope = this.governance.scope(owner);
    if (!sources.length || !scope.allows('note', path) ||
        sources.some((id) => !scope.allows('event', id) || !this.hasEvidence(owner, id))) {
      throw new Error('Note sources are unavailable');
    }
    this.storage.db.prepare(`
      INSERT INTO note_bindings (owner_id,path,sha256,body,sources) VALUES (?,?,?,?,?)
      ON CONFLICT(owner_id,path) DO UPDATE SET sha256=excluded.sha256,body=excluded.body,sources=excluded.sources
    `).run(owner, path, digestBytes(body), body, JSON.stringify([...new Set(sources)]));
  }

  /** The projection and delivery marker commit together; replays replace the same FTS rowid. */
  flushIndex(limit = 256): number {
    return this.storage.transaction(() => {
      const { db } = this.storage;
      const pending = db.prepare('SELECT event_seq FROM memory_outbox WHERE published=0 ORDER BY attempts,event_seq LIMIT ?')
        .all(limit) as { event_seq: number }[];
      if (!pending.length) return 0;
      const remove = db.prepare('DELETE FROM memory_fts WHERE rowid=?');
      const eventAt = db.prepare('SELECT * FROM event_catalog WHERE commit_seq=?');
      const memoryAt = db.prepare('SELECT owner_id,id,revision FROM memory_versions WHERE commit_seq=?');
      const insert = db.prepare('INSERT INTO memory_fts(rowid,title,body) VALUES (?,?,?)');
      const complete = db.prepare('UPDATE memory_outbox SET published=1,last_error=NULL WHERE event_seq=?');
      const failed = db.prepare("UPDATE memory_outbox SET attempts=attempts+1,last_error='evidence_unreadable' WHERE event_seq=?");
      const scopes = new Map<string, ReturnType<Governance['scope']>>();
      const deleted = (kind: 'memory' | 'event', owner: string, id: string) => {
        let scope = scopes.get(owner);
        if (!scope) { scope = this.governance.scope(owner); scopes.set(owner, scope); }
        return scope.isDeleted(kind, id);
      };
      let delivered = 0;
      for (const { event_seq: seq } of pending) {
        remove.run(seq);
        const event = eventAt.get(seq) as unknown as CatalogRow | undefined;
        if (event && !event.purged && !deleted('event', event.owner_id, event.event_id)) {
          let body: string;
          try { body = this.readRow(event).toString('utf8'); } catch {
            failed.run(seq);
            continue;
          }
          insert.run(seq, searchable(event.title), searchable(body));
        } else {
          const memory = memoryAt.get(seq);
          if (memory && !deleted('memory', String(memory.owner_id), String(memory.id))) {
            const { title, summary } = JSON.parse(String(memory.revision)) as { title: string; summary: string };
            insert.run(seq, searchable(title), searchable(summary));
          }
        }
        complete.run(seq);
        delivered += 1;
      }
      return delivered;
    });
  }

  search(owner: string, query: string, limit = 20, principal = owner): IndexedEvidence[] {
    const terms = query.normalize('NFKC').match(/\p{Script=Han}+|[\p{L}\p{N}]+/gu)?.slice(0, 20);
    if (!terms?.length || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) return [];
    const scope = this.governance.scope(owner, principal);
    const { db } = this.storage;
    db.function('p1_allows', (kind, id) => Number(scope.allows(kind === 'event' ? 'event' : 'memory', String(id))));
    const rows = db.prepare(`
      SELECT CAST(memory_fts.rowid AS TEXT) AS commitSeq,
        CASE WHEN e.event_id IS NULL THEN 'memory' ELSE 'event' END AS kind,
        COALESCE(e.event_id,m.id) AS id, COALESCE(e.title,json_extract(m.revision,'$.title')) AS title,
        snippet(memory_fts,1,'','','…',24) AS snippet,json_extract(m.revision,'$.kind') AS memoryKind
      FROM memory_fts LEFT JOIN event_catalog e ON e.commit_seq=memory_fts.rowid
      LEFT JOIN memory_versions m ON m.commit_seq=memory_fts.rowid
      LEFT JOIN memory_heads h ON h.owner_id=m.owner_id AND h.id=m.id AND h.current_version=m.version
      WHERE memory_fts MATCH ? AND ((e.owner_id=? AND e.purged=0 AND p1_allows('event',e.event_id))
        OR (m.owner_id=? AND h.id IS NOT NULL AND p1_allows('memory',m.id)))
      ORDER BY bm25(memory_fts),memory_fts.rowid LIMIT ?
    `).all(terms.map((term) => `"${searchable(term).trim()}"`).join(' AND '), owner, owner, limit) as unknown as (IndexedEvidence & { memoryKind: string })[];
    const current = this.governance.scope(owner, principal);
    return rows.filter((row) => {
      if (!current.allows(row.kind, row.id)) return false;
      if (row.memoryKind !== 'schema') return true;
      const learned = this.learning.assess(row.commitSeq, principal, { validAt: Date.now(), knownThroughCommitSeq: '9223372036854775807' });
      return learned !== 'unavailable' && !learned?.disputed;
    }).map(({ memoryKind: _kind, ...row }) =>
      ({ ...row, snippet: row.snippet.replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, '').trim() }));
  }

  segments(reachableOnly = false): SegmentRow[] {
    return this.storage.db.prepare(`
      SELECT id,bytes,sealed FROM archive_segments s
      WHERE ?=0 OR EXISTS(SELECT 1 FROM event_catalog e WHERE e.segment_id=s.id) ORDER BY id
    `).all(Number(reachableOnly)) as unknown as SegmentRow[];
  }

  seal(): void {
    if (!this.storage.db.isTransaction) throw new Error('Sealing requires a Catalog write transaction');
    for (const segment of this.segments().filter((entry) => !entry.sealed)) this.removeTail(segment);
    this.storage.db.exec('UPDATE archive_segments SET sealed=1 WHERE sealed=0');
  }

  pinSegments(ids: readonly string[]): () => void {
    if (!this.storage.db.isTransaction) throw new Error('Segment pins require a Catalog write transaction');
    const key = randomUUID();
    const insert = this.storage.db.prepare('INSERT INTO archive_pins VALUES (?,?,?)');
    for (const id of ids) insert.run(key, id, process.pid);
    const release = () => {
      this.storage.db.prepare('DELETE FROM archive_pins WHERE id=?').run(key);
      this.releases.delete(release);
    };
    this.releases.add(release);
    return release;
  }

  pinEvidence(ref: EvidenceRef): { read(): Buffer | undefined; release(): void } | undefined {
    return this.storage.transaction(() => {
      const row = this.eventRow(ref.ownerId, ref.eventId);
      if (!row?.segment_id || row.purged || row.sha256 !== ref.sha256 || !this.allows('event', ref.eventId, ref.ownerId)) return undefined;
      const releasePin = this.pinSegments([row.segment_id]);
      let held = true;
      return {
        read: () => {
          if (!held || !this.allows('event', ref.eventId, ref.ownerId)) return undefined;
          const body = this.readRow(row);
          return this.allows('event', ref.eventId, ref.ownerId) ? body : undefined;
        },
        release: () => { if (held) releasePin(); held = false; },
      };
    });
  }

  compact(hooks: { beforeSwitch?(): void; afterSwitch?(): void } = {}): void {
    const { db } = this.storage;
    this.storage.transaction(() => {
      const owners = db.prepare('SELECT owner_id FROM event_catalog UNION SELECT owner_id FROM note_bindings').all();
      const affected = new Set<string>();
      for (const { owner_id } of owners) {
        const owner = String(owner_id);
        const scope = this.governance.scope(owner);
        const rows = db.prepare('SELECT * FROM event_catalog WHERE owner_id=? AND purged=0').all(owner) as unknown as CatalogRow[];
        for (const row of rows) {
          if (!scope.isDeleted('event', row.event_id)) continue;
          if (row.segment_id) affected.add(row.segment_id);
          db.prepare('UPDATE event_catalog SET purged=1,title=?,segment_id=NULL,frame_offset=NULL,frame_length=NULL WHERE event_id=?')
            .run('', row.event_id);
          db.prepare("UPDATE events SET payload=json_object('deleted',1) WHERE id=?").run(row.event_id);
          db.prepare('DELETE FROM memory_fts WHERE rowid=?').run(row.commit_seq);
        }
        for (const { path } of db.prepare('SELECT path FROM note_bindings WHERE owner_id=?').all(owner)) {
          const note = this.note(owner, String(path))!;
          if (scope.isDeleted('note', note.path) || note.sources.some((id) => scope.isDeleted('event', id))) {
            db.prepare('UPDATE note_bindings SET body=NULL WHERE owner_id=? AND path=?').run(owner, note.path);
          }
        }
      }
      db.exec(`DELETE FROM source_snapshots WHERE NOT EXISTS (
        SELECT 1 FROM event_catalog e WHERE e.sha256=source_snapshots.sha256 AND e.encoding='snapshot' AND e.purged=0 AND e.segment_id IS NULL
      )`);
      const generation = this.governance.generation();
      db.prepare("DELETE FROM memory_vector_epochs WHERE status='building' AND governance_generation<>?").run(generation);
      const stale = db.prepare("SELECT owner,epoch FROM memory_vector_epochs WHERE status='ready' AND governance_generation<>?")
        .all(generation) as { owner: string; epoch: string }[];
      if (stale.length) {
        const remove = ['memory_vectors', 'memory_vector_cells', 'memory_vector_routes']
          .map((table) => db.prepare(`DELETE FROM ${table} WHERE owner=? AND epoch=?`));
        const purge = db.prepare("UPDATE memory_vector_epochs SET status='purged',records=0 WHERE owner=? AND epoch=?");
        for (const { owner, epoch } of stale) {
          for (const deleteProjection of remove) deleteProjection.run(owner, epoch);
          purge.run(owner, epoch);
        }
      }
      for (const id of affected) {
        db.prepare('UPDATE archive_segments SET sealed=1 WHERE id=?').run(id);
        const surviving = db.prepare('SELECT * FROM event_catalog WHERE segment_id=? ORDER BY frame_offset').all(id) as unknown as CatalogRow[];
        for (const row of surviving) {
          const next = this.appendFrame(this.readRow(row));
          db.prepare('UPDATE event_catalog SET segment_id=?,frame_offset=?,frame_length=? WHERE event_id=? AND segment_id=?')
            .run(next.segment_id, next.frame_offset, next.frame_length, row.event_id, id);
        }
      }
      hooks.beforeSwitch?.();
    });
    hooks.afterSwitch?.();
    this.collect();
    if (this.storage.path !== ':memory:') db.exec('PRAGMA wal_checkpoint(PASSIVE)');
  }

  collect(): void {
    if (this.storage.path === ':memory:') return;
    const { db } = this.storage;
    this.storage.transaction(() => {
      for (const { pid } of db.prepare('SELECT DISTINCT pid FROM archive_pins WHERE pid<>?').all(process.pid)) {
        try { process.kill(Number(pid), 0); } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') db.prepare('DELETE FROM archive_pins WHERE pid=?').run(pid);
        }
      }
      const unused = db.prepare(`
        SELECT id FROM archive_segments s WHERE NOT EXISTS(SELECT 1 FROM event_catalog e WHERE e.segment_id=s.id)
          AND NOT EXISTS(SELECT 1 FROM archive_pins p WHERE p.segment_id=s.id)
      `).all() as { id: string }[];
      for (const { id } of unused) db.prepare('DELETE FROM archive_segments WHERE id=?').run(id);
    });
    // A crash between metadata removal and unlink leaves an orphan, reclaimed by the next pass.
    this.storage.transaction(() => {
      const tracked = new Map(this.segments().map((segment) => [`${segment.id}.seg`, segment]));
      let changed = false;
      const names = checkArchiveDirectory(this.root) ? readdirSync(this.root) : [];
      for (const name of names) {
        if (!segmentName.test(name)) continue;
        const segment = tracked.get(name);
        if (!segment) { rmSync(fileForSegment(this.root, name.slice(0, -4)), { force: true }); changed = true; }
      }
      for (const segment of tracked.values()) {
        if (!segment.sealed) this.removeTail(segment);
      }
      if (changed) syncDirectory(this.root);
    });
  }

  private removeTail(segment: SegmentRow): void {
    checkArchiveDirectory(this.root);
    truncateTail(fileForSegment(this.root, segment.id), segment.bytes);
  }

  close(): void {
    for (const release of this.releases) release();
    this.governance.close();
  }

  private eventRow(owner: string, id: string): CatalogRow | undefined {
    return this.storage.db.prepare('SELECT * FROM event_catalog WHERE owner_id=? AND event_id=?').get(owner, id) as unknown as CatalogRow | undefined;
  }

  private readRow(row: CatalogRow): Buffer {
    let body: Buffer;
    if (row.segment_id !== null && row.frame_offset !== null && row.frame_length !== null) {
      body = readFrame(this.root, { ...row, segment_id: row.segment_id, frame_offset: row.frame_offset, frame_length: row.frame_length });
    } else if (row.encoding === 'snapshot') {
      const snapshot = this.storage.db.prepare('SELECT content FROM source_snapshots WHERE sha256=?').get(row.sha256);
      if (typeof snapshot?.content !== 'string') throw new Error('Missing inline evidence');
      body = Buffer.from(snapshot.content, 'utf8');
    } else {
      const stored = this.storage.readEvent(row.event_id);
      if (!stored) throw new Error('Missing inline event');
      const { seq: _, ...event } = stored;
      body = Buffer.from(JSON.stringify(event), 'utf8');
    }
    if (body.length !== row.bytes || digestBytes(body) !== row.sha256) throw new Error('Archive evidence checksum mismatch');
    return body;
  }

  private appendFrame(body: Buffer): FrameLocation {
    const { db } = this.storage;
    const frame = frameFor(body);
    let active = db.prepare('SELECT id,bytes FROM archive_segments WHERE sealed=0').get() as { id: string; bytes: number } | undefined;
    if (active && active.bytes + frame.length > segmentLimit) {
      db.prepare('UPDATE archive_segments SET sealed=1 WHERE id=?').run(active.id);
      active = undefined;
    }
    if (!active) {
      active = { id: createSegment(this.root), bytes: 0 };
      db.prepare('INSERT INTO archive_segments VALUES (?,0,0)').run(active.id);
    }
    writeFrame(this.root, active.id, active.bytes, frame);
    db.prepare('UPDATE archive_segments SET bytes=? WHERE id=?').run(active.bytes + frame.length, active.id);
    return { segment_id: active.id, frame_offset: active.bytes, frame_length: frame.length, bytes: body.length };
  }
}
