import { execFileSync } from 'node:child_process';
import { isAbsolute } from 'node:path';
import type { Storage } from '@perennis/storage';
import { events } from '../events.ts';
import { activeGoal, goalProgress } from '../goals.ts';

export function codeVersion(root: string): string {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

export interface IdentityOptions {
  identity: string;
  model: string;
  database: string;
  sandbox: string;
  stage: 's1' | 's2' | 's3';
  codeVersion: string;
}

export function identityFacts(storage: Storage, options: IdentityOptions) {
  if (isAbsolute(options.database) || options.database.split(/[\\/]/).includes('..')) throw new Error('Expected a relative database location');
  const { database, ...rest } = options;
  const goal = activeGoal(storage);
  const history = events(storage, 'app.episode.reflected').map(({ payload }) => payload as {
    plan: { strategyId: string }; reflection: { succeeded: boolean };
  });
  const strategy = new Map<string, { id: string; episodes: number; succeeded: number }>();
  for (const item of history) {
    const id = item.plan.strategyId;
    const result = strategy.get(id) ?? { id, episodes: 0, succeeded: 0 };
    result.episodes++;
    if (item.reflection.succeeded) result.succeeded++;
    strategy.set(id, result);
  }
  return {
    ...rest, database, operator: 'operator', packages: ['@perennis/sdk', '@perennis/agent', '@perennis/providers'],
    firstStartedAt: events(storage, 'life.started')[0]?.at ?? null,
    episodes: events(storage, 'run.started').filter(({ payload }) => (payload as { name?: string }).name === 'episode').length,
    goal, progress: goal && goalProgress(storage, goal), strategyHistory: [...strategy.values()],
    milestones: events(storage, 'app.self.rolled_back', 'app.self.rejected', 'app.learning.acquired')
      .slice(-10).map(({ id, type, payload }) => {
        const detail = payload as { proposalId?: string; reason?: string; learningId?: string };
        return { id, type, proposalId: detail.proposalId ?? null, reason: detail.reason ?? null, learningId: detail.learningId ?? null };
      }),
  };
}
