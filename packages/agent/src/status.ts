import { pendingApprovals } from '@perennis/sdk';
import { events } from './events.ts';
import { hasLiveSession } from '@perennis/storage';
import type { Storage } from '@perennis/storage';
import { currentIdleBackoff } from './backoff.ts';
import { calibration, calibrationHistory } from './calibration.ts';
import { activeGoal, goalProgress } from './goals.ts';
import { learningAgenda } from './self/learning-agenda.ts';
import { latestEpisodeState, narrativeTime } from './narrative.ts';
import { rankStrategies, strategies } from './strategies.ts';

export function agentStatus(storage: Storage, config?: AgentTiming, now = Date.now()) {
  const goal = activeGoal(storage);
  return { goal, progress: goal && goalProgress(storage, goal), strategies: rankStrategies(strategies(storage)),
    calibration: calibration(calibrationHistory(storage)), learning: learningAgenda(storage), approvals: pendingApprovals(storage, now), ...(config ? { now: agentNow(storage, config, now) } : {}) };
}

export function agentActivity(storage: Storage, now = Date.now()) {
  const history = events(storage, 'run.started', 'run.finished', 'app.episode.started', 'app.episode.planned',
    'app.episode.reflected', 'app.plan.invalid', 'app.reflection.invalid', 'action.intended', 'action.approval_requested',
    'action.failed', 'run.aborted', 'model.failed');
  const finished = new Set(history.filter((event) => event.type === 'run.finished').map((event) => event.correlationId));
  const starts = history.filter((event) => event.type === 'run.started' && !finished.has(event.correlationId));
  const current = starts.map((event) => {
    const last = history.findLast((item) => item.correlationId === event.correlationId);
    const tokens = storage.db.prepare(`
      SELECT COALESCE(SUM(input_tokens+cache_read_tokens+output_tokens), 0) AS tokens
      FROM usage_ledger WHERE correlation_id = ?
    `).get(event.correlationId)?.tokens;
    return { since: event.at, ...(event.payload as { runId: string; name: string }), phase: last?.type, tokens: Number(tokens) };
  });
  const alerts = history.filter((event) => event.at >= now - 86_400_000 &&
    ['app.plan.invalid', 'app.reflection.invalid', 'action.failed', 'run.aborted', 'model.failed', 'run.finished'].includes(event.type) &&
    !(event.type === 'run.finished' && (event.payload as { status?: string }).status === 'completed')).slice(-8).reverse();
  return { current, alerts, pendingApprovals: pendingApprovals(storage, now).length };
}

type AgentTiming = { intervalMs: number };

export function agentNow(storage: Storage, config: AgentTiming, now = Date.now()) {
  const runtime = storage.readRuntime();
  const history = latestEpisodeState(storage);
  const { recent, alerts } = history;
  const online = runtime && hasLiveSession(runtime, now);
  const common = { recent, alerts, current: null, lastTool: null, nextAt: null };
  if (runtime?.mode === 'stopped') {
    const stopped = events(storage, 'life.shutdown').at(-1);
    const audit = stopped ? storage.readEvents(Math.max(0, stopped.seq - 2), 1)[0] : undefined;
    const browserStop = audit?.type === 'app.console.action' &&
      ['process.stop', 'runtime.stop'].includes(String((audit.payload as { action?: string }).action));
    return { ...common, state: 'stopped', headline: browserStop ? '已停止（操作员在控制台点了停止）' : '已停止（收到停止指令）' };
  }
  if (!online) return { ...common, state: 'offline', headline: runtime?.heartbeat_at
    ? '离线（进程已退出或心跳已过期）' : '离线（当前没有运行进程）' };
  if (runtime.mode === 'paused') return { ...common, state: 'paused', headline: '已暂停，等待操作员恢复' };
  if (history.current) return { ...common, state: 'running', current: history.current.narrative, lastTool: history.current.lastTool,
    headline: history.current.narrative.headline };
  const idle = currentIdleBackoff(storage);
  const nextAt = recent?.endedAt === undefined ? null : recent.endedAt + (idle?.nextIntervalMs ?? config.intervalMs);
  if (idle) return { ...common, state: 'waiting', nextAt, headline: `等待操作员：${idle.reason}` };
  return { ...common, state: 'between', nextAt, headline: nextAt === null ? '在线，等待第一轮'
    : `两轮之间，预计 ${narrativeTime(nextAt)} 开始下一轮` };
}
