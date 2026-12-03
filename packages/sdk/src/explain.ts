// 策略解释：只看策略文件和工具声明，给出放行 / 拒绝和依据的规则。
// 判定顺序与宿主授权阶段（host.ts 的 authorize）的静态部分一致：
// 规则存在且 allow → 风险取声明与策略较高者（riskFromPolicy 时只取策略，没写按 high）、不超过 maxRisk → 定义哈希（若固定）。
// 参数 schema、频率上限、预算要到运行时才能判定，作为 runtimeChecks 列出，不参与结论。
import { riskRank } from '@perennis/protocol';
import type { PolicyToolRule, PolicyV2, ResourceAmounts, RiskLevel } from '@perennis/protocol';
import { requiresApproval } from './approvals.ts';
import { maxAmounts } from './amounts.ts';
import { matchRule } from './policy.ts';
import type { DenialReason } from './types.ts';

export interface ExplainInput {
  /** 代码里声明的风险等级；缺省 read（最低，只看策略） */
  declaredRisk?: RiskLevel;
  /** 与 ToolDefinition.riskFromPolicy 相同：只取策略风险，策略没写按 high（@perennis/mcp 注册的工具都是这样） */
  riskFromPolicy?: boolean;
  /** 工具定义的哈希（toolDefinitionSha256）；策略固定了定义时用来比对 */
  definitionSha256?: string;
  /** 代码里声明的每次预留量；缺省 { units: 1 }，与宿主一致 */
  reserve?: ResourceAmounts;
}

export interface Explanation {
  tool: string;
  decision: 'allow' | 'deny' | 'approval';
  /** 拒绝时的原因，取值与 SDK 的 DenialReason 一致 */
  reason?: Extract<DenialReason, 'policy' | 'definition_changed'>;
  /** 一句话说明结论 */
  detail: string;
  /** 依据的规则；未命中任何规则时为 null（默认拒绝） */
  rule: { key: string; match: 'exact' | 'prefix'; value: PolicyToolRule } | null;
  risk: { declared: RiskLevel; policy: RiskLevel | null; effective: RiskLevel; max: RiskLevel; fromPolicy: boolean };
  definition: { pinned: string | null; provided: string | null; matches: boolean | null };
  /** 运行时才能判定的条件，放行结论以它们都满足为前提 */
  runtimeChecks: string[];
}

function describeAmounts(amounts: ResourceAmounts): string {
  return Object.entries(amounts).filter(([, value]) => value !== undefined).map(([key, value]) => `${key} ${value}`).join(', ');
}

export function explainTool(policy: PolicyV2, tool: string, input: ExplainInput = {}): Explanation {
  const declared = input.declaredRisk ?? 'read';
  const provided = input.definitionSha256 ?? null;
  const found = matchRule(policy, tool);
  const rule = found ? { key: found.key, match: found.match, value: found.rule } : null;
  const policyRisk = found?.rule.risk ?? null;
  const fromPolicy = input.riskFromPolicy === true;
  const effective: RiskLevel = fromPolicy ? policyRisk ?? 'high'
    : policyRisk !== null && riskRank(policyRisk) > riskRank(declared) ? policyRisk : declared;
  const pinned = found?.rule.definitionSha256 ?? null;
  const base = {
    tool, rule,
    risk: { declared, policy: policyRisk, effective, max: policy.maxRisk, fromPolicy },
    definition: { pinned, provided, matches: pinned === null || provided === null ? null : pinned === provided },
  };
  const deny = (reason: Explanation['reason'], detail: string): Explanation =>
    ({ ...base, decision: 'deny', reason, detail, runtimeChecks: [] });

  if (!found) return deny('policy', `No policy rule matches ${tool}; unlisted tools are denied`);
  if (!found.rule.allow) return deny('policy', `Rule tools["${found.key}"] sets allow: false`);
  if (riskRank(effective) > riskRank(policy.maxRisk)) {
    return deny('policy', `Effective risk ${effective} exceeds maxRisk ${policy.maxRisk}`);
  }
  if (pinned !== null && provided !== null && pinned !== provided) {
    return deny('definition_changed', `Tool definition ${provided} does not match the pinned ${pinned}`);
  }

  const runtimeChecks = [
    'the tool is registered with the host',
    'the host is running and the run has not ended',
  ];
  if (pinned !== null && provided === null) runtimeChecks.push(`the tool definition hash equals ${pinned}`);
  runtimeChecks.push('the arguments match the tool parameter schema');
  if (found.rule.maxPerHour !== undefined) runtimeChecks.push(`fewer than ${found.rule.maxPerHour} calls in the last hour`);
  const reserve = maxAmounts(input.reserve ?? { units: 1 }, found.rule.reserve);
  runtimeChecks.push(`the run and daily budget can reserve ${describeAmounts(reserve)}`);
  if (requiresApproval(policy, found.rule, effective)) {
    runtimeChecks.push('the operator approves the call');
    return { ...base, decision: 'approval', detail: `Operator approval required for ${tool} at risk ${effective}`, runtimeChecks };
  }
  return { ...base, decision: 'allow', detail: `Rule tools["${found.key}"] allows ${tool} at risk ${effective}`, runtimeChecks };
}
