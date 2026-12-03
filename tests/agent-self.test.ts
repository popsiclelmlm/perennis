import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ToolRegistry } from '../apps/agent/src/tools/registry.ts';
import { registerSelfInspection } from '../apps/agent/src/tools/self.ts';
import { capabilityMap, CodeMap, codeVersion, events, identityFacts, learningAgenda, runLearningProbes, updateLearning } from '../packages/agent/src/index.ts';
import { createAgentHost, explainTool } from '../packages/sdk/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';
import { episodeFixture } from './agent/support.ts';
import { policy, probe, tempDir } from './sdk/support.ts';

test('S1 验收 7：能力地图依 explainTool 分类，保留缺失能力和已注册未验证状态', async (t) => {
  const database = join(tempDir(t), 'capabilities.sqlite');
  const rules = policy({ tools: { probe: { allow: true }, fresh: { allow: true } } });
  const host = createAgentHost({ database, identity: 'self-fixture', policy: rules });
  const registered = [probe(), probe({ name: 'fresh' }), probe({ name: 'blocked' })];
  for (const tool of registered) host.registerTool(tool);
  const storage = new Storage(database);
  t.after(async () => { await host.close(); storage.close(); });
  await host.start();
  await host.run('sample', (ctx) => ctx.callTool('probe', {}));
  const map = capabilityMap(storage, rules, registered, [{ need: 'Receive payment', tool: 'payment.receive', route: 'operator' }], []);
  assert.deepEqual(map.registered.map(({ category }) => category), registered.map(({ name }) =>
    explainTool(rules, name).decision === 'allow' ? 'allowed' : 'denied'));
  assert.deepEqual(map.registered.map(({ verified }) => verified), [true, false, false]);
  assert.equal(map.registered[0].successRate, 1);
  assert.ok(map.registered[0].averageMs! >= 0);
  assert.equal(map.missing[0].category, 'unavailable');
});

test('S1 验收 9：身份版本取当前 Git 提交，轮数和策略历史对应事件', async (t) => {
  const fixture = episodeFixture(join(tempDir(t), 'identity.sqlite'));
  t.after(() => fixture.close());
  fixture.setGoal();
  await fixture.host.start();
  await fixture.episode();
  const version = codeVersion('.');
  const identity = identityFacts(fixture.storage, {
    identity: 'episode-fixture', sandbox: 'fake', stage: 's1', model: 'mock', database: '.perennis/identity.sqlite', codeVersion: version,
  });
  assert.equal(identity.codeVersion, execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());
  assert.equal(identity.episodes, events(fixture.storage, 'run.started').length);
  assert.equal(identity.firstStartedAt, events(fixture.storage, 'life.started')[0].at);
  assert.deepEqual(identity.strategyHistory, [{ id: 'research', episodes: 1, succeeded: 0 }]);
  assert.equal(identity.operator, 'operator');
});

test('S1 验收 10：缺口聚合，模型不能标记 acquired，只有真实 probe 通过才习得', async (t) => {
  const fixture = episodeFixture(join(tempDir(t), 'learning.sqlite'));
  t.after(() => fixture.close());
  fixture.setGoal();
  await fixture.host.start();
  await fixture.episode();
  await fixture.episode();
  const [item] = learningAgenda(fixture.storage);
  assert.equal(item.need, 'Receive payment');
  assert.equal(item.mentions, 2);
  assert.deepEqual(item.motivations, events(fixture.storage, 'app.episode.reflected').map(({ id }) => id));
  assert.throws(() => updateLearning(fixture.storage, { need: item.need, status: 'acquired' }));
  const configure = (equals: unknown) => updateLearning(fixture.storage, { need: item.need, status: 'learning',
    route: 'tool', proposedTool: 'lookup', probe: { description: 'Verify a fixture lookup', check: JSON.stringify({ args: {}, equals }) } });
  configure(['wrong']);
  await fixture.host.run('probe', (ctx) => runLearningProbes(fixture.storage, ctx, ['lookup'], 'a'.repeat(40)));
  assert.equal(learningAgenda(fixture.storage)[0].status, 'learning');
  configure(['one', 'two']);
  await fixture.host.run('probe', (ctx) => runLearningProbes(fixture.storage, ctx, ['lookup'], 'a'.repeat(40)));
  const [acquired] = learningAgenda(fixture.storage);
  assert.equal(acquired.status, 'acquired');
  assert.ok(events(fixture.storage, 'action.completed').some(({ id }) => id === acquired.evidenceId));
});

