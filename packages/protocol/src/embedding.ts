import { createHash } from 'node:crypto';
import { z } from 'zod';

export const embeddingProfileSchema = z.strictObject({
  modelId: z.string().trim().min(1).max(200),
  modelRevision: z.string().trim().min(1).max(200),
  dimension: z.int().min(2).max(4_096),
  metric: z.enum(['cosine', 'l2']),
  preprocessingHash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type EmbeddingProfile = z.infer<typeof embeddingProfileSchema>;

export interface EmbeddingAdapter {
  readonly profile: EmbeddingProfile;
  /** Upper bound for one query embedding. In-process adapters can omit this for zero cost. */
  readonly maxQueryUsdMicros?: bigint;
  embed(texts: readonly string[], signal: AbortSignal): Promise<readonly ArrayLike<number>[]>;
}

export function embeddingFingerprint(profile: EmbeddingProfile): string {
  return createHash('sha256').update(JSON.stringify(embeddingProfileSchema.parse(profile))).digest('hex');
}
