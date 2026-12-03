import { createHash } from 'node:crypto';
import {
  commitSeqSchema, newEvent, newMemoryEvent, ownedSkillRefSchema, skillIdSchema, skillManifestSchema, skillProgramSchema,
  skillVerificationSchema, sourceGuardSchema,
} from '@perennis/protocol';
import type { OwnedSkillRef, SkillManifest, SkillProgram, SkillSource, SkillVerification, SourceGuard } from '@perennis/protocol';
import { SqliteMemoryRepository } from '@perennis/storage';
import type { Storage } from '@perennis/storage';

export function digestSkillData(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

type Grant = SourceGuard['grants'][number];
type Head = { version: number | null; seq: number; effect: string };
export type AttemptRow = {
  id: string; job: string; base_version: number | null; base_seq: number | null; version: number;
  manifest: string; program: string; guard: string; guard_ref: string; report: string | null; report_ref: string | null;
  state: 'verifying' | 'verified' | 'rejected' | 'source_changed' | 'published'; result_seq: number | null;
};
export interface PublishedSkill { manifest: SkillManifest; program: SkillProgram; report: SkillVerification; commitSeq: string }
export type Publication =
  | { status: 'published'; ref: OwnedSkillRef; commitSeq: string; active: boolean }
  | { status: 'source_changed' | 'head_conflict' | 'verification_required' };

function parts(ref: OwnedSkillRef): [string, string, number] { return [ref.ownerId, ref.id, ref.version]; }
function sourceKey(source: SkillSource): string {
  return JSON.stringify(source.kind === 'event'
    ? ['event', source.ref.ownerId, source.ref.eventId, source.ref.sha256] : ['skill', ...parts(source.ref)]);
}
function sortedUnique<T>(items: readonly T[], key: (item: T) => string): T[] {
  return [...new Map(items.map((value) => [key(value), value]))].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, value]) => value);
}

export class SkillRegistry {
  private readonly storage: Storage;
  private readonly clock: { now(): number };
  private readonly memory: SqliteMemoryRepository;
  readonly supported: boolean;

  constructor(storage: Storage, clock: { now(): number }) {
    this.storage = storage;
    this.clock = clock;
    this.memory = new SqliteMemoryRepository(storage, clock);
    this.supported = !!storage.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='skill_versions'").get();
  }

  freeze(ownerId: string, inputs: readonly SkillSource[], check = () => {}): SourceGuard {
    const direct = sortedUnique(inputs, sourceKey);
    const grants: Grant[] = direct.map((source) => ({ principal: ownerId, source }));
    const epochs = new Set<string>([ownerId]);
    let dependencyDepth = 0;
    for (const source of direct) {
      check();
      if (source.kind !== 'skill') continue;
      const dependency = this.available(source.ref, ownerId);
      if (!dependency) throw new Error('source_changed');
      const guard = sourceGuardSchema.parse(JSON.parse(dependency.guard));
      dependencyDepth = Math.max(dependencyDepth, guard.dependencyDepth + 1);
      grants.push(...guard.grants);
      for (const { source: underlying } of guard.grants) grants.push({ principal: ownerId, source: underlying });
    }
    const distinct = sortedUnique(grants, ({ principal, source }) => JSON.stringify([principal, sourceKey(source)]));
    if (dependencyDepth > 6 || distinct.length > 512 || direct.length > 384) throw new Error('Skill dependency bound exceeded');
    for (const grant of distinct) {
      check();
      epochs.add(grant.source.ref.ownerId);
      if (!this.granted(grant, true)) throw new Error('source_changed');
    }
    if (epochs.size > 32) throw new Error('Skill dependency bound exceeded');
    return sourceGuardSchema.parse({
      dependencyDepth, direct, grants: distinct,
      epochs: [...epochs].sort().map((ownerId) => ({ ownerId, epoch: this.storage.memory.governance.ownerGeneration(ownerId) })),
    });
  }

  guardCurrent(ownerId: string, guard: SourceGuard, skillId: string, check = () => {}): boolean {
    return this.storage.memory.allows('memory', skillId, ownerId) &&
      guard.epochs.every(({ ownerId, epoch }) => this.storage.memory.governance.ownerGeneration(ownerId) === epoch) &&
      guard.grants.every((grant) => {
        check();
        return this.granted(grant, true);
      });
  }

  head(ownerId: string, id: string): Head | undefined {
    return this.storage.db.prepare('SELECT version,seq,effect FROM skill_heads WHERE owner=? AND id=?')
      .get(ownerId, id) as Head | undefined;
  }

