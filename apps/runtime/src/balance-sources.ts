import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { newEvent } from '@perennis/protocol';
import type { JsonValue } from '@perennis/protocol';
import { accountTypes, BalanceBook, formatDecimal, parseDecimal, shiftDecimal } from '@perennis/storage';
import type { AccountInput, AccountType, BalanceReading, Storage } from '@perennis/storage';
import type { RuntimeSensor } from './runtime.ts';

/** 余额来源适配器：每次 fetch 返回一组读数，由调用方写入账本 */
export interface BalanceSource {
  readonly id: string;
  fetch(signal?: AbortSignal): Promise<BalanceReading[]>;
}

export interface HttpJsonReading {
  account: string;
  kind: string;
  unit?: string;
  /** 取值路径，例如 data[provider=grok].windows[name=7 days].remaining */
  path: string;
  /** 小数点左移位数：接口返回“分”时填 2 */
  decimalShift?: number;
  /** 观测时间字段（ISO 字符串或毫秒数）；缺省用抓取时间 */
  observedAtPath?: string;
}

export interface HttpJsonSourceConfig {
  id: string;
  url: string;
  /** 凭据所在的环境变量名；凭据只在请求时从环境变量读取，不落盘、不进事件和日志 */
  credentialEnv?: string;
  /** 默认 Authorization */
  credentialHeader?: string;
  /** 默认 Bearer；填空字符串表示直接发送凭据 */
  credentialScheme?: string;
  timeoutMs?: number;
  readings: HttpJsonReading[];
  /** 允许保存进快照的非敏感字段路径；原始响应只存 SHA-256 */
  summary?: string[];
}

export interface BalanceConfig {
  path: string;
  sha256: string;
  pollMinutes: number;
  accounts: (AccountInput & { thresholds?: Record<string, string> })[];
  sources: HttpJsonSourceConfig[];
}

const maxBodyBytes = 1024 * 1024;
const sensitive = /(key|secret|password|passwd|authorization|cookie|bearer|credential|email|session)/i;
const slug = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** JSON 数字保留原文，避免金额经过浮点 */
class JsonNumber {
  readonly source: string;
  constructor(source: string) { this.source = source; }
}

function parseJson(text: string): unknown {
  return JSON.parse(text, (_key, value, context?: { source?: string }) =>
    typeof value === 'number' ? new JsonNumber(context?.source ?? String(value)) : value);
}

type Segment = { name: string } | { index: number } | { field: string; equals: string };

function parsePath(path: string): Segment[] {
  const segments: Segment[] = [];
  let rest = path.trim();
  if (!rest) throw new Error('A JSON path must not be empty');
  while (rest) {
    let match: RegExpExecArray | null;
    if ((match = /^\.?([^.[\]]+)/.exec(rest))) segments.push({ name: match[1] });
    else if ((match = /^\[(\d+)\]/.exec(rest))) segments.push({ index: Number(match[1]) });
    else if ((match = /^\[([^=\]]+)=([^\]]*)\]/.exec(rest))) segments.push({ field: match[1], equals: match[2] });
    else throw new Error(`Invalid JSON path ${JSON.stringify(path)}`);
    rest = rest.slice(match[0].length);
  }
  return segments;
}

function scalar(value: unknown): string | undefined {
  if (value instanceof JsonNumber) return value.source;
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return String(value);
  return undefined;
}

/**
 * 简单取值路径：a.b 取字段，[0] 取下标，[field=value] 在数组里取第一个 field 等于 value 的元素。
 * 找不到时返回 undefined。
 */
export function jsonPath(root: unknown, path: string): unknown {
  let current: unknown = root;
  for (const segment of parsePath(path)) {
    if ('name' in segment) {
      current = current && typeof current === 'object' && !Array.isArray(current) && Object.hasOwn(current, segment.name)
        ? (current as Record<string, unknown>)[segment.name] : undefined;
    } else if ('index' in segment) {
      current = Array.isArray(current) ? current[segment.index] : undefined;
    } else {
      current = Array.isArray(current) ? current.find((item) => item && typeof item === 'object' &&
        scalar((item as Record<string, unknown>)[segment.field]) === segment.equals) : undefined;
    }
    if (current === undefined) return undefined;
  }
  return current;
}

