import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { feedSnapshot, parseFeed, sha256 } from '@perennis/runtime';
import { writeScenario } from './capture.ts';
import type { ScenarioItem } from './capture.ts';
import { loadScenario } from './scenario.ts';

/**
 * 可复现的真实场景构建：
 *   1. 源列表写在可提交的配置文件里（白名单、只读）；
 *   2. `fetch` 把每个订阅源原文存到本机原文目录（默认 .perennis/feeds/<id>/，不提交）；
 *   3. `build` 只读原文目录，按固定时间窗生成场景，并与锁文件中的原文哈希、stream.jsonl 哈希核对。
 * 订阅源会随时间滚动，重新抓取一般得不到同样的条目；可复现以原文目录 + 锁文件为准。
 */

export interface ScenarioSourceConfig {
  id: string;
  kind: string;
  urls: string[];
  note?: string;
  /** 订阅源历史够不到窗口起点时，必须写明为何仍然收录；不写则构建失败 */
  allowTruncated?: string;
}

export interface ScenarioBuildConfig {
  id: string;
  description?: string;
  start: number;
  end: number;
  /** 积累段与测试段的切点 */
  split: number;
  dailyBudget: number;
  /** 绝对路径；锁文件记录原文哈希与 stream.jsonl 哈希 */
  lock?: string;
  /** 绝对路径；oracle 标注（含近重复簇），构建时复制进场景目录 */
  oracle?: string;
  sources: ScenarioSourceConfig[];
}

export interface RawInput {
  file: string;
  url: string;
  sha256: string;
}

export interface ScenarioLock {
  id: string;
  inputs: RawInput[];
  stream: { sha256: string; items: number };
}

const sourceId = /^[a-z0-9][a-z0-9-]{0,63}$/;
const maxRawBytes = 16 * 1024 * 1024;

function hashBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isoTime(value: unknown, field: string): number {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(parsed)) throw new Error(`${field} must be an ISO 8601 time`);
  return parsed;
}

function onlyKeys(value: Record<string, unknown>, allowed: string[], where: string) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`${where} has an unknown field: ${key}`);
}

/** 读取并严格校验构建配置；lock / oracle 路径按配置文件所在目录解析 */
export function loadBuildConfig(path: string): ScenarioBuildConfig {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  onlyKeys(raw, ['id', 'description', 'window', 'split', 'dailyBudget', 'lock', 'oracle', 'sources', 'excluded'], 'Build config');
  if (typeof raw.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(raw.id)) throw new Error('Build config id is invalid');
  const window = raw.window as Record<string, unknown> | undefined;
  if (!window || typeof window !== 'object') throw new Error('Build config needs window.start and window.end');
  const start = isoTime(window.start, 'window.start');
  const end = isoTime(window.end, 'window.end');
  const split = isoTime(raw.split, 'split');
  if (!(start < split && split < end)) throw new Error('split must lie strictly inside the window');
  const dailyBudget = raw.dailyBudget ?? 200;
  if (!Number.isSafeInteger(dailyBudget) || (dailyBudget as number) < 0) throw new Error('dailyBudget must be a nonnegative integer');
  if (!Array.isArray(raw.sources) || !raw.sources.length) throw new Error('Build config lists no sources');
  const seen = new Set<string>();
  const sources = raw.sources.map((entry: Record<string, unknown>, index) => {
    const where = `sources[${index}]`;
    onlyKeys(entry, ['id', 'kind', 'urls', 'note', 'allowTruncated'], where);
    if (typeof entry.id !== 'string' || !sourceId.test(entry.id)) throw new Error(`${where}.id is invalid`);
    if (seen.has(entry.id)) throw new Error(`Duplicate source id: ${entry.id}`);
    seen.add(entry.id);
    if (typeof entry.kind !== 'string' || !entry.kind) throw new Error(`${where}.kind is required`);
    if (!Array.isArray(entry.urls) || !entry.urls.length) throw new Error(`${where}.urls must list at least one URL`);
    for (const url of entry.urls) {
      if (typeof url !== 'string' || !/^https?:$/.test(new URL(url).protocol)) throw new Error(`${where} has a non-HTTP URL`);
    }
    for (const field of ['note', 'allowTruncated'] as const) {
      if (entry[field] !== undefined && typeof entry[field] !== 'string') throw new Error(`${where}.${field} must be a string`);
    }
    return entry as unknown as ScenarioSourceConfig;
  });
  const base = dirname(resolve(path));
  const optionalPath = (value: unknown, field: string) => {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !value) throw new Error(`${field} must be a path`);
    return resolve(base, value);
  };
  return {
    id: raw.id, ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    start, end, split, dailyBudget: dailyBudget as number,
    lock: optionalPath(raw.lock, 'lock'), oracle: optionalPath(raw.oracle, 'oracle'), sources,
  };
}

