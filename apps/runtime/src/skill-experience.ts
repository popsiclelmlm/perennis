import { describeExperience, experienceSchema, newEvent } from '@perennis/protocol';
import type { EvidenceRef, Experience, ExperienceOutcome, LifeEvent, SkillFeatures } from '@perennis/protocol';
import { SqliteMemoryRepository } from '@perennis/storage';
import type { Storage } from '@perennis/storage';

function payload(event: LifeEvent) {
  return event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload) ? event.payload : {};
}

export class ExperienceJournal {
  private readonly storage: Storage;
  private readonly memory: SqliteMemoryRepository;
  private readonly clock: { now(): number };

  constructor(storage: Storage, clock: { now(): number }) {
    this.storage = storage;
    this.clock = clock;
    this.memory = new SqliteMemoryRepository(storage, clock);
  }

  read(owner: string, id: string): Experience | undefined {
    const result = this.stored(owner, id);
    if (result && [result.before, result.actionTrace, result.after, result.verification]
      .every(({ ownerId, eventId }) => this.storage.memory.allows('event', eventId, ownerId, owner))) return result;
  }

  private stored(owner: string, id: string): Experience | undefined {
    const row = this.storage.db.prepare('SELECT episode FROM skill_experiences WHERE owner=? AND id=?').get(owner, id);
    if (typeof row?.episode === 'string') return experienceSchema.parse(JSON.parse(row.episode));
  }

  /** An operator-configured verifier evaluates a fixed trace. Model tools cannot register verifiers. */
  captureTrial(input: {
    ownerId: string; beforeId: string; actionId: string; afterId: string; verificationId: string;
    effect: string; action: string; environmentVersion: string; features: SkillFeatures;
  }, verifier: {
    id: string; evaluate(trace: Readonly<{ before: LifeEvent; action: LifeEvent; after: LifeEvent; verification: LifeEvent }>): ExperienceOutcome;
  }): Experience {
    return this.atomic(() => {
      const { beforeId, actionId, afterId, verificationId, ...descriptor } = input;
      const primary = this.storage.readRuntime()?.identity_id;
      if (!primary) throw new Error('Runtime is not initialized');
      const [before, action, after, verification] = [beforeId, actionId, afterId, verificationId].map((id) => {
        const trace = this.memory.readLegacyEvent(primary, id);
        if (!trace || !this.storage.memory.allows('event', id, primary, input.ownerId)) throw new Error('Experience source unavailable');
        return trace;
      });
      if (!(BigInt(before.commitSeq) < BigInt(action.commitSeq) && BigInt(action.commitSeq) <= BigInt(after.commitSeq) &&
          BigInt(after.commitSeq) < BigInt(verification.commitSeq))) throw new Error('Invalid experience trace order');
      return this.persist({
        ...descriptor, id: verificationId, before: before.evidence, actionTrace: action.evidence, after: after.evidence,
        verification: verification.evidence, commitSeq: verification.commitSeq, verifierId: verifier.id,
        outcome: verifier.evaluate({ before: before.event, action: action.event, after: after.event, verification: verification.event }),
        resourceCost: { tokens: 0, usdMicros: '0', elapsedMs: Math.max(0, after.observedAt - before.observedAt) },
      });
    });
  }

