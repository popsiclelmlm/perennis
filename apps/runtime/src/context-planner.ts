import type { RecallItem } from '@perennis/protocol';
import { ModelBudgetError } from '@perennis/protocol';

export type CountTokens = (text: string) => number;
export const byteTokenCeiling: CountTokens = (text) => Buffer.byteLength(text, 'utf8');

function features(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

function similarity(left: Set<string>, right: Set<string>): number {
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const term of left) if (right.has(term)) shared += 1;
  return shared / (left.size + right.size - shared);
}

function hasCounterevidence(item: RecallItem): boolean {
  return item.caveats.includes('disputed') || item.caveats.includes('graph_counterevidence');
}

export class ContextPlanner {
  private readonly count: CountTokens;
  constructor(count: CountTokens = byteTokenCeiling) {
    this.count = (text) => {
      const measured = count(text);
      if (!Number.isSafeInteger(measured) || measured < 0) throw new ModelBudgetError('model_profile_unavailable');
      return measured;
    };
  }

  plan(ranked: readonly RecallItem[], maxTokens: number, limit = 20): { items: RecallItem[]; tokens: number; clipped: boolean } {
    const candidates = ranked.map((item) => {
      const tokenCount = this.count(JSON.stringify(item));
      return { item: { ...item, tokenCount }, features: features(item.excerpt), tokenCount };
    });
    const selected: typeof candidates = [];
    let tokens = 0;
    let clipped = false;
    while (candidates.length && selected.length < limit) {
      // MMR uses utility per token for ordering; the exact counter controls admission.
      const value = (candidate: typeof candidates[number]) => {
        const redundant = selected.reduce((max, prior) => Math.max(max, similarity(candidate.features, prior.features)), 0);
        const supported = candidate.item.evidenceRefs.length && !selected.some(({ item }) => item.evidenceRefs.length) ? 0.25 : 0;
        const conflict = hasCounterevidence(candidate.item) &&
          !selected.some(({ item }) => hasCounterevidence(item)) ? 0.2 : 0;
        return (0.7 * candidate.item.score - 0.3 * redundant + supported + conflict) / Math.max(1, candidate.tokenCount);
      };
      let best = 0;
      let bestValue = value(candidates[0]);
      for (let index = 1; index < candidates.length; index++) {
        const score = value(candidates[index]);
        if (score > bestValue) { best = index; bestValue = score; }
      }
      if (bestValue <= 0) break;
      const [next] = candidates.splice(best, 1);
      const proposed = this.count(JSON.stringify([...selected.map(({ item }) => item), next.item]));
      if (proposed > maxTokens) { clipped = true; continue; }
      selected.push(next);
      tokens = proposed;
    }
    return { items: selected.map(({ item }) => item), tokens, clipped };
  }
}
