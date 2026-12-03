import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { LifeKernel, SystemClock } from '@perennis/kernel';
import type { Clock } from '@perennis/kernel';
import type { JsonValue, SequencedEvent } from '@perennis/protocol';
import {
  budgetUsedToday, chatMessageType, ConfigError, isNoiseEvent, readConfigState, readGoals, recordChatMessage, recordObservation,
  requestConfig,
} from '@perennis/runtime';
import { liveSnapshot } from './live.ts';
import { Storage } from '@perennis/storage';
import { agentActivity, agentNow, agentStatus, closeGoal, operatorSendState, recordOperatorMessage, setGoal, unreadOperatorReplies } from '@perennis/agent';
import { readConfig } from '../../agent/src/config.ts';
import { exportAudit, verifyAuditText } from '../../cli/src/audit.ts';
import { renderTimelineHtml } from '../../cli/src/timeline-html.ts';
import { agentRead, configuredAgent } from './agent-read.ts';
import { disclose, disclosureView, inDisclosureScope } from './disclosure.ts';
import { budgetSummary, governanceRead, governanceWrite } from './governance.ts';
import { dependencyHealth, healthEnvironment, tunnelEnvironment } from './health.ts';
import type { HealthChecks } from './health.ts';
import { consoleAction, HttpError, readJson, requireConfirmation, securityHeaders, sendJson } from './http.ts';
import { maintenanceRead, maintenanceWrite } from './maintenance.ts';
import { InstanceRegistry, instancePath, privatePath } from './registry.ts';
import type { Instance } from './registry.ts';

const historyEvents = 300;
const historyChat = 200;
const streamPollMs = 300;
const pingMs = 15_000;

export interface ConsoleOptions {
  storage?: Storage;
  database?: string;
  base?: string;
  registry?: string;
  health?: HealthChecks;
  balanceTransport?: typeof fetch;
  rebuildTunnel?: () => Promise<void>;
  clock?: Clock;
  /** 只允许回环地址 */
  host?: '127.0.0.1' | '::1' | 'localhost';
  port?: number;
  /** 访问令牌；未提供时随机生成 */
  token?: string;
}

export interface ConsoleHandle {
  server: Server;
  token: string;
  /** 带令牌的访问地址；令牌放在 # 后面，不会出现在请求和服务器日志里 */
  url: string;
  close(): Promise<void>;
}

