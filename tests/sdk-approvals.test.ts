import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { capabilityMap } from '../packages/agent/src/index.ts';
import { VirtualClock } from '../packages/kernel/src/index.ts';
import { actionApprovalRequestedPayloadSchema, actionIndeterminatePayloadSchema } from '../packages/protocol/src/index.ts';
import { createAgentHost, decideApproval, explainTool, pendingApprovals } from '../packages/sdk/src/index.ts';
import type { ToolOutcome } from '../packages/sdk/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';
import { policy, probe, query, readEvents, tempDir } from './sdk/support.ts';
import { runCli } from './support/cli.ts';

const approvalPolicy = policy({ tools: { probe: { allow: true, approval: 'required' } } });
async function until<T>(value: () => T | undefined): Promise<T> {
  const end = Date.now() + 5_000;
  while (Date.now() < end) {
    const result = value();
    if (result !== undefined) return result;
    await sleep(10);
  }
  throw new Error('Expected approval state was not reached');
}

test('S2 验收 1：批准才执行，拒绝、超时、停止、暂停均有事件且释放预留', async (t) => {
  for (const scenario of ['approved', 'rejected', 'expired', 'stop', 'pause'] as const) {
    const database = join(tempDir(t), 'approval.sqlite');
    const notices: unknown[] = [];
    const clock = scenario === 'expired' ? new VirtualClock(Date.now()) : undefined;
    const now = () => clock?.now() ?? Date.now();
    const host = createAgentHost({ database, identity: 'approval-fixture', policy: approvalPolicy, clock,
      timing: { heartbeatMs: 25, leaseMs: 1000 }, approvalTimeoutMs: scenario === 'expired' ? 50 : 10_000,
      onApprovalRequested: (notice) => { notices.push(notice); } });
    const storage = new Storage(database);
    const tool = probe();
    host.registerTool(tool);
    try {
      await host.start();
      let outcome: ToolOutcome | undefined;
      const run = host.run('approval', async (ctx) => { outcome = await ctx.callTool('probe', { n: 2 }); });
      const pending = await until(() => pendingApprovals(storage, now())[0]);
      assert.equal(tool.calls, 0);
      assert.equal(query(database, 'SELECT 1 FROM resource_leases WHERE actual IS NULL').length, 2);
      assert.equal(readEvents(database).some(({ type }) => type === 'action.intended'), false);
      assert.deepEqual(actionApprovalRequestedPayloadSchema.parse(pending).args, { n: 2 });
      if (scenario === 'approved' || scenario === 'rejected') {
        decideApproval(storage, pending.callId, scenario, 'Fixture decision');
        assert.throws(() => decideApproval(storage, pending.callId, scenario, 'Duplicate decision'), /not pending/);
      } else if (scenario === 'stop' || scenario === 'pause') host.control(scenario);
      else clock!.advance(50);
      await run;
      const result = await until(() => outcome);
      assert.equal(tool.calls, scenario === 'approved' ? 1 : 0);
      const terminal = { approved: 'action.approved', rejected: 'action.rejected', expired: 'action.approval_expired',
        stop: 'action.approval_cancelled', pause: 'action.approval_cancelled' }[scenario];
      assert.ok(readEvents(database).some(({ type }) => type === terminal));
      assert.deepEqual(notices, [{ callId: pending.callId, pending: 1 }]);
      assert.equal(pendingApprovals(storage, now()).length, 0);
      if (scenario === 'approved') assert.equal(result.status, 'completed');
      else {
        assert.equal(result.status, 'denied');
        assert.equal(result.status === 'denied' && result.reason, ['stop', 'pause'].includes(scenario) ? 'not_running' : 'approval');
      }
      assert.equal(query(database, 'SELECT 1 FROM resource_leases WHERE actual IS NULL').length, 0);
    } finally { await host.close(); storage.close(); }
  }
});

test('S2 验收 2：独立 CLI 进程列出并批准，同一请求随后执行一次', async (t) => {
  const database = join(tempDir(t), 'approval.sqlite');
  const host = createAgentHost({ database, identity: 'approval-fixture', policy: approvalPolicy });
  const storage = new Storage(database);
  const tool = probe();
  host.registerTool(tool);
  t.after(async () => { await host.close(); storage.close(); });
  await host.start();
  const running = host.run('external', (ctx) => ctx.callTool('probe', {}));
  const request = await until(() => pendingApprovals(storage)[0]);
  const listed = await runCli(['approvals', '--db', database]);
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(JSON.parse(listed.stdout)[0].callId, request.callId);
  assert.equal(tool.calls, 0);
  const approved = await runCli(['approve', request.callId, '--db', database, '--note', 'Reviewed']);
  assert.equal(approved.status, 0, approved.stderr);
  const result = await running;
  assert.equal(result.status === 'completed' && result.value.status, 'completed');
  assert.equal(tool.calls, 1);
});

test('S2 验收 3：审批等待中 SIGKILL，原调用标为 indeterminate 且不重放', async (t) => {
  const dir = tempDir(t);
  const database = join(dir, 'approval.sqlite');
  const marker = join(dir, 'requested');
  const start = Date.UTC(2026, 10, 29);
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'tests/fault/approval-child.ts',
    database, marker, String(start)], { timeout: 10_000, encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.ok(existsSync(marker));
  const request = readEvents(database).find(({ type }) => type === 'action.approval_requested')!;
  const host = createAgentHost({ database, identity: 'approval-fixture', policy: approvalPolicy,
    clock: new VirtualClock(start + 6000), replayIdempotent: true });
  const tool = probe();
  host.registerTool(tool);
  t.after(() => host.close());
  await host.start();
  const indeterminate = readEvents(database).find(({ type }) => type === 'action.indeterminate')!;
  const payload = actionIndeterminatePayloadSchema.parse(indeterminate.payload);
  assert.equal(payload.phase, 'approval');
  assert.equal(payload.callId, request.payload.callId);
  assert.equal(indeterminate.causation_id, request.id);
  assert.equal(tool.calls, 0);
  assert.equal(query(database, 'SELECT 1 FROM resource_leases WHERE actual IS NULL').length, 0);
});

test('S2 验收 7：CLI、能力地图和 SDK 都显示同一需审批判定', async (t) => {
  const dir = tempDir(t);
  const database = join(dir, 'approval.sqlite');
  const storage = new Storage(database, { create: true });
  t.after(() => storage.close());
  const file = join(dir, 'policy.json');
  writeFileSync(file, JSON.stringify(approvalPolicy));
  const cli = await runCli(['policy', 'explain', '--policy', file, '--tool', 'probe']);
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /^approval required probe/);
  assert.equal(explainTool(approvalPolicy, 'probe').decision, 'approval');
  assert.equal(capabilityMap(storage, approvalPolicy, [probe()], [], []).registered[0].category, 'approval');
});
