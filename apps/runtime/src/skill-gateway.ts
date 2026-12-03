import { performance } from 'node:perf_hooks';
import { experienceOutcomeSchema, newEvent, newId, newMemoryEvent, skillFeaturesSchema, skillIdSchema } from '@perennis/protocol';
import type { ExperienceOutcome, LifeEvent, OwnedSkillRef, SkillFeatures } from '@perennis/protocol';
import { assertActionAllowed, BudgetExhaustedError, ConcurrentResourceLedger } from '@perennis/security';
import type { Storage } from '@perennis/storage';
import { runSkillProgram } from './skill-compiler.ts';
import { ExperienceJournal } from './skill-experience.ts';
import { digestSkillData, SkillRegistry } from './skill-registry.ts';

const capability = 'skill.execute';
type RunRow = { id: string; owner: string; skill: string; version: number; environment: string; bucket: string;
  action: string; features: string; before_seq: number; action_seq: number; outcome: ExperienceOutcome | null; verified_seq: number | null };
type Result = { status: 'executed'; runId: string; ref: OwnedSkillRef; action: string }
  | { status: 'fallback'; reason: 'unavailable' | 'not_applicable' | 'budget' | 'deadline' };

export class SkillGateway {
  private readonly storage: Storage;
  private readonly clock: { now(): number };
  private readonly registry: SkillRegistry;
  private readonly experience: ExperienceJournal;
  private readonly effects: ReadonlySet<string>;
  private readonly capabilities: ReadonlySet<string>;
  private readonly ledger: ConcurrentResourceLedger;

  constructor(storage: Storage, clock: { now(): number }, policy: { effects: ReadonlySet<string>; capabilities: ReadonlySet<string> }) {
    this.storage = storage;
    this.clock = clock;
    this.registry = new SkillRegistry(storage, clock);
    this.experience = new ExperienceJournal(storage, clock);
    this.effects = new Set(policy.effects);
    this.capabilities = new Set(policy.capabilities);
    this.ledger = new ConcurrentResourceLedger(storage, () => clock.now(), this.capabilities);
  }

  decide(input: { sessionId: string; skillId: string; effect: string; environmentVersion: string; features: SkillFeatures;
    expectedVersion?: number; signal?: AbortSignal }): Result {
    input.signal?.throwIfAborted();
    const id = skillIdSchema.parse(input.skillId);
    const features = skillFeaturesSchema.parse(input.features);
    return this.storage.transaction(() => {
      const state = this.storage.readRuntime();
      if (!state) throw new Error('Runtime is not initialized');
      assertActionAllowed(state, input.sessionId, this.clock.now(), capability, this.capabilities, input.expectedVersion);
      if (!this.effects.has(input.effect)) throw new Error('Skill effect is denied');
      const skill = this.registry.active(state.identity_id, id);
      if (skill?.manifest.effect !== input.effect || skill.manifest.environmentVersion !== input.environmentVersion) {
        return { status: 'fallback', reason: 'unavailable' };
      }
      const { manifest, program } = skill;
      let lease: ReturnType<ConcurrentResourceLedger['reserve']>;
      try {
        lease = this.ledger.reserve({ sessionId: input.sessionId, capability, lane: 'foreground', requestId: newId(),
          expiresAt: this.clock.now() + manifest.maxDurationMs + 1_000, amounts: { units: 1, cpuMs: manifest.maxDurationMs } },
        input.expectedVersion);
      } catch (error) {
        if (error instanceof BudgetExhaustedError) return { status: 'fallback', reason: 'budget' };
        throw error;
      }
      const started = performance.now();
      try {
        lease.signal.throwIfAborted();
        const action = runSkillProgram(manifest, program, features);
        if (performance.now() - started >= manifest.maxDurationMs) return { status: 'fallback', reason: 'deadline' };
        if (!action) return { status: 'fallback', reason: 'not_applicable' };
        this.ledger.requireActive(lease.id);
        input.signal?.throwIfAborted();
        const ref = manifest.ref;
        const runId = newId();
        const bucket = digestSkillData(manifest.inputKeys.map((key) => [key, features[key]]));
        const beforeSeq = this.storage.append(newEvent('skill.execution_requested', 'skill.gateway', this.clock.now(), {
          runId, ref, environment: input.environmentVersion, bucket,
        }));
        const actionSeq = this.storage.append(newEvent('skill.decision_recorded', 'skill.gateway', this.clock.now(), { runId, ref }));
        this.storage.db.prepare(`
          INSERT INTO skill_runs(id,owner,skill,version,environment,bucket,action,features,before_seq,action_seq)
          VALUES (?,?,?,?,?,?,?,?,?,?)
        `).run(runId, ref.ownerId, ref.id, ref.version, input.environmentVersion, bucket, action, JSON.stringify(features), beforeSeq, actionSeq);
        return { status: 'executed', runId, ref, action };
      } finally {
        this.ledger.settle(lease.id, { units: 1, cpuMs: Math.min(manifest.maxDurationMs, Math.ceil(performance.now() - started)) });
      }
    });
  }

