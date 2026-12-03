import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { newEvent } from '@perennis/protocol';
import type { JsonValue } from '@perennis/protocol';
import { hasLiveSession } from '@perennis/storage';
import type { Storage } from '@perennis/storage';

export const fileSensorSource = 'file.sensor';
const fileChangeType = 'file.changed';
const maxBytes = 64 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export interface WatchedFiles {
  workspace: string;
  paths: readonly string[];
}

export interface FileChange {
  workspaceId: string;
  path: string;
  sha256: string;
  previousSha256: string;
  bytes: number;
}

export class FileObservationError extends Error {
  readonly code: 'unavailable' | 'version_mismatch';

  constructor(code: FileObservationError['code']) {
    super(code === 'version_mismatch' ? 'The file no longer matches the observed version' : 'The observed file is unavailable');
    this.code = code;
  }
}

export function asFileChange(value: JsonValue): FileChange | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.type !== fileChangeType ||
      typeof value.workspaceId !== 'string' || typeof value.path !== 'string' || typeof value.sha256 !== 'string' ||
      typeof value.previousSha256 !== 'string' || typeof value.bytes !== 'number') return undefined;
  return { workspaceId: value.workspaceId, path: value.path, sha256: value.sha256,
    previousSha256: value.previousSha256, bytes: value.bytes };
}

function digest(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

function sameIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function sameVersion(left: BigIntStats, right: BigIntStats): boolean {
  return sameIdentity(left, right) && left.size === right.size && left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs && left.nlink === right.nlink;
}

export class WorkspaceFileSensor {
  private readonly storage: Storage;
  private readonly root: string;
  private readonly rootIdentity: BigIntStats;
  private readonly workspaceId: string;
  private readonly paths: ReadonlySet<string>;

  constructor(storage: Storage, { workspace, paths }: WatchedFiles) {
    for (const path of paths) {
      if (isAbsolute(path) || path.includes('\\') || path.includes('\0') ||
          path.split('/').some((segment) => !segment || segment === '.' || segment === '..')) {
        throw new Error('Watched files must be workspace-relative file paths without traversal');
      }
    }
    this.storage = storage;
    this.root = realpathSync(workspace);
    this.rootIdentity = lstatSync(this.root, { bigint: true });
    if (!this.rootIdentity.isDirectory()) throw new Error('The file sensor workspace must be a directory');
    this.workspaceId = digest(`${this.root}\0${this.rootIdentity.dev}:${this.rootIdentity.ino}`);
    this.paths = new Set(paths);
  }

  allows(change: FileChange): boolean {
    return change.workspaceId === this.workspaceId && this.paths.has(change.path);
  }

  readVerified(change: FileChange) {
    if (!this.allows(change)) throw new FileObservationError('unavailable');
    const current = this.snapshot(change.path);
    if (current.sha256 !== change.sha256 || current.bytes !== change.bytes) {
      throw new FileObservationError('version_mismatch');
    }
    return { path: change.path, ...current };
  }

  scan(sessionId: string, now: () => number): void {
    if (!this.canScan(sessionId, now())) return;
    const prior = this.storage.db.prepare('SELECT sha256 FROM file_sensor_state WHERE workspace_id = ? AND path = ?');
    const save = this.storage.db.prepare(`
      INSERT INTO file_sensor_state (workspace_id, path, sha256) VALUES (?, ?, ?)
      ON CONFLICT(workspace_id, path) DO UPDATE SET sha256 = excluded.sha256
    `);
    for (const path of this.paths) {
      let current;
      try {
        current = this.snapshot(path);
      } catch (error) {
        if (error instanceof FileObservationError) continue;
        throw error;
      }
      if (prior.get(this.workspaceId, path)?.sha256 === current.sha256) continue;
      this.storage.transaction(() => {
        const timestamp = now();
        if (!this.canScan(sessionId, timestamp)) return;
        const previousSha256 = prior.get(this.workspaceId, path)?.sha256;
        if (previousSha256 === current.sha256) return;
        save.run(this.workspaceId, path, current.sha256);
        // The initial read establishes the baseline for this workspace and file.
        if (typeof previousSha256 !== 'string') return;
        const event = newEvent('perception.observed', fileSensorSource, timestamp, {
          type: fileChangeType, workspaceId: this.workspaceId, path,
          previousSha256, sha256: current.sha256, bytes: current.bytes,
        });
        this.storage.append({ ...event, correlationId: event.id });
      });
    }
  }

  private canScan(sessionId: string, now: number): boolean {
    const state = this.storage.readRuntime();
    return state !== undefined && state.session_id === sessionId && state.mode === 'running' && hasLiveSession(state, now);
  }

  private inspect(path: string) {
    const root = lstatSync(this.root, { bigint: true });
    if (!root.isDirectory() || !sameIdentity(this.rootIdentity, root)) throw new FileObservationError('unavailable');
    const segments = path.split('/');
    const leaf = segments.pop()!;
    let absolute = this.root;
    const directories = [root];
    for (const segment of segments) {
      absolute = join(absolute, segment);
      const directory = lstatSync(absolute, { bigint: true });
      if (!directory.isDirectory()) throw new FileObservationError('unavailable');
      directories.push(directory);
    }
    absolute = join(absolute, leaf);
    const file = lstatSync(absolute, { bigint: true });
    if (!file.isFile() || file.nlink !== 1n || file.size > maxBytes || realpathSync(absolute) !== absolute) {
      throw new FileObservationError('unavailable');
    }
    return { absolute, directories, file };
  }

  private snapshot(path: string) {
    try {
      const before = this.inspect(path);
      const fd = openSync(before.absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const check = () => {
          const current = this.inspect(path);
          if (!sameVersion(before.file, fstatSync(fd, { bigint: true })) || !sameVersion(before.file, current.file) ||
              !before.directories.every((entry, index) => sameVersion(entry, current.directories[index]))) {
            throw new FileObservationError('unavailable');
          }
        };
        check();
        const buffer = Buffer.alloc(Number(before.file.size) + 1);
        let length = 0;
        while (length < buffer.length) {
          const read = readSync(fd, buffer, length, buffer.length - length, length);
          if (read === 0) break;
          length += read;
        }
        check();
        if (length !== Number(before.file.size)) throw new FileObservationError('unavailable');
        const bytes = buffer.subarray(0, length);
        const text = decoder.decode(bytes);
        if (text.includes('\0')) throw new FileObservationError('unavailable');
        return { sha256: digest(bytes), bytes: length, content: text };
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (error instanceof Error && 'code' in error && !(error instanceof FileObservationError)) {
        throw new FileObservationError('unavailable');
      }
      throw error;
    }
  }
}
