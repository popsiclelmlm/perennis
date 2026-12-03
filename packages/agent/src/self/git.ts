import { execFile, execFileSync } from 'node:child_process';
import { devNull } from 'node:os';

const gitEnv = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_TERMINAL_PROMPT: '0' };
export const revisionPattern = /^[a-f0-9]{40,64}$/;

export function git(cwd: string, args: readonly string[]): string {
  const result = execFileSync('git', ['-c', `core.hooksPath=${devNull}`, '-c', 'commit.gpgsign=false', ...args], {
    cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 4 * 1024 * 1024, timeout: 30_000,
  });
  return result;
}

export type LocalAuthor = { name: string; email: string };
export function localAuthor(root: string): LocalAuthor {
  const name = git(root, ['config', '--local', '--get', 'user.name']).trim();
  const email = git(root, ['config', '--local', '--get', 'user.email']).trim();
  if (!name || !/^[^@\s]+@(?:[a-z0-9-]+\.)*noreply(?:\.[a-z0-9-]+)+$/i.test(email)) {
    throw new Error('A repository-local noreply identity is required');
  }
  return { name, email };
}

export function commit(cwd: string, title: string, author: LocalAuthor) {
  git(cwd, ['-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`, 'commit', '--no-gpg-sign', '-m', title]);
  return git(cwd, ['rev-parse', 'HEAD']).trim();
}

export function runLocal(cwd: string, executable: string, args: string[], signal?: AbortSignal) {
  return new Promise<{ ok: boolean; stdout: string; stderr: string }>((resolve) => {
    execFile(executable, args, {
      cwd, encoding: 'utf8', signal, timeout: 300_000, maxBuffer: 8 * 1024 * 1024,
      env: { PATH: process.env.PATH, CI: 'true', npm_config_offline: 'true', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull },
    }, (error, stdout, stderr) => resolve({ ok: !error, stdout, stderr }));
  });
}

export async function checkSource(cwd: string, signal?: AbortSignal) {
  const install = await runLocal(cwd, 'pnpm', ['install', '--offline', '--frozen-lockfile', '--ignore-scripts'], signal);
  if (!install.ok) return { ok: false, phase: 'install', failures: [] as string[] };
  const check = await runLocal(cwd, 'pnpm', ['check'], signal);
  const failures = check.stdout.split('\n').filter((line) => /^not ok \d+|\berror TS\d+:/.test(line))
    .slice(0, 10).map((line) => line.replace(/(?:[A-Z]:)?[/\\][^\s)]+/g, '[path]')
      .replace(/\S+@\S+\.\S+/g, '[address]').slice(0, 240));
  return { ok: check.ok, phase: 'check', failures };
}
