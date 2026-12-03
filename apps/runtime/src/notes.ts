import { createHash } from 'node:crypto';
import {
  closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync,
  rmSync, writeSync,
} from 'node:fs';
import { join } from 'node:path';
import type { JsonValue } from '@perennis/protocol';
import type { Storage } from '@perennis/storage';

/** 笔记只能位于工作区 notes/ 目录下，文件名为小写短横线命名 */
export const notePathPattern = /^notes\/[a-z0-9][a-z0-9-]{0,63}\.md$/;
export const maxNoteBytes = 32 * 1024;
const quoteMin = 20;
const quoteMax = 300;
const footnotePattern = /^\[\^([A-Za-z0-9_-]{1,20})\]:\s*snap:([0-9a-f]{16,64})\s+"(.+)"\s*$/;
const referencePattern = /\[\^([A-Za-z0-9_-]{1,20})\](?!:)/g;

export class NoteRejectedError extends Error {
  readonly code = 'note_rejected';
  readonly reasons: string[];

  constructor(reasons: string[]) {
    super(`The note was not written: ${reasons.join(', ')}`);
    this.reasons = reasons;
  }
}

export class NoteUnavailableError extends Error {
  readonly code = 'unavailable';

  constructor() {
    super('The notes workspace is unavailable');
  }
}

export interface SnapshotLookup {
  /** 按哈希前缀查找快照，最多返回两条以判断是否有歧义 */
  (prefix: string): { sha256: string; content: string; eventId?: string }[];
}

export interface NoteVerification {
  passed: boolean;
  /** 未通过的原因代码，例如 quote_not_found:[^2] */
  reasons: string[];
  sourceEventIds: string[];
  evidence: { path: string; sha256: string; previousSha256: string | null; citations: string[]; newCitations: number };
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 引文与快照比较前的规范化：NFKC、统一引号、折叠空白 */
export function normalizeText(text: string): string {
  return text.normalize('NFKC').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();
}

function slug(path: string): string {
  return path.slice('notes/'.length, -'.md'.length);
}

/** 粗略提取笔记引用过的快照（用于计算新增引用），解析失败的部分忽略 */
function citedSnapshots(content: string, lookup: SnapshotLookup): Set<string> {
  const cited = new Set<string>();
  for (const line of content.split('\n')) {
    const match = footnotePattern.exec(line.trim());
    if (!match) continue;
    const found = lookup(match[2]);
    if (found.length === 1) cited.add(found[0].sha256);
  }
  return cited;
}

/**
 * 校验器 note_citations_valid：笔记的每条结论都要有脚注，脚注引用的快照必须存在，
 * 引文必须真实出现在快照正文中，并且这次写入至少新增一个此前未被引用的快照。
 */
export function verifyNote(path: string, content: string, previous: string | undefined, lookup: SnapshotLookup): NoteVerification {
  const reasons: string[] = [];
  const shaNew = sha256(content);
  const citations = new Set<string>();
  const sourceEventIds = new Set<string>();
  if (!notePathPattern.test(path)) reasons.push('path_invalid');
  if (Buffer.byteLength(content, 'utf8') > maxNoteBytes) reasons.push('note_too_large');
  if (previous !== undefined && previous === content) reasons.push('note_unchanged');

  const front = /^---\n([\s\S]*?)\n---\n/.exec(content);
  let body = content;
  if (!front) reasons.push('front_matter_missing');
  else {
    body = content.slice(front[0].length);
    const fields = new Map(front[1].split('\n').map((line) => {
      const index = line.indexOf(':');
      return [line.slice(0, index).trim(), line.slice(index + 1).trim()] as const;
    }));
    if (notePathPattern.test(path) && fields.get('id') !== slug(path)) reasons.push('front_matter_id_mismatch');
    const title = fields.get('title') ?? '';
    if (!title || title.length > 160) reasons.push('title_missing');
  }

  const definitions = new Map<string, { prefix: string; quote: string }>();
  const blocks: string[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) blocks.push(paragraph.join(' '));
    paragraph = [];
  };
  for (const raw of body.split('\n')) {
    const line = raw.trim();
    if (!line) {
      flush();
      continue;
    }
    if (line.startsWith('[^') && /^\[\^[^\]]*\]:/.test(line)) {
      flush();
      const match = footnotePattern.exec(line);
      if (!match) reasons.push('footnote_malformed');
      else if (definitions.has(match[1])) reasons.push(`footnote_duplicate:[^${match[1]}]`);
      else definitions.set(match[1], { prefix: match[2], quote: match[3] });
      continue;
    }
    if (line.startsWith('#')) {
      flush();
      continue;
    }
    if (/^[-*] /.test(line)) {
      flush();
      blocks.push(line);
      continue;
    }
    paragraph.push(line);
  }
  flush();

  if (!blocks.length) reasons.push('no_claims');
  const referenced = new Set<string>();
  for (const block of blocks) {
    const labels = [...block.matchAll(referencePattern)].map((match) => match[1]);
    if (!labels.length) reasons.push('claim_without_citation');
    for (const label of labels) {
      referenced.add(label);
      if (!definitions.has(label)) reasons.push(`footnote_undefined:[^${label}]`);
    }
  }
  for (const [label, definition] of definitions) {
    if (!referenced.has(label)) reasons.push(`footnote_unused:[^${label}]`);
    const quote = normalizeText(definition.quote);
    if (quote.length < quoteMin || quote.length > quoteMax) reasons.push(`quote_length:[^${label}]`);
    const found = lookup(definition.prefix);
    if (!found.length) {
      reasons.push(`snapshot_unknown:[^${label}]`);
      continue;
    }
    if (found.length > 1) {
      reasons.push(`snapshot_ambiguous:[^${label}]`);
      continue;
    }
    citations.add(found[0].sha256);
    if (found[0].eventId) sourceEventIds.add(found[0].eventId);
    if (!normalizeText(found[0].content).includes(quote)) reasons.push(`quote_not_found:[^${label}]`);
  }

  const before = previous === undefined ? new Set<string>() : citedSnapshots(previous, lookup);
  const newCitations = [...citations].filter((hash) => !before.has(hash)).length;
  if (!reasons.length && newCitations < 1) reasons.push('no_new_citations');
  return {
    passed: reasons.length === 0,
    reasons: [...new Set(reasons)],
    sourceEventIds: [...sourceEventIds].sort(),
    evidence: {
      path, sha256: shaNew, previousSha256: previous === undefined ? null : sha256(previous),
      citations: [...citations].sort(), newCitations,
    },
  };
}

