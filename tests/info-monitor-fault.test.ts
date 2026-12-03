// B4 信息监控示例的验收 4：复用 SDK 故障夹具（tests/fault/support.ts、tests/sdk/support.ts），
// kill -9 与 stop 两项都满足第 2 节 #16 的不变量：没有悬空租约；未完成的行动记为 action.indeterminate；宿主能恢复。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { VirtualClock } from '../packages/kernel/src/index.ts';
import { createAgentHost } from '../packages/sdk/src/index.ts';
import { defaultPolicyPath, identity } from '../examples/info-monitor/src/monitor.ts';
import type { FeedLogLine } from '../examples/info-monitor/src/feed-server.ts';
import {
  cassettePath, loadScenario, openScenarioMonitor, prepareWorkdir, scenarioPath, writeFeed,
} from '../examples/info-monitor/src/scenario.ts';
import type { Workdir } from '../examples/info-monitor/src/scenario.ts';
import { validateNotes } from '../examples/info-monitor/src/validator.ts';
import type { ChildResult } from './fault/support.ts';
import { expectKilled, readAck } from './fault/support.ts';
import type { InfoMonitorChildConfig } from './fault/info-monitor-child.ts';
import { query, readEvents, tempDir } from './sdk/support.ts';

const childScript = fileURLToPath(new URL('./fault/info-monitor-child.ts', import.meta.url));
const scenario = loadScenario(scenarioPath('baseline'));
const startAt = Date.parse(scenario.startAt);
const cassettes = cassettePath('baseline');

function spawnChild(config: InfoMonitorChildConfig, timeoutMs = 20_000): Promise<ChildResult> {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', childScript, JSON.stringify(config)], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  return new Promise((resolve) => child.on('exit', (code, signal) => {
    clearTimeout(timer);
    resolve({ code, signal, stderr });
  }));
}

async function waitUntil(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const feedServers = (workdir: Workdir) => readFileSync(workdir.feedLog, 'utf8').split('\n').filter(Boolean)
  .map((line) => JSON.parse(line) as FeedLogLine).filter((line) => line.event === 'start').map((line) => line.pid);

const dangling = (database: string) => query(database, 'SELECT id FROM resource_leases WHERE actual IS NULL').length;

/** 每条 action.intended 都恰好有一个结局：completed、failed 或 indeterminate */
function unfinishedActions(database: string): string[] {
  const events = readEvents(database);
  const ended = new Set(events.filter((event) => ['action.completed', 'action.failed', 'action.indeterminate'].includes(event.type))
    .map((event) => String(event.payload.callId)));
  return events.filter((event) => event.type === 'action.intended' && !ended.has(String(event.payload.callId)))
    .map((event) => String(event.payload.callId));
}

for (const mode of ['before', 'after'] as const) {
  test(`信息监控验收 4：notes.write ${mode === 'before' ? '写盘前' : '写盘后'} kill -9，接管后无悬空租约、恰好一条 action.indeterminate，重放补齐笔记，宿主继续工作`, async (t) => {
    const dir = tempDir(t);
    const workdir = prepareWorkdir(dir);
    writeFeed(workdir, scenario.rounds[0].items);
    const config: InfoMonitorChildConfig = { workdir, cassettes, mode, startAt, ackFile: join(dir, 'ack.json') };
    expectKilled(await spawnChild(config));
    assert.equal(readAck(config.ackFile).at(-1)?.type, 'action.intended', '崩溃点应在 notes.write 的 intended 提交之后');
    const intended = readEvents(workdir.database).filter((event) => event.type === 'action.intended').at(-1)!;
    assert.equal(intended.payload.tool, 'notes.write');
    assert.ok(dangling(workdir.database) >= 2, '崩溃时运行和 notes.write 的租约都未结算');
    assert.equal(existsSync(join(workdir.workspace, 'notes/larkspur-4-2.md')), mode === 'after');
    // 宿主被杀后信息源服务器（孙进程）随 stdin 关闭退出，不留孤儿
    const [serverPid] = feedServers(workdir);
    await waitUntil(() => !alive(serverPid));

    // 租约到期后新进程接管（同一场景、同一份 cassette）
    const clock = new VirtualClock(startAt + 5_000 + 1);
    const monitor = await openScenarioMonitor({ workdir, cassettes, clock }, startAt);
    t.after(() => monitor.close());
    assert.equal(monitor.status.indeterminateActions, 1);
    const events = readEvents(workdir.database);
    const indeterminate = events.filter((event) => event.type === 'action.indeterminate');
    assert.equal(indeterminate.length, 1);
    assert.equal(indeterminate[0].payload.callId, intended.payload.callId);
    assert.equal(indeterminate[0].payload.idempotencyKey, intended.payload.idempotencyKey);
    assert.equal(indeterminate[0].payload.idempotent, true);
    assert.deepEqual(events.filter((event) => event.type === 'run.finished').map((event) => event.payload.status), ['interrupted', 'completed']);
    // notes.write 声明幂等：按原参数、原幂等键重放一次；写盘后崩溃的情形下内容相同，记为 unchanged
    const replayed = events.filter((event) => event.type === 'action.intended' && event.payload.replayOf === intended.id);
    assert.equal(replayed.length, 1);
    assert.equal(replayed[0].payload.idempotencyKey, intended.payload.idempotencyKey);
    const replayResult = events.find((event) => event.type === 'action.completed' && event.payload.callId === replayed[0].payload.callId);
    assert.equal((replayResult?.payload.result as { written?: boolean }).written, true);
    assert.equal((replayResult?.payload.result as { unchanged?: boolean }).unchanged, mode === 'after' ? true : undefined);
    assert.equal(dangling(workdir.database), 0);
    assert.deepEqual(unfinishedActions(workdir.database), []);

    // 恢复后照常工作：已写好的笔记不再调用模型，另一个条目照常处理，笔记全部通过校验
    const result = await monitor.cycle();
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.status === 'completed' && result.value.items.map((item) => [item.id, item.change, item.noted]),
      [['quill-advisory-17', 'new', true]]);
    await monitor.close();
    assert.equal(dangling(workdir.database), 0);
    const validation = validateNotes({ database: workdir.database, workspace: workdir.workspace });
    assert.equal(validation.passed, true, JSON.stringify(validation));
    assert.equal(validation.notes.length, 2);
  });
}

