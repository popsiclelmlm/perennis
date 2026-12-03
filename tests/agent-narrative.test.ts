import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { openAgent } from '../apps/agent/src/runner.ts';
import { agentNow, describeEpisodeError, episodeNarrative, episodeStory, events } from '../packages/agent/src/index.ts';
import { VirtualClock } from '../packages/kernel/src/index.ts';
import { RetryableCognitionError } from '../packages/protocol/src/index.ts';
import { MockCognitionProvider } from '../packages/providers/src/index.ts';
import { episodeFixture, episodeScript, testPlan } from './agent/support.ts';
import { writeConfig } from './console/agent.ts';
import { fixture } from './console/fixture.ts';

test('08 验收 1：白话动态覆盖规划、执行、反思、无效输出、模型预算和网关超时', async (t) => {
  const f = fixture(t);
  let phase = 'normal';
  const observed: [string | undefined, string][] = [];
  const options: NonNullable<Parameters<typeof episodeFixture>[1]> = {
    script: (turn) => {
      if (phase === 'timeout') throw new RetryableCognitionError('gateway_timeout');
      if (phase === 'invalid-plan' && turn.prompt.startsWith('PLAN:')) return { text: '该段不是计划对象' };
      if (phase === 'invalid-reflection' && turn.prompt.startsWith('REFLECT:')) return { text: '该段不是反思对象' };
      if (phase === 'normal') {
        const current = episodeStory(agent.storage, 1)[0];
        observed.push([current.phase, current.headline]);
      }
      return episodeScript(turn);
    },
  };
  const agent = episodeFixture(join(f.base, 'agent.sqlite'), options);
  f.cleanup.push(agent.close);
  agent.setGoal();
  await agent.host.start();
  for (const mode of ['normal', 'invalid-plan', 'invalid-reflection', 'budget', 'timeout']) {
    phase = mode;
    options.modelLimits = mode === 'budget' ? { maxCalls: 1 } : undefined;
    await agent.episode();
  }
  const [finished, invalidPlan, invalidReflection, budget, timeout] = episodeStory(agent.storage).reverse();
  assert.deepEqual([finished, invalidPlan, invalidReflection, budget, timeout].map(({ status, index }) => [status, index]),
    [['reflected', 1], ['invalid_plan', 2], ['invalid_reflection', 3], ['aborted', 4], ['failed', 5]]);
  assert.match(observed[0][1], /第 1 轮进行中：正在规划/);
  assert.ok(observed.some(([kind, text]) => kind === 'executing' && text.includes('已调用 lookup 1 次')));
  assert.ok(observed.some(([kind, text]) => kind === 'reflecting' && text.includes('正在反思')));
  assert.equal(finished.intent, testPlan.prediction.outcome);
  assert.equal(finished.conclusion, 'Validate the result count.');
  assert.deepEqual(finished.gaps, ['Receive payment']);
  assert.equal(JSON.stringify(finished.actions), JSON.stringify([{ tool: 'lookup', ok: 1, failed: {}, denied: {} }]));
  assert.match(finished.headline, /想做：Three findings.*结论：Validate the result count.*策略：调整/);
  assert.match(invalidPlan.problem!, /计划格式无效.*回复没有 JSON 对象/);
  assert.match(invalidReflection.problem!, /反思格式无效/);
  assert.match(budget.problem!, /中止：预算不足/);
  assert.match(timeout.problem!, /规划阶段.*模型请求超时（gateway_timeout）/);
  assert.match(timeout.headline, /本轮没有执行任何操作/);
  assert.deepEqual(finished.messages, { read: 0, replied: 0 });
  for (const narrative of [finished, invalidPlan, invalidReflection, budget, timeout]) {
    const terminal = events(agent.storage, 'run.finished').find(({ payload }) => (payload as { runId: string }).runId === narrative.runId);
    assert.equal(narrative.endedAt, terminal?.at);
    assert.deepEqual(episodeNarrative(agent.storage, narrative.runId), narrative);
  }
  assert.equal(describeEpisodeError('invalid_arguments.estimatedCost'), '参数 estimatedCost 不合法');
  assert.equal(describeEpisodeError('network_error'), '网络不通');
  assert.equal(describeEpisodeError('fixture_unknown'), 'fixture_unknown');
});

