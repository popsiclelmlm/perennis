import type { JsonValue, SequencedEvent } from '@perennis/protocol';
import type { Storage } from '@perennis/storage';
import type { EpisodePlan, Reflection } from './loop.ts';

const payload = (event?: SequencedEvent) => (event?.payload ?? {}) as Record<string, JsonValue>;

export function episodeDetail(storage: Storage, runId: string) {
  const started = storage.db.prepare(`
    SELECT id, correlation_id FROM events WHERE type = 'run.started'
      AND json_extract(payload, '$.runId') = ? AND json_extract(payload, '$.name') = 'episode'
  `).get(runId);
  if (!started || typeof started.correlation_id !== 'string') return null;
  const correlationId = started.correlation_id;
  const rows = storage.db.prepare(`
    WITH RECURSIVE leases(id) AS (
      SELECT json_extract(payload, '$.leaseId') FROM events WHERE id = ?
      UNION SELECT r.id FROM resource_leases r JOIN leases l ON r.parent_id = l.id
    )
    SELECT id FROM events WHERE correlation_id = ? OR
      (type LIKE 'resource.%' AND json_extract(payload, '$.id') IN (SELECT id FROM leases))
    ORDER BY seq
  `).all(started.id, correlationId);
  const events = rows.map(({ id }) => storage.readEvent(String(id))!).filter((event) => storage.memory.canDiscloseEvent(event));
  const begin = events.find((event) => event.id === started.id);
  if (!begin) return null;
  const find = (type: string) => events.findLast((event) => event.type === type);
  const finish = find('run.finished');
  const plan = payload(find('app.episode.planned')).plan as EpisodePlan | undefined;
  const reflection = payload(find('app.episode.reflected')).reflection as Reflection | undefined;
  const overruled = find('app.reflection.overruled');
  const invalidPlan = find('app.plan.invalid');
  const invalidReflection = find('app.reflection.invalid');
  const tools = new Map<JsonValue, SequencedEvent[]>();
  const toolCounts = { completed: 0, failed: 0, denied: 0, indeterminate: 0 };
  for (const event of events) {
    const callId = payload(event).callId;
    if (!event.type.startsWith('action.') || typeof callId !== 'string') continue;
    const group = tools.get(callId) ?? [];
    group.push(event);
    tools.set(callId, group);
    const outcome = event.type.slice('action.'.length);
    if (Object.hasOwn(toolCounts, outcome)) toolCounts[outcome as keyof typeof toolCounts]++;
  }
  const model = storage.db.prepare(`
    SELECT d.id, d.model, d.request_index AS requestIndex, d.dispatched_at AS dispatchedAt,
      u.at AS reportedAt, u.at - d.dispatched_at AS durationMs, u.input_tokens AS inputTokens,
      u.output_tokens AS outputTokens, u.cache_read_tokens AS cacheReadTokens, d.status
    FROM model_dispatches d LEFT JOIN usage_ledger u ON u.dispatch_id = d.id WHERE d.correlation_id = ?
    UNION ALL
    SELECT u.id, u.model, u.request_index, NULL, u.at, NULL, u.input_tokens, u.output_tokens,
      u.cache_read_tokens, 'reported' FROM usage_ledger u WHERE u.correlation_id = ? AND u.dispatch_id IS NULL
    ORDER BY dispatchedAt, reportedAt
  `).all(correlationId, correlationId);
  const status = finish && payload(finish).status !== 'completed' ? String(payload(finish).status)
    : reflection ? 'reflected' : invalidReflection ? 'invalid_reflection' : invalidPlan ? 'invalid_plan' : finish ? 'no_goal' : 'running';
  const summary = {
    runId, correlationId, startedAt: begin.timestamp, durationMs: finish ? finish.timestamp - begin.timestamp : null,
    status, reason: payload(finish).reason ?? payload(finish).error ?? null,
    strategy: plan?.strategyId ?? null, confidence: plan?.prediction.confidence ?? null, succeeded: reflection?.succeeded ?? null,
    overruled: Boolean(overruled), modelCalls: model.length, tokens: model.reduce((sum, row) =>
      sum + Number(row.inputTokens ?? 0) + Number(row.outputTokens ?? 0) + Number(row.cacheReadTokens ?? 0), 0),
    tools: toolCounts, codeVersion: payload(find('app.episode.started')).codeVersion ?? null,
  };
  return { summary, plan: plan ?? null, reflection: reflection ?? null, overruled: overruled?.payload ?? null,
    invalidPlan: invalidPlan?.payload ?? null, invalidReflection: invalidReflection?.payload ?? null,
    tools: [...tools].map(([callId, calls]) => {
      const intended = calls.find((event) => event.type === 'action.intended');
      const outcome = calls.findLast((event) => ['action.completed', 'action.failed', 'action.denied', 'action.indeterminate'].includes(event.type));
      const lease = payload(intended).leaseId;
      return { callId, tool: payload(calls[0]).tool, durationMs: intended && outcome ? outcome.timestamp - intended.timestamp : null,
        events: calls, ledger: typeof lease === 'string' ? events.filter((event) =>
          event.type.startsWith('resource.') && payload(event).id === lease) : [] };
    }), model, events };
}

export function listEpisodes(storage: Storage, filter: {
  status?: string; strategy?: string; after?: number; before?: number; failures?: boolean; limit?: number;
} = {}) {
  const { status, strategy, failures, after = 0, before = Number.MAX_SAFE_INTEGER, limit = 100 } = filter;
  const rows = storage.db.prepare(`
    SELECT json_extract(payload,'$.runId') AS runId FROM events
    WHERE type = 'run.started' AND json_extract(payload,'$.name') = 'episode' AND timestamp >= ? AND timestamp < ?
    ORDER BY seq DESC
  `).iterate(after, before);
  const found: NonNullable<ReturnType<typeof episodeDetail>>['summary'][] = [];
  for (const { runId } of rows) {
    if (found.length >= limit) break;
    const row = episodeDetail(storage, String(runId))?.summary;
    if (!row || status && status !== row.status || strategy && strategy !== row.strategy) continue;
    if (failures && (row.status === 'running' || row.status === 'no_goal' || row.status === 'reflected' && row.succeeded)) continue;
    found.push(row);
  }
  return found;
}
