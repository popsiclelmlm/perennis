import { mkdirSync, openSync, closeSync, rmSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { newId } from '@perennis/protocol';
import type { JsonValue, LifeEvent, Lifecycle, ModelRequestUsage, RunMode, SequencedEvent } from '@perennis/protocol';
import { migrations } from './schema.ts';
import { MemoryPersistence } from './persistence.ts';
import { backupMemory } from './memory-backup.ts';

export { MemoryVersionConflict, SqliteMemoryRepository } from './memory-repository.ts';
export type { LegacyMemoryEvent, MemoryRepository } from './memory-repository.ts';
export { backupMemory, restoreMemory } from './memory-backup.ts';
export { lexicalTerms, RecallCatalog } from './retrieval.ts';
export { VectorIndex, domainShardPath, embedBatch } from './vector-index.ts';
export { graphKinds, MemoryGraph } from './memory-graph.ts';
export type { GraphKind, Neighbor } from './memory-graph.ts';
export type { VectorEpoch, VectorHit, RouteNode } from './vector-index.ts';
export { prepareVector, vectorScore } from './vector-math.ts';
export { searchable as searchableForRecall } from './persistence.ts';
export type { ArchivedCandidate, RecallSource } from './retrieval.ts';
export { experienceEvidence, posteriorConfidence } from './learning-visibility.ts';
export type { LearningGuard } from './learning-visibility.ts';
export { accountTypes, adjustmentReasons, balanceAccounts, balanceHistory, BalanceBook, balanceLowType, balanceRecordedType } from './balances.ts';
export type { AccountInput, AccountType, AdjustmentReason, BalanceAccount, BalanceReading, BalanceSnapshot } from './balances.ts';
export { addDecimal, compareDecimal, divideDecimal, formatDecimal, normalizeDecimal, parseDecimal, shiftDecimal, subtractDecimal } from './decimal.ts';
export { readPrices, usageBuckets, usageReport } from './usage-report.ts';
export type { Decimal } from './decimal.ts';

// SQLite application_id for Perennis databases: ASCII "PER" and generation 1.
const applicationId = 0x50455201;

interface EventRow {
  seq: number;
  id: string;
  type: string;
  source: string;
  timestamp: number;
  priority: number;
  correlation_id: string | null;
  causation_id: string | null;
  payload: string;
  schema_version: number;
}

export interface RuntimeState {
  identity_id: string;
  created_at: number;
  lifecycle: Lifecycle;
  mode: RunMode;
  state_version: number;
  session_id: string | null;
  heartbeat_at: number | null;
  session_expires_at: number | null;
  daily_budget: number;
}

export interface UsageRow {
  day: string;
  model: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
}

export function hasLiveSession(state: RuntimeState, now: number): boolean {
  return state.session_expires_at !== null && state.session_expires_at > now;
}

function toEvent(row: EventRow): SequencedEvent {
  return {
    seq: row.seq,
    id: row.id,
    type: row.type,
    source: row.source,
    timestamp: row.timestamp,
    priority: row.priority,
    ...(row.correlation_id === null ? {} : { correlationId: row.correlation_id }),
    ...(row.causation_id === null ? {} : { causationId: row.causation_id }),
    payload: JSON.parse(row.payload) as JsonValue,
    schemaVersion: row.schema_version,
  };
}

export class Storage {
  readonly db: DatabaseSync;
  readonly path: string;
  readonly readOnly: boolean;
  readonly memory: MemoryPersistence;

  constructor(path: string, { create = false, readOnly = false } = {}) {
    this.path = path === ':memory:' ? path : resolve(path);
    this.readOnly = readOnly;
    if (path !== ':memory:') {
      if (create && !readOnly) {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        try {
          closeSync(openSync(path, 'wx', 0o600));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
      if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Runtime database not found at ${path}. Run perennis init first.`);
      }
    }

    this.db = new DatabaseSync(path, { readOnly, enableForeignKeyConstraints: true, timeout: 2_000 });
    try {
      this.migrate(create || path === ':memory:', readOnly);
      if (!readOnly) {
        const mode = this.db.prepare('PRAGMA journal_mode').get()?.journal_mode;
        if (mode !== 'wal' && path !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL');
        this.db.exec('PRAGMA synchronous = FULL; PRAGMA secure_delete = ON');
      }
      this.memory = new MemoryPersistence(this);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private migrate(create: boolean, readOnly: boolean): void {
    const metadata = this.db.prepare('SELECT application_id, user_version FROM pragma_application_id, pragma_user_version');
    const initial = metadata.get();
    const initialVersion = Number(initial?.user_version);
    if (initial?.application_id === applicationId &&
        (initialVersion === migrations.length || (readOnly && initialVersion >= 1 && initialVersion < migrations.length))) return;
    if (readOnly) throw new Error('Database is unrecognized or requires a writable migration');
    this.transaction(() => {
      const current = metadata.get();
      const version = Number(current?.user_version);
      if (current?.application_id !== applicationId) {
        const hasSchema = this.db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
        if (!create || current?.application_id !== 0 || version !== 0 || hasSchema) {
          throw new Error('Database does not belong to Perennis');
        }
        this.db.exec(`PRAGMA application_id = ${applicationId}`);
      }
      if (version > migrations.length) throw new Error(`Unsupported database version ${version}`);
      for (let index = version; index < migrations.length; index += 1) {
        this.db.exec(migrations[index]);
        this.db.exec(`PRAGMA user_version = ${index + 1}`);
      }
    });
  }

  transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  readRuntime(): RuntimeState | undefined {
    return this.db.prepare('SELECT * FROM runtime_state WHERE singleton = 1').get() as RuntimeState | undefined;
  }

  cancelCognitionAttempts(sessionId: string): void {
    this.db.prepare(`
      UPDATE cognition_work SET attempt_session_id = NULL, last_error = 'control_interruption'
      WHERE status = 'pending' AND attempt_session_id = ?
    `).run(sessionId);
  }

  append(event: LifeEvent): number {
    const archive = event.type === 'perception.observed' && (event.source === 'operator' || event.source === 'file.sensor');
    if (archive && !this.db.isTransaction) return this.transaction(() => this.append(event));
    const inserted = this.db.prepare(`
      INSERT INTO events (id, type, source, timestamp, priority, correlation_id, causation_id, payload, schema_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO NOTHING RETURNING seq
    `).get(
      event.id, event.type, event.source, event.timestamp, event.priority, event.correlationId ?? null,
      event.causationId ?? null, JSON.stringify(event.payload), event.schemaVersion,
    );
    const row = inserted ?? this.db.prepare('SELECT seq FROM events WHERE id = ?').get(event.id);
    const owner = archive && inserted ? this.readRuntime()?.identity_id : undefined;
    if (owner) this.memory.recordLifeEvent(owner, this.readEvent(event.id)!);
    return Number(row?.seq);
  }

  recordUsage(entry: { at: number; correlationId?: string; model: string; usage: readonly ModelRequestUsage[];
    requestIndex?: number }): void {
    const insert = this.db.prepare(`
      INSERT INTO usage_ledger (id, at, correlation_id, model, request_index, input_tokens, output_tokens, cache_read_tokens, dispatch_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const [index, item] of entry.usage.entries()) {
      const counts = [item.inputTokens, item.outputTokens, item.cacheReadTokens];
      if (!counts.every((count) => Number.isSafeInteger(count) && count >= 0)) throw new RangeError('Token counts must be nonnegative integers');
      insert.run(newId(), entry.at, entry.correlationId ?? null, entry.model, (entry.requestIndex ?? 0) + index, ...counts, item.dispatchId ?? null);
    }
  }

  readUsage(from = 0, to = Number.MAX_SAFE_INTEGER): UsageRow[] {
    return this.db.prepare(`
      SELECT strftime('%Y-%m-%d', at / 1000, 'unixepoch') AS day, model, COUNT(*) AS requests,
             SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(cache_read_tokens) AS cache_read_tokens
      FROM usage_ledger WHERE at >= ? AND at < ? GROUP BY day, model ORDER BY day, model
    `).all(from, to) as unknown as UsageRow[];
  }

  unresolvedModelDispatches(from = 0, to = Number.MAX_SAFE_INTEGER): { pending: number; reconcile: number } {
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='model_dispatches'").get()) return { pending: 0, reconcile: 0 };
    const found = this.db.prepare(`
      SELECT COUNT(*) FILTER(WHERE status='pending') AS pending,COUNT(*) FILTER(WHERE status='reconcile') AS reconcile
      FROM model_dispatches WHERE dispatched_at>=? AND dispatched_at<?
    `).get(from, to);
    return { pending: Number(found?.pending), reconcile: Number(found?.reconcile) };
  }

  readEvents(after = 0, limit = 100): SequencedEvent[] {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError('Event cursor must be nonnegative and the page size must be positive');
    }
    const rows = this.db.prepare('SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?').all(after, limit);
    return (rows as unknown as EventRow[]).map(toEvent);
  }

  queryEvents(query: { after?: number; latest?: boolean; limit?: number; type?: string; correlation?: string; run?: string; q?: string } = {}) {
    const { after = 0, latest = false, limit = 200, type, correlation, run, q } = query;
    const cap = latest ? Number(this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events').get()?.seq ?? 0) : Number.MAX_SAFE_INTEGER;
    const rows = this.db.prepare(`
      SELECT * FROM events e WHERE e.seq > ? AND e.seq <= ?
        AND (? IS NULL OR instr(e.type, ?) = 1)
        AND (? IS NULL OR e.correlation_id = ?)
        AND (? IS NULL OR e.correlation_id IN (
          SELECT correlation_id FROM events WHERE type = 'run.started' AND json_extract(payload, '$.runId') = ?))
        AND (? IS NULL OR instr(lower(e.payload || ' ' || e.type || ' ' || e.id), lower(?)) > 0)
      ORDER BY e.seq ${latest ? 'DESC' : 'ASC'} LIMIT ?
    `).all(after, cap, type ?? null, type ?? null, correlation ?? null, correlation ?? null, run ?? null, run ?? null,
      q ?? null, q ?? null, limit) as unknown as EventRow[];
    return { events: (latest ? rows.reverse() : rows).map(toEvent).filter((event) => this.memory.canDiscloseEvent(event)),
      cursor: latest ? Math.max(cap, after) : rows.at(-1)?.seq ?? after, scanned: rows.length };
  }

  readEvent(id: string): SequencedEvent | undefined {
    const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id) as EventRow | undefined;
    return row && toEvent(row);
  }

  async backupTo(path: string): Promise<void> {
    if (this.path === ':memory:') {
      if (this.memory.governance.identity()) throw new Error('Managed backups require an on-disk Catalog');
      return this.backupSqliteTo(path);
    }
    const snapshot = new Storage(this.path, { readOnly: true });
    try {
      // Decide the backup format in the same read snapshot as the standalone SQLite copy.
      snapshot.db.exec('BEGIN');
      const managed = snapshot.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='archive_config'").get() &&
        snapshot.db.prepare('SELECT 1 FROM archive_config WHERE singleton=1').get();
      if (!managed) return await snapshot.backupSqliteTo(path);
    } finally {
      snapshot.close();
    }
    return backupMemory(this, path);
  }

  async backupSqliteTo(path: string): Promise<void> {
    const fd = openSync(path, 'wx', 0o600);
    closeSync(fd);
    try {
      await backup(this.db, path);
    } catch (error) {
      rmSync(path, { force: true });
      throw error;
    }
  }

  close(): void {
    this.memory.close();
    this.db.close();
  }
}
