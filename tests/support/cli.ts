// 在子进程里跑 CLI，返回退出码和输出；多个调用可以并发
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const cli = fileURLToPath(new URL('../../apps/cli/src/main.ts', import.meta.url));

export interface CliResult { status: number; stdout: string; stderr: string }

export function runCli(args: string[], timeout = 15_000): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args],
      { cwd: repoRoot, encoding: 'utf8', timeout }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') reject(error);
        else resolve({ status: error ? Number(error.code) : 0, stdout, stderr });
      });
  });
}
