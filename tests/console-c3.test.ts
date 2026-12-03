import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { openAgent } from '../apps/agent/src/runner.ts';
import { incomeClaim, recordAgentEvent } from '../packages/agent/src/index.ts';
import { type PolicyV2 } from '../packages/protocol/src/index.ts';
import { createAgentHost, explainTool, pendingApprovals, readPolicy } from '../packages/sdk/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';
import { fixture, waitFor } from './console/fixture.ts';
import { writeConfig } from './console/agent.ts';

const run = promisify(execFile);
const agentRow = { id: 'agent', name: '审批夹具', kind: 'agent', database: 'agent.sqlite' };
const browserActions = (storage: Storage) => storage.queryEvents({ type: 'app.console.action' }).events.map(({ payload }) =>
  (payload as { action: string }).action);

test('C3 控制台和 CLI 批准均执行一次，拒绝执行零次，重复审批失败', async (t) => {
  const f = fixture(t);
  const policy: PolicyV2 = { version: 2, maxRisk: 'read', budget: { daily: { units: 100 }, perRun: { units: 10 } },
    tools: { fixture: { allow: true, approval: 'required' } } };
  const database = join(f.base, 'agent.sqlite');
  const host = createAgentHost({ database, identity: 'approval-fixture', policy, approvalTimeoutMs: 10_000 });
  let executions = 0;
  host.registerTool({ name: 'fixture', description: 'Test only', parameters: { type: 'object', properties: { credentialRef: { type: 'string' } } }, risk: 'read', idempotent: false,
    async execute() { executions++; return { value: 'done' }; } });
  await host.start();
  const storage = new Storage(database);
  f.cleanup.push(() => storage.close(), () => host.close());
  const api = await f.start();
  await api.json(api.post('/api/instances', agentRow), 201);
  const path = '/api/i/agent/approvals';
  for (const source of ['console', 'cli']) {
    for (const action of ['approve', 'reject']) {
      const before = executions;
      const pending = host.run('approval-fixture', (ctx) => ctx.callTool('fixture', { credentialRef: 'fixture-reference' }));
      const [request] = await waitFor(() => pendingApprovals(storage), (rows) => rows.length === 1);
      const queue = await api.json(api.get(path));
      assert.deepEqual(queue.pending, [request]);
      assert.equal(executions, before);
      if (source === 'cli') {
        await run(process.execPath, ['--disable-warning=ExperimentalWarning', 'apps/cli/src/main.ts', action, request.callId,
          '--db', database, ...(action === 'reject' ? ['--reason', 'fixture-rejection'] : [])]);
      } else {
        const target = `${path}/${request.callId}`;
        if (action === 'reject') {
          assert.equal((await api.post(target, { action, reason: '夹具拒绝' })).status, 409);
          assert.equal((await api.post(target, { action, confirmed: true })).status, 400);
        }
        const body = action === 'reject' ? { action, reason: '夹具拒绝', confirmed: true } : { action };
        const [first, duplicate] = await Promise.all([api.post(target, body), api.post(target, body)]);
        assert.deepEqual([first.status, duplicate.status].sort(), [200, 400]);
      }
      const result = await pending;
      assert.ok(result.status === 'completed');
      assert.equal(result.value.status, action === 'approve' ? 'completed' : 'denied');
      assert.equal(executions - before, Number(action === 'approve'));
    }
  }
  const { pending, history } = await api.json(api.get(path));
  assert.equal(pending.length, 0);
  assert.deepEqual(history.map((row: { type: string }) => row.type), ['action.rejected', 'action.approved', 'action.rejected', 'action.approved']);
  assert.deepEqual(browserActions(storage), ['instance.add', 'approval.approve', 'approval.approve', 'approval.reject', 'approval.reject']);
});

test('C3 工具判定逐项等于 explainTool，S1 策略限定字段、先检查、写前备份并拒绝过期修改', async (t) => {
  const f = fixture(t);
  const dir = join(f.base, 'policies');
  mkdirSync(dir);
  const file = join(dir, 's1.policy.json');
  const original = readFileSync('config/agent/s1.policy.json', 'utf8');
  writeFileSync(file, original);
  const config = writeConfig(f.base, { policyDirectory: dir });
  const agent = await openAgent(config, 's1');
  f.cleanup.push(() => agent.close());
  const api = await f.start();
  await api.json(api.post('/api/instances', { ...agentRow, agentConfig: 'agent.json' }), 201);
  const path = '/api/i/agent';
  const inventory = await api.json(api.get(`${path}/tools`));
  assert.ok(inventory.tools.length > 2);
  for (const tool of inventory.tools) {
    assert.deepEqual(tool.explanation, explainTool(readPolicy(file).policy, tool.name, {
      declaredRisk: tool.risk, definitionSha256: tool.definitionSha256, riskFromPolicy: tool.riskFromPolicy, reserve: tool.reserve,
    }));
  }
  const existing = await api.json(api.get(`${path}/policy`));
  assert.equal(existing.editable, true);
  const next = JSON.parse(original);
  next.tools['ledger.read'].maxPerHour = 50;
  next.tools['ledger.read'].reserve = { units: 2 };
  next.budget.perRun.units = 20;
  const body = { text: JSON.stringify(next), sha256: existing.sha256, confirmed: true };
  assert.equal((await api.json(api.post(`${path}/policy/check`, { text: body.text }))).ok, true);
  assert.equal((await api.post(`${path}/policy`, { ...body, confirmed: false })).status, 409);
  assert.equal((await api.post(`${path}/policy`, { ...body, text: '{wrong' })).status, 400);
  next.tools['ledger.read'].allow = false;
  assert.equal((await api.post(`${path}/policy`, { ...body, text: JSON.stringify(next) })).status, 403);
  assert.equal(readFileSync(file, 'utf8'), original);
  const saved = await api.json(api.post(`${path}/policy`, body));
  assert.equal(readFileSync(join(f.base, saved.backup), 'utf8'), original);
  assert.equal(readFileSync(file, 'utf8'), body.text);
  assert.equal((await api.post(`${path}/policy`, body)).status, 409);
  assert.equal(browserActions(agent.storage).filter((action) => action === 'policy.save').length, 1);
});

