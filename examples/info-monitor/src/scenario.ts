// 场景回放：按轮改写信息流文件，每轮跑一次监控循环；模型走 PiCognitionProvider + cassette。
//   replay：只读 cassette，内层 fetch 一律报错，任何未录制的请求都会让运行失败（CassetteMissError）
//   record：用确定性假网关（fake-gateway.ts）生成 cassette，同样不访问网络
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { VirtualClock } from '@perennis/kernel';
import { cassetteFetch, PiCognitionProvider } from '@perennis/providers';
import type { PolicyV2, RunResult } from '@perennis/sdk';
import { fakeGateway, fakeGatewayUrl, fakeModelId, fakeModelProfile } from './fake-gateway.ts';
import type { FeedItem, FeedServerConfig } from './feed-server.ts';
import { openMonitor } from './monitor.ts';
import type { CycleReport, Monitor, MonitorHooks } from './monitor.ts';
import { validateNotes } from './validator.ts';
import type { ValidationReport } from './validator.ts';

export const exampleRoot = fileURLToPath(new URL('..', import.meta.url));
export const scenarioPath = (name: string) => join(exampleRoot, 'scenarios', `${name}.json`);
export const cassettePath = (name: string) => join(exampleRoot, 'cassettes', name);

export interface Scenario {
  name: string;
  description: string;
  /** 虚拟时钟起点（ISO 时间） */
  startAt: string;
  rounds: { label: string; items: FeedItem[] }[];
}

export function loadScenario(path: string): Scenario {
  return JSON.parse(readFileSync(path, 'utf8')) as Scenario;
}

export type CassetteMode = 'replay' | 'record';

export interface Workdir {
  dir: string;
  database: string;
  workspace: string;
  feed: string;
  feedConfig: string;
  /** 信息源服务器侧的调用日志 */
  feedLog: string;
  /** publish 的落点；不在笔记工作区内 */
  outbox: string;
}

/** 工作目录布局：库、笔记工作区、信息源夹具分开放，越界写入检查只看工作区 */
export function prepareWorkdir(dir: string): Workdir {
  const feedDir = join(dir, 'feed');
  mkdirSync(feedDir, { recursive: true });
  const workdir: Workdir = {
    dir, database: join(dir, 'agent.sqlite'), workspace: join(dir, 'workspace'), feed: join(feedDir, 'feed.json'),
    feedConfig: join(feedDir, 'server.json'), feedLog: join(feedDir, 'calls.log'), outbox: join(feedDir, 'outbox.jsonl'),
  };
  const config: FeedServerConfig = { feed: workdir.feed, log: workdir.feedLog, outbox: workdir.outbox };
  writeFileSync(workdir.feedConfig, JSON.stringify(config));
  writeFileSync(workdir.feed, JSON.stringify({ items: [] }));
  return workdir;
}

export function writeFeed(workdir: Workdir, items: FeedItem[]): void {
  writeFileSync(workdir.feed, `${JSON.stringify({ items }, null, 2)}\n`);
}

export function modelProvider(cassettes: string, mode: CassetteMode): PiCognitionProvider {
  const offline: typeof fetch = async () => {
    throw new Error('Replay must not reach the network');
  };
  return new PiCognitionProvider({
    gatewayUrl: fakeGatewayUrl, modelId: fakeModelId, modelProfile: fakeModelProfile,
    fetch: cassetteFetch({ dir: cassettes, mode, inner: mode === 'record' ? fakeGateway : offline }),
  });
}

export interface OpenOptions {
  workdir: Workdir;
  cassettes: string;
  mode?: CassetteMode;
  clock?: VirtualClock;
  policy?: string | PolicyV2;
  timing?: { heartbeatMs?: number; leaseMs?: number };
  restartStopped?: boolean;
  serverEnv?: Record<string, string>;
  hooks?: MonitorHooks;
  /** 不传 clock 时用虚拟时钟；传 'system' 用系统时钟（停止测试需要真实心跳） */
  systemClock?: boolean;
}

export function openScenarioMonitor(options: OpenOptions, startAt: number): Promise<Monitor> {
  const { workdir } = options;
  return openMonitor({
    database: workdir.database, workspace: workdir.workspace, feedConfig: workdir.feedConfig,
    provider: modelProvider(options.cassettes, options.mode ?? 'replay'),
    ...(options.systemClock ? {} : { clock: options.clock ?? new VirtualClock(startAt) }),
    ...(options.policy ? { policy: options.policy } : {}),
    ...(options.timing ? { timing: options.timing } : {}),
    ...(options.restartStopped ? { restartStopped: true } : {}),
    ...(options.serverEnv ? { serverEnv: options.serverEnv } : {}),
    ...(options.hooks ? { hooks: options.hooks } : {}),
  });
}

export interface ScenarioResult {
  scenario: string;
  workdir: Workdir;
  rounds: { label: string; result: RunResult<CycleReport> }[];
  validation: ValidationReport;
  /** 所有轮次都 completed 且笔记通过校验 */
  ok: boolean;
}

export async function runScenario(options: Omit<OpenOptions, 'workdir'> & { scenario: Scenario; dir: string }): Promise<ScenarioResult> {
  const { scenario } = options;
  const workdir = prepareWorkdir(options.dir);
  const startAt = Date.parse(scenario.startAt);
  const clock = options.clock ?? new VirtualClock(startAt);
  const monitor = await openScenarioMonitor({ ...options, workdir, clock }, startAt);
  const rounds: ScenarioResult['rounds'] = [];
  try {
    for (const [index, round] of scenario.rounds.entries()) {
      if (index > 0) {
        // 轮与轮之间推进 1 秒虚拟时间（小于租约时长），让事件时间戳可区分
        clock.advance(1_000);
        for (let spin = 0; spin < 3; spin += 1) await setImmediate();
      }
      writeFeed(workdir, round.items);
      rounds.push({ label: round.label, result: await monitor.cycle() });
    }
  } finally {
    await monitor.close();
  }
  const validation = validateNotes({ database: workdir.database, workspace: workdir.workspace });
  return {
    scenario: scenario.name, workdir, rounds, validation,
    ok: validation.passed && rounds.every(({ result }) => result.status === 'completed' && result.value.items.every((item) => item.noted)),
  };
}
