import { relativeProposalPath as relativeFile } from '@perennis/agent';
export { relativeProposalPath as relativeFile } from '@perennis/agent';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { toolError } from './errors.ts';

export const maxTextBytes = 65_536;
export class ScopedFiles {
  readonly root: string;

  constructor(root: string, { create = true } = {}) {
    if (create) mkdirSync(root, { recursive: true, mode: 0o700 });
    if (lstatSync(root).isSymbolicLink()) throw new Error('Workspace root is a symbolic link');
    this.root = realpathSync(root);
  }

  private target(path: string, write = false): string {
    if (!relativeFile(path)) throw toolError('invalid_path', 'Expected a relative workspace file');
    const parts = path.split('/');
    let target = this.root;
    for (const [index, part] of parts.entries()) {
      target = join(target, part);
      const leaf = index === parts.length - 1;
      const stat = lstatSync(target, { throwIfNoEntry: false });
      if (!stat && !write) throw toolError('not_found', 'No such workspace file');
      if (stat && (leaf ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) {
        throw toolError('invalid_path', 'Invalid workspace file or directory');
      }
      if (!stat && !leaf && write) mkdirSync(target, { mode: 0o700 });
    }
    return target;
  }

  /** 列出某个工作目录子目录下的普通文件（相对路径，递归，最多 200 个）；目录不存在时返回空列表 */
  list(directory: string): string[] {
    const base = join(this.root, directory);
    const stat = lstatSync(base, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) return [];
    const found: string[] = [];
    const walk = (dir: string, prefix: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (found.length >= 200 || entry.name.startsWith('.')) continue;
        if (entry.isDirectory()) walk(join(dir, entry.name), `${prefix}${entry.name}/`);
        else if (entry.isFile()) found.push(`${prefix}${entry.name}`);
      }
    };
    walk(base, '');
    return found;
  }

  read(path: string): string {
    const fd = openSync(this.target(path), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) throw toolError('invalid_path', 'Invalid workspace file');
      if (stat.size > maxTextBytes) throw toolError('too_large', 'Workspace file exceeds the size limit');
      return readFileSync(fd, 'utf8');
    } finally { closeSync(fd); }
  }

  write(path: string, text: string): void {
    if (Buffer.byteLength(text) > maxTextBytes) throw toolError('too_large', 'Text exceeds the workspace file limit');
    const target = this.target(path, true);
    const temporary = join(dirname(target), `.${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' });
      renameSync(temporary, target);
    } finally { rmSync(temporary, { force: true }); }
  }
}
