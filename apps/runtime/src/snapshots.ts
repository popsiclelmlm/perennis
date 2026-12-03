import { createHash } from 'node:crypto';
import { newEvent } from '@perennis/protocol';
import type { JsonValue } from '@perennis/protocol';
import type { Storage } from '@perennis/storage';

export const feedSensorSource = 'feed.sensor';
const feedItemType = 'feed.item';
/** 返回给模型的正文上限（字符） */
const maxContentChars = 16 * 1024;

export interface FeedItem {
  source: string;
  url: string;
  title: string;
  snapshot: string;
  bytes: number;
}

export class SnapshotUnavailableError extends Error {
  readonly code = 'unavailable';

  constructor() {
    super('The source snapshot is unavailable or does not match its hash');
  }
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function asFeedItem(value: JsonValue): FeedItem | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.type !== feedItemType ||
      typeof value.source !== 'string' || typeof value.url !== 'string' || typeof value.title !== 'string' ||
      typeof value.snapshot !== 'string' || typeof value.bytes !== 'number') return undefined;
  return { source: value.source, url: value.url, title: value.title, snapshot: value.snapshot, bytes: value.bytes };
}

/**
 * 保存快照并写入一条 feed.item 观察，两者在同一事务中提交。
 * 调用方负责先确认运行时允许感知（例如持有有效租约）。
 */
export function recordFeedItem(storage: Storage, item: { source: string; url: string; title: string; content: string }, time: number) {
  const snapshot = sha256(item.content);
  const bytes = Buffer.byteLength(item.content, 'utf8');
  const write = () => {
    const ownerId = storage.readRuntime()?.identity_id;
    if (!ownerId) throw new Error('Runtime is not initialized');
    if (storage.path === ':memory:') {
      storage.db.prepare(`
        INSERT INTO source_snapshots (sha256, source, url, fetched_at, content) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(sha256) DO NOTHING
      `).run(snapshot, item.source, item.url, time, item.content);
    }
    const event = newEvent('perception.observed', feedSensorSource, time, {
      type: feedItemType, source: item.source, url: item.url, title: item.title.slice(0, 300), snapshot, bytes,
    });
    const seq = storage.append({ ...event, correlationId: event.id });
    storage.memory.recordFeed({ ownerId, eventId: event.id, sha256: snapshot }, seq, item.title.slice(0, 300), item.content);
    return { id: event.id, seq, snapshot };
  };
  // 调用方可能已在事务中（例如信息源感知器批量写入）
  return storage.db.isTransaction ? write() : storage.transaction(write);
}

/** 读取并核对快照：内容哈希必须与观察中的哈希一致 */
export function readSnapshot(storage: Storage, item: FeedItem, eventId: string) {
  const owner = storage.readRuntime()?.identity_id;
  let content: string | undefined;
  try { if (owner) content = storage.memory.readFeed(owner, eventId, item.snapshot); } catch { throw new SnapshotUnavailableError(); }
  if (content === undefined) throw new SnapshotUnavailableError();
  const truncated = content.length > maxContentChars;
  return {
    snapshot: item.snapshot, source: item.source, url: item.url, bytes: item.bytes, truncated,
    content: truncated ? content.slice(0, maxContentChars) : content,
  };
}
