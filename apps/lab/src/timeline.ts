import type { SequencedEvent } from '@perennis/protocol';
import type { Storage } from '@perennis/storage';

const maxSummary = 140;

function summary(event: SequencedEvent): string {
  const text = JSON.stringify(event.payload);
  return text.length > maxSummary ? `${text.slice(0, maxSummary - 1)}…` : text;
}

/**
 * 以缩进树展示一条因果链：
 *   --correlation <id>  该关联 ID 下的全部事件（通常是一条观察）
 *   --wake <id>         一次唤醒：唤醒本身的认知事件，加上它处理的每条观察
 * 子事件按 causationId 缩进在原因事件之下。
 */
export function timeline(storage: Storage, query: { correlation?: string; wake?: string }): string[] {
  const correlations = new Set<string>();
  if (query.correlation) correlations.add(query.correlation);
  if (query.wake) {
    const wake = storage.db.prepare('SELECT id, policy, reason, started_at, finished_at, status FROM wakes WHERE id = ?').get(query.wake);
    if (!wake) throw new Error(`Unknown wake ${query.wake}`);
    correlations.add(query.wake);
    const items = storage.db.prepare(`
      SELECT e.id FROM wake_items wi JOIN events e ON e.seq = wi.observation_seq WHERE wi.wake_id = ?
    `).all(query.wake) as { id: string }[];
    for (const item of items) correlations.add(item.id);
  }
  if (!correlations.size) throw new Error('Pass --correlation <id> or --wake <id>');

  const placeholders = [...correlations].map(() => '?').join(', ');
  const rows = storage.db.prepare(`SELECT seq FROM events WHERE correlation_id IN (${placeholders}) ORDER BY seq`)
    .all(...correlations) as { seq: number }[];
  const events = rows.map((row) => storage.readEvents(row.seq - 1, 1)[0]).filter((event) => storage.memory.canDiscloseEvent(event));
  const depth = new Map<string, number>();
  const start = events[0]?.timestamp ?? 0;
  return events.map((event) => {
    const level = event.causationId && depth.has(event.causationId) ? depth.get(event.causationId)! + 1 : 0;
    depth.set(event.id, level);
    const offset = ((event.timestamp - start) / 1000).toFixed(1).padStart(8);
    return `${String(event.seq).padStart(6)} +${offset}s ${'  '.repeat(level)}${event.type} [${event.source}] ${summary(event)}`;
  });
}
