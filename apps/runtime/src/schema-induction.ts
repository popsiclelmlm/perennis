import { newEvent, schemaInductionRequest } from '@perennis/protocol';
import type { EvidenceRef, Experience, ObjectRef, SchemaInductionRequest } from '@perennis/protocol';
import { experienceEvidence, posteriorConfidence, SqliteMemoryRepository } from '@perennis/storage';
import type { LearningGuard, Storage } from '@perennis/storage';
import { ContinuousLearning } from './continuous-learning.ts';
import type { LearningRow, Revalidation } from './continuous-learning.ts';
import { digestSkillData, SkillRegistry } from './skill-registry.ts';

type Sample = { row: LearningRow; episode: Experience };
export interface InductionReport {
  status: 'pass' | 'disputed' | 'insufficient';
  knownThrough: string;
  trainUntil: number;
  clusterId: string;
  effect: string;
  environment: string;
  action?: string;
  training: number;
  heldOut: number;
  support: number;
  failures: number;
  alternativeFailures: number;
  heldOutSupport: number;
  heldOutFailures: number;
  confidence: number;
  trainingManifest: string;
  holdoutManifest: string;
}

export class SchemaInduction {
  private readonly storage: Storage;
  private readonly clock: { now(): number };
  private readonly learning: ContinuousLearning;
  private readonly memory: SqliteMemoryRepository;
  private readonly registry: SkillRegistry;

  constructor(storage: Storage, clock: { now(): number }) {
    this.storage = storage;
    this.clock = clock;
    this.learning = new ContinuousLearning(storage, clock);
    this.memory = new SqliteMemoryRepository(storage, clock);
    this.registry = new SkillRegistry(storage, clock);
  }

  replay(input: SchemaInductionRequest): InductionReport {
    if (this.storage.db.isTransaction) return this.evaluate(input).report;
    this.storage.db.exec('BEGIN');
    try {
      const report = this.evaluate(input).report;
      this.storage.db.exec('COMMIT');
      return report;
    } catch (error) {
      if (this.storage.db.isTransaction) this.storage.db.exec('ROLLBACK');
      throw error;
    }
  }

  publish(input: SchemaInductionRequest, revalidationId?: string): {
    report: InductionReport; ref?: ObjectRef; commitSeq?: string;
  } {
    return this.storage.transaction(() => {
      const { db } = this.storage;
      const request = schemaInductionRequest.parse(input);
      const id = `schema:${request.clusterId}`;
      const task = revalidationId ? db.prepare("SELECT * FROM learning_revalidations WHERE id=? AND owner=? AND kind='schema'")
        .get(revalidationId, request.ownerId) as Revalidation | undefined : undefined;
      if (revalidationId && task?.target !== id) throw new Error('Schema revalidation unavailable');
      const { report, samples } = this.evaluate(request, task);
      if (report.status !== 'pass' || !report.action) return { report };
      if (db.prepare('SELECT 1 FROM learning_ingest WHERE owner=? AND cluster=? AND known_seq>? AND independent=1 LIMIT 1')
        .get(request.ownerId, request.clusterId, BigInt(report.knownThrough))) throw new Error('A historical replay cannot advance the current schema');
      const validFrom = Math.max(this.clock.now(), ...samples.map(({ row }) => row.observed_at));
      const snapshot = { validAt: validFrom, knownThroughCommitSeq: report.knownThrough };
      const currentSnapshot = { validAt: validFrom, knownThroughCommitSeq: this.memory.currentCommitSeq() };
      const current = db.prepare(`
        SELECT h.current_version AS version,v.commit_seq AS seq FROM memory_heads h
        JOIN memory_versions v ON v.owner_id=h.owner_id AND v.id=h.id AND v.version=h.current_version
        WHERE h.owner_id=? AND h.id=?
      `).get(request.ownerId, id) as { version: number; seq: number } | undefined;
      const deps = [...request.dependencies].sort((a, b) => a.id.localeCompare(b.id) || a.version - b.version);
      const ancestors = this.ancestors(request.ownerId, id, deps, report.environment, snapshot, currentSnapshot);
      const evidence = [...new Map(samples.flatMap(({ episode }) => experienceEvidence(episode)).map((ref) =>
        [JSON.stringify([ref.ownerId, ref.eventId]), ref])).values()];
      const frozen = this.registry.freeze(request.ownerId, evidence.map((ref) => ({ kind: 'event', ref })));
      const sourceGuard: LearningGuard = { evidence, epochs: Object.fromEntries(frozen.epochs.map(({ ownerId, epoch }) => [ownerId, epoch])) };
      const attempt = digestSkillData(['schema-v1', request.ownerId, request.clusterId, report.trainUntil,
        report.trainingManifest, report.holdoutManifest, deps, sourceGuard]);
      const published = db.prepare(`
        SELECT v.version,CAST(l.seq AS TEXT) AS seq,l.report FROM learning_schema_versions l JOIN memory_versions v ON v.commit_seq=l.seq
        WHERE l.attempt=?
      `).get(attempt);
      if (published) return { report: JSON.parse(String(published.report)), ref: { id, version: Number(published.version) }, commitSeq: String(published.seq) };
      if (task?.result) throw new Error('Schema revalidation already completed');
      if (task && JSON.parse(task.requested!).version !== current?.version) throw new Error('Schema revalidation head changed');
      const old = current && this.storage.memory.learning.assess(String(current.seq), request.ownerId, currentSnapshot);
      if (!task && old && old !== 'unavailable' && old.disputed) throw new Error('A disputed schema requires fresh revalidation');
      const ref = { id, version: (current?.version ?? 0) + 1 };
      const receipt = (kind: Experience['outcome']) => samples.find(({ episode }) => episode.outcome === kind)?.episode.verification;
      const citations = [receipt('success'), receipt('failure')].filter((value): value is EvidenceRef => !!value);
      const record = this.memory.appendRevision({
        ref, ownerId: request.ownerId, kind: 'schema', schemaVersion: 1, status: 'verified',
        title: report.effect,
        summary: `Environment ${report.environment}. In this observed feature group: ${report.action}. ${report.alternativeFailures} verified counterexamples for alternate actions.`,
        contentRef: `schema-report:${attempt}`, sourceRefs: deps, evidenceManifestRef: `schema-sources:${attempt}`,
        entityIds: [report.effect], domainIds: ['experience', report.effect], environmentVersion: report.environment,
        observedAt: validFrom, validFrom, accessPolicyId: 'owner', retentionPolicyId: 'history',
        confidence: report.confidence, confidenceMethod: 'beta-1-1-verified-traces', compilerVersion: 'schema-v1',
      }, current?.version ?? null, citations);
      db.prepare('INSERT INTO learning_schema_versions VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(BigInt(record.commitSeq), request.ownerId, request.clusterId, report.effect, report.environment, report.action,
          BigInt(report.knownThrough), report.trainUntil, JSON.stringify(report), JSON.stringify(sourceGuard), attempt);
      for (const parent of ancestors) db.prepare('INSERT INTO learning_schema_dependencies VALUES (?,?)').run(BigInt(record.commitSeq), parent);
      this.storage.append(newEvent('memory.schema_published', 'memory.learning', this.clock.now(), {
        ownerId: request.ownerId, ref, ...(task ? { revalidationId: task.id } : {}),
      }));
      if (task) db.prepare('UPDATE learning_revalidations SET result=? WHERE id=?').run(record.commitSeq, task.id);
      return { report, ref, commitSeq: record.commitSeq };
    });
  }

