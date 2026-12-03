import { once } from 'node:events';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { ParseArgsConfig } from 'node:util';
import { LifeKernel, SystemClock } from '@perennis/kernel';
import {
  CognitiveMemory, ContinuousLearning, defaultModelBudget, defaultSearchBudget, ExperienceCompiler, ExperienceJournal, readGoals,
  recordChatMessage, recordObservation, runRuntime, SchemaInduction, SkillGateway, SkillRegistry, SkillRevalidation,
  WorkspaceFileSensor,
} from '@perennis/runtime';
import type { ConfigOrigin, RuntimeConfig } from '@perennis/runtime';
import { embeddingProfileSchema, ModelBudgetError, newEvent, requireModelProfile, skillCompileRequestSchema, skillFeaturesSchema } from '@perennis/protocol';
import type { CognitiveQuery, VerifiedModelProfile } from '@perennis/protocol';
import { accountTypes, balanceAccounts, balanceHistory, BalanceBook, readPrices, restoreMemory, Storage, usageReport, VectorIndex } from '@perennis/storage';
import type { AccountType, AdjustmentReason } from '@perennis/storage';

const embeddingOptions = { 'embedding-profile': { type: 'string', multiple: true } } as const;

const modelOptions = {
  ...embeddingOptions,
  gateway: { type: 'string' },
  model: { type: 'string' },
  'allow-runtime-status': { type: 'boolean' },
  'restart-stopped': { type: 'boolean' },
  cassette: { type: 'string' },
  'cassette-mode': { type: 'string' },
  'model-profile': { type: 'string' },
  'strict-token-budget': { type: 'boolean' },
  memory: { type: 'boolean' },
  skills: { type: 'boolean' },
} as const;

const commands = {
  init: { id: { type: 'string' }, budget: { type: 'string' }, governance: { type: 'string' } },
  start: {
    ...modelOptions, workspace: { type: 'string' }, 'watch-file': { type: 'string', multiple: true },
    policy: { type: 'string' }, decision: { type: 'string' }, balances: { type: 'string' },
  },
  reason: { ...modelOptions, prompt: { type: 'string' } },
  observe: { text: { type: 'string' } },
  chat: { text: { type: 'string' } },
  console: { port: { type: 'string' } },
  goals: { id: { type: 'string' } },
  status: {},
  pause: {},
  resume: {},
  stop: {},
  events: { after: { type: 'string' }, follow: { type: 'boolean' } },
  replay: { from: { type: 'string' }, 'dry-run': { type: 'boolean' } },
  backup: { output: { type: 'string' } },
  restore: { input: { type: 'string' }, output: { type: 'string' }, governance: { type: 'string' } },
  'memory-search': { query: { type: 'string' }, limit: { type: 'string' } },
  'memory-recall': { query: { type: 'string' }, mode: { type: 'string' }, 'valid-at': { type: 'string' },
    'known-through': { type: 'string' }, 'min-commit': { type: 'string' }, ...embeddingOptions,
    domain: { type: 'string', multiple: true }, environment: { type: 'string' }, 'shadow-epoch': { type: 'string' },
    'embedding-budget-micros': { type: 'string' } },
  'memory-index': { 'embedding-profile': { type: 'string' }, epoch: { type: 'string' } },
  'memory-index-switch': { epoch: { type: 'string' }, expect: { type: 'string' }, 'expect-empty': { type: 'boolean' } },
  'memory-delete': { event: { type: 'string' }, note: { type: 'string' } },
  'memory-acl': { event: { type: 'string' }, note: { type: 'string' }, principal: { type: 'string' }, access: { type: 'string' } },
  'memory-compact': {},
  'skill-capture': { terminal: { type: 'string' } },
  'skill-compile': { request: { type: 'string' } },
  'skill-work': { job: { type: 'string' } },
  'skill-status': { job: { type: 'string' } },
  'skill-publish': { attempt: { type: 'string' } },
  'skill-search': { effect: { type: 'string' }, environment: { type: 'string' } },
  'skill-run': { id: { type: 'string' }, effect: { type: 'string' }, environment: { type: 'string' }, features: { type: 'string' } },
  'skill-rollback': { id: { type: 'string' }, expect: { type: 'string' }, to: { type: 'string' } },
  'skill-propagate': { limit: { type: 'string' } },
  'learning-step': { limit: { type: 'string' } },
  'learning-clusters': { effect: { type: 'string' }, environment: { type: 'string' } },
  'learning-schema': { request: { type: 'string' }, publish: { type: 'boolean' }, revalidation: { type: 'string' } },
  'learning-revalidations': {},
  'skill-environment': { id: { type: 'string' }, environment: { type: 'string' } },
  'skill-revalidate': { id: { type: 'string' }, cases: { type: 'string' } },
  usage: { from: { type: 'string' }, to: { type: 'string' }, prices: { type: 'string' } },
  timeline: { correlation: { type: 'string' }, wake: { type: 'string' }, html: { type: 'string' }, run: { type: 'string' } },
} as const;

const labOptions = {
  scenario: { type: 'string' },
  agent: { type: 'string', multiple: true },
  runs: { type: 'string' },
  out: { type: 'string' },
  provider: { type: 'string' },
  gateway: { type: 'string' },
  model: { type: 'string' },
  cassette: { type: 'string' },
  'cassette-mode': { type: 'string' },
  'external-archive': { type: 'boolean' },
  'in-memory': { type: 'boolean' },
  detach: { type: 'boolean' },
  'model-profile': { type: 'string' },
  'strict-token-budget': { type: 'boolean' },
  memory: { type: 'boolean' },
  queries: { type: 'string' },
  prices: { type: 'string' },
  days: { type: 'string' },
  seed: { type: 'string' },
  objects: { type: 'string' },
  'items-per-day': { type: 'string' },
  budget: { type: 'string' },
  injection: { type: 'string' },
  duplicates: { type: 'string' },
  rss: { type: 'string', multiple: true },
  policy: { type: 'string' },
  hours: { type: 'string' },
  config: { type: 'string' },
  raw: { type: 'string' },
  fetch: { type: 'boolean' },
  force: { type: 'boolean' },
  'update-lock': { type: 'boolean' },
  parallel: { type: 'string' },
  'only-run': { type: 'string' },
} as const;

