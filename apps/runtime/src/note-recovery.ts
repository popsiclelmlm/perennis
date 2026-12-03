import { closeSync, constants, lstatSync, openSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { newEvent } from '@perennis/protocol';
import type { JsonValue } from '@perennis/protocol';
import type { Storage } from '@perennis/storage';
import { maxNoteBytes, notePathPattern, sha256 } from './notes.ts';
import type { NotesWorkspace } from './notes.ts';

/** NotesWorkspace.write 的临时文件：.<slug>.<pid>.tmp */
const temporaryPattern = /^\.[a-z0-9][a-z0-9-]{0,63}\.\d+\.tmp$/;

function readRegular(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size > maxNoteBytes) return undefined;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * 笔记的崩溃恢复。写笔记分两步：先写临时文件再改名（文件系统），再提交绑定与证据（SQLite 事务）。
 * 两步之间被 kill -9 时会留下磁盘上的残留，这里在运行时取得租约之后、开始认知之前清理一次：
 * - 改名前崩溃：临时文件从未生效，删除；
 * - 改名后、提交前崩溃，扩写已有笔记：文件与已提交绑定的哈希不符，按绑定里的正文恢复原内容；
 * - 改名后、提交前崩溃，新建笔记：没有绑定也没有审计过的写入，改名为 .<slug>.<哈希前缀>.orphan 隔离，
 *   留给操作者检查，同时不再挡住同一路径的重试（否则 canWrite 永远为假，目标只能失败）。
 * 只能在持有租约时调用：此时没有别的运行时进程在写这个工作区。
 */
export function recoverNotes(storage: Storage, notes: NotesWorkspace, now: number): void {
  const dir = join(notes.root, 'notes');
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  const owner = storage.readRuntime()?.identity_id;
  const record = (detail: Record<string, JsonValue>) => storage.append(newEvent('notes.recovered', 'notes', now, detail));
  const audited = storage.db.prepare(`
    SELECT 1 FROM events WHERE type = 'action.completed' AND json_extract(payload, '$.tool') = 'write_note'
      AND json_extract(payload, '$.result.path') = ? AND json_extract(payload, '$.result.sha256') = ? LIMIT 1
  `);
  for (const name of readdirSync(dir).sort()) {
    const file = join(dir, name);
    if (temporaryPattern.test(name)) {
      if (!lstatSync(file).isFile()) continue;
      rmSync(file, { force: true });
      record({ file: name, action: 'temporary_removed' });
      continue;
    }
    const path = `notes/${name}`;
    if (!owner || !notePathPattern.test(path)) continue;
    const content = readRegular(file);
    if (content === undefined) continue;
    const digest = sha256(content);
    const binding = storage.memory.note(owner, path);
    if (binding?.sha256 === digest) continue;
    if (binding) {
      if (binding.body !== null && storage.memory.canReadNote(owner, binding)) {
        notes.write(path, binding.body);
        record({ path, action: 'restored', discardedSha256: digest });
      } else {
        // 绑定已被删除或撤销授权：未提交的新内容同样不应保留
        rmSync(file, { force: true });
        record({ path, action: 'removed', discardedSha256: digest });
      }
      continue;
    }
    // 旧版本写入、有审计记录但没有绑定的笔记保持原样（attach 会尝试为它补绑定）
    if (audited.get(path, digest)) continue;
    const quarantined = `.${name.slice(0, -'.md'.length)}.${digest.slice(0, 16)}.orphan`;
    renameSync(file, join(dir, quarantined));
    record({ path, action: 'quarantined', file: quarantined, sha256: digest });
  }
}
