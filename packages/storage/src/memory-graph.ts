import { newMemoryEvent, objectRefSchema } from '@perennis/protocol';
import type { ObjectRef } from '@perennis/protocol';
import type { Storage } from './index.ts';
import type { RecallSource } from './retrieval.ts';

export const graphKinds = ['related_to', 'supports', 'contradicts', 'derived_from'] as const;
export type GraphKind = typeof graphKinds[number];
export type Neighbor = { seq: number; kind: GraphKind; weight: number };

export class MemoryGraph {
  private readonly storage: Storage;
  constructor(storage: Storage) { this.storage = storage; }

  link(owner: string, source: ObjectRef, target: ObjectRef, kind: GraphKind, at: number,
    options: { weight?: number; validFrom?: number; validUntil?: number } = {}): string {
    const { weight = 1, validFrom, validUntil } = options;
    if (!graphKinds.includes(kind) || !Number.isFinite(weight) || weight <= 0 || weight > 1 ||
        [at, validFrom, validUntil].some((value) => value !== undefined && !Number.isSafeInteger(value)) ||
        (validFrom !== undefined && validUntil !== undefined && validFrom >= validUntil)) throw new Error('Invalid graph edge');
    const refs = [objectRefSchema.parse(source), objectRefSchema.parse(target)];
    return this.storage.transaction(() => {
      const { db } = this.storage;
      const lookup = db.prepare('SELECT commit_seq FROM memory_versions WHERE owner_id=? AND id=? AND version=?');
      const [from, to] = refs.map((ref) => {
        if (!this.storage.memory.allows('memory', ref.id, owner)) throw new Error('Graph node unavailable');
        const seq = lookup.get(owner, ref.id, ref.version)?.commit_seq;
        if (typeof seq !== 'number') throw new Error('Graph node unavailable');
        return seq;
      });
      if (from === to || (kind === 'derived_from' && from <= to)) throw new Error('Graph edge would violate lineage order');
      const prior = db.prepare(`
        SELECT recorded_seq,weight,valid_from,valid_until FROM memory_graph_edges WHERE owner=? AND source_seq=? AND target_seq=? AND kind=?
      `).get(owner, from, to, kind);
      if (prior) {
        if (prior.weight !== weight || prior.valid_from !== (validFrom ?? null) || prior.valid_until !== (validUntil ?? null)) {
          throw new Error('The recorded graph edge is immutable');
        }
        return String(prior.recorded_seq);
      }
      const seq = this.storage.append(newMemoryEvent('memory.edge_recorded', 'memory.graph', at, { ownerId: owner, kind }));
      db.prepare('INSERT INTO memory_graph_edges VALUES (?,?,?,?,?,?,?,?)')
        .run(owner, from, to, kind, seq, weight, validFrom ?? null, validUntil ?? null);
      return String(seq);
    });
  }

  neighbors(source: RecallSource, seq: number): Neighbor[] {
    const { owner, snapshot } = source;
    const listings = ['source_seq', 'target_seq'].map((origin, i) => this.storage.db.prepare(`
      SELECT ${i === 0 ? 'target_seq' : 'source_seq'} AS seq,kind,weight,valid_from,valid_until FROM memory_graph_edges
      WHERE owner=? AND ${origin}=? AND kind=? AND recorded_seq<=?
      ORDER BY recorded_seq DESC,seq DESC LIMIT 16
    `));
    const found: Neighbor[] = [];
    for (const kind of graphKinds) {
      const distinct = new Map<number, Neighbor>();
      for (const statement of listings) {
        const rows = statement.all(owner, seq, kind, BigInt(snapshot.knownThroughCommitSeq)) as Array<Neighbor & {
          valid_from: number | null; valid_until: number | null;
        }>;
        for (const { valid_from, valid_until, ...edge } of rows) {
          if ((valid_from !== null && valid_from > snapshot.validAt) || (valid_until !== null && valid_until <= snapshot.validAt)) continue;
          if ((distinct.get(edge.seq)?.weight ?? 0) < edge.weight) distinct.set(edge.seq, edge);
        }
      }
      found.push(...[...distinct.values()].sort((a, b) => b.weight - a.weight || a.seq - b.seq).slice(0, 16));
    }
    return found;
  }
}
