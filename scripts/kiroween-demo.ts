import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repository = resolve(import.meta.dirname, '..');
const output = mkdtempSync(join(tmpdir(), 'perennis-kiroween-'));
const cli = 'apps/cli/src/main.ts';

function runStep(label: string, script: string, args: string[]): string {
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args], {
    cwd: repository,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const details = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    throw new Error(`${label} failed (${result.signal ?? result.status})${details ? `\n${details}` : ''}`);
  }
  return result.stdout.trimEnd();
}

try {
  console.log('Perennis Kiroween demo');
  console.log(`Output directory: ${output}\n`);
  console.log(runStep('Repo patrol', 'examples/repo-patrol/main.ts', ['--out', output]));

  const database = join(output, 'agent.sqlite');
  const audit = join(output, 'audit.jsonl');
  const exported: { head?: string } = JSON.parse(runStep('Audit export', cli, [
    'audit', 'export', '--db', database, '--out', audit,
  ]));
  if (!exported.head) throw new Error('Audit export did not return a head hash');

  const verified: { ok: boolean; records: number } = JSON.parse(runStep('Audit verification', cli, [
    'audit', 'verify', audit, '--head', exported.head,
  ]));
  if (!verified.ok) throw new Error('Audit verification did not succeed');

  console.log(`\nAudit verified: ${verified.records} records`);
  console.log(`Head: ${exported.head}`);
  console.log(`Report: ${join(output, 'report.md')}`);
  console.log(`Audit: ${audit}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  console.error(`Run artifacts are in ${output}`);
  process.exitCode = 1;
}
