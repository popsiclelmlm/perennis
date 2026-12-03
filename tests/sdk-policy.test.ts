// SDK 策略 v2：读取、哈希、通配、风险取较高、定义固定
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalJson, createAgentHost, loadPolicy, toolDefinitionSha256 } from '../packages/sdk/src/index.ts';
import type { ToolOutcome } from '../packages/sdk/src/index.ts';
import { policy, probe, readEvents, tempDir } from './sdk/support.ts';

test('SDK 策略：文件读取通过 schema 校验，SHA-256 记入 policy.loaded 和 status', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'policy.json');
  const text = JSON.stringify(policy({ tools: { probe: { allow: true, maxPerHour: 5 }, 'mcp.files.*': { allow: false } } }), null, 2);
  writeFileSync(file, text);
  assert.equal(loadPolicy(file).tools.probe.maxPerHour, 5);
  const host = createAgentHost({ database: join(dir, 'a.sqlite'), identity: 'policy', policy: file });
  t.after(() => host.close());
  const status = await host.start();
  const digest = createHash('sha256').update(text).digest('hex');
  assert.equal(status.policySha256, digest);
  const loaded = readEvents(join(dir, 'a.sqlite')).filter((event) => event.type === 'policy.loaded');
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].payload.sha256, digest);
  assert.deepEqual(loaded[0].payload.tools, ['mcp.files.*', 'probe']);
});

test('SDK 策略：未知字段、错误版本、非法风险等级、非法工具键都报错并指明字段', (t) => {
  const dir = tempDir(t);
  const cases: [unknown, RegExp][] = [
    [{ ...policy(), extra: true }, /extra/],
    [{ ...policy(), version: 1 }, /version/],
    [{ ...policy(), maxRisk: 'root' }, /maxRisk/],
    [{ ...policy(), tools: { probe: { allow: true, risk: 'extreme' } } }, /tools\.probe\.risk/],
    [{ ...policy(), tools: { 'Bad Name': { allow: true } } }, /tools/],
    [{ ...policy(), budget: { daily: { units: -1 } } }, /budget\.daily\.units/],
    [{ ...policy(), tools: { probe: { allow: true, typo: 1 } } }, /typo/],
  ];
  for (const [index, [raw, field]] of cases.entries()) {
    const file = join(dir, `bad-${index}.json`);
    writeFileSync(file, JSON.stringify(raw));
    assert.throws(() => loadPolicy(file), field, `case ${index}`);
  }
  writeFileSync(join(dir, 'broken.json'), '{');
  assert.throws(() => loadPolicy(join(dir, 'broken.json')), /not valid JSON/);
});

test('SDK 策略：精确键优先于通配；风险取声明与策略较高者，超过 maxRisk 拒绝', async (t) => {
  const dir = tempDir(t);
  const database = join(dir, 'a.sqlite');
  const host = createAgentHost({
    database, identity: 'risk',
    policy: policy({
      maxRisk: 'low',
      tools: {
        'mcp.files.*': { allow: true },
        'mcp.files.delete': { allow: false },
        'mcp.files.read': { allow: true, risk: 'medium' },
        probe: { allow: true },
      },
    }),
  });
  t.after(() => host.close());
  const list = probe({ name: 'mcp.files.list' });
  const del = probe({ name: 'mcp.files.delete' });
  const read = probe({ name: 'mcp.files.read' });
  const declaredHigh = probe({ risk: 'high' });
  for (const tool of [list, del, read, declaredHigh]) host.registerTool(tool);
  await host.start();
  const result = await host.run('risk', async (ctx) => Promise.all([
    ctx.callTool('mcp.files.list', {}), ctx.callTool('mcp.files.delete', {}), ctx.callTool('mcp.files.read', {}), ctx.callTool('probe', {}),
  ]));
  assert.equal(result.status, 'completed');
  const show = (outcome: ToolOutcome) => outcome.status === 'denied' ? `denied/${outcome.reason}: ${outcome.detail}` : outcome.status;
  const [listed, deleted, readOut, high] = (result.status === 'completed' ? result.value : []).map(show);
  assert.equal(listed, 'completed');
  assert.match(deleted, /^denied\/policy: .*not allowed/);
  assert.match(readOut, /risk medium exceeds maxRisk low/);
  assert.match(high, /risk high exceeds maxRisk low/);
  assert.deepEqual([list.calls, del.calls, read.calls, declaredHigh.calls], [1, 0, 0, 0]);
});

test('SDK 策略：definitionSha256 与工具定义不符时拒绝为 definition_changed', async (t) => {
  const dir = tempDir(t);
  const tool = probe();
  const pinned = toolDefinitionSha256(tool);
  assert.equal(pinned, createHash('sha256').update(canonicalJson({
    name: tool.name, description: tool.description, parameters: tool.parameters,
  })).digest('hex'));
  for (const [sha, expected] of [[pinned, 'completed'], ['0'.repeat(64), 'denied']] as const) {
    const host = createAgentHost({
      database: join(dir, `${expected}.sqlite`), identity: 'pin',
      policy: policy({ tools: { probe: { allow: true, definitionSha256: sha } } }),
    });
    host.registerTool(probe());
    await host.start();
    const result = await host.run('pin', (ctx) => ctx.callTool('probe', {}));
    await host.close();
    assert.equal(result.status === 'completed' && result.value.status, expected);
    if (expected === 'denied') assert.equal(result.status === 'completed' && result.value.status === 'denied' && result.value.reason, 'definition_changed');
  }
});
