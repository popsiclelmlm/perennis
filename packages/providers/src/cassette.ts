import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type CassetteMode = 'off' | 'record' | 'replay' | 'replay-or-record';

export const cassetteModes: readonly CassetteMode[] = ['off', 'record', 'replay', 'replay-or-record'];

export class CassetteMissError extends Error {
  readonly key: string;

  constructor(key: string) {
    super(`No recorded model response for request ${key}`);
    this.name = 'CassetteMissError';
    this.key = key;
  }
}

interface CassetteEntry {
  version: 2;
  key: string;
  request: { method: string; path: string; body: unknown };
  status: number;
  contentType: string | null;
  body: string;
}

/**
 * 一次请求尝试的结果。record 模式下每个键按发生顺序记下全部尝试，包括失败的：
 * 非 2xx 响应、传输错误（含客户端超时中止）、读取流式响应体时的错误。严格回放按同样的顺序复现，
 * 这样原始运行里的网关故障不会让回放分叉。
 */
type CassetteAttempt =
  | { kind: 'response'; status: number; contentType: string | null; body: string }
  | { kind: 'error'; phase: 'fetch' | 'body'; name: string; message: string; status?: number; contentType?: string | null };

interface CassetteAttempts {
  version: 3;
  key: string;
  attempts: CassetteAttempt[];
}

interface CassetteOptions {
  dir: string;
  mode: CassetteMode;
  /** 录制时真正发请求的函数，默认在调用时取 globalThis.fetch */
  inner?: typeof fetch;
}

// 与内容无关、可能随客户端版本变化的请求字段，不参与匹配
const ignoredBodyFields = new Set(['stream_options']);

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !ignoredBodyFields.has(key))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}

const uuidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const placeholderPattern = /<uuid:(\d+)>/g;

/**
 * 把请求中的 UUID 按首次出现顺序替换成 <uuid:N>。
 * 观察 ID、目标 ID 等取值会随事件交错顺序变化，但它们在请求中的位置结构是稳定的；
 * 按位置匹配让录制不依赖具体 ID，回放时再把占位符换回本次请求中的真实 ID。
 */
function abstractIds(text: string) {
  const ids: string[] = [];
  const abstracted = text.replace(uuidPattern, (match) => {
    const id = match.toLowerCase();
    let index = ids.indexOf(id);
    if (index < 0) index = ids.push(id) - 1;
    return `<uuid:${index}>`;
  });
  return { abstracted, ids };
}

async function describe(input: RequestInfo | URL, init?: RequestInit) {
  const request = input instanceof Request ? input : undefined;
  const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
  // 只用路径匹配：不同机器上网关的主机和端口可能不同
  const path = new URL(request ? request.url : input.toString()).pathname;
  const raw = typeof init?.body === 'string' ? init.body : request ? await request.clone().text() : '';
  let body: unknown = raw;
  try {
    body = raw ? JSON.parse(raw) : null;
  } catch {
    // 非 JSON 请求体按原文匹配
  }
  const { abstracted, ids } = abstractIds(JSON.stringify(canonical(body)) ?? 'null');
  const key = createHash('sha256').update(JSON.stringify({ method, path, body: abstracted })).digest('hex');
  return { key, method, path, body: JSON.parse(abstracted) as unknown, ids };
}

/**
 * 在 HTTP 层录制和回放模型响应。
 * 键为“方法 + 路径 + 规范化请求体（UUID 按位置抽象）”的 SHA-256；不保存请求头，因此不会把网关密钥写入磁盘。
 * 只录制 2xx 响应，避免把临时故障固化进实验。
 */
