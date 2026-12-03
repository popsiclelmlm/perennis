import type { JsonValue } from '@perennis/protocol';
import type { Storage } from '@perennis/storage';

interface GoalViewRow {
  id: string;
  title: string;
  rationale: string;
  capability: string;
  status: string;
  created_at: number;
  observation_seq: number;
  observation_id: string;
  observation_source: string;
  observation_timestamp: number;
  observation_payload: string;
  evidence_id: string | null;
  evidence_type: string | null;
  evidence_timestamp: number | null;
  evidence_payload: string | null;
  work_status: string;
  attempts: number;
  failures: number;
  last_error: string | null;
  available_at: number;
}

export function readGoals(storage: Storage, goalId?: string) {
  const version = Number(storage.db.prepare('PRAGMA user_version').get()?.user_version);
  if (version < 2) return [];
  const attemptColumns = version >= 4 ? 'work.failure_count AS failures, work.last_error' : '0 AS failures, NULL AS last_error';
  const rows = storage.db.prepare(`
    SELECT goal.id, goal.title, goal.rationale, goal.capability, goal.status, goal.created_at,
      observation.seq AS observation_seq, observation.id AS observation_id, observation.source AS observation_source,
      observation.timestamp AS observation_timestamp, observation.payload AS observation_payload,
      evidence.id AS evidence_id, evidence.type AS evidence_type, evidence.timestamp AS evidence_timestamp,
      evidence.payload AS evidence_payload, work.status AS work_status, work.attempts, work.available_at, ${attemptColumns}
    FROM goals AS goal
    JOIN cognition_work AS work ON work.observation_seq = goal.observation_seq
    JOIN events AS observation ON observation.seq = goal.observation_seq
    LEFT JOIN events AS evidence ON evidence.id = goal.evidence_event_id
    WHERE (? IS NULL OR goal.id = ?)
    ORDER BY goal.created_at DESC, goal.observation_seq DESC
  `).all(goalId ?? null, goalId ?? null) as unknown as GoalViewRow[];

  const scope = storage.memory.governance.scope(storage.readRuntime()?.identity_id ?? '');
  return rows.filter((row) => {
    if (!scope.allows('event', row.observation_id)) return false;
    const evidence = row.evidence_id && storage.readEvent(row.evidence_id);
    return !evidence || storage.memory.canDiscloseEvent(evidence);
  }).map((row) => ({
    id: row.id,
    title: row.title,
    rationale: row.rationale,
    capability: row.capability,
    status: row.status,
    createdAt: row.created_at,
    origin: {
      type: 'autonomous',
      eventId: row.observation_id,
      seq: row.observation_seq,
      source: row.observation_source,
      timestamp: row.observation_timestamp,
      payload: JSON.parse(row.observation_payload) as JsonValue,
    },
    evidence: row.evidence_payload === null ? null : {
      eventId: row.evidence_id,
      type: row.evidence_type,
      timestamp: row.evidence_timestamp,
      payload: JSON.parse(row.evidence_payload) as JsonValue,
    },
    work: {
      status: row.work_status,
      attempts: row.attempts,
      failures: row.failures,
      lastError: row.last_error,
      availableAt: row.work_status === 'pending' ? row.available_at : null,
    },
  }));
}