/**
 * 工作区里的 notes/ 目录。只允许普通文件，拒绝符号链接和硬链接；写入先写临时文件再改名。
 */
export class NotesWorkspace {
  readonly root: string;
  private readonly dir: string;
  private storage?: Storage;

  constructor(root: string) {
    mkdirSync(join(root, 'notes'), { recursive: true, mode: 0o700 });
    this.root = realpathSync(root);
    this.dir = join(this.root, 'notes');
    this.checkDirectory();
  }

  private checkDirectory(): void {
    const stat = lstatSync(this.dir, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || realpathSync(this.dir) !== this.dir) throw new NoteUnavailableError();
  }

  private absolute(path: string): string {
    if (!notePathPattern.test(path)) throw new NoteRejectedError(['path_invalid']);
    this.checkDirectory();
    return join(this.root, path);
  }

  attach(storage: Storage): void {
    if (this.storage === storage) return;
    this.storage = storage;
    const owner = storage.readRuntime()?.identity_id;
    if (!owner) return;
    storage.db.prepare('INSERT OR IGNORE INTO note_workspaces VALUES (?,?)').run(owner, this.root);
    // Existing files need an audited content hash and unambiguous original observations.
    const rows = storage.db.prepare(`
      SELECT e.seq,json_extract(e.payload,'$.result.path') AS path,
        json_extract(e.payload,'$.result.sha256') AS sha256,o.id AS observation
      FROM events e LEFT JOIN goals g ON g.evidence_event_id=e.id LEFT JOIN events o ON o.seq=g.observation_seq
      WHERE e.type='action.completed' AND json_extract(e.payload,'$.tool') IN ('write_note','update_note')
      ORDER BY e.seq DESC
    `).all();
    for (const row of rows) {
      if (typeof row.path !== 'string' || !notePathPattern.test(row.path) || storage.memory.note(owner, row.path)) continue;
      let content: string | undefined;
      try { content = this.readFile(row.path); } catch (error) {
        if (!(error instanceof NoteUnavailableError)) throw error;
        continue;
      }
      if (!content || sha256(content) !== row.sha256) continue;
      const verification = verifyNote(row.path, content, undefined, (prefix) =>
        storage.memory.lookupCitation(owner, prefix, typeof row.observation === 'string' ? row.observation : undefined, [], Number(row.seq)));
      if (verification.passed && verification.sourceEventIds.length && storage.memory.allows('note', row.path, owner)) {
        storage.memory.bindNote(owner, row.path, content, verification.sourceEventIds);
      }
    }
  }

