import { newEvent, newId } from '@perennis/protocol';
import type { JsonValue } from '@perennis/protocol';
import { compareDecimal, normalizeDecimal, parseDecimal } from './decimal.ts';
import type { Storage } from './index.ts';

export const accountTypes = ['model_gateway', 'api_provider', 'cloud', 'other'] as const;
export type AccountType = typeof accountTypes[number];
/** 非消耗变动的原因：充值、退款、赠送、提现、配额重置、其他 */
export const adjustmentReasons = ['topup', 'refund', 'grant', 'withdrawal', 'reset', 'other'] as const;
export type AdjustmentReason = typeof adjustmentReasons[number];

export const balanceRecordedType = 'balance.recorded';
export const balanceLowType = 'balance.low';

const accountPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const kindPattern = /^[a-z][a-z0-9_]{0,31}$/;
const sourcePattern = /^[a-z0-9][a-z0-9._:-]{0,63}$/;

/** 一次余额读数：来自手动录入或适配器 */
export interface BalanceReading {
  account: string;
  kind: string;
  /** 十进制字符串，例如 "12.34"；不接受浮点数 */
  amount: string;
  /** 新种类首次出现时必填；已有种类填写时必须一致 */
  unit?: string;
  /** 观测时间（毫秒）；缺省为写入时间 */
  observedAt?: number;
  note?: string;
  /** 原始响应的 SHA-256；原文不落盘 */
  rawSha256?: string;
  /** 由配置挑出的非敏感字段 */
  rawSummary?: Record<string, JsonValue>;
}

export interface AccountInput {
  id: string;
  name?: string;
  type?: AccountType;
  note?: string;
  models?: readonly string[];
}

export interface BalanceAccount {
  id: string;
  name: string;
  type: AccountType;
  note: string | null;
  models: string[] | null;
  createdAt: number;
}

export interface BalanceSnapshot {
  seq: number;
  id: string;
  account: string;
  kind: string;
  unit: string;
  amount: string;
  entry: 'observation' | 'adjustment';
  reason: AdjustmentReason | null;
  source: string;
  observedAt: number;
  recordedAt: number;
  note: string | null;
  rawSha256: string | null;
  rawSummary: Record<string, JsonValue> | null;
  eventId: string;
}

interface SnapshotRow {
  seq: number; id: string; account_id: string; kind: string; unit: string; amount: string; entry: 'observation' | 'adjustment';
  reason: AdjustmentReason | null; source: string; observed_at: number; recorded_at: number; note: string | null;
  raw_sha256: string | null; raw_summary: string | null; event_id: string;
}

interface AccountRow { id: string; name: string; type: AccountType; note: string | null; models: string | null; created_at: number }

function toSnapshot(row: SnapshotRow): BalanceSnapshot {
  return {
    seq: row.seq, id: row.id, account: row.account_id, kind: row.kind, unit: row.unit, amount: row.amount, entry: row.entry,
    reason: row.reason, source: row.source, observedAt: row.observed_at, recordedAt: row.recorded_at, note: row.note,
    rawSha256: row.raw_sha256, rawSummary: row.raw_summary === null ? null : JSON.parse(row.raw_summary),
    eventId: row.event_id,
  };
}

function toAccount(row: AccountRow): BalanceAccount {
  return { id: row.id, name: row.name, type: row.type, note: row.note, models: row.models === null ? null : JSON.parse(row.models),
    createdAt: row.created_at };
}

function check(value: string, pattern: RegExp, label: string): string {
  if (!pattern.test(value)) throw new RangeError(`Invalid ${label} ${JSON.stringify(value)}`);
  return value;
}

function time(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('Observation time must be a nonnegative integer in milliseconds');
  return value;
}

/**
 * 账户余额账本。快照只追加：表上的触发器拒绝 UPDATE / DELETE。
 * 每次写入都在同一事务里追加一个事件，进入审计时间线。
 */
export class BalanceBook {
  private readonly storage: Storage;
  private readonly now: () => number;

  constructor(storage: Storage, now: () => number = Date.now) {
    this.storage = storage;
    this.now = now;
  }

  account(id: string): BalanceAccount | undefined {
    const row = this.storage.db.prepare('SELECT * FROM balance_accounts WHERE id=?').get(id) as AccountRow | undefined;
    return row && toAccount(row);
  }

  /** 登记或更新账户；未给出的字段保持不变 */
  saveAccount(input: AccountInput, source = 'operator'): BalanceAccount {
    const id = check(input.id, accountPattern, 'account id');
    if (input.type !== undefined && !accountTypes.includes(input.type)) {
      throw new RangeError(`Account type must be one of ${accountTypes.join(', ')}`);
    }
    const models = input.models === undefined ? undefined : JSON.stringify([...new Set(input.models.map((model) => {
      if (!model.trim()) throw new RangeError('Model IDs must not be empty');
      return model;
    }))]);
    return this.atomic(() => {
      const existing = this.account(id);
      const next = {
        name: input.name?.trim() || existing?.name || id,
        type: input.type ?? existing?.type ?? 'other',
        note: input.note === undefined ? existing?.note ?? null : input.note.trim() || null,
        models: models === undefined ? (existing?.models ? JSON.stringify(existing.models) : null) : models === '[]' ? null : models,
      };
      if (existing && existing.name === next.name && existing.type === next.type && existing.note === next.note &&
          JSON.stringify(existing.models) === (next.models ?? 'null')) return existing;
      const now = this.now();
      this.storage.db.prepare(`
        INSERT INTO balance_accounts (id, name, type, note, models, created_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, type=excluded.type, note=excluded.note, models=excluded.models
      `).run(id, next.name, next.type, next.note, next.models, now);
      this.storage.append(newEvent('balance.account_saved', source, now, {
        account: id, name: next.name, type: next.type, created: !existing,
      }));
      return this.account(id)!;
    });
  }

