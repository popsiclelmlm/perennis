import { createHash } from 'node:crypto';
import { z } from 'zod';
import { commitSeqSchema, objectRefSchema, sha256Schema } from './memory.ts';
import { skillIdSchema } from './skill.ts';
import type { Experience } from './skill.ts';

export const schemaInductionRequest = z.strictObject({
  ownerId: skillIdSchema,
  clusterId: sha256Schema,
  trainUntil: z.int(),
  knownThrough: commitSeqSchema.optional(),
  dependencies: z.array(objectRefSchema).max(8).default([]),
});
export const learningRevalidationInput = z.strictObject({
  training: z.array(skillIdSchema).min(2).max(64),
  holdout: z.array(skillIdSchema).min(2).max(32),
});
export type SchemaInductionRequest = z.input<typeof schemaInductionRequest>;
export type LearningRevalidationInput = z.infer<typeof learningRevalidationInput>;

export function describeExperience({ effect, environmentVersion, features }: Pick<Experience, 'effect' | 'environmentVersion' | 'features'>) {
  const coordinates: Record<string, number> = Object.create(null);
  const signature = Object.entries(features).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, value]) => {
    if (typeof value !== 'number') return [key, typeof value, value] as const;
    const coordinate = Math.sign(value) * Math.log2(1 + Math.abs(value));
    coordinates[key] = coordinate;
    return [key, 'numeric-bin', Math.floor(coordinate * 2)] as const;
  });
  const id = createHash('sha256').update(JSON.stringify(['structured-v1', effect, environmentVersion, signature])).digest('hex');
  return { id, effect, environmentVersion, signature, coordinates };
}
