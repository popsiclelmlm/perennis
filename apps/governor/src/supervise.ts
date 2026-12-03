import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { events, git, recordAgentEvent, revisionPattern, runLocal } from '@perennis/agent';
import type { PolicyV2 } from '@perennis/sdk';
import { createAgentHost } from '@perennis/sdk';
import { Storage } from '@perennis/storage';
import { currentVersion, evolved } from './gates.ts';
import type { Merge } from './gates.ts';

type SpawnAgent = (checkout: string, version: string) => ChildProcess;
type SupervisorOptions = {
  root: string; data: string; storage: Storage; identity: string; policy: PolicyV2;
  launch: SpawnAgent; healthMs?: number; stopMs?: number;
};

function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitFor(check: () => boolean, ms: number) {
  const deadline = Date.now() + ms;
  do {
    if (check()) return true;
    await sleep(Math.min(50, Math.max(1, deadline - Date.now())));
  } while (Date.now() < deadline);
  return check();
}

export function cliLauncher(cwd: string, config: string, database: string, data: string): SpawnAgent {
  return (checkout) => spawn(process.execPath, ['--env-file-if-exists=.env', '--disable-warning=ExperimentalWarning',
    join(checkout, 'apps/agent/src/main.ts'), 'start', '--stage', 's3', '--restart-stopped', '--config', config,
    '--db', database, '--self', data], { cwd, detached: true, stdio: 'ignore' });
}

export class Supervisor {
  private readonly options: SupervisorOptions;
  storage: Storage;

  constructor(options: SupervisorOptions) {
    this.options = options;
    this.storage = options.storage;
  }

  private record(type: `app.self.${string}`, payload: Parameters<typeof recordAgentEvent>[2]) {
    recordAgentEvent(this.storage, type, payload, undefined, { source: 'governor' });
  }

  async stop(): Promise<boolean> {
    const { identity, policy, stopMs = 130_000 } = this.options;
    const state = this.storage.readRuntime();
    if (!state) return true;
    const last = events(this.storage, 'app.agent.started', 'app.agent.closed').at(-1);
    const active = last?.type === 'app.agent.started' ? last.payload as { pid: number } : undefined;
    const host = createAgentHost({ database: this.storage.path, identity, policy });
    try { if (host.status().mode !== 'stopped') host.control('stop'); } finally { await host.close(); }
    return waitFor(() => {
      if (active && alive(active.pid) && !events(this.storage, 'app.agent.closed')
        .some(({ seq, payload }) => seq > last!.seq && (payload as { pid: number }).pid === active.pid)) return false;
      return this.storage.readRuntime()?.session_id === null;
    }, stopMs);
  }

