import { ModelBudgetError, newId } from '@perennis/protocol';
import type { PreparedModelRequest, VerifiedModelProfile } from '@perennis/protocol';

export const systemPrompt = 'You are the reasoning component of Perennis. Report tool results and permission denials accurately.';

export function prepareDispatch(payload: Record<string, unknown>, profile: VerifiedModelProfile, remainingOutput: number):
  { body: string; prepared: PreparedModelRequest } {
  let maxOutputTokens = Math.min(remainingOutput, profile.maxOutputTokens);
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1) throw new ModelBudgetError('model_budget_exceeded');
  const encode = () => JSON.stringify({ ...payload, max_tokens: maxOutputTokens });
  const count = (serialized: string) => {
    let tokens: number;
    try { tokens = profile.countInput(serialized); } catch { throw new ModelBudgetError('model_profile_unavailable'); }
    if (!Number.isSafeInteger(tokens) || tokens < 0) throw new ModelBudgetError('model_profile_unavailable');
    return tokens;
  };
  let body = encode();
  let inputTokens = count(body);
  if (inputTokens + maxOutputTokens > profile.contextWindow) {
    maxOutputTokens = profile.contextWindow - inputTokens;
    if (maxOutputTokens < 1) throw new ModelBudgetError('model_budget_exceeded');
    body = encode();
    inputTokens = count(body);
    if (inputTokens + maxOutputTokens > profile.contextWindow) throw new ModelBudgetError('model_budget_exceeded');
  }
  return { body, prepared: { dispatchId: newId(), modelProfileId: profile.id, inputTokens, maxOutputTokens } };
}
