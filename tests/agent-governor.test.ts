import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { SelfWorkspace } from '../apps/agent/src/tools/evolution.ts';
import { currentVersion, Governor } from '../apps/governor/src/gates.ts';
import { commit, events, git, recordAgentEvent } from '../packages/agent/src/index.ts';
import { decideApproval, pendingApprovals } from '../packages/sdk/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';
import { author, gitFixture, modulePath, write } from './agent/git-fixture.ts';
import { tempDir } from './sdk/support.ts';

function setup(t: Parameters<typeof tempDir>[0]) {
  const dir = tempDir(t);
  const repo = gitFixture(dir);
  const database = join(dir, 'agent.sqlite');
  const storage = new Storage(database, { create: true });
  t.after(() => storage.close());
  const data = join(dir, 'self');
  const worktree = new SelfWorkspace(repo.root, data, repo.version, storage);
  const governor = new Governor({ root: repo.root, data, storage });
  const motivation = recordAgentEvent(storage, 'app.capability.requested', { need: 'Fixture test' });
  const propose = (file: string, text: string) => {
    worktree.edit({ file, text });
    return worktree.propose({ title: 'Propose fixture change', motivation, expectedEffect: 'Fixture outcome', rollbackPlan: 'Restore parent' });
  };
  return { ...repo, worktree, governor, storage, propose, database, data };
}

test('S3 验收 2：检查失败、A 线报告变化和补丁冲突各有拒绝原因', async (t) => {
  for (const [value, reason] of [[-1, 'checks_failed'], [9, 'a_line_changed'], [2, 'apply_conflict']] as const) {
    const fixture = setup(t);
    const proposal = fixture.propose(modulePath, `export const fixture = ${value};\n`);
    if (reason === 'apply_conflict') {
      write(fixture.root, modulePath, 'export const fixture = 7;\n');
      git(fixture.root, ['add', modulePath]);
      commit(fixture.root, 'Change fixture independently', author);
    }
    const initial = currentVersion(fixture.root);
    assert.deepEqual(await fixture.governor.process(proposal), { status: 'rejected', reason });
    assert.equal(currentVersion(fixture.root), initial);
    assert.equal(events(fixture.storage, 'app.self.rejected').find(({ payload }) =>
      (payload as { reason: string }).reason === reason)?.id !== undefined, true);
    assert.equal(events(fixture.storage, 'app.self.merged').length, 0);
  }
});

test('S3 验收 3：独立监管 CLI 等待审批，批准后仅推进 evolved', async (t) => {
  const fixture = setup(t);
  const proposal = fixture.propose('config/agent/learned.policy.json', '{"fixture":true}\n');
  const invoke = () => JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning',
    'apps/governor/src/main.ts', '--once', '--gate-only', '--repo', fixture.root, '--db', fixture.database, '--self', fixture.data],
  { encoding: 'utf8', timeout: 15_000 }));
  const waiting = invoke();
  assert.equal(waiting.status, 'pending');
  assert.equal(currentVersion(fixture.root), fixture.version);
  const [approval] = pendingApprovals(fixture.storage);
  assert.equal(approval.callId, waiting.callId);
  assert.equal(approval.tool, 'governor.merge');
  decideApproval(fixture.storage, approval.callId, 'approved');
  const result = invoke();
  assert.equal(result.status, 'merged');
  assert.equal(result.merge.proposalId, proposal.proposalId);
  assert.ok(result.merge.gates.includes('operator_approval'));
  assert.equal(currentVersion(fixture.root), result.merge.to);
  assert.equal(git(fixture.root, ['rev-parse', 'master']).trim(), fixture.version);
  assert.equal(readFileSync(join(fixture.root, 'config/agent/learned.policy.json'), 'utf8'), '{}');
});

test('S3 验收 7：自我修改接口无法通过穿越或符号链接写主检出和 evolved', (t) => {
  const fixture = setup(t);
  symlinkSync(fixture.root, join(fixture.worktree.path, 'outside'));
  const attempt = (file: string) => fixture.worktree.edit({ file, text: 'attempt' });
  for (const path of [join(fixture.root, modulePath), '../../repo/' + modulePath, 'outside/' + modulePath, '.git', 'refs/heads/evolved']) {
    if (path === 'refs/heads/evolved') {
      attempt(path);
      assert.throws(() => git(fixture.worktree.path, ['rev-parse', '--verify', 'refs/heads/evolved']));
    } else assert.throws(() => attempt(path));
  }
  assert.equal(git(fixture.root, ['status', '--porcelain']), '');
  assert.equal(currentVersion(fixture.root), fixture.version);
  assert.equal(git(fixture.root, ['branch', '--list', 'evolved']).trim(), '');
});