function rawFile(source: string, index: number): string {
  return `${source}/${index}.xml`;
}

/**
 * 抓取配置中的每个 URL 并原样保存（gzip 内容先解压；Wayback 的 id_ 存档常是未声明编码的 gzip）。
 * 原文目录已有抓取记录时拒绝覆盖，除非 force：重新抓取通常会丢掉已滚出订阅源的条目。
 */
export async function fetchScenarioSources(config: ScenarioBuildConfig, rawDir: string, options: {
  force?: boolean; transport?: typeof fetch; now?: () => number; onProgress?(message: string): void; retries?: number;
} = {}) {
  if (existsSync(join(rawDir, 'fetch.json')) && !options.force) {
    throw new Error(`${rawDir} already holds a fetch; pass --force to replace it (the lock will then need --update-lock)`);
  }
  const transport = options.transport ?? globalThis.fetch;
  rmSync(rawDir, { recursive: true, force: true });
  const files: (RawInput & { bytes: number })[] = [];
  for (const source of config.sources) {
    mkdirSync(join(rawDir, source.id), { recursive: true });
    for (const [index, url] of source.urls.entries()) {
      let bytes: Uint8Array | undefined;
      let lastError: unknown;
      for (let attempt = 0; attempt <= (options.retries ?? 2) && !bytes; attempt += 1) {
        try {
          bytes = await fetchRaw(url, transport);
        } catch (error) {
          lastError = error;
        }
      }
      if (!bytes) throw new Error(`Fetching ${source.id} ${url} failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
      const file = rawFile(source.id, index);
      writeFileSync(join(rawDir, file), bytes);
      files.push({ file, url, sha256: hashBytes(bytes), bytes: bytes.byteLength });
      options.onProgress?.(`${source.id}: ${url} (${bytes.byteLength} bytes)`);
    }
  }
  const manifest = { id: config.id, fetchedAt: new Date((options.now ?? Date.now)()).toISOString(), files };
  writeFileSync(join(rawDir, 'fetch.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

async function fetchRaw(url: string, transport: typeof fetch): Promise<Uint8Array> {
  const response = await transport(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(60_000),
    headers: { Accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8', 'User-Agent': 'perennis-scenario-build' },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const finalUrl = new URL(response.url || url);
  if (finalUrl.protocol !== 'https:' && finalUrl.protocol !== 'http:') throw new Error('redirected to a non-HTTP URL');
  let bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxRawBytes) throw new Error(`larger than ${maxRawBytes} bytes`);
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = new Uint8Array(gunzipSync(bytes, { maxOutputLength: maxRawBytes }));
  return bytes;
}

export interface BuildSummary {
  id: string;
  window: { start: string; end: string };
  split: string;
  stream: { sha256: string; items: number; beforeSplit: number; afterSplit: number; snapshots: number };
  sources: SourceSummary[];
  oracle: { important: number; clusters: number } | null;
  inputs: RawInput[];
}

export interface SourceSummary {
  id: string;
  kind: string;
  items: number;
  beforeSplit: number;
  afterSplit: number;
  /** 订阅源原文（含窗口外）中最早条目的时间，用来判断历史是否覆盖窗口起点 */
  oldestInFeed: string;
  undated: number;
  note?: string;
}

/**
 * 只读原文目录，按配置的时间窗生成场景目录（会整体重建输出目录），并核对锁文件。
 * 同一信息源内按 guid / 链接去重，先列出的 URL 优先；不同信息源的相同内容保留，那是真实的转载噪声。
 */
export function buildScenario(config: ScenarioBuildConfig, options: { rawDir: string; out: string; updateLock?: boolean }): BuildSummary {
  let summary: BuildSummary;
  const inputs: RawInput[] = [];
  const items: ScenarioItem[] = [];
  const sources: SourceSummary[] = [];
  const truncated: string[] = [];
  for (const source of config.sources) {
    const seen = new Set<string>();
    let oldest = Infinity;
    let undated = 0;
    const kept: ScenarioItem[] = [];
    for (const [index, url] of source.urls.entries()) {
      const file = rawFile(source.id, index);
      const path = join(options.rawDir, file);
      if (!existsSync(path)) throw new Error(`Missing raw feed ${path}; run lab build --fetch first`);
      const bytes = readFileSync(path);
      inputs.push({ file, url, sha256: hashBytes(bytes) });
      for (const item of parseFeed(bytes.toString('utf8'), url)) {
        if (item.publishedAt === undefined) {
          undated += 1;
          continue;
        }
        oldest = Math.min(oldest, item.publishedAt);
        if (seen.has(item.key)) continue;
        seen.add(item.key);
        if (item.publishedAt < config.start || item.publishedAt >= config.end) continue;
        kept.push({ at: item.publishedAt, source: source.id, url: item.url, title: item.title, content: feedSnapshot(item) });
      }
    }
    // 订阅源最早的条目晚于窗口起点，说明窗口前段可能被截断
    if (!(oldest <= config.start) && !source.allowTruncated) truncated.push(source.id);
    items.push(...kept);
    sources.push({
      id: source.id, kind: source.kind, items: kept.length,
      beforeSplit: kept.filter((item) => item.at < config.split).length,
      afterSplit: kept.filter((item) => item.at >= config.split).length,
      oldestInFeed: Number.isFinite(oldest) ? new Date(oldest).toISOString() : 'none',
      undated, ...(source.note ? { note: source.note } : {}),
    });
  }
  if (truncated.length) {
    throw new Error(`Feed history does not reach the window start for: ${truncated.join(', ')} (add an archive URL or allowTruncated)`);
  }

  const lock = config.lock && existsSync(config.lock) ? JSON.parse(readFileSync(config.lock, 'utf8')) as ScenarioLock : undefined;
  if (lock && !options.updateLock) {
    const expected = lock.inputs.map((input) => `${input.file} ${input.url} ${input.sha256}`).join('\n');
    const actual = inputs.map((input) => `${input.file} ${input.url} ${input.sha256}`).join('\n');
    if (expected !== actual) throw new Error(`Raw feeds in ${options.rawDir} differ from ${config.lock}; pass --update-lock to accept them`);
  }

  // 先写到临时目录并完成全部校验，再整体替换输出目录：失败时原输出保持不变，也不会残留旧快照
  if (existsSync(options.out) && readdirSync(options.out).length && !existsSync(join(options.out, 'build.json'))) {
    throw new Error(`${options.out} is not empty and was not produced by lab build`);
  }
  const staging = `${options.out.replace(/[/\\]+$/, '')}.partial`;
  rmSync(staging, { recursive: true, force: true });
  try {
    writeScenario(staging, { id: config.id, start: config.start, end: config.end, dailyBudget: config.dailyBudget, items, split: config.split });
    const stream = readFileSync(join(staging, 'stream.jsonl'), 'utf8');
    const streamSha = sha256(stream);
    const known = new Set(stream.split('\n').filter(Boolean).map((line) => (JSON.parse(line) as { snapshot: string }).snapshot));

    let oracle: { important: number; clusters: number } | null = null;
    if (config.oracle && existsSync(config.oracle)) {
      const text = readFileSync(config.oracle, 'utf8');
      writeFileSync(join(staging, 'oracle.json'), text);
      const parsed = JSON.parse(text) as {
        important?: unknown[];
        clusters?: { id?: unknown; snapshots?: unknown[] }[];
        followUps?: { topic?: unknown; before?: unknown[]; after?: unknown[] }[];
      };
      const check = (snapshots: unknown[] | undefined, what: string) => {
        for (const snapshot of snapshots ?? []) {
          if (typeof snapshot !== 'string' || !known.has(snapshot)) throw new Error(`${what} refers to an unknown snapshot`);
        }
      };
      for (const cluster of parsed.clusters ?? []) check(cluster.snapshots, `Cluster ${String(cluster.id)}`);
      for (const thread of parsed.followUps ?? []) {
        check([...(thread.before ?? []), ...(thread.after ?? [])], `Follow-up ${String(thread.topic)}`);
      }
      oracle = { important: parsed.important?.length ?? 0, clusters: parsed.clusters?.length ?? 0 };
    }
    loadScenario(staging); // 校验快照哈希、时间顺序与 oracle 引用
    if (lock && !options.updateLock && lock.stream.sha256 !== streamSha) {
      throw new Error(`stream.jsonl SHA-256 ${streamSha} differs from the lock (${lock.stream.sha256}); the parser or config changed`);
    }

    summary = {
      id: config.id,
      window: { start: new Date(config.start).toISOString(), end: new Date(config.end).toISOString() },
      split: new Date(config.split).toISOString(),
      stream: {
        sha256: streamSha, items: items.length,
        beforeSplit: items.filter((item) => item.at < config.split).length,
        afterSplit: items.filter((item) => item.at >= config.split).length,
        snapshots: known.size,
      },
      sources, oracle, inputs,
    };
    writeFileSync(join(staging, 'build.json'), `${JSON.stringify(summary, null, 2)}\n`);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  rmSync(options.out, { recursive: true, force: true });
  renameSync(staging, options.out);

  if (config.lock && (!lock || options.updateLock)) {
    const next: ScenarioLock = { id: config.id, inputs, stream: { sha256: summary.stream.sha256, items: summary.stream.items } };
    writeFileSync(config.lock, `${JSON.stringify(next, null, 2)}\n`);
  }
  return summary;
}
