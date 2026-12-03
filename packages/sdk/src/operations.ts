import { actionApprovalRequestedPayloadSchema } from '@perennis/protocol';
import type { JsonValue } from '@perennis/protocol';
import type { Storage } from '@perennis/storage';
import { pendingApprovals } from './approvals.ts';

const terminal = ['action.approved', 'action.rejected', 'action.approval_expired', 'action.approval_cancelled'];

export function approvalQueue(storage: Storage, now = Date.now()) {
  const pending = pendingApprovals(storage, now);
  const history = storage.db.prepare(`
    SELECT r.payload AS request, t.type, t.timestamp, t.payload AS decision FROM events t
    JOIN events r ON r.type = 'action.approval_requested'
      AND json_extract(r.payload, '$.callId') = json_extract(t.payload, '$.callId')
    WHERE t.type IN (${terminal.map(() => '?').join(',')}) ORDER BY t.seq DESC LIMIT 200
  `).all(...terminal).map(({ request, type, timestamp, decision }) => ({
    request: actionApprovalRequestedPayloadSchema.parse(JSON.parse(String(request))), type, timestamp,
    decision: JSON.parse(String(decision)) as Record<string, JsonValue>,
  }));
  return { pending, history };
}

export function recentToolOutcomes(storage: Storage, since: number) {
  return storage.db.prepare(`
    SELECT json_extract(payload, '$.tool') AS tool, type,
      COALESCE(json_extract(payload, '$.code'), json_extract(payload, '$.reason')) AS reason,
      COUNT(*) AS count FROM events WHERE timestamp >= ?
      AND type IN ('action.completed', 'action.failed', 'action.denied', 'action.indeterminate')
      AND json_type(payload, '$.tool') = 'text'
    GROUP BY tool, type, reason ORDER BY tool, type, reason
  `).all(since);
}
