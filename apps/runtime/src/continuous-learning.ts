import { performance } from 'node:perf_hooks';
import { newEvent, newId, describeExperience } from '@perennis/protocol';
import type { Experience, ExperienceOutcome } from '@perennis/protocol';
import { posteriorConfidence } from '@perennis/storage';
import type { Storage } from '@perennis/storage';
import { BudgetExhaustedError, ConcurrentResourceLedger } from '@perennis/security';
import { ExperienceJournal } from './skill-experience.ts';
import { digestSkillData } from './skill-registry.ts';

export type LearningRow = { entry: number; owner: string; experience: string; known_seq: number; observed_at: number; cluster: string | null;
  independent: number };
export type Revalidation = { id: string; owner: string; kind: 'skill' | 'schema'; target: string;
  environment: string; trigger_seq: number; requested: string | null; result: string | null };
type Cluster = { descriptor: string; stats: string };
type Statistics = { count: number; outcomes: Record<ExperienceOutcome, number>; firstAt: number; lastAt: number;
  coordinates: Record<string, { mean: number; m2: number }> };
const reservoir = { representative: 32, failure: 16, boundary: 16 } as const;

export class ContinuousLearning {
  readonly storage: Storage;
  readonly clock: { now(): number };
  readonly experiences: ExperienceJournal;

  constructor(storage: Storage, clock: { now(): number }) {
    this.storage = storage;
    this.clock = clock;
    this.experiences = new ExperienceJournal(storage, clock);
  }