  read(input: OwnedSkillRef, principal = input.ownerId, knownThrough?: string): PublishedSkill | undefined {
    if (!this.supported) return undefined;
    const ref = ownedSkillRefSchema.parse(input);
    const row = this.available(ref, principal);
    if (!row || (knownThrough !== undefined && BigInt(row.seq) > BigInt(commitSeqSchema.parse(knownThrough)))) return undefined;
    const manifest = skillManifestSchema.parse(JSON.parse(row.manifest));
    const program = skillProgramSchema.parse(JSON.parse(row.program));
    const report = skillVerificationSchema.parse(JSON.parse(row.report));
    if (digestSkillData(parts(manifest.ref)) !== digestSkillData(parts(ref)) ||
        digestSkillData(parts(report.candidateRef)) !== digestSkillData(parts(ref)) ||
        report.sourceGuardRef !== row.guard_ref || digestSkillData(program) !== manifest.artifactDigest ||
        digestSkillData(report) !== row.report_ref || report.artifactDigest !== manifest.artifactDigest ||
        report.verdict !== 'pass') return undefined;
    return { manifest, program, report, commitSeq: String(row.seq) };
  }

  active(ownerId: string, id: string, principal = ownerId, knownThrough?: string): PublishedSkill | undefined {
    if (!this.supported) return undefined;
    const head = knownThrough === undefined ? this.head(ownerId, id) : this.storage.db.prepare(`
      SELECT version FROM skill_head_history WHERE owner=? AND id=? AND seq<=? ORDER BY seq DESC LIMIT 1
    `).get(ownerId, id, BigInt(commitSeqSchema.parse(knownThrough)));
    if (typeof head?.version !== 'number') return undefined;
    return this.read({ ownerId, id, version: head.version }, principal, knownThrough);
  }

  search(ownerId: string, effect: string, environment: string, principal = ownerId): SkillManifest[] {
    if (!this.supported) return [];
    const rows = this.storage.db.prepare(`
      SELECT id,version FROM skill_heads WHERE owner=? AND effect=? AND version IS NOT NULL ORDER BY id LIMIT 50
    `).all(ownerId, skillIdSchema.parse(effect)) as { id: string; version: number }[];
    return rows.flatMap(({ id, version }) => {
      const manifest = this.read({ ownerId, id, version }, principal)?.manifest;
      return manifest?.environmentVersion === environment ? [manifest] : [];
    }).slice(0, 5);
  }

  publish(attemptId: string): Publication {
    return this.storage.transaction(() => {
      const { db } = this.storage;
      const row = this.attempt(attemptId);
      if (!row) return { status: 'verification_required' };
      const manifest = skillManifestSchema.parse(JSON.parse(row.manifest));
      const { ref } = manifest;
      if (row.state === 'published') return { status: 'published', ref, commitSeq: String(row.result_seq),
        active: this.head(ref.ownerId, ref.id)?.version === ref.version && !!this.available(ref, ref.ownerId) };
      if (row.state === 'source_changed') return { status: 'source_changed' };
      if (row.state !== 'verified' || !row.report) return { status: 'verification_required' };
      const guard = sourceGuardSchema.parse(JSON.parse(row.guard));
      if (!this.guardCurrent(ref.ownerId, guard, ref.id)) {
        db.prepare("UPDATE skill_compile_attempts SET state='source_changed' WHERE id=?").run(attemptId);
        db.prepare("UPDATE skill_compile_jobs SET status='rejected' WHERE id=? AND latest_attempt=?").run(row.job, attemptId);
        return { status: 'source_changed' };
      }
      const report = skillVerificationSchema.parse(JSON.parse(row.report));
      const program = skillProgramSchema.parse(JSON.parse(row.program));
      if (digestSkillData(guard) !== row.guard_ref || digestSkillData(report) !== row.report_ref ||
          digestSkillData(program) !== manifest.artifactDigest || report.artifactDigest !== manifest.artifactDigest ||
          report.sourceGuardRef !== row.guard_ref || digestSkillData(report.candidateRef) !== digestSkillData(ref) ||
          report.verdict !== 'pass' || report.criticalFailures.length) return { status: 'verification_required' };
      const head = this.head(ref.ownerId, ref.id);
      const revalidation = db.prepare("SELECT requested FROM learning_revalidations WHERE kind='skill' AND result=? LIMIT 1")
        .get(row.job);
      if (revalidation && JSON.parse(String(revalidation.requested)).baseHeadSeq !== (head?.seq ?? null)) {
        return { status: 'head_conflict' };
      }
      if ((head?.version ?? null) !== row.base_version || (head?.seq ?? null) !== row.base_seq ||
          (head && head.effect !== manifest.effect) || db.prepare('SELECT 1 FROM skill_versions WHERE owner=? AND id=? AND version=?')
            .get(...parts(ref))) return { status: 'head_conflict' };
      const seq = this.storage.append(newMemoryEvent('memory.artifact_published', 'skill.registry', this.clock.now(), {
        ref: { id: ref.id, version: ref.version }, ...(head?.version ? { previousVersion: head.version } : {}),
      }));
      db.prepare("INSERT INTO skill_versions VALUES (?,?,?,?,?,?,?,'approved')")
        .run(...parts(ref), manifest.effect, manifest.environmentVersion, attemptId, seq);
      const edge = db.prepare('INSERT INTO skill_source_edges VALUES (?,?,?,?,?,?,?)');
      for (const source of guard.direct) {
        edge.run(...parts(ref), source.ref.ownerId, source.kind,
          source.kind === 'skill' ? source.ref.id : source.ref.eventId, source.kind === 'skill' ? source.ref.version : 0);
      }
      const epoch = db.prepare('INSERT INTO skill_source_epochs VALUES (?,?,?,?,?,?)');
      for (const item of guard.epochs) epoch.run(...parts(ref), item.ownerId, BigInt(item.epoch), seq);
      this.updateHead(ref.ownerId, ref.id, manifest.effect, ref.version, seq);
      db.prepare("UPDATE skill_compile_attempts SET state='published',result_seq=? WHERE id=?").run(seq, attemptId);
      db.prepare("UPDATE skill_compile_jobs SET status='published' WHERE id=?").run(row.job);
      return { status: 'published', ref, commitSeq: String(seq), active: true };
    });
  }

