// 运行时配置：操作员从控制台或命令行设定，常驻进程热加载。
// 配置以事件形式保存在事件日志里（可审计、无需迁移）：
//   config.requested  操作员提交的期望配置
//   config.applied    常驻进程实际生效的配置（启动时和每次热加载后各记一条）
//   config.rejected   请求的配置无法生效（校验或构建失败），进程继续沿用原配置
// 智能体没有任何读写配置的工具。网关密钥只从环境变量读取，从不进配置。
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { Clock } from '@perennis/kernel';
import { newEvent } from '@perennis/protocol';
import type { JsonValue } from '@perennis/protocol';
import type { Storage } from '@perennis/storage';
import { policyFromName } from './policy.ts';
import type { FeedSource } from './policy-file.ts';

export const configRequestedType = 'config.requested';
export const configAppliedType = 'config.applied';
export const configRejectedType = 'config.rejected';

export interface RuntimeConfig {
  capabilities: {
    /** read_runtime_status */
    runtimeStatus: boolean;
    /** read_source_snapshot（读订阅源快照） */
    sourceSnapshots: boolean;
    /** search_notes / read_note / write_note / update_note，需要 notesWorkspace */
    notes: boolean;
    /** memory_search / memory_read / memory_expand，需要 model.profile */
    memory: boolean;
    /** skill_search / skill_describe，需要 model.profile */
    skills: boolean;
  };
  /** 笔记工作区目录，相对路径按常驻进程的当前目录解析 */
  notesWorkspace: string | null;
  feeds: FeedSource[];
  /** 监控文件：workspace 下的相对路径 */
  watch: { workspace: string; files: string[] } | null;
  /** 为 null 时使用环境变量或内置默认值 */
  model: { gateway: string | null; model: string | null; profile: string | null };
  /** 决策策略：perennis、immediate、cron-<分钟>m 等；null 为每条观察立即唤醒 */
  decision: string | null;
}

export type ConfigOrigin = 'start' | 'stored' | 'request';

export function emptyConfig(): RuntimeConfig {
  return {
    capabilities: { runtimeStatus: false, sourceSnapshots: false, notes: false, memory: false, skills: false },
    notesWorkspace: null,
    feeds: [],
    watch: null,
    model: { gateway: null, model: null, profile: null },
    decision: null,
  };
}

export class ConfigError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(`${field}: ${message}`);
    this.field = field;
  }
}

type Json = Record<string, unknown>;

function objectAt(value: unknown, field: string): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ConfigError(field, 'must be an object');
  return value as Json;
}

function onlyKeys(value: Json, keys: readonly string[], field: string): void {
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new ConfigError(`${field}.${key}`, 'unknown field');
}

function pathAt(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024 || value.includes('\0')) {
    throw new ConfigError(field, 'must be a non-empty path of at most 1024 characters');
  }
  return value.trim();
}

function nullable<T>(value: unknown, read: (value: unknown) => T): T | null {
  return value === undefined || value === null || value === '' ? null : read(value);
}

