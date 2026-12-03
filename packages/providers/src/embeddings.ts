import { embeddingProfileSchema } from '@perennis/protocol';
import type { EmbeddingAdapter, EmbeddingProfile } from '@perennis/protocol';

/** OpenAI-compatible embeddings transport. The configured model ID must match the response. */
export class HttpEmbeddingAdapter implements EmbeddingAdapter {
  readonly profile: EmbeddingProfile;
  readonly maxQueryUsdMicros: bigint;
  private readonly endpoint: URL;
  private readonly apiKey?: string;
  private readonly transport: typeof fetch;

  constructor(profile: EmbeddingProfile, endpoint: string,
    options: { maxQueryUsdMicros: bigint; apiKey?: string; fetch?: typeof fetch }) {
    this.profile = embeddingProfileSchema.parse(profile);
    if (options.maxQueryUsdMicros < 0n) throw new Error('Invalid embedding query cost');
    this.maxQueryUsdMicros = options.maxQueryUsdMicros;
    this.endpoint = new URL(endpoint);
    if (!['http:', 'https:'].includes(this.endpoint.protocol) || this.endpoint.username || this.endpoint.password ||
        this.endpoint.hash || this.endpoint.search) throw new Error('Invalid embedding endpoint');
    this.apiKey = options.apiKey;
    this.transport = options.fetch ?? fetch;
  }

  async embed(texts: readonly string[], signal: AbortSignal): Promise<readonly number[][]> {
    signal.throwIfAborted();
    if (!texts.length) return [];
    const response = await this.transport(this.endpoint, {
      method: 'POST', signal, redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}) },
      body: JSON.stringify({ model: this.profile.modelId, input: texts, encoding_format: 'float' }),
    });
    if (!response.ok) throw new Error(`Embedding endpoint returned HTTP ${response.status}`);
    const payload = await response.json() as { model?: unknown; model_revision?: unknown; data?: { index: unknown; embedding: unknown }[] };
    if (payload.model !== this.profile.modelId || (payload.model_revision !== undefined && payload.model_revision !== this.profile.modelRevision) ||
        !Array.isArray(payload.data) || payload.data.length !== texts.length) {
      throw new Error('Embedding response does not match the model or input batch');
    }
    const results = new Map<number, number[]>();
    for (const { index, embedding } of payload.data) {
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= texts.length ||
          results.has(index) || !Array.isArray(embedding) || embedding.length !== this.profile.dimension ||
          embedding.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
        throw new Error('Invalid embedding response vector');
      }
      results.set(index, embedding);
    }
    return texts.map((_text, index) => results.get(index)!);
  }
}