  private evaluate(input: SchemaInductionRequest, task?: Revalidation): { report: InductionReport; samples: Sample[] } {
    const request = schemaInductionRequest.parse(input);
    const generation = this.learning.readyGeneration();
    if (generation === undefined) throw new Error('Learning projection is catching up');
    const high = this.memory.currentCommitSeq();
    const knownThrough = request.knownThrough ?? high;
    if (BigInt(knownThrough) > BigInt(high)) throw new Error('Learning snapshot unavailable');
    const { db } = this.storage;
    const scope = db.prepare('SELECT effect,environment FROM learning_clusters WHERE generation=? AND owner=? AND cluster=?')
      .get(generation, request.ownerId, request.clusterId);
    if (!scope || !db.prepare(`
      SELECT 1 FROM learning_members WHERE generation=? AND owner=? AND cluster=? AND known_seq<=? LIMIT 1
    `).get(generation, request.ownerId, request.clusterId, BigInt(knownThrough))) throw new Error('Learning cluster unavailable at this snapshot');
    const triggerAt = task ? Number(db.prepare('SELECT timestamp FROM events WHERE seq=?').get(task.trigger_seq)!.timestamp)
      : Number.MIN_SAFE_INTEGER;
    const byTime = (phase: 'training' | 'holdout', limit: number) => {
      const training = phase === 'training';
      const rows = db.prepare(`
        SELECT i.* FROM learning_members m JOIN learning_ingest i ON i.entry=m.entry
        WHERE m.generation=? AND m.owner=? AND m.cluster=? AND m.known_seq<=? AND m.known_seq>?
          AND m.observed_at${training ? '<' : '>='}? AND m.observed_at>=?
          AND m.category IN ('representative','failure')
        ORDER BY m.observed_at ${training ? 'DESC' : 'ASC'},m.known_seq ${training ? 'DESC' : 'ASC'}
        LIMIT ?
      `).all(generation, request.ownerId, request.clusterId, BigInt(knownThrough), task?.trigger_seq ?? 0, request.trainUntil,
        triggerAt, limit) as LearningRow[];
      return rows.flatMap((row) => {
        const episode = this.learning.experiences.read(row.owner, row.experience);
        if (!episode) return [];
        if (task) {
          const start = this.storage.readEvent(episode.before.eventId);
          if (!start || start.seq <= task.trigger_seq || start.timestamp < triggerAt) return [];
        }
        return [{ row, episode }];
      });
    };
    const distinct = (items: Sample[], seen: Set<string>) => items.filter(({ episode }) => {
      const ids = [...new Set(experienceEvidence(episode).map(({ ownerId, eventId }) => JSON.stringify([ownerId, eventId])))];
      if (episode.goalId) ids.push(JSON.stringify(['goal', episode.goalId]));
      if (ids.some((id) => seen.has(id))) return false;
      for (const id of ids) seen.add(id);
      return true;
    });
    const seen = new Set<string>();
    const training = distinct(byTime('training', 48), seen);
    const endTraining = training.reduce((max, { row }) => Math.max(max, row.known_seq), 0);
    const holdout = distinct(byTime('holdout', 24).filter(({ row, episode }) => {
      const origin = this.storage.readEvent(episode.before.eventId);
      return !!origin && origin.seq > endTraining && origin.timestamp >= request.trainUntil && row.known_seq > endTraining;
    }), seen);
    const successful = new Map<string, number>();
    for (const { episode } of training) {
      if (episode.outcome === 'success') successful.set(episode.action, (successful.get(episode.action) ?? 0) + 1);
    }
    const ranked = [...successful.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const action = ranked[0]?.[1] > (ranked[1]?.[1] ?? 0) ? ranked[0][0] : undefined;
    const matching = (items: Sample[], outcome: 'success' | 'failure') =>
      items.filter(({ episode }) => episode.action === action && episode.outcome === outcome).length;
    const heldOutSupport = matching(holdout, 'success');
    const heldOutFailures = matching(holdout, 'failure');
    const trainingSupport = matching(training, 'success');
    const failures = matching(training, 'failure') + heldOutFailures;
    const samples = [...training, ...holdout];
    const support = trainingSupport + heldOutSupport;
    const alternativeFailures = samples.filter(({ episode }) => episode.outcome === 'failure' && episode.action !== action).length;
    const otherFailure = action && db.prepare(`
      SELECT 1 FROM learning_ingest i JOIN learning_members m ON m.generation=? AND m.owner=i.owner AND m.cluster=i.cluster AND m.entry=i.entry
      WHERE i.owner=? AND i.cluster=? AND i.action=? AND i.outcome='failure' AND i.known_seq>? AND i.known_seq<=? LIMIT 1
    `).get(generation, request.ownerId, request.clusterId, action, task?.trigger_seq ?? 0, BigInt(knownThrough));
    const status = failures || otherFailure ? 'disputed' : training.length >= 10 && trainingSupport >= 2 && heldOutSupport >= 2 &&
      holdout.some(({ episode }) => episode.action !== action && episode.outcome === 'failure') ? 'pass' : 'insufficient';
    const manifest = (rows: Sample[]) => digestSkillData(rows.map(({ episode, row }) => [episode.id, row.known_seq, experienceEvidence(episode)]));
    const report: InductionReport = {
      status, knownThrough, trainUntil: request.trainUntil, clusterId: request.clusterId, effect: String(scope.effect),
      environment: String(scope.environment), action, training: training.length, heldOut: holdout.length,
      support, failures, alternativeFailures, heldOutSupport, heldOutFailures,
      confidence: posteriorConfidence(support, failures), trainingManifest: manifest(training), holdoutManifest: manifest(holdout),
    };
    if (this.storage.memory.governance.generation() !== generation) throw new Error('Learning sources changed during replay');
    return { report, samples };
  }

  private ancestors(owner: string, id: string, dependencies: ObjectRef[], environment: string,
    snapshot: { validAt: number; knownThroughCommitSeq: string },
    current: typeof snapshot): Set<number> {
    const { db } = this.storage;
    const ancestors = new Set<number>();
    for (const ref of dependencies) {
      const row = db.prepare(`
        SELECT l.seq,l.environment,json_extract(v.revision,'$.validFrom') AS validFrom
        FROM learning_schema_versions l JOIN memory_versions v ON v.commit_seq=l.seq
        WHERE l.owner=? AND v.id=? AND v.version=?
      `).get(owner, ref.id, ref.version);
      if (!row || row.environment !== environment || ref.id === id || Number(row.validFrom) > snapshot.validAt) {
        throw new Error('Incompatible schema dependency');
      }
      const seq = Number(row.seq);
      if (BigInt(seq) > BigInt(snapshot.knownThroughCommitSeq)) throw new Error('Schema dependency unavailable');
      const assessed = this.storage.memory.learning.assess(String(seq), owner, current);
      if (!assessed || assessed === 'unavailable' || assessed.disputed) throw new Error('Schema dependency unavailable');
      ancestors.add(seq);
      for (const parent of db.prepare(`
        SELECT d.ancestor,v.id FROM learning_schema_dependencies d JOIN memory_versions v ON v.commit_seq=d.ancestor WHERE d.child=?
      `).all(seq)) {
        if (parent.id === id) throw new Error('Schema dependency cycle');
        ancestors.add(Number(parent.ancestor));
      }
    }
    if (ancestors.size > 32) throw new Error('Schema dependency bound exceeded');
    return ancestors;
  }
}
