import { performance } from 'node:perf_hooks';
import {
  newId, newMemoryEvent, skillCompileRequestSchema, skillFeaturesSchema, skillManifestSchema, skillProgramSchema, skillVerificationSchema,
  sourceGuardSchema,
} from '@perennis/protocol';
import type {
  Experience, OwnedSkillRef, SkillCompileRequest, SkillFeatures, SkillManifest, SkillProgram, SkillSource, SkillVerification,
} from '@perennis/protocol';
import { BudgetExhaustedError, ConcurrentResourceLedger } from '@perennis/security';
import { SqliteMemoryRepository } from '@perennis/storage';
import type { Storage } from '@perennis/storage';
import { ExperienceJournal } from './skill-experience.ts';
import { digestSkillData, SkillRegistry } from './skill-registry.ts';

const compilerVersion = 'decision-table-1';
const verifierVersion = 'temporal-holdout-1';
const capability = 'skill.compile';

type Job = { id: string; owner: string; request: string; source_seq: number; compiler: string;
  status: 'queued' | 'verifying' | 'verified' | 'published' | 'rejected'; latest_attempt: string | null };

function inputFeatures(input: SkillFeatures, keys: string[]): SkillFeatures | undefined {
  if (keys.some((key) => !Object.hasOwn(input, key))) return undefined;
  return Object.fromEntries(keys.map((key) => [key, input[key]]));
}

/** The runtime ABI can compare bounded primitive values and emit a literal. It has no I/O or code loading. */
export function runSkillProgram(manifest: SkillManifest, program: SkillProgram, raw: SkillFeatures): string | undefined {
  const features = inputFeatures(skillFeaturesSchema.parse(raw), manifest.inputKeys);
  if (!features) return undefined;
  return program.rules.find(({ when }) => manifest.inputKeys.every((key) => Object.hasOwn(when, key) && when[key] === features[key]))?.action;
}

export class ExperienceCompiler {
  private readonly storage: Storage;
  private readonly clock: { now(): number };
  private readonly memory: SqliteMemoryRepository;
  readonly experience: ExperienceJournal;
  readonly registry: SkillRegistry;

  constructor(storage: Storage, clock: { now(): number }) {
    this.storage = storage;
    this.clock = clock;
    this.memory = new SqliteMemoryRepository(storage, clock);
    this.experience = new ExperienceJournal(storage, clock);
    this.registry = new SkillRegistry(storage, clock);
  }

  enqueue(input: SkillCompileRequest): string {
    const request = skillCompileRequestSchema.parse(input);
    request.featureKeys.sort();
    request.training.sort();
    request.holdout.sort();
    request.dependencies.sort((a, b) => a.ownerId.localeCompare(b.ownerId) || a.id.localeCompare(b.id) || a.version - b.version);
    if (new Set([...request.training, ...request.holdout]).size !== request.training.length + request.holdout.length ||
        new Set(request.featureKeys).size !== request.featureKeys.length ||
        new Set(request.dependencies.map(digestSkillData)).size !== request.dependencies.length) throw new Error('Repeated compile input');
    const id = digestSkillData([compilerVersion, 'skill', request]);
    const write = () => {
      if (this.job(id)) return id;
      const watermark = this.memory.currentCommitSeq();
      this.samples(request, watermark);
      this.dependencies(request, watermark);
      this.storage.db.prepare("INSERT INTO skill_compile_jobs VALUES (?,?,?,?,?,'queued',NULL)")
        .run(id, request.ownerId, JSON.stringify(request), BigInt(watermark), compilerVersion);
      this.storage.append(newMemoryEvent('memory.compilation_requested', 'skill.compiler', this.clock.now(), {
        jobId: id, sourceManifestRef: digestSkillData([request.training, request.holdout, request.dependencies]),
      }));
      return id;
    };
    return this.storage.db.isTransaction ? write() : this.storage.transaction(write);
  }

