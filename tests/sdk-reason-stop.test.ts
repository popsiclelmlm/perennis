// SDK 回归（B4-a 巡检示例的 stop 验收发现）：推理途中被 stop，run 先返回 aborted，
// provider 收尾时才上报用量。close() 必须等推理收尾，模型子租约和运行父租约都要结算，不能悬空。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { VirtualClock } from '../packages/kernel/src/index.ts';
import { MockCognitionProvider } from '../packages/providers/src/index.ts';
import { createAgentHost } from '../packages/sdk/src/index.ts';
import { drive, policy, probe, query, readEvents, tempDir } from './sdk/support.ts';

test('推理中的工具调用在途时被 stop：close() 等推理收尾，模型与运行租约全部结算', async (t) => {
  const database = join(tempDir(t), 'agent.sqlite');
  const clock = new VirtualClock(Date.UTC(2026, 11, 1, 8));
  const options = {
    database, identity: 'reason-stop', clock, timing: { heartbeatMs: 100, leaseMs: 1_000 },
    policy: policy({ budget: { daily: { units: 100, modelCalls: 10 }, perRun: { units: 10, modelCalls: 5 } } }),
  };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered = false;
  const tool = probe({}, async () => {
    entered = true;
    await gate;
    return { value: { ok: true } };
  });
  const host = createAgentHost(options);
  host.registerTool(tool);
  await host.start();
  // 第 0 轮调用工具；工具在途时被 stop，之后 Mock 在下一轮开始前发现中止并在 finally 里上报用量
  const provider = new MockCognitionProvider(({ turn }) => (turn === 0 ? { toolCalls: [{ name: 'probe', args: {} }] } : { text: 'done' }));
  const running = host.run('reason', (ctx) => ctx.reason({ provider, prompt: 'probe once', tools: ['probe'] }));
  await drive(clock, () => entered);
  const operator = createAgentHost(options);
  operator.control('stop');
  await operator.close();
  await drive(clock, () => readEvents(database).some((event) => event.type === 'run.finished'));
  const result = await running;
  assert.deepEqual([result.status, result.status === 'aborted' ? result.reason : undefined], ['aborted', 'stopped']);
  // 推理还在收尾（工具在途）；放行工具后立即 close，close 必须等推理收尾完再关库
  release();
  await host.close();
  assert.equal(tool.calls, 1);
  assert.deepEqual(query(database, 'SELECT capability FROM resource_leases WHERE actual IS NULL'), []);
  assert.deepEqual(query(database, "SELECT status FROM model_dispatches"), [{ status: 'settled' }]);
  const events = readEvents(database);
  const finished = events.find((event) => event.type === 'run.finished')!;
  const parent = String((events.find((event) => event.type === 'run.started')!.payload as { leaseId: string }).leaseId);
  assert.ok(events.some((event) => event.type === 'resource.settled' && event.payload.id === parent && event.seq > finished.seq),
    '父租约应在迟到的模型用量结算之后结算');
});