const help = `Usage: pnpm perennis <command> [--db .perennis/runtime.sqlite]

  init --id <identity> [--budget <daily-units>] [--governance <journal.sqlite>]
  start [--gateway <url>] [--model <id>] [--allow-runtime-status] [--restart-stopped]
        [--workspace <dir>] [--watch-file <relative-path> ...]
        [--policy perennis.policy.json] [--decision perennis|cron-<minutes>m] [--balances config/balances.json]
        [--cassette <dir> --cassette-mode off|record|replay|replay-or-record]
        [--model-profile <module.mjs>] [--strict-token-budget] [--memory [--embedding-profile <json> ...]] [--skills]
  observe --text <observation>
  chat --text <message>          给常驻进程发一条对话消息，回复见 events 或控制台
  console [--port 4317]          打开本地运维控制台：多实例、审批、审计与进程管理
  goals [--id <goal-id>]
  reason --prompt <text> [--gateway <url>] [--model <id>] [--allow-runtime-status] [--restart-stopped]
         [--model-profile <module.mjs>] [--strict-token-budget] [--memory [--embedding-profile <json> ...]] [--skills]
  status | pause | resume | stop
  events [--after <seq>] [--follow]
  replay [--from <seq>] [--dry-run]
  backup --output <path>
  restore --input <backup> --output <empty-directory> [--governance <journal.sqlite>]
  memory-search --query <text> [--limit 20]
  memory-recall --query <text> [--mode exact|factual|episodic|skill|exploratory] [--valid-at <ISO time>]
                [--known-through <seq>] [--min-commit <seq>] [--environment <version>]
                [--embedding-profile <json> ...] [--domain <path> ...] [--shadow-epoch <id>] [--embedding-budget-micros <integer>]
  memory-index --embedding-profile <json> --epoch <id>
  memory-index-switch --epoch <id> [--expect <current-id> | --expect-empty]
  memory-delete --event <id> | --note <path>
  memory-acl (--event <id> | --note <path>) --principal <id> --access allow|deny
  memory-compact
  skill-capture --terminal <event-id>
  skill-compile --request <json>
  skill-work --job <id>
  skill-status --job <id>
  skill-publish --attempt <id>
  skill-search --effect <effect> --environment <version>
  skill-run --id <id> --effect <effect> --environment <version> --features <json>
  skill-rollback --id <id> --expect <current-version> [--to <version>]
  skill-propagate [--limit 32]
  learning-step [--limit 16]
  learning-clusters --effect <effect> --environment <version>
  learning-schema --request <json> [--publish [--revalidation <id>]]
  learning-revalidations
  skill-environment --id <skill-id> --environment <new-version>
  skill-revalidate --id <revalidation-id> --cases <json>
  usage [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>] [--prices config/models.json]
  timeline --correlation <id> | --wake <id>
  timeline --html <out.html> [--run <run-id> | --correlation <id>]
                                 单文件 HTML 时间线：SDK 运行、行动事件和因果链，不引用任何外部资源

  approvals | approve <callId> [--note <text>] | reject <callId> --reason <text> [--db <db>]
  policy check <policy.json> ... [--json]
                                 校验策略 v2：非法时退出 1，并逐条指明出错字段
  policy explain --tool <name> [--policy policy.json] [--risk read|low|medium|high]
                 [--definition-sha256 <hex>] [--json]
                                 给出放行 / 拒绝和依据的规则（与 SDK 授权的静态部分一致）
  policy schema [--out <file>]   输出策略 v2 的 JSON Schema
  audit export --out <audit.jsonl>
                                 导出事件日志为带哈希链的 JSONL，打印链末端 head
  audit verify <audit.jsonl> [--head <hex>]
                                 校验哈希链；任意一行被改动、删除、插入或调换都会失败（退出 1）

  balance account <id> [--name <text>] [--type model_gateway|api_provider|cloud|other] [--note <text>] [--model <id> ...]
  balance set <account> <kind> <amount> [--unit <unit>] [--at <time>] [--note <text>]
  balance adjust <account> <kind> <delta> --reason topup|refund|grant|withdrawal|reset|other [--at <time>] [--note <text>]
  balance list
  balance history <account> [--kind <kind>]
  balance threshold <account> <kind> <amount|off>
  balance spend --account <id> --from <time> --to <time> [--kind <kind>] [--model <id> ...] [--ratio 1:0.25:3]
  balance fetch [--config config/balances.json]
                 时间可写 2026-12-01（UTC 当天零点，--to 取当天结束）或带时区的 ISO 时间

  lab run --scenario <dir> --agent <perennis-mem|perennis-nomem|cron-15m|...> [--agent ...] [--runs 1] --out <dir>
          [--provider mock|gateway] [--gateway <url>] [--model <id>] [--cassette <dir> [--cassette-mode <mode>]] [--external-archive]
          [--model-profile <module.mjs>] [--strict-token-budget] [--memory] [--in-memory] [--detach]
  lab report <out-dir> [--prices config/models.json] [--scenario <dir>]
  lab synth --out <dir> [--days 7] [--items-per-day 70] [--budget 200] [--injection <percent>] [--duplicates <percent>]
  lab synth-memory --out <file> [--seed <seed>] [--objects 128]
  lab benchmark-memory --out <dir> [--objects 100000] [--queries 120]
  lab benchmark-hybrid --out <dir> [--objects 100000] [--queries 120]
  lab import --rss <source-id>=<file> [--rss ...] --out <dir> [--days <keep-last-n-days>] [--budget 200]
  lab capture --policy perennis.policy.json --out <dir> [--hours 168] [--budget 200]
  lab build --config config/scenarios/<id>.json [--fetch [--force]] [--raw .perennis/feeds/<id>] [--out .perennis/scenarios/<id>]
            [--update-lock]
`;

function integer(input: unknown, fallback: number, minimum: number, option: string): number {
  if (input === undefined) return fallback;
  const value = typeof input === 'string' && /^\d+$/.test(input) ? Number(input) : NaN;
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`${option} must be an integer greater than or equal to ${minimum}`);
  }
  return value;
}

function required(input: unknown, option: string): string {
  if (typeof input !== 'string' || !input.trim()) throw new Error(`${option} is required`);
  return input;
}

function utcDay(input: unknown, option: string, endOfDay: boolean): number | undefined {
  if (input === undefined) return undefined;
  const day = required(input, option);
  const time = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) : NaN;
  if (!Number.isFinite(time)) throw new Error(`${option} must be a UTC date such as 2026-12-01`);
  return endOfDay ? time + 86_400_000 : time;
}

function gatewaySettings(values: { gateway?: unknown; model?: unknown }) {
  return {
    gatewayUrl: required(values.gateway ?? process.env.PERENNIS_GATEWAY_URL ?? 'http://127.0.0.1:3425', '--gateway'),
    modelId: required(values.model ?? process.env.PERENNIS_MODEL ?? 'grok/grok-4.7@500k', '--model'),
    apiKey: process.env.PERENNIS_GATEWAY_API_KEY,
  };
}

/** 返回按子目录创建录制回放 fetch 的函数；未启用时返回空选项 */
async function cassetteOptions(values: { cassette?: unknown; 'cassette-mode'?: unknown }) {
  const { cassetteFetch, cassetteModes } = await import('@perennis/providers');
  const mode = values['cassette-mode'] ?? (values.cassette === undefined ? 'off' : 'record');
  const cassetteMode = cassetteModes.find((candidate) => candidate === mode);
  if (!cassetteMode) throw new Error(`--cassette-mode must be one of ${cassetteModes.join(', ')}`);
  if (cassetteMode === 'off') return (..._segments: string[]) => ({});
  const root = required(values.cassette, '--cassette');
  return (...segments: string[]) => ({ fetch: cassetteFetch({ dir: join(root, ...segments), mode: cassetteMode }) });
}

async function readModelProfile(path: unknown, modelId: string): Promise<VerifiedModelProfile | undefined> {
  if (path === undefined) return undefined;
  try {
    const loaded = await import(pathToFileURL(resolve(required(path, '--model-profile'))).href);
    return requireModelProfile(modelId, loaded.default as VerifiedModelProfile | undefined);
  } catch {
    throw new ModelBudgetError('model_profile_unavailable');
  }
}

function micros(input: unknown, option: string): string {
  const value = required(input, option);
  if (!/^(0|[1-9]\d{0,17})$/.test(value)) throw new Error(`${option} must be an unsigned decimal integer`);
  return value;
}

