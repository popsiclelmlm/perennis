import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { openAgent } from '../apps/agent/src/runner.ts';
import { MockCognitionProvider } from '../packages/providers/src/index.ts';
import { fixture } from './console/fixture.ts';
import { writeConfig } from './console/agent.ts';

const register = { id: 'agent', kind: 'agent', name: '智能体夹具', database: 'agent.sqlite', agentConfig: 'agent.json' };

test('C2 mock 三轮、CLI 状态、轮次筛选、模型用量和事件逐项对账', async (t) => {
  const f = fixture(t);
  const config = writeConfig(f.base);
  let round = 0;
  const model = new MockCognitionProvider(({ prompt, turn }) => {
    if (prompt.startsWith('PLAN:')) {
      round++;
      if (round === 2) return { text: '无效计划原文' };
      return { text: JSON.stringify({
        strategyId: 'research', rationale: '读取夹具网页', steps: [{ tool: 'web.fetch', purpose: '检查资料' }],
        prediction: { outcome: '资料可读', successCriteria: 'web.fetch completed', confidence: 0.8, expectedProgressUsd: '0' },
      }) };
    }
    if (prompt.startsWith('EXECUTE:') && turn === 0) return {
      toolCalls: [{ name: 'web.fetch', args: { url: `https://fixture.invalid/${round === 3 ? 'failed' : 'ok'}` } }],
    };
    return { text: JSON.stringify({ succeeded: true, predictionError: '检查结论', lesson: '夹具经验', strategyUpdate: 'continue', capabilityGaps: [] }) };
  });
  const agent = await openAgent(config, 's1', { adapters: { provider: model,
    fetch: async (url) => String(url).endsWith('/failed') ? new Response('故障', { status: 502 }) : new Response('夹具网页原文') } });
  f.cleanup.push(() => agent.close());
  for (let index = 0; index < 3; index++) assert.equal((await agent.episode()).status, 'completed');

  const api = await f.start();
  await api.json(api.post('/api/instances', register), 201);
  const read = (resource: string) => api.json(api.get(`/api/i/agent/${resource}`));
  const cliStatus = JSON.parse(execFileSync(process.execPath,
    ['--disable-warning=ExperimentalWarning', 'apps/agent/src/main.ts', 'status', '--db', config.database, '--config', join(f.base, 'agent.json')],
    { encoding: 'utf8' }));
  assert.deepEqual((await read('overview')).agent, cliStatus);
  assert.deepEqual(await read('strategies'), cliStatus.strategies);
  const episodes = await read('episodes');
  assert.equal(episodes.length, 3);
  assert.deepEqual(episodes.map((row: { status: string; overruled: boolean }) => [row.status, row.overruled]),
    [['reflected', true], ['invalid_plan', false], ['reflected', false]]);
  assert.equal((await read('episodes?status=invalid_plan')).length, 1);
  assert.equal((await read('episodes?strategy=research')).length, 2);
  assert.equal((await read('episodes?failures=1')).length, 2);
  assert.equal((await read(`episodes?before=${episodes[0].startedAt}`)).length, 2);
  assert.equal((await api.get('/api/i/agent/episodes?before=wrong')).status, 400);
  const [overruled, invalid, success] = await Promise.all(episodes.map(({ runId }: { runId: string }) => read(`episodes/${runId}`)));
  assert.equal(invalid.invalidPlan.excerpt, '无效计划原文');
  assert.deepEqual(invalid.tools, []);
  for (const item of [overruled, invalid, success]) {
    const correlated = agent.storage.readEvents(0, 2000).filter((event) => event.correlationId === item.summary.correlationId);
    assert.deepEqual(item.events.filter((event: { correlationId: string }) => event.correlationId === item.summary.correlationId),
      JSON.parse(JSON.stringify(correlated)));
    const recorded = (type: string) => correlated.find((event) => event.type === type)?.payload;
    assert.deepEqual(item.overruled, recorded('app.reflection.overruled') ?? null);
    assert.deepEqual(item.reflection, (recorded('app.episode.reflected') as { reflection: unknown } | undefined)?.reflection ?? null);
    assert.deepEqual(item.tools.flatMap((tool: { events: unknown[] }) => tool.events), JSON.parse(JSON.stringify(
      correlated.filter((event) => event.type.startsWith('action.')))));
    const tokens = agent.storage.db.prepare(`SELECT SUM(input_tokens + output_tokens + cache_read_tokens) AS total
      FROM usage_ledger WHERE correlation_id = ?`).get(item.summary.correlationId)?.total;
    assert.equal(item.summary.tokens, tokens);
    assert.equal(item.summary.modelCalls, item.model.length);
  }
  assert.equal(overruled.tools[0].events.at(-1).payload.code, 'http_502');
  assert.equal(overruled.reflection.succeeded, false);
  assert.ok(success.tools[0].ledger.some((event: { type: string }) => event.type === 'resource.settled'));
  const hash = success.tools[0].events.at(-1).payload.result.sha256;
  assert.equal((await read(`snapshots/${hash}`)).text, '夹具网页原文');
});