  rollback(ownerId: string, id: string, expectedVersion: number, toVersion?: number): PublishedSkill | undefined {
    return this.storage.transaction(() => {
      const head = this.head(ownerId, id);
      if (head?.version !== expectedVersion) throw new Error('head_conflict');
      const old = this.storage.db.prepare('SELECT environment FROM skill_versions WHERE owner=? AND id=? AND version=?')
        .get(ownerId, id, expectedVersion);
      const target = toVersion === undefined ? this.previous(ownerId, id, expectedVersion, String(old?.environment))
        : this.read({ ownerId, id, version: toVersion });
      if (toVersion !== undefined && (!target || toVersion >= expectedVersion ||
          target.manifest.environmentVersion !== old?.environment)) throw new Error('Rollback target unavailable');
      this.deprecate({ ownerId, id, version: expectedVersion }, target, 'operator_rollback');
      return target;
    });
  }

  previous(ownerId: string, id: string, version: number, environment: string): PublishedSkill | undefined {
    const rows = this.storage.db.prepare(`
      SELECT version FROM skill_versions WHERE owner=? AND id=? AND version<? AND environment=? AND state='approved'
      ORDER BY version DESC LIMIT 16
    `).all(ownerId, id, version, environment) as { version: number }[];
    for (const row of rows) {
      const prior = this.read({ ownerId, id, version: row.version });
      if (prior) return prior;
    }
  }

  /** Must run in the transaction that records the independent drift decision. */
  deprecate(ref: OwnedSkillRef, target: PublishedSkill | undefined, reason: 'operator_rollback' | 'drift'): void {
    if (!this.storage.db.isTransaction) throw new Error('Deprecation requires the Catalog transaction');
    this.storage.db.prepare("UPDATE skill_versions SET state='deprecated' WHERE owner=? AND id=? AND version=? AND state='approved'")
      .run(...parts(ref));
    const head = this.head(ref.ownerId, ref.id);
    if (head?.version === ref.version) this.changeHead(ref, head, target?.manifest.ref.version ?? null, reason);
  }

