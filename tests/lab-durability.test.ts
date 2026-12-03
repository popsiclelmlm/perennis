import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { synthesizeScenario } from '../apps/lab/src/index.ts';

const cli = fileURLToPath(new URL('../apps/cli/src/main.ts', import.meta.url));
const node = [process.execPath, '--disable-warning=ExperimentalWarning', cli];

/** 输出目录里各次运行的活库：<out>/<agent>.run<n>-XXXX/live/runtime.sqlite */
function liveDatabases(out: string): string[] {
  if (!existsSync(out)) return [];
  return readdirSync(out).map((name) => join(out, name, 'live', 'runtime.sqlite')).filter((path) => existsSync(path));
}

function countEvents(path: string, type?: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = type ? db.prepare('SELECT COUNT(*) AS count FROM events WHERE type = ?').get(type)
      : db.prepare('SELECT COUNT(*) AS count FROM events').get();
    return Number(row?.count ?? 0);
  } finally {
    db.close();
  }
}

test('events already committed by a lab run survive a hard kill of the process', { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-durable-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scenario = join(dir, 'scenario');
  synthesizeScenario(scenario, { id: 'durable', start: '2026-12-01T00:00:00Z', days: 6, itemsPerDay: 40, dailyBudget: 500 });
  const out = join(dir, 'out');
  const [command, ...args] = node;
  const child = spawn(command, [...args, 'lab', 'run', '--scenario', scenario, '--agent', 'cron-15m', '--out', out,
    '--external-archive'], { stdio: 'ignore' });
  t.after(() => { child.kill('SIGKILL'); });
  // 等到已经有认知完成，再在运行中途强杀
  let live: string | undefined;
  for (let spins = 0; spins < 2_000; spins += 1) {
    live = liveDatabases(out)[0];
    try {
      if (live && countEvents(live, 'cognition.completed') >= 3) break;
    } catch {
      // 活库刚创建、表还没建好
    }
    await delay(10);
  }
  assert.ok(live, 'the live database was not created on disk');
  child.kill('SIGKILL');
  await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(existsSync(join(out, 'manifest.json')), false, 'the run must have been killed before it finished');
  // 进程死后，已经提交的事件仍在磁盘上，可以只读打开并统计
  assert.ok(countEvents(live!, 'perception.observed') > 0);
  assert.ok(countEvents(live!, 'cognition.completed') >= 3);
  const db = new DatabaseSync(live!, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA quick_check').get()?.quick_check, 'ok');
  } finally {
    db.close();
  }
});

test('a detached lab run keeps going after the launching command returns', { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-detach-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scenario = join(dir, 'scenario');
  synthesizeScenario(scenario, { id: 'detach', start: '2026-12-01T00:00:00Z', days: 1, itemsPerDay: 10, dailyBudget: 200 });
  const out = join(dir, 'out');
  const [command, ...args] = node;
  const launched = spawnSync(command, [...args, 'lab', 'run', '--scenario', scenario, '--agent', 'cron-60m', '--out', out, '--detach'],
    { encoding: 'utf8' });
  assert.equal(launched.status, 0, launched.stderr);
  const started = JSON.parse(launched.stdout) as { detached: boolean; pid: number; stderr: string };
  assert.equal(started.detached, true);
  assert.equal(readFileSync(join(out, 'lab-run.pid'), 'utf8').trim(), String(started.pid));
  // 发起命令已经返回；脱离的进程自己跑完并写出清单
  for (let spins = 0; spins < 3_000 && !existsSync(join(out, 'manifest.json')); spins += 1) await delay(10);
  assert.ok(existsSync(join(out, 'manifest.json')), readFileSync(started.stderr, 'utf8'));
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')) as { records: unknown[] };
  assert.equal(manifest.records.length, 1);
});
