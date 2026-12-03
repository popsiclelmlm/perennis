import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { feedSnapshot, fetchFeed, parseFeed, sha256 } from '@perennis/runtime';
import type { FeedSource } from '@perennis/runtime';

export interface ScenarioItem {
  at: number;
  source: string;
  url: string;
  title: string;
  content: string;
}

/** 把条目写成场景目录（scenario.json、stream.jsonl、snapshots/）；已存在的 oracle.json 不会被覆盖 */
export function writeScenario(dir: string, scenario: {
  id: string; start: number; end: number; dailyBudget: number; items: ScenarioItem[];
  /** 可选：积累段与测试段的切点（记忆开关实验用），写入 scenario.json 的 split 字段 */
  split?: number;
}) {
  const items = [...scenario.items].sort((a, b) => a.at - b.at || a.url.localeCompare(b.url));
  mkdirSync(join(dir, 'snapshots'), { recursive: true });
  const lines = items.map((item) => {
    const snapshot = sha256(item.content);
    writeFileSync(join(dir, 'snapshots', `${snapshot}.txt`), item.content);
    return JSON.stringify({ at: new Date(item.at).toISOString(), kind: 'feed.item', source: item.source, url: item.url, title: item.title, snapshot });
  });
  writeFileSync(join(dir, 'stream.jsonl'), lines.length ? `${lines.join('\n')}\n` : '');
  const hours = Math.max(1, Math.ceil((scenario.end - scenario.start) / 3_600_000));
  writeFileSync(join(dir, 'scenario.json'), `${JSON.stringify({
    id: scenario.id, start: new Date(scenario.start).toISOString(), durationHours: hours, seed: scenario.id,
    dailyBudget: scenario.dailyBudget, simulatedLatencyMs: 20_000,
    ...(scenario.split === undefined ? {} : { split: new Date(scenario.split).toISOString() }),
  }, null, 2)}\n`);
  return { items: items.length, hours };
}

function scenarioId(dir: string): string {
  return basename(dir).replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 64) || 'scenario';
}

/**
 * 从已保存的 RSS / Atom 文件生成场景：条目时间取发布时间，没有时间的条目跳过。
 * 场景窗口从最早条目所在的 UTC 日开始，到最晚条目后的下一个 UTC 日结束。
 */
export function importFeeds(files: readonly { path: string; source: string }[], dir: string, dailyBudget = 200, lastDays?: number) {
  const items: ScenarioItem[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const file of files) {
    for (const item of parseFeed(readFileSync(file.path, 'utf8'))) {
      if (item.publishedAt === undefined) {
        skipped += 1;
        continue;
      }
      const key = `${file.source}\n${item.key}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ at: item.publishedAt, source: file.source, url: item.url, title: item.title, content: feedSnapshot(item) });
    }
  }
  if (!items.length) throw new Error('No dated feed items were found');
  const day = 86_400_000;
  // 订阅源常带很久以前的条目；只保留最新条目之前若干天，避免场景窗口过长
  if (lastDays !== undefined) {
    const newest = Math.max(...items.map((item) => item.at));
    const kept = items.filter((item) => item.at > newest - lastDays * day);
    skipped += items.length - kept.length;
    items.splice(0, items.length, ...kept);
  }
  const start = Math.floor(Math.min(...items.map((item) => item.at)) / day) * day;
  const end = (Math.floor(Math.max(...items.map((item) => item.at)) / day) + 1) * day;
  return { ...writeScenario(dir, { id: scenarioId(dir), start, end, dailyBudget, items }), skipped };
}

/**
 * 按真实时间轮询白名单信息源并记录成场景。第一次抓取到的条目也计入（时间为抓取时刻），
 * 之后只记录新条目。每轮结束后都会重写场景文件，中途停止也能得到可用的场景。
 */
export async function captureFeeds(feeds: readonly FeedSource[], dir: string, options: {
  durationMs: number; dailyBudget?: number; signal?: AbortSignal; onProgress?(message: string): void; transport?: typeof fetch;
}) {
  const start = Date.now();
  const end = start + options.durationMs;
  const items: ScenarioItem[] = [];
  const seen = new Set<string>();
  const nextAt = new Map(feeds.map((feed) => [feed.id, start]));
  const save = () => writeScenario(dir, { id: scenarioId(dir), start, end: Math.max(Date.now(), start + 3_600_000), dailyBudget: options.dailyBudget ?? 200, items });
  while (Date.now() < end && !options.signal?.aborted) {
    for (const feed of feeds) {
      if (Date.now() < nextAt.get(feed.id)!) continue;
      nextAt.set(feed.id, Date.now() + feed.pollMinutes * 60_000);
      try {
        const fetched = await fetchFeed(feed, options.signal, options.transport);
        let added = 0;
        for (const item of fetched.reverse()) {
          const key = `${feed.id}\n${item.key}`;
          if (seen.has(key)) continue;
          seen.add(key);
          added += 1;
          items.push({ at: Date.now(), source: feed.id, url: item.url, title: item.title, content: feedSnapshot(item) });
        }
        options.onProgress?.(`${feed.id}: ${added} new item(s), ${items.length} in total`);
      } catch (error) {
        if (options.signal?.aborted) break;
        options.onProgress?.(`${feed.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    save();
    const wait = Math.max(1_000, Math.min(end, ...nextAt.values()) - Date.now());
    try {
      await sleep(wait, undefined, { signal: options.signal });
    } catch {
      break;
    }
  }
  return save();
}
