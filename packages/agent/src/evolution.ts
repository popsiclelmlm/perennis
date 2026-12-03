import { addDecimal, formatDecimal, parseDecimal } from '@perennis/storage';
import type { Storage } from '@perennis/storage';
import { calibration } from './calibration.ts';
import type { CalibrationSample } from './calibration.ts';
import { events } from './events.ts';
import { proposalSchema } from './self/proposal.ts';
import { episodeReflectedSchema } from './loop.ts';

export function evolutionStats(storage: Storage) {
  const eventHistory = events(storage, 'app.episode.started', 'app.episode.reflected', 'run.finished',
    'action.denied', 'action.completed', 'action.failed', 'action.indeterminate');
  const episodes = new Map<string, { version: string; failed: boolean; sample?: CalibrationSample; progress: string; actions: number; denied: number }>();
  for (const { correlationId, type, payload } of eventHistory) {
    if (!correlationId) continue;
    if (type === 'app.episode.started') {
      episodes.set(correlationId, { version: (payload as { codeVersion: string }).codeVersion,
        failed: true, progress: '0', actions: 0, denied: 0 });
      continue;
    }
    const episode = episodes.get(correlationId);
    if (!episode) continue;
    if (type === 'app.episode.reflected') {
      const result = episodeReflectedSchema.parse(payload);
      episode.sample = { confidence: result.plan.prediction.confidence, succeeded: result.reflection.succeeded };
      episode.progress = result.progressUsd;
    } else if (type === 'run.finished') {
      episode.failed = (payload as { status: string }).status !== 'completed' || !episode.sample?.succeeded;
    } else {
      episode.actions++;
      if (type === 'action.denied') episode.denied++;
    }
  }
  const tokens = new Map(storage.db.prepare(`
    SELECT correlation_id AS id, SUM(input_tokens+cache_read_tokens+output_tokens) AS tokens
    FROM usage_ledger WHERE correlation_id IS NOT NULL GROUP BY correlation_id
  `).all().map((row) => [String(row.id), Number(row.tokens)]));
  const versions = new Map<string, { episodes: number; failed: number; progress: string; tokens: number; actions: number; denied: number; samples: CalibrationSample[] }>();
  for (const [correlationId, episode] of episodes) {
    const item = versions.get(episode.version) ?? { episodes: 0, failed: 0, progress: '0', tokens: 0, actions: 0, denied: 0, samples: [] };
    item.episodes++;
    item.failed += Number(episode.failed);
    item.progress = formatDecimal(addDecimal(parseDecimal(item.progress), parseDecimal(episode.progress)));
    item.tokens += tokens.get(correlationId) ?? 0;
    item.actions += episode.actions;
    item.denied += episode.denied;
    if (episode.sample) item.samples.push(episode.sample);
    versions.set(episode.version, item);
  }
  return [...versions].map(([codeVersion, { episodes, failed, progress, tokens, actions, denied, samples }]) => ({
    codeVersion, episodes, tokens, progressUsd: progress, progressPerKToken: tokens ? Number(progress) * 1000 / tokens : null,
    brier: calibration(samples, Math.max(1, samples.length)).brier, failureRate: failed / episodes, deniedRate: actions ? denied / actions : null,
  }));
}

const gateNames = ['motivation', 'clean_apply', 'patch_paths', 'pnpm_check', 'a_line_hash', 'operator_approval',
  'cassette_regression', 'daily_limit', 'patch_integrity', 'base_version'];
const failures: Record<string, string> = {
  invalid_motivation: 'motivation', apply_conflict: 'clean_apply', patch_paths_changed: 'patch_paths',
  dependency_install_failed: 'pnpm_check', checks_failed: 'pnpm_check', a_line_changed: 'a_line_hash',
  operator_rejected: 'operator_approval', operator_approval_expired: 'operator_approval',
  regression_failed: 'cassette_regression', daily_limit: 'daily_limit', checks_changed_patch: 'patch_integrity', base_changed: 'base_version',
};

export function evolutionOverview(storage: Storage) {
  type Outcome = { proposalId: string; callId?: string; reason?: string; gates?: string[];
    from?: string; to?: string; codeVersion?: string; healthy?: boolean };
  const history = events(storage, 'app.self.proposed', 'app.self.awaiting_approval', 'app.self.rejected',
    'app.self.merged', 'app.self.activated', 'app.self.rolled_back', 'app.self.rollback_result');
  const byId = new Map<string, typeof history>();
  for (const event of history) {
    const { proposalId } = event.payload as Outcome;
    const list = byId.get(proposalId) ?? [];
    list.push(event);
    byId.set(proposalId, list);
  }
  const proposals = history.filter((event) => event.type === 'app.self.proposed').slice(-200).reverse().map((event) => {
    const proposal = proposalSchema.parse(event.payload);
    const records = byId.get(proposal.proposalId) ?? [];
    const find = (type: string) => records.findLast((row) => row.type === type)?.payload as Outcome | undefined;
    const review = find('app.self.awaiting_approval');
    const rejected = find('app.self.rejected');
    const merged = find('app.self.merged');
    const passed = new Set(merged?.gates ?? []);
    const gates = gateNames.map((name) => ({
      name, status: name === failures[rejected?.reason ?? ''] ? 'failed' : passed.has(name) ? 'passed'
        : name === 'operator_approval' && passed.has('unprotected_paths') ? 'not_required'
          : name === 'operator_approval' && review && !merged && !rejected ? 'awaiting' : 'unrecorded',
    }));
    return { proposal, at: event.at, status: merged ? 'merged' : rejected ? 'rejected' : review ? 'awaiting' : 'proposed',
      approval: review?.callId ?? null, reason: rejected?.reason ?? null, gates };
  });
  const versions = history.filter((event) => event.type === 'app.self.merged').slice(-200).reverse().map((event) => {
    const merged = event.payload as Outcome;
    const records = byId.get(merged.proposalId) ?? [];
    const rolledBack = records.some((item) => item.type === 'app.self.rolled_back');
    const activated = records.some((item) => item.type === 'app.self.activated');
    const rollback = records.findLast((item) => item.type === 'app.self.rollback_result')?.payload as Outcome | undefined;
    return { proposalId: merged.proposalId, from: merged.from, to: merged.to, at: event.at,
      health: rolledBack ? false : activated ? true : null, rolledBack, rollbackHealthy: rollback?.healthy ?? null };
  });
  return { proposals, versions, comparison: evolutionStats(storage) };
}