  /** Replays existing autonomous completion and terminal failure receipts without inventing success labels. */
  captureGoal(terminalId: string, environmentVersion = 'runtime-v1'): Experience | undefined {
    return this.atomic(() => {
      const owner = this.storage.readRuntime()?.identity_id;
      if (!owner) return undefined;
      const terminal = this.memory.readLegacyEvent(owner, terminalId);
      if (!terminal || terminal.event.source !== 'autonomy') return undefined;
      const detail = payload(terminal.event);
      if (typeof detail.goalId !== 'string') return undefined;
      const goal = this.storage.db.prepare(`
        SELECT goal.capability,goal.status,goal.evidence_event_id,e.id AS observation
        FROM goals goal JOIN events e ON e.seq=goal.observation_seq WHERE goal.id=?
      `).get(detail.goalId);
      if (!goal || typeof goal.observation !== 'string' || typeof goal.capability !== 'string' ||
          terminal.event.correlationId !== goal.observation) return undefined;
      const before = this.memory.readLegacyEvent(owner, goal.observation, terminal.commitSeq);
      if (!before) return undefined;
      let outcome: ExperienceOutcome = 'unknown';
      let actionTrace: EvidenceRef = terminal.evidence;
      let after: EvidenceRef = terminal.evidence;
      if (terminal.event.type === 'experience.recorded' && detail.result === 'verified' && goal.status === 'completed' &&
          typeof detail.evidenceEventId === 'string' && detail.evidenceEventId === goal.evidence_event_id) {
        const action = this.memory.readLegacyEvent(owner, detail.evidenceEventId, terminal.commitSeq);
        const completion = terminal.event.causationId && this.memory.readLegacyEvent(owner, terminal.event.causationId, terminal.commitSeq);
        if (!action || !completion || action.event.type !== 'action.completed' || completion.event.type !== 'goal.completed' ||
            completion.event.source !== 'autonomy' || completion.event.causationId !== action.event.id ||
            payload(action.event).goalId !== detail.goalId || payload(action.event).tool !== goal.capability ||
            payload(completion.event).goalId !== detail.goalId || payload(completion.event).evidenceEventId !== action.event.id ||
            !(BigInt(before.commitSeq) < BigInt(action.commitSeq) && BigInt(action.commitSeq) < BigInt(completion.commitSeq) &&
              BigInt(completion.commitSeq) < BigInt(terminal.commitSeq))) return undefined;
        outcome = 'success';
        actionTrace = action.evidence;
        after = completion.evidence;
      } else if (terminal.event.type === 'goal.failed' && goal.status === 'failed') {
        const rejection = this.storage.db.prepare(`
          SELECT id FROM events WHERE type='action.failed' AND source='cognition'
            AND json_extract(payload,'$.observationId')=? AND seq>? AND seq<?
            AND json_extract(payload,'$.tool')=? AND json_extract(payload,'$.reason')='note_rejected'
          ORDER BY seq DESC LIMIT 1
        `).get(goal.observation, BigInt(before.commitSeq), BigInt(terminal.commitSeq), goal.capability);
        if (typeof rejection?.id === 'string') {
          const action = this.memory.readLegacyEvent(owner, rejection.id, terminal.commitSeq);
          if (!action) return undefined;
          outcome = 'failure';
          actionTrace = action.evidence;
        }
      } else return undefined;
      return this.persist({
        id: terminalId, ownerId: owner, goalId: detail.goalId, before: before.evidence, actionTrace, after,
        verification: terminal.evidence, commitSeq: terminal.commitSeq, action: goal.capability, effect: goal.capability,
        features: { observationSource: before.event.source }, environmentVersion, outcome, verifierId: 'runtime-goal-v1',
        resourceCost: { tokens: 0, usdMicros: '0', elapsedMs: Math.max(0, terminal.observedAt - before.observedAt) },
      });
    });
  }

  importRuntime(limit = 32): number {
    return this.atomic(() => {
      const { db } = this.storage;
      const previous = db.prepare('SELECT seq FROM skill_experience_cursor WHERE singleton=1').get()!.seq;
      const rows = db.prepare(`
        SELECT id,seq FROM events WHERE type IN ('experience.recorded','goal.failed') AND seq>? ORDER BY seq LIMIT ?
      `).all(previous, Math.max(1, Math.min(128, limit))) as { id: string; seq: number }[];
      for (const row of rows) this.captureGoal(row.id);
      if (rows.length) db.prepare('UPDATE skill_experience_cursor SET seq=? WHERE singleton=1').run(rows.at(-1)!.seq);
      return rows.length;
    });
  }

  private persist(input: Experience): Experience {
    const row = experienceSchema.parse(input);
    const existing = this.stored(row.ownerId, row.id);
    const encoded = JSON.stringify(row);
    if (existing) {
      if (JSON.stringify(existing) !== encoded) throw new Error('Experience is immutable');
      return existing;
    }
    this.storage.db.prepare('INSERT INTO skill_experiences VALUES (?,?,?,?)')
      .run(row.ownerId, row.id, BigInt(row.commitSeq), encoded);
    const observedAt = this.storage.readEvent(row.verification.eventId)!.timestamp;
    const known = this.storage.append(newEvent('memory.experience_available', 'memory.learning', this.clock.now(), { ownerId: row.ownerId }));
    const trace = row.actionTrace.eventId;
    const independent = !this.storage.db.prepare('SELECT 1 FROM learning_ingest WHERE owner=? AND trace=? AND independent=1')
      .get(row.ownerId, trace);
    this.storage.db.prepare(`
      INSERT INTO learning_ingest(owner,experience,known_seq,environment,effect,action,outcome,cluster,observed_at,trace,independent)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
    `).run(row.ownerId, row.id, known, row.environmentVersion, row.effect, row.action, row.outcome, describeExperience(row).id,
      observedAt, trace, Number(independent));
    return row;
  }

  private atomic<T>(work: () => T): T {
    return this.storage.db.isTransaction ? work() : this.storage.transaction(work);
  }
}
