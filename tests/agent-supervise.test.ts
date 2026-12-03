import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SelfWorkspace } from '../apps/agent/src/tools/evolution.ts';
import { currentVersion, Governor } from '../apps/governor/src/gates.ts';
import { Supervisor } from '../apps/governor/src/supervise.ts';
import { activeGoal, agentStatus, events, evolutionStats, recordAgentEvent, setGoal } from '../packages/agent/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';
import { gitFixture, modulePath } from './agent/git-fixture.ts';
import { waitUntil } from './mcp/support.ts';
import { policy } from './sdk/support.ts';

async function setup(t: { after(fn: () => Promise<void>): void }, next: number) {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-supervise-'));
  const repo = gitFixture(dir);
  const database = join(dir, 'agent.sqlite');
  const storage = new Storage(database, { create: true });
  const data = join(dir, 'self');
  const children: ChildProcess[] = [];
  const launch = (checkout: string, version: string) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'tests/fault/evolution-runtime.ts',
      checkout, database, version], { stdio: 'ignore' });
    children.push(child);
    return child;
  };
  const governor = new Governor({ root: repo.root, data, storage });
  const supervisor = new Supervisor({ root: repo.root, data, storage, identity: 'episode-fixture', policy: policy(),
    launch, healthMs: 5_000, stopMs: 5_000 });
  t.after(async () => {
    try { await supervisor.stop(); }
    finally {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      supervisor.storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const goal = setGoal(storage, { statement: 'Continuity goal', metric: { type: 'balance', account: 'agent-income', kind: 'usd', net: true }, target: '1' });
  launch(repo.root, repo.version);
  await waitUntil(() => events(storage, 'run.finished').length > 0);
  const before = agentStatus(storage);
  const motivation = events(storage, 'app.episode.reflected')[0].id;
  const worktree = new SelfWorkspace(repo.root, data, repo.version, storage);
  worktree.edit({ file: modulePath, text: `export const fixture = ${next};\n` });
  const proposal = worktree.propose({ title: 'Change runtime fixture', motivation, expectedEffect: 'Check new code', rollbackPlan: 'Restore parent' });
  const result = await governor.process(proposal);
  assert.equal(result.status, 'merged', JSON.stringify(result));
  if (result.status !== 'merged') throw new Error('Fixture gate failed');
  return { ...repo, database, storage, supervisor, merge: result.merge, goal, before, motivation };
}

test('S3 验收 4：合入后切换到新提交的子进程，并延续同库目标、策略和校准', async (t) => {
  const { supervisor, storage, merge, goal, before, database } = await setup(t, 2);
  assert.equal(await supervisor.activate(merge), 'activated');
  assert.equal(activeGoal(storage)?.goalId, goal.goalId);
  const after = agentStatus(storage);
  assert.equal(after.strategies[0].episodes, before.strategies[0].episodes + 1);
  assert.equal(after.calibration.samples, before.calibration.samples + 1);
  const started = events(storage, 'app.agent.started').map(({ payload }) => payload as { fixture: number; codeVersion: string });
  assert.deepEqual(started.map(({ fixture }) => fixture), [1, 2]);
  assert.equal(started[1].codeVersion, merge.to);
  const closed = events(storage, 'app.agent.closed')[0];
  assert.ok(closed.seq < events(storage, 'app.agent.started')[1].seq);
  assert.deepEqual(evolutionStats(storage).map(({ codeVersion }) => codeVersion), [merge.from, merge.to]);
  const output = JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning',
    'apps/agent/src/main.ts', 'evolution', '--db', database], { encoding: 'utf8' }));
  assert.equal(output.length, 2);
  assert.equal(typeof output[1].brier, 'number');
  assert.equal(typeof output[1].deniedRate, 'number');
});

test('S3 验收 5：新代码使 episode 崩溃时回滚，旧版本重新启动并完成一轮', async (t) => {
  const { supervisor, storage, root, version, merge, motivation } = await setup(t, 13);
  assert.equal(await supervisor.activate(merge), 'rolled_back');
  assert.equal(currentVersion(root), version);
  const [rollback] = events(storage, 'app.self.rolled_back');
  assert.equal((rollback.payload as { motivation: string }).motivation, motivation);
  assert.deepEqual(events(storage, 'app.agent.started').map(({ payload }) => (payload as { fixture: number }).fixture), [1, 13, 1]);
  assert.equal(events(storage, 'app.self.rollback_result').map(({ payload }) => (payload as { healthy: boolean }).healthy)[0], true);
  const failed = evolutionStats(storage).find(({ codeVersion }) => codeVersion === merge.to)!;
  assert.equal(failed.failureRate, 1);
  assert.equal(failed.episodes, 1);
});