  process(limit = 32, check = () => {}): number {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128) throw new RangeError('Invalid learning batch size');
    return this.storage.transaction(() => {
      const { db } = this.storage;
      const generation = this.storage.memory.governance.generation();
      const checkpoint = this.checkpoint();
      const rows = db.prepare('SELECT * FROM learning_ingest WHERE entry>? ORDER BY entry LIMIT ?')
        .all(checkpoint.generation === generation ? checkpoint.entry : 0, limit) as LearningRow[];
      for (const row of rows) {
        check();
        const sample = row.independent && this.experiences.read(row.owner, row.experience);
        if (sample) this.accumulate(generation, row, sample);
      }
      const cursor = db.prepare('SELECT seq FROM learning_drift_checkpoint').get()!;
      const drift = db.prepare(`
        SELECT d.owner,d.id,d.version,d.environment,d.seq FROM skill_drift d WHERE d.seq>? ORDER BY d.seq LIMIT ?
      `).all(cursor.seq, limit) as { owner: string; id: string; version: number; environment: string; seq: number }[];
      for (const item of drift) {
        check();
        this.queue('skill', item.owner, item.id, item.environment, item.seq, item.version);
      }
      const propagated = this.propagateCounterexample(limit, check);
      if (drift.length) db.prepare('UPDATE learning_drift_checkpoint SET seq=?').run(drift.at(-1)!.seq);
      if (this.storage.memory.governance.generation() !== generation) throw new Error('Learning sources changed during batch');
      db.prepare('UPDATE learning_checkpoint SET generation=?,entry=?').run(generation,
        rows.at(-1)?.entry ?? (checkpoint.generation === generation ? checkpoint.entry : 0));
      const removedMembers = db.prepare(`
        DELETE FROM learning_members WHERE (generation,owner,cluster,entry) IN (
          SELECT generation,owner,cluster,entry FROM learning_members WHERE generation<? ORDER BY generation,owner,cluster,entry LIMIT ?
        )
      `).run(generation, limit * 2);
      const removedClusters = db.prepare(`
        DELETE FROM learning_clusters WHERE (generation,owner,cluster) IN (
          SELECT generation,owner,cluster FROM learning_clusters WHERE generation<? ORDER BY generation,owner,cluster LIMIT ?
        )
      `).run(generation, limit);
      return rows.length + drift.length + propagated + Number(removedMembers.changes) + Number(removedClusters.changes);
    });
  }

  work(sessionId: string, signal: AbortSignal, limit = 16): number {
    signal.throwIfAborted();
    const { db } = this.storage;
    const ready = this.readyGeneration();
    if (ready !== undefined && !db.prepare('SELECT 1 FROM skill_drift WHERE seq>(SELECT seq FROM learning_drift_checkpoint) LIMIT 1').get() &&
        !db.prepare('SELECT 1 FROM learning_counterexample_work WHERE completed=0 LIMIT 1').get() &&
        !db.prepare('SELECT 1 FROM learning_clusters WHERE generation<? LIMIT 1').get(ready) &&
        !db.prepare('SELECT 1 FROM learning_members WHERE generation<? LIMIT 1').get(ready)) return 0;
    const capability = 'memory.learn';
    const ledger = new ConcurrentResourceLedger(this.storage, () => this.clock.now(), new Set([capability]));
    let lease: ReturnType<ConcurrentResourceLedger['reserve']>;
    try {
      lease = ledger.reserve({ sessionId, capability, lane: 'background', requestId: newId(),
        expiresAt: this.clock.now() + 2_000, amounts: { units: 1, cpuMs: 500 } });
    } catch (error) {
      if (error instanceof BudgetExhaustedError) return 0;
      throw error;
    }
    const started = performance.now();
    try {
      return this.process(limit, () => {
        signal.throwIfAborted();
        lease.signal.throwIfAborted();
        if (performance.now() - started >= 500) throw new Error('Learning batch exceeded its lease');
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'Learning batch exceeded its lease') return 0;
      throw error;
    } finally {
      ledger.settle(lease.id, { units: 1, cpuMs: Math.min(500, Math.ceil(performance.now() - started)) });
    }
  }

  cluster(owner: string, id: string) {
    const generation = this.readyGeneration();
    if (generation === undefined) return undefined;
    const row = this.storage.db.prepare('SELECT descriptor,stats FROM learning_clusters WHERE generation=? AND owner=? AND cluster=?')
      .get(generation, owner, id) as Cluster | undefined;
    if (!row) return undefined;
    const stats = JSON.parse(row.stats) as Statistics;
    const samples = this.storage.db.prepare(`
      SELECT i.experience FROM learning_members m JOIN learning_ingest i ON i.entry=m.entry
      WHERE m.generation=? AND m.owner=? AND m.cluster=? AND m.category=? ORDER BY m.priority,m.entry LIMIT ?
    `);
    return { id, ...JSON.parse(row.descriptor) as Omit<ReturnType<typeof describeExperience>, 'id' | 'coordinates'>,
      count: stats.count, outcomes: stats.outcomes, firstAt: stats.firstAt, lastAt: stats.lastAt,
      centroid: Object.fromEntries(Object.entries(stats.coordinates).map(([key, { mean }]) => [key, mean])),
      variance: Object.fromEntries(Object.entries(stats.coordinates).map(([key, { m2 }]) => [key, m2 / Math.max(1, stats.count - 1)])),
      confidence: posteriorConfidence(stats.outcomes.success, stats.outcomes.failure),
      samples: Object.fromEntries(Object.entries(reservoir).map(([category, limit]) => [
        category, samples.all(generation, owner, id, category, limit).map(({ experience }) => String(experience)),
      ])),
    };
  }

  clusters(owner: string, effect: string, environment: string): string[] {
    const generation = this.readyGeneration();
    if (generation === undefined) throw new Error('Learning projection is catching up');
    return this.storage.db.prepare(`
      SELECT cluster FROM learning_clusters WHERE generation=? AND owner=? AND effect=? AND environment=?
      ORDER BY cluster LIMIT 100
    `).all(generation, owner, effect, environment).map(({ cluster }) => String(cluster));
  }

  readyGeneration(): number | undefined {
    const cursor = this.checkpoint();
    if (cursor.generation === this.storage.memory.governance.generation() && !this.storage.db.prepare('SELECT 1 FROM learning_ingest WHERE entry>? LIMIT 1')
      .get(cursor.entry)) return cursor.generation;
  }

  revalidations(owner: string): Revalidation[] {
    return this.storage.db.prepare('SELECT * FROM learning_revalidations WHERE owner=? ORDER BY trigger_seq DESC,id LIMIT 100')
      .all(owner) as Revalidation[];
  }

  queue(kind: Revalidation['kind'], owner: string, target: string, environment: string, seq: number, version: number): string {
    const id = digestSkillData(['revalidate-v1', owner, kind, target, environment, version]);
    const result = this.storage.db.prepare('INSERT OR IGNORE INTO learning_revalidations VALUES (?,?,?,?,?,?,?,NULL)')
      .run(id, owner, kind, target, environment, seq, JSON.stringify({ version }));
    if (result.changes) this.storage.append(newEvent('memory.revalidation_requested', 'memory.learning', this.clock.now(), {
      id, kind, ownerId: owner, triggerSeq: String(seq),
    }));
    return id;
  }

  private checkpoint(): { generation: number; entry: number } {
    return this.storage.db.prepare('SELECT generation,entry FROM learning_checkpoint WHERE singleton=1').get() as { generation: number; entry: number };
  }

  private accumulate(generation: number, row: LearningRow, sample: Experience): void {
    const { db } = this.storage;
    const { id, coordinates, ...descriptor } = describeExperience(sample);
    if (row.cluster === null) db.prepare('UPDATE learning_ingest SET cluster=? WHERE entry=?').run(id, row.entry);
    const existing = db.prepare('SELECT stats FROM learning_clusters WHERE generation=? AND owner=? AND cluster=?')
      .get(generation, row.owner, id)?.stats;
    const stats: Statistics = typeof existing === 'string' ? JSON.parse(existing) : {
      count: 0, firstAt: row.observed_at, lastAt: row.observed_at,
      outcomes: { success: 0, failure: 0, partial: 0, unknown: 0 }, coordinates: {},
    };
    stats.count++;
    stats.outcomes[sample.outcome]++;
    stats.firstAt = Math.min(stats.firstAt, row.observed_at);
    stats.lastAt = Math.max(stats.lastAt, row.observed_at);
    for (const [key, value] of Object.entries(coordinates)) {
      const previous = Object.hasOwn(stats.coordinates, key) ? stats.coordinates[key] : { mean: 0, m2: 0 };
      const delta = value - previous.mean;
      const mean = previous.mean + delta / stats.count;
      Object.defineProperty(stats.coordinates, key, { enumerable: true, configurable: true, writable: true,
        value: { mean, m2: previous.m2 + delta * (value - mean) } });
    }
    db.prepare(`
      INSERT INTO learning_clusters VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(generation,owner,cluster) DO UPDATE SET stats=excluded.stats
    `).run(generation, row.owner, id, descriptor.effect, descriptor.environmentVersion, JSON.stringify(descriptor), JSON.stringify(stats));
    const category = sample.outcome === 'failure' ? 'failure' : sample.outcome === 'success' ? 'representative' : 'boundary';
    db.prepare('INSERT INTO learning_members VALUES (?,?,?,?,?,?,?,?)').run(
      generation, row.owner, id, row.entry, row.known_seq, row.observed_at, category, digestSkillData([id, sample.id]));
    if (sample.outcome === 'failure') {
      db.prepare(`
        INSERT OR IGNORE INTO learning_counterexample_work(entry)
        SELECT ? WHERE EXISTS (SELECT 1 FROM learning_schema_versions WHERE owner=? AND cluster=? AND action=? AND watermark<?)
      `).run(row.entry, row.owner, id, sample.action, row.known_seq);
    }
  }

  private propagateCounterexample(limit: number, check: () => void): number {
    const { db } = this.storage;
    const work = db.prepare(`
      SELECT w.entry,w.root_cursor,w.active_root,w.child_cursor,i.owner,i.cluster,i.action,i.known_seq
      FROM learning_counterexample_work w JOIN learning_ingest i ON i.entry=w.entry
      WHERE w.completed=0 ORDER BY w.entry LIMIT 1
    `).get() as {
      entry: number; root_cursor: number; active_root: number | null; child_cursor: number;
      owner: string; cluster: string; action: string; known_seq: number;
    } | undefined;
    if (!work) return 0;
    const schedule = (seq: number) => {
      const current = db.prepare(`
        SELECT v.id,v.version,l.environment FROM learning_schema_versions l JOIN memory_versions v ON v.commit_seq=l.seq
        JOIN memory_heads h ON h.owner_id=v.owner_id AND h.id=v.id AND h.current_version=v.version
        WHERE l.seq=?
      `).get(seq);
      if (current) this.queue('schema', work.owner, String(current.id), String(current.environment), work.known_seq, Number(current.version));
    };
    const nextRoot = db.prepare(`
      SELECT seq FROM learning_schema_versions WHERE owner=? AND cluster=? AND action=? AND seq>? AND watermark<?
      ORDER BY seq LIMIT 1
    `);
    const children = db.prepare('SELECT child FROM learning_schema_dependencies WHERE ancestor=? AND child>? ORDER BY child LIMIT ?');
    let root = work.active_root;
    let rootCursor = work.root_cursor;
    let childCursor = work.child_cursor;
    let completed = false;
    let steps = 0;
    while (steps < limit) {
      check();
      if (root === null) {
        const next = nextRoot.get(work.owner, work.cluster, work.action, rootCursor, work.known_seq);
        if (!next) { completed = true; break; }
        root = Number(next.seq);
        schedule(root);
        steps++;
      }
      if (steps === limit) break;
      const remaining = limit - steps;
      const rows = children.all(root, childCursor, remaining);
      for (const { child } of rows) {
        check();
        childCursor = Number(child);
        schedule(childCursor);
        steps++;
      }
      if (rows.length < remaining) {
        rootCursor = root;
        root = null;
        childCursor = 0;
      }
    }
    db.prepare('UPDATE learning_counterexample_work SET root_cursor=?,active_root=?,child_cursor=?,completed=? WHERE entry=?')
      .run(rootCursor, root, childCursor, Number(completed), work.entry);
    return steps + Number(completed);
  }
}
