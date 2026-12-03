import { z } from 'zod';

export const memorySchemaVersion = 1;
const id = z.string().regex(/\S/);
const timestamp = z.int();
const count = z.int().nonnegative();
const decimal = z.string().regex(/^(0|[1-9][0-9]*)$/);
const ratio = z.number().min(0).max(1);
const maxCommitSeq = '9223372036854775807';

function compareSequence(left: string, right: string): number {
  return left.length - right.length || (left < right ? -1 : Number(left > right));
}

export const commitSeqSchema = decimal.refine((value) => compareSequence(value, maxCommitSeq) <= 0,
  'Commit sequence exceeds the SQLite integer range');
export const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
export const objectRefSchema = z.strictObject({ id, version: z.int().positive() });
export const evidenceRefSchema = z.strictObject({ ownerId: id, eventId: id, sha256: sha256Schema });
export const archiveLocationSchema = z.strictObject({
  segmentId: id, generation: id, frame: count, offset: count, length: count,
});
export const memoryKindSchema = z.enum([
  'episode', 'experience', 'belief', 'schema', 'skill', 'strategy', 'summary', 'social', 'autobiographical',
]);
export const recordStatusSchema = z.enum(['candidate', 'verified', 'disputed', 'stale', 'revoked', 'tombstoned']);

const memoryFields = z.strictObject({
  ref: objectRefSchema,
  ownerId: id,
  kind: memoryKindSchema,
  schemaVersion: z.literal(memorySchemaVersion),
  status: recordStatusSchema,
  title: id,
  summary: z.string(),
  contentRef: id,
  sourceRefs: z.array(objectRefSchema),
  evidenceManifestRef: id,
  entityIds: z.array(id),
  domainIds: z.array(id),
  environmentVersion: id.optional(),
  occurredAt: timestamp.optional(),
  observedAt: timestamp,
  validFrom: timestamp.optional(),
  validUntil: timestamp.optional(),
  accessPolicyId: id,
  retentionPolicyId: id,
  confidence: ratio,
  confidenceMethod: id,
  compilerVersion: id.optional(),
  generatorModel: id.optional(),
});
const validInterval = {
  check: ({ validFrom, validUntil }: { validFrom?: number; validUntil?: number }) =>
    validFrom === undefined || validUntil === undefined || validFrom < validUntil,
  issue: { path: ['validUntil'], message: 'validUntil must follow validFrom' },
};
export const memoryRevisionSchema = memoryFields.refine(validInterval.check, validInterval.issue);
export const memoryRecordSchema = memoryFields.extend({
  committedAt: timestamp, commitSeq: commitSeqSchema.refine((value) => value !== '0', 'Commit sequence must be positive'),
}).refine(validInterval.check, validInterval.issue);

export const searchBudgetSchema = z.strictObject({
  deadlineMs: timestamp,
  maxShards: count,
  maxCandidates: count,
  maxGraphNodes: count,
  maxArchiveBytes: count,
  maxInputTokens: count,
  maxRetrievalRounds: count,
  maxUsdMicros: decimal,
});
const snapshotFields = z.object({
  validAt: timestamp.optional(),
  asOf: timestamp.optional(),
  knownThroughCommitSeq: commitSeqSchema.optional(),
  minCommitSeq: commitSeqSchema.optional(),
});
function snapshotBounds(input: z.infer<typeof snapshotFields>, context: z.RefinementCtx): void {
  if (input.asOf !== undefined && input.validAt !== undefined && input.asOf !== input.validAt) {
    context.addIssue({ code: 'custom', path: ['asOf'], message: 'asOf must agree with validAt' });
  }
  if (input.minCommitSeq !== undefined && input.knownThroughCommitSeq !== undefined &&
      compareSequence(input.minCommitSeq, input.knownThroughCommitSeq) > 0) {
    context.addIssue({ code: 'custom', path: ['minCommitSeq'], message: 'minCommitSeq exceeds the knowledge cutoff' });
  }
}

export const memorySnapshotRequestSchema = snapshotFields.superRefine(snapshotBounds);
export const memorySnapshotSchema = z.strictObject({ validAt: timestamp, knownThroughCommitSeq: commitSeqSchema });
export const cognitiveQuerySchema = snapshotFields.strict().extend({
  agentId: id,
  principal: id,
  goalId: id.optional(),
  text: z.string(),
  mode: z.enum(['exact', 'skill', 'factual', 'episodic', 'exploratory']),
  entityIds: z.array(id).optional(),
  domainIds: z.array(id).max(8).optional(),
  environmentVersion: id.optional(),
  budget: searchBudgetSchema,
}).superRefine(snapshotBounds);

export type ObjectRef = z.infer<typeof objectRefSchema>;
export type EvidenceRef = z.infer<typeof evidenceRefSchema>;
export type ArchiveLocation = z.infer<typeof archiveLocationSchema>;
export type MemoryKind = z.infer<typeof memoryKindSchema>;
export type RecordStatus = z.infer<typeof recordStatusSchema>;
export type MemoryRevision = z.infer<typeof memoryRevisionSchema>;
export type MemoryRecord = z.infer<typeof memoryRecordSchema>;
export type MemorySnapshot = z.infer<typeof memorySnapshotSchema>;
export type MemorySnapshotRequest = z.infer<typeof memorySnapshotRequestSchema>;
export type SearchBudget = z.infer<typeof searchBudgetSchema>;
export type CognitiveQuery = z.infer<typeof cognitiveQuerySchema>;