test('C2 目标表单的设置与关闭复用原有规则并写入审计', async (t) => {
  const f = fixture(t);
  f.database('agent', 'agent-fixture');
  writeConfig(f.base);
  const api = await f.start();
  await api.json(api.post('/api/instances', register), 201);
  const endpoint = '/api/i/agent/goal';
  assert.equal((await api.json(api.get(endpoint))).goal, null);
  const goal = { statement: '测试目标', metric: { type: 'balance', account: 'agent-income', kind: 'usd', net: true }, target: '13.25' };
  assert.equal((await api.post(endpoint, { action: 'set', goal })).status, 409);
  const created = await api.json(api.post(endpoint, { action: 'set', goal, confirmed: true }), 201);
  const reopened = await api.json(api.get(endpoint));
  assert.deepEqual(reopened.goal, created);
  assert.deepEqual(reopened.progress, { amount: '0', income: '0', spend: '0', achieved: false });
  assert.equal((await api.post(endpoint, { action: 'close', reason: 'achieved', confirmed: true })).status, 400);
  await api.json(api.post(endpoint, { action: 'close', reason: 'abandoned', confirmed: true }));
  assert.equal((await api.json(api.get(endpoint))).goal, null);
});

test('C2 自我认知、校准、代码片段、笔记与工作目录保持只读', async (t) => {
  const f = fixture(t);
  const config = writeConfig(f.base);
  const agent = await openAgent(config, 's1');
  f.cleanup.push(() => agent.close());
  await agent.episode();
  writeFileSync(join(config.workspace, '.env'), 'FIXTURE=private-text');
  writeFileSync(join(config.workspace, 'visible.md'), '# 可见文档');
  const api = await f.start();
  await api.json(api.post('/api/instances', register), 201);
  const read = (resource: string) => api.json(api.get(`/api/i/agent/${resource}`));
  const self = await read('self');
  assert.equal(self.identity.identity, config.identity);
  assert.equal(self.inventoryRecorded, true);
  assert.equal(self.identity.episodes, 1);
  assert.ok(self.capabilities.registered.some((row: { tool: string }) => row.tool === 'ledger.read'));
  const calibration = await read('calibration');
  assert.equal(calibration.bins.length, 10);
  assert.equal(calibration.series[0].brier, self.calibration.brier);
  const { file, line } = (await read('code-map')).tools['ledger.read'];
  assert.match((await read(`code-map?${new URLSearchParams({ file, line: String(line) })}`)).text, /ledger\.read/);
  assert.equal((await api.get('/api/i/agent/code-map?file=config%2Fagent%2Fagent.json')).status, 403);
  assert.deepEqual(await read('notes'), { notes: [], files: ['visible.md'] });
  assert.equal((await read('notes/visible.md')).text, '# 可见文档');
  assert.equal((await api.get('/api/i/agent/notes/.env')).status, 404);
  assert.equal((await api.get('/api/i/agent/notes/%2e%2e%2fagent.json')).status, 404);
});
