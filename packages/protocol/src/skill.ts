import { z } from 'zod';
import { commitSeqSchema, evidenceRefSchema, objectRefSchema, sha256Schema } from './memory.ts';

export const skillIdSchema = z.string().trim().min(1).max(128);
export const featureNameSchema = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,47}$/);
const scalar = z.union([z.string().max(256), z.number(), z.boolean()]);
export const skillFeaturesSchema = z.record(featureNameSchema, scalar)
  .refine((features) => Object.keys(features).length <= 16, 'Too many input features');
export const ownedSkillRefSchema = objectRefSchema.extend({ id: skillIdSchema, ownerId: skillIdSchema });
export const experienceOutcomeSchema = z.enum(['success', 'failure', 'partial', 'unknown']);
export const experienceSchema = z.strictObject({
  id: skillIdSchema, ownerId: skillIdSchema, goalId: skillIdSchema.optional(),
  before: evidenceRefSchema, actionTrace: evidenceRefSchema, after: evidenceRefSchema, verification: evidenceRefSchema,
  action: skillIdSchema, effect: skillIdSchema, environmentVersion: skillIdSchema, features: skillFeaturesSchema,
  outcome: experienceOutcomeSchema, verifierId: skillIdSchema,
  resourceCost: z.strictObject({ tokens: z.int().nonnegative(), usdMicros: commitSeqSchema, elapsedMs: z.int().nonnegative() }),
  commitSeq: commitSeqSchema,
});

export const skillCompileRequestSchema = z.strictObject({
  ownerId: skillIdSchema, skillId: skillIdSchema, name: skillIdSchema, effect: skillIdSchema,
  environmentVersion: skillIdSchema, featureKeys: z.array(featureNameSchema).min(1).max(8),
  training: z.array(skillIdSchema).min(2).max(64), holdout: z.array(skillIdSchema).min(2).max(32),
  dependencies: z.array(ownedSkillRefSchema).max(8).default([]),
  baselineAction: skillIdSchema.optional(),
});
export const skillProgramSchema = z.strictObject({
  rules: z.array(z.strictObject({ when: skillFeaturesSchema, action: skillIdSchema })).max(64),
});
export const skillManifestSchema = z.strictObject({
  ref: ownedSkillRefSchema, name: skillIdSchema, effect: skillIdSchema,
  inputKeys: z.array(featureNameSchema).min(1).max(8),
  environmentVersion: skillIdSchema, dependencies: z.array(ownedSkillRefSchema).max(8),
  runtimeAbi: z.literal('decision-table-v1'), artifactDigest: sha256Schema,
  requiredPermissions: z.tuple([z.literal('skill.execute')]),
  maxDurationMs: z.int().min(1).max(500), maxCostUsdMicros: z.literal('0'),
  verificationSuiteRef: skillIdSchema,
});
export const skillSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('event'), ref: evidenceRefSchema }),
  z.strictObject({ kind: z.literal('skill'), ref: ownedSkillRefSchema }),
]);
export const sourceGuardSchema = z.strictObject({
  dependencyDepth: z.int().min(0).max(6),
  direct: z.array(skillSourceSchema).max(384),
  grants: z.array(z.strictObject({ principal: skillIdSchema, source: skillSourceSchema })).max(512),
  epochs: z.array(z.strictObject({ ownerId: skillIdSchema, epoch: commitSeqSchema })).max(32),
});
export const skillVerificationSchema = z.strictObject({
  candidateRef: ownedSkillRefSchema, sourceGuardRef: sha256Schema, artifactDigest: sha256Schema,
  verifierVersion: skillIdSchema, datasetVersion: sha256Schema, checkedAt: z.int(),
  metrics: z.strictObject({
    eligible: z.int().nonnegative(), positives: z.int().nonnegative(), negatives: z.int().nonnegative(),
    skillCorrect: z.int().nonnegative(), baselineCorrect: z.int().nonnegative(),
  }),
  criticalFailures: z.array(skillIdSchema), evidenceRefs: z.array(evidenceRefSchema),
  verdict: z.enum(['pass', 'fail', 'inconclusive']),
});

export type SkillFeatures = z.infer<typeof skillFeaturesSchema>;
export type OwnedSkillRef = z.infer<typeof ownedSkillRefSchema>;
export type Experience = z.infer<typeof experienceSchema>;
export type ExperienceOutcome = z.infer<typeof experienceOutcomeSchema>;
export type SkillCompileRequest = z.infer<typeof skillCompileRequestSchema>;
export type SkillProgram = z.infer<typeof skillProgramSchema>;
export type SkillManifest = z.infer<typeof skillManifestSchema>;
export type SkillSource = z.infer<typeof skillSourceSchema>;
export type SourceGuard = z.infer<typeof sourceGuardSchema>;
export type SkillVerification = z.infer<typeof skillVerificationSchema>;