test('S1 验收 11：扫描真实工具定义并按文件哈希失效缓存', (t) => {
  const code = new CodeMap('.');
  const { tools, modules } = code.snapshot();
  const sdk = modules.find(({ file }) => file === 'packages/sdk/src/host.ts')!;
  const site = sdk.events['action.intended'][0];
  assert.ok(code.read(site.file).split('\n')[site.line - 1].includes('actionIntended'));
  for (const tool of ['self.inspect', 'self.map', 'self.search', 'self.read', 'self.note', 'learning.update']) {
    const location = tools[tool];
    assert.ok(code.read(location.file).split('\n')[location.line - 1].includes(tool));
  }
  const root = tempDir(t);
  mkdirSync(join(root, 'packages/module/src'), { recursive: true });
  const path = 'packages/module/src/tool.ts';
  writeFileSync(join(root, path), "export const initial = { name: 'fixture.read', parameters: {} };\n");
  const fixture = new CodeMap(root);
  const first = fixture.module(path);
  assert.equal(fixture.module(path), first);
  writeFileSync(join(root, path), "\nexport const renamed = { name: 'fixture.read', parameters: {} };\n");
  const second = fixture.module(path);
  assert.notEqual(second.sha256, first.sha256);
  assert.deepEqual(second.exports, ['renamed']);
  assert.equal(second.tools['fixture.read'].line, 2);
});

test('S1 验收 12：自我说明引用逐字验证并在源码变化后失效', (t) => {
  const root = tempDir(t);
  const path = 'apps/agent/src/module.ts';
  mkdirSync(join(root, 'apps/agent/src'), { recursive: true });
  const quote = 'export const answer = 42;';
  writeFileSync(join(root, path), quote + '\n');
  const code = new CodeMap(root);
  const note = (line = 1, reference = quote, file = path) => ({
    module: path, explanations: [{ text: 'Defines the fixture answer.', references: [{ file: path, line, quote: reference },
      ...(file === path ? [] : [{ file, line: 1, quote }])] }],
  });
  assert.deepEqual(code.validateNote(note()), note());
  assert.throws(() => code.validateNote(note(2)), /citation/);
  assert.throws(() => code.validateNote(note(1, 'different')), /citation/);
  assert.throws(() => code.validateNote(note(1, quote, 'apps/agent/src/missing.ts')), /does not exist/);
  writeFileSync(join(root, path), 'export const answer = 43;\n');
  assert.throws(() => code.validateNote(note()), /citation/);
});

test('S1 验收 13：SDK 里的 self.read 拒绝凭据、目录穿越和源文件符号链接', async (t) => {
  const root = tempDir(t);
  const database = join(root, 'self.sqlite');
  const host = createAgentHost({ database, identity: 'self-read-fixture', policy: policy({ tools: { 'self.read': { allow: true } } }) });
  const storage = new Storage(database);
  t.after(async () => { await host.close(); storage.close(); });
  mkdirSync(join(root, 'secrets'));
  mkdirSync(join(root, 'apps/agent/src'), { recursive: true });
  writeFileSync(join(root, 'secrets/key.ts'), 'fixture-secret');
  writeFileSync(join(root, '.env'), 'fixture-secret');
  writeFileSync(join(root, 'apps/agent/src/valid.ts'), 'export const answer = 42;');
  symlinkSync('../../../secrets/key.ts', join(root, 'apps/agent/src/link.ts'));
  registerSelfInspection(new ToolRegistry(host), storage, new CodeMap(root), () => ({}));
  await host.start();
  await host.run('inspect', async (ctx) => {
    const ok = await ctx.callTool('self.read', { file: 'apps/agent/src/valid.ts' });
    assert.equal(ok.status, 'completed');
    for (const file of ['secrets/key.ts', '.env', '../outside.ts', 'apps/agent/src/link.ts']) {
      assert.equal((await ctx.callTool('self.read', { file })).status, 'failed');
    }
  });
  assert.ok(!JSON.stringify(events(storage)).includes('fixture-secret'));
});
