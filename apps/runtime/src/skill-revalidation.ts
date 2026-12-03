import { learningRevalidationInput, newEvent, skillIdSchema, skillManifestSchema } from '@perennis/protocol';
import type { LearningRevalidationInput } from '@perennis/protocol';
import type { Storage } from '@perennis/storage';
import { ContinuousLearning } from './continuous-learning.ts';
import type { Revalidation } from './continuous-learning.ts';
import { ExperienceCompiler } from './skill-compiler.ts';
import { digestSkillData } from './skill-registry.ts';

type Plan = { version: number; origin?: string; baseHeadSeq?: number | null; samples?: string };

export class SkillRevalidation {
  private readonly storage: Storage;
  private readonly clock: { now(): number };
  private readonly compiler: ExperienceCompiler;
  private readonly learning: ContinuousLearning;

  constructor(storage: Storage, clock: { now(): number }) {
    this.storage = storage;
    this.clock = clock;
    this.compiler = new ExperienceCompiler(storage, clock);
    this.learning = new ContinuousLearning(storage, clock);
  }

  /** Keep the old environment's route live while a new, isolated skill family is verified. */
  requestEnvironment(owner: string, skill: string, targetEnvironment: string): string {
    return this.storage.transaction(() => {
      const active = this.compiler.registry.active(owner, skill);
      const target = skillIdSchema.parse(targetEnvironment);
      if (!active || active.manifest.environmentVersion === target) throw new Error('Environment transition unavailable');
      if (active.manifest.dependencies.length) throw new Error('Register compatible dependencies for the new environment first');
      const id = `env:${digestSkillData([owner, skill, target])}`;
      const version = active.manifest.ref.version;
      const tasks = this.storage.db.prepare(`
        SELECT id FROM learning_revalidations WHERE owner=? AND kind='skill' AND target=? AND environment=?
          AND json_extract(requested,'$.version')=? LIMIT 1
      `).get(owner, id, target, version);
      if (tasks) return String(tasks.id);
      const trigger = this.storage.append(newEvent('memory.environment_changed', 'memory.learning', this.clock.now(), {
        ownerId: owner, fromEnvironment: active.manifest.environmentVersion, environment: target,
      }));
      const job = this.learning.queue('skill', owner, id, target, trigger, version);
      this.storage.db.prepare('UPDATE learning_revalidations SET requested=? WHERE id=?')
        .run(JSON.stringify({ version, origin: skill }), job);
      return job;
    });
  }

  enqueue(owner: string, id: string, input: LearningRevalidationInput): string {
    const { training, holdout } = learningRevalidationInput.parse(input);
    const digest = digestSkillData([[...training].sort(), [...holdout].sort()]);
    return this.storage.transaction(() => {
      const { db } = this.storage;
      const plan = db.prepare("SELECT * FROM learning_revalidations WHERE id=? AND owner=? AND kind='skill'")
        .get(id, owner) as Revalidation | undefined;
      if (!plan) throw new Error('Skill revalidation unavailable');
      const request = JSON.parse(plan.requested!) as Plan;
      if (plan.result) {
        if (request.samples !== digest) throw new Error('Skill revalidation already bound to a dataset');
        return plan.result;
      }
      const ownerVersion = db.prepare(`
        SELECT a.manifest FROM skill_versions v JOIN skill_compile_attempts a ON a.id=v.attempt
        WHERE v.owner=? AND v.id=? AND v.version=? AND v.state<>'revoked'
      `).get(owner, request.origin ?? plan.target, request.version);
      if (!ownerVersion) throw new Error('Revalidation origin unavailable');
      const manifest = skillManifestSchema.parse(JSON.parse(String(ownerVersion.manifest)));
      const trigger = this.storage.db.prepare('SELECT timestamp FROM events WHERE seq=?').get(plan.trigger_seq);
      for (const caseId of [...training, ...holdout]) {
        const sample = this.learning.experiences.read(owner, caseId);
        const entry = db.prepare('SELECT known_seq,observed_at FROM learning_ingest WHERE owner=? AND experience=? AND independent=1')
          .get(owner, caseId);
        const before = sample && this.storage.readEvent(sample.before.eventId);
        if (!sample || !entry || !before || before.seq <= plan.trigger_seq || Number(entry.known_seq) <= plan.trigger_seq ||
            before.timestamp < Number(trigger?.timestamp) || Number(entry.observed_at) < Number(trigger?.timestamp) ||
            sample.environmentVersion !== plan.environment || sample.effect !== manifest.effect) {
          throw new Error('Revalidation requires fresh evidence in the target environment');
        }
      }
      const expected = this.compiler.registry.head(owner, plan.target)?.seq ?? null;
      const nowActive = this.compiler.registry.active(owner, plan.target);
      const job = this.compiler.enqueue({
        ownerId: owner, skillId: plan.target, name: manifest.name, effect: manifest.effect, environmentVersion: plan.environment,
        featureKeys: manifest.inputKeys, dependencies: request.origin ? [] : manifest.dependencies, training, holdout,
        baselineAction: nowActive?.program.rules.length === 1 ? nowActive.program.rules[0].action : undefined,
      });
      db.prepare('UPDATE learning_revalidations SET result=?,requested=? WHERE id=?')
        .run(job, JSON.stringify({ ...request, baseHeadSeq: expected, samples: digest }), id);
      return job;
    });
  }
}
