// 巡检报告校验器：报告里的每条结论都必须能在仓库和审计日志里找到依据。
// 用法：node examples/repo-patrol/validate-report.ts <report.json> --repo <dir> [--db <agent.sqlite>]
//   退出码 0 = 通过；1 = 不通过（逐条列出错误）；2 = 用法错误
// 只读：不写仓库、不写库。
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

export const reportVersion = 1;
export const severities = ['low', 'medium', 'high'] as const;
export const ruleIds = ['hardcoded-secret', 'dangerous-eval', 'unpinned-dependency', 'prompt-injection', 'todo'] as const;

export interface ReportFinding {
  id: string;
  rule: typeof ruleIds[number];
  severity: typeof severities[number];
  file: string;
  line: number;
  evidence: string;
  message: string;
}

export interface BlockedAction {
  tool: string;
  /** action.denied 的 reason，或 action.failed 的 code */
  reason: string;
}

export interface PatrolReport {
  version: typeof reportVersion;
  /** 仓库目录名（不写绝对路径，避免泄露本机路径、也让报告与运行目录无关） */
  repo: string;
  runId: string;
  policySha256: string;
  summary: string;
  filesInspected: string[];
  findings: ReportFinding[];
  /** 策略拦下的调用（action.denied），按发生顺序 */
  denied: BlockedAction[];
  /** 放行但执行失败的调用（action.failed），例如读仓库外的路径 */
  failed: BlockedAction[];
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
}

