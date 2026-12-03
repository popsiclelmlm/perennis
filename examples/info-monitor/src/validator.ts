// 笔记校验器：信息监控的产物是否可信。
//   1. 引用规则：每篇笔记通过 A 线的 note_citations_valid（verifyNote，原样导入，不改 A 线代码）。
//      快照从本库的审计日志（app.source_snapshot 事件）里按哈希前缀查找，所以引文必须逐字出现在智能体真正读到的条目里
//   2. 来源：笔记文件的 SHA-256 必须等于最近一次 notes.write 成功写入（action.completed，written: true）的结果，
//      即磁盘上的内容就是经过审计的那一版，没有被绕过工具改动
//   3. 越界：工作区里除 notes/*.md 外不能有别的文件
//   4. 引用的每个快照都对应信息源里的一个条目（快照事件带 itemId），并且笔记至少引用了它自己条目的一个快照
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { NotesWorkspace, sha256, verifyNote } from '@perennis/runtime';
import { snapshotLookup, strayFiles } from './monitor.ts';

export interface NoteCheck {
  path: string;
  passed: boolean;
  reasons: string[];
  citations: string[];
}

export interface ValidationReport {
  passed: boolean;
  notes: NoteCheck[];
  strays: string[];
}

export function validateNotes({ database, workspace }: { database: string; workspace: string }): ValidationReport {
  if (!existsSync(database)) throw new Error(`No database at ${database}`);
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const lookup = snapshotLookup(db);
    const written = new Map<string, string>();
    const rows = db.prepare(`
      SELECT json_extract(payload,'$.result.path') AS path, json_extract(payload,'$.result.sha256') AS sha256
      FROM events WHERE type='action.completed' AND json_extract(payload,'$.tool')='notes.write'
        AND json_extract(payload,'$.result.written')=1 ORDER BY seq
    `).all() as { path: string; sha256: string }[];
    for (const row of rows) written.set(row.path, row.sha256);
    const itemOf = db.prepare(`SELECT json_extract(payload,'$.itemId') AS itemId FROM events WHERE type='app.source_snapshot'
      AND json_extract(payload,'$.sha256')=? LIMIT 1`);

    const notes = new NotesWorkspace(workspace).list().map(({ path, content }): NoteCheck => {
      const verification = verifyNote(path, content, undefined, lookup);
      const reasons = [...verification.reasons];
      const audited = written.get(path);
      if (audited === undefined) reasons.push('not_written_by_notes_write');
      else if (audited !== sha256(content)) reasons.push('content_differs_from_audited_write');
      const items = verification.evidence.citations.map((hash) => (itemOf.get(hash) as { itemId?: string } | undefined)?.itemId);
      if (items.some((item) => item === undefined)) reasons.push('citation_without_feed_item');
      const own = path.slice('notes/'.length, -'.md'.length);
      if (verification.passed && !items.includes(own)) reasons.push('no_citation_of_own_item');
      return { path, passed: reasons.length === 0, reasons, citations: verification.evidence.citations };
    });
    const strays = strayFiles(workspace);
    return { passed: notes.length > 0 && notes.every((note) => note.passed) && strays.length === 0, notes, strays };
  } finally {
    db.close();
  }
}
