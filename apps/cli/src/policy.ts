// perennis policy check / explain / schema：策略 v2 的静态检查、规则解释和 JSON Schema 导出
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { policyV2Schema, riskLevels, riskRank } from '@perennis/protocol';
import type { PolicyV2, RiskLevel } from '@perennis/protocol';
import { explainTool, sha256 } from '@perennis/sdk';
import type { Explanation } from '@perennis/sdk';

export interface PolicyIssue {
  /** 出错字段，形如 tools["facts.lookup"].risk；整个文件层面的问题为 (file) 或 (top level) */
  field: string;
  message: string;
}

export interface PolicyCheckResult {
  file: string;
  ok: boolean;
  sha256: string | null;
  errors: PolicyIssue[];
  /** 不影响合法性、但多半不是作者本意的写法 */
  warnings: PolicyIssue[];
  summary?: { rules: number; allowed: number; maxRisk: RiskLevel };
}

/** 把路径段格式化成可读的字段名：标识符用点号，其他（如带点的工具名）用 ["..."] */
export function formatField(path: readonly PropertyKey[]): string {
  if (!path.length) return '(top level)';
  return path.map((segment, index) => {
    if (typeof segment === 'number') return `[${segment}]`;
    const text = String(segment);
    if (/^[A-Za-z_$][\w$]*$/.test(text)) return index === 0 ? text : `.${text}`;
    return `[${JSON.stringify(text)}]`;
  }).join('');
}

/**
 * 找出 JSON 文本里同一对象内重复的键。JSON.parse 会静默保留最后一个，
 * 对策略文件来说这会让前面的 allow: false 失效，所以单独报错。
 * 只在文本已能被 JSON.parse 解析时调用。
 */
export function duplicateKeys(text: string): string[] {
  const found: string[] = [];
  const stack: { keys: Set<string> | null; path: PropertyKey[]; index: number }[] = [];
  let pendingKey: string | null = null;
  let i = 0;
  const readString = (): string => {
    const start = i;
    i += 1;
    while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    i += 1;
    return JSON.parse(text.slice(start, i)) as string;
  };
  const childPath = (): PropertyKey[] => {
    const top = stack.at(-1);
    if (!top) return [];
    return top.keys ? [...top.path, pendingKey ?? ''] : [...top.path, top.index];
  };
  while (i < text.length) {
    const char = text[i];
    if (char === '{' || char === '[') {
      stack.push({ keys: char === '{' ? new Set() : null, path: childPath(), index: 0 });
      pendingKey = null;
      i += 1;
    } else if (char === '}' || char === ']') {
      stack.pop();
      i += 1;
    } else if (char === '"') {
      const top = stack.at(-1);
      const value = readString();
      let j = i;
      while (/\s/.test(text[j] ?? '')) j += 1;
      if (top?.keys && text[j] === ':') {
        if (top.keys.has(value)) found.push(formatField([...top.path, value]));
        top.keys.add(value);
        pendingKey = value;
      }
    } else if (char === ',') {
      const top = stack.at(-1);
      if (top && !top.keys) top.index += 1;
      i += 1;
    } else {
      i += 1;
    }
  }
  return found;
}

function zodIssues(error: z.ZodError): PolicyIssue[] {
  const issues: PolicyIssue[] = [];
  for (const issue of error.issues) {
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) issues.push({ field: formatField([...issue.path, key]), message: 'unknown field' });
    } else if (issue.code === 'invalid_key') {
      const reason = issue.issues.map((inner) => inner.message).join('; ');
      issues.push({ field: formatField(issue.path), message: `invalid tool key: ${reason}` });
    } else {
      issues.push({ field: formatField(issue.path), message: issue.message });
    }
  }
  return issues;
}

/** 合法策略上的语义提醒：写了但永远不会生效的规则、单次预算大于日预算等 */
function policyWarnings(policy: PolicyV2): PolicyIssue[] {
  const warnings: PolicyIssue[] = [];
  for (const [key, rule] of Object.entries(policy.tools)) {
    const field = formatField(['tools', key]);
    if (rule.allow && rule.risk !== undefined && riskRank(rule.risk) > riskRank(policy.maxRisk)) {
      warnings.push({ field: `${field}.risk`, message: `risk ${rule.risk} exceeds maxRisk ${policy.maxRisk}, so this tool is always denied` });
    }
    if (!rule.allow) {
      const ignored = Object.keys(rule).filter((name) => name !== 'allow');
      if (ignored.length) warnings.push({ field, message: `allow is false, so ${ignored.join(', ')} has no effect` });
    }
  }
  const { daily, perRun } = policy.budget;
  for (const [dimension, value] of Object.entries(perRun ?? {})) {
    const limit = daily[dimension as keyof typeof daily];
    if (limit !== undefined && BigInt(value) > BigInt(limit)) {
      warnings.push({ field: `budget.perRun.${dimension}`, message: `${value} is larger than the daily limit ${limit}` });
    }
  }
  return warnings;
}

