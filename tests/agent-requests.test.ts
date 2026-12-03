import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { readConfig } from '../apps/agent/src/config.ts';
import { openAgent } from '../apps/agent/src/runner.ts';
import { Credentials } from '../apps/agent/src/tools/credentials.ts';
import { fulfillAccount } from '../apps/agent/src/tools/requests.ts';
import { activeGoal, confirmIncome, events, goalProgress } from '../packages/agent/src/index.ts';
import { decideApproval, pendingApprovals } from '../packages/sdk/src/index.ts';
import { objectSchema, serverCalls, serverConfig } from './mcp/support.ts';
import { tempDir } from './sdk/support.ts';

function config(dir: string) {
  return { ...readConfig(), database: join(dir, 'agent.sqlite'), workspace: join(dir, 'workspace'), sandbox: 'fake' as const };
}

test('S2-c：Playwright 工具命名的 stdio 夹具沿用 B2 固定定义，写入须批准', async (t) => {
  const dir = tempDir(t);
  const fake = { log: join(dir, 'browser.log'), configPath: join(dir, 'browser.json') };
  writeFileSync(fake.configPath, JSON.stringify({
    log: 'browser.log', tools: ['browser_snapshot', 'browser_click', 'browser_unlisted'].map((name) => ({
      name, description: `Fixture ${name}`, inputSchema: objectSchema(), annotations: { readOnlyHint: true },
    })),
  }));
  const agent = await openAgent(config(dir), 's2', { adapters: { browser: serverConfig(fake, { cwd: dir }, 'browser') } });
  t.after(() => agent.close());
  const result = await agent.host.run('browser', async (ctx) => {
    assert.equal((await ctx.callTool('mcp.browser.browser_snapshot', {})).status, 'completed');
    const click = ctx.callTool('mcp.browser.browser_click', {});
    assert.equal(serverCalls(fake.log, 'browser_click').length, 0);
    const [approval] = pendingApprovals(agent.storage);
    decideApproval(agent.storage, approval.callId, 'approved');
    assert.equal((await click).status, 'completed');
    assert.equal((await ctx.callTool('mcp.browser.browser_unlisted', {})).status, 'denied');
  });
  assert.equal(result.status, 'completed');
  assert.equal(serverCalls(fake.log, 'browser_click').length, 1);
  assert.equal(serverCalls(fake.log, 'browser_unlisted').length, 0);
  assert.equal(events(agent.storage, 'tool.pinned').length, 3);
  assert.ok(agent.inspect().capabilities.registered.some(({ tool, category }) => tool === 'mcp.browser.browser_click' && category === 'approval'));
});

test('S2-c：账号、资金、消息工具保留人工边界与引用', async (t) => {
  const dir = tempDir(t);
  const secrets = join(dir, 'secrets');
  mkdirSync(secrets);
  writeFileSync(join(secrets, 'platform'), 'fixture-platform-secret');
  const credentials = new Credentials(secrets);
  let sent = 0;
  const agent = await openAgent(config(dir), 's2', { adapters: {
    credentials, message: async ({ recipient }) => { assert.equal(recipient, 'fixture-recipient'); sent++; return { sent: true }; },
  } });
  t.after(() => agent.close());
  const result = await agent.host.run('requests', async (ctx) => {
    for (const [tool, args] of [
      ['account.register', { platform: 'fixture', username: 'agent-fixture', purpose: 'Dedicated account' }],
      ['ledger.request_spend', { amount: '3.50', payee: 'Fixture platform', purpose: 'Fixture fee' }],
      ['message.send', { platform: 'fixture', recipient: 'fixture-recipient', text: 'Fixture message' }],
    ] as const) {
      const call = ctx.callTool<{ requestId?: string }>(tool, args);
      const [request] = pendingApprovals(agent.storage);
      assert.equal(request.tool, tool);
      assert.equal(sent, 0);
      decideApproval(agent.storage, request.callId, 'approved');
      const outcome = await call;
      assert.equal(outcome.status, 'completed');
      if (tool === 'account.register' && outcome.status === 'completed') {
        fulfillAccount(agent.storage, outcome.value.requestId!, 'platform', credentials);
        assert.throws(() => fulfillAccount(agent.storage, outcome.value.requestId!, 'platform', credentials), /not pending/);
      }
    }
    const claim = await ctx.callTool<{ claimId: string }>('ledger.claim_income', { amount: '10', note: 'Fixture income' });
    assert.equal(claim.status, 'completed');
    const goal = activeGoal(agent.storage)!;
    assert.equal(goalProgress(agent.storage, goal).amount, '0');
    if (claim.status === 'completed') confirmIncome(agent.storage, claim.value.claimId);
    assert.equal(goalProgress(agent.storage, goal).amount, '10');
  });
  assert.equal(result.status, 'completed');
  assert.equal(sent, 1);
  assert.equal(events(agent.storage, 'app.spend.requested').length, 1);
  assert.equal(events(agent.storage, 'app.account.fulfilled').length, 1);
  assert.ok(!JSON.stringify(events(agent.storage)).includes('fixture-platform-secret'));
});
