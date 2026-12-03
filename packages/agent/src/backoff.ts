import type { Storage } from '@perennis/storage';
import { activeGoal, goalProgress } from './goals.ts';
import type { EpisodeNarrative } from './narrative.ts';

export interface IdleBackoffOptions { enabled?: boolean; afterEpisodes?: number; maxIntervalMs?: number }
export interface IdleNotice { episodes: number; nextIntervalMs: number; reason: string }
type IdleSignals = { messageSeq: number; progress: string | null };

export function idleSignals(storage: Storage): IdleSignals {
  const message = storage.db.prepare("SELECT seq FROM events WHERE type='app.operator.message' ORDER BY seq DESC LIMIT 1").get();
  const goal = activeGoal(storage);
  return { messageSeq: Number(message?.seq ?? 0), progress: goal ? `${goal.goalId}:${goalProgress(storage, goal).amount}` : null };
}

export class IdleBackoff {
  readonly baseInterval: number;
  private readonly after: number;
  private readonly max: number;
  private signals: IdleSignals;
  private streak = 0;
  interval: number;

  constructor(interval: number, options: IdleBackoffOptions, initial: IdleSignals) {
    this.baseInterval = interval;
    this.interval = interval;
    this.after = options.afterEpisodes ?? 3;
    this.max = Math.max(interval, options.maxIntervalMs ?? 4 * 60 * 60 * 1000);
    this.signals = initial;
  }

  observe(next: IdleSignals) {
    const reason = next.messageSeq !== this.signals.messageSeq ? 'message'
      : next.progress !== this.signals.progress ? 'progress' : null;
    this.signals = next;
    if (reason === null) return null;
    const resumed = this.interval > this.baseInterval;
    this.streak = 0;
    this.interval = this.baseInterval;
    return { reason, resumed };
  }

  complete(episode: EpisodeNarrative | null, changed: boolean): IdleNotice | null {
    const qualifies = episode && (episode.status === 'invalid_plan' || episode.status === 'invalid_reflection' ||
      episode.status === 'reflected' && episode.strategyUpdate !== 'continue');
    if (!episode || !qualifies || changed || episode.messages.read > 0) {
      this.streak = 0;
      return null;
    }
    this.streak++;
    const next = Math.min(this.interval * 2, this.max);
    if (this.streak < this.after || next === this.interval) return null;

    this.interval = next;
    return { episodes: this.streak, nextIntervalMs: next, reason: episode.conclusion ?? episode.problem ?? '连续多轮没有进展' };
  }
}

export function currentIdleBackoff(storage: Storage): IdleNotice | null {
  const row = storage.db.prepare(`
    SELECT type, payload FROM events WHERE type IN ('app.agent.idle','app.agent.resumed','app.agent.started')
    ORDER BY seq DESC LIMIT 1
  `).get();
  return row?.type === 'app.agent.idle' ? JSON.parse(String(row.payload)) as IdleNotice : null;
}