  read(path: string): string | undefined {
    if (!this.storage) return this.readFile(path);
    if (!notePathPattern.test(path)) throw new NoteRejectedError(['path_invalid']);
    const owner = this.storage.readRuntime()?.identity_id;
    const note = owner && this.storage.memory.note(owner, path);
    if (!owner || !note || !this.storage.memory.canReadNote(owner, note)) return undefined;
    const content = this.readFile(path);
    return content !== undefined && sha256(content) === note.sha256 && this.storage.memory.canReadNote(owner, note)
      ? content : undefined;
  }

  canWrite(path: string): boolean {
    if (!this.storage) return true;
    const owner = this.storage.readRuntime()?.identity_id;
    return owner !== undefined && this.storage.memory.allows('note', path, owner) &&
      (this.readFile(path) === undefined ? !this.storage.memory.note(owner, path) : this.read(path) !== undefined);
  }

  purgeDeleted(storage: Storage, owner: string): void {
    const scope = storage.memory.governance.scope(owner);
    for (const note of storage.memory.notes(owner)) {
      if (!scope.isDeleted('note', note.path) && !note.sources.some((id) => scope.isDeleted('event', id))) continue;
      const content = this.readFile(note.path);
      if (content !== undefined && sha256(content) === note.sha256) rmSync(this.absolute(note.path), { force: true });
    }
  }

  private readFile(path: string): string | undefined {
    const absolute = this.absolute(path);
    const stat = lstatSync(absolute, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxNoteBytes) throw new NoteUnavailableError();
    const fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      return readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
  }

  list(): { path: string; title: string; content: string }[] {
    this.checkDirectory();
    const notes: { path: string; title: string; content: string }[] = [];
    for (const name of readdirSync(this.dir).sort()) {
      const path = `notes/${name}`;
      if (!notePathPattern.test(path)) continue;
      try {
        const content = this.read(path);
        if (content === undefined) continue;
        const title = /^title:\s*(.+)$/m.exec(content)?.[1]?.trim() ?? name;
        notes.push({ path, title, content });
      } catch (error) {
        if (!(error instanceof NoteUnavailableError)) throw error;
      }
    }
    return notes;
  }

  /** 关键词检索：按词项出现次数打分，标题命中加权 */
  search(query: string, limit = 5): JsonValue[] {
    const terms = normalizeText(query).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((term) => term.length > 1);
    if (!terms.length) return [];
    return this.list().map((note) => {
      const title = note.title.toLowerCase();
      const text = note.content.toLowerCase();
      const score = terms.reduce((sum, term) => sum + (title.includes(term) ? 3 : 0) + text.split(term).length - 1, 0);
      const at = Math.max(0, text.indexOf(terms.find((term) => text.includes(term)) ?? ''));
      return { path: note.path, title: note.title, score, snippet: note.content.slice(Math.max(0, at - 80), at + 160) };
    }).filter((note) => note.score > 0).sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, limit);
  }

  write(path: string, content: string): void {
    const absolute = this.absolute(path);
    const existing = lstatSync(absolute, { throwIfNoEntry: false });
    if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new NoteUnavailableError();
    const temporary = join(this.dir, `.${slug(path)}.${process.pid}.tmp`);
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      writeSync(fd, content);
      fsyncSync(fd);
    } catch (error) {
      closeSync(fd);
      rmSync(temporary, { force: true });
      throw error;
    }
    closeSync(fd);
    renameSync(temporary, absolute);
  }
}
