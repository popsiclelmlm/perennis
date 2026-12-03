import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { maxTextBytes } from './files.ts';

export const shellTimeoutMs = 120_000;
type ShellResult = { code: number; stdout: string; stderr: string; truncated: boolean };
export interface Sandbox {
  execute(command: string, signal: AbortSignal): Promise<ShellResult>;
  close?(): Promise<void>;
}

function commandResult(executable: string, args: string[], cwd: string, signal: AbortSignal): Promise<ShellResult> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH } });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    const retain = (destination: Buffer[], value: Buffer) => {
      if (bytes < maxTextBytes) destination.push(value.subarray(0, maxTextBytes - bytes));
      bytes += value.length;
    };
    const stop = () => {
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 进程可能已退出。 */ }
      }
    };
    signal.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', (value: Buffer) => retain(stdout, value));
    child.stderr.on('data', (value: Buffer) => retain(stderr, value));
    child.on('error', () => reject(new Error('Sandbox command could not start')));
    child.on('close', (code) => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) return reject(new Error('Sandbox command aborted'));
      resolve({ code: code ?? 1, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'),
        truncated: bytes > maxTextBytes });
    });
  });
}

export class FakeSandbox implements Sandbox {
  readonly commands: string[] = [];
  private readonly answer: ShellResult;

  constructor(answer: Partial<ShellResult> = {}) {
    this.answer = { code: 0, stdout: '', stderr: '', truncated: false, ...answer };
  }

  async execute(command: string, signal: AbortSignal): Promise<ShellResult> {
    signal.throwIfAborted();
    this.commands.push(command);
    return this.answer;
  }
}

export function sandbox(mode: 'host' | 'docker' | 'fake', cwd: string, image = 'node:22-bookworm-slim'): Sandbox {
  if (mode === 'fake') return new FakeSandbox();
  const withTimeout = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(shellTimeoutMs)]);
  if (mode === 'host') return { execute: (command, signal) => commandResult('sh', ['-c', command], cwd, withTimeout(signal)) };

  const container = `perennis-agent-${randomUUID()}`;
  let started: Promise<void> | undefined;
  return {
    async execute(command, signal) {
      const deadline = withTimeout(signal);
      started ??= commandResult('docker', ['run', '--detach', '--rm', '--pull=never', '--name', container,
        '--mount', `type=bind,source=${cwd},target=/workspace`, '-w', '/workspace', image, 'sleep', 'infinity'], cwd, deadline)
        .then(({ code }) => { if (code) throw new Error('Sandbox container could not start'); })
        .catch((error) => { started = undefined; throw error; });
      await started;
      return commandResult('docker', ['exec', '-w', '/workspace', container, 'timeout', '-s', 'KILL', '120s', 'sh', '-c', command], cwd, deadline);
    },
    async close() {
      if (started) await commandResult('docker', ['rm', '-f', container], cwd, AbortSignal.timeout(5000));
    },
  };
}
