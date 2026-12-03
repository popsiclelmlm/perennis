import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { recordFeedItem, recordObservation, sha256 } from '@perennis/runtime';
import type { RuntimeSensor } from '@perennis/runtime';
import { hasLiveSession } from '@perennis/storage';

export type StreamItem =
  | { at: number; kind: 'feed.item'; source: string; url: string; title: string; snapshot: string }
  | { at: number; kind: 'operator'; text: string };

export interface Scenario {
  dir: string;
  id: string;
  start: number;
  end: number;
  seed: string;
  dailyBudget: number;
  /** 每次唤醒结束后经过的虚拟时间，模拟模型延迟 */
  simulatedLatencyMs: number;
  stream: StreamItem[];
  snapshots: Map<string, string>;
  /** 人工标注的重要快照哈希 */
  oracle: Set<string>;
}

function fail(dir: string, message: string): never {
  throw new Error(`Invalid scenario ${dir}: ${message}`);
}

function time(dir: string, value: unknown, field: string): number {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(parsed)) fail(dir, `${field} must be an ISO 8601 time`);
  return parsed;
}

/**
 * 读取场景目录：
 *   scenario.json  { id, start, durationHours, seed, dailyBudget, simulatedLatencyMs? }
 *   stream.jsonl   每行一条观察，按 at 升序
 *   snapshots/<sha256>.txt  信息源正文
 *   oracle.json    可选，{ important: [{ snapshot, why }] }
 */
export function loadScenario(dir: string): Scenario {
  const config = JSON.parse(readFileSync(join(dir, 'scenario.json'), 'utf8')) as Record<string, unknown>;
  if (typeof config.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(config.id)) fail(dir, 'id is invalid');
  const start = time(dir, config.start, 'start');
  const hours = config.durationHours;
  if (typeof hours !== 'number' || !(hours > 0) || hours > 24 * 60) fail(dir, 'durationHours must be within 60 days');
  const dailyBudget = config.dailyBudget;
  if (!Number.isSafeInteger(dailyBudget) || (dailyBudget as number) < 0) fail(dir, 'dailyBudget must be a nonnegative integer');
  const latency = config.simulatedLatencyMs ?? 20_000;
  if (!Number.isSafeInteger(latency) || (latency as number) < 0) fail(dir, 'simulatedLatencyMs must be a nonnegative integer');
  const end = start + Math.round(hours * 3_600_000);

  const snapshots = new Map<string, string>();
  const stream: StreamItem[] = [];
  const lines = readFileSync(join(dir, 'stream.jsonl'), 'utf8').split('\n');
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const raw = JSON.parse(line) as Record<string, unknown>;
    const at = time(dir, raw.at, `stream line ${index + 1} at`);
    if (at < start || at >= end) fail(dir, `stream line ${index + 1} is outside the scenario window`);
    if (stream.length && at < stream[stream.length - 1].at) fail(dir, `stream line ${index + 1} is out of order`);
    if (raw.kind === 'operator' && typeof raw.text === 'string') {
      stream.push({ at, kind: 'operator', text: raw.text });
    } else if (raw.kind === 'feed.item' && typeof raw.source === 'string' && typeof raw.url === 'string' &&
        typeof raw.title === 'string' && typeof raw.snapshot === 'string' && /^[0-9a-f]{64}$/.test(raw.snapshot)) {
      if (!snapshots.has(raw.snapshot)) {
        const content = readFileSync(join(dir, 'snapshots', `${raw.snapshot}.txt`), 'utf8');
        if (sha256(content) !== raw.snapshot) fail(dir, `snapshot ${raw.snapshot} does not match its hash`);
        snapshots.set(raw.snapshot, content);
      }
      stream.push({ at, kind: 'feed.item', source: raw.source, url: raw.url, title: raw.title, snapshot: raw.snapshot });
    } else {
      fail(dir, `stream line ${index + 1} has an unknown shape`);
    }
  }

  const oracle = new Set<string>();
  let oracleText: string | undefined;
  try {
    oracleText = readFileSync(join(dir, 'oracle.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (oracleText !== undefined) {
    const parsed = JSON.parse(oracleText) as { important?: { snapshot?: unknown }[] };
    for (const entry of parsed.important ?? []) {
      if (typeof entry.snapshot !== 'string' || !snapshots.has(entry.snapshot)) fail(dir, 'oracle refers to an unknown snapshot');
      oracle.add(entry.snapshot);
    }
  }

  return {
    dir, id: config.id, start, end, seed: String(config.seed ?? config.id), dailyBudget: dailyBudget as number,
    simulatedLatencyMs: latency as number, stream, snapshots, oracle,
  };
}

/** 在虚拟时钟下按时间戳把场景中的观察注入运行时 */
export function scenarioSensor(scenario: Scenario): RuntimeSensor {
  return {
    id: `scenario:${scenario.id}`,
    async run({ storage, clock, sessionId, signal }) {
      for (const item of scenario.stream) {
        const wait = item.at - clock.now();
        try {
          if (wait > 0) await clock.sleep(wait, signal);
        } catch (error) {
          if (signal.aborted) return;
          throw error;
        }
        if (signal.aborted) return;
        const state = storage.readRuntime();
        // 与真实感知器一致：没有有效租约或已暂停时不感知
        if (!state || state.session_id !== sessionId || state.mode !== 'running' || !hasLiveSession(state, clock.now())) continue;
        if (item.kind === 'operator') recordObservation(storage, item.text, clock.now());
        else {
          recordFeedItem(storage, {
            source: item.source, url: item.url, title: item.title, content: scenario.snapshots.get(item.snapshot)!,
          }, clock.now());
        }
      }
    },
  };
}
