import { randomUUID } from 'node:crypto';
import { closeSync, openSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { syncDirectory } from './archive-files.ts';
import type { Storage } from './index.ts';

export type GovernedKind = 'event' | 'note' | 'memory';
export interface ArchiveIdentity { archive_id: string; governance_path: string; governance_floor: number }
interface RuleRow { kind: GovernedKind; target: string; principal: string; decision: 'delete' | 'allow' | 'deny' }
export interface GovernanceDecision extends RuleRow { seq: number; owner: string }

export class VisibilityScope {
  private readonly deleted = new Set<string>();
  private readonly acl = new Map<string, 'allow' | 'deny'>();
  readonly owner: string;
  readonly principal: string;

  constructor(owner: string, principal: string, rows: readonly RuleRow[]) {
    this.owner = owner;
    this.principal = principal;
    for (const { kind, target, decision } of rows) {
      const key = `${kind}:${target}`;
      if (decision === 'delete') this.deleted.add(key);
      else this.acl.set(key, decision);
    }
  }

  isDeleted(kind: GovernedKind, id: string): boolean {
    return this.deleted.has(`${kind}:${id}`);
  }

  allows(kind: GovernedKind, id: string): boolean {
    if (this.isDeleted(kind, id)) return false;
    const decision = this.acl.get(`${kind}:${id}`);
    return decision === undefined ? this.principal === this.owner : decision === 'allow';
  }
}

const ddl = `
  CREATE TABLE IF NOT EXISTS authority (id TEXT PRIMARY KEY, origin TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS decisions (
    seq INTEGER PRIMARY KEY,
    owner TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('event','note','memory')),
    target TEXT NOT NULL,
    principal TEXT NOT NULL,
    decision TEXT NOT NULL CHECK(decision IN ('delete','allow','deny')),
    at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS decisions_scope ON decisions(owner, principal, kind, target, seq);
  CREATE INDEX IF NOT EXISTS decisions_owner_seq ON decisions(owner,seq);
`;

export class Governance {
  private readonly storage: Storage;
  private readonly supported: boolean;
  private connection?: DatabaseSync;
  private fileIdentity?: { path: string; dev: number; ino: number };
  private highestSeen = 0;

  constructor(storage: Storage, supported: boolean) {
    this.storage = storage;
    this.supported = supported;
  }

  identity(): ArchiveIdentity | undefined {
    if (this.supported) return this.storage.db.prepare('SELECT archive_id,governance_path,governance_floor FROM archive_config').get() as ArchiveIdentity | undefined;
  }

  enable(path?: string): ArchiveIdentity {
    if (!this.storage.db.isTransaction) return this.storage.transaction(() => this.enable(path));
    const existing = this.identity();
    if (existing) {
      if (path !== undefined && (path === ':memory:' ? path : resolve(path)) !== existing.governance_path) {
        throw new Error('Catalog already uses a different governance journal');
      }
      return existing;
    }
    const target = path ?? (this.storage.path === ':memory:' ? ':memory:' : `${this.storage.path}.governance.sqlite`);
    const actual = target === ':memory:' ? target : resolve(target);
    if (actual === ':memory:' && this.storage.path !== ':memory:') throw new Error('Persistent catalogs require a durable governance journal');
    if (actual === this.storage.path && actual !== ':memory:') throw new Error('The governance journal must be independent of the Catalog');
    if (actual !== ':memory:') {
      try { closeSync(openSync(actual, 'wx', 0o600)); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    const journal = this.open(actual);
    if (journal.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get() &&
        !journal.prepare("SELECT 1 FROM sqlite_schema WHERE name='authority' AND type='table'").get()) {
      throw new Error('The governance path belongs to another database');
    }
    journal.exec(ddl);
    const authority = journal.prepare('SELECT id,origin FROM authority').get();
    if (authority && (authority.origin !== this.storage.path || Number(journal.prepare('SELECT count(*) AS n FROM decisions').get()?.n) !== 0)) {
      throw new Error('Governance authority already contains decisions for another catalog');
    }
    const archiveId = typeof authority?.id === 'string' ? authority.id : randomUUID();
    journal.prepare('INSERT OR IGNORE INTO authority(id,origin) VALUES (?,?)').run(archiveId, this.storage.path);
    if (actual !== ':memory:') syncDirectory(dirname(actual));
    this.storage.db.prepare('INSERT INTO archive_config(singleton,archive_id,governance_path) VALUES (1,?,?)').run(archiveId, actual);
    return { archive_id: archiveId, governance_path: actual, governance_floor: 0 };
  }

  scope(owner: string, principal = owner): VisibilityScope {
    const identity = this.identity();
    if (!identity) return new VisibilityScope(owner, principal, []);
    const journal = this.checked(identity);
    const rows = journal.prepare(`
      SELECT kind,target,principal,decision FROM decisions
      WHERE owner = ? AND (principal = ? OR decision = 'delete') ORDER BY seq
    `).all(owner, principal) as unknown as RuleRow[];
    return new VisibilityScope(owner, principal, rows);
  }

  change(owner: string, kind: GovernedKind, id: string, at: number, principal?: string, allowed?: boolean): void {
    this.enable();
    this.storage.transaction(() => {
      const identity = this.identity()!;
      const result = this.checked(identity).prepare('INSERT INTO decisions(owner,kind,target,principal,decision,at) VALUES (?,?,?,?,?,?)')
        .run(owner, kind, id, principal ?? '', principal === undefined ? 'delete' : allowed ? 'allow' : 'deny', at);
      this.storage.db.prepare('UPDATE archive_config SET governance_floor=?').run(result.lastInsertRowid);
    });
  }

  watermark(): string {
    const identity = this.identity();
    return identity ? verifyGovernanceJournal(this.checked(identity), identity.archive_id, '0') : '0';
  }

  generation(): number {
    const identity = this.identity();
    if (!identity) return 0;
    this.checked(identity);
    return this.highestSeen;
  }

  ownerGeneration(owner: string): string {
    const identity = this.identity();
    if (!identity) return '0';
    return String(this.checked(identity).prepare('SELECT CAST(COALESCE(MAX(seq),0) AS TEXT) AS seq FROM decisions WHERE owner=?')
      .get(owner)!.seq);
  }

  deniedAfter(owner: string, principal: string, kind: GovernedKind, target: string, epoch: string): boolean {
    const identity = this.identity();
    if (!identity) return false;
    return !!this.checked(identity).prepare(`
      SELECT 1 FROM decisions WHERE owner=? AND principal=? AND kind=? AND target=? AND seq>? AND decision='deny'
      UNION ALL
      SELECT 1 FROM decisions WHERE owner=? AND principal='' AND kind=? AND target=? AND seq>? AND decision='delete'
      LIMIT 1
    `).get(owner, principal, kind, target, BigInt(epoch), owner, kind, target, BigInt(epoch));
  }

  nextDecision(after: number): GovernanceDecision | undefined {
    const identity = this.identity();
    if (!identity) return undefined;
    return this.checked(identity).prepare('SELECT seq,owner,kind,target,principal,decision FROM decisions WHERE seq>? ORDER BY seq LIMIT 1')
      .get(after) as unknown as GovernanceDecision | undefined;
  }

  close(): void {
    this.connection?.close();
  }

  private checked(identity: ArchiveIdentity): DatabaseSync {
    const db = this.open(identity.governance_path);
    if (db.prepare('SELECT id FROM authority').get()?.id !== identity.archive_id) throw new Error('Governance authority does not match catalog');
    const head = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS hi FROM decisions').get()?.hi);
    if (head < Math.max(identity.governance_floor, this.highestSeen)) throw new Error('Governance journal is older than the last known decision');
    this.highestSeen = head;
    return db;
  }

  private open(path: string): DatabaseSync {
    if (path === ':memory:') return this.connection ??= new DatabaseSync(path);
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile()) throw new Error('Governance journal is unavailable');
    if (this.fileIdentity && this.fileIdentity.path === path && this.fileIdentity.ino === stat.ino && this.fileIdentity.dev === stat.dev) {
      return this.connection!;
    }
    this.connection?.close();
    this.connection = new DatabaseSync(path, { readOnly: this.storage.readOnly, timeout: 2_000 });
    if (!this.storage.readOnly) this.connection.exec('PRAGMA synchronous = FULL');
    this.fileIdentity = { path, dev: stat.dev, ino: stat.ino };
    return this.connection;
  }
}

export function verifyGovernanceJournal(journal: DatabaseSync, archiveId: string, minimum: string): string {
  if (journal.prepare('SELECT id FROM authority').get()?.id !== archiveId) throw new Error('Governance authority does not match backup');
  const row = journal.prepare('SELECT CAST(count(*) AS TEXT) AS n, CAST(COALESCE(MAX(seq),0) AS TEXT) AS hi FROM decisions').get();
  if (row?.n !== row?.hi || BigInt(String(row?.hi)) < BigInt(minimum)) throw new Error('Governance journal has a gap or is older than the backup');
  return String(row?.hi);
}
