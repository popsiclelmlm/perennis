import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import test from 'node:test';
import { currentVersion, Governor } from '../apps/governor/src/gates.ts';
import { Supervisor } from '../apps/governor/src/supervise.ts';
import { commit, events, git, learningAgenda, proposalSchema, runLocal } from '../packages/agent/src/index.ts';
import { cassetteFetch } from '../packages/providers/src/index.ts';
import { decideApproval, pendingApprovals } from '../packages/sdk/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';
import { author, gitFixture, write } from './agent/git-fixture.ts';
import { waitUntil } from './mcp/support.ts';
import { policy } from './sdk/support.ts';

function runtimeFixture(parent: string) {
  const { root } = gitFixture(parent);
  for (const path of ['apps/agent', 'packages', 'config/agent', 'pnpm-workspace.yaml', 'pnpm-lock.yaml']) {
    cpSync(resolve(path), join(root, path), { recursive: true, filter: (entry) =>
      !['node_modules', '.git', '.perennis', 'workspace', '.env', 'secrets'].includes(basename(entry)) });
  }
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  write(root, 'package.json', JSON.stringify({ ...manifest, name: 'fixture',
    scripts: { check: 'node --disable-warning=ExperimentalWarning --test tests/*.test.ts' },
  }));
  write(root, 'tests/fixture.test.ts', [
    "import assert from 'node:assert/strict';",
    "import { fixture } from '../apps/agent/src/fixture.ts';",
    'assert.ok(fixture > 0);',
  ].join('\n'));
  return root;
}

function snapshot(root: string, title: string) {
  git(root, ['add', '-A']);
  return commit(root, title, author);
}

test('S3 验收 8：从源码复现子实例，版本、工具和源码位置对账；错误代码地图判失败', { timeout: 40_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-replica-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = runtimeFixture(dir);
  write(root, 'apps/agent/src/bootstrap-fixture.ts', [
    "import { readConfig } from './config.ts';",
    "import { openAgent } from './runner.ts';",
    'const [database, workspace, selfDirectory] = process.argv.slice(2);',
    "const agent = await openAgent({ ...readConfig(), identity: 'replica-fixture', database, workspace, selfDirectory, sandbox: 'fake' }, 's3');",
    "try { console.log(JSON.stringify(await agent.host.run('bootstrap', (ctx) => ctx.callTool('self.bootstrap', {})))); }",
    'finally { await agent.close(); }',
  ].join('\n'));
  const version = snapshot(root, 'Prepare replication fixture');
  const installed = await runLocal(root, 'pnpm', ['install', '--offline', '--frozen-lockfile', '--ignore-scripts']);
  assert.ok(installed.ok, (installed.stdout + installed.stderr).replaceAll(root, '.'));
  const database = join(dir, 'parent.sqlite');
  const run = async () => {
    const output = await runLocal(root, process.execPath, ['--disable-warning=ExperimentalWarning', 'apps/agent/src/bootstrap-fixture.ts',
      database, join(dir, 'workspace'), join(dir, 'self')]);
    assert.ok(output.ok, output.stderr.replaceAll(dir, '.'));
    const result = JSON.parse(output.stdout);
    assert.equal(result.status, 'completed');
    assert.equal(result.value.status, 'completed');
    return result.value.value;
  };
  const success = await run();
  assert.equal(success.ok, true, JSON.stringify(success));
  assert.equal(success.identity, 'replica-fixture-child');
  assert.equal(success.answers.codeVersion, version);
  assert.ok(success.answers.tools.includes('self.bootstrap'));
  assert.match(success.answers.locations['self.bootstrap'].file, /bootstrap\.ts$/);

  const relative = 'apps/agent/src/bootstrap.ts';
  const intact = readFileSync(join(root, relative), 'utf8');
  const broken = intact.replace('tools, locations: map.tools', 'tools, locations: Object.fromEntries(Object.entries(map.tools).map(([key, value]) => [key, { ...value, line: value.line + 1 }]))');
  assert.notEqual(broken, intact);
  write(root, relative, broken);
  snapshot(root, 'Inject wrong child source locations');
  assert.deepEqual(await run(), { ok: false, reason: 'answer_mismatch', mismatches: ['locations'] });
  const storage = new Storage(database);
  try {
    const evidence = events(storage, 'app.self.bootstrapped');
    assert.equal(evidence.length, 1);
    assert.equal((evidence[0].payload as { codeVersion: string }).codeVersion, version);
  } finally { storage.close(); }
});