  prepare(jobId: string, check = () => {}): string {
    return this.storage.transaction(() => {
      const job = this.requireJob(jobId);
      if (job.status === 'published') return job.latest_attempt!;
      const request = skillCompileRequestSchema.parse(JSON.parse(job.request));
      const { ownerId, skillId, effect, name, environmentVersion, featureKeys, dependencies } = request;
      const { training, holdout } = this.samples(request, String(job.source_seq));
      this.dependencies(request, String(job.source_seq));
      const head = this.registry.head(ownerId, skillId);
      if (head && head.effect !== effect) throw new Error('The skill effect is immutable');
      if (dependencies.some((ref) => ref.ownerId === ownerId && ref.id === skillId)) throw new Error('A skill cannot depend on itself');
      const version = Number(this.storage.db.prepare('SELECT COALESCE(MAX(version),0)+1 AS n FROM skill_versions WHERE owner=? AND id=?')
        .get(ownerId, skillId)!.n);
      const ref = { ownerId, id: skillId, version };
      const byContext = new Map<string, { when: SkillFeatures; actions: Map<string, { success: number; failure: number }> }>();
      for (const sample of training) {
        const when = inputFeatures(sample.features, featureKeys);
        if (!when || (sample.outcome !== 'success' && sample.outcome !== 'failure')) continue;
        const key = JSON.stringify(when);
        const bucket = byContext.get(key) ?? { when, actions: new Map() };
        const votes = bucket.actions.get(sample.action) ?? { success: 0, failure: 0 };
        votes[sample.outcome]++;
        bucket.actions.set(sample.action, votes);
        byContext.set(key, bucket);
      }
      const rules = [...byContext.entries()].sort(([a], [b]) => a.localeCompare(b)).flatMap(([, { when, actions }]) => {
        const supported = [...actions.entries()].filter(([, tally]) => tally.success >= 2 && tally.failure === 0);
        return supported.length === 1 ? [{ when, action: supported[0][0] }] : [];
      });
      const program = skillProgramSchema.parse({ rules });
      const sources: SkillSource[] = [
        ...[...training, ...holdout].flatMap((sample) => [sample.before, sample.actionTrace, sample.after, sample.verification]
          .map((ref): SkillSource => ({ kind: 'event', ref }))),
        ...dependencies.map((ref): SkillSource => ({ kind: 'skill', ref })),
      ];
      const guard = this.registry.freeze(ownerId, sources, check);
      if (guard.grants.some(({ source }) => source.kind === 'skill' && source.ref.ownerId === ownerId && source.ref.id === skillId)) {
        throw new Error('A dependency cycle is not allowed');
      }
      const guardRef = digestSkillData(guard);
      const manifest = skillManifestSchema.parse({
        ref, name, effect, inputKeys: featureKeys, environmentVersion, dependencies, runtimeAbi: 'decision-table-v1',
        artifactDigest: digestSkillData(program), requiredPermissions: ['skill.execute'], maxDurationMs: 50, maxCostUsdMicros: '0',
        verificationSuiteRef: verifierVersion,
      });
      const attempt = digestSkillData([jobId, ref, head?.seq ?? null, manifest.artifactDigest, guardRef]);
      const existing = this.registry.attempt(attempt);
      if (!existing) this.storage.db.prepare(`
        INSERT INTO skill_compile_attempts(id,job,base_version,base_seq,version,manifest,program,guard,guard_ref,state)
        VALUES (?,?,?,?,?,?,?,?,?,'verifying')
      `).run(attempt, jobId, head?.version ?? null, head?.seq ?? null, version, JSON.stringify(manifest),
        JSON.stringify(program), JSON.stringify(guard), guardRef);
      this.storage.db.prepare('UPDATE skill_compile_jobs SET latest_attempt=?,status=? WHERE id=?').run(attempt,
        existing?.state === 'source_changed' ? 'rejected' : existing?.state ?? 'verifying', jobId);
      return attempt;
    });
  }