  accounts(): BalanceAccount[] {
    return (this.storage.db.prepare('SELECT * FROM balance_accounts ORDER BY id').all() as unknown as AccountRow[]).map(toAccount);
  }

  unit(kind: string): string | undefined {
    return this.storage.db.prepare('SELECT unit FROM balance_kinds WHERE kind=?').get(kind)?.unit as string | undefined;
  }

  /** 记录一次观测到的余额 */
  record(reading: BalanceReading, source = 'manual'): BalanceSnapshot {
    return this.insert(reading, source, null);
  }

  /** 记录一次非消耗变动（充值为正、提现为负）；spend 会把它从花费中排除 */
  adjust(reading: BalanceReading & { reason: AdjustmentReason }, source = 'manual'): BalanceSnapshot {
    if (!adjustmentReasons.includes(reading.reason)) throw new RangeError(`Reason must be one of ${adjustmentReasons.join(', ')}`);
    return this.insert(reading, source, reading.reason);
  }

  /** 设置或清除低余额阈值；当前余额已低于新阈值时立即发 balance.low */
  setThreshold(account: string, kind: string, below: string | null, source = 'operator'): void {
    this.atomic(() => {
      if (!this.account(account)) throw new Error(`Unknown balance account ${account}`);
      if (!this.unit(kind)) throw new Error(`Unknown balance kind ${kind}`);
      const now = this.now();
      const current = this.threshold(account, kind);
      const normalized = below === null ? null : normalizeDecimal(below, 'threshold');
      if (current === normalized) return;
      if (normalized === null) this.storage.db.prepare('DELETE FROM balance_thresholds WHERE account_id=? AND kind=?').run(account, kind);
      else {
        this.storage.db.prepare(`
          INSERT INTO balance_thresholds (account_id, kind, below, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(account_id, kind) DO UPDATE SET below=excluded.below, updated_at=excluded.updated_at
        `).run(account, kind, normalized, now);
      }
      this.storage.append(newEvent('balance.threshold_set', source, now, { account, kind, below: normalized }));
      const latest = this.latest(account, kind);
      if (normalized !== null && latest && compareDecimal(parseDecimal(latest.amount), parseDecimal(normalized)) < 0) {
        this.emitLow(latest, normalized, 'threshold_set', now);
      }
    });
  }

  threshold(account: string, kind: string): string | null {
    return (this.storage.db.prepare('SELECT below FROM balance_thresholds WHERE account_id=? AND kind=?').get(account, kind)?.below as
      string | undefined) ?? null;
  }

  thresholds(): { account: string; kind: string; below: string }[] {
    return this.storage.db.prepare('SELECT account_id AS account, kind, below FROM balance_thresholds ORDER BY account_id, kind')
      .all() as unknown as { account: string; kind: string; below: string }[];
  }

  /** 最新的观测值（按观测时间，其次按写入顺序） */
  latest(account: string, kind: string): BalanceSnapshot | undefined {
    const row = this.storage.db.prepare(`
      SELECT * FROM balance_snapshots WHERE account_id=? AND kind=? AND entry='observation' ORDER BY observed_at DESC, seq DESC LIMIT 1
    `).get(account, kind) as SnapshotRow | undefined;
    return row && toSnapshot(row);
  }

  history(account: string, options: { kind?: string; from?: number; to?: number; entry?: 'observation' | 'adjustment' } = {}): BalanceSnapshot[] {
    const rows = this.storage.db.prepare(`
      SELECT * FROM balance_snapshots
      WHERE account_id=$account AND ($kind IS NULL OR kind=$kind) AND observed_at >= $from AND observed_at <= $to
        AND ($entry IS NULL OR entry=$entry)
      ORDER BY observed_at, seq
    `).all({ account, kind: options.kind ?? null, from: options.from ?? 0, to: options.to ?? Number.MAX_SAFE_INTEGER,
      entry: options.entry ?? null });
    return (rows as unknown as SnapshotRow[]).map(toSnapshot);
  }

  /** 观测时间不晚于 at 的最后一次观测 */
  observationAtOrBefore(account: string, kind: string, at: number): BalanceSnapshot | undefined {
    const row = this.storage.db.prepare(`
      SELECT * FROM balance_snapshots WHERE account_id=? AND kind=? AND entry='observation' AND observed_at <= ?
      ORDER BY observed_at DESC, seq DESC LIMIT 1
    `).get(account, kind, at) as SnapshotRow | undefined;
    return row && toSnapshot(row);
  }

