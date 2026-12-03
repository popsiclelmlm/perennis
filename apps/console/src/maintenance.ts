import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { basename, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { LifeKernel } from '@perennis/kernel';
import type { Clock } from '@perennis/kernel';
import { events, recordAgentEvent } from '@perennis/agent';
import { sha256 } from '@perennis/sdk';
import { restoreMemory } from '@perennis/storage';
import type { Storage } from '@perennis/storage';
import { validateConfig } from '../../agent/src/config.ts';
import type { AgentConfig } from '../../agent/src/config.ts';
import { recordedInventory } from '../../agent/src/inspection.ts';
import { publicUrl } from '../../agent/src/tools/web.ts';
import { configuredAgent } from './agent-read.ts';
import { replaceWithBackup, writableFile } from './files.ts';
import { dependencyHealth, loopbackProbe } from './health.ts';
import type { HealthChecks } from './health.ts';
import { consoleAction, HttpError, requireConfirmation } from './http.ts';
import { instancePath } from './registry.ts';
import type { Instance } from './registry.ts';

const cli = fileURLToPath(new URL('../../agent/src/main.ts', import.meta.url));
const run = promisify(execFile);
const configFields = new Set(['intervalMs', 'episodeMaxMs', 'modelLimits', 'modelTimeoutMs', 'search']);

interface ProcessRecord { pid: number; action: string; out: string; err: string }

function processAlive(pid: number) {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

function processDetails(storage: Storage | undefined, clock: Clock) {
  const now = clock.now();
  const records = storage ? events(storage, 'app.console.process.spawned', 'app.agent.started', 'app.agent.closed') : [];
  const spawned = records.findLast(({ type }) => type === 'app.console.process.spawned');
  const launch = spawned?.payload as unknown as ProcessRecord | undefined;
  const started = records.findLast(({ type }) => type === 'app.agent.started');
  const startedPid = (started?.payload as { pid?: number } | undefined)?.pid;
  const pid = spawned && (!started || spawned.at >= started.at) ? launch?.pid : startedPid;
  const own = launch && pid === launch.pid ? launch : null;
  const closed = pid !== undefined && records.some(({ type, at, payload }) =>
    type === 'app.agent.closed' && at >= (started?.at ?? spawned?.at ?? 0) && (payload as { pid?: number }).pid === pid);
  const status = storage?.readRuntime() ? new LifeKernel(storage, clock).status() : null;
  const lastSeen = status?.lastHeartbeatAt ?? spawned?.at ?? started?.at ?? 0;
  const alive = pid !== undefined && !closed && processAlive(pid) &&
    (status?.runtimeOnline || now - Math.max(lastSeen, own ? spawned?.at ?? 0 : 0) < 30_000);
  const launchedAt = alive ? startedPid === pid ? started?.at ?? spawned?.at : spawned?.at : null;
  return { status, pid: alive ? pid : null, launchedAt: launchedAt ?? null,
    uptimeMs: launchedAt == null ? null : Math.max(0, now - launchedAt), logs: launch ? { out: launch.out, err: launch.err } : null };
}

function displayConfig(base: string, config: AgentConfig) {
  const location = (path: string | undefined) => {
    if (!path || !isAbsolute(path)) return path;
    const name = relative(base, path);
    return name.startsWith('..') ? basename(path) : name;
  };
  return { ...config, database: location(config.database), workspace: location(config.workspace),
    selfDirectory: location(config.selfDirectory), policyDirectory: location(config.policyDirectory),
    model: config.model.mode === 'gateway' ? { ...config.model, profileModule: location(config.model.profileModule) }
      : config.model.mode === 'cassette' ? { ...config.model, directory: location(config.model.directory) } : config.model,
    browser: config.browser ? { configured: true } : undefined };
}

function configPath(base: string, instance: Instance) {
  if (!instance.agentConfig) throw new HttpError(404, '实例未登记智能体配置');
  return instancePath(base, instance.agentConfig);
}

function readConfigDocument(base: string, instance: Instance) {
  const path = configPath(base, instance);
  const original = readFileSync(path, 'utf8');
  return { path, original, sha256: sha256(original), config: validateConfig(JSON.parse(original)) };
}

function saveConfig(base: string, instance: Instance, storage: Storage, body: Record<string, unknown>, clock: Clock) {
  requireConfirmation(body);
  const original = readConfigDocument(base, instance);
  if (!writableFile(original.path, base)) throw new HttpError(403, '这是受保护的配置文件');
  if (body.sha256 !== original.sha256) throw new HttpError(409, '配置已更改，请重新读取');
  const change = body.config as Record<string, unknown>;
  if (!change || typeof change !== 'object' || Array.isArray(change) || Object.keys(change).some((key) => !configFields.has(key))) {
    throw new HttpError(400, '仅可修改常用配置字段');
  }
  const next: Record<string, unknown> = { ...original.config };
  for (const key of ['intervalMs', 'episodeMaxMs', 'modelLimits']) if (Object.hasOwn(change, key)) next[key] = change[key];
  if (Object.hasOwn(change, 'modelTimeoutMs')) {
    if (original.config.model.mode !== 'gateway') throw new HttpError(400, '只有网关模式支持模型请求超时');
    next.model = { ...original.config.model, timeoutMs: change.modelTimeoutMs };
  }
  if (Object.hasOwn(change, 'search')) {
    const search = change.search as Record<string, unknown>;
    if (!search || typeof search !== 'object' || Array.isArray(search) ||
        Object.keys(search).some((key) => key !== 'endpoint' && key !== 'provider')) {
      throw new HttpError(400, '搜索服务只允许修改提供方和地址');
    }
    if (search.endpoint !== undefined) {
      if (typeof search.endpoint !== 'string') throw new HttpError(400, '搜索地址无效');
      publicUrl(search.endpoint);
    }
    next.search = { ...original.config.search, ...search };
  }
  const config = validateConfig(next);
  const text = `${JSON.stringify(config, null, 2)}\n`;
  consoleAction(storage, clock.now(), 'agent.config', instance.id, { fields: Object.keys(change), before: original.sha256, after: sha256(text) });
  const backup = replaceWithBackup(original.path, text, original.original, base);
  return { sha256: sha256(text), backup: relative(base, backup), restartRequired: true };
}

function backupDirectory(base: string, instance: Instance) {
  return instancePath(base, `.perennis/console-backups/${instance.id}`);
}

export function maintenanceRead(base: string, instance: Instance, database: string, storage: Storage | undefined,
  resource: string, params: URLSearchParams, clock: Clock, tunnelConfigured: boolean) {
  if (resource === 'process') return { ...processDetails(storage, clock), canStart: instance.kind === 'agent' && Boolean(instance.agentConfig), tunnelConfigured };
  if (resource === 'config' && instance.kind === 'agent') {
    const state = readConfigDocument(base, instance);
    return { config: displayConfig(base, state.config), file: instance.agentConfig, sha256: state.sha256, editable: writableFile(state.path, base) };
  }
  if (resource === 'logs' && instance.kind === 'agent') {
    const stream = params.get('stream') ?? 'out';
    if (stream !== 'out' && stream !== 'err') throw new HttpError(400, '无效的日志流');
    const tail = Number(params.get('tail') ?? 150);
    if (!Number.isSafeInteger(tail) || tail < 1 || tail > 500) throw new HttpError(400, '日志行数须在 1 到 500 之间');
    const process = processDetails(storage, clock);
    const fallback = instance.logDir ? join(instance.logDir, `${basename(database)}.${stream}.log`) : `${instance.database}.${stream}.log`;
    const expected = relative(base, database + `.${stream}.log`);
    const path = instancePath(base, process.logs?.[stream] === expected ? expected : fallback);
    if (!existsSync(path)) return { lines: [], truncated: false };
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) throw new HttpError(403, '不能读取此日志文件');
      const chunk = Buffer.alloc(Math.min(stat.size, 128 * 1024));
      const start = stat.size - chunk.length;
      const length = readSync(fd, chunk, 0, chunk.length, start);
      const lines = chunk.subarray(0, length).toString('utf8').split(/\r?\n/);
      if (start > 0) lines.shift();
      if (lines.at(-1) === '') lines.pop();
      const search = params.get('q')?.toLowerCase();
      return { lines: lines.filter((line) => !search || line.toLowerCase().includes(search)).slice(-tail), truncated: start > 0 || lines.length > tail };
    } finally { closeSync(fd); }
  }
  if (resource === 'backups') {
    const directory = backupDirectory(base, instance);
    return existsSync(directory) ? readdirSync(directory, { withFileTypes: true })
      .filter((entry) => /^[a-f0-9-]{36}\.backup$/.test(entry.name) && (entry.isFile() || entry.isDirectory()))
      .map(({ name }) => ({ id: name, managed: lstatSync(join(directory, name)).isDirectory(), createdAt: lstatSync(join(directory, name)).mtimeMs }))
      .sort((a, b) => b.createdAt - a.createdAt) : [];
  }
}

