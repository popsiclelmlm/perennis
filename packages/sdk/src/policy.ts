// 策略 v2 的读取、哈希和规则查找
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { policyV2Schema } from '@perennis/protocol';
import type { JsonValue, PolicyToolRule, PolicyV2 } from '@perennis/protocol';

export interface LoadedPolicy {
  policy: PolicyV2;
  sha256: string;
  /** 文件路径，或内联对象时为 "inline" */
  source: string;
}

/** 键排序后的 JSON，用于给对象、参数和工具定义算稳定的哈希 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function sha256(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

function parse(raw: unknown, source: string): PolicyV2 {
  const result = policyV2Schema.safeParse(raw);
  if (!result.success) {
    const issue = result.error.issues[0];
    const field = issue.path.length ? issue.path.join('.') : '(top level)';
    const keys = 'keys' in issue && Array.isArray(issue.keys) ? ` ${issue.keys.join(', ')}` : '';
    throw new Error(`Invalid policy ${source}: ${field}: ${issue.message}${keys}`);
  }
  return result.data;
}

/** 读取策略文件。未知字段、错误的版本号、未列出的风险等级都报错并指明字段 */
export function loadPolicy(path: string): PolicyV2 {
  return readPolicy(path).policy;
}

export function readPolicy(input: string | PolicyV2): LoadedPolicy {
  if (typeof input !== 'string') {
    const policy = parse(input, 'inline');
    return { policy, sha256: sha256(canonicalJson(policy)), source: 'inline' };
  }
  const bytes = readFileSync(input);
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error(`Invalid policy ${input}: not valid JSON`);
  }
  return { policy: parse(raw, input), sha256: sha256(bytes), source: input };
}

export interface RuleMatch {
  /** 命中的策略键 */
  key: string;
  /** exact：工具名精确匹配；prefix：命中 "mcp.<server>.*" 通配 */
  match: 'exact' | 'prefix';
  rule: PolicyToolRule;
}

/** 精确键优先，其次最长的 "mcp.<server>.*" 前缀 */
export function matchRule(policy: PolicyV2, tool: string): RuleMatch | undefined {
  if (Object.hasOwn(policy.tools, tool)) return { key: tool, match: 'exact', rule: policy.tools[tool] };
  let best: RuleMatch | undefined;
  for (const [key, rule] of Object.entries(policy.tools)) {
    if (!key.endsWith('.*')) continue;
    const prefix = key.slice(0, -1);
    if (tool.startsWith(prefix) && (!best || key.length > best.key.length)) best = { key, match: 'prefix', rule };
  }
  return best;
}

export function findRule(policy: PolicyV2, tool: string): PolicyToolRule | undefined {
  return matchRule(policy, tool)?.rule;
}

export function toolDefinitionSha256(tool: { name: string; description: string; parameters: Record<string, JsonValue> }): string {
  return sha256(canonicalJson({ name: tool.name, description: tool.description, parameters: tool.parameters }));
}
