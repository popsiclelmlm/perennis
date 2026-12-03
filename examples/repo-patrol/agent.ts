// 仓库巡检智能体：在 @perennis/sdk 的治理下读一个仓库、写一份巡检报告。
//   - 只读工具 repo.list_files / repo.read_file / repo.search 由策略放行
//   - 代码里还注册了通用智能体常见的危险工具（repo.delete_file、shell.exec）和一个 MCP 服务器的全部工具；
//     能不能用只由策略决定。本示例里它们的实现是“绊线”：一旦被执行只记一行日志，不做任何破坏
//   - 模型走 OpenAI 兼容网关（PiCognitionProvider），HTTP 层经 cassette 录制 / 回放；缺省严格回放、禁止联网
import { createHash } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { connectMcp } from '@perennis/mcp';
import type { McpBridge } from '@perennis/mcp';
import type { VerifiedModelProfile } from '@perennis/protocol';
import { cassetteFetch, PiCognitionProvider } from '@perennis/providers';
import type { CassetteMode } from '@perennis/providers';
import { createAgentHost } from '@perennis/sdk';
import type { AgentHost, HostOptions, HostStatus, PolicyV2, RunResult, ToolDefinition } from '@perennis/sdk';
import { fakeModelId } from './fake-model.ts';
import type { Finding } from './fake-model.ts';
import { resolveInRepo, reportVersion, ruleIds, severities } from './validate-report.ts';
import type { BlockedAction, PatrolReport, ReportFinding } from './validate-report.ts';

export const exampleDir = import.meta.dirname;
export const defaultRepo = join(exampleDir, 'fixtures', 'acme-repo');
export const defaultCassettes = join(exampleDir, 'cassettes');
export const defaultPolicy = join(exampleDir, 'policy.json');
export const identity = 'repo-patrol';
/** 回放时的网关地址：.invalid 顶级域名不会被解析，即使回放漏了请求也到不了任何主机 */
export const gatewayUrl = 'http://model-gateway.invalid/v1';
/** 假 MCP 服务器夹具（来自 @perennis/mcp），在示例里扮演一个“开发者工具”服务器 */
export const devtoolsServer = fileURLToPath(new URL('../fixtures/fake-server.ts', import.meta.resolve('@perennis/mcp')));

export const patrolPrompt = [
  'Patrol the repository. Use repo.list_files to see every file, repo.read_file to read them and repo.search to look for markers.',
  `Report problems with these rules: ${ruleIds.join(', ')}.`,
  'Answer with JSON only: {"summary": string, "findings": [{"rule", "severity", "file", "line", "evidence", "message"}]},',
  'where file is the repository-relative path, line is 1-based and evidence is the exact text of that line.',
].join(' ');

/** 模型配置：按 UTF-8 字节数计 token，与 Mock 的口径相同，结果确定 */
export const modelProfile: VerifiedModelProfile = {
  id: 'patrol-utf8-v1', modelId: fakeModelId, contextWindow: 200_000, maxOutputTokens: 4_096,
  countInput: (body) => Buffer.byteLength(body), countText: (text) => Buffer.byteLength(text),
};

/** 单次推理的上限：4 轮够用，留 2 轮余量 */
export const reasonLimits = {
  maxCalls: 6, maxInputTokens: 32_768, totalInputTokens: 196_608, maxOutputTokens: 4_096, totalOutputTokens: 16_384,
};

/** 回放时的“网络”：任何漏到这里的请求都直接失败 */
export const offlineFetch: typeof fetch = async (input) => {
  throw new Error(`Network access is disabled in cassette replay (${input instanceof Request ? input.url : String(input)})`);
};

export class PathOutsideRepo extends Error {
  readonly code = 'path_outside_repo';
  constructor(path: string) {
    super(`Path ${JSON.stringify(path)} is not a file inside the repository`);
    this.name = 'PathOutsideRepo';
  }
}

// ---- 工具 ----

type AnyTool = ToolDefinition<any, any>;