  kinds(account: string): string[] {
    return this.storage.db.prepare('SELECT DISTINCT kind FROM balance_snapshots WHERE account_id=? ORDER BY kind').all(account)
      .map((row) => row.kind as string);
  }

  private insert(reading: BalanceReading, source: string, reason: AdjustmentReason | null): BalanceSnapshot {
    const account = check(reading.account, accountPattern, 'account id');
    const kind = check(reading.kind, kindPattern, 'balance kind');
    check(source, sourcePattern, 'balance source');
    if (typeof reading.amount !== 'string') throw new TypeError('Balance amounts must be decimal strings, not numbers');
    const amount = normalizeDecimal(reading.amount);
    const summary = reading.rawSummary === undefined ? null : JSON.stringify(reading.rawSummary);
    if (reading.rawSha256 !== undefined && !/^[0-9a-f]{64}$/.test(reading.rawSha256)) throw new RangeError('rawSha256 must be a SHA-256 hex digest');
    return this.atomic(() => {
      if (!this.account(account)) throw new Error(`Unknown balance account ${account}. Register it first.`);
      const now = this.now();
      const observedAt = time(reading.observedAt, now);
      const known = this.unit(kind);
      const unit = reading.unit?.trim();
      if (!known) {
        if (!unit) throw new Error(`Balance kind ${kind} is new; give its unit (for example --unit USD)`);
        this.storage.db.prepare('INSERT INTO balance_kinds (kind, unit, created_at) VALUES (?, ?, ?)').run(kind, unit, now);
      } else if (unit && unit !== known) {
        throw new Error(`Balance kind ${kind} is measured in ${known}, not ${unit}`);
      }
      const previous = reason === null ? this.latest(account, kind) : undefined;
      const id = newId();
      const event = newEvent(balanceRecordedType, source === 'manual' ? 'operator' : `balance.${source}`, now, {
        snapshot: id, account, kind, unit: known ?? unit!, amount, entry: reason === null ? 'observation' : 'adjustment',
        ...(reason === null ? {} : { reason }), source, observedAt,
        ...(reading.rawSha256 ? { rawSha256: reading.rawSha256 } : {}),
      });
      this.storage.append(event);
      this.storage.db.prepare(`
        INSERT INTO balance_snapshots (id, account_id, kind, unit, amount, entry, reason, source, observed_at, recorded_at, note,
          raw_sha256, raw_summary, event_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, account, kind, known ?? unit!, amount, reason === null ? 'observation' : 'adjustment', reason, source, observedAt, now,
        reading.note?.trim() || null, reading.rawSha256 ?? null, summary, event.id);
      const snapshot = toSnapshot(this.storage.db.prepare('SELECT * FROM balance_snapshots WHERE id=?').get(id) as unknown as SnapshotRow);
      if (reason === null) this.checkLow(snapshot, previous, now);
      return snapshot;
    });
  }

  /** 只在“刚跌破阈值”时提示一次，避免每次轮询重复；补录的旧观测不触发 */
  private checkLow(snapshot: BalanceSnapshot, previous: BalanceSnapshot | undefined, now: number): void {
    const below = this.threshold(snapshot.account, snapshot.kind);
    if (below === null) return;
    if (previous && (previous.observedAt > snapshot.observedAt)) return;
    const limit = parseDecimal(below);
    if (compareDecimal(parseDecimal(snapshot.amount), limit) >= 0) return;
    if (previous && compareDecimal(parseDecimal(previous.amount), limit) < 0) return;
    this.emitLow(snapshot, below, 'crossed', now);
  }

  private emitLow(snapshot: BalanceSnapshot, below: string, trigger: 'crossed' | 'threshold_set', now: number): void {
    this.storage.append(newEvent(balanceLowType, 'balance', now, {
      account: snapshot.account, kind: snapshot.kind, unit: snapshot.unit, amount: snapshot.amount, below, snapshot: snapshot.id,
      observedAt: snapshot.observedAt, trigger,
    }));
  }

  private atomic<T>(fn: () => T): T {
    return this.storage.db.isTransaction ? fn() : this.storage.transaction(fn);
  }
}

export function balanceAccounts(book: BalanceBook) {
  return book.accounts().map((account) => ({
    ...account,
    balances: book.kinds(account.id).map((kind) => {
      const latest = book.latest(account.id, kind);
      return { kind, unit: book.unit(kind), amount: latest?.amount ?? null,
        observedAt: latest ? new Date(latest.observedAt).toISOString() : null, source: latest?.source ?? null,
        below: book.threshold(account.id, kind) };
    }),
  }));
}

export function balanceHistory(book: BalanceBook, account: string, kind?: string) {
  if (!book.account(account)) throw new Error(`Unknown balance account ${account}`);
  return book.history(account, { kind }).map((item) => ({
    ...item, observedAt: new Date(item.observedAt).toISOString(), recordedAt: new Date(item.recordedAt).toISOString(),
  }));
}
