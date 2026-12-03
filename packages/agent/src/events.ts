import { newEvent } from '@perennis/protocol';
import type { JsonValue } from '@perennis/protocol';
import type { Storage } from '@perennis/storage';

export interface AgentEvent {
  seq: number;
  id: string;
  type: string;
  at: number;
  correlationId: string | null;
  payload: JsonValue;
}

export function events(storage: Storage, ...types: string[]): AgentEvent[] {
  const filter = types.length ? `WHERE type IN (${types.map(() => '?').join(',')})` : '';
  return storage.db.prepare(`SELECT seq, id, type, timestamp, correlation_id, payload FROM events ${filter} ORDER BY seq`)
    .all(...types).map((row) => ({
      seq: Number(row.seq), id: String(row.id), type: String(row.type), at: Number(row.timestamp),
      correlationId: row.correlation_id as string | null, payload: JSON.parse(String(row.payload)) as JsonValue,
    }));
}

export function recordAgentEvent(storage: Storage, type: `app.${string}`, payload: JsonValue, runId?: string,
  metadata: { source?: string; now?: number } = {}): string {
  const parent = runId ? storage.db.prepare(`
    SELECT id, correlation_id FROM events WHERE type='run.started' AND json_extract(payload,'$.runId')=?
  `).get(runId) : undefined;
  const event = newEvent(type, metadata.source ?? 'agent', metadata.now ?? Date.now(), payload);
  storage.append(parent ? { ...event, correlationId: String(parent.correlation_id), causationId: String(parent.id) } : event);
  return event.id;
}
