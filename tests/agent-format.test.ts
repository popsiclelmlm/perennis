import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openAgent } from '../apps/agent/src/runner.ts';
import { learningAgenda, learningUpdateSchema, proposalInput, selfNoteSchema } from '../packages/agent/src/index.ts';
import { MockCognitionProvider } from '../packages/providers/src/index.ts';
import { validateJson } from '../packages/sdk/src/json-schema.ts';
import type { JsonValue } from '../packages/protocol/src/index.ts';
import { mockConfig } from './console/agent.ts';
import { fixture } from './console/fixture.ts';
import { episodeFixture, episodeScript } from './agent/support.ts';
import { join } from 'node:path';

test('08 验收 8：反思把数字、布尔和字符串布尔值归一化后写入事件', async (t) => {
  const f = fixture(t);
  const agent = episodeFixture(join(f.base, 'agent.sqlite'), {
    script: (turn) => turn.prompt.startsWith('REFLECT:') ? { text: JSON.stringify({
      succeeded: 'false', predictionError: 0.08, lesson: false, strategyNote: 7, strategyUpdate: 'continue', capabilityGaps: [],
    }) } : episodeScript(turn),
  });
  f.cleanup.push(agent.close);
  agent.setGoal();
  await agent.host.start();
  assert.equal((await agent.episode()).status, 'completed');
  const [entry] = agent.storage.queryEvents({ type: 'app.episode.reflected' }).events;
  assert.deepEqual((entry.payload as Record<string, JsonValue>).reflection, {
    succeeded: false, predictionError: '0.08', lesson: 'false', strategyUpdate: 'continue', strategyNote: '7', capabilityGaps: [],
  });
});

test('08 验收 8：learning.update 经宿主接收零成本和零贡献，边界外拒绝且排序稳定', async (t) => {
  const f = fixture(t);
  const agent = await openAgent(mockConfig(f.base), 's1', { adapters: { provider: new MockCognitionProvider(() => ({ text: '' })) } });
  f.cleanup.push(agent.close);
  const checks = await agent.host.run('schema-fixture', async (ctx) => [
    await ctx.callTool('learning.update', { need: '零成本', estimatedCost: 0 }),
    await ctx.callTool('learning.update', { need: '零贡献', expectedContribution: 0, estimatedCost: 0 }),
    await ctx.callTool('learning.update', { need: '边界外', estimatedCost: -1 }),
    await ctx.callTool('learning.update', { need: '边界外', expectedContribution: -1 }),
    await ctx.callTool('notes.write', { path: 'fixture.md', text: '文本', claims: [] }),
    await ctx.callTool('self.read', { file: 'apps/agent/src/config.ts', count: 1 }),
    await ctx.callTool('self.read', { file: 'apps/agent/src/config.ts', count: 400 }),
    await ctx.callTool('self.read', { file: 'apps/agent/src/config.ts', count: 401 }),
  ]);
  assert.equal(checks.status, 'completed');
  if (checks.status !== 'completed') throw new Error('夹具运行失败');
  assert.deepEqual(checks.value.map((result) => result.status),
    ['completed', 'completed', 'denied', 'denied', 'completed', 'completed', 'completed', 'denied']);
  assert.deepEqual(learningAgenda(agent.storage).map((item) => item.estimatedCost), [0, 0]);
});

type Shape = Record<string, JsonValue>;
function shape(value: JsonValue | undefined): Shape {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function sample(schema: Shape, key = ''): JsonValue {
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  switch (schema.type) {
    case 'number':
    case 'integer': return Number(schema.minimum ?? (Number(schema.exclusiveMinimum ?? -1) + 1));
    case 'boolean': return false;
    case 'array': return Array.from({ length: Number(schema.minItems ?? 0) }, () => sample(shape(schema.items)));
    case 'object': return Object.fromEntries((Array.isArray(schema.required) ? schema.required : []).map((raw) => {
      const name = String(raw);
      return [name, sample(shape(shape(schema.properties)[name]), name)];
    }));
    case 'string': return key === 'motivation' || String(schema.pattern).includes('[0-9a-fA-F]{8}')
      ? '00000000-0000-4000-8000-000000000001' : 'x'.repeat(Number(schema.minLength ?? 1));
    default: return null;
  }
}

function boundaries(schema: Shape, key = ''): JsonValue[] {
  const initial = sample(schema, key);
  if (schema.type === 'object') return [initial, ...Object.entries(shape(schema.properties)).flatMap(([name, value]) =>
    boundaries(shape(value), name).map((candidate) => ({ ...shape(initial), [name]: candidate })))];
  if (schema.type === 'array') {
    const item = shape(schema.items);
    const minimum = Number(schema.minItems ?? 0);
    const maximum = schema.maxItems;
    return [initial, [], ...(typeof maximum === 'number' ? [Array.from({ length: maximum }, () => sample(item)),
      Array.from({ length: maximum + 1 }, () => sample(item))] : []),
    ...boundaries(item).map((value) => [value, ...Array.from({ length: Math.max(0, minimum - 1) }, () => sample(item))])];
  }
  return [initial, ...[schema.minimum, schema.maximum, schema.exclusiveMinimum, schema.exclusiveMaximum].flatMap((value) =>
    typeof value === 'number' ? [value - 1, value, value + 1] : []),
  ...[schema.minLength, schema.maxLength].flatMap((value) =>
    typeof value === 'number' ? [Math.max(0, value - 1), value, value + 1].map((length) => 'x'.repeat(length)) : [])];
}

test('08 验收 8：所有内置工具遍历参数边界，结构化工具参数与实际 Zod 一致', async (t) => {
  const f = fixture(t);
  const agent = await openAgent(mockConfig(f.base, { selfDirectory: join(f.base, 'self') }), 's3');
  f.cleanup.push(agent.close);
  const schemas = new Map<string, { safeParse(value: unknown): { success: boolean } }>([['learning.update', learningUpdateSchema], ['self.note', selfNoteSchema], ['self.propose', proposalInput]]);
  const seen = new Set<string>();
  for (const { name, parameters } of agent.registry.tools) {
    const cases = boundaries(parameters);
    assert.equal(validateJson(parameters, cases[0]), undefined, name);
    assert.ok(cases.length > 0, name);
    const internal = schemas.get(name);
    if (internal) seen.add(name);
    for (const input of cases) {
      const publicOk = validateJson(parameters, input) === undefined;
      if (internal) assert.equal(internal.safeParse(input).success, publicOk, name);
    }
  }
  assert.deepEqual([...seen].sort(), [...schemas.keys()].sort());
  assert.ok(agent.registry.tools.some(({ name }) => name === 'self.bootstrap'));
  assert.ok(agent.registry.tools.some(({ name }) => name === 'account.register'));
});
