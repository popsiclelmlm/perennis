import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { LifeKernel } from '../packages/kernel/src/index.ts';
import type { SequencedEvent } from '../packages/protocol/src/index.ts';

const cli = fileURLToPath(new URL('../apps/cli/src/main.ts', import.meta.url));
const nodeArgs = ['--disable-warning=ExperimentalWarning', cli];

test('CLI control works across processes and preserves pause and stop through recovery', { timeout: 20_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'perennis-cli-'));
  const db = join(directory, 'runtime.sqlite');
  const children = new Set<ChildProcess>();
  const run = (command: string, ...args: string[]) => spawnSync(
    process.execPath, [...nodeArgs, command, '--db', db, ...args], { encoding: 'utf8', timeout: 4_000 },
  );
  const command = (name: string, ...args: string[]) => {
    const result = run(name, ...args);
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result.stdout;
  };
  const status = () => JSON.parse(command('status')) as ReturnType<LifeKernel['status']>;
  const start = async (...args: string[]) => {
    const child = spawn(process.execPath, [...nodeArgs, 'start', '--db', db, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.add(child);
    try {
      const [output] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(4_000) });
      assert.match(String(output), /"runtimeOnline":true/);
      return child;
    } catch (error) {
      throw new Error('Runtime did not report ready', { cause: error });
    }
  };

  try {
    command('init', '--id', 'perennis-cli', '--budget', '10');
    const first = await start();
    assert.equal(status().lifecycle, 'IDLE');
    const duplicate = run('start');
    assert.equal(duplicate.status, 1);
    assert.match(duplicate.stderr, /already owns/);
    command('pause');
    const paused = status();
    assert.equal(paused.lifecycle, 'RESTING');

    const killed = once(first, 'exit');
    first.kill('SIGKILL');
    assert.deepEqual(await killed, [null, 'SIGKILL']);
    const deadline = Date.now() + 8_000;
    while (status().runtimeOnline) {
      assert.ok(Date.now() < deadline, 'crashed runtime did not release its lease');
      await setTimeout(125);
    }

    const replacement = await start();
    const recovered = status();
    assert.equal(recovered.lifecycle, 'RESTING');
    assert.equal(recovered.id, paused.id);
    assert.equal(recovered.createdAt, paused.createdAt);
    assert.equal(recovered.dailyBudget, 10);
    assert.equal(recovered.version, paused.version + 1);
    command('resume');
    assert.equal(status().lifecycle, 'IDLE');
    const stopped = once(replacement, 'exit');
    command('stop');
    assert.deepEqual(await stopped, [0, null]);
    assert.equal(status().lifecycle, 'STOPPED');

    const automatic = run('start');
    assert.equal(automatic.status, 1);
    assert.match(automatic.stderr, /restart-stopped/);
    const restarted = await start('--restart-stopped');
    const terminated = once(restarted, 'exit');
    restarted.kill('SIGTERM');
    assert.deepEqual(await terminated, [0, null]);
    assert.equal(status().lifecycle, 'STOPPED');

    const readLog = (output: string) => output.trim().split('\n')
      .map((line) => JSON.parse(line) as SequencedEvent);
    const events = readLog(command('events'));
    const restart = events.find((event) => event.type === 'life.recovered');
    assert.ok(restart);
    const replay = readLog(command('replay', '--from', String(restart.seq), '--dry-run'));
    assert.deepEqual(replay, events.filter((event) => event.seq >= restart.seq));
    assert.deepEqual(readLog(command('events')), events);
  } finally {
    await Promise.all([...children].filter((child) => child.exitCode === null && child.signalCode === null)
      .map(async (child) => {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }));
    rmSync(directory, { recursive: true, force: true });
  }
});
