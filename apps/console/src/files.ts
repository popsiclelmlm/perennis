import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, matchesGlob, relative } from 'node:path';
import { root } from '../../agent/src/config.ts';
import { HttpError } from './http.ts';

export function writableFile(path: string, base: string) {
  const current = lstatSync(path);
  if (!current.isFile() || current.nlink !== 1 || current.isSymbolicLink()) return false;
  const actual = realpathSync(path);
  const protectedPaths = JSON.parse(readFileSync(join(root, 'config/agent/protected-paths.json'), 'utf8')) as string[];
  return ![path, actual].some((target) => [root, base].some((directory) =>
    protectedPaths.some((pattern) => matchesGlob(relative(directory, target), pattern))));
}

export function replaceWithBackup(path: string, text: string, original: string, base: string) {
  if (!writableFile(path, base)) throw new HttpError(403, '这是受保护的文件');
  const version = randomUUID();
  const backup = `${path}.${version}.bak`;
  const temporary = join(dirname(path), `.${version}.tmp`);
  writeFileSync(backup, original, { flag: 'wx', mode: 0o600 });
  try {
    writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
  return backup;
}
