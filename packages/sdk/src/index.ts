// @perennis/sdk：治理型常驻智能体的嵌入式运行时
import { createAgentHost as create } from './host.ts';
import { loadPolicy as load } from './policy.ts';
import type { CreateAgentHost, LoadPolicy } from './types.ts';

export type * from './types.ts';
export { canonicalJson, toolDefinitionSha256 } from './policy.ts';
// B3：策略检查与解释用到的只读工具（增量导出）
export { findRule, matchRule, readPolicy, sha256 } from './policy.ts';
export type { LoadedPolicy, RuleMatch } from './policy.ts';
export { explainTool } from './explain.ts';
export type { Explanation, ExplainInput } from './explain.ts';
export { governanceEventTypes } from '@perennis/protocol';

export const createAgentHost: CreateAgentHost = create;
export const loadPolicy: LoadPolicy = load;
/** B2：注册前检查参数 schema 是否只用了支持的关键字（@perennis/mcp 用它在连接时筛掉无法治理的工具） */
export { assertSupportedSchema } from './json-schema.ts';
export { approvalDecision, decideApproval, pendingApprovals, requestApproval } from './approvals.ts';
export type { ApprovalRequest } from './approvals.ts';
export { approvalQueue, recentToolOutcomes } from './operations.ts';