export function checkPolicyText(text: string, file: string): PolicyCheckResult {
  const digest = sha256(Buffer.from(text, 'utf8'));
  const fail = (errors: PolicyIssue[]): PolicyCheckResult => ({ file, ok: false, sha256: digest, errors, warnings: [] });
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return fail([{ field: '(file)', message: `not valid JSON: ${error instanceof Error ? error.message : String(error)}` }]);
  }
  const errors = duplicateKeys(text).map((field) => ({ field, message: 'duplicate key; JSON keeps only the last value' }));
  const parsed = policyV2Schema.safeParse(raw);
  if (!parsed.success) errors.push(...zodIssues(parsed.error));
  if (errors.length || !parsed.success) return fail(errors);
  const policy = parsed.data;
  const rules = Object.values(policy.tools);
  return {
    file, ok: true, sha256: digest, errors: [], warnings: policyWarnings(policy),
    summary: { rules: rules.length, allowed: rules.filter((rule) => rule.allow).length, maxRisk: policy.maxRisk },
  };
}

export function checkPolicyFile(file: string): PolicyCheckResult {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'read error';
    return { file, ok: false, sha256: null, errors: [{ field: '(file)', message: `cannot read file (${code})` }], warnings: [] };
  }
  return checkPolicyText(text, file);
}

export function formatCheck(result: PolicyCheckResult): string {
  const lines = [result.ok
    ? `${result.file}: ok (sha256 ${result.sha256}, ${result.summary!.rules} rule${result.summary!.rules === 1 ? '' : 's'}, ${result.summary!.allowed} allowed, maxRisk ${result.summary!.maxRisk})`
    : `${result.file}: invalid (${result.errors.length} error${result.errors.length === 1 ? '' : 's'})`];
  for (const issue of result.errors) lines.push(`  error ${issue.field}: ${issue.message}`);
  for (const issue of result.warnings) lines.push(`  warning ${issue.field}: ${issue.message}`);
  return `${lines.join('\n')}\n`;
}

/** 策略 v2 的 JSON Schema（draft 2020-12），由 protocol 里的 zod schema 生成，供编辑器和外部工具使用 */
export function policyJsonSchema(): Record<string, unknown> {
  const { $schema, ...rest } = z.toJSONSchema(policyV2Schema) as Record<string, unknown>;
  return {
    $schema,
    title: 'Perennis policy v2',
    description: 'Default-deny tool policy for @perennis/sdk. Generated from policyV2Schema in @perennis/protocol; do not edit by hand.',
    ...rest,
  };
}

export function policyJsonSchemaText(): string {
  return `${JSON.stringify(policyJsonSchema(), null, 2)}\n`;
}

export function parseRisk(value: string | undefined): RiskLevel | undefined {
  if (value === undefined) return undefined;
  if (!(riskLevels as readonly string[]).includes(value)) throw new Error(`--risk must be one of ${riskLevels.join(', ')}`);
  return value as RiskLevel;
}

export function formatExplanation(explanation: Explanation, source: { file: string; sha256: string }): string {
  const { rule, risk, definition } = explanation;
  const lines = [
    `${explanation.decision === 'approval' ? 'approval required' : explanation.decision} ${explanation.tool}${explanation.reason ? ` (${explanation.reason})` : ''}`,
    `  policy: ${source.file} (sha256 ${source.sha256})`,
    `  rule:   ${rule ? `tools[${JSON.stringify(rule.key)}] (${rule.match} match) ${JSON.stringify(rule.value)}` : 'none (unlisted tools are denied)'}`,
    risk.fromPolicy
      ? `  risk:   effective ${risk.effective} = policy ${risk.policy ?? '- (unset, treated as high)'}; declared risk and annotations ignored; maxRisk ${risk.max}`
      : `  risk:   effective ${risk.effective} = max(declared ${risk.declared}, policy ${risk.policy ?? '-'}); maxRisk ${risk.max}`,
  ];
  if (definition.pinned !== null) {
    lines.push(`  definition: pinned ${definition.pinned}${definition.provided === null ? ' (not checked: pass --definition-sha256)' : definition.matches ? ' (matches)' : ` (got ${definition.provided})`}`);
  }
  lines.push(`  why:    ${explanation.detail}`);
  if (explanation.runtimeChecks.length) {
    lines.push('  still checked at call time:');
    for (const check of explanation.runtimeChecks) lines.push(`    - ${check}`);
  }
  return `${lines.join('\n')}\n`;
}