  /** Scan the durable journal in order. The pinned transitive closure makes a leaf change reach every dependent. */
  propagate(limit = 32): number {
    if (!this.supported) return 0;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128) throw new RangeError('Invalid propagation batch size');
    const { db } = this.storage;
    return this.storage.transaction(() => {
      const cursor = db.prepare('SELECT decision_seq,after_publish_seq FROM skill_revocation_cursor WHERE singleton=1')
        .get() as { decision_seq: number; after_publish_seq: number };
      const decision = this.storage.memory.governance.nextDecision(cursor.decision_seq);
      if (!decision) return 0;
      const rows = db.prepare(`
        SELECT p.owner AS ownerId,p.id,p.version,p.published_seq,a.guard
        FROM skill_source_epochs p JOIN skill_versions v ON v.owner=p.owner AND v.id=p.id AND v.version=p.version
        JOIN skill_compile_attempts a ON a.id=v.attempt
        WHERE p.source_owner=? AND p.published_seq>? AND p.epoch<? AND v.state='approved'
        ORDER BY p.published_seq LIMIT ?
      `).all(decision.owner, cursor.after_publish_seq, decision.seq, limit) as (OwnedSkillRef & {
        published_seq: number; guard: string;
      })[];
      for (const { published_seq: _seq, guard: encoded, ...ref } of rows) {
        const guard = sourceGuardSchema.parse(JSON.parse(encoded));
        const denies = (principal: string) => decision.decision === 'delete' ||
          (decision.decision === 'deny' && decision.principal === principal);
        const affected = (decision.kind === 'memory' && decision.owner === ref.ownerId && decision.target === ref.id && denies(ref.ownerId)) ||
          guard.grants.some(({ principal, source }) => source.ref.ownerId === decision.owner && denies(principal) &&
            (source.kind === 'event' ? decision.kind === 'event' && source.ref.eventId === decision.target
              : decision.kind === 'memory' && source.ref.id === decision.target));
        if (affected) {
          db.prepare("UPDATE skill_versions SET state='revoked' WHERE owner=? AND id=? AND version=?").run(...parts(ref));
          const head = this.head(ref.ownerId, ref.id);
          if (head?.version === ref.version) this.changeHead(ref, head, null, 'source_revoked');
        } else db.prepare('UPDATE skill_source_epochs SET epoch=? WHERE owner=? AND id=? AND version=? AND source_owner=?')
          .run(decision.seq, ...parts(ref), decision.owner);
      }
      db.prepare('UPDATE skill_revocation_cursor SET decision_seq=?,after_publish_seq=? WHERE singleton=1').run(
        rows.length < limit ? decision.seq : cursor.decision_seq, rows.length < limit ? 0 : rows.at(-1)!.published_seq);
      return rows.length + Number(rows.length < limit);
    });
  }

  attempt(id: string): AttemptRow | undefined {
    return this.storage.db.prepare('SELECT * FROM skill_compile_attempts WHERE id=?').get(id) as AttemptRow | undefined;
  }

  private available(ref: OwnedSkillRef, principal: string): (AttemptRow & { seq: number; report: string }) | undefined {
    const { db } = this.storage;
    const row = db.prepare(`
      SELECT a.*,v.seq FROM skill_versions v JOIN skill_compile_attempts a ON a.id=v.attempt
      WHERE v.owner=? AND v.id=? AND v.version=? AND v.state='approved'
    `).get(...parts(ref)) as (AttemptRow & { seq: number; report: string }) | undefined;
    if (!row || !this.storage.memory.allows('memory', ref.id, ref.ownerId, principal)) return undefined;
    const guard = sourceGuardSchema.parse(JSON.parse(row.guard));
    const owners = db.prepare('SELECT source_owner,CAST(epoch AS TEXT) AS epoch FROM skill_source_epochs WHERE owner=? AND id=? AND version=?')
      .all(...parts(ref)) as { source_owner: string; epoch: string }[];
    if (owners.length !== guard.epochs.length || digestSkillData(guard) !== row.guard_ref ||
        owners.some(({ source_owner, epoch }) => this.storage.memory.governance.ownerGeneration(source_owner) !== epoch) ||
        guard.grants.some((grant) => !this.granted(grant, false) ||
          (principal !== ref.ownerId && !this.granted({ ...grant, principal }, false)))) return undefined;
    return row;
  }

  private granted({ principal, source }: Grant, verifyDigest: boolean): boolean {
    const { ref } = source;
    if (source.kind === 'skill') {
      const input = source.ref;
      if (!this.storage.memory.allows('memory', input.id, input.ownerId, principal)) return false;
      return !!this.storage.db.prepare("SELECT 1 FROM skill_versions WHERE owner=? AND id=? AND version=? AND state='approved'")
        .get(...parts(input));
    }
    const evidence = source.ref;
    if (!this.storage.memory.allows('event', evidence.eventId, ref.ownerId, principal)) return false;
    if (!verifyDigest) return !!this.storage.readEvent(evidence.eventId);
    if (ref.ownerId === this.storage.readRuntime()?.identity_id) {
      return this.memory.readLegacyEvent(ref.ownerId, evidence.eventId)?.evidence.sha256 === evidence.sha256;
    }
    return !!this.storage.memory.readEvidence(evidence, principal);
  }

  private changeHead(ref: OwnedSkillRef, head: Head, version: number | null, reason: string): void {
    const seq = this.storage.append(newEvent('skill.head_changed', 'skill.registry', this.clock.now(), {
      ownerId: ref.ownerId, skillId: ref.id, previousVersion: ref.version, version, reason,
    }));
    this.updateHead(ref.ownerId, ref.id, head.effect, version, seq);
  }

  private updateHead(owner: string, id: string, effect: string, version: number | null, seq: number): void {
    const { db } = this.storage;
    db.prepare(`
      INSERT INTO skill_heads(owner,id,version,seq,effect) VALUES (?,?,?,?,?)
      ON CONFLICT(owner,id) DO UPDATE SET version=excluded.version,seq=excluded.seq
    `).run(owner, id, version, seq, effect);
    db.prepare('INSERT INTO skill_head_history VALUES (?,?,?,?)').run(owner, id, seq, version);
    this.storage.memory.enqueue(seq);
  }
}