export function cassetteFetch({ dir, mode, inner }: CassetteOptions): typeof fetch {
  const send: typeof fetch = inner ?? ((input, init) => globalThis.fetch(input, init));
  if (mode === 'off') return send;

  // 回放时每个键已消费到第几次尝试；同一请求失败后重试，请求体相同，按顺序取下一次结果
  const cursors = new Map<string, number>();
  const attemptsFile = (key: string) => join(dir, `${key}.attempts.json`);
  const readAttempts = (key: string): CassetteAttempts | undefined => {
    try {
      return JSON.parse(readFileSync(attemptsFile(key), 'utf8')) as CassetteAttempts;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return undefined;
    }
  };
  const appendAttempt = (key: string, attempt: CassetteAttempt) => {
    const log = readAttempts(key) ?? { version: 3, key, attempts: [] };
    log.attempts.push(attempt);
    mkdirSync(dir, { recursive: true });
    const temporary = `${attemptsFile(key)}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(log, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, attemptsFile(key));
  };
  const restore = (text: string, ids: readonly string[]) =>
    text.replace(placeholderPattern, (match, index: string) => ids[Number(index)] ?? match);
  const abstract = (text: string, ids: readonly string[]) => text.replace(uuidPattern, (match) => {
    const index = ids.indexOf(match.toLowerCase());
    return index < 0 ? match : `<uuid:${index}>`;
  });

  return async (input, init) => {
    init?.signal?.throwIfAborted();
    const { key, method, path, body, ids } = await describe(input, init);
    const file = join(dir, `${key}.json`);

    if (mode === 'replay') {
      const log = readAttempts(key);
      const cursor = cursors.get(key) ?? 0;
      const attempt = log?.attempts[cursor];
      if (attempt) {
        cursors.set(key, cursor + 1);
        if (attempt.kind === 'response') {
          return new Response(restore(attempt.body, ids), {
            status: attempt.status, headers: attempt.contentType ? { 'Content-Type': attempt.contentType } : {},
          });
        }
        const failure = Object.assign(new Error(attempt.message), { name: attempt.name });
        if (attempt.phase === 'fetch') throw failure;
        // 响应头已到、读取流式响应体时出错：返回一个读到一半就报错的响应体
        return new Response(new ReadableStream({ start: (controller) => controller.error(failure) }), {
          status: attempt.status ?? 200, headers: attempt.contentType ? { 'Content-Type': attempt.contentType } : {},
        });
      }
      // 有尝试记录但已经用完：说明这次回放比原始运行多发了请求
      if (log) throw new CassetteMissError(key);
    }

    if (mode !== 'record') {
      let entry: CassetteEntry | undefined;
      try {
        entry = JSON.parse(readFileSync(file, 'utf8')) as CassetteEntry;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (entry) {
        const restored = entry.body.replace(placeholderPattern, (match, index: string) => ids[Number(index)] ?? match);
        return new Response(restored, {
          status: entry.status,
          headers: entry.contentType ? { 'Content-Type': entry.contentType } : {},
        });
      }
      if (mode === 'replay') throw new CassetteMissError(key);
    }

    // record 模式记下每一次尝试（含失败）；replay-or-record 仍只缓存成功响应，失败留给下次重试
    const logAttempt = mode === 'record' ? (attempt: CassetteAttempt) => appendAttempt(key, attempt) : () => undefined;
    let response: Response;
    try {
      response = await send(input, init);
    } catch (error) {
      logAttempt({ kind: 'error', phase: 'fetch', name: (error as Error)?.name ?? 'Error', message: String((error as Error)?.message ?? error) });
      throw error;
    }
    const contentType = response.headers.get('content-type');
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      logAttempt({
        kind: 'error', phase: 'body', name: (error as Error)?.name ?? 'Error', message: String((error as Error)?.message ?? error),
        status: response.status, contentType,
      });
      throw error;
    }
    // 响应中引用请求 ID 的地方（例如模型在工具调用里回填的 observationId）同样存为占位符
    const stored = abstract(text, ids);
    logAttempt({ kind: 'response', status: response.status, contentType, body: stored });
    if (!response.ok) return new Response(text, { status: response.status, headers: contentType ? { 'Content-Type': contentType } : {} });
    const entry: CassetteEntry = {
      version: 2, key, request: { method, path, body }, status: response.status, contentType, body: stored,
    };
    mkdirSync(dir, { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, file);
    return new Response(text, { status: response.status, headers: contentType ? { 'Content-Type': contentType } : {} });
  };
}
