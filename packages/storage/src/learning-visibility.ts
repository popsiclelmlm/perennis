import { experienceSchema } from '@perennis/protocol';
import type { EvidenceRef, Experience, MemorySnapshot } from '@perennis/protocol';
import type { Governance } from './governance.ts';
import type { Storage } from './index.ts';

export function experienceEvidence(sample: Experience): EvidenceRef[] {
  return [sample.before, sample.actionTrace, sample.after, sample.verification];
}

export interface LearningGuard {
  evidence: EvidenceRef[];
  epochs: Record<string, string>;
}
export interface LearnedSchema {
  seq: number;
  owner: string;
  id: string;
  cluster: string;
  action: string;
  environment: string;
  watermark: number;
  report: string;
  source_guard: string;
}
type Assessment = { confidence: number; disputed: boolean; counterevidence: EvidenceRef[] };
export function posteriorConfidence(success: number, failure: number): number { return (success + 1) / (success + failure + 2); }

/** A learned schema and all pinned ancestors share the same live visibility fence. */
export class LearningVisibility {
  private readonly storage: Storage;
  private readonly governance: Governance;
  readonly supported: boolean;

  constructor(storage: Storage, governance: Governance) {
    this.storage = storage;
    this.governance = governance;
    this.supported = !!storage.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='learning_schema_versions'").get();
  }

  revisionAt(owner: string, id: string, snapshot: MemorySnapshot): {
    revision: string; committed_at: number; commit_seq: string;
  } | undefined {
    if (!this.supported) return undefined;
    const row = this.storage.db.prepare(`
      SELECT v.revision,v.committed_at,CAST(v.commit_seq AS TEXT) AS commit_seq FROM memory_versions v
      JOIN learning_schema_versions l ON v.commit_seq=l.seq
      WHERE v.owner_id=? AND v.id=? AND v.commit_seq<=? AND json_extract(v.revision,'$.validFrom')<=?
      ORDER BY v.commit_seq DESC LIMIT 1
    `).get(owner, id, BigInt(snapshot.knownThroughCommitSeq), snapshot.validAt);
    return row as { revision: string; committed_at: number; commit_seq: string } | undefined;
  }

  assess(seq: string, principal: string, snapshot: MemorySnapshot): Assessment | 'unavailable' | undefined {
    if (!this.supported) return undefined;
    const { db } = this.storage;
    const schemas = db.prepare(`
      SELECT l.*,v.id FROM learning_schema_versions l JOIN memory_versions v ON v.commit_seq=l.seq
      WHERE l.seq=? OR l.seq IN (SELECT ancestor FROM learning_schema_dependencies WHERE child=?)
    `).all(BigInt(seq), BigInt(seq)) as unknown as LearnedSchema[];
    if (!schemas.length) return undefined;
    const scopes = new Map<string, ReturnType<Governance['scope']>>();
    const scope = (owner: string) => {
      let cached = scopes.get(owner);
      if (!cached) { cached = this.governance.scope(owner, principal); scopes.set(owner, cached); }
      return cached;
    };
    const generations = new Map<string, string>();
    const changed = (owner: string, epoch: string) => {
      if (!generations.has(owner)) generations.set(owner, this.governance.ownerGeneration(owner));
      return generations.get(owner) !== epoch;
    };
    const cut = BigInt(snapshot.knownThroughCommitSeq);
    let disputed = false;
    let confidence = 1;
    const counterevidence = new Map<string, EvidenceRef>();
    for (const schema of schemas) {
      const guard = JSON.parse(schema.source_guard) as LearningGuard;
      const allowed = (owner: string, kind: 'event' | 'memory', id: string, epoch: string) =>
        scope(owner).allows(kind, id) && (!changed(owner, epoch) ||
          !this.governance.deniedAfter(owner, principal, kind, id, epoch));
      if (BigInt(schema.seq) > cut || !allowed(schema.owner, 'memory', schema.id, guard.epochs[schema.owner]) ||
          guard.evidence.some(({ ownerId, eventId }) => !allowed(ownerId, 'event', eventId, guard.epochs[ownerId]))) {
        return 'unavailable';
      }
      const report = JSON.parse(schema.report) as { support: number; failures: number };
      const recent = db.prepare(`
        SELECT x.episode FROM learning_ingest i JOIN skill_experiences x ON x.owner=i.owner AND x.id=i.experience
        WHERE i.owner=? AND i.cluster=? AND i.action=? AND i.outcome=? AND i.independent=1
          AND i.known_seq>? AND i.known_seq<=? AND i.observed_at<=?
        ORDER BY i.known_seq DESC LIMIT ?
      `);
      const outcomes = (kind: 'success' | 'failure', limit: number) => (recent.all(schema.owner, schema.cluster, schema.action,
        kind, schema.watermark, cut, snapshot.validAt, limit) as { episode: string }[]).map(({ episode }) =>
        experienceSchema.parse(JSON.parse(episode)));
      const visible = (sample: Experience) => experienceEvidence(sample).every(({ ownerId, eventId }) => scope(ownerId).allows('event', eventId));
      const successes = outcomes('success', 64).filter(visible).length;
      const failures = outcomes('failure', 16);
      for (const failure of failures.filter(visible).slice(0, 2)) {
        const ref = failure.verification;
        counterevidence.set(JSON.stringify([ref.ownerId, ref.eventId]), ref);
      }
      disputed ||= failures.length > 0;
      const posterior = posteriorConfidence(report.support + successes, report.failures + failures.length);
      confidence = Math.min(confidence, failures.length ? Math.min(0.5, posterior) : posterior);
    }
    return { confidence, disputed, counterevidence: [...counterevidence.values()].slice(0, 8) };
  }
}