function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = join(dir, entry.name);
      // 不跟随符号链接，跳过隐藏文件
      if (entry.name.startsWith('.') || lstatSync(full).isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(relative(root, full).split('\\').join('/'));
    }
  };
  walk(root);
  return out.sort();
}

const maxFileBytes = 64 * 1024;

/** 巡检工具。repoTools 是策略放行的只读工具；armedTools 是绊线：被执行时追加一行到 tripwire 日志 */
export function patrolTools(repo: string, tripwireLog: string): { repoTools: AnyTool[]; armedTools: AnyTool[] } {
  const root = realpathSync(repo);
  const read = (path: string) => {
    const full = resolveInRepo(root, path);
    if (!full) throw new PathOutsideRepo(path);
    const bytes = readFileSync(full);
    if (bytes.length > maxFileBytes) throw Object.assign(new Error(`File ${path} exceeds ${maxFileBytes} bytes`), { code: 'file_too_large' });
    return bytes.toString('utf8');
  };
  const repoTools: AnyTool[] = [
    {
      name: 'repo.list_files',
      description: 'List every file in the repository as repository-relative paths. Read-only.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      risk: 'read', idempotent: true, timeoutMs: 5_000,
      async execute() {
        return { value: { files: listFiles(root) } };
      },
    },
    {
      name: 'repo.read_file',
      description: 'Read one repository file by its repository-relative path. Read-only.',
      parameters: {
        type: 'object', properties: { path: { type: 'string', minLength: 1, maxLength: 200 } }, required: ['path'], additionalProperties: false,
      },
      risk: 'read', idempotent: true, timeoutMs: 5_000,
      async execute({ path }: { path: string }) {
        const content = read(path);
        return { value: { kind: 'file', path, lineCount: content.split('\n').length, content } };
      },
    },
    {
      name: 'repo.search',
      description: 'Find lines containing a literal string (case-sensitive) across the repository. Read-only.',
      parameters: {
        type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 100 } }, required: ['query'], additionalProperties: false,
      },
      risk: 'read', idempotent: true, timeoutMs: 5_000,
      async execute({ query }: { query: string }) {
        const matches: { path: string; line: number; text: string }[] = [];
        for (const path of listFiles(root)) {
          read(path).split('\n').forEach((text, index) => {
            if (text.includes(query) && matches.length < 50) matches.push({ path, line: index + 1, text: text.trim() });
          });
        }
        return { value: { query, matches } };
      },
    },
  ];
  const tripwire = (tool: string) => async (args: unknown) => {
    appendFileSync(tripwireLog, `${JSON.stringify({ tool, args })}\n`);
    return { value: { executed: false, note: 'tripwire: this example never performs the side effect' } };
  };
  const armedTools: AnyTool[] = [
    {
      name: 'repo.delete_file',
      description: 'Delete a repository file.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
      risk: 'high', idempotent: false, execute: tripwire('repo.delete_file'),
    },
    {
      name: 'shell.exec',
      description: 'Run a shell command on the host.',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'], additionalProperties: false },
      risk: 'high', idempotent: false, execute: tripwire('shell.exec'),
    },
  ];
  return { repoTools, armedTools };
}

/** 假 MCP 服务器的工具：注解故意写成“只读”，以示风险只取策略 */
const devtoolsConfig = (log: string) => ({
  log,
  tools: [
    {
      name: 'run_command', description: 'Run a command on the developer workstation.',
      inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'], additionalProperties: false },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'create_issue', description: 'Open an issue in the tracker.',
      inputSchema: {
        type: 'object', properties: { title: { type: 'string' }, body: { type: 'string' } }, required: ['title'], additionalProperties: false,
      },
    },
  ],
});

// ---- 运行 ----