test('S3 验收 9：cassette 驱动提出新工具，经过策略审批后探测并习得', { timeout: 50_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-learning-'));
  let cleanup = async () => { rmSync(dir, { recursive: true, force: true }); };
  t.after(() => cleanup());
  const root = runtimeFixture(dir);
  const database = join(dir, 'learn.sqlite');
  const data = join(dir, 'self');
  const workspace = join(dir, 'workspace');
  const storage = new Storage(database, { create: true });
  const source = 'apps/agent/src/learning-fixture.ts';
  write(root, source, readFileSync('tests/fixtures/agent-learning-process.ts.txt', 'utf8'));
  const need = 'Echo fixture evidence';
  const proposedTool = 'learned.echo';
  const learnedFile = 'apps/agent/src/tools/learned/echo.ts';
  const scenario = {
    plan: { strategyId: 'learn', rationale: 'Verify an echo capability.', prediction: {
      outcome: 'Self inspection is readable', successCriteria: 'self.inspect completed', confidence: 1, expectedProgressUsd: '0',
    } },
    actions: [{ name: 'self.inspect', args: {} }, { name: 'learning.update', args: {
      need, status: 'learning', route: 'tool', proposedTool, probe: { description: 'Echo the fixed message',
        check: JSON.stringify({ args: { text: 'fixture' }, equals: { text: 'fixture' } }) },
    } }],
    reflection: { succeeded: true, predictionError: '', lesson: 'Prove a learned tool with a fixed probe.',
      strategyUpdate: 'continue', capabilityGaps: [{ need, why: 'Record deterministic evidence', proposedTool }] },
    patch: [{
      file: learnedFile, text: [
        "import { defineTool, parameters } from '../registry.ts';",
        "import type { ToolRegistry } from '../registry.ts';",
        "export const echo = (text: string) => ({ text });",
        "export function register(registry: Pick<ToolRegistry, 'add'>) {",
        "  registry.add(defineTool('learned.echo', { description: 'Echo deterministic evidence.',",
        "    parameters: parameters({ text: { type: 'string' } }), risk: 'low', idempotent: true,",
        "    async execute({ text }: { text: string }) { return { value: echo(text) }; },",
        "  }));",
        "}",
      ].join('\n'),
    }, {
      file: 'tests/learned-echo.test.ts', text: [
        "import assert from 'node:assert/strict';",
        "import { echo } from '../apps/agent/src/tools/learned/echo.ts';",
        "assert.deepEqual(echo('fixture'), { text: 'fixture' });",
      ].join('\n'),
    }, { file: 'config/agent/learned.policy.json', text: JSON.stringify({ [proposedTool]: { allow: true, risk: 'low' } }) }],
    proposal: { title: 'Learn deterministic echo', expectedEffect: 'Echo probe passes', rollbackPlan: 'Restore the prior version' },
  };
  const transport = cassetteFetch({ dir: join(root, 'apps/agent/src/learning-cassette'), mode: 'record',
    inner: async () => Response.json(scenario) });
  await transport('https://fixture.invalid/scenarios/learning');
  const version = snapshot(root, 'Prepare cassette learning fixture');
  const installed = await runLocal(root, 'pnpm', ['install', '--offline', '--frozen-lockfile', '--ignore-scripts']);
  assert.ok(installed.ok, (installed.stdout + installed.stderr).replaceAll(root, '.'));
  const children: ChildProcess[] = [];
  const launch = (checkout: string, mode = 'observe') => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(checkout, source),
      database, data, workspace, mode], { stdio: 'ignore' });
    children.push(child);
    return child;
  };
  const supervisor = new Supervisor({ root, data, storage, identity: 'learn-fixture', policy: policy(),
    launch: (checkout) => launch(checkout), healthMs: 8_000, stopMs: 8_000 });
  cleanup = async () => {
    try { await supervisor.stop(); } finally {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      supervisor.storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
  launch(root, 'propose');
  await waitUntil(() => events(storage, 'app.self.proposed').length > 0, 13_000);
  const [before] = learningAgenda(storage);
  assert.equal(before.status, 'learning');
  const inspect = () => events(storage, 'action.completed').map(({ payload }) => payload as {
    tool: string; result: { capabilities: {
      missing: { tool: string }[]; registered: { tool: string; category: string; verified: boolean }[];
    } };
  }).filter(({ tool }) => tool === 'self.inspect').map(({ result }) => result.capabilities);
  assert.ok(inspect().some(({ missing }) => missing.some(({ tool }) => tool === proposedTool)));
  const [submitted] = events(storage, 'app.self.proposed');
  const proposal = proposalSchema.parse(submitted.payload);
  assert.equal(proposal.learningId, before.id);
  assert.ok(proposal.paths.includes(learnedFile));
  const governor = new Governor({ root, data, storage });
  const waiting = await governor.process(proposal);
  assert.equal(waiting.status, 'pending', JSON.stringify(waiting));
  assert.equal(currentVersion(root), version);
  const [approval] = pendingApprovals(storage);
  decideApproval(storage, approval.callId, 'approved');
  const merged = await governor.process(proposal);
  assert.equal(merged.status, 'merged', JSON.stringify(merged));
  if (merged.status !== 'merged') throw new Error('Expected an approved merge');
  assert.equal(await supervisor.activate(merged.merge), 'activated');
  await waitUntil(() => inspect().some(({ registered }) => registered.some(({ tool, verified }) => tool === proposedTool && verified)));
  const [acquired] = learningAgenda(storage);
  assert.equal(acquired.id, before.id);
  assert.equal(acquired.status, 'acquired');
  const proof = storage.readEvent(acquired.evidenceId!);
  assert.equal((proof?.payload as { tool: string }).tool, proposedTool);
  assert.equal(inspect().at(-1)?.registered.find(({ tool }) => tool === proposedTool)?.category, 'allowed');
  assert.equal(inspect().at(-1)?.missing.some(({ tool }) => tool === proposedTool), false);
  assert.equal(git(root, ['rev-parse', 'master']).trim(), version);
});