function httpUrl(value: unknown, field: string): string {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    throw new ConfigError(field, 'must be a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ConfigError(field, 'must use http or https');
  return url.href;
}

/** 与 WorkspaceFileSensor 相同的规则：工作区内的相对路径，不允许 . 或 .. */
function relativeFile(value: unknown, field: string): string {
  const path = pathAt(value, field);
  if (isAbsolute(path) || path.includes('\\') || path.split('/').some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new ConfigError(field, 'must be a workspace-relative path without traversal');
  }
  return path;
}

/**
 * 严格校验并规范化配置：未知字段报错（避免拼写错误悄悄放宽或收紧权限），缺省字段取默认值。
 * 返回的对象字段顺序固定，可直接用于计算哈希。
 */
export function parseRuntimeConfig(input: unknown): RuntimeConfig {
  const raw = objectAt(input, 'config');
  const defaults = emptyConfig();
  onlyKeys(raw, Object.keys(defaults), 'config');

  const capsRaw = objectAt(raw.capabilities ?? {}, 'capabilities');
  onlyKeys(capsRaw, Object.keys(defaults.capabilities), 'capabilities');
  const capabilities = { ...defaults.capabilities };
  for (const key of Object.keys(capabilities) as (keyof RuntimeConfig['capabilities'])[]) {
    const value = capsRaw[key] ?? false;
    if (typeof value !== 'boolean') throw new ConfigError(`capabilities.${key}`, 'must be true or false');
    capabilities[key] = value;
  }

  const notesWorkspace = nullable(raw.notesWorkspace, (value) => pathAt(value, 'notesWorkspace'));
  if (capabilities.notes && !notesWorkspace) throw new ConfigError('notesWorkspace', 'is required when notes are enabled');

  if (raw.feeds !== undefined && !Array.isArray(raw.feeds)) throw new ConfigError('feeds', 'must be an array');
  const feedsRaw = (raw.feeds ?? []) as unknown[];
  if (feedsRaw.length > 32) throw new ConfigError('feeds', 'at most 32 feeds');
  const feeds: FeedSource[] = feedsRaw.map((entry, index) => {
    const field = `feeds[${index}]`;
    const feed = objectAt(entry, field);
    onlyKeys(feed, ['id', 'url', 'pollMinutes'], field);
    if (typeof feed.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(feed.id)) {
      throw new ConfigError(`${field}.id`, 'must be a lowercase slug (a-z, 0-9, -)');
    }
    const pollMinutes = feed.pollMinutes ?? 30;
    if (!Number.isSafeInteger(pollMinutes) || (pollMinutes as number) < 5 || (pollMinutes as number) > 10_080) {
      throw new ConfigError(`${field}.pollMinutes`, 'must be an integer between 5 and 10080');
    }
    return { id: feed.id, url: httpUrl(feed.url, `${field}.url`), pollMinutes: pollMinutes as number };
  });
  const ids = new Set<string>();
  for (const feed of feeds) {
    if (ids.has(feed.id)) throw new ConfigError('feeds', `duplicate feed id ${feed.id}`);
    ids.add(feed.id);
  }
  if (feeds.length && !capabilities.sourceSnapshots && !capabilities.notes) {
    throw new ConfigError('feeds', 'need sourceSnapshots or notes to be useful');
  }

  let watch: RuntimeConfig['watch'] = null;
  if (raw.watch !== undefined && raw.watch !== null) {
    const watchRaw = objectAt(raw.watch, 'watch');
    onlyKeys(watchRaw, ['workspace', 'files'], 'watch');
    if (!Array.isArray(watchRaw.files)) throw new ConfigError('watch.files', 'must be an array');
    const files = (watchRaw.files as unknown[]).map((file, index) => relativeFile(file, `watch.files[${index}]`));
    if (files.length > 32) throw new ConfigError('watch.files', 'at most 32 files');
    if (new Set(files).size !== files.length) throw new ConfigError('watch.files', 'contains duplicates');
    if (files.length) watch = { workspace: pathAt(watchRaw.workspace, 'watch.workspace'), files };
  }

  const modelRaw = objectAt(raw.model ?? {}, 'model');
  onlyKeys(modelRaw, Object.keys(defaults.model), 'model');
  const model = {
    gateway: nullable(modelRaw.gateway, (value) => httpUrl(value, 'model.gateway').replace(/\/$/, '')),
    model: nullable(modelRaw.model, (value) => {
      if (typeof value !== 'string' || !/^[\w.@:/-]{1,200}$/.test(value)) throw new ConfigError('model.model', 'must be a model ID without spaces');
      return value;
    }),
    profile: nullable(modelRaw.profile, (value) => pathAt(value, 'model.profile')),
  };
  if ((capabilities.memory || capabilities.skills) && !model.profile) {
    throw new ConfigError('model.profile', 'is required when memory or skills are enabled');
  }

  const decision = nullable(raw.decision, (value) => {
    if (typeof value !== 'string') throw new ConfigError('decision', 'must be a string');
    try {
      policyFromName(value);
    } catch {
      throw new ConfigError('decision', `unknown decision policy ${value}`);
    }
    return value;
  });

  return { capabilities, notesWorkspace, feeds, watch, model, decision };
}

export function configSha256(config: RuntimeConfig): string {
  return createHash('sha256').update(JSON.stringify(config)).digest('hex');
}

function toJson(config: RuntimeConfig): JsonValue {
  return JSON.parse(JSON.stringify(config)) as JsonValue;
}

/** 记录一次配置请求。校验失败抛 ConfigError，不写事件 */
export function requestConfig(storage: Storage, input: unknown, time: number): { id: string; seq: number; config: RuntimeConfig } {
  if (!storage.readRuntime()) throw new Error('Runtime is not initialized. Run perennis init first.');
  const config = parseRuntimeConfig(input);
  const event = newEvent(configRequestedType, 'operator', time, { config: toJson(config), sha256: configSha256(config) });
  const seq = storage.append({ ...event, correlationId: event.id });
  return { id: event.id, seq, config };
}

export function recordConfigApplied(storage: Storage, config: RuntimeConfig, origin: ConfigOrigin, requestSeq: number | null, time: number): number {
  return storage.append(newEvent(configAppliedType, 'runtime', time, {
    config: toJson(config), sha256: configSha256(config), origin, requestSeq,
  }));
}

export function recordConfigRejected(storage: Storage, requestSeq: number, error: unknown, time: number): number {
  const message = error instanceof Error ? error.message : String(error);
  return storage.append(newEvent(configRejectedType, 'runtime', time, { requestSeq, error: message.slice(0, 500) }));
}

interface ConfigRow { seq: number; timestamp: number; payload: string }

function latest(storage: Storage, type: string, afterSeq = 0): ConfigRow | undefined {
  return storage.db.prepare('SELECT seq, timestamp, payload FROM events WHERE type = ? AND seq > ? ORDER BY seq DESC LIMIT 1')
    .get(type, afterSeq) as ConfigRow | undefined;
}

export interface ConfigState {
  applied: { seq: number; at: number; config: RuntimeConfig; sha256: string; origin: ConfigOrigin; requestSeq: number | null } | null;
  /** 已提交、尚未生效也未被拒绝的最新请求 */
  pending: { seq: number; at: number; config: RuntimeConfig; sha256: string } | null;
  /** 最近一次被拒绝的请求 */
  rejected: { seq: number; at: number; requestSeq: number; error: string } | null;
}

export function readConfigState(storage: Storage): ConfigState {
  const appliedRow = latest(storage, configAppliedType);
  const applied = appliedRow ? (() => {
    const payload = JSON.parse(appliedRow.payload) as { config: unknown; sha256: string; origin: ConfigOrigin; requestSeq: number | null };
    return { seq: appliedRow.seq, at: appliedRow.timestamp, config: parseRuntimeConfig(payload.config), sha256: payload.sha256,
      origin: payload.origin, requestSeq: payload.requestSeq };
  })() : null;
  const rejectedRow = latest(storage, configRejectedType);
  const rejected = rejectedRow ? (() => {
    const payload = JSON.parse(rejectedRow.payload) as { requestSeq: number; error: string };
    return { seq: rejectedRow.seq, at: rejectedRow.timestamp, requestSeq: payload.requestSeq, error: payload.error };
  })() : null;
  // 生效配置来自某个请求时，晚于该请求的才算待生效；否则早于这次生效的请求都已被启动参数取代
  const requestRow = latest(storage, configRequestedType, applied ? applied.requestSeq ?? applied.seq : 0);
  const pending = requestRow && rejected?.requestSeq !== requestRow.seq ? (() => {
    const payload = JSON.parse(requestRow.payload) as { config: unknown; sha256: string };
    return { seq: requestRow.seq, at: requestRow.timestamp, config: parseRuntimeConfig(payload.config), sha256: payload.sha256 };
  })() : null;
  return { applied, pending, rejected };
}

/** 是否有尚未结束的模型调用（自主唤醒或对话回复）：最近一条 cognition.requested 之后没有同一链路的完成或失败 */
export function cognitionInFlight(storage: Storage, afterSeq = 0): boolean {
  // afterSeq：只看本次运行开始后的请求，崩溃遗留、永远没有结论的旧请求不算
  const requested = storage.db.prepare(`SELECT seq, correlation_id FROM events WHERE type = 'cognition.requested' AND seq > ?
    ORDER BY seq DESC LIMIT 1`).get(afterSeq) as { seq: number; correlation_id: string | null } | undefined;
  if (!requested) return false;
  return !storage.db.prepare(`SELECT 1 FROM events WHERE seq > ? AND type IN ('cognition.completed','cognition.failed')
    AND correlation_id IS ? LIMIT 1`).get(requested.seq, requested.correlation_id);
}

/** 常驻进程托管的感知器接口（与 runtime.ts 的 RuntimeSensor 相同，这里重复声明以避免循环引用） */
interface Sensor {
  readonly id: string;
  run(context: { storage: Storage; clock: Clock; sessionId: string; signal: AbortSignal }): Promise<void>;
}

export interface ConfigWatcherOptions {
  /** 只处理序号大于它的请求：本次生效的请求序号，没有请求时为本次 config.applied 的序号 */
  afterSeq: number;
  /** 试构建新配置；抛错即拒绝该请求，进程沿用原配置 */
  validate(config: RuntimeConfig): void | Promise<void>;
  /** 自主循环是否正在处理一轮唤醒；忙时等这一轮结束再切换 */
  isBusy(): boolean;
  /** 校验通过且已空闲：调用方据此结束当前运行并按新配置重建 */
  onAccept(config: RuntimeConfig, requestSeq: number): void;
  pollMs?: number;
  /** 等待空闲的上限，超时后直接切换（在途尝试会在重建后按崩溃恢复规则继续） */
  maxWaitMs?: number;
}

/** 监视配置请求的感知器：发现新请求就校验，等当前一轮结束后通知调用方切换 */
export function configWatcher(options: ConfigWatcherOptions): Sensor {
  const { pollMs = 500, maxWaitMs = 120_000 } = options;
  return {
    id: 'config-watcher',
    async run({ storage, clock, signal }) {
      let afterSeq = options.afterSeq;
      const sleep = async (ms: number) => {
        try {
          await clock.sleep(ms, signal);
        } catch (error) {
          if (!signal.aborted) throw error;
        }
      };
      while (!signal.aborted) {
        await sleep(pollMs);
        if (signal.aborted) return;
        const row = latest(storage, configRequestedType, afterSeq);
        if (!row) continue;
        afterSeq = row.seq;
        let config: RuntimeConfig;
        try {
          config = parseRuntimeConfig((JSON.parse(row.payload) as { config: unknown }).config);
          await options.validate(config);
        } catch (error) {
          recordConfigRejected(storage, row.seq, error, clock.now());
          continue;
        }
        const deadline = clock.now() + maxWaitMs;
        while (!signal.aborted && options.isBusy() && clock.now() < deadline) await sleep(pollMs);
        if (signal.aborted) return;
        // 等待期间又来了更新的请求：以最新的为准，重新校验
        if (latest(storage, configRequestedType, row.seq)) continue;
        options.onAccept(config, row.seq);
        return;
      }
    },
  };
}
