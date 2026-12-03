// SDK 跨进程故障：另一个连接发 stop（验收 5）、intended 提交后 kill -9（验收 6）
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { VirtualClock } from '../packages/kernel/src/index.ts';
import { createAgentHost } from '../packages/sdk/src/index.ts';
import type { ChildResult } from './fault/support.ts';
import { expectKilled, readAck } from './fault/support.ts';
import type { SdkChildConfig } from './fault/sdk-child.ts';
import { query, readEvents, tempDir } from './sdk/support.ts';

const sdkChild = fileURLToPath(new URL('./fault/sdk-child.ts', import.meta.url));

function spawnSdkChild(config: SdkChildConfig, timeoutMs = 15_000) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', sdkChild, JSON.stringify(config)], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  return new Promise<ChildResult>((resolve) => child.on('exit', (code, signal) => {
    clearTimeout(timer);
    resolve({ code, signal, stderr });
  }));
}

async function waitFor(file: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const policy = {
  version: 2 as const, budget: { daily: { units: 100 }, perRun: { units: 10 } }, tools: { probe: { allow: true } }, maxRisk: 'medium' as const,
};

test('验收 5：另一个连接在工具执行中发 stop，运行在 heartbeatMs + leaseMs 内以 aborted/stopped 结束，life.shutdown 之后没有 action.intended', async (t) => {
  const dir = tempDir(t);
  const config: SdkChildConfig = {
    db: join(dir, 'agent.sqlite'), mode: 'stop', heartbeatMs: 100, leaseMs: 1_000,
    holdFile: join(dir, 'hold'), resultFile: join(dir, 'result.json'),
  };
  const exited = spawnSdkChild(config);
  await waitFor(config.holdFile!);
  // 另一个进程打开同一个库，不 start、直接 control
  const operator = createAgentHost({ database: config.db, identity: 'fault', policy });
  const stoppedAt = Date.now();
  assert.equal(operator.control('stop').mode, 'stopped');
  await operator.close();
  const child = await exited;
  assert.equal(child.code, 0, child.stderr);

  const { result, endedAt, afterStop } = JSON.parse(readFileSync(config.resultFile!, 'utf8')) as {
    result: { status: string; reason?: string }; endedAt: number; afterStop?: { status: string; reason?: string };
  };
  assert.deepEqual([result.status, result.reason], ['aborted', 'stopped']);
  assert.ok(endedAt - stoppedAt <= config.heartbeatMs + config.leaseMs, `运行在 stop 之后 ${endedAt - stoppedAt} ms 才结束`);
  // 在途调用的结果到达时仍记录；之后不再发起新的调用
  assert.deepEqual([afterStop?.status, afterStop?.reason], ['denied', 'not_running']);
  const events = readEvents(config.db);
  const shutdown = events.find((event) => event.type === 'life.shutdown')!;
  const intended = events.filter((event) => event.type === 'action.intended');
  assert.equal(intended.length, 1);
  assert.ok(intended.every((event) => event.seq < shutdown.seq));
  const completed = events.find((event) => event.type === 'action.completed')!;
  assert.ok(completed.seq > shutdown.seq);
  assert.equal(completed.payload.result, 'late');
  assert.equal(events.filter((event) => event.type === 'action.denied' && event.seq > shutdown.seq).length, 1);
  const finished = events.find((event) => event.type === 'run.finished')!;
  assert.deepEqual([finished.payload.status, finished.payload.reason], ['aborted', 'stopped']);
  assert.equal(query(config.db, 'SELECT 1 FROM resource_leases WHERE actual IS NULL').length, 0);
});

test('验收 6：action.intended 提交后、execute 返回前 kill -9，重启后恰好一条 action.indeterminate，幂等键一致，租约无悬空', async (t) => {
  const dir = tempDir(t);
  const startAt = Date.UTC(2026, 11, 1, 8);
  const config: SdkChildConfig = {
    db: join(dir, 'agent.sqlite'), mode: 'crash', startAt, heartbeatMs: 1_000, leaseMs: 5_000, ackFile: join(dir, 'ack.json'),
  };
  expectKilled(await spawnSdkChild(config));
  const ack = readAck(config.ackFile!);
  assert.equal(ack.at(-1)?.type, 'action.intended', '崩溃点应在 intended 提交之后');
  const intended = readEvents(config.db).find((event) => event.type === 'action.intended')!;
  assert.equal(query(config.db, 'SELECT 1 FROM resource_leases WHERE actual IS NULL').length, 2);

  // 租约到期之后由新进程接管
  const clock = new VirtualClock(startAt + config.leaseMs + 1);
  const host = createAgentHost({ database: config.db, identity: 'fault', policy, clock });
  host.registerTool({
    name: 'probe', description: 'A side-effecting call whose outcome the fault test controls.',
    parameters: { type: 'object', properties: { attempt: { type: 'integer' } }, additionalProperties: false },
    risk: 'medium', idempotent: false, async execute() { return { value: 'fresh' }; },
  });
  const status = await host.start();
  assert.equal(status.indeterminateActions, 1);
  const events = readEvents(config.db);
  const indeterminate = events.filter((event) => event.type === 'action.indeterminate');
  assert.equal(indeterminate.length, 1);
  assert.equal(indeterminate[0].payload.idempotencyKey, intended.payload.idempotencyKey);
  assert.equal(indeterminate[0].payload.callId, intended.payload.callId);
  assert.equal(indeterminate[0].payload.idempotent, false);
  assert.equal(indeterminate[0].causation_id, intended.id);
  assert.equal(events.filter((event) => event.type === 'life.recovered').length, 1);
  const interrupted = events.filter((event) => event.type === 'run.finished');
  assert.deepEqual(interrupted.map((event) => event.payload.status), ['interrupted']);
  assert.equal(query(config.db, 'SELECT 1 FROM resource_leases WHERE actual IS NULL').length, 0);
  // 子租约按预留结算（结果未知按最坏情况计），父租约按子租约合计
  assert.deepEqual(query(config.db, 'SELECT capability, actual FROM resource_leases ORDER BY capability'),
    [{ capability: 'sdk.run', actual: 1 }, { capability: 'tool.probe', actual: 1 }]);
  // 接管后宿主照常工作；再次启动不会重复记 indeterminate
  const again = await host.run('after-crash', (ctx) => ctx.callTool('probe', {}));
  assert.equal(again.status, 'completed');
  await host.close();
  const reopened = createAgentHost({ database: config.db, identity: 'fault', policy, clock });
  t.after(() => reopened.close());
  assert.equal((await reopened.start()).indeterminateActions, 1);
});