  /** The effect-specific verifier is supplied by trusted host code and evaluates an independent outcome event. */
  verifyExecution(runId: string, receiptId: string, verifier: {
    id: string; evaluate(decision: string, receipt: LifeEvent): ExperienceOutcome;
  }): ExperienceOutcome {
    return this.storage.transaction(() => {
      const { db } = this.storage;
      const run = db.prepare('SELECT * FROM skill_runs WHERE id=?').get(runId) as RunRow | undefined;
      const receipt = this.storage.readEvent(receiptId);
      if (!run || !receipt || receipt.seq <= run.action_seq || receipt.source === 'skill.gateway' ||
          !receipt.payload || typeof receipt.payload !== 'object' || Array.isArray(receipt.payload) || receipt.payload.runId !== runId ||
          !this.storage.memory.allows('event', receiptId, run.owner) || !this.storage.memory.canDiscloseEvent(receipt)) {
        throw new Error('Independent skill outcome unavailable');
      }
      if (run.verified_seq !== null) {
        if (run.verified_seq !== receipt.seq) throw new Error('Skill outcome is immutable');
        return run.outcome!;
      }
      const existing = db.prepare('SELECT 1 FROM skill_runs WHERE verified_seq=?').get(receipt.seq);
      if (existing) throw new Error('Skill outcome is already bound to another run');
      const effect = String(db.prepare('SELECT effect FROM skill_versions WHERE owner=? AND id=? AND version=?')
        .get(run.owner, run.skill, run.version)!.effect);
      const before = String(db.prepare('SELECT id FROM events WHERE seq=?').get(run.before_seq)!.id);
      const action = String(db.prepare('SELECT id FROM events WHERE seq=?').get(run.action_seq)!.id);
      const outcome = experienceOutcomeSchema.parse(verifier.evaluate(run.action, receipt));
      this.experience.captureTrial({
        ownerId: run.owner, beforeId: before, actionId: action, afterId: action, verificationId: receiptId, effect,
        action: run.action, environmentVersion: run.environment, features: skillFeaturesSchema.parse(JSON.parse(run.features)),
      }, { id: verifier.id, evaluate: () => outcome });
      db.prepare('UPDATE skill_runs SET outcome=?,verified_seq=? WHERE id=?').run(outcome, receipt.seq, runId);
      this.storage.append(newMemoryEvent('skill.execution_verified', 'skill.verifier', this.clock.now(), {
        skillRef: { id: run.skill, version: run.version }, contextBucket: run.bucket, outcomeRef: receiptId,
      }));
      if (outcome === 'success' || outcome === 'failure') this.detectDrift(run);
      return outcome;
    });
  }

  private detectDrift(run: RunRow): void {
    const { db } = this.storage;
    const version = db.prepare('SELECT state FROM skill_versions WHERE owner=? AND id=? AND version=?')
      .get(run.owner, run.skill, run.version)?.state;
    if (version !== 'approved') return;
    const scope = this.storage.memory.governance.scope(run.owner);
    const window = (ordering: 'ASC' | 'DESC', limit: number) => (db.prepare(`
      SELECT r.outcome,r.verified_seq,e.id FROM skill_runs r JOIN events e ON e.seq=r.verified_seq
      WHERE r.owner=? AND r.skill=? AND r.version=? AND r.environment=? AND r.bucket=? AND r.outcome IN ('success','failure')
      ORDER BY r.verified_seq ${ordering} LIMIT ?
    `).all(run.owner, run.skill, run.version, run.environment, run.bucket, limit * 2) as
        { outcome: string; verified_seq: number; id: string }[]).filter(({ id }) => scope.allows('event', id)).slice(0, limit);
    const baseline = window('ASC', 12);
    const recent = window('DESC', 8);
    if (baseline.length !== 12 || recent.length !== 8 || baseline.at(-1)!.verified_seq >= recent.at(-1)!.verified_seq) return;
    const baselineSuccesses = baseline.filter(({ outcome }) => outcome === 'success').length;
    const recentSuccesses = recent.filter(({ outcome }) => outcome === 'success').length;
    const gap = baselineSuccesses / baseline.length - recentSuccesses / recent.length;
    if (baselineSuccesses < 9 || recentSuccesses > 4 || gap < 0.4) return;
    const pooled = (baselineSuccesses + recentSuccesses) / (baseline.length + recent.length);
    const z = gap / Math.sqrt(pooled * (1 - pooled) * (1 / baseline.length + 1 / recent.length));
    if (z < 1.96) return;
    const metrics = { baseline: baseline.length, baselineSuccesses, recent: recent.length, recentSuccesses, gap, z };
    const metricsRef = digestSkillData(metrics);
    const seq = this.storage.append(newMemoryEvent('skill.drift_detected', 'skill.monitor', this.clock.now(), {
      skillRef: { id: run.skill, version: run.version }, metricsRef,
    }));
    db.prepare('INSERT INTO skill_drift VALUES (?,?,?,?,?,?,?)')
      .run(run.owner, run.skill, run.version, run.environment, run.bucket, seq, JSON.stringify(metrics));
    const previous = this.registry.previous(run.owner, run.skill, run.version, run.environment);
    this.registry.deprecate({ ownerId: run.owner, id: run.skill, version: run.version }, previous, 'drift');
  }
}