test('信息监控验收 4：notes.write 执行中另一个连接发 stop，运行以 aborted/stopped 结束，之后不再发起行动；在途结果照常落库，无悬空租约；restartStopped 后恢复', async (t) => {
  const dir = tempDir(t);
  const workdir = prepareWorkdir(dir);
  writeFeed(workdir, scenario.rounds[0].items);
  const timing = { heartbeatMs: 100, leaseMs: 1_000 };
  let held!: () => void;
  const holding = new Promise<void>((resolve) => { held = resolve; });
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  // 停止测试需要真实心跳，用系统时钟；第一次 notes.write 进入 execute 后停住，等测试放行
  let first = true;
  const monitor = await openScenarioMonitor({ workdir, cassettes, systemClock: true, timing, hooks: {
    async beforeExecute(tool) {
      if (tool !== 'notes.write' || !first) return;
      first = false;
      held();
      await released;
    },
  } }, startAt);
  let closed = false;
  t.after(async () => {
    release();
    if (!closed) await monitor.close();
  });
  const cycle = monitor.cycle();
  await holding;

  const operator = createAgentHost({ database: workdir.database, identity, policy: defaultPolicyPath });
  const stoppedAt = Date.now();
  assert.equal(operator.control('stop').mode, 'stopped');
  await operator.close();
  const result = await cycle;
  const endedAt = Date.now();
  assert.deepEqual([result.status, 'reason' in result ? result.reason : undefined], ['aborted', 'stopped']);
  assert.ok(endedAt - stoppedAt <= timing.heartbeatMs + timing.leaseMs, `运行在 stop 之后 ${endedAt - stoppedAt} ms 才结束`);

  // 放行在途的 notes.write：结果在 life.shutdown 之后照常记录，随后的模型请求不再发出
  release();
  await monitor.close();
  closed = true;
  const events = readEvents(workdir.database);
  const shutdown = events.find((event) => event.type === 'life.shutdown')!;
  assert.ok(shutdown);
  assert.deepEqual(events.filter((event) => event.type === 'action.intended' && event.seq > shutdown.seq), []);
  const completed = events.filter((event) => event.type === 'action.completed' && event.payload.tool === 'notes.write');
  assert.equal(completed.length, 1);
  assert.ok(completed[0].seq > shutdown.seq);
  assert.deepEqual(unfinishedActions(workdir.database), []);
  assert.equal(events.filter((event) => event.type === 'action.indeterminate').length, 0);
  // 子租约（工具、模型请求）全部结算。已知 SDK 限制（见 docs/reports/b4b-acceptance.md）：运行结束后最后结算的子租约
  // 若是模型请求，宿主不会回头结算父租约，它要等下一次 start() 的恢复才结算；修好之后这里应为 0 条
  const open = query<{ id: string; capability: string }>(workdir.database, 'SELECT id, capability FROM resource_leases WHERE actual IS NULL');
  assert.ok(open.every((lease) => lease.capability === 'sdk.run'), JSON.stringify(open));
  assert.ok(open.length <= 1);
  for (const lease of open) {
    assert.equal(query(workdir.database, 'SELECT 1 FROM resource_leases WHERE parent_id=? AND actual IS NULL', lease.id).length, 0);
  }
  const finished = events.find((event) => event.type === 'run.finished')!;
  assert.deepEqual([finished.payload.status, finished.payload.reason], ['aborted', 'stopped']);

  // 没有 restartStopped 不能启动；显式允许后恢复，跑完剩下的条目
  await assert.rejects(openScenarioMonitor({ workdir, cassettes, systemClock: true, timing }, startAt));
  const restarted = await openScenarioMonitor({ workdir, cassettes, systemClock: true, timing, restartStopped: true }, startAt);
  t.after(() => restarted.close());
  assert.equal(restarted.status.mode, 'running');
  assert.equal(dangling(workdir.database), 0, '恢复后没有悬空租约');
  const again = await restarted.cycle();
  assert.equal(again.status, 'completed');
  assert.deepEqual(again.status === 'completed' && again.value.items.map((item) => [item.id, item.noted]), [['quill-advisory-17', true]]);
  await restarted.close();
  assert.equal(dangling(workdir.database), 0);
  assert.deepEqual(unfinishedActions(workdir.database), []);
  assert.equal(validateNotes({ database: workdir.database, workspace: workdir.workspace }).passed, true);
});