function plain(value: unknown): JsonValue {
  if (value instanceof JsonNumber) return value.source;
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
  return value as JsonValue;
}

function redact(message: string, secret: string | undefined): string {
  const clipped = message.slice(0, 300);
  return secret ? clipped.split(secret).join('[redacted]') : clipped;
}

/** 通用 HTTP JSON 适配器：GET 一个 URL，按路径取出余额 */
export function httpJsonSource(config: HttpJsonSourceConfig,
  options: { env?: NodeJS.ProcessEnv; transport?: typeof fetch; now?: () => number } = {}): BalanceSource {
  validateSource(config, 'source');
  const { env = process.env, now = Date.now } = options;
  const transport = options.transport ?? ((input, init) => globalThis.fetch(input, init));
  return {
    id: config.id,
    async fetch(signal) {
      const secret = config.credentialEnv ? env[config.credentialEnv] : undefined;
      try {
        if (config.credentialEnv && !secret) throw new Error(`Environment variable ${config.credentialEnv} is not set`);
        const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': 'perennis-balance' };
        if (secret) {
          const scheme = config.credentialScheme ?? 'Bearer';
          headers[config.credentialHeader ?? 'Authorization'] = scheme ? `${scheme} ${secret}` : secret;
        }
        const response = await transport(config.url, {
          headers,
          // 不跟随重定向，凭据不会被带到别的主机
          redirect: 'error',
          signal: AbortSignal.any([AbortSignal.timeout(config.timeoutMs ?? 15_000), ...(signal ? [signal] : [])]),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const buffer = await response.arrayBuffer();
        if (buffer.byteLength > maxBodyBytes) throw new Error(`Response is larger than ${maxBodyBytes} bytes`);
        const text = new TextDecoder('utf-8').decode(buffer);
        const body = parseJson(text);
        const fetchedAt = now();
        const rawSha256 = createHash('sha256').update(text).digest('hex');
        const summary = config.summary?.length ? Object.fromEntries(config.summary.map((path) => {
          const value = jsonPath(body, path);
          const encoded = value === undefined ? null : plain(value);
          if (secret && JSON.stringify(encoded).includes(secret)) throw new Error(`Summary field ${path} contains the credential`);
          return [path, encoded];
        })) : undefined;
        return config.readings.map((reading) => {
          const raw = scalar(jsonPath(body, reading.path));
          if (raw === undefined) throw new Error(`No value at ${reading.path}`);
          const amount = formatDecimal(shiftDecimal(parseDecimal(raw, reading.path), reading.decimalShift ?? 0));
          let observedAt = fetchedAt;
          if (reading.observedAtPath) {
            const stamp = jsonPath(body, reading.observedAtPath);
            const parsed = stamp instanceof JsonNumber ? Number(stamp.source) : typeof stamp === 'string' ? Date.parse(stamp) : NaN;
            // 时间缺失、无法解析或在未来时用抓取时间
            if (Number.isSafeInteger(parsed) && parsed > 0 && parsed <= fetchedAt + 60_000) observedAt = parsed;
          }
          return { account: reading.account, kind: reading.kind, amount, observedAt, rawSha256,
            ...(reading.unit ? { unit: reading.unit } : {}), ...(summary ? { rawSummary: summary } : {}) };
        });
      } catch (error) {
        throw new Error(`Balance source ${config.id}: ${redact(error instanceof Error ? error.message : String(error), secret)}`);
      }
    },
  };
}

function fail(path: string, message: string): never {
  throw new Error(`Invalid balance config ${path}: ${message}`);
}

function validateSource(source: HttpJsonSourceConfig, path: string): void {
  if (typeof source?.id !== 'string' || !slug.test(source.id)) fail(path, 'source id must be a lowercase slug');
  let url: URL;
  try {
    url = new URL(String(source.url));
  } catch {
    fail(path, `source ${source.id} has an invalid url`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') fail(path, `source ${source.id} must use http or https`);
  if (url.username || url.password) fail(path, `source ${source.id} must not embed credentials in the url; use credentialEnv`);
  for (const key of url.searchParams.keys()) {
    if (sensitive.test(key) || /token/i.test(key)) fail(path, `source ${source.id} must not pass credentials in the query; use credentialEnv`);
  }
  if (source.credentialEnv !== undefined && !/^[A-Z_][A-Z0-9_]*$/.test(source.credentialEnv)) {
    fail(path, `source ${source.id} credentialEnv must be an environment variable name`);
  }
  if (source.credentialHeader !== undefined && !/^[A-Za-z0-9-]+$/.test(source.credentialHeader)) fail(path, 'credentialHeader is invalid');
  if (source.timeoutMs !== undefined && (!Number.isSafeInteger(source.timeoutMs) || source.timeoutMs < 100)) fail(path, 'timeoutMs is invalid');
  if (!Array.isArray(source.readings) || !source.readings.length) fail(path, `source ${source.id} needs at least one reading`);
  for (const reading of source.readings) {
    if (typeof reading.account !== 'string' || typeof reading.kind !== 'string') fail(path, 'each reading needs account and kind');
    try {
      parsePath(reading.path);
      if (reading.observedAtPath !== undefined) parsePath(reading.observedAtPath);
    } catch (error) {
      fail(path, (error as Error).message);
    }
    if (reading.decimalShift !== undefined && (!Number.isSafeInteger(reading.decimalShift) || Math.abs(reading.decimalShift) > 18)) {
      fail(path, 'decimalShift must be an integer between -18 and 18');
    }
  }
  for (const entry of source.summary ?? []) {
    if (typeof entry !== 'string') fail(path, 'summary entries must be paths');
    try { parsePath(entry); } catch (error) { fail(path, (error as Error).message); }
    if (sensitive.test(entry)) fail(path, `summary path ${entry} looks sensitive; only non-sensitive fields may be kept`);
  }
}

/**
 * 读取余额配置：
 * {
 *   "pollMinutes": 30,
 *   "accounts": [{ "id": "magpie-grok", "name": "...", "type": "model_gateway", "models": ["grok/grok-4.7@500k"],
 *                  "thresholds": { "quota_pct": "20" } }],
 *   "sources": [{ "id": "magpie-quotas", "type": "http-json", "url": "http://127.0.0.1:3425/v1/magpie/quotas",
 *                 "readings": [{ "account": "magpie-grok", "kind": "quota_pct", "path": "..." }] }]
 * }
 */
export function loadBalanceConfig(path: string): BalanceConfig {
  const text = readFileSync(path, 'utf8');
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    fail(path, 'not valid JSON');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(path, 'the top level must be an object');
  for (const key of Object.keys(raw)) if (!['pollMinutes', 'accounts', 'sources', '$comment'].includes(key)) fail(path, `unknown field ${key}`);
  const pollMinutes = raw.pollMinutes ?? 30;
  if (!Number.isSafeInteger(pollMinutes) || (pollMinutes as number) < 5) fail(path, 'pollMinutes must be an integer of at least 5');
  const accounts = (raw.accounts ?? []) as BalanceConfig['accounts'];
  if (!Array.isArray(accounts)) fail(path, 'accounts must be an array');
  for (const account of accounts) {
    if (typeof account?.id !== 'string' || !slug.test(account.id)) fail(path, 'account id must be a lowercase slug');
    if (account.type !== undefined && !accountTypes.includes(account.type as AccountType)) fail(path, `account ${account.id} has an unknown type`);
    for (const value of Object.values(account.thresholds ?? {})) {
      if (typeof value !== 'string') fail(path, `account ${account.id} thresholds must be decimal strings`);
    }
  }
  const sources = (raw.sources ?? []) as (HttpJsonSourceConfig & { type?: string })[];
  if (!Array.isArray(sources)) fail(path, 'sources must be an array');
  const ids = new Set<string>();
  for (const source of sources) {
    if ((source.type ?? 'http-json') !== 'http-json') fail(path, `source ${source.id} has an unsupported type`);
    validateSource(source, path);
    if (ids.has(source.id)) fail(path, `duplicate source id ${source.id}`);
    ids.add(source.id);
    for (const reading of source.readings) {
      if (!accounts.some((account) => account.id === reading.account)) fail(path, `source ${source.id} refers to undeclared account ${reading.account}`);
    }
  }
  return {
    path: resolve(path), sha256: createHash('sha256').update(text).digest('hex'), pollMinutes: pollMinutes as number,
    accounts, sources: sources.map(({ type: _type, ...source }) => source),
  };
}

/** 把配置里的账户和阈值同步进账本 */
export function applyBalanceConfig(book: BalanceBook, config: BalanceConfig): void {
  for (const { thresholds, ...account } of config.accounts) {
    book.saveAccount(account, 'operator');
    for (const [kind, below] of Object.entries(thresholds ?? {})) book.setThreshold(account.id, kind, below, 'operator');
  }
}

/** 拉取一遍所有来源。单个来源失败只记 balance.fetch_failed 事件，不抛出 */
export async function collectBalances(storage: Storage, sources: readonly BalanceSource[], options: { now?: () => number; signal?: AbortSignal } = {}) {
  const now = options.now ?? Date.now;
  const book = new BalanceBook(storage, now);
  const recorded: string[] = [];
  const failed: { source: string; error: string }[] = [];
  for (const source of sources) {
    if (options.signal?.aborted) break;
    try {
      const readings = await source.fetch(options.signal);
      storage.transaction(() => {
        for (const reading of readings) recorded.push(book.record(reading, source.id).id);
      });
    } catch (error) {
      if (options.signal?.aborted) break;
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      failed.push({ source: source.id, error: message });
      storage.append(newEvent('balance.fetch_failed', `balance.${source.id}`, now(), { source: source.id, error: message }));
    }
  }
  return { recorded, failed };
}

/**
 * 定时采集余额的感知器，默认不启用（start 时传 --balances 才会加入）。
 * 只有持有当前会话的进程才采集，失败只记事件，不影响主流程。
 */
export function balanceSensor(config: BalanceConfig, options: { transport?: typeof fetch; env?: NodeJS.ProcessEnv } = {}): RuntimeSensor {
  return {
    id: 'balances',
    async run({ storage, clock, sessionId, signal }) {
      if (!config.sources.length) return;
      const sources = config.sources.map((source) => httpJsonSource(source, { ...options, now: () => clock.now() }));
      try {
        applyBalanceConfig(new BalanceBook(storage, () => clock.now()), config);
      } catch (error) {
        storage.append(newEvent('balance.fetch_failed', 'balance', clock.now(), {
          source: 'config', error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
        }));
      }
      while (!signal.aborted) {
        if (storage.readRuntime()?.session_id === sessionId) {
          try {
            await collectBalances(storage, sources, { now: () => clock.now(), signal });
          } catch (error) {
            // 写库失败等意外也不让感知器拖垮运行时
            if (!signal.aborted) {
              try {
                storage.append(newEvent('balance.fetch_failed', 'balance', clock.now(), {
                  source: 'sensor', error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
                }));
              } catch { /* 数据库不可写时放弃这一轮 */ }
            }
          }
        }
        try {
          await clock.sleep(config.pollMinutes * 60_000, signal);
        } catch (error) {
          if (!signal.aborted) throw error;
        }
      }
    },
  };
}