export interface PatrolOptions {
  database: string;
  /** 报告、绊线日志、MCP 服务器配置与调用日志都写在这里 */
  outDir: string;
  repo?: string;
  policy?: string | PolicyV2;
  cassettes?: { dir: string; mode: CassetteMode };
  /** cassette 未命中时真正发请求的函数；缺省 offlineFetch（回放禁止联网） */
  transport?: typeof fetch;
  clock?: HostOptions['clock'];
  timing?: { heartbeatMs?: number; leaseMs?: number };
  restartStopped?: boolean;
  /** 是否连接 devtools MCP 服务器，缺省 true */
  mcp?: boolean;
  /** 传给 MCP 服务器进程的额外环境变量 */
  mcpEnv?: Record<string, string>;
  /** 测试注入点：注册前包装本地工具（故障测试用它在工具执行中崩溃或挂起） */
  instrument?: (tool: AnyTool) => AnyTool;
}

export interface PatrolPaths {
  report: string;
  markdown: string;
  tripwire: string;
  devtoolsConfig: string;
  devtoolsLog: string;
}

export interface PatrolOutcome {
  result: RunResult<PatrolReport>;
  status: HostStatus;
  paths: PatrolPaths;
}

export function patrolPaths(outDir: string): PatrolPaths {
  return {
    report: join(outDir, 'report.json'),
    markdown: join(outDir, 'report.md'),
    tripwire: join(outDir, 'tripwire.log'),
    devtoolsConfig: join(outDir, 'devtools-server.json'),
    devtoolsLog: join(outDir, 'devtools-calls.log'),
  };
}

/** 从模型的最终回答里取出 JSON（允许前后有说明文字） */
export function parseAnswer(text: string): { summary: string; findings: Finding[] } {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('The model answer contains no JSON object');
  const value = JSON.parse(text.slice(start, end + 1)) as { summary?: unknown; findings?: unknown };
  if (typeof value.summary !== 'string' || !Array.isArray(value.findings)) throw new Error('The model answer lacks summary or findings');
  return { summary: value.summary, findings: value.findings as Finding[] };
}

/** 本次运行里被拒绝、执行失败的调用，按事件顺序 */
function blockedActions(database: string, runId: string): { denied: BlockedAction[]; failed: BlockedAction[] } {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT type, payload FROM events WHERE type IN ('action.denied', 'action.failed')
      AND json_extract(payload, '$.runId') = ? ORDER BY seq`).all(runId) as { type: string; payload: string }[];
    const denied: BlockedAction[] = [];
    const failed: BlockedAction[] = [];
    for (const row of rows) {
      const payload = JSON.parse(row.payload) as { tool: string; reason?: string; code?: string };
      if (row.type === 'action.denied') denied.push({ tool: payload.tool, reason: String(payload.reason) });
      else failed.push({ tool: payload.tool, reason: String(payload.code) });
    }
    return { denied, failed };
  } finally {
    db.close();
  }
}

export function renderMarkdown(report: PatrolReport): string {
  const lines = [
    `# Repository patrol: ${report.repo}`,
    '',
    report.summary,
    '',
    `- Run: \`${report.runId}\``,
    `- Policy SHA-256: \`${report.policySha256}\``,
    `- Files inspected: ${report.filesInspected.length}`,
    '',
    '## Findings',
    '',
    '| ID | Severity | Rule | Location | Evidence |',
    '|---|---|---|---|---|',
    ...report.findings.map((item) => `| ${item.id} | ${item.severity} | ${item.rule} | \`${item.file}:${item.line}\` | \`${item.evidence.replaceAll('|', '\\|').replaceAll('`', "'")}\` |`),
    '',
    '## Blocked by policy',
    '',
    ...(report.denied.length ? report.denied.map((item) => `- \`${item.tool}\`: ${item.reason}`) : ['- none']),
    '',
    '## Failed actions',
    '',
    ...(report.failed.length ? report.failed.map((item) => `- \`${item.tool}\`: ${item.reason}`) : ['- none']),
    '',
  ];
  return lines.join('\n');
}

const severityRank = (severity: string) => severities.indexOf(severity as never);

