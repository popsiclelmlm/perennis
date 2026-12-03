import { memorySchemaVersion, seededIdSource } from '@perennis/protocol';
import type { MemoryRevision, ObjectRef } from '@perennis/protocol';

export interface MemoryBaseline {
  formatVersion: 1;
  memorySchemaVersion: typeof memorySchemaVersion;
  seed: string;
  ownerId: string;
  startAt: number;
  writes: { committedAt: number; revision: MemoryRevision }[];
  checks: {
    id: string;
    validAt: number;
    /** 1 起算的写入位置。0 对应数据集写入前的提交水位。 */
    afterWrite: number;
    expected: ObjectRef | null;
  }[];
}

export function generateMemoryBaseline(seed = 'perennis-memory-p0', objects = 128): MemoryBaseline {
  if (!seed.trim()) throw new TypeError('The baseline seed must not be blank');
  if (!Number.isSafeInteger(objects) || objects < 1) throw new RangeError('The baseline needs at least one logical object');
  const nextId = seededIdSource(seed);
  const ownerId = nextId();
  const startAt = Date.UTC(2026, 0, 1);
  const initialCommitAt = Date.UTC(2026, 1, 1);
  const correctionCommitAt = Date.UTC(2026, 2, 1);
  const validAt = Date.UTC(2026, 1, 15);
  const validUntil = Date.UTC(2026, 3, 1);
  const writes: MemoryBaseline['writes'] = [];
  for (let index = 0; index < objects; index += 1) {
    const id = nextId();
    writes.push({
      committedAt: initialCommitAt,
      revision: {
        ref: { id, version: 1 }, ownerId, kind: 'belief', schemaVersion: memorySchemaVersion, status: 'verified',
        title: `检索基准对象 ${index + 1}`, summary: '当前断言：环境兼容。',
        contentRef: `fixture:content:${id}:1`, sourceRefs: [], evidenceManifestRef: `fixture:evidence:${id}:1`,
        entityIds: [`fixture-entity-${index + 1}`], domainIds: ['fixture-compatibility'],
        observedAt: initialCommitAt, validFrom: startAt, validUntil,
        accessPolicyId: 'fixture-owner', retentionPolicyId: 'fixture', confidence: 1, confidenceMethod: 'fixture',
      },
    });
  }

  const original = writes[0].revision;
  const { id } = original.ref;
  const correction: MemoryRevision = {
    ...original, ref: { id, version: 2 }, summary: '追溯更正：环境不兼容。',
    contentRef: `fixture:content:${id}:2`, evidenceManifestRef: `fixture:evidence:${id}:2`,
    sourceRefs: [original.ref], observedAt: correctionCommitAt,
  };
  writes.push({ revision: correction, committedAt: correctionCommitAt });
  return {
    formatVersion: 1, memorySchemaVersion, seed, ownerId, startAt, writes,
    checks: [
      { id, validAt, afterWrite: 0, expected: null },
      { id, validAt, afterWrite: objects, expected: original.ref },
      { id, validAt, afterWrite: writes.length, expected: correction.ref },
      { id, validAt: validUntil, afterWrite: writes.length, expected: null },
    ],
  };
}
