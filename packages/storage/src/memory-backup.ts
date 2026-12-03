import { createHash } from 'node:crypto';
import { closeSync, createReadStream, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync,
  rmSync, statSync, writeFileSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { backupManifestSchema } from '@perennis/protocol';
import type { BackupManifest } from '@perennis/protocol';
import { checkArchiveDirectory, fileForSegment, segmentName, syncDirectory } from './archive-files.ts';
import { verifyGovernanceJournal } from './governance.ts';
import { Storage } from './index.ts';

const databaseName = 'runtime.sqlite';
const manifestName = 'backup-manifest.json';
type BackupFile = BackupManifest['files'][number];

/** 暂存目录里记录所属进程的文件；改名生效之前删除 */
const stagingOwner = '.perennis-staging-pid';

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * 备份和恢复先写到同级的暂存目录，完成后再改名。进程在暂存期间被 kill -9 时，暂存目录里是一份
 * 完整或部分的数据副本，其中可能有之后被删除（tombstone）的内容，治理与压缩都看不到它。
 * 因此每个暂存目录登记所属进程，下次写同一目标时清理所属进程已经不存在的暂存目录。
 */
function temporaryDirectory(output: string): string {
  const parent = dirname(output);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const prefix = `.${basename(output)}-`;
  for (const name of readdirSync(parent)) {
    // mkdtemp 追加 6 个字符
    if (!name.startsWith(prefix) || name.length !== prefix.length + 6) continue;
    const candidate = join(parent, name);
    if (!lstatSync(candidate).isDirectory()) continue;
    let pid: number;
    try {
      pid = Number(readFileSync(join(candidate, stagingOwner), 'utf8').trim());
    } catch {
      // 没有登记的目录（旧版本留下或别的程序创建）不知道归属，保持原样
      continue;
    }
    if (Number.isSafeInteger(pid) && pid > 0 && !processAlive(pid)) rmSync(candidate, { recursive: true, force: true });
  }
  const staged = mkdtempSync(join(parent, prefix));
  writeFileSync(join(staged, stagingOwner), String(process.pid), { flag: 'wx', mode: 0o600 });
  return staged;
}

/** 暂存目录就要改名为正式输出：去掉所属进程登记，输出里不留下内部文件 */
function releaseStaging(staged: string): void {
  rmSync(join(staged, stagingOwner), { force: true });
}

function durableFile(path: string): void {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

async function describe(root: string, relativePath: string, kind: BackupFile['kind'], generation: string): Promise<BackupFile> {
  const path = join(root, relativePath);
  const stat = lstatSync(path);
  if (!stat.isFile()) throw new Error(`Backup entry is not a regular file: ${relativePath}`);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { kind, relativePath, generation, bytes: stat.size, sha256: hash.digest('hex') };
}

function currentSeq(storage: Storage): string {
  return String(storage.db.prepare('SELECT CAST(COALESCE(MAX(seq),0) AS TEXT) AS seq FROM events').get()!.seq);
}

export async function backupMemory(source: Storage, destination: string, hooks: { afterSnapshot?(): void | Promise<void> } = {}): Promise<void> {
  if (source.path === ':memory:') throw new Error('Managed backups require an on-disk Catalog');
  const output = resolve(destination);
  if (lstatSync(output, { throwIfNoEntry: false })) throw Object.assign(new Error(`Backup already exists: ${output}`), { code: 'EEXIST' });
  const staged = temporaryDirectory(output);
  let writer: Storage | undefined;
  let reader: Storage | undefined;
  let release: (() => void) | undefined;
  try {
    writer = new Storage(source.path);
    reader = new Storage(source.path, { readOnly: true });
    const copy = reader;
    const manifest = writer.transaction(() => {
      const catalog = writer!;
      const identity = catalog.memory.governance.identity();
      if (!identity) throw new Error('No archive identity to back up');
      catalog.memory.seal();
      copy.db.exec('BEGIN');
      const cutCommitSeq = currentSeq(copy);
      const segments = copy.memory.segments(true);
      release = catalog.memory.pinSegments(segments.map(({ id }) => id));
      return { archiveId: identity.archive_id, cutCommitSeq, deletionWatermark: catalog.memory.governance.watermark(), segments };
    });
    await hooks.afterSnapshot?.();
    await copy.backupSqliteTo(join(staged, databaseName));
    copy.db.exec('COMMIT');
    const saved = new Storage(join(staged, databaseName));
    try {
      saved.transaction(() => saved.db.exec(`
        DELETE FROM archive_pins;
        DELETE FROM archive_segments WHERE id NOT IN (SELECT segment_id FROM event_catalog WHERE segment_id IS NOT NULL);
        UPDATE archive_segments SET sealed=1;
      `));
    } finally { saved.close(); }
    const files = [await describe(staged, databaseName, 'catalog', 'sqlite')];
    if (manifest.segments.length) {
      checkArchiveDirectory(writer.memory.root);
      const segmentDir = join(staged, `${databaseName}.archive`);
      mkdirSync(segmentDir, { mode: 0o700 });
      for (const segment of manifest.segments) {
        const name = `${databaseName}.archive/${segment.id}.seg`;
        const outputPath = join(staged, name);
        await copyFile(fileForSegment(writer.memory.root, segment.id), outputPath);
        durableFile(outputPath);
        const file = await describe(staged, name, 'segment', segment.id);
        if (file.bytes !== segment.bytes) throw new Error(`Backup segment has wrong length: ${segment.id}`);
        files.push(file);
      }
      syncDirectory(segmentDir);
    }
    const data: BackupManifest = {
      formatVersion: 1, archiveId: manifest.archiveId, cutCommitSeq: manifest.cutCommitSeq,
      deletionWatermark: manifest.deletionWatermark, files, indexManifestRefs: ['fts5:unicode61-han-v1'],
    };
    durableFile(join(staged, databaseName));
    writeFileSync(join(staged, manifestName), `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    durableFile(join(staged, manifestName));
    releaseStaging(staged);
    syncDirectory(staged);
    // Directory rename only succeeds for an absent or empty destination. Existing files are never overwritten.
    if (lstatSync(output, { throwIfNoEntry: false })) throw new Error(`Backup already exists: ${output}`);
    renameSync(staged, output);
    syncDirectory(dirname(output));
  } finally {
    try {
      reader?.close();
      release?.();
    } finally {
      writer?.close();
      rmSync(staged, { recursive: true, force: true });
    }
  }
}

export async function restoreMemory(inputPath: string, outputPath: string, governancePath?: string):
  Promise<{ database: string; workspace: string }> {
  const input = resolve(inputPath);
  const output = resolve(outputPath);
  const existing = lstatSync(output, { throwIfNoEntry: false });
  if (existing && (!existing.isDirectory() || readdirSync(output).length)) throw new Error('Restore output must be an empty directory');
  const staged = temporaryDirectory(output);
  const database = join(staged, databaseName);
  const workspace = join(staged, 'workspace');
  let restored: Storage | undefined;
  try {
    let manifest: BackupManifest | undefined;
    if (lstatSync(input).isDirectory()) {
      manifest = backupManifestSchema.parse(JSON.parse(readFileSync(join(input, manifestName), 'utf8')));
      if (!governancePath) throw new Error('Restore requires the independent --governance journal');
      const journalPath = resolve(governancePath);
      if (!statSync(journalPath, { throwIfNoEntry: false })?.isFile()) throw new Error('Governance journal is unavailable');
      const journal = new DatabaseSync(journalPath, { readOnly: true, timeout: 2_000 });
      try { verifyGovernanceJournal(journal, manifest.archiveId, manifest.deletionWatermark); } finally { journal.close(); }
      for (const entry of manifest.files) {
        if (entry.kind === 'catalog' ? entry.relativePath !== databaseName :
          entry.kind !== 'segment' || entry.relativePath !== `${databaseName}.archive/${entry.generation}.seg` ||
          !segmentName.test(`${entry.generation}.seg`)) throw new Error('Unsupported backup file layout');
        const source = join(input, entry.relativePath);
        if (!lstatSync(dirname(source)).isDirectory() || !lstatSync(source).isFile()) {
          throw new Error(`Invalid backup file: ${entry.relativePath}`);
        }
        const target = join(staged, entry.relativePath);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        await copyFile(source, target);
        const actual = await describe(staged, entry.relativePath, entry.kind, entry.generation);
        if (actual.bytes !== entry.bytes || actual.sha256 !== entry.sha256) throw new Error(`Backup checksum mismatch: ${entry.relativePath}`);
        durableFile(target);
      }
    } else {
      // SQLite Backup API reads a consistent image even when the legacy file has an active WAL.
      const legacy = new Storage(input, { readOnly: true });
      try {
        if (legacy.memory.governance.identity() || (legacy.memory.supported && legacy.memory.segments().length)) {
          throw new Error('A standalone SQLite file cannot restore an external archive');
        }
        await legacy.backupSqliteTo(database);
      } finally { legacy.close(); }
    }
    restored = new Storage(database);
    if (restored.db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' ||
        restored.db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Catalog integrity check failed');
    restored.memory.verifyEvidence();
    if (manifest) {
      const identity = restored.memory.governance.identity();
      if (identity?.archive_id !== manifest.archiveId || currentSeq(restored) !== manifest.cutCommitSeq) {
        throw new Error('Backup Catalog identity or commit watermark mismatch');
      }
      const segments = restored.memory.segments();
      if (segments.length !== manifest.files.length - 1 || segments.some((segment) =>
        !manifest!.files.some((entry) => entry.kind === 'segment' && entry.generation === segment.id && entry.bytes === segment.bytes))) {
        throw new Error('Backup does not include every Catalog segment');
      }
      restored.transaction(() => {
        restored!.db.prepare('UPDATE archive_config SET governance_path=?').run(resolve(governancePath!));
        restored!.db.exec('DELETE FROM archive_pins; UPDATE archive_segments SET sealed=1');
      });
      // Retain a live pointer to the verified authority so changes made during and after restore remain enforced.
      const watermark = restored.memory.governance.watermark();
      restored.db.prepare('UPDATE archive_config SET governance_floor=?').run(BigInt(watermark));
      restored.memory.compact();
    }
    restored.transaction(() => restored!.db.exec(`
      UPDATE runtime_state SET session_id=NULL,session_expires_at=NULL;
      UPDATE cognition_work SET attempt_session_id=NULL;
    `));
    const owner = restored.readRuntime()?.identity_id;
    mkdirSync(join(workspace, 'notes'), { recursive: true, mode: 0o700 });
    if (owner) {
      for (const note of restored.memory.notes(owner)) {
        if (/^notes\/[a-z0-9][a-z0-9-]{0,63}\.md$/.test(note.path) && restored.memory.canReadNote(owner, note)) {
          writeFileSync(join(workspace, note.path), note.body!, { flag: 'wx', mode: 0o600 });
          durableFile(join(workspace, note.path));
        }
      }
      restored.db.exec('DELETE FROM note_workspaces');
      restored.db.prepare('INSERT INTO note_workspaces VALUES (?,?)').run(owner, join(output, 'workspace'));
    }
    restored.close();
    restored = undefined;
    durableFile(database);
    if (statSync(`${database}.archive`, { throwIfNoEntry: false })) syncDirectory(`${database}.archive`);
    syncDirectory(join(workspace, 'notes'));
    syncDirectory(workspace);
    releaseStaging(staged);
    syncDirectory(staged);
    renameSync(staged, output);
    syncDirectory(dirname(output));
    return { database: join(output, databaseName), workspace: join(output, 'workspace') };
  } finally {
    restored?.close();
    rmSync(staged, { recursive: true, force: true });
  }
}