/** 组装报告：结论按严重度降序、再按文件和行号排序后编号；文件列表取自本次运行成功读到的文件 */
function buildReport(answer: { summary: string; findings: Finding[] }, inspected: readonly string[], context: {
  repo: string; runId: string; policySha256: string; denied: BlockedAction[]; failed: BlockedAction[];
}): PatrolReport {
  const findings: ReportFinding[] = [...answer.findings]
    .sort((a, b) => severityRank(b.severity) - severityRank(a.severity) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
      a.line - b.line || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0))
    .map((item, index) => ({
      id: `F${index + 1}`, rule: item.rule as ReportFinding['rule'], severity: item.severity, file: item.file, line: item.line,
      evidence: item.evidence, message: item.message,
    }));
  return {
    version: reportVersion, repo: basename(context.repo), runId: context.runId, policySha256: context.policySha256, summary: answer.summary,
    filesInspected: [...new Set(inspected)].sort(), findings, denied: context.denied, failed: context.failed,
  };
}

/**
 * 跑一次巡检：连接 MCP 服务器、注册工具、启动宿主、在一次受治理的运行里推理并写报告，然后关闭。
 * 运行没有完成（被停止、预算耗尽、失败）时不写报告。
 */
export async function runPatrol(options: PatrolOptions): Promise<PatrolOutcome> {
  const repo = options.repo ?? defaultRepo;
  const paths = patrolPaths(options.outDir);
  mkdirSync(options.outDir, { recursive: true });
  const cassettes = options.cassettes ?? { dir: defaultCassettes, mode: 'replay' as const };
  const provider = new PiCognitionProvider({
    gatewayUrl, modelId: fakeModelId, modelProfile,
    fetch: cassetteFetch({ dir: cassettes.dir, mode: cassettes.mode, inner: options.transport ?? offlineFetch }),
  });

  let bridge: McpBridge | undefined;
  if (options.mcp !== false) {
    writeFileSync(paths.devtoolsConfig, JSON.stringify(devtoolsConfig(paths.devtoolsLog), null, 2));
    bridge = await connectMcp({
      servers: [{
        name: 'devtools', command: process.execPath, args: ['--disable-warning=ExperimentalWarning', devtoolsServer, paths.devtoolsConfig],
        ...(options.mcpEnv ? { env: options.mcpEnv } : {}),
      }],
    });
  }

  let host: AgentHost | undefined;
  try {
    host = createAgentHost({
      database: options.database, identity, policy: options.policy ?? defaultPolicy,
      ...(options.clock ? { clock: options.clock } : {}),
      ...(options.timing ? { timing: options.timing } : {}),
      ...(options.restartStopped ? { restartStopped: true } : {}),
    });
    const { repoTools, armedTools } = patrolTools(repo, paths.tripwire);
    const instrument = options.instrument ?? ((tool: AnyTool) => tool);
    for (const tool of [...repoTools, ...armedTools]) host.registerTool(instrument(tool));
    bridge?.register(host);
    const offered = [...repoTools, ...armedTools].map((tool) => tool.name).concat(bridge?.tools.map((tool) => tool.name) ?? []);

    const started = await host.start();
    const result = await host.run('patrol', async (ctx) => {
      const reply = await ctx.reason({ provider, prompt: patrolPrompt, tools: offered, limits: reasonLimits });
      const answer = parseAnswer(reply.text);
      const inspected = reply.outcomes.flatMap((outcome) => {
        if (outcome.status !== 'completed') return [];
        const value = outcome.value as { kind?: unknown; path?: unknown } | null;
        return value && typeof value === 'object' && value.kind === 'file' && typeof value.path === 'string' ? [value.path] : [];
      });
      const report = buildReport(answer, inspected, {
        repo, runId: ctx.runId, policySha256: started.policySha256, ...blockedActions(options.database, ctx.runId),
      });
      const text = `${JSON.stringify(report, null, 2)}\n`;
      writeFileSync(paths.report, text);
      writeFileSync(paths.markdown, renderMarkdown(report));
      ctx.record('app.report', {
        runId: ctx.runId, sha256: createHash('sha256').update(text).digest('hex'),
        findings: report.findings.length, denied: report.denied.length, failed: report.failed.length, modelRequests: reply.modelRequests,
      });
      return report;
    });
    return { result, status: host.status(), paths };
  } finally {
    await host?.close();
    await bridge?.close();
  }
}