export async function processWrite(base: string, instance: Instance, database: string, storage: Storage, body: Record<string, unknown>,
  clock: Clock, health: HealthChecks, rebuildTunnel?: () => Promise<void>) {
  const action = body.action;
  if (action === 'tunnel-rebuild') {
    requireConfirmation(body);
    if (!rebuildTunnel) throw new HttpError(409, '尚未配置本地隧道重建脚本');
    consoleAction(storage, clock.now(), 'tunnel.rebuild', instance.id);
    await rebuildTunnel();
    return dependencyHealth(base, health);
  }
  if (action === 'pause' || action === 'resume' || action === 'stop') {
    if (action === 'stop') requireConfirmation(body);
    consoleAction(storage, clock.now(), `process.${action}`, instance.id);
    return new LifeKernel(storage, clock).control(action);
  }
  if (action !== 'start' && action !== 'once' && action !== 'restart') throw new HttpError(400, '未知的进程操作');
  if (instance.kind !== 'agent') throw new HttpError(409, '此类型只能管理已有进程');
  if (action === 'restart') requireConfirmation(body);
  const file = configPath(base, instance);
  const config = configuredAgent(base, instance)!;
  const current = processDetails(storage, clock);
  if (current.status?.runtimeOnline || current.pid) throw new HttpError(409, '实例仍在运行或正在退出');
  if (action === 'restart' ? current.status?.mode !== 'stopped' : current.status?.mode === 'stopped') {
    throw new HttpError(409, '停止状态只能使用「从停止状态重启」');
  }
  const stage = instance.stage ?? recordedInventory(storage)?.stage ?? 's1';
  if (config.network === 'configured' || stage !== 's1' && config.sandbox === 'docker') {
    const checks = await dependencyHealth(base, {
      gateway: config.model.mode === 'gateway' ? health.gateway ?? loopbackProbe(config.model.endpoint, '/v1/models') : undefined,
      search: config.network === 'configured' && config.search.provider === 'searxng'
        ? health.search ?? loopbackProbe(config.search.endpoint, '/healthz') : undefined,
      docker: stage !== 's1' && config.sandbox === 'docker' ? health.docker : undefined,
    });
    if (checks.dependencies.some(({ status }) => status === 'warning')) throw new HttpError(409, '依赖服务检查失败，请检查网关或搜索隧道');
  }
  const logs = { out: relative(base, database + '.out.log'), err: relative(base, database + '.err.log') };
  for (const path of Object.values(logs)) {
    const stat = lstatSync(instancePath(base, path), { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new HttpError(403, '进程日志必须是普通文件');
  }
  consoleAction(storage, clock.now(), `process.${action}`, instance.id, { stage });
  const { stdout } = await run(process.execPath, ['--env-file-if-exists=.env', '--disable-warning=ExperimentalWarning', cli,
    'start', '--detach', '--config', file, '--db', database, '--stage', stage,
    ...(action === 'once' ? ['--once'] : []), ...(action === 'restart' ? ['--restart-stopped'] : [])],
  { cwd: base, timeout: 10_000, maxBuffer: 32_768 }).catch(() => { throw new HttpError(409, '智能体命令无法启动，请检查配置和日志'); });
  const { pid, detached } = JSON.parse(stdout) as { pid: number; detached: boolean };
  if (!detached || !Number.isSafeInteger(pid) || pid <= 0) throw new HttpError(409, '命令未返回有效的后台进程');
  recordAgentEvent(storage, 'app.console.process.spawned', { pid, action, ...logs }, undefined, { source: 'console', now: clock.now() });
  return { pid, detached, logs };
}

export async function maintenanceWrite(base: string, instance: Instance, database: string, storage: Storage, resource: string,
  body: Record<string, unknown>, clock: Clock, health: HealthChecks, rebuildTunnel?: () => Promise<void>) {
  if (resource === 'process') return processWrite(base, instance, database, storage, body, clock, health, rebuildTunnel);
  if (resource === 'config' && instance.kind === 'agent') return saveConfig(base, instance, storage, body, clock);
  if (resource === 'backup') {
    const dir = backupDirectory(base, instance);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const id = `${randomUUID()}.backup`;
    const target = join(dir, id);
    consoleAction(storage, clock.now(), 'database.backup', instance.id, { backup: id });
    await storage.backupTo(target);
    const managed = lstatSync(target).isDirectory();
    return { id, managed, createdAt: lstatSync(target).mtimeMs };
  }
  if (resource === 'restore') {
    requireConfirmation(body);
    if (typeof body.backup !== 'string' || !/^[a-f0-9-]{36}\.backup$/.test(body.backup)) throw new HttpError(400, '请选择可恢复的备份');
    const input = instancePath(base, `.perennis/console-backups/${instance.id}/${body.backup}`);
    const entry = lstatSync(input, { throwIfNoEntry: false });
    if (!entry?.isDirectory() && !entry?.isFile()) throw new HttpError(404, '备份不存在');
    const governance = typeof body.governance === 'string' && body.governance ? instancePath(base, body.governance) : undefined;
    if (entry.isDirectory() && !governance) throw new HttpError(400, '此备份需要治理日志的相对路径');
    const restoreId = randomUUID();
    const output = instancePath(base, `.perennis/console-restores/${instance.id}/${restoreId}`);
    consoleAction(storage, clock.now(), 'database.restore', instance.id, { backup: body.backup, restoreId });
    const restored = await restoreMemory(input, output, governance);
    return { database: relative(base, restored.database), workspace: relative(base, restored.workspace) };
  }
}
