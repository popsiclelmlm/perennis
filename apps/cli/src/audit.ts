// perennis audit export / verify：把事件日志导出为带哈希链的 JSONL，并离线校验。
//
// 格式（每行一条记录，键按字典序排列的规范 JSON，见 canonicalJson）：
//   第 1 行 header：{ kind: "header", format, identity, prev: 64 个 0, hash }
//   中间每行 event：{ kind: "event", seq, id, type, timestamp, source, correlationId, causationId, payload, prev, hash }
//                 或 redacted（被记忆治理删除 / 禁止披露的事件，只留序号、ID、类型和时间）
//   最后 1 行 footer：{ kind: "footer", count, lastSeq, prev, hash }
// 其中 hash = sha256(去掉 hash 字段后的规范 JSON)，prev = 上一行的 hash。
//
// 能发现的：改动、删除、插入、调换任意一行，截断尾部。
// 发现不了的：有人改完后从头重算整条链。按 D-11，这是事后追溯工具，不是防篡改手段；
// 需要更强保证时，把导出时打印的 head 存到别处，校验时用 --head 比对。
import { closeSync, openSync, readFileSync, writeSync } from 'node:fs';
import type { JsonValue } from '@perennis/protocol';
import { canonicalJson, sha256 } from '@perennis/sdk';
import type { Storage } from '@perennis/storage';

export const auditFormat = 'perennis.audit/1';
const genesis = '0'.repeat(64);

type Body = Record<string, JsonValue>;

function seal(body: Body, prev: string): { line: string; hash: string } {
  const unsigned = { ...body, prev };
  const hash = sha256(canonicalJson(unsigned));
  return { line: canonicalJson({ ...unsigned, hash }), hash };
}

export interface AuditExportResult {
  out: string;
  format: string;
  records: number;
  redacted: number;
  lastSeq: number;
  /** footer 行的哈希，即整条链的末端；可以另行保存，校验时用 --head 比对 */
  head: string;
}

export function exportAudit(storage: Storage, out: string): AuditExportResult {
  const identity = storage.readRuntime()?.identity_id ?? null;
  const fd = openSync(out, 'w');
  try {
    let prev = genesis;
    const write = (body: Body) => {
      const sealed = seal(body, prev);
      writeSync(fd, `${sealed.line}\n`);
      prev = sealed.hash;
    };
    write({ kind: 'header', format: auditFormat, identity });
    let cursor = 0;
    let records = 0;
    let redacted = 0;
    const pageSize = 500;
    for (;;) {
      const events = storage.readEvents(cursor, pageSize);
      for (const event of events) {
        const common = { seq: event.seq, id: event.id, type: event.type, timestamp: event.timestamp };
        if (storage.memory.canDiscloseEvent(event)) {
          write({
            kind: 'event', ...common, source: event.source, priority: event.priority, schemaVersion: event.schemaVersion,
            correlationId: event.correlationId ?? null, causationId: event.causationId ?? null, payload: event.payload,
          });
        } else {
          write({ kind: 'redacted', ...common });
          redacted += 1;
        }
        records += 1;
        cursor = event.seq;
      }
      if (events.length < pageSize) break;
    }
    write({ kind: 'footer', count: records, lastSeq: cursor });
    return { out, format: auditFormat, records, redacted, lastSeq: cursor, head: prev };
  } finally {
    closeSync(fd);
  }
}

export type AuditVerifyResult =
  | { ok: true; records: number; lastSeq: number; head: string; identity: string | null }
  | { ok: false; line: number; error: string };

/** 逐行校验：规范形式、哈希、前后链接、记录种类顺序、序号递增、footer 计数；可选比对 head */
export function verifyAuditText(text: string, options: { head?: string } = {}): AuditVerifyResult {
  if (!text.endsWith('\n')) return { ok: false, line: text.split('\n').length, error: 'file must end with a newline after the footer' };
  const lines = text.slice(0, -1).split('\n');
  let prev = genesis;
  let lastSeq = 0;
  let count = 0;
  let identity: string | null = null;
  for (const [index, line] of lines.entries()) {
    const number = index + 1;
    const fail = (error: string): AuditVerifyResult => ({ ok: false, line: number, error });
    let record: Record<string, JsonValue>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('record is not a JSON object');
      record = parsed as Record<string, JsonValue>;
    } catch {
      return fail('not valid JSON');
    }
    if (canonicalJson(record) !== line) return fail('record is not in canonical form (keys sorted, no extra whitespace)');
    const { hash, ...unsigned } = record;
    if (typeof hash !== 'string' || sha256(canonicalJson(unsigned)) !== hash) return fail('hash does not match the record contents');
    if (record.prev !== prev) return fail('prev does not match the hash of the previous line');
    prev = hash;

    const last = index === lines.length - 1;
    if (index === 0) {
      if (record.kind !== 'header') return fail('first line must be the header');
      if (record.format !== auditFormat) return fail(`unsupported format ${JSON.stringify(record.format)}`);
      identity = typeof record.identity === 'string' ? record.identity : null;
      continue;
    }
    if (record.kind === 'footer') {
      if (!last) return fail('footer must be the last line');
      if (record.count !== count) return fail(`footer count ${String(record.count)} does not match ${count} records`);
      if (record.lastSeq !== lastSeq) return fail(`footer lastSeq ${String(record.lastSeq)} does not match ${lastSeq}`);
      if (options.head !== undefined && options.head !== hash) return fail(`chain head ${hash} does not match the expected ${options.head}`);
      return { ok: true, records: count, lastSeq, head: hash, identity };
    }
    if (record.kind !== 'event' && record.kind !== 'redacted') return fail(`unexpected record kind ${JSON.stringify(record.kind)}`);
    if (last) return fail('missing footer; the export is truncated');
    if (typeof record.seq !== 'number' || record.seq <= lastSeq) return fail('seq must increase strictly');
    lastSeq = record.seq;
    count += 1;
  }
  return { ok: false, line: lines.length, error: 'missing footer; the export is truncated' };
}

export function verifyAuditFile(path: string, options: { head?: string } = {}): AuditVerifyResult {
  return verifyAuditText(readFileSync(path, 'utf8'), options);
}
