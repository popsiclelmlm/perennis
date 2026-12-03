import { actionApprovalRequestedPayloadSchema, governanceEventTypes as types, newEvent, riskRank } from '@perennis/protocol';
import type { JsonValue, PolicyToolRule, PolicyV2, RiskLevel } from '@perennis/protocol';
import type { Storage } from '@perennis/storage';

export function requiresApproval(policy: PolicyV2, rule: PolicyToolRule, risk: RiskLevel): boolean {
  return rule.approval === 'required' || policy.approvalAboveRisk !== undefined &&
    riskRank(risk) > riskRank(policy.approvalAboveRisk);
}

export type ApprovalRequest = ReturnType<typeof actionApprovalRequestedPayloadSchema.parse>;
type ApprovalRow = { id: string; correlation_id: string | null; payload: string };

const unresolved = `
  NOT EXISTS (
    SELECT 1 FROM events d WHERE d.type IN ('action.approved','action.rejected','action.approval_cancelled',
      'action.approval_expired','action.indeterminate','action.denied','action.intended')
      AND json_extract(d.payload,'$.callId')=json_extract(r.payload,'$.callId'))
  AND NOT EXISTS (
    SELECT 1 FROM events f WHERE f.type='run.finished' AND json_extract(f.payload,'$.runId')=json_extract(r.payload,'$.runId'))
`;

export function pendingApprovals(storage: Storage, now = Date.now()): ApprovalRequest[] {
  return storage.db.prepare(`
    SELECT r.payload FROM events r WHERE r.type=? AND json_extract(r.payload,'$.expiresAt')>? AND ${unresolved} ORDER BY r.seq
  `).all(types.actionApprovalRequested, now).map(({ payload }) => actionApprovalRequestedPayloadSchema.parse(JSON.parse(String(payload))));
}

export function approvalDecision(storage: Storage, callId: string): 'approved' | 'rejected' | undefined {
  const row = storage.db.prepare(`
    SELECT type FROM events WHERE type IN (?,?) AND json_extract(payload,'$.callId')=? ORDER BY seq DESC LIMIT 1
  `).get(types.actionApproved, types.actionRejected, callId);
  if (row) return row.type === types.actionApproved ? 'approved' : 'rejected';
}

export function requestApproval(storage: Storage, request: ApprovalRequest, options: { now?: number; correlationId?: string; causationId?: string } = {}): string {
  const event = newEvent(types.actionApprovalRequested, 'sdk', options.now ?? Date.now(), actionApprovalRequestedPayloadSchema.parse(request));
  storage.append({ ...event, correlationId: options.correlationId, causationId: options.causationId });
  return event.id;
}

export function decideApproval(storage: Storage, callId: string, decision: 'approved' | 'rejected', text?: string, now = Date.now()): string {
  if (!callId || text !== undefined && (text.length > 2000 || !text.trim()) || decision === 'rejected' && !text) {
    throw new Error('Invalid approval decision');
  }
  return storage.transaction(() => {
    const row = storage.db.prepare(`
      SELECT r.id,r.correlation_id,r.payload FROM events r WHERE r.type=? AND json_extract(r.payload,'$.callId')=?
        AND json_extract(r.payload,'$.expiresAt')>? AND ${unresolved}
    `).get(types.actionApprovalRequested, callId, now) as ApprovalRow | undefined;
    if (!row) throw new Error('Approval request is not pending');
    const payload: Record<string, JsonValue> = { callId };
    if (text) payload[decision === 'approved' ? 'note' : 'reason'] = text;
    const event = newEvent(decision === 'approved' ? types.actionApproved : types.actionRejected, 'operator', now, payload);
    storage.append({ ...event, causationId: row.id, ...(row.correlation_id === null ? {} : { correlationId: row.correlation_id }) });
    return event.id;
  });
}
