import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export interface FeedSource {
  id: string;
  url: string;
  pollMinutes: number;
}

/** 操作员策略文件：运行时权限的上限。智能体没有任何读写它的能力 */
export interface OperatorPolicy {
  path: string;
  sha256: string;
  allowRuntimeStatus: boolean;
  allowSourceSnapshots: boolean;
  allowNotes: boolean;
  /** 笔记工作区根目录（绝对路径），相对路径按策略文件所在目录解析 */
  workspace?: string;
  feeds: FeedSource[];
  decisionPolicy?: string;
}

const capabilityNames = ['read_runtime_status', 'read_source_snapshot', 'notes'] as const;
const topLevel = new Set(['capabilities', 'workspace', 'feeds', 'decisionPolicy']);

function fail(path: string, message: string): never {
  throw new Error(`Invalid policy file ${path}: ${message}`);
}

/**
 * 读取 perennis.policy.json：
 * {
 *   "capabilities": { "read_runtime_status": "deny", "read_source_snapshot": "allow", "notes": "allow" },
 *   "workspace": "./workspace",
 *   "feeds": [{ "id": "lwn", "url": "https://lwn.net/headlines/rss", "pollMinutes": 30 }],
 *   "decisionPolicy": "perennis"
 * }
 * 未列出的能力一律拒绝；未知字段视为错误，避免拼写错误悄悄放宽或收紧权限。
 */
export function loadPolicyFile(path: string): OperatorPolicy {
  const text = readFileSync(path, 'utf8');
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    fail(path, 'not valid JSON');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(path, 'the top level must be an object');
  for (const key of Object.keys(raw)) if (!topLevel.has(key)) fail(path, `unknown field ${key}`);

  const capabilities = (raw.capabilities ?? {}) as Record<string, unknown>;
  if (typeof capabilities !== 'object' || Array.isArray(capabilities)) fail(path, 'capabilities must be an object');
  for (const [name, value] of Object.entries(capabilities)) {
    if (!capabilityNames.includes(name as (typeof capabilityNames)[number])) fail(path, `unknown capability ${name}`);
    if (value !== 'allow' && value !== 'deny') fail(path, `capability ${name} must be "allow" or "deny"`);
  }
  const allowed = (name: (typeof capabilityNames)[number]) => capabilities[name] === 'allow';

  let workspace: string | undefined;
  if (raw.workspace !== undefined) {
    if (typeof raw.workspace !== 'string' || !raw.workspace.trim()) fail(path, 'workspace must be a path');
    workspace = resolve(dirname(path), raw.workspace);
  }
  if (allowed('notes') && !workspace) fail(path, 'notes requires a workspace');

  const feeds: FeedSource[] = [];
  if (raw.feeds !== undefined) {
    if (!Array.isArray(raw.feeds)) fail(path, 'feeds must be an array');
    for (const entry of raw.feeds as Record<string, unknown>[]) {
      if (typeof entry?.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(entry.id)) fail(path, 'feed id must be a lowercase slug');
      let url: URL;
      try {
        url = new URL(String(entry.url));
      } catch {
        fail(path, `feed ${entry.id} has an invalid url`);
      }
      if (url.protocol !== 'https:' && url.protocol !== 'http:') fail(path, `feed ${entry.id} must use http or https`);
      const pollMinutes = entry.pollMinutes ?? 30;
      if (!Number.isSafeInteger(pollMinutes) || (pollMinutes as number) < 5) fail(path, `feed ${entry.id} must poll at most every 5 minutes`);
      if (feeds.some((feed) => feed.id === entry.id)) fail(path, `duplicate feed id ${entry.id}`);
      feeds.push({ id: entry.id, url: url.href, pollMinutes: pollMinutes as number });
    }
  }
  if (feeds.length && !allowed('read_source_snapshot') && !allowed('notes')) {
    fail(path, 'feeds need read_source_snapshot or notes to be useful');
  }
  if (raw.decisionPolicy !== undefined && typeof raw.decisionPolicy !== 'string') fail(path, 'decisionPolicy must be a string');

  return {
    path: resolve(path),
    sha256: createHash('sha256').update(text).digest('hex'),
    allowRuntimeStatus: allowed('read_runtime_status'),
    // 写笔记需要读取被引用的快照
    allowSourceSnapshots: allowed('read_source_snapshot') || allowed('notes'),
    allowNotes: allowed('notes'),
    ...(workspace ? { workspace } : {}),
    feeds,
    ...(raw.decisionPolicy ? { decisionPolicy: raw.decisionPolicy as string } : {}),
  };
}