async function readEmbeddingAdapter(path: string) {
  const { HttpEmbeddingAdapter } = await import('@perennis/providers');
  const config = JSON.parse(readFileSync(path, 'utf8')) as { profile: unknown; endpoint: unknown; apiKeyEnv?: unknown; maxQueryUsdMicros: unknown };
  const apiKey = config.apiKeyEnv === undefined ? undefined
    : required(process.env[required(config.apiKeyEnv, 'apiKeyEnv')], 'embedding credential environment variable');
  return new HttpEmbeddingAdapter(embeddingProfileSchema.parse(config.profile), required(config.endpoint, 'embedding endpoint'), {
    apiKey, maxQueryUsdMicros: BigInt(micros(config.maxQueryUsdMicros, 'maxQueryUsdMicros')),
  });
}

async function readHybridOptions(paths?: string[], shadowEpoch?: string) {
  if (shadowEpoch !== undefined && !paths?.length) throw new Error('--shadow-epoch requires --embedding-profile');
  if (paths?.length) return { adapters: await Promise.all(paths.map(readEmbeddingAdapter)), shadowEpoch };
}

/**
 * 把“智能体 × 运行序号”拆成独立子进程并行运行，最多 limit 个同时进行，结束后合并到同一个输出目录。
 * 子进程各自加载代码、各自设置种子，结果与串行运行一致；子进程的输出放在 <out>/.parts/ 下再移入。
 */
async function parallelLabRun(args: string[], values: { agent?: string[]; runs?: string; out?: string }, limit: number) {
  const { spawn } = await import('node:child_process');
  const { mkdirSync, renameSync, rmSync, writeFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const out = required(values.out, '--out');
  const agents = values.agent ?? ['perennis'];
  const runs = integer(values.runs, 1, 1, '--runs');
  const drop = new Set(['--parallel', '--out', '--agent', '--runs', '--only-run']);
  const passthrough: string[] = [];
  for (let index = 1; index < args.length; index += 1) {
    if (drop.has(args[index])) index += 1;
    else passthrough.push(args[index]);
  }
  // 有对象开记忆时，所有子进程都用同一份严格预算
  if (agents.some((agent) => /-mem$/.test(agent)) && !passthrough.includes('--strict-token-budget')) passthrough.push('--strict-token-budget');
  const jobs = agents.flatMap((agent) => Array.from({ length: runs }, (_, run) => ({ agent, run })));
  const parts = join(out, '.parts');
  rmSync(parts, { recursive: true, force: true });
  mkdirSync(parts, { recursive: true });
  const cli = fileURLToPath(import.meta.url);
  const runJob = ({ agent, run }: { agent: string; run: number }) => new Promise<void>((resolve, reject) => {
    const dir = join(parts, `${agent}.run${run}`);
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'lab', 'run', ...passthrough,
      '--agent', agent, '--runs', String(runs), '--only-run', String(run), '--out', dir], { stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) process.stderr.write(`[${agent}#${run}] ${line}\n`);
    });
    child.on('error', reject);
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`${agent} #${run} exited with code ${code}`)));
  });
  const queue = [...jobs];
  const failures: unknown[] = [];
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      await runJob(job).catch((error: unknown) => { failures.push(error); });
    }
  }));
  const records: Record<string, unknown>[] = [];
  let scenario: unknown;
  for (const { agent, run } of jobs) {
    const dir = join(parts, `${agent}.run${run}`);
    let manifest: { scenario: unknown; records: Record<string, string | number>[] };
    try {
      manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as typeof manifest;
    } catch {
      continue;
    }
    scenario ??= manifest.scenario;
    for (const record of manifest.records) {
      for (const key of ['database', 'workspace', 'backupPath', 'governancePath']) {
        const path = record[key];
        if (typeof path !== 'string') continue;
        rmSync(join(out, path), { recursive: true, force: true });
        renameSync(join(dir, path), join(out, path));
      }
      records.push(record);
    }
  }
  if (!scenario) throw new Error('No parallel run finished');
  writeFileSync(join(out, 'manifest.json'), `${JSON.stringify({ scenario, agents, runs, records }, null, 2)}\n`);
  rmSync(parts, { recursive: true, force: true });
  await writeJson({ out, finished: records.length, failed: failures.map((error) => error instanceof Error ? error.message : String(error)) });
  if (failures.length) process.exitCode = 1;
}

