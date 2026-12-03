import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';
import { LifeKernel, VirtualClock } from '@perennis/kernel';
import { seededIdSource, useIdSource } from '@perennis/protocol';
import type { CognitionProvider } from '@perennis/protocol';
import { NotesWorkspace, policyFromName, runRuntime } from '@perennis/runtime';
import type { ModelBudgetLimits } from '@perennis/runtime';
import { restoreMemory, Storage } from '@perennis/storage';
import { loadScenario, scenarioSensor } from './scenario.ts';
import type { Scenario } from './scenario.ts';

/**
 * 实验对象的名称：决策策略，加可选的记忆后缀。
 *   perennis-mem / perennis-nomem：注意力门，开 / 关记忆（记忆检索工具与认知前的记忆分诊）
 *   perennis-triage：只开认知前的记忆分诊，不向模型暴露记忆检索工具（探索用，不在预注册的三组之内）
 *   cron-15m 等：基线；不带后缀时记忆取 LabRunOptions.memorySearch
 * 所有对象拿到同样的行动能力（含 update_note）和同一个引用校验器，只在决策机制上不同。
 */
export function labAgent(name: string, memoryDefault = false): { policy: string; memory: boolean; triage: boolean } {
  const match = /^(.+)-(mem|nomem|triage)$/.exec(name);
  if (match) return { policy: match[1], memory: match[2] === 'mem', triage: match[2] !== 'nomem' };
  return { policy: name, memory: memoryDefault, triage: memoryDefault };
}

/**
 * 实验用的模型预算。记忆检索按 token 计量，必须启用严格预算；运行时的默认预算每次认知只允许 3 次请求，
 * 不够一次“提目标、读快照、写笔记、总结”的流程，也装不下 20 条的批量唤醒。只要有一个对象开记忆，
 * 所有对象都用这份预算，保证预算口径一致。
 */
export const labModelBudget: ModelBudgetLimits = {
  // 输入按模型画像计数。真实网关用的画像按 UTF-8 字节计，字节数是 token 数的上界（g1-real 的 736 次录制中
  // 字节数 / prompt_tokens 最低 1.36），所以单次上限 262,144 字节约相当于 7.8 万到 19 万 token
  maxInputTokens: 262_144, maxOutputTokens: 8_192, totalInputTokens: 1_048_576, totalOutputTokens: 131_072, maxCalls: 18,
};

export interface LabRunOptions {
  scenarioDir: string;
  /** 实验对象名称，见 labAgent：perennis-mem、perennis-nomem、cron-15m、cron-60m …… */
  agents: readonly string[];
  runs: number;
  /** 只跑这一个运行序号（并行时由子进程使用） */
  onlyRun?: number;
  outDir: string;
  externalArchive?: boolean;
  /** 未指定且有对象开记忆时，所有对象都用 labModelBudget */
  tokenBudget?: ModelBudgetLimits;
  /** 不带 -mem / -nomem 后缀的对象是否开启记忆 */
  memorySearch?: boolean;
  /** 为每个“智能体 × 运行序号”创建认知组件 */
  provider(agent: string, run: number): CognitionProvider;
  /** 单次唤醒最长允许的真实等待时间，超时视为驱动器死锁 */
  maxWakeRealMs?: number;
  onProgress?(message: string): void;
}

export interface LabRunRecord {
  agent: string;
  run: number;
  database: string;
  /** 本次运行的笔记工作区 */
  workspace: string;
  backupPath?: string;
  governancePath?: string;
  realMs: number;
}

// 虚拟时钟下的调度间隔：比真实运行粗，避免回放多天数据时空转
const labTiming = { heartbeatMs: 60_000, sessionLeaseMs: 300_000, sensorsMs: 3_600_000, checkpointMs: 3_600_000 };
const labPollMs = 30_000;

async function settle(probe: { busy: boolean } | undefined, maxWakeRealMs: number): Promise<void> {
  for (let index = 0; index < 3; index += 1) await setImmediate();
  const startedAt = Date.now();
  for (let spins = 0; probe?.busy; spins += 1) {
    if (Date.now() - startedAt > maxWakeRealMs) throw new Error('A wake did not finish; the lab driver cannot advance time');
    // 本地回放通常几轮事件循环就结束；真实网关请求要等几秒，此时改为短暂休眠，避免空转占满 CPU
    if (spins < 200) await setImmediate();
    else await sleep(10);
  }
  for (let index = 0; index < 3; index += 1) await setImmediate();
}