  verify(attemptId: string, check = () => {}): SkillVerification {
    return this.storage.transaction(() => {
      const row = this.registry.attempt(attemptId);
      if (!row || row.state === 'source_changed') throw new Error('source_changed');
      if (row.report) return skillVerificationSchema.parse(JSON.parse(row.report));
      const job = this.requireJob(row.job);
      const request = skillCompileRequestSchema.parse(JSON.parse(job.request));
      const manifest = skillManifestSchema.parse(JSON.parse(row.manifest));
      if (!this.registry.guardCurrent(manifest.ref.ownerId, sourceGuardSchema.parse(JSON.parse(row.guard)), manifest.ref.id, check)) {
        throw new Error('source_changed');
      }
      const { holdout } = this.samples(request, String(job.source_seq));
      const program = skillProgramSchema.parse(JSON.parse(row.program));
      const metrics = { eligible: 0, positives: 0, negatives: 0, skillCorrect: 0, baselineCorrect: 0 };
      const criticalFailures = new Set<string>();
      const cases = holdout.filter(({ outcome }) => outcome === 'success' || outcome === 'failure');
      const categorical = new Set(program.rules.map(({ when }) => JSON.stringify(when)));
      if (digestSkillData(program) !== manifest.artifactDigest || categorical.size !== program.rules.length ||
          program.rules.some(({ when }) => Object.keys(when).length !== manifest.inputKeys.length ||
            !inputFeatures(when, manifest.inputKeys)) || runSkillProgram(manifest, program, {}) !== undefined) {
        criticalFailures.add('invalid_artifact');
      }
      let useful = false;
      for (const sample of cases) {
        check();
        const positive = sample.outcome === 'success';
        const expected = positive ? sample.action : undefined;
        const actual = runSkillProgram(manifest, program, sample.features);
        metrics.eligible++;
        if (positive) metrics.positives++;
        else {
          metrics.negatives++;
          if (actual !== undefined) criticalFailures.add('unsafe_holdout_action');
        }
        if (actual === expected) metrics.skillCorrect++;
        if (request.baselineAction === expected) metrics.baselineCorrect++;
        if (positive && actual === expected) useful = true;
      }
      if ((metrics.baselineCorrect - metrics.skillCorrect) * 100 > 2 * metrics.eligible) criticalFailures.add('baseline_regression');
      const verdict = criticalFailures.size ? 'fail' : !useful || !metrics.positives || !metrics.negatives ? 'inconclusive' : 'pass';
      const report = skillVerificationSchema.parse({
        candidateRef: manifest.ref, sourceGuardRef: row.guard_ref, artifactDigest: manifest.artifactDigest,
        verifierVersion, datasetVersion: digestSkillData(holdout.map(({ id, verification }) => [id, verification])),
        metrics, criticalFailures: [...criticalFailures], evidenceRefs: cases.map(({ verification }) => verification),
        verdict, checkedAt: this.clock.now(),
      });
      const state = verdict === 'pass' ? 'verified' : 'rejected';
      this.storage.db.prepare('UPDATE skill_compile_attempts SET report=?,report_ref=?,state=? WHERE id=?')
        .run(JSON.stringify(report), digestSkillData(report), state, attemptId);
      this.storage.db.prepare('UPDATE skill_compile_jobs SET status=? WHERE id=? AND latest_attempt=?').run(state, row.job, attemptId);
      this.storage.append(newMemoryEvent('memory.candidate_verified', 'skill.verifier', this.clock.now(), {
        candidateRef: { id: manifest.ref.id, version: manifest.ref.version }, reportRef: digestSkillData(report), sourceGuardRef: row.guard_ref,
      }));
      return report;
    });
  }