/** 从事件尾部向前找最近的有效事件（跳过心跳类噪声） */
function recentEvents(storage: Storage, limit: number, accept: (event: SequencedEvent) => boolean): SequencedEvent[] {
  const found: SequencedEvent[] = [];
  let before = Number(storage.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events').get()?.seq ?? 0) + 1;
  const page = 1_000;
  // 最多回看 20 页，避免长时间运行的库一次扫太多
  for (let round = 0; round < 20 && found.length < limit && before > 1; round += 1) {
    const from = Math.max(0, before - 1 - page);
    const events = storage.readEvents(from, before - 1 - from);
    for (const event of events.reverse()) {
      if (accept(event) && storage.memory.canDiscloseEvent(event)) found.push(event);
      if (found.length >= limit) break;
    }
    before = from + 1;
  }
  return found.reverse();
}

function sameToken(given: string, expected: string): boolean {
  const left = Buffer.from(given);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** 启动本地控制台。只监听回环地址，所有 /api 请求都要带令牌 */
export async function startConsole(options: ConsoleOptions): Promise<ConsoleHandle> {
  const { clock = new SystemClock(), host = '127.0.0.1', port = 4317, base = process.cwd() } = options;
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) throw new Error('控制台只能监听回环地址');
  const token = options.token ?? randomBytes(24).toString('base64url');
  if (!/^[A-Za-z0-9_-]+$/.test(token)) throw new Error('无效的控制台令牌');
  const primary = options.database ?? options.storage?.path ?? '.perennis/runtime.sqlite';
  if (privatePath(primary)) throw new Error('数据库路径不能指向凭据');
  const main: Instance = { id: 'main', name: '主运行时', kind: 'runtime',
    database: primary === ':memory:' ? 'runtime.sqlite' : relative(base, resolve(base, primary)) };
  const registry = new InstanceRegistry(options.registry ?? instancePath(base, '.perennis/console.json'), base, [main]);
  const healthChecks = options.health ?? healthEnvironment();
  const rebuildTunnel = options.rebuildTunnel ?? tunnelEnvironment(base);
  const maintenanceBusy = new Set<string>();
  const publicDir = new URL('../public/', import.meta.url);
  const media = { html: 'text/html', js: 'text/javascript', css: 'text/css' } as Record<string, string>;
  const files = new Map(readdirSync(publicDir, { withFileTypes: true }).flatMap((entry) => {
    const type = media[entry.name.split('.').at(-1) ?? ''];
    if (!entry.isFile() || !type) return [];
    return [[entry.name === 'index.html' ? '/' : `/${entry.name}`, {
      body: readFileSync(new URL(entry.name, publicDir)), type: `${type}; charset=utf-8`,
    }] as const];
  }));
  const streams = new Set<ServerResponse>();
  let allowedHosts = new Set<string>();

  const databasePath = (instance: Instance) => {
    if (instance.id === 'main' && instance.kind === 'runtime' && instance.database === main.database &&
        (options.database || options.storage) && primary !== ':memory:') {
      const target = isAbsolute(primary) ? primary : resolve(base, primary);
      if (existsSync(target) && privatePath(realpathSync(target))) throw new HttpError(403, '数据库路径不能指向凭据');
      return target;
    }
    return instancePath(base, instance.database);
  };
  function withStorage<T>(instance: Instance, readOnly: boolean, fn: (storage: Storage) => T): T {
    if (instance.id === 'main' && instance.database === main.database && options.storage) return fn(options.storage);
    const path = databasePath(instance);
    if (!existsSync(path)) throw new HttpError(404, '实例数据库尚未创建');
    const storage = new Storage(path, { readOnly });
    try { return fn(storage); } finally { storage.close(); }
  }
  async function withWritable<T>(instance: Instance, fn: (storage: Storage) => Promise<T>, create = false): Promise<T> {
    if (instance.id === 'main' && instance.database === main.database && options.storage) return fn(options.storage);
    const path = databasePath(instance);
    if (!create && !existsSync(path)) throw new HttpError(404, '实例数据库尚未创建');
    const storage = new Storage(path, { create });
    try { return await fn(storage); } finally { storage.close(); }
  }
  const registryAction = (action: string, instance: Instance) => {
    if (instance.id === 'main' && options.storage || existsSync(databasePath(instance))) {
      return withStorage(instance, false, (storage) => consoleAction(storage, clock.now(), action, instance.id, { kind: instance.kind }));
    }
    const journal = new Storage(instancePath(base, '.perennis/console-actions.sqlite'), { create: true });
    try { consoleAction(journal, clock.now(), action, instance.id, { kind: instance.kind }); } finally { journal.close(); }
  };
  const findInstance = (id: string) => {
    const instance = registry.list().find((item) => item.id === id);
    if (!instance) throw new HttpError(404, '实例不存在');
    return instance;
  };

  const overview = (storage: Storage) => {
    const status = new LifeKernel(storage, clock).status();
    const now = clock.now();
    return {
      status,
      budget: { daily: status.dailyBudget, usedToday: budgetUsedToday(storage, now) },
      goals: readGoals(storage).slice(0, 30),
      config: readConfigState(storage),
      ...liveSnapshot(storage, now, status.lastHeartbeatAt, status.runtimeOnline),
      // 网关密钥只在常驻进程的环境变量里；这里只告诉页面默认网关和模型从哪来
      defaults: { gateway: 'PERENNIS_GATEWAY_URL 或 http://127.0.0.1:3425', model: 'PERENNIS_MODEL 或 grok/grok-4.7@500k' },
      now,
    };
  };

  const history = (storage: Storage) => {
    const cursor = Number(storage.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events').get()?.seq ?? 0);
    const events = recentEvents(storage, historyEvents, (event) => !isNoiseEvent(event) && !event.type.startsWith('chat.'));
    // 对话单独回看更远，保证聊天记录不被活动事件挤掉
    const chatSeqs = (storage.db.prepare('SELECT seq FROM events WHERE type = ? ORDER BY seq DESC LIMIT ?')
      .all(chatMessageType, historyChat) as { seq: number }[]).map((row) => row.seq);
    const oldest = chatSeqs.length ? Math.min(...chatSeqs) : cursor + 1;
    const chat = (storage.db.prepare(
      `SELECT seq FROM events WHERE seq >= ? AND (type LIKE 'chat.%' OR
        (type = 'perception.observed' AND source = 'operator')) ORDER BY seq`,
    ).all(oldest) as { seq: number }[]).map((row) => storage.readEvents(row.seq - 1, 1)[0])
      .filter((event) => storage.memory.canDiscloseEvent(event));
    return { cursor, events, chat };
  };

  const stream = (response: ServerResponse, instance: Instance, after: number, legacy: boolean) => {
    response.writeHead(200, { ...securityHeaders, 'Content-Type': legacy
      ? 'application/x-ndjson; charset=utf-8' : 'text/event-stream; charset=utf-8' });
    response.flushHeaders();
    streams.add(response);
    let cursor = after;
    let lastWrite = Date.now();
    let previousState = '';
    const push = (message: unknown, eventId?: number) => {
      const data = JSON.stringify(disclose(message));
      response.write(legacy ? `${data}\n` : `${eventId === undefined ? '' : `id: ${eventId}\n`}data: ${data}\n\n`);
      lastWrite = Date.now();
    };
    const timer = setInterval(() => {
      if (response.writableNeedDrain) return;
      try {
        withStorage(findInstance(instance.id), true, (storage) => {
          const page = storage.queryEvents({ after: cursor, limit: 200 });
          cursor = page.cursor;
          for (const event of page.events) {
            if (legacy && isNoiseEvent(event)) continue;
            push({ kind: 'event', event }, event.seq);
          }
          if (!legacy && storage.readRuntime()) {
            const { lifecycle, runtimeOnline, mode } = new LifeKernel(storage, clock).status();
            const state = JSON.stringify({ lifecycle, runtimeOnline, mode });
            if (previousState !== state) push({ kind: 'status', status: JSON.parse(previousState = state) });
          }
        });
        if (Date.now() - lastWrite >= pingMs) push({ kind: 'ping', cursor }, cursor);
      } catch {
        response.end();
      }
    }, streamPollMs);
    response.once('close', () => {
      clearInterval(timer);
      streams.delete(response);
    });
  };

  const download = (response: ServerResponse, filename: string, type: string, body: string) => {
    response.writeHead(200, { ...securityHeaders, 'Content-Type': type, 'Content-Disposition': `attachment; filename="${filename}"` });
    response.end(body);
  };

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    // 防 DNS 重绑定：只接受回环主机名
    if (!allowedHosts.has(request.headers.host ?? '')) throw new HttpError(421, 'Unexpected Host header');
    const url = new URL(request.url ?? '/', 'http://localhost');
    const asset = request.method === 'GET' ? files.get(url.pathname) : undefined;
    if (asset) {
      response.writeHead(200, { ...securityHeaders, 'Content-Type': asset.type });
      response.end(asset.body);
      return;
    }
    if (!url.pathname.startsWith('/api/')) throw new HttpError(404, '页面不存在');
    const auth = request.headers.authorization ?? '';
    if (!auth.startsWith('Bearer ') || !sameToken(auth.slice(7), token)) throw new HttpError(401, '访问令牌无效');
    const origin = request.headers.origin;
    const method = request.method;
    if ((origin !== undefined || method === 'POST') && origin !== `http://${request.headers.host}`) {
      throw new HttpError(403, '请求来源与控制台地址不一致');
    }
    if (method !== 'GET' && method !== 'POST') throw new HttpError(405, '只支持 GET 和 POST');

    if (url.pathname === '/api/instances' && method === 'GET') return sendJson(response, 200, registry.list());
    if (url.pathname === '/api/health' && method === 'GET') return sendJson(response, 200, await dependencyHealth(base, healthChecks));
    if (url.pathname === '/api/instances' && method === 'POST') {
      const body = await readJson(request);
      const rows = registry.list();
      if (body.action === 'remove') {
        requireConfirmation(body);
        const instance = findInstance(String(body.id));
        if (maintenanceBusy.has(instance.id)) throw new HttpError(409, '实例正在执行运维操作');
        registryAction('instance.remove', instance);
        registry.save(rows.filter((item) => item.id !== instance.id));
        return sendJson(response, 200, { removed: instance.id });
      }
      const instance = registry.validate(body);
      if (rows.some((item) => item.id === instance.id || databasePath(item) === databasePath(instance))) {
        throw new HttpError(409, '实例标识或数据库已登记');
      }
      registryAction('instance.add', instance);
      registry.save([...rows, instance]);
      return sendJson(response, 201, instance);
    }
    if (url.pathname === '/api/audit/verify' && method === 'POST') {
      const body = await readJson(request, 8 * 1024 * 1024);
      if (typeof body.text !== 'string') throw new HttpError(400, '请选择审计文件');
      return sendJson(response, 200, verifyAuditText(body.text, { head: typeof body.head === 'string' ? body.head : undefined }));
    }

    const scoped = /^\/api\/i\/([a-z0-9_-]+)\/(.+)$/.exec(url.pathname);
    const instance = findInstance(scoped?.[1] ?? 'main');
    const resource = scoped?.[2] ?? url.pathname.slice(5);
    const legacy = !scoped && new Set(['overview', 'history', 'stream', 'chat', 'observe', 'config', 'budget', 'control']).has(resource);
    if (method === 'GET' && (resource === 'stream' || resource === 'history-stream' && instance.kind === 'runtime')) {
      const after = Number(url.searchParams.get('after') ?? request.headers['last-event-id'] ?? 0);
      if (!Number.isSafeInteger(after) || after < 0) throw new HttpError(400, '无效的事件游标');
      withStorage(instance, true, () => undefined);
      return stream(response, instance, after, legacy || resource === 'history-stream');
    }

    const body = method === 'POST' ? await readJson(request) : {};
    if (scoped && method === 'GET' && (['process', 'logs', 'backups'].includes(resource) ||
        resource === 'config' && instance.kind === 'agent')) {
      const path = databasePath(instance);
      const read = (storage?: Storage) => maintenanceRead(base, instance, path, storage, resource, url.searchParams, clock, Boolean(rebuildTunnel));
      return sendJson(response, 200, existsSync(path) ? withStorage(instance, true, read) : read());
    }
    if (scoped && method === 'POST' && (['process', 'backup', 'restore'].includes(resource) ||
        resource === 'config' && instance.kind === 'agent')) {
      if (maintenanceBusy.has(instance.id)) throw new HttpError(409, '实例正在执行运维操作');
      maintenanceBusy.add(instance.id);
      try {
        const path = databasePath(instance);
        const create = resource === 'process' && instance.kind === 'agent' && Boolean(instance.agentConfig) &&
          (body.action === 'start' || body.action === 'once') && existsSync(instancePath(base, instance.agentConfig!));
        const data = await withWritable(instance, (storage) =>
          maintenanceWrite(base, instance, path, storage, resource, body, clock, healthChecks, rebuildTunnel), create);
        return sendJson(response, 200, data);
      } finally {
        maintenanceBusy.delete(instance.id);
      }
    }
    if (method === 'POST' && scoped && /^(?:approvals\/|income\/|accounts\/|policy(?:\/check)?$|balances\/fetch$)/.test(resource)) {
      const data = await withWritable(instance, (storage) => governanceWrite(base, instance, storage, resource, body, clock.now(),
        (action, parameters) => consoleAction(storage, clock.now(), action, instance.id, parameters), options.balanceTransport));
      if (data !== undefined) return sendJson(response, 200, data);
    }
    return withStorage(instance, method === 'GET', (storage) => {
      const kernel = new LifeKernel(storage, clock);
      const now = clock.now();
      const audit = (action: string, parameters: JsonValue = {}) => consoleAction(storage, now, action, instance.id, parameters);
      if (method === 'GET') {
        if (scoped) {
          const data = governanceRead(base, instance, storage, resource, url.searchParams, now);
          if (data !== undefined) return sendJson(response, 200, data);
        }
        if (scoped && instance.kind === 'agent') {
          const data = agentRead(base, instance, storage, resource, url.searchParams);
          if (data !== undefined) return sendJson(response, 200, data);
        }
        if (resource === 'overview') {
          const bytes = statSync(storage.path, { throwIfNoEntry: false })?.size ?? 0;
          if (instance.kind === 'runtime') {
            const data = overview(storage);
            return sendJson(response, 200, legacy ? data : { ...data, bytes });
          }
          const config = instance.kind === 'agent' ? configuredAgent(base, instance) : undefined;
          const agent = instance.kind === 'agent' ? agentStatus(storage, config, now) : undefined;
          const afterReply = Number(url.searchParams.get('replyAfter') ?? 0);
          if (agent && (!Number.isSafeInteger(afterReply) || afterReply < 0)) throw new HttpError(400, '无效的回复游标');
          return sendJson(response, 200, { status: storage.readRuntime() ? kernel.status() : null, bytes,
            ...(agent ? { agent, now: agent.now ?? agentNow(storage, readConfig(), now), unreadReplies: unreadOperatorReplies(storage, afterReply),
              resourceBudget: budgetSummary(base, instance, storage, now) } : {}),
            activity: agentActivity(storage, now),
            usage: storage.readUsage(Date.parse(new Date(now).toISOString().slice(0, 10))) });
        }
        if (instance.kind === 'runtime' && resource === 'history') return sendJson(response, 200, history(storage));
        if (scoped && resource === 'events') {
          const after = Number(url.searchParams.get('after') ?? 0);
          if (!Number.isSafeInteger(after) || after < 0) throw new HttpError(400, '无效的事件游标');
          return sendJson(response, 200, storage.queryEvents({ after, latest: !url.searchParams.has('after'),
            type: url.searchParams.get('type') || undefined, q: url.searchParams.get('q') || undefined,
            correlation: url.searchParams.get('correlation') || undefined, run: url.searchParams.get('run') || undefined }));
        }
      }
      if (method === 'POST') {
        if (scoped && instance.kind === 'agent' && resource === 'messages') {
          const sent = storage.transaction(() => {
            const message = recordOperatorMessage(storage, body.text, now);
            audit('operator.message', { messageId: message.messageId, characters: [...message.text].length });
            return { message, ...operatorSendState(storage, now) };
          });
          return sendJson(response, 201, sent);
        }
        if (scoped && instance.kind === 'agent' && resource === 'goal') {
          requireConfirmation(body);
          if (body.action === 'set') {
            audit('goal.set');
            return sendJson(response, 201, setGoal(storage, body.goal, now));
          }
          if (body.action === 'close') {
            audit('goal.close');
            closeGoal(storage, body.reason, now);
            return sendJson(response, 200, { closed: true });
          }
          throw new HttpError(400, '无效的目标操作');
        }
        if (scoped && resource === 'export/timeline') {
          const filters = { run: typeof body.run === 'string' && body.run || undefined,
            correlation: typeof body.correlation === 'string' && body.correlation || undefined };
          return download(response, 'timeline.html', 'text/html; charset=utf-8', renderTimelineHtml(disclosureView(storage), filters));
        }
        if (scoped && resource === 'export/audit') {
          const dir = mkdtempSync(join(tmpdir(), 'perennis-console-audit-'));
          try {
            const out = join(dir, 'audit.jsonl');
            const result = exportAudit(disclosureView(storage), out);
            response.setHeader('X-Audit-Head', result.head);
            return download(response, 'audit.jsonl', 'application/x-ndjson; charset=utf-8', readFileSync(out, 'utf8'));
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
        }
        if (instance.kind === 'runtime' && (resource === 'chat' || resource === 'observe')) {
          if (typeof body.text !== 'string') throw new HttpError(400, '请输入文字');
          audit(resource, { characters: body.text.length });
          return sendJson(response, 201, resource === 'chat'
            ? recordChatMessage(storage, body.text, now) : recordObservation(storage, body.text, now));
        }
        if (instance.kind === 'runtime' && resource === 'config') {
          requireConfirmation(body);
          audit('runtime.config');
          try {
            return sendJson(response, 201, requestConfig(storage, body.config, now));
          } catch (error) {
            if (error instanceof ConfigError) return sendJson(response, 400, { error: error.message, field: error.field });
            throw error;
          }
        }
        if (instance.kind === 'runtime' && resource === 'budget') {
          const units = body.units;
          if (typeof units !== 'number' || !Number.isSafeInteger(units) || units < 0) throw new HttpError(400, '预算须为非负整数');
          requireConfirmation(body);
          audit('runtime.budget', { units });
          return sendJson(response, 200, kernel.setDailyBudget(units));
        }
        if (instance.kind === 'runtime' && resource === 'control') {
          const action = body.action;
          if (action !== 'pause' && action !== 'resume' && action !== 'stop') throw new HttpError(400, '未知的生命周期操作');
          if (action === 'stop') requireConfirmation(body);
          audit(`runtime.${action}`);
          return sendJson(response, 200, kernel.control(action));
        }
      }
      throw new HttpError(404, '资源不存在');
    });
  };

  const server = createServer((request, response) => inDisclosureScope(base, token, () => {
    handle(request, response).catch((error: unknown) => {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const status = error instanceof HttpError ? error.status : 400;
      sendJson(response, status, { error: error instanceof Error ? error.message.replaceAll(base, '.') : '请求失败' });
    });
  }));
  server.listen(port, host === 'localhost' ? '127.0.0.1' : host);
  await once(server, 'listening');
  const actualPort = (server.address() as AddressInfo).port;
  allowedHosts = new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`, `[::1]:${actualPort}`]);
  const shownHost = host === '::1' ? '[::1]' : host;
  return {
    server,
    token,
    url: `http://${shownHost}:${actualPort}/#token=${token}`,
    close: async () => {
      for (const response of streams) response.destroy();
      server.close();
      server.closeAllConnections();
      await once(server, 'close').catch(() => undefined);
    },
  };
}