test('08 验收 1：真实 SIGKILL 后对账 SDK 恢复的中断事件', async (t) => {
  const f = fixture(t);
  const database = join(f.base, 'agent.sqlite');
  const stamp = Date.UTC(2026, 0, 1);
  const initial = episodeFixture(database, { clock: new VirtualClock(stamp) });
  initial.setGoal();
  await initial.close();
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'tests/fault/agent-child.ts', database, String(stamp)],
    { timeout: 10_000, encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL');
  const recovered = episodeFixture(database, { clock: new VirtualClock(stamp + 1000) });
  f.cleanup.push(recovered.close);
  await recovered.host.start();
  const [entry] = episodeStory(recovered.storage);
  assert.equal(entry.index, 1);
  assert.equal(entry.status, 'interrupted');
  assert.match(entry.headline, /运行中断/);
  assert.equal(entry.endedAt, stamp + 1000);
});

test('08 验收 2：CLI、动态 API、轮次列表和总览共用动态，工具失败按码合计', async (t) => {
  const f = fixture(t);
  const config = writeConfig(f.base);
  const provider = new MockCognitionProvider((input) => {
    const { prompt, turn } = input;
    if (prompt.startsWith('PLAN:')) return { text: JSON.stringify({
      ...testPlan, steps: ['web.fetch', 'notes.write', 'learning.update'].map((tool) => ({ tool, purpose: '夹具验证' })),
      prediction: { ...testPlan.prediction, successCriteria: '手工校验' },
    }) };
    if (prompt.startsWith('EXECUTE:') && turn === 0) return { toolCalls: [
      { name: 'web.fetch', args: { url: 'https://fixture.invalid/blocked' } },
      { name: 'notes.write', args: { path: 'result.md', text: '夹具笔记' } },
      { name: 'learning.update', args: { need: '夹具学习项', estimatedCost: 0 } },
    ] };
    return episodeScript(input);
  });
  const agent = await openAgent(config, 's1', { adapters: { provider, fetch: async () => new Response('拒绝', { status: 403 }) } });
  f.cleanup.push(agent.close);
  for (let i = 0; i < 3; i++) await agent.episode();
  const rows = episodeStory(agent.storage);
  assert.deepEqual(rows.map(({ index }) => index), [3, 2, 1]);
  assert.match(rows[0].headline, /网站拒绝访问（403）/);
  assert.deepEqual(rows[0].outputs, ['result.md', '学习议程：夹具学习项']);
  const cli = (...args: string[]) => execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'apps/agent/src/main.ts',
    ...args, '--config', join(f.base, 'agent.json')], { encoding: 'utf8' });
  assert.deepEqual(cli('story').trimEnd().split('\n'), rows.map(({ headline }) => headline));
  assert.equal(cli('story', '--last', '1'), rows[0].headline + '\n');

  const api = await f.start();
  await api.json(api.post('/api/instances', { id: 'agent', name: '动态夹具', kind: 'agent', database: 'agent.sqlite', agentConfig: 'agent.json' }), 201);
  const path = '/api/i/agent';
  const story = await api.json(api.get(path + '/story'));
  assert.deepEqual(story.episodes, JSON.parse(JSON.stringify(rows)));
  const expected = JSON.parse(JSON.stringify(agentNow(agent.storage, config)));
  assert.equal(expected.nextAt, rows[0].endedAt! + config.intervalMs);
  assert.deepEqual(expected.alerts.errors, [{ code: 'http_403', label: '网站拒绝访问（403）', count: 3 }]);
  assert.match(expected.alerts.headline, /最近 3 轮：工具失败 3 次/);
  assert.deepEqual(JSON.parse(cli('status')).now, expected);
  assert.deepEqual((await api.json(api.get(path + '/overview'))).now, expected);
  assert.equal((await api.json(api.get(path + '/episodes')))[0].headline, rows[0].headline);
  const streamed = await api.get(`${path}/stream?after=${story.cursor}`, { signal: AbortSignal.timeout(3_000) });
  const next = agent.episode();
  let data = '';
  for await (const part of streamed.body!.pipeThrough(new TextDecoderStream())) {
    data += part;
    if (data.includes('run.finished')) break;
  }
  assert.match(data, /app\.episode\.started/);
  await next;
  assert.equal((await api.json(api.get(path + '/story'))).episodes[0].index, 4);
  await api.json(api.post(path + '/process', { action: 'stop', confirmed: true }));
  assert.match((await api.json(api.get(path + '/overview'))).now.headline, /操作员在控制台点了停止/);
});

test('网关透传的额度用尽错误翻译成中文', async () => {
  const { describeEpisodeError } = await import('../packages/agent/src/narrative.ts');
  assert.equal(describeEpisodeError('402: {"code":null,"message":"Grok: Grok Build usage balance exhausted","param":null,"type":"api_error"}'),
    '模型额度用尽（402），需等额度重置或更换模型');
  assert.equal(describeEpisodeError('500: {"message":"boom"}'), '模型网关返回错误（500）');
});