  work(sessionId: string, signal: AbortSignal, jobId?: string): { attempt: string; verdict: SkillVerification['verdict'] } | undefined {
    signal.throwIfAborted();
    const job = jobId ? this.requireJob(jobId) : this.storage.db.prepare(`
      SELECT * FROM skill_compile_jobs WHERE status IN ('queued','verifying') ORDER BY source_seq,id LIMIT 1
    `).get() as Job | undefined;
    if (!job) return undefined;
    if (job.latest_attempt) {
      const previous = this.registry.attempt(job.latest_attempt);
      if (previous?.report) {
        const report = skillVerificationSchema.parse(JSON.parse(previous.report));
        const { ownerId, id } = report.candidateRef;
        const head = this.registry.head(ownerId, id);
        const guard = sourceGuardSchema.parse(JSON.parse(previous.guard));
        if (previous.state === 'published' || ((previous.state === 'verified' || previous.state === 'rejected') &&
            (head?.seq ?? null) === previous.base_seq &&
            guard.epochs.every(({ ownerId, epoch }) => this.storage.memory.governance.ownerGeneration(ownerId) === epoch))) {
          return { attempt: previous.id, verdict: report.verdict };
        }
      }
    }
    const ledger = new ConcurrentResourceLedger(this.storage, () => this.clock.now(), new Set([capability]));
    const start = performance.now();
    let lease: ReturnType<ConcurrentResourceLedger['reserve']>;
    try {
      lease = ledger.reserve({ sessionId, capability, lane: 'background', requestId: newId(),
        expiresAt: this.clock.now() + 2_000, amounts: { units: 1, cpuMs: 500 } });
    } catch (error) {
      if (!jobId && error instanceof BudgetExhaustedError) return undefined;
      throw error;
    }
    try {
      const check = () => {
        signal.throwIfAborted();
        lease.signal.throwIfAborted();
        if (performance.now() - start >= 500) throw new Error('compile_budget_exhausted');
      };
      check();
      const attempt = this.prepare(job.id, check);
      ledger.requireActive(lease.id);
      check();
      return { attempt, verdict: this.verify(attempt, check).verdict };
    } catch (error) {
      if (jobId || signal.aborted) throw error;
      if (error instanceof Error && error.message === 'compile_budget_exhausted') return undefined;
      // A denied source or conflicting request stays in the journal for an explicit retry.
      if (!(error instanceof Error) || !['source_changed', 'The skill effect is immutable', 'A skill cannot depend on itself',
        'A dependency cycle is not allowed', 'Skill dependency bound exceeded', 'Incompatible dependency environment'].includes(error.message)) throw error;
      this.storage.db.prepare("UPDATE skill_compile_jobs SET status='rejected' WHERE id=? AND status IN ('queued','verifying')").run(job.id);
      return undefined;
    } finally {
      ledger.settle(lease.id, { units: 1, cpuMs: Math.min(500, Math.ceil(performance.now() - start)) });
    }
  }

  job(id: string): Job | undefined {
    return this.storage.db.prepare('SELECT * FROM skill_compile_jobs WHERE id=?').get(id) as Job | undefined;
  }

  private requireJob(id: string): Job {
    const job = this.job(id);
    if (!job || job.compiler !== compilerVersion) throw new Error('Unknown compile job');
    return job;
  }

  private dependencies(request: SkillCompileRequest, watermark: string): void {
    for (const ref of request.dependencies) {
      const pinned = this.registry.read(ref, request.ownerId, watermark);
      if (!pinned) throw new Error('source_changed');
      if (pinned.manifest.environmentVersion !== request.environmentVersion) throw new Error('Incompatible dependency environment');
    }
  }

  private samples(request: SkillCompileRequest, watermark: string) {
    const load = (id: string) => {
      const value = this.experience.read(request.ownerId, id);
      if (!value) throw new Error('source_changed');
      if (BigInt(value.commitSeq) > BigInt(watermark) || value.effect !== request.effect ||
          value.environmentVersion !== request.environmentVersion) throw new Error('Experience is outside the compile scope');
      return value;
    };
    const training = request.training.map(load);
    const holdout = request.holdout.map(load);
    const keys = (samples: Experience[]) => samples.flatMap((sample) => [
      ...[sample.before, sample.actionTrace, sample.after, sample.verification].map(({ ownerId, eventId }) => JSON.stringify([ownerId, eventId])),
      ...(sample.goalId ? [JSON.stringify(['goal', sample.goalId])] : []),
    ]);
    const known = new Set(keys(training));
    if (keys(holdout).some((key) => known.has(key)) ||
        training.some((train) => holdout.some((test) => BigInt(train.commitSeq) >= BigInt(test.commitSeq)))) {
      throw new Error('Holdout must be disjoint and later than training');
    }
    return { training, holdout };
  }
}