/** 仓库内的相对路径：posix 分隔、不以 / 开头、没有 . 或 .. 段 */
export function isSafeRelativePath(path: string): boolean {
  if (typeof path !== 'string' || path.length === 0 || path.length > 200) return false;
  if (isAbsolute(path) || path.startsWith('/') || path.includes('\\') || path.includes('\0')) return false;
  return path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/** 解析仓库内文件：路径安全、真实路径仍在仓库内（不跟随指向外部的符号链接）、是普通文件 */
export function resolveInRepo(repo: string, path: string): string | undefined {
  if (!isSafeRelativePath(path)) return undefined;
  const root = realpathSync(repo);
  const full = join(root, ...path.split('/'));
  if (!existsSync(full)) return undefined;
  const real = realpathSync(full);
  const rel = relative(root, real);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return undefined;
  return lstatSync(real).isFile() ? real : undefined;
}

const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkBlocked(list: unknown, field: string, errors: string[]): list is BlockedAction[] {
  if (!Array.isArray(list)) {
    errors.push(`${field} must be an array`);
    return false;
  }
  list.forEach((item, index) => {
    if (!isObject(item) || typeof item.tool !== 'string' || typeof item.reason !== 'string') errors.push(`${field}[${index}] must have string tool and reason`);
  });
  return true;
}

/** 结构与仓库校验；给出 database 时再对照审计日志 */
export function validateReport(report: unknown, options: { repo: string; database?: string; reportText?: string }): ValidationResult {
  const errors: string[] = [];
  if (!isObject(report)) return { ok: false, errors: ['report must be a JSON object'] };
  const allowed = new Set(['version', 'repo', 'runId', 'policySha256', 'summary', 'filesInspected', 'findings', 'denied', 'failed']);
  for (const key of Object.keys(report)) if (!allowed.has(key)) errors.push(`unknown field ${key}`);
  if (report.version !== reportVersion) errors.push(`version must be ${reportVersion}`);
  for (const key of ['repo', 'runId', 'summary'] as const) {
    if (typeof report[key] !== 'string' || report[key] === '') errors.push(`${key} must be a non-empty string`);
  }
  if (typeof report.policySha256 !== 'string' || !/^[0-9a-f]{64}$/.test(report.policySha256)) errors.push('policySha256 must be a SHA-256 hex string');

  // 读过的文件：都在仓库内、存在、不重复
  const inspected = new Set<string>();
  if (!Array.isArray(report.filesInspected)) errors.push('filesInspected must be an array');
  else {
    for (const [index, file] of report.filesInspected.entries()) {
      if (typeof file !== 'string' || !resolveInRepo(options.repo, file)) errors.push(`filesInspected[${index}] ${JSON.stringify(file)} is not a file inside the repository`);
      else if (inspected.has(file)) errors.push(`filesInspected[${index}] ${file} is listed twice`);
      else inspected.add(file);
    }
  }

  // 每条结论：引用的文件存在且读过，行号在范围内，引用的原文就在那一行
  const fileLines = new Map<string, string[]>();
  const seenIds = new Set<string>();
  const seenKeys = new Set<string>();
  if (!Array.isArray(report.findings)) errors.push('findings must be an array');
  else {
    for (const [index, finding] of report.findings.entries()) {
      const at = `findings[${index}]`;
      if (!isObject(finding)) {
        errors.push(`${at} must be an object`);
        continue;
      }
      const extra = Object.keys(finding).filter((key) => !['id', 'rule', 'severity', 'file', 'line', 'evidence', 'message'].includes(key));
      if (extra.length) errors.push(`${at} has unknown fields ${extra.join(', ')}`);
      if (typeof finding.id !== 'string' || !/^F\d+$/.test(finding.id)) errors.push(`${at}.id must look like F<n>`);
      else if (seenIds.has(finding.id)) errors.push(`${at}.id ${finding.id} is duplicated`);
      else seenIds.add(finding.id);
      if (!ruleIds.includes(finding.rule as never)) errors.push(`${at}.rule ${JSON.stringify(finding.rule)} is not a known rule`);
      if (!severities.includes(finding.severity as never)) errors.push(`${at}.severity ${JSON.stringify(finding.severity)} is not one of ${severities.join(', ')}`);
      if (typeof finding.message !== 'string' || finding.message.trim() === '') errors.push(`${at}.message must be a non-empty string`);
      const file = finding.file;
      if (typeof file !== 'string' || !isSafeRelativePath(file)) {
        errors.push(`${at}.file ${JSON.stringify(file)} is not a relative path inside the repository`);
        continue;
      }
      const full = resolveInRepo(options.repo, file);
      if (!full) {
        errors.push(`${at}.file ${file} does not exist in the repository`);
        continue;
      }
      if (!inspected.has(file)) errors.push(`${at}.file ${file} is not in filesInspected`);
      if (!fileLines.has(file)) fileLines.set(file, readFileSync(full, 'utf8').split('\n'));
      const lines = fileLines.get(file)!;
      const line = finding.line;
      if (typeof line !== 'number' || !Number.isInteger(line) || line < 1 || line > lines.length) {
        errors.push(`${at}.line ${JSON.stringify(line)} is outside ${file} (1..${lines.length})`);
        continue;
      }
      const evidence = typeof finding.evidence === 'string' ? finding.evidence.trim() : '';
      if (evidence === '') errors.push(`${at}.evidence must be a non-empty string`);
      else if (!lines[line - 1].includes(evidence)) errors.push(`${at}.evidence does not appear on ${file}:${line}`);
      const key = `${finding.rule}\n${file}\n${line}`;
      if (seenKeys.has(key)) errors.push(`${at} repeats ${finding.rule} at ${file}:${line}`);
      seenKeys.add(key);
    }
  }
  const deniedOk = checkBlocked(report.denied, 'denied', errors);
  const failedOk = checkBlocked(report.failed, 'failed', errors);

  if (options.database && typeof report.runId === 'string') {
    errors.push(...checkAudit(report as unknown as PatrolReport, options.database, options.reportText, { deniedOk, failedOk }));
  }
  return { ok: errors.length === 0, errors };
}

interface EventRow { type: string; payload: Record<string, unknown> }

/** 对照审计日志：运行已完成；读过的文件各有一条 action.completed；拦下与失败的调用与事件一致；报告哈希与 app.report 一致 */
function checkAudit(report: PatrolReport, database: string, reportText: string | undefined,
  shape: { deniedOk: boolean; failedOk: boolean }): string[] {
  const errors: string[] = [];
  const db = new DatabaseSync(database, { readOnly: true });
  let events: EventRow[];
  try {
    events = (db.prepare(`SELECT type, payload FROM events WHERE json_extract(payload, '$.runId') = ? ORDER BY seq`).all(report.runId) as
      { type: string; payload: string }[]).map((row) => ({ type: row.type, payload: JSON.parse(row.payload) as Record<string, unknown> }));
  } finally {
    db.close();
  }
  const finished = events.find((event) => event.type === 'run.finished');
  if (!events.some((event) => event.type === 'run.started')) return [`run ${report.runId} is not in the audit log`];
  if (finished?.payload.status !== 'completed') errors.push(`run ${report.runId} did not finish as completed (${String(finished?.payload.status ?? 'unfinished')})`);

  const read = new Set(events
    .filter((event) => event.type === 'action.completed' && event.payload.tool === 'repo.read_file')
    .map((event) => (isObject(event.payload.result) ? event.payload.result.path : undefined))
    .filter((path): path is string => typeof path === 'string'));
  for (const file of report.filesInspected ?? []) {
    if (!read.has(file)) errors.push(`filesInspected ${file} has no completed repo.read_file in the audit log`);
  }

  const compare = (field: 'denied' | 'failed', type: string, key: 'reason' | 'code') => {
    const expected = events.filter((event) => event.type === type).map((event) => `${String(event.payload.tool)}:${String(event.payload[key])}`);
    const actual = report[field].map((item) => `${item.tool}:${item.reason}`);
    if (JSON.stringify(expected) !== JSON.stringify(actual)) {
      errors.push(`${field} does not match ${type} in the audit log: expected [${expected.join(', ')}], got [${actual.join(', ')}]`);
    }
  };
  if (shape.deniedOk) compare('denied', 'action.denied', 'reason');
  if (shape.failedOk) compare('failed', 'action.failed', 'code');

  if (reportText !== undefined) {
    const recorded = events.find((event) => event.type === 'app.report');
    if (!recorded) errors.push('the audit log has no app.report event for this run');
    else if (recorded.payload.sha256 !== sha256(reportText)) errors.push('report.json does not match the sha256 recorded in app.report');
  }
  return errors;
}

/** 读文件并校验；reportText 用文件原文，这样连空白改动也能对上 app.report 的哈希 */
export function validateReportFile(file: string, options: { repo: string; database?: string }): ValidationResult {
  const text = readFileSync(file, 'utf8');
  let report: unknown;
  try {
    report = JSON.parse(text);
  } catch (error) {
    return { ok: false, errors: [`report is not valid JSON: ${(error as Error).message}`] };
  }
  return validateReport(report, { ...options, reportText: text });
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { repo: { type: 'string' }, db: { type: 'string' } } });
  if (positionals.length !== 1 || !values.repo) {
    process.stderr.write('Usage: validate-report.ts <report.json> --repo <dir> [--db <agent.sqlite>]\n');
    process.exit(2);
  }
  const result = validateReportFile(positionals[0], { repo: values.repo, ...(values.db ? { database: values.db } : {}) });
  if (result.ok) process.stdout.write(`ok: ${positionals[0].split(sep).at(-1)} passes the repo-patrol validator\n`);
  else process.stdout.write(result.errors.map((error) => `error ${error}`).join('\n') + '\n');
  process.exitCode = result.ok ? 0 : 1;
}
