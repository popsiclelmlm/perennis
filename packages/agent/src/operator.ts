import { newId } from '@perennis/protocol';
import { hasLiveSession } from '@perennis/storage';
import type { Storage } from '@perennis/storage';
import { events, recordAgentEvent } from './events.ts';
import { episodeIndex } from './narrative.ts';

export interface OperatorMessage { messageId: string; text: string; createdAt: number }
export interface OperatorReply { replyId: string; text: string; inReplyTo?: string; runId: string }
type Receipt = { messageIds: string[]; runId: string };

export const operatorTextMax = 4000;
export function validOperatorText(text: unknown): text is string {
  return typeof text === 'string' && Boolean(text.trim()) && [...text].length <= operatorTextMax;
}

export function recordOperatorMessage(storage: Storage, text: unknown, now = Date.now()): OperatorMessage {
  if (!validOperatorText(text)) throw new Error('消息须包含 1 到 4000 个字符');
  const message = { messageId: newId(), text, createdAt: now };
  recordAgentEvent(storage, 'app.operator.message', message, undefined, { source: 'operator', now });
  return message;
}

export function unreadOperatorMessages(storage: Storage, limit = -1, newestFirst = false): OperatorMessage[] {
  const rows = storage.db.prepare(`
    WITH read_ids AS (
      SELECT item.value AS id FROM events AS r, json_each(r.payload, '$.messageIds') AS item WHERE r.type='app.operator.read'
    )
    SELECT m.payload FROM events m WHERE m.type='app.operator.message'
    AND json_extract(m.payload,'$.messageId') NOT IN (SELECT id FROM read_ids WHERE id IS NOT NULL) ORDER BY m.seq ${newestFirst ? 'DESC' : 'ASC'} LIMIT ?
  `).all(limit);
  return rows.map(({ payload }) => JSON.parse(String(payload)) as OperatorMessage);
}

export function messagesReadInRun(storage: Storage, runId: string): string[] {
  const result = storage.db.prepare(`
    SELECT payload FROM events WHERE type='app.operator.read' AND json_extract(payload,'$.runId')=? ORDER BY seq DESC LIMIT 1
  `).get(runId);
  return result ? (JSON.parse(String(result.payload)) as Receipt).messageIds : [];
}

export function recordOperatorReply(storage: Storage, runId: string, text: unknown, inReplyTo?: string, now = Date.now()): OperatorReply {
  if (!validOperatorText(text)) throw new Error('回复须包含 1 到 4000 个字符');
  if (inReplyTo !== undefined && !storage.db.prepare(`
    SELECT 1 FROM events WHERE type='app.operator.message' AND json_extract(payload,'$.messageId')=? LIMIT 1
  `).get(inReplyTo)) throw new Error('没有对应的操作员消息');
  const reply = { replyId: newId(), text, ...(inReplyTo === undefined ? {} : { inReplyTo }), runId };
  recordAgentEvent(storage, 'app.operator.reply', reply, runId, { now });
  return reply;
}

export function operatorSendState(storage: Storage, now = Date.now()) {
  const row = storage.db.prepare("SELECT COUNT(*) AS count FROM events WHERE type='app.episode.started'").get();
  const state = storage.readRuntime();
  return { nextEpisode: Number(row?.count ?? 0) + 1, waking: Boolean(state && state.mode === 'running' && hasLiveSession(state, now)) };
}

export function unreadOperatorReplies(storage: Storage, after: number): number {
  return Number(storage.db.prepare("SELECT COUNT(*) AS count FROM events WHERE type='app.operator.reply' AND seq > ?").get(after)?.count ?? 0);
}

export function operatorDialogue(storage: Storage) {
  const cursor = Number(storage.db.prepare('SELECT COALESCE(MAX(seq),0) AS cursor FROM events').get()?.cursor ?? 0);
  const rows = events(storage, 'app.operator.message', 'app.operator.read', 'app.operator.reply').filter(({ id, seq }) => {
    const event = seq <= cursor ? storage.readEvent(id) : undefined;
    return event && storage.memory.canDiscloseEvent(event);
  });
  const receipts = new Map<string, Receipt>();
  const answered = new Set<string>();
  const indexes = new Map<string, number | null>();
  function index(runId: string) {
    if (!indexes.has(runId)) indexes.set(runId, episodeIndex(storage, runId));
    return indexes.get(runId) ?? null;
  }
  for (const row of rows) {
    if (row.type === 'app.operator.read') {
      const receipt = row.payload as unknown as Receipt;
      for (const id of receipt.messageIds) if (!receipts.has(id)) receipts.set(id, receipt);
    } else if (row.type === 'app.operator.reply') {
      const { inReplyTo } = row.payload as unknown as OperatorReply;
      if (inReplyTo) answered.add(inReplyTo);
    }
  }
  const entries = rows.flatMap((row): (
    { kind: 'message'; seq: number; message: OperatorMessage; readIn: { runId: string; index: number | null } | null; replied: boolean } |
    { kind: 'reply'; seq: number; at: number; reply: OperatorReply; index: number | null })[] => {
    if (row.type === 'app.operator.reply') {
      const reply = row.payload as unknown as OperatorReply;
      return [{ kind: 'reply', seq: row.seq, at: row.at, reply, index: index(reply.runId) }];
    }
    if (row.type !== 'app.operator.message') return [];
    const message = row.payload as unknown as OperatorMessage;
    const read = receipts.get(message.messageId);
    return [{ kind: 'message', seq: row.seq, message, readIn: read ? { runId: read.runId, index: index(read.runId) } : null,
      replied: answered.has(message.messageId) }];
  });
  return { cursor, entries };
}