async function runOne(scenario: Scenario, agent: string, run: number, options: LabRunOptions): Promise<LabRunRecord> {
  const startedAt = Date.now();
  const restoreIds = useIdSource(seededIdSource(`${scenario.seed}:${run}`));
  mkdirSync(options.outDir, { recursive: true });
  const managed = options.externalArchive ? mkdtempSync(join(options.outDir, `${agent}.run${run}-`)) : undefined;
  const live = managed && join(managed, 'live');
  const storage = live ? new Storage(join(live, 'runtime.sqlite'), { create: true }) : new Storage(':memory:');
  const clock = new VirtualClock(scenario.start);
  const stop = new AbortController();
  let probe: { busy: boolean } | undefined;
  let running: Promise<void> | undefined;
  const workspace = live ? join(live, 'workspace') : join(options.outDir, `${agent}.run${run}.workspace`);
  rmSync(workspace, { recursive: true, force: true });
  try {
    new LifeKernel(storage, clock).initialize(`lab-${scenario.id}`.slice(0, 64), scenario.dailyBudget);
    const governancePath = managed && storage.memory.governance.enable(join(managed, 'governance.sqlite')).governance_path;
    const { policy, memory, triage } = labAgent(agent, options.memorySearch);
    running = runRuntime(storage, {
      clock,
      signal: stop.signal,
      timing: labTiming,
      sensors: [scenarioSensor(scenario)],
      autonomy: {
        provider: options.provider(agent, run),
        tokenBudget: options.tokenBudget,
        memorySearch: memory,
        memoryTriage: triage,
        policy: policyFromName(policy),
        allowRuntimeStatus: true,
        allowSourceSnapshots: true,
        notes: new NotesWorkspace(workspace),
        pollMs: labPollMs,
        simulatedLatencyMs: scenario.simulatedLatencyMs,
      },
      onAutonomy: (loop) => { probe = loop; },
    });
    let failure: unknown;
    running.catch((error: unknown) => { failure = error; });
    // 只用于发现驱动器死锁：真实网关下一次批量唤醒最多 18 次请求、每次最长 90 秒
    const maxWakeRealMs = options.maxWakeRealMs ?? 30 * 60_000;
    while (clock.now() < scenario.end) {
      await settle(probe, maxWakeRealMs);
      if (failure) throw failure;
      const next = clock.nextDeadline();
      if (next === undefined) throw new Error('The runtime stopped waiting on the clock');
      clock.advance(Math.max(0, Math.min(next, scenario.end) - clock.now()));
    }
    await settle(probe, maxWakeRealMs);
    stop.abort();
    await running;
    if (managed && governancePath) {
      const backupPath = join(managed, 'backup');
      await storage.backupTo(backupPath);
      const restored = await restoreMemory(backupPath, join(managed, 'restored'), governancePath);
      return { agent, run, ...restored, backupPath, governancePath, realMs: Date.now() - startedAt };
    }
    const database = join(options.outDir, `${agent}.run${run}.sqlite`);
    rmSync(database, { force: true });
    await storage.backupTo(database);
    return { agent, run, database, workspace, realMs: Date.now() - startedAt };
  } finally {
    stop.abort();
    await running?.catch(() => undefined);
    storage.close();
    if (live) rmSync(live, { recursive: true, force: true });
    restoreIds();
  }
}

/** 依次运行每个“智能体 × 运行序号”组合（ID 生成器是进程级的，不能并行） */
export async function runLab(options: LabRunOptions): Promise<LabRunRecord[]> {
  if (!options.agents.length) throw new Error('At least one agent is required');
  if (!Number.isSafeInteger(options.runs) || options.runs < 1) throw new RangeError('runs must be a positive integer');
  for (const agent of options.agents) policyFromName(labAgent(agent).policy);
  const scenario = loadScenario(options.scenarioDir);
  const anyMemory = options.agents.some((agent) => labAgent(agent, options.memorySearch).memory);
  const shared = { ...options, tokenBudget: options.tokenBudget ?? (anyMemory ? labModelBudget : undefined) };
  const records: LabRunRecord[] = [];
  for (const agent of options.agents) {
    for (let run = 0; run < options.runs; run += 1) {
      // 并行运行时每个子进程只跑一个运行序号，种子仍由序号决定，结果与串行一致
      if (options.onlyRun !== undefined && run !== options.onlyRun) continue;
      options.onProgress?.(`running ${agent} #${run}`);
      records.push(await runOne(scenario, agent, run, shared));
    }
  }
  writeFileSync(join(options.outDir, 'manifest.json'), `${JSON.stringify({
    scenario: { id: scenario.id, dir: scenario.dir, start: new Date(scenario.start).toISOString(), end: new Date(scenario.end).toISOString() },
    agents: options.agents,
    runs: options.runs,
    records: records.map(({ agent, run, database, workspace, backupPath, governancePath }) => ({
      agent, run, database: relative(options.outDir, database), workspace: relative(options.outDir, workspace),
      ...(backupPath && governancePath ? {
        backupPath: relative(options.outDir, backupPath), governancePath: relative(options.outDir, governancePath),
      } : {}),
    })),
  }, null, 2)}\n`);
  return records;
}
