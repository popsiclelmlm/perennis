import { existsSync, lstatSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { activeGoal, agentStatus, calibration, calibrationHistory, CodeMap, episodeDetail, episodeNarrative, episodeStory, evolutionOverview,
  failurePatterns, goalProgress, listEpisodes, operatorDialogue, pendingIncome, selfModel } from '@perennis/agent';
import { readPolicy } from '@perennis/sdk';
import { BalanceBook } from '@perennis/storage';
import type { Storage } from '@perennis/storage';
import { readConfig, root } from '../../agent/src/config.ts';
import { capabilityCatalog, effectivePolicy, policyPath, recordedInventory } from '../../agent/src/inspection.ts';
import { ScopedFiles } from '../../agent/src/tools/files.ts';
import { HttpError } from './http.ts';
import { instancePath, privatePath } from './registry.ts';
import type { Instance } from './registry.ts';

const sourceMap = new CodeMap(root);

export function configuredAgent(base: string, instance: Instance) {
  return instance.agentConfig ? readConfig(instancePath(base, instance.agentConfig)) : undefined;
}

export function inspectPolicy(base: string, instance: Instance, storage: Storage) {
  const config = configuredAgent(base, instance);
  const inventory = recordedInventory(storage);
  const stage = inventory?.stage ?? instance.stage ?? 's1';
  const target = policyPath(config ?? {}, stage);
  if (privatePath(target)) throw new HttpError(403, '无法从凭据目录读取策略');
  const workspace = config?.policyDirectory ? base : root;
  const path = instancePath(workspace, relative(workspace, target));
  return { path, stage, inventory };
}

function codeMap(base: string, instance: Instance, storage: Storage) {
  const config = configuredAgent(base, instance);
  if (recordedInventory(storage)?.stage === 's3' && config?.selfDirectory) {
    const candidate = instancePath(base, relative(base, resolve(config.selfDirectory, 'worktree')));
    if (lstatSync(candidate, { throwIfNoEntry: false })?.isDirectory()) return new CodeMap(candidate);
  }
  return sourceMap;
}

function scoped(base: string, path: string) {
  const target = instancePath(base, relative(base, resolve(path)));
  return existsSync(target) ? new ScopedFiles(target, { create: false }) : undefined;
}

export function agentRead(base: string, instance: Instance, storage: Storage, resource: string, params: URLSearchParams) {
  if (resource === 'goal') {
    const goal = activeGoal(storage);
    const book = new BalanceBook(storage);
    return { goal, progress: goal && goalProgress(storage, goal), pendingIncome: pendingIncome(storage), ledger: goal
      ? [...book.history(goal.metric.account, { kind: goal.metric.kind }), ...(goal.metric.net && goal.metric.account !== 'agent-spend'
        ? book.history('agent-spend', { kind: goal.metric.kind }) : [])].sort((a, b) => b.observedAt - a.observedAt).slice(0, 100) : [] };
  }
  if (resource === 'messages') return operatorDialogue(storage);
  if (resource === 'story') {
    const cursor = Number(storage.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events').get()?.seq ?? 0);
    return { cursor, episodes: episodeStory(storage, params.has('last') ? Number(params.get('last')) : 50) };
  }
  if (resource === 'episodes') {
    const time = (name: string) => {
      const raw = params.get(name);
      if (raw === null) return;
      const value = Number(raw);
      if (!raw.trim() || !Number.isSafeInteger(value) || value < 0) throw new HttpError(400, '无效的轮次时间筛选');
      return value;
    };
    return listEpisodes(storage, { status: params.get('status') || undefined, strategy: params.get('strategy') || undefined,
      after: time('after'), before: time('before'), failures: params.get('failures') === '1' })
      .map((row) => ({ ...row, headline: episodeNarrative(storage, row.runId)?.headline ?? null }));
  }
  if (resource.startsWith('episodes/')) {
    const detail = episodeDetail(storage, decodeURIComponent(resource.slice(9)));
    if (detail) return { ...detail, narrative: episodeNarrative(storage, detail.summary.runId) };
    throw new HttpError(404, '没有此轮次');
  }
  if (resource === 'evolution') return evolutionOverview(storage);
  if (resource === 'strategies') return agentStatus(storage).strategies;
  if (resource === 'learning') return agentStatus(storage).learning;
  if (resource === 'calibration') {
    const history = calibrationHistory(storage);
    return { ...calibration(history), series: history.slice(-100).map((_, index, recent) => {
      const end = history.length - recent.length + index + 1;
      return { episode: end, brier: calibration(history.slice(Math.max(0, end - 100), end)).brier };
    }) };
  }
  if (resource === 'self') {
    const { stage, path, inventory } = inspectPolicy(base, instance, storage);
    const config = configuredAgent(base, instance);
    const policy = effectivePolicy(readPolicy(path).policy, stage);
    const state = storage.readRuntime();
    return { inventoryRecorded: inventory !== null, ...selfModel(storage, policy, inventory?.tools ?? [], capabilityCatalog(), {
      identity: state?.identity_id ?? config?.identity ?? instance.id, database: instance.database, stage,
      sandbox: inventory?.sandbox ?? config?.sandbox ?? 'unknown',
      codeVersion: inventory?.codeVersion ?? 'unknown', model: inventory?.model ?? 'unknown',
    }, codeMap(base, instance, storage)), failureModes: failurePatterns(storage) };
  }
  if (resource === 'code-map') {
    const map = codeMap(base, instance, storage);
    const file = params.get('file');
    if (!file) return map.snapshot();
    if (!file.endsWith('.ts') || privatePath(file)) throw new HttpError(403, '只允许读取源码片段');
    const line = Number(params.get('line') ?? 1);
    if (!Number.isSafeInteger(line) || line < 1) throw new HttpError(400, '无效的行号');
    const start = Math.max(1, line - 5);
    return { file, start, line, text: map.read(file).split('\n').slice(start - 1, line + 10).join('\n') };
  }
  if (resource === 'notes' || resource.startsWith('notes/')) {
    const config = configuredAgent(base, instance);
    const files = config ? scoped(base, resolve(base, config.workspace)) : undefined;
    if (resource === 'notes') return { notes: files?.list('notes').filter((path) => !privatePath(path)) ?? [],
      files: files?.list('').filter((path) => !privatePath(path) && !path.startsWith('notes/')) ?? [] };
    const path = decodeURIComponent(resource.slice(6));
    const full = path;
    if (!files || privatePath(full) || full.split('/').some((part) => part.startsWith('.'))) throw new HttpError(404, '未找到可读文件');
    return { path: full, text: files.read(full) };
  }
  if (resource.startsWith('snapshots/')) {
    const hash = resource.slice(10);
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new HttpError(400, '无效的快照哈希');
    const files = scoped(base, join(dirname(storage.path), 'agent-snapshots'));
    if (!files) throw new HttpError(404, '快照目录不存在');
    return { hash, text: files.read(`${hash}.txt`) };
  }
}
