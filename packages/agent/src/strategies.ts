import type { RunContext } from '@perennis/sdk';
import { addDecimal, formatDecimal, parseDecimal } from '@perennis/storage';
import type { Storage } from '@perennis/storage';
import { events } from './events.ts';
import type { EpisodePlan, Reflection } from './loop.ts';

export type Strategy = {
  id: string;
  title: string;
  hypothesis: string;
  status: 'active' | 'paused' | 'abandoned';
  episodes: number;
  spentTokens: number;
  progressUsd: string;
  lastLesson: string | null;
  stalled: number;
};

export function strategies(storage: Storage): Strategy[] {
  const result = new Map<string, Strategy>();
  for (const { type, payload } of events(storage, 'app.strategy.created', 'app.strategy.paused', 'app.strategy.abandoned', 'app.episode.reflected')) {
    if (type === 'app.strategy.created') {
      const { id, title, hypothesis } = payload as Pick<Strategy, 'id' | 'title' | 'hypothesis'>;
      if (!result.has(id)) result.set(id, { id, title, hypothesis, status: 'active', episodes: 0, spentTokens: 0,
        progressUsd: '0', lastLesson: null, stalled: 0 });
    } else if (type === 'app.episode.reflected') {
      const { plan, reflection, progressUsd, tokens } = payload as {
        plan: EpisodePlan; reflection: Reflection; progressUsd: string; tokens: number;
      };
      const id = plan.strategyId;
      const item = result.get(id) ?? { id, title: id, hypothesis: plan.prediction.outcome, status: 'active',
        episodes: 0, spentTokens: 0, progressUsd: '0', lastLesson: null, stalled: 0 };
      const progress = parseDecimal(progressUsd);
      item.episodes++;
      item.spentTokens += tokens;
      item.progressUsd = formatDecimal(addDecimal(parseDecimal(item.progressUsd), progress));
      item.lastLesson = reflection.lesson;
      item.stalled = progress.units === 0n && reflection.strategyUpdate !== 'continue' ? item.stalled + 1 : 0;
      result.set(id, item);
    } else {
      const item = result.get((payload as { id: string }).id);
      if (item) item.status = type === 'app.strategy.paused' ? 'paused' : 'abandoned';
    }
  }
  return [...result.values()];
}

export function rankStrategies(items: readonly Strategy[]) {
  const total = items.reduce((sum, item) => sum + item.episodes, 0);
  return items.map((item) => {
    const progressPerKToken = item.spentTokens ? Number(item.progressUsd) * 1000 / item.spentTokens : 0;
    const ucb = item.status === 'active' && item.episodes ? progressPerKToken + Math.sqrt(2 * Math.log(Math.max(1, total)) / item.episodes) : null;
    return { ...item, progressPerKToken, ucb };
  }).sort((a, b) => {
    if (a.status === 'active' && b.status !== 'active') return -1;
    if (a.status !== 'active' && b.status === 'active') return 1;
    const scoreA = a.ucb ?? (a.status === 'active' ? Infinity : -Infinity);
    const scoreB = b.ucb ?? (b.status === 'active' ? Infinity : -Infinity);
    return scoreA === scoreB ? a.id.localeCompare(b.id) : scoreB - scoreA;
  });
}

export function pauseStalledStrategies(ctx: RunContext, items: readonly Strategy[], threshold: number, codeVersion: string) {
  for (const item of items) {
    if (item.status === 'active' && item.stalled >= threshold) {
      ctx.record('app.strategy.paused', { id: item.id, codeVersion, reason: 'zero_progress', episodes: item.stalled });
    }
  }
}
