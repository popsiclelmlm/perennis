import { z } from 'zod';
import { newEvent } from './index.ts';
import type { LifeEvent } from './index.ts';
import {
  commitSeqSchema, logicalReadRefSchema, objectRefSchema, recallResultSchema,
} from './memory.ts';

const id = z.string().regex(/\S/);
export const memoryEventPayloadSchemas = {
  'memory.record_committed': z.strictObject({ ownerId: id, ref: objectRefSchema, commitSeq: commitSeqSchema }),
  'memory.recall_requested': z.strictObject({ queryId: id, goalId: id.optional(), leaseId: id }),
  'memory.recall_completed': recallResultSchema.pick({ sessionId: true, status: true, snapshot: true, usage: true })
    .extend({ refs: z.array(objectRefSchema) }),
  'memory.coverage_gap_detected': z.strictObject({ queryId: id, domain: id, reason: id }),
  'memory.evidence_revoked': z.strictObject({
    ownerId: id, sourceRef: logicalReadRefSchema, governanceEpoch: commitSeqSchema, reason: id,
  }),
  'memory.compilation_requested': z.strictObject({ jobId: id, sourceManifestRef: id }),
  'memory.candidate_verified': z.strictObject({ candidateRef: objectRefSchema, reportRef: id, sourceGuardRef: id }),
  'memory.artifact_published': z.strictObject({ ref: objectRefSchema, previousVersion: z.int().positive().optional() }),
  'skill.execution_verified': z.strictObject({ skillRef: objectRefSchema, contextBucket: id, outcomeRef: id }),
  'skill.drift_detected': z.strictObject({ skillRef: objectRefSchema, metricsRef: id }),
  'memory.index_epoch_changed': z.strictObject({ indexId: id, oldEpoch: id.optional(), newEpoch: id }),
  'memory.edge_recorded': z.strictObject({
    ownerId: id, kind: z.enum(['related_to', 'supports', 'contradicts', 'derived_from']),
  }),
  'memory.deletion_requested': z.strictObject({ owner: id, targetRef: logicalReadRefSchema, requestId: id }),
} as const;

export type MemoryEventType = keyof typeof memoryEventPayloadSchemas;
export type MemoryEventPayload<T extends MemoryEventType> = z.infer<(typeof memoryEventPayloadSchemas)[T]>;
export type MemoryLifeEvent<T extends MemoryEventType> = LifeEvent<MemoryEventPayload<T>> & { type: T };

export function newMemoryEvent<T extends MemoryEventType>(
  type: T, source: string, at: number, payload: MemoryEventPayload<T>,
  links: Pick<LifeEvent, 'correlationId' | 'causationId'> = {},
): MemoryLifeEvent<T> {
  const validated = memoryEventPayloadSchemas[type].parse(payload) as MemoryEventPayload<T>;
  return { ...newEvent(type, source, at, validated), type, ...links };
}
