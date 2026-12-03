import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { registerEvolution, SelfWorkspace } from '../apps/agent/src/tools/evolution.ts';
import { ToolRegistry } from '../apps/agent/src/tools/registry.ts';
import { events, git, proposalPatch, proposalSchema, recordAgentEvent } from '../packages/agent/src/index.ts';
import { createAgentHost } from '../packages/sdk/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';
import { author, gitFixture, modulePath } from './agent/git-fixture.ts';
import { testPlan, testReflection } from './agent/support.ts';
import { policy, tempDir } from './sdk/support.ts';

test('S3 验收 1：SDK 工具在独立 worktree 编辑、离线检查并提交有动机的补丁', async (t) => {
  const dir = tempDir(t);
  const repo = gitFixture(dir);
  const database = join(dir, 'agent.sqlite');
  const tools = Object.fromEntries(['self.workspace', 'self.edit', 'self.check', 'self.propose'].map((name) => [name, { allow: true }]));
  const host = createAgentHost({ database, identity: 'worktree-fixture', policy: policy({ maxRisk: 'medium', tools }) });
  const storage = new Storage(database);
  t.after(async () => { await host.close(); storage.close(); });
  const worktree = new SelfWorkspace(repo.root, join(dir, 'self'), repo.version, storage);
  registerEvolution(new ToolRegistry(host), worktree);
  const motivation = recordAgentEvent(storage, 'app.episode.reflected', { codeVersion: repo.version, plan: testPlan,
    reflection: testReflection, tokens: 0, evidenceIds: [], progressUsd: '0' });
  await host.start();
  const result = await host.run('worktree', async (ctx) => {
    assert.equal((await ctx.callTool('self.workspace', {})).status, 'completed');
    assert.equal((await ctx.callTool('self.edit', { file: modulePath, text: 'fixture = 2', replace: 'fixture = 1' })).status, 'completed');
    const check = await ctx.callTool<{ ok: boolean }>('self.check', {});
    assert.equal(check.status === 'completed' && check.value.ok, true);
    const proposal = { title: 'Raise fixture value', expectedEffect: 'A positive value', rollbackPlan: 'Return to prior version' };
    assert.equal((await ctx.callTool('self.propose', { ...proposal, motivation: '00000000-0000-4000-8000-000000000000' })).status, 'failed');
    const proposed = await ctx.callTool('self.propose', { ...proposal, motivation });
    assert.equal(proposed.status, 'completed');
  });
  assert.equal(result.status, 'completed', JSON.stringify(result));
  const [submitted] = events(storage, 'app.self.proposed');
  const proposal = proposalSchema.parse(submitted.payload);
  assert.equal(storage.readEvent(proposal.motivation)?.type, 'app.episode.reflected');
  assert.equal(worktree.status().codeVersion, proposal.proposalVersion);
  assert.match(worktree.status().branch, /^agent\//);
  assert.match(proposalPatch(worktree.data, proposal), /\+export const fixture = 2/);
  assert.equal(readFileSync(join(repo.root, modulePath), 'utf8'), 'export const fixture = 1;\n');
  assert.equal(git(repo.root, ['status', '--porcelain']), '');
});

test('S3 验收 6：提案作者和提交者来自仓库本地配置，隔离仓库没有远程', (t) => {
  const dir = tempDir(t);
  const repo = gitFixture(dir);
  const storage = new Storage(join(dir, 'agent.sqlite'), { create: true });
  t.after(() => storage.close());
  const worktree = new SelfWorkspace(repo.root, join(dir, 'self'), repo.version, storage);
  const globalAddress = ['unwanted', 'invalid.example'].join(String.fromCharCode(64));
  const global = join(dir, 'global.gitconfig');
  writeFileSync(global, `[user]\nemail = ${globalAddress}\n`);
  const oldGlobal = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = global;
  try {
    const motivation = recordAgentEvent(storage, 'app.capability.requested', { need: 'Fixture capability' });
    worktree.edit({ file: modulePath, text: 'export const fixture = 3;\n' });
    const result = worktree.propose({ title: 'Set fixture value', motivation, expectedEffect: 'A positive number', rollbackPlan: 'Revert' });
    const identity = git(worktree.path, ['show', '-s', '--format=%an%n%ae%n%ce', result.proposalVersion]).trim().split('\n');
    assert.deepEqual(identity, [author.name, author.email, author.email]);
    assert.ok(!identity.includes(globalAddress));
    assert.equal(git(worktree.path, ['remote', '-v']), '');
    assert.equal(git(repo.root, ['rev-parse', 'HEAD']).trim(), repo.version);
  } finally {
    if (oldGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = oldGlobal;
  }
});
