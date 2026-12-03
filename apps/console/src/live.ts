// 控制台的实时感知数据：进程健康、此刻在做什么、今日用量。只读查询，常驻进程离线时也能用。
import type { Storage } from '@perennis/storage';

const hourMs = 3_600_000;
const dayMs = 24 * hourMs;

/** 视为故障、需要提醒操作员的事件 */
export const failureTypes = [
  'life.degraded', 'sensor.failed', 'action.failed', 'cognition.failed', 'chat.failed', 'goal.failed', 'config.rejected',
] as const;

type Row = { seq: number; type: string; timestamp: number; correlation_id: string | null; payload: string };

function parse(payload: string): Record<string, unknown> {
  try {
    const value = JSON.parse(payload) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function clip(value: unknown, limit = 160): string {
  const text = typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value);
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** 事件按追加顺序写入、时间戳基本单调：二分找到第一条时间不早于 time 的序号，之后的查询走主键范围 */
export function firstSeqAtOrAfter(storage: Storage, time: number): number {
  const bounds = storage.db.prepare('SELECT COALESCE(MIN(seq), 0) AS low, COALESCE(MAX(seq), 0) AS high FROM events').get() as { low: number; high: number };
  const at = storage.db.prepare('SELECT timestamp FROM events WHERE seq >= ? ORDER BY seq LIMIT 1');
  let low = bounds.low;
  let high = bounds.high + 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const row = at.get(middle) as { timestamp: number } | undefined;
    if (!row || row.timestamp >= time) high = middle;
    else low = middle + 1;
  }
  return low;
}

function describeFailure(row: Row): string {
  const payload = parse(row.payload);
  switch (row.type) {
    case 'sensor.failed': return `订阅源 ${clip(payload.feed, 40)} 抓取失败：${clip(payload.error)}`;
    case 'action.failed': return `工具 ${clip(payload.tool, 40)} 执行失败：${clip(payload.reason ?? payload.error ?? payload.code)}`;
    case 'cognition.failed': return `模型调用失败：${clip(payload.code ?? payload.error)}`;
    case 'chat.failed': return `对话回复失败：${clip(payload.reason)}`;
    case 'goal.failed': return `目标失败：${clip(payload.reason ?? payload.title)}`;
    case 'config.rejected': return `配置未生效：${clip(payload.error, 240)}`;
    case 'life.degraded': return `运行时异常退出：${clip(payload.error)}`;
    default: return row.type;
  }
}

export function liveSnapshot(storage: Storage, now: number, lastHeartbeatAt: number | null, online: boolean) {
  const db = storage.db;
  const daySeq = firstSeqAtOrAfter(storage, now - dayMs);

  // ---- 健康 ----
  const placeholders = failureTypes.map(() => '?').join(',');
  const failures = (db.prepare(`SELECT seq, type, timestamp, correlation_id, payload FROM events
    WHERE seq >= ? AND type IN (${placeholders}) ORDER BY seq DESC LIMIT 8`).all(daySeq, ...failureTypes) as Row[])
    .map((row) => ({ seq: row.seq, type: row.type, at: row.timestamp, text: describeFailure(row) }));
  const failuresLastHour = Number((db.prepare(`SELECT COUNT(*) AS n FROM events WHERE seq >= ? AND type IN (${placeholders})`)
    .get(firstSeqAtOrAfter(storage, now - hourMs), ...failureTypes) as { n: number }).n);

  // ---- 此刻在做什么 ----
  const queue = db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN available_at <= ? THEN 1 ELSE 0 END), 0) AS ready,
      COALESCE(SUM(CASE WHEN available_at > ? THEN 1 ELSE 0 END), 0) AS deferred
    FROM cognition_work WHERE status = 'pending'`).get(now, now) as { ready: number; deferred: number };
  const unanswered = Number((db.prepare(`SELECT COUNT(*) AS n FROM events m WHERE m.seq >= ? AND m.type = 'chat.message'
    AND NOT EXISTS (SELECT 1 FROM events r WHERE r.seq > m.seq AND r.correlation_id = m.id AND r.type IN ('chat.replied','chat.failed'))`)
    .get(daySeq) as { n: number }).n);

  let current: null | {
    since: number; model: string; correlationId: string | null; subject: string; kind: 'chat' | 'observation' | 'other';
    steps: { type: string; tool: string; at: number }[];
  } = null;
  const requested = db.prepare(`SELECT seq, type, timestamp, correlation_id, payload FROM events
    WHERE type = 'cognition.requested' ORDER BY seq DESC LIMIT 1`).get() as Row | undefined;
  if (online && requested) {
    const closed = db.prepare(`SELECT 1 FROM events WHERE seq > ? AND type IN ('cognition.completed','cognition.failed')
      AND correlation_id IS ? LIMIT 1`).get(requested.seq, requested.correlation_id);
    if (!closed) {
      const originRow = requested.correlation_id
        ? db.prepare('SELECT seq FROM events WHERE id = ?').get(requested.correlation_id) as { seq: number } | undefined
        : undefined;
      const originEvent = originRow ? storage.readEvents(originRow.seq - 1, 1)[0] : undefined;
      // 记忆治理开启时，不披露被访问控制挡住的内容
      const origin = originEvent && storage.memory.canDiscloseEvent(originEvent)
        ? { type: originEvent.type, payload: JSON.stringify(originEvent.payload) } : undefined;
      const originPayload = origin ? parse(origin.payload) : {};
      const kind = origin?.type === 'chat.message' ? 'chat' : origin?.type === 'perception.observed' ? 'observation' : 'other';
      const data = (originPayload.data ?? {}) as Record<string, unknown>;
      const path = typeof originPayload.path === 'string' ? originPayload.path : typeof data.path === 'string' ? data.path : null;
      const title = typeof originPayload.title === 'string' ? originPayload.title : typeof data.title === 'string' ? data.title : null;
      const subject = typeof originPayload.text === 'string' ? originPayload.text
        : path ? `文件 ${path} 变化`
          : title ? `新条目：${title}`
            : clip(originPayload.type ?? origin?.type ?? '');
      const steps = (db.prepare(`SELECT seq, type, timestamp, correlation_id, payload FROM events WHERE seq > ? AND correlation_id IS ?
        AND (type LIKE 'action.%' OR type LIKE 'goal.%') ORDER BY seq LIMIT 20`).all(requested.seq, requested.correlation_id) as Row[])
        .map((row) => ({ type: row.type, tool: clip(parse(row.payload).tool ?? parse(row.payload).capability ?? '', 60), at: row.timestamp }));
      current = {
        since: requested.timestamp, model: clip(parse(requested.payload).model, 80), correlationId: requested.correlation_id,
        subject: clip(subject, 200), kind, steps,
      };
    }
  }

  // ---- 今日用量（UTC 自然日，与预算周期一致），按小时分桶 ----
  const dayStart = Date.parse(`${new Date(now).toISOString().slice(0, 10)}T00:00:00.000Z`);
  const todaySeq = firstSeqAtOrAfter(storage, dayStart);
  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, requests: 0, tokens: 0, units: 0, wakes: 0 }));
  const bucket = (time: number) => hours[Math.min(23, Math.max(0, Math.floor((time - dayStart) / hourMs)))];
  for (const row of db.prepare(`SELECT timestamp, type, payload FROM events WHERE seq >= ?
      AND type IN ('cognition.completed','cognition.failed','resource.settled')`).iterate(todaySeq) as Iterable<Row>) {
    if (row.timestamp < dayStart) continue;
    const payload = parse(row.payload);
    const slot = bucket(row.timestamp);
    if (row.type === 'resource.settled') slot.units += Number(payload.actual) || 0;
    else {
      slot.wakes += 1;
      slot.requests += Number(payload.modelRequests) || 0;
      slot.tokens += Number(payload.totalTokens) || 0;
    }
  }
  const totals = hours.reduce((sum, slot) => ({
    requests: sum.requests + slot.requests, tokens: sum.tokens + slot.tokens, units: sum.units + slot.units, wakes: sum.wakes + slot.wakes,
  }), { requests: 0, tokens: 0, units: 0, wakes: 0 });

  return {
    health: {
      online,
      heartbeatAgeMs: lastHeartbeatAt === null ? null : Math.max(0, now - lastHeartbeatAt),
      failures,
      failuresLastHour,
    },
    activity: { queue: { ready: Number(queue.ready), deferred: Number(queue.deferred) }, unansweredChats: unanswered, current },
    usage: { dayStart, hours, totals },
  };
}
