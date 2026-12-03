// B 线治理事件与策略 v2 的共享定义：@perennis/sdk 写入，B3 的 policy check / audit 工具读取。
import { z } from 'zod';
import { resourceAmountsSchema } from './memory.ts';
import type { ResourceAmounts } from './memory.ts';

export const riskLevels = ['read', 'low', 'medium', 'high'] as const;
export type RiskLevel = typeof riskLevels[number];

/** 风险等级的序：read < low < medium < high */
export function riskRank(risk: RiskLevel): number {
  return riskLevels.indexOf(risk);
}

export const governanceEventTypes = {
  policyLoaded: 'policy.loaded',
  runStarted: 'run.started',
  runFinished: 'run.finished',
  actionIntended: 'action.intended',
  actionCompleted: 'action.completed',
  actionFailed: 'action.failed',
  actionDenied: 'action.denied',
  actionIndeterminate: 'action.indeterminate',
  actionApprovalRequested: 'action.approval_requested',
  actionApproved: 'action.approved',
  actionRejected: 'action.rejected',
  actionApprovalExpired: 'action.approval_expired',
  actionApprovalCancelled: 'action.approval_cancelled',
  /** B2：工具定义哈希被固定（首次使用，或策略 definitionSha256 批准了新定义） */
  toolPinned: 'tool.pinned',
  /** B2：启动时发现工具定义与固定的哈希不符；该工具的调用一律拒绝 definition_changed */
  toolDefinitionChanged: 'tool.definition_changed',
} as const;

/** 工具名：小写开头，最长 64 字符；MCP 工具为 mcp.<server>.<tool> */
export const toolNamePattern = /^[a-z][a-z0-9_.-]{0,63}$/;
/** 策略里的工具键：工具名，或 "mcp.<server>.*" 这样以 ".*" 结尾的前缀通配 */
export const policyToolKeyPattern = /^(?:[a-z][a-z0-9_.-]{0,63}|mcp\.[a-z0-9_-]{1,32}\.\*)$/;

export interface PolicyToolRule {
  allow: boolean;
  approval?: 'required' | 'never';
  risk?: RiskLevel;
  maxPerHour?: number;
  reserve?: ResourceAmounts;
  /** B2：固定工具定义 */
  definitionSha256?: string;
}

export interface PolicyV2 {
  version: 2;
  budget: { daily: ResourceAmounts; perRun?: ResourceAmounts };
  /** 键是工具名或 "mcp.<server>.*"；未列出的一律拒绝 */
  tools: Record<string, PolicyToolRule>;
  /** 高于此等级的工具即使列出也拒绝 */
  maxRisk: RiskLevel;
  approvalAboveRisk?: RiskLevel;
}

const riskSchema = z.enum(riskLevels);

export const policyToolRuleSchema = z.strictObject({
  allow: z.boolean(),
  approval: z.enum(['required', 'never']).optional(),
  risk: riskSchema.optional(),
  maxPerHour: z.int().positive().optional(),
  reserve: resourceAmountsSchema.optional(),
  definitionSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});

export const policyV2Schema = z.strictObject({
  version: z.literal(2),
  budget: z.strictObject({ daily: resourceAmountsSchema, perRun: resourceAmountsSchema.optional() }),
  tools: z.record(z.string().regex(policyToolKeyPattern, 'Expected a tool name or mcp.<server>.*'), policyToolRuleSchema),
  maxRisk: riskSchema,
  approvalAboveRisk: riskSchema.optional(),
});

// 编译期检查：schema 推导出的类型与手写接口一致
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const policyShapeMatches: Same<z.infer<typeof policyV2Schema>, PolicyV2> = true;
void policyShapeMatches;

const id = z.string().regex(/\S/);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

export const runStartedPayloadSchema = z.strictObject({
  runId: id, name: z.string(), leaseId: id, budget: resourceAmountsSchema, expiresAt: z.int(),
});

export const runFinishedPayloadSchema = z.strictObject({
  runId: id,
  status: z.enum(['completed', 'aborted', 'failed', 'interrupted']),
  reason: z.string().optional(),
  error: z.string().optional(),
  /** 运行内所有子租约的实际用量合计；父租约延后结算时为 null */
  consumed: resourceAmountsSchema.nullable(),
});

export const actionIntendedPayloadSchema = z.strictObject({
  tool: z.string().regex(toolNamePattern), callId: id, runId: id, idempotencyKey: id, argsSha256: sha256,
  risk: riskSchema, idempotent: z.boolean(), leaseId: id, reserve: resourceAmountsSchema,
  /** B2：宿主开启 replayIdempotent 且工具幂等时记录参数原文，供崩溃后重放 */
  args: z.json().optional(),
  /** B2：重放时指向被重放的原 action.intended */
  replayOf: id.optional(),
});

export const toolPinnedPayloadSchema = z.strictObject({
  tool: z.string().regex(toolNamePattern), sha256, source: z.enum(['first_use', 'policy']),
});

export const toolDefinitionChangedPayloadSchema = z.strictObject({
  tool: z.string().regex(toolNamePattern), expectedSha256: sha256, actualSha256: sha256, source: z.enum(['first_use', 'policy']),
});

export const actionIndeterminatePayloadSchema = z.strictObject({
  tool: z.string().regex(toolNamePattern), callId: id, runId: id, idempotencyKey: id, idempotent: z.boolean(),
  intendedEventId: id, leaseId: id, phase: z.literal('approval').optional(),
});

export const actionApprovalRequestedPayloadSchema = z.strictObject({
  callId: id, tool: z.string().regex(toolNamePattern), args: z.json(),
  risk: riskSchema, rationale: z.string(), expiresAt: z.int(),
  runId: id.optional(), leaseId: id.optional(), idempotencyKey: id.optional(), idempotent: z.boolean().optional(),
});

export const actionApprovedPayloadSchema = z.strictObject({ callId: id, note: z.string().optional() });
export const actionRejectedPayloadSchema = z.strictObject({ callId: id, reason: z.string().min(1) });