export function bindMemorySnapshot(
  request: MemorySnapshotRequest, currentCommitSeq: string, now: number,
): MemorySnapshot | undefined {
  const bounds = memorySnapshotRequestSchema.parse(request);
  const watermark = commitSeqSchema.parse(currentCommitSeq);
  const cutoff = bounds.knownThroughCommitSeq ?? watermark;
  if (compareSequence(cutoff, watermark) > 0 ||
      (bounds.minCommitSeq !== undefined && compareSequence(bounds.minCommitSeq, cutoff) > 0)) return undefined;
  return memorySnapshotSchema.parse({ validAt: bounds.validAt ?? bounds.asOf ?? now, knownThroughCommitSeq: cutoff });
}

export const recallItemSchema = z.strictObject({
  ref: objectRefSchema, kind: memoryKindSchema, excerpt: z.string(), score: z.number(),
  confidence: ratio.optional(), evidenceRefs: z.array(evidenceRefSchema), validUntil: timestamp.optional(),
  caveats: z.array(z.string()), tokenCount: count,
});
export const recallResultSchema = z.strictObject({
  sessionId: id, status: z.enum(['complete', 'partial', 'unknown']), snapshot: memorySnapshotSchema.optional(),
  items: z.array(recallItemSchema), evidenceSufficient: z.boolean(), coverageEstimate: ratio.optional(),
  indexEpochs: z.array(id), searchedShards: count, usage: z.strictObject({
    latencyMs: count, inputTokens: count, archiveBytes: count,
  }), warnings: z.array(id),
  hybrid: z.strictObject({
    epoch: id.optional(), attemptedShards: z.array(id), fallbackShards: z.array(id),
    failedShards: z.array(z.strictObject({ shard: id, reason: z.enum(['timeout', 'unavailable']) })),
    scannedVectors: count, graphNodes: count,
  }).optional(),
});
export type RecallItem = z.infer<typeof recallItemSchema>;
export type RecallResult = z.infer<typeof recallResultSchema>;

export interface MemoryController {
  recall(query: CognitiveQuery): Promise<RecallResult>;
  read(ref: ObjectRef, sessionId: string): Promise<RecallItem>;
  expand(ref: ObjectRef, relation: string, sessionId: string): Promise<RecallResult>;
  feedback(sessionId: string, outcomeRef: string): Promise<void>;
}

export const logicalReadRefSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ownerId: id, kind: z.literal('event'), eventId: id }),
  z.strictObject({ ownerId: id, kind: z.literal('memory'), ref: objectRefSchema }),
]);
export type LogicalReadRef = z.infer<typeof logicalReadRefSchema>;

export interface VisibilityGuard {
  readVisible<T>(principal: string, ref: LogicalReadRef, load: () => Promise<T>):
    Promise<{ status: 'visible'; value: T } | { status: 'unavailable' }>;
}

export const resourceAmountsSchema = z.strictObject({
  units: count.optional(),
  inputTokens: count.optional(),
  outputTokens: count.optional(),
  usdMicros: decimal.optional(),
  cpuMs: count.optional(),
  archiveBytes: count.optional(),
  modelCalls: count.optional(),
});
export const resourceReservationSchema = z.strictObject({
  sessionId: id, capability: id, lane: z.enum(['foreground', 'background']), requestId: id,
  parentLeaseId: id.optional(), expiresAt: timestamp, amounts: resourceAmountsSchema,
});
export type ResourceAmounts = z.infer<typeof resourceAmountsSchema>;
export type ResourceReservation = z.infer<typeof resourceReservationSchema>;

export interface ResourceLedger {
  reserve(request: ResourceReservation): { id: string; signal: AbortSignal };
  settle(leaseId: string, actual: ResourceAmounts): void;
  cancel(leaseId: string): void;
}

const backupRelativePath = z.string().refine((path) =>
  !/[\\\u0000:]/.test(path) && path.split('/').every((part) => part && part !== '.' && part !== '..'),
'Expected a portable path relative to the backup root');
export const backupManifestSchema = z.strictObject({
  formatVersion: z.literal(1), archiveId: id, cutCommitSeq: commitSeqSchema, deletionWatermark: commitSeqSchema,
  files: z.array(z.strictObject({
    kind: z.enum(['catalog', 'segment', 'artifact']),
    relativePath: backupRelativePath,
    generation: id,
    bytes: count,
    sha256: sha256Schema,
  })),
  indexManifestRefs: z.array(id),
}).refine(({ files }) => files.filter(({ kind }) => kind === 'catalog').length === 1 &&
  new Set(files.map(({ relativePath }) => relativePath)).size === files.length,
{ path: ['files'], message: 'Expected exactly one catalog and unique file paths' });
export type BackupManifest = z.infer<typeof backupManifestSchema>;