  private async start(version: string): Promise<{ healthy: boolean; child?: ChildProcess }> {
    const { root, data, launch, healthMs = 30 * 60_000 } = this.options;
    if (!revisionPattern.test(version)) return { healthy: false };
    const versions = join(data, 'versions');
    mkdirSync(versions, { recursive: true, mode: 0o700 });
    if (!lstatSync(versions).isDirectory()) return { healthy: false };
    const checkout = join(versions, version);
    try {
      if (!existsSync(checkout)) git(root, ['worktree', 'add', '--detach', checkout, version]);
      const gitDir = (path: string) => realpathSync(git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim());
      if (!lstatSync(checkout).isDirectory() || gitDir(checkout) !== gitDir(root) ||
          git(checkout, ['rev-parse', 'HEAD']).trim() !== version || git(checkout, ['status', '--porcelain', '--untracked-files=no'])) {
        return { healthy: false };
      }
      const install = await runLocal(checkout, 'pnpm', ['install', '--offline', '--frozen-lockfile', '--ignore-scripts']);
      if (!install.ok) return { healthy: false };
    } catch { return { healthy: false }; }
    const after = Number(this.storage.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM events').get()?.seq);
    let child: ChildProcess;
    try { child = launch(checkout, version); } catch { return { healthy: false }; }
    let exited = false;
    child.once('exit', () => { exited = true; });
    child.once('error', () => { exited = true; });
    child.unref();
    let healthy = false;
    await waitFor(() => {
      if (exited) return true;
      const rows = this.storage.db.prepare(`
        SELECT f.payload AS payload FROM events e JOIN events f ON f.correlation_id=e.correlation_id
        WHERE e.type='app.episode.started' AND e.seq>? AND json_extract(e.payload,'$.codeVersion')=?
          AND f.type='run.finished' ORDER BY f.seq
      `).all(after, version);
      if (!rows.length) return false;
      healthy = rows.some(({ payload }) => (JSON.parse(String(payload)) as { status: string }).status === 'completed');
      return healthy || rows.some(({ payload }) => (JSON.parse(String(payload)) as { status: string }).status === 'failed');
    }, healthMs);
    return { healthy: healthy && !exited, child };
  }

  private async dispose(child?: ChildProcess): Promise<boolean> {
    if (!await this.stop()) return false;
    if (!child?.pid || !alive(child.pid)) return true;
    child.kill('SIGTERM');
    if (await waitFor(() => !child.pid || !alive(child.pid), 1000)) return true;
    child.kill('SIGKILL');
    return waitFor(() => !child.pid || !alive(child.pid), 1000);
  }

  private restore(backup: string) {
    const database = this.storage.path;
    const temporary = `${database}.restore`;
    this.storage.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    this.storage.close();
    try {
      copyFileSync(backup, temporary);
      for (const suffix of ['-wal', '-shm']) rmSync(database + suffix, { force: true });
      renameSync(temporary, database);
    } finally {
      rmSync(temporary, { force: true });
      this.storage = new Storage(database);
    }
  }

  private async resumePrior(merge: Merge) {
    const resumed = await this.start(merge.from);
    this.record('app.self.rollback_result', { proposalId: merge.proposalId, codeVersion: merge.from, healthy: resumed.healthy });
    if (!resumed.healthy) {
      if (!await this.dispose(resumed.child)) throw new Error('Prior agent did not close after restart failure');
      return 'restart_failed' as const;
    }
    return 'rolled_back' as const;
  }

  async activate(merge: Merge) {
    const { root, data } = this.options;
    if (!await this.stop()) throw new Error('Current agent did not close');
    const current = currentVersion(root);
    if (current !== merge.to && current !== merge.from) throw new Error('Unexpected evolved branch version');
    const alreadyRolledBack = events(this.storage, 'app.self.rolled_back')
      .some(({ payload }) => (payload as Merge).proposalId === merge.proposalId);
    if (alreadyRolledBack) return this.resumePrior(merge);
    const hasMigration = merge.paths.some((path) => /(^|\/)(?:schema[^/]*\.ts|migrations?(\/|[.-]))/.test(path));
    const backupDir = join(data, 'backups');
    const backup = join(backupDir, `${merge.proposalId}.sqlite`);
    if (current === merge.to) {
      this.record('app.self.switching', merge);
      if (hasMigration) {
        mkdirSync(backupDir, { recursive: true, mode: 0o700 });
        if (!existsSync(backup)) await this.storage.backupTo(backup);
      }
      const trial = await this.start(merge.to);
      if (trial.healthy) {
        this.record('app.self.activated', { proposalId: merge.proposalId, codeVersion: merge.to });
        return 'activated' as const;
      }
      if (!await this.dispose(trial.child)) throw new Error('Failed version did not close');
      git(root, ['update-ref', evolved, merge.from, merge.to]);
    }
    if (hasMigration) this.restore(backup);
    this.record('app.self.rolled_back', { ...merge, codeVersion: merge.from, reason: 'health_check_failed' });
    return this.resumePrior(merge);
  }

  queued(): Merge | undefined {
    const finished = new Set(events(this.storage, 'app.self.activated', 'app.self.rollback_result')
      .map(({ payload }) => (payload as { proposalId: string }).proposalId));
    return events(this.storage, 'app.self.merged').map(({ payload }) => payload as Merge)
      .find(({ proposalId }) => !finished.has(proposalId));
  }
}