async function lab(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, options: labOptions, allowPositionals: true });
  const [subcommand, target] = positionals;
  const { captureFeeds, generateMemoryBaseline, importFeeds, labAgent, labMockProvider, labModelBudget, loadScenario, reportLab, runLab,
    runHybridBenchmark, runMemoryBenchmark, synthesizeScenario } =
    await import('@perennis/lab');
  if (subcommand === 'import') {
    const files = (values.rss ?? []).map((entry) => {
      const match = /^([a-z0-9][a-z0-9-]{0,63})=(.+)$/.exec(entry);
      if (!match) throw new Error('--rss must look like <source-id>=<file>');
      return { source: match[1], path: match[2] };
    });
    if (!files.length) throw new Error('At least one --rss <source-id>=<file> is required');
    await writeJson(importFeeds(files, required(values.out, '--out'), integer(values.budget, 200, 0, '--budget'),
      values.days === undefined ? undefined : integer(values.days, 7, 1, '--days')));
    return;
  }
  if (subcommand === 'build') {
    const { buildScenario, fetchScenarioSources, loadBuildConfig } = await import('@perennis/lab');
    const config = loadBuildConfig(required(values.config, '--config'));
    const rawDir = values.raw ?? join('.perennis', 'feeds', config.id);
    if (values.fetch) {
      await fetchScenarioSources(config, rawDir, {
        force: values.force === true,
        onProgress: (message) => { process.stderr.write(`${new Date().toISOString()} ${message}\n`); },
      });
    }
    const summary = buildScenario(config, {
      rawDir, out: values.out ?? join('.perennis', 'scenarios', config.id), updateLock: values['update-lock'] === true,
    });
    await writeJson({ ...summary, inputs: summary.inputs.length });
    return;
  }
  if (subcommand === 'capture') {
    const { loadPolicyFile } = await import('@perennis/runtime');
    const policy = loadPolicyFile(required(values.policy, '--policy'));
    if (!policy.feeds.length) throw new Error('The policy file lists no feeds');
    const shutdown = new AbortController();
    const stop = () => shutdown.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      await writeJson(await captureFeeds(policy.feeds, required(values.out, '--out'), {
        durationMs: integer(values.hours, 168, 1, '--hours') * 3_600_000,
        dailyBudget: integer(values.budget, 200, 0, '--budget'),
        signal: shutdown.signal,
        onProgress: (message) => { process.stderr.write(`${new Date().toISOString()} ${message}\n`); },
      }));
    } finally {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    }
    return;
  }
  if (subcommand === 'synth') {
    const out = required(values.out, '--out');
    const id = out.split('/').filter(Boolean).pop()!.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 64);
    await writeJson(synthesizeScenario(out, {
      id, start: '2026-12-01T00:00:00Z', days: integer(values.days, 7, 1, '--days'),
      itemsPerDay: integer(values['items-per-day'], 70, 1, '--items-per-day'), dailyBudget: integer(values.budget, 200, 0, '--budget'),
      injectionRatio: Math.min(integer(values.injection, 0, 0, '--injection'), 100) / 100,
      duplicateRatio: Math.min(integer(values.duplicates, 0, 0, '--duplicates'), 100) / 100,
      ...(values.seed === undefined ? {} : { seed: values.seed }),
    }));
    return;
  }
  if (subcommand === 'synth-memory') {
    const out = required(values.out, '--out');
    const fixture = generateMemoryBaseline(values.seed, integer(values.objects, 128, 1, '--objects'));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(fixture, null, 2)}\n`, { flag: 'wx' });
    await writeJson({ out, formatVersion: fixture.formatVersion, writes: fixture.writes.length, checks: fixture.checks.length });
    return;
  }
  if (subcommand === 'benchmark-memory') {
    const out = required(values.out, '--out');
    await writeJson(await runMemoryBenchmark(out, integer(values.objects, 100_000, 1, '--objects'),
      integer(values.queries, 120, 2, '--queries')));
    return;
  }
  if (subcommand === 'benchmark-hybrid') {
    await writeJson(await runHybridBenchmark(required(values.out, '--out'), integer(values.objects, 100_000, 192, '--objects'),
      integer(values.queries, 120, 3, '--queries')));
    return;
  }
  if (subcommand === 'run' && values.detach === true) {
    // 脱离会话运行：新进程组、标准输入关闭、输出写进输出目录，发起它的终端或会话结束后照常跑完
    const { spawn } = await import('node:child_process');
    const { openSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const out = required(values.out, '--out');
    mkdirSync(out, { recursive: true });
    const stdoutLog = join(out, 'lab-run.out.log');
    const stderrLog = join(out, 'lab-run.err.log');
    const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), 'lab',
      ...args.filter((arg) => arg !== '--detach')], {
      detached: true, stdio: ['ignore', openSync(stdoutLog, 'a'), openSync(stderrLog, 'a')],
    });
    child.unref();
    writeFileSync(join(out, 'lab-run.pid'), `${child.pid}\n`);
    await writeJson({ detached: true, pid: child.pid, stdout: stdoutLog, stderr: stderrLog });
    return;
  }
  if (subcommand === 'run' && values.parallel !== undefined && integer(values.parallel, 1, 1, '--parallel') > 1) {
    await parallelLabRun(args, values, integer(values.parallel, 1, 1, '--parallel'));
    return;
  }
  if (subcommand === 'run') {
    const kind = values.provider ?? 'mock';
    if (kind !== 'mock' && kind !== 'gateway') throw new Error('--provider must be mock or gateway');
    // 每个智能体、每次运行各用一个子目录：同样的请求在不同运行中是独立采样，不能互相复用
    const transport = await cassetteOptions(values);
    const { PiCognitionProvider } = await import('@perennis/providers');
    const gateway = gatewaySettings(values);
    const modelProfile = await readModelProfile(values['model-profile'], gateway.modelId);
    // 任一对象开记忆时所有对象都用严格预算（并行子进程只看到一个对象，由父进程传入 --strict-token-budget）
    const anyMemory = (values.agent ?? ['perennis']).some((agent) => labAgent(agent, values.memory === true).memory);
    const strict = values['strict-token-budget'] === true || anyMemory || modelProfile !== undefined;
    if (strict && kind === 'gateway' && !modelProfile) throw new ModelBudgetError('model_profile_unavailable');
    const out = required(values.out, '--out');
    const records = await runLab({
      scenarioDir: required(values.scenario, '--scenario'),
      agents: values.agent ?? ['perennis'],
      runs: integer(values.runs, 1, 1, '--runs'),
      ...(values['only-run'] === undefined ? {} : { onlyRun: integer(values['only-run'], 0, 0, '--only-run') }),
      outDir: out,
      // 真实网关的运行默认把活库写在磁盘上：进程被强杀时，已经发生的事件仍留在输出目录里；--in-memory 可关闭
      externalArchive: values['external-archive'] === true || (kind === 'gateway' && values['in-memory'] !== true),
      tokenBudget: strict ? labModelBudget : undefined,
      memorySearch: values.memory === true,
      provider: (agent, run) => kind === 'mock' ? labMockProvider()
        : new PiCognitionProvider({ ...gateway, modelProfile, ...transport(agent, `run${run}`) }),
      onProgress: (message) => { process.stderr.write(`${message}\n`); },
    });
    await writeJson({ out, records: records.map(({ agent, run, realMs }) => ({ agent, run, realMs })) });
    return;
  }
  if (subcommand === 'report') {
    const out = required(target, '<out-dir>');
    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')) as { scenario: { dir: string } };
    const scenario = loadScenario(values.scenario ?? manifest.scenario.dir);
    const pricesPath = values.prices === undefined ? 'config/models.json' : required(values.prices, '--prices');
    reportLab(out, readPrices(pricesPath, values.prices !== undefined), scenario.oracle);
    process.stdout.write(readFileSync(join(out, 'report.md'), 'utf8'));
    return;
  }
  throw new Error('Usage: pnpm perennis lab run|report. See pnpm perennis --help.');
}

const balanceOptions = {
  db: { type: 'string' }, name: { type: 'string' }, type: { type: 'string' }, note: { type: 'string' }, unit: { type: 'string' },
  at: { type: 'string' }, reason: { type: 'string' }, kind: { type: 'string' }, account: { type: 'string' },
  from: { type: 'string' }, to: { type: 'string' }, model: { type: 'string', multiple: true }, ratio: { type: 'string' },
  config: { type: 'string' },
} as const;

/** 时间参数：YYYY-MM-DD 视为 UTC 当天零点（endOfDay 时取次日零点）；其余必须是带时区的 ISO 时间 */
function instant(input: unknown, option: string, endOfDay = false): number {
  const text = required(input, option);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return utcDay(text, option, endOfDay)!;
  const time = /(Z|[+-]\d{2}:?\d{2})$/i.test(text) ? Date.parse(text) : NaN;
  if (!Number.isFinite(time)) throw new Error(`${option} must be a date such as 2026-12-01 or an ISO time with a time zone`);
  return time;
}

async function balance(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, options: balanceOptions, allowPositionals: true });
  const [subcommand, ...rest] = positionals;
  const path = values.db === undefined ? '.perennis/runtime.sqlite' : required(values.db, '--db');
  if (path === ':memory:') throw new Error('--db must be a persistent database file');
  const readOnly = subcommand === 'list' || subcommand === 'history' || subcommand === 'spend';
  const storage = new Storage(path, { readOnly });
  const clock = new SystemClock();
  const book = new BalanceBook(storage, () => clock.now());
  const expect = (count: number, usage: string) => {
    if (rest.length !== count) throw new Error(`Usage: balance ${usage}`);
    return rest;
  };
  const accountType = (input: unknown) => {
    if (input === undefined) return undefined;
    if (!accountTypes.includes(input as AccountType)) throw new Error(`--type must be one of ${accountTypes.join(', ')}`);
    return input as AccountType;
  };
  // 手动录入时账户不存在就按默认值登记
  const ensureAccount = (id: string) => { if (!book.account(id)) book.saveAccount({ id }); };
  try {
    switch (subcommand) {
      case 'account': {
        const [id] = expect(1, 'account <id> [--name] [--type] [--note] [--model ...]');
        await writeJson(book.saveAccount({
          id, name: values.name, type: accountType(values.type), note: values.note, models: values.model,
        }));
        break;
      }
      case 'set': {
        const [account, kind, amount] = expect(3, 'set <account> <kind> <amount>');
        await writeJson(storage.transaction(() => {
          ensureAccount(account);
          return book.record({ account, kind, amount, unit: values.unit, note: values.note,
            ...(values.at === undefined ? {} : { observedAt: instant(values.at, '--at') }) }, 'manual');
        }));
        break;
      }
      case 'adjust': {
        const [account, kind, amount] = expect(3, 'adjust <account> <kind> <delta> --reason <reason>');
        const reason = required(values.reason, '--reason') as AdjustmentReason;
        await writeJson(storage.transaction(() => {
          ensureAccount(account);
          return book.adjust({ account, kind, amount, reason, unit: values.unit, note: values.note,
            ...(values.at === undefined ? {} : { observedAt: instant(values.at, '--at') }) }, 'manual');
        }));
        break;
      }
      case 'threshold': {
        const [account, kind, below] = expect(3, 'threshold <account> <kind> <amount|off>');
        book.setThreshold(account, kind, below === 'off' ? null : below);
        await writeJson({ account, kind, below: book.threshold(account, kind) });
        break;
      }
      case 'list': {
        expect(0, 'list');
        await writeJson(balanceAccounts(book));
        break;
      }
      case 'history': {
        const [account] = expect(1, 'history <account> [--kind <kind>]');
        await writeJson(balanceHistory(book, account, values.kind));
        break;
      }
      case 'spend': {
        expect(0, 'spend --account <id> --from <time> --to <time>');
        const { balanceSpend } = await import('@perennis/runtime');
        await writeJson(balanceSpend(storage, {
          account: required(values.account, '--account'), kind: values.kind, models: values.model, ratio: values.ratio,
          from: instant(values.from, '--from'), to: instant(values.to, '--to', true),
        }));
        break;
      }
      case 'fetch': {
        expect(0, 'fetch [--config config/balances.json]');
        const { applyBalanceConfig, collectBalances, httpJsonSource, loadBalanceConfig } = await import('@perennis/runtime');
        const config = loadBalanceConfig(values.config === undefined ? 'config/balances.json' : required(values.config, '--config'));
        applyBalanceConfig(book, config);
        const result = await collectBalances(storage, config.sources.map((source) => httpJsonSource(source)), { now: () => clock.now() });
        await writeJson(result);
        if (result.failed.length) process.exitCode = 1;
        break;
      }
      default:
        throw new Error('Usage: balance account|set|adjust|threshold|list|history|spend|fetch. See pnpm perennis --help.');
    }
  } finally {
    storage.close();
  }
}

async function policy([subcommand, ...args]: string[]): Promise<void> {
  const { checkPolicyFile, formatCheck, formatExplanation, parseRisk, policyJsonSchemaText } = await import('./policy.ts');
  if (subcommand === 'check') {
    const { values, positionals } = parseArgs({ args, options: { json: { type: 'boolean' } }, allowPositionals: true });
    if (!positionals.length) throw new Error('Usage: policy check <policy.json> ...');
    const results = positionals.map(checkPolicyFile);
    if (values.json === true) await writeJson(results);
    else for (const result of results) process.stdout.write(formatCheck(result));
    if (results.some((result) => !result.ok)) process.exitCode = 1;
    return;
  }
  if (subcommand === 'explain') {
    const { values } = parseArgs({ args, options: {
      tool: { type: 'string' }, policy: { type: 'string' }, risk: { type: 'string' },
      'definition-sha256': { type: 'string' }, json: { type: 'boolean' },
    } });
    const { explainTool, readPolicy } = await import('@perennis/sdk');
    const file = values.policy === undefined ? 'policy.json' : required(values.policy, '--policy');
    const loaded = readPolicy(file);
    const definition = values['definition-sha256'];
    if (definition !== undefined && !/^[0-9a-f]{64}$/.test(definition)) throw new Error('--definition-sha256 must be 64 lowercase hex characters');
    const tool = required(values.tool, '--tool');
    // mcp.<server>.<tool> 由 @perennis/mcp 注册，风险只取策略（riskFromPolicy），与宿主判定保持一致
    const explanation = explainTool(loaded.policy, tool, {
      declaredRisk: parseRisk(values.risk), riskFromPolicy: tool.startsWith('mcp.'),
      ...(definition === undefined ? {} : { definitionSha256: definition }),
    });
    if (values.json === true) await writeJson({ ...explanation, policy: { file, sha256: loaded.sha256 } });
    else process.stdout.write(formatExplanation(explanation, { file, sha256: loaded.sha256 }));
    return;
  }
  if (subcommand === 'schema') {
    const { values } = parseArgs({ args, options: { out: { type: 'string' } } });
    if (values.out === undefined) process.stdout.write(policyJsonSchemaText());
    else writeFileSync(required(values.out, '--out'), policyJsonSchemaText());
    return;
  }
  throw new Error('Usage: policy check <file> ... | policy explain --tool <name> [--policy <file>] | policy schema [--out <file>]');
}

async function audit([subcommand, ...args]: string[]): Promise<void> {
  const { exportAudit, verifyAuditFile } = await import('./audit.ts');
  if (subcommand === 'export') {
    const { values } = parseArgs({ args, options: { db: { type: 'string' }, out: { type: 'string' } } });
    const path = values.db === undefined ? '.perennis/runtime.sqlite' : required(values.db, '--db');
    const out = required(values.out, '--out');
    const storage = new Storage(path, { readOnly: true });
    try {
      await writeJson(exportAudit(storage, out));
    } finally {
      storage.close();
    }
    return;
  }
  if (subcommand === 'verify') {
    const { values, positionals } = parseArgs({ args, options: { head: { type: 'string' } }, allowPositionals: true });
    if (positionals.length !== 1) throw new Error('Usage: audit verify <audit.jsonl> [--head <hex>]');
    const result = verifyAuditFile(positionals[0], values.head === undefined ? {} : { head: required(values.head, '--head') });
    await writeJson(result);
    if (!result.ok) {
      process.stderr.write(`${positionals[0]}:${result.line}: ${result.error}\n`);
      process.exitCode = 1;
    }
    return;
  }
  throw new Error('Usage: audit export [--db <file>] --out <audit.jsonl> | audit verify <audit.jsonl> [--head <hex>]');
}

async function writeJson(value: unknown): Promise<void> {
  if (!process.stdout.write(`${JSON.stringify(value)}\n`)) await once(process.stdout, 'drain');
}

async function printEvents(storage: Storage, clock: SystemClock, after: number, follow: boolean): Promise<void> {
  let cursor = after;
  const pageSize = 100;
  for (;;) {
    const page = storage.queryEvents({ after: cursor, limit: pageSize });
    for (const event of page.events) await writeJson(event);
    cursor = page.cursor;
    if (page.scanned === pageSize) continue;
    if (!follow) return;
    await clock.sleep(250);
  }
}

async function main([command, ...args]: string[]): Promise<void> {
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write(help);
    return;
  }
  if (command === 'lab') return lab(args);
  if (command === 'balance') return balance(args);
  if (command === 'policy') return policy(args);
  if (command === 'audit') return audit(args);
  if (command === 'approvals' || command === 'approve' || command === 'reject') {
    const { approvalsCommand } = await import('./approvals.ts');
    await writeJson(approvalsCommand(command, args));
    return;
  }
  if (!Object.hasOwn(commands, command)) throw new Error(`Unknown command ${command}. See pnpm perennis --help.`);
  const options: ParseArgsConfig['options'] = { ...commands[command as keyof typeof commands], db: { type: 'string' } };
  const { values } = parseArgs({ args, options });
  if (command === 'restore') {
    await writeJson(await restoreMemory(required(values.input, '--input'), required(values.output, '--output'),
      values.governance === undefined ? undefined : required(values.governance, '--governance')));
    return;
  }
  const path = values.db === undefined ? '.perennis/runtime.sqlite' : required(values.db, '--db');
  if (path === ':memory:') throw new Error('--db must be a persistent database file');
  if (command === 'console') {
    const { startConsole } = await import('@perennis/console');
    const handle = await startConsole({ database: path, port: integer(values.port, 4317, 0, '--port') });
    process.stdout.write(`Perennis console: ${handle.url}\n`);
    const shutdown = new AbortController();
    const stop = () => shutdown.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      await once(shutdown.signal, 'abort');
    } finally {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
      await handle.close();
    }
    return;
  }
  const readOnly = command === 'status' || command === 'goals' || command === 'events' || command === 'replay' ||
    command === 'backup' || command === 'usage' || command === 'timeline' || command === 'memory-recall' ||
    command === 'skill-search' || command === 'skill-status' || command === 'learning-clusters' ||
    command === 'learning-revalidations' || (command === 'learning-schema' && values.publish !== true);
  const storage = new Storage(path, { create: command === 'init', readOnly });
  const clock = new SystemClock();
  const kernel = new LifeKernel(storage, clock);
  try {
    switch (command) {
      case 'init': {
        const status = kernel.initialize(required(values.id, '--id'), integer(values.budget, 0, 0, '--budget'));
        if (values.governance !== undefined) storage.memory.governance.enable(required(values.governance, '--governance'));
        await writeJson(status);
        break;
      }
      case 'start':
      case 'reason': {
        const { PiCognitionProvider } = await import('@perennis/providers');
        const runtime = await import('@perennis/runtime');
        const { balanceSensor, feedSensor, loadBalanceConfig, loadPolicyFile, NotesWorkspace, policyFromName } = runtime;
        // 定时采集余额默认关闭，只有显式传 --balances 才启用
        const balanceConfig = 'balances' in values && values.balances !== undefined
          ? loadBalanceConfig(required(values.balances, '--balances')) : undefined;
        const policyPath = 'policy' in values && values.policy !== undefined ? required(values.policy, '--policy') : undefined;
        const policy = policyPath === undefined ? undefined : loadPolicyFile(policyPath);
        // 策略文件是权限上限：命令行参数不能打开策略文件拒绝的能力
        if (policy && values['allow-runtime-status'] === true && !policy.allowRuntimeStatus) {
          throw new Error('--allow-runtime-status conflicts with the policy file, which denies read_runtime_status');
        }
        if ((values.memory === true || values.skills === true || values['strict-token-budget'] === true) && values['model-profile'] === undefined) {
          throw new ModelBudgetError('model_profile_unavailable');
        }
        const hybridMemory = await readHybridOptions(values['embedding-profile'] as string[] | undefined);
        if (hybridMemory && values.memory !== true) throw new Error('--embedding-profile requires --memory');
        const watched = values['watch-file'];
        // 命令行参数与策略文件折算成一份运行时配置；控制台改配置时用同一种结构
        const flagConfig = runtime.parseRuntimeConfig({
          capabilities: {
            runtimeStatus: policy ? policy.allowRuntimeStatus : values['allow-runtime-status'] === true,
            sourceSnapshots: policy?.allowSourceSnapshots ?? false,
            notes: Boolean(policy?.allowNotes && policy.workspace),
            memory: values.memory === true,
            skills: values.skills === true,
          },
          notesWorkspace: policy?.allowNotes ? policy.workspace ?? null : null,
          feeds: policy?.feeds ?? [],
          watch: Array.isArray(watched) && watched.length ? {
            workspace: resolve(required(values.workspace ?? process.cwd(), '--workspace')),
            files: watched.map((entry) => required(entry, '--watch-file')),
          } : null,
          model: { gateway: values.gateway ?? null, model: values.model ?? null, profile: values['model-profile'] ?? null },
          decision: values.decision ?? policy?.decisionPolicy ?? null,
        });

        /** 按配置构建一次运行所需的全部设置；只构建对象，不发网络请求，可用来校验新配置 */
        const build = async (config: RuntimeConfig) => {
          // 启动时给了策略文件，它仍是上限：控制台不能打开策略文件拒绝的能力
          if (policy) {
            const caps = config.capabilities;
            if (caps.runtimeStatus && !policy.allowRuntimeStatus) throw new Error('The policy file denies read_runtime_status');
            if (caps.sourceSnapshots && !policy.allowSourceSnapshots) throw new Error('The policy file denies read_source_snapshot');
            if (caps.notes && !policy.allowNotes) throw new Error('The policy file denies notes');
          }
          const gateway = gatewaySettings({ gateway: config.model.gateway ?? undefined, model: config.model.model ?? undefined });
          const modelProfile = await readModelProfile(config.model.profile ?? undefined, gateway.modelId);
          const strict = values['strict-token-budget'] === true || config.capabilities.memory || config.capabilities.skills || modelProfile !== undefined;
          if (strict && !modelProfile) throw new ModelBudgetError('model_profile_unavailable');
          const memoryHybrid = config.capabilities.memory ? hybridMemory : undefined;
          const settings = {
            provider: new PiCognitionProvider({ ...gateway, modelProfile, ...(await cassetteOptions(values))() }),
            tokenBudget: strict ? defaultModelBudget : undefined,
            memorySearch: config.capabilities.memory,
            hybridMemory: memoryHybrid,
            skillDiscovery: config.capabilities.skills,
            allowRuntimeStatus: config.capabilities.runtimeStatus,
            allowSourceSnapshots: config.capabilities.sourceSnapshots || config.capabilities.notes,
            ...(config.capabilities.notes && config.notesWorkspace ? { notes: new NotesWorkspace(resolve(config.notesWorkspace)) } : {}),
            ...(config.decision ? { policy: policyFromName(config.decision) } : {}),
          };
          const files = config.watch ? { workspace: config.watch.workspace, paths: config.watch.files } : undefined;
          if (files) new WorkspaceFileSensor(storage, files);
          return {
            settings,
            files,
            chat: { provider: settings.provider, allowRuntimeStatus: settings.allowRuntimeStatus,
              ...(memoryHybrid || settings.skillDiscovery
                ? { tokenBudget: settings.tokenBudget, memorySearch: settings.memorySearch, hybridMemory: memoryHybrid, skillDiscovery: settings.skillDiscovery } : {}) },
            sensors: [
              ...(config.feeds.length ? [feedSensor(config.feeds)] : []),
              ...(balanceConfig ? [balanceSensor(balanceConfig)] : []),
            ],
          };
        };

        const shutdown = new AbortController();
        const stop = () => shutdown.abort();
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        try {
          if (command === 'reason') {
            const { settings } = await build(flagConfig);
            if (policy) {
              storage.append(newEvent('policy.loaded', 'operator', clock.now(), {
                path: policy.path, sha256: policy.sha256, allowRuntimeStatus: policy.allowRuntimeStatus,
                allowSourceSnapshots: policy.allowSourceSnapshots, allowNotes: policy.allowNotes,
                feeds: policy.feeds.map((feed) => feed.id), decisionPolicy: flagConfig.decision ?? 'immediate',
              }));
            }
            await runRuntime(storage, {
              signal: shutdown.signal,
              restartStopped: values['restart-stopped'] === true,
              cognition: { ...settings, prompt: required(values.prompt, '--prompt'), onResult: writeJson },
            });
            break;
          }

          // 常驻进程：显式给了能力参数或策略文件时以它们为准；
          // 否则沿用库里上次的配置（控制台离线时提交的请求优先）
          const explicit = policy !== undefined || ['allow-runtime-status', 'watch-file', 'gateway', 'model', 'model-profile',
            'memory', 'skills', 'decision'].some((key) => (values as Record<string, unknown>)[key] !== undefined);
          const stored = runtime.readConfigState(storage);
          let config = flagConfig;
          let origin: ConfigOrigin = 'start';
          let requestSeq: number | null = null;
          if (!explicit && stored.pending) {
            try {
              await build(stored.pending.config);
              config = stored.pending.config;
              origin = 'request';
              requestSeq = stored.pending.seq;
            } catch (error) {
              runtime.recordConfigRejected(storage, stored.pending.seq, error, clock.now());
            }
          }
          if (!explicit && origin === 'start' && stored.applied) {
            config = stored.applied.config;
            origin = 'stored';
          }
          let restartStopped = values['restart-stopped'] === true;
          let announced = false;
          for (;;) {
            const built = await build(config);
            if (policy) {
              storage.append(newEvent('policy.loaded', 'operator', clock.now(), {
                path: policy.path, sha256: policy.sha256, allowRuntimeStatus: policy.allowRuntimeStatus,
                allowSourceSnapshots: policy.allowSourceSnapshots, allowNotes: policy.allowNotes,
                feeds: policy.feeds.map((feed) => feed.id), decisionPolicy: config.decision ?? 'immediate',
              }));
            }
            const appliedSeq = runtime.recordConfigApplied(storage, config, origin, requestSeq, clock.now());
            const reload = new AbortController();
            let next: { config: RuntimeConfig; seq: number } | undefined;
            let loop: { readonly busy: boolean } | undefined;
            await runRuntime(storage, {
              signal: shutdown.signal,
              reload: reload.signal,
              restartStopped,
              autonomy: built.settings,
              chat: built.chat,
              skillLearning: config.capabilities.skills,
              files: built.files,
              sensors: [...built.sensors, runtime.configWatcher({
                afterSeq: requestSeq ?? appliedSeq,
                validate: async (candidate) => { await build(candidate); },
                // 自主唤醒和对话回复都结束后再切换，避免打断后重答多花一次调用
                isBusy: () => loop?.busy === true || runtime.cognitionInFlight(storage, appliedSeq),
                onAccept: (candidate, seq) => {
                  next = { config: candidate, seq };
                  reload.abort();
                },
              })],
              onAutonomy: (autonomy) => { loop = autonomy; },
              onReady: (status) => {
                if (!announced) process.stdout.write(`${JSON.stringify(status)}\n`);
                announced = true;
              },
            });
            if (!next || shutdown.signal.aborted) break;
            config = next.config;
            origin = 'request';
            requestSeq = next.seq;
            restartStopped = false;
          }
        } finally {
          process.removeListener('SIGINT', stop);
          process.removeListener('SIGTERM', stop);
        }
        break;
      }
      case 'observe':
        await writeJson(recordObservation(storage, required(values.text, '--text'), clock.now()));
        break;
      case 'chat':
        await writeJson(recordChatMessage(storage, required(values.text, '--text'), clock.now()));
        break;
      case 'status':
        await writeJson(kernel.status());
        break;
      case 'goals':
        await writeJson(readGoals(storage, values.id === undefined ? undefined : required(values.id, '--id')));
        break;
      case 'pause':
      case 'resume':
      case 'stop':
        await writeJson(kernel.control(command));
        break;
      case 'events':
        await printEvents(storage, clock, integer(values.after, 0, 0, '--after'), values.follow === true);
        break;
      case 'replay':
        await printEvents(storage, clock, integer(values.from, 1, 1, '--from') - 1, false);
        break;
      case 'timeline': {
        if (values.html !== undefined) {
          if (values.wake !== undefined) throw new Error('--wake is not supported with --html; use --correlation or --run');
          const { renderTimelineHtml } = await import('./timeline-html.ts');
          const out = required(values.html, '--html');
          const html = renderTimelineHtml(storage, {
            ...(values.correlation === undefined ? {} : { correlation: required(values.correlation, '--correlation') }),
            ...(values.run === undefined ? {} : { run: required(values.run, '--run') }),
          });
          writeFileSync(out, html);
          await writeJson({ out, bytes: Buffer.byteLength(html) });
          break;
        }
        if (values.run !== undefined) throw new Error('--run requires --html');
        const { timeline } = await import('@perennis/lab');
        const query = {
          ...(values.correlation === undefined ? {} : { correlation: required(values.correlation, '--correlation') }),
          ...(values.wake === undefined ? {} : { wake: required(values.wake, '--wake') }),
        };
        for (const line of timeline(storage, query)) process.stdout.write(`${line}\n`);
        break;
      }
      case 'usage': {
        const pricesPath = values.prices === undefined ? 'config/models.json' : required(values.prices, '--prices');
        const report = usageReport(storage, utcDay(values.from, '--from', false), utcDay(values.to, '--to', true),
          readPrices(pricesPath, values.prices !== undefined));
        await writeJson(report);
        break;
      }
      case 'backup': {
        const output = required(values.output, '--output');
        await storage.backupTo(output);
        const governance = statSync(output).isDirectory() ? storage.memory.governance.identity()?.governance_path : undefined;
        await writeJson({ output, ...(governance ? { governance } : {}) });
        break;
      }
      case 'memory-search': {
        const owner = kernel.status().id;
        const limit = integer(values.limit, 20, 1, '--limit');
        if (limit > 100) throw new Error('--limit must be at most 100');
        const query = required(values.query, '--query');
        while (storage.memory.flushIndex() === 256) { /* drain committed batches */ }
        const pending = Number(storage.db.prepare('SELECT count(*) AS n FROM memory_outbox WHERE published=0').get()?.n);
        await writeJson({ results: storage.memory.search(owner, query, limit), ...(pending ? { warnings: ['index_lag'], pending } : {}) });
        break;
      }
      case 'memory-recall': {
        const owner = kernel.status().id;
        const hybrid = await readHybridOptions(values['embedding-profile'] as string[] | undefined, values['shadow-epoch'] as string | undefined);
        const engine = new CognitiveMemory(storage, clock, { agentId: owner, principal: owner }, { hybrid });
        const validAt = values['valid-at'] === undefined ? undefined : Date.parse(required(values['valid-at'], '--valid-at'));
        await writeJson(await engine.recall({
          agentId: owner, principal: owner, text: required(values.query, '--query'),
          mode: (values.mode ?? 'factual') as CognitiveQuery['mode'], validAt,
          environmentVersion: values.environment as string | undefined,
          domainIds: values.domain as string[] | undefined,
          knownThroughCommitSeq: values['known-through'] as string | undefined,
          minCommitSeq: values['min-commit'] as string | undefined, budget: { ...defaultSearchBudget,
            maxUsdMicros: micros(values['embedding-budget-micros'] ?? '0', '--embedding-budget-micros') },
        }));
        break;
      }
      case 'memory-index': {
        const owner = kernel.status().id;
        const adapter = await readEmbeddingAdapter(required(values['embedding-profile'], '--embedding-profile'));
        await writeJson(await new VectorIndex(storage).build(owner, required(values.epoch, '--epoch'), adapter));
        break;
      }
      case 'memory-index-switch': {
        const owner = kernel.status().id;
        if (values['expect-empty'] && values.expect !== undefined) throw new Error('Pass only one of --expect and --expect-empty');
        const expected = values['expect-empty'] ? null : values.expect as string | undefined;
        const epoch = required(values.epoch, '--epoch');
        await writeJson({ epoch, commitSeq: new VectorIndex(storage).activate(owner, epoch, clock.now(), expected) });
        break;
      }
      case 'skill-capture': {
        const experience = new ExperienceJournal(storage, clock).captureGoal(required(values.terminal, '--terminal'));
        if (!experience) throw new Error('Verified runtime trail unavailable');
        await writeJson({ id: experience.id, effect: experience.effect, outcome: experience.outcome, environment: experience.environmentVersion });
        break;
      }
      case 'skill-compile': {
        const ownerId = kernel.status().id;
        const request = JSON.parse(readFileSync(required(values.request, '--request'), 'utf8'));
        if (request.ownerId !== undefined && request.ownerId !== ownerId) throw new Error('Compile request owner does not match the runtime');
        const jobId = new ExperienceCompiler(storage, clock).enqueue(skillCompileRequestSchema.parse({ ...request, ownerId }));
        await writeJson({ jobId });
        break;
      }
      case 'skill-work': {
        const compiler = new ExperienceCompiler(storage, clock);
        const id = required(values.job, '--job');
        if (compiler.job(id)?.owner !== kernel.status().id) throw new Error('Compile job unavailable');
        const session = kernel.claim();
        try { await writeJson(compiler.work(session, new AbortController().signal, id)); }
        finally { kernel.release(session); }
        break;
      }
      case 'skill-status': {
        const compiler = new ExperienceCompiler(storage, clock);
        const job = compiler.registry.supported && compiler.job(required(values.job, '--job'));
        if (!job || job.owner !== kernel.status().id) throw new Error('Compile job unavailable');
        const attempt = job.latest_attempt && compiler.registry.attempt(job.latest_attempt);
        await writeJson({ jobId: job.id, status: job.status,
          ...(attempt ? { attempt: attempt.id, attemptState: attempt.state, reportRef: attempt.report_ref } : {}) });
        break;
      }
      case 'skill-publish': {
        const registry = new SkillRegistry(storage, clock);
        const id = required(values.attempt, '--attempt');
        const attempt = registry.attempt(id);
        if (!attempt || JSON.parse(attempt.manifest).ref.ownerId !== kernel.status().id) throw new Error('Compile attempt unavailable');
        await writeJson(registry.publish(id));
        break;
      }
      case 'skill-search': {
        await writeJson(new SkillRegistry(storage, clock).search(kernel.status().id, required(values.effect, '--effect'),
          required(values.environment, '--environment')));
        break;
      }
      case 'skill-run': {
        const effect = required(values.effect, '--effect');
        const gateway = new SkillGateway(storage, clock, { effects: new Set([effect]), capabilities: new Set(['skill.execute']) });
        const args = { skillId: required(values.id, '--id'), effect, environmentVersion: required(values.environment, '--environment'),
          features: skillFeaturesSchema.parse(JSON.parse(readFileSync(required(values.features, '--features'), 'utf8'))) };
        const sessionId = kernel.claim();
        try { await writeJson(gateway.decide({ sessionId, ...args })); }
        finally { kernel.release(sessionId); }
        break;
      }
      case 'skill-rollback': {
        const version = integer(required(values.expect, '--expect'), 1, 1, '--expect');
        const to = values.to === undefined ? undefined : integer(values.to, 1, 1, '--to');
        const selected = new SkillRegistry(storage, clock).rollback(kernel.status().id, required(values.id, '--id'), version, to);
        await writeJson({ version: selected?.manifest.ref.version ?? null });
        break;
      }
      case 'skill-propagate': {
        await writeJson({ processed: new SkillRegistry(storage, clock).propagate(integer(values.limit, 32, 1, '--limit')) });
        break;
      }
      case 'learning-step': {
        const learner = new ContinuousLearning(storage, clock);
        const session = kernel.claim();
        try {
          const imported = learner.experiences.importRuntime();
          const processed = learner.work(session, new AbortController().signal, integer(values.limit, 16, 1, '--limit'));
          await writeJson({ imported, processed, ready: learner.readyGeneration() !== undefined });
        } finally { kernel.release(session); }
        break;
      }
      case 'learning-clusters': {
        const owner = kernel.status().id;
        const learner = new ContinuousLearning(storage, clock);
        const ids = learner.clusters(owner, required(values.effect, '--effect'), required(values.environment, '--environment'));
        await writeJson(ids.map((id) => learner.cluster(owner, id)));
        break;
      }
      case 'learning-schema': {
        const request = JSON.parse(readFileSync(required(values.request, '--request'), 'utf8'));
        const ownerId = kernel.status().id;
        if (request.ownerId !== undefined && request.ownerId !== ownerId) throw new Error('Schema request owner does not match the runtime');
        const schemas = new SchemaInduction(storage, clock);
        if (values.revalidation && !values.publish) throw new Error('--revalidation requires --publish');
        const input = { ...request, ownerId };
        await writeJson(values.publish ? schemas.publish(input, values.revalidation as string | undefined) : schemas.replay(input));
        break;
      }
      case 'learning-revalidations': {
        const tasks = new ContinuousLearning(storage, clock).revalidations(kernel.status().id);
        const compiler = new ExperienceCompiler(storage, clock);
        await writeJson(tasks.map(({ requested, result, ...task }) => ({
          ...task, result, status: !result ? 'awaiting_evidence' : task.kind === 'schema' ? 'published' : compiler.job(result)?.status,
        })));
        break;
      }
      case 'skill-environment': {
        const id = new SkillRevalidation(storage, clock).requestEnvironment(kernel.status().id, required(values.id, '--id'),
          required(values.environment, '--environment'));
        await writeJson({ id });
        break;
      }
      case 'skill-revalidate': {
        const cases = JSON.parse(readFileSync(required(values.cases, '--cases'), 'utf8'));
        const jobId = new SkillRevalidation(storage, clock).enqueue(kernel.status().id, required(values.id, '--id'), cases);
        await writeJson({ jobId });
        break;
      }
      case 'memory-delete':
      case 'memory-acl': {
        const owner = kernel.status().id;
        if ((values.event === undefined) === (values.note === undefined)) throw new Error('Pass exactly one of --event or --note');
        const kind = values.event === undefined ? 'note' : 'event';
        const id = required(values.event ?? values.note, kind === 'event' ? '--event' : '--note');
        if (kind === 'event' ? !storage.readEvent(id) : !storage.memory.note(owner, id)) throw new Error('Unknown memory target');
        if (command === 'memory-delete') storage.memory.governance.change(owner, kind, id, clock.now());
        else {
          if (values.access !== 'allow' && values.access !== 'deny') throw new Error('--access must be allow or deny');
          storage.memory.governance.change(owner, kind, id, clock.now(), required(values.principal, '--principal'), values.access === 'allow');
        }
        await writeJson({ id, kind });
        break;
      }
      case 'memory-compact': {
        const owner = kernel.status().id;
        const { NotesWorkspace } = await import('@perennis/runtime');
        storage.memory.compact();
        for (const { root } of storage.db.prepare('SELECT root FROM note_workspaces WHERE owner_id=?').all(owner)) {
          if (typeof root === 'string' && statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
            new NotesWorkspace(root).purgeDeleted(storage, owner);
          }
        }
        await writeJson({ compacted: true });
        break;
      }
    }
  } finally {
    storage.close();
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