test('C3 S3 策略与 protected-paths 中的 S1/S2 默认策略保持只读', async (t) => {
  const f = fixture(t);
  f.database('agent', 'stage-three');
  f.database('standard', 'protected-stage');
  const dir = join(f.base, 'policies');
  mkdirSync(dir);
  writeFileSync(join(dir, 's3.policy.json'), readFileSync('config/agent/s3.policy.json'));
  writeConfig(f.base, { policyDirectory: dir });
  const api = await f.start();
  await api.json(api.post('/api/instances', { ...agentRow, stage: 's3', agentConfig: 'agent.json' }), 201);
  await api.json(api.post('/api/instances', { ...agentRow, id: 'standard', database: 'standard.sqlite', stage: 's2' }), 201);
  for (const id of ['agent', 'standard']) {
    const path = `/api/i/${id}/policy`;
    const policy = await api.json(api.get(path));
    assert.equal(policy.editable, false);
    assert.equal((await api.post(path, { confirmed: true, text: policy.text, sha256: policy.sha256 })).status, 403);
  }
});

test('C3 申报幂等入账，账号只公开凭据引用名，余额通过注入的假来源更新', async (t) => {
  const f = fixture(t);
  const storage = f.database('agent', 'money-fixture');
  mkdirSync(join(f.base, 'secrets'));
  writeFileSync(join(f.base, 'secrets', 'fixture-ref'), 'fixture-private-credential');
  writeFileSync(join(f.base, 'balances.json'), JSON.stringify({
    accounts: [{ id: 'fixture', thresholds: { quota_pct: '20' } }],
    sources: [{ id: 'fixture-quota', url: 'https://fixture.invalid/quota', readings: [{ account: 'fixture', kind: 'quota_pct', path: 'value' }] }],
  }));
  let pulls = 0;
  const api = await f.start({ balanceTransport: async (url) => {
    assert.equal(url, 'https://fixture.invalid/quota');
    pulls++;
    return Response.json({ value: 13 });
  } });
  await api.json(api.post('/api/instances', { ...agentRow, balancesConfig: 'balances.json' }), 201);
  const path = '/api/i/agent';
  const claim = incomeClaim('12.50', '夹具收入');
  recordAgentEvent(storage, 'app.income.claimed', claim);
  recordAgentEvent(storage, 'app.account.requested', { requestId: 'fixture-request', platform: 'fixture', purpose: '测试用途', username: 'fixture-user' });
  assert.equal((await api.json(api.get(`${path}/goal`))).pendingIncome[0].claimId, claim.claimId);
  const confirm = () => api.json(api.post(`${path}/income/${claim.claimId}/confirm`, { confirmed: true }));
  assert.deepEqual(await confirm(), await confirm());
  assert.deepEqual((await api.json(api.get(`${path}/goal`))).pendingIncome, []);
  const before = await api.json(api.get(`${path}/approvals`));
  assert.deepEqual(before.credentialReferences, ['fixture-ref']);
  assert.doesNotMatch(JSON.stringify(before), /fixture-private-credential/);
  await api.json(api.post(`${path}/accounts/fixture-request/fulfill`, { confirmed: true, credentialRef: 'fixture-ref' }));
  assert.deepEqual((await api.json(api.get(`${path}/approvals`))).accounts, []);
  const fetched = await api.json(api.post(`${path}/balances/fetch`));
  assert.deepEqual(fetched.failed, []);
  assert.equal(pulls, 1);
  const balances = await api.json(api.get(`${path}/balances`));
  assert.equal(balances.accounts.find((row: { id: string }) => row.id === 'fixture').balances[0].low, true);
  assert.equal((await api.json(api.get(`${path}/balances?account=fixture&kind=quota_pct`)))[0].amount, '13');
  storage.recordUsage({ at: f.clock.now(), model: 'mock', usage: [{ inputTokens: 4, outputTokens: 7, cacheReadTokens: 2 }] });
  const usage = await api.json(api.get(`${path}/usage`));
  assert.equal(usage.daily[0].requests, 1);
  assert.equal(usage.hourly[0].output_tokens, 7);
  assert.equal(usage.rows[0].input_tokens, 4);
  assert.ok(usage.budget.limits.units > 0);
  assert.deepEqual(browserActions(storage), ['instance.add', 'income.confirm', 'income.confirm', 'account.fulfill', 'balances.fetch']);
});
