import type { JsonValue } from './index.ts';
import { z } from 'zod';

export const preparedModelRequestSchema = z.strictObject({
  dispatchId: z.string().regex(/\S/),
  modelProfileId: z.string().regex(/\S/),
  inputTokens: z.int().nonnegative(),
  maxOutputTokens: z.int().positive(),
});

export type PreparedModelRequest = z.infer<typeof preparedModelRequestSchema>;

/** Operator-selected counters for the exact deployed model revision and chat template. */
export interface VerifiedModelProfile {
  readonly id: string;
  readonly modelId: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  countInput(serializedRequest: string): number;
  countText(text: string): number;
}

export class ModelBudgetError extends Error {
  readonly code: 'model_budget_exceeded' | 'model_profile_unavailable';
  constructor(code: ModelBudgetError['code']) {
    super(code);
    this.name = 'ModelBudgetError';
    this.code = code;
  }
}

export function requireModelProfile(modelId: string, profile?: VerifiedModelProfile): VerifiedModelProfile {
  if (!profile?.id?.trim() || profile.modelId !== modelId || !Number.isSafeInteger(profile.contextWindow) ||
      !Number.isSafeInteger(profile.maxOutputTokens) || profile.maxOutputTokens <= 0 ||
      profile.contextWindow <= profile.maxOutputTokens || typeof profile.countInput !== 'function' ||
      typeof profile.countText !== 'function') throw new ModelBudgetError('model_profile_unavailable');
  return profile;
}

export interface CognitionTool {
  name: string;
  description: string;
  parameters: Record<string, JsonValue>;
  execute(callId: string, args: unknown, signal: AbortSignal): JsonValue | Promise<JsonValue>;
}

export interface CognitionRequest {
  prompt: string;
  tools: readonly CognitionTool[];
  signal: AbortSignal;
  modelBudget?: { remainingOutputTokens(): number };
  beforeModelRequest(prepared?: PreparedModelRequest): void;
  checkTool(toolName: string, callId: string, args: unknown): string | undefined;
  /** 每次 reason 结束时（无论成功失败）恰好调用一次，按请求顺序报告已收到响应的模型用量 */
  reportUsage?(usage: readonly ModelRequestUsage[]): void;
}

export interface ModelRequestUsage {
  /** 逐轮预算模式使用发送时的 ID 对账 */
  dispatchId?: string;
  /** 未命中缓存的输入 token，不含 cacheReadTokens */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

export interface CognitionResult {
  text: string;
  totalTokens: number;
}

export interface CognitionProvider {
  readonly modelId: string;
  readonly supportsPreparedRequests?: boolean;
  readonly modelProfile?: VerifiedModelProfile;
  reason(request: CognitionRequest): Promise<CognitionResult>;
}

export class RetryableCognitionError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`Transient model gateway failure (${code})`);
    this.name = 'RetryableCognitionError';
    this.code = code;
  }
}
