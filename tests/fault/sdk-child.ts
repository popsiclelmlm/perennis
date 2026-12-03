// SDK 故障注入子进程（沿用 child.ts 的做法：注入点由测试脚本安装，不改生产代码）。
//   crash：工具 execute 开始时（action.intended 已提交、execute 尚未返回）导出已提交事件并 SIGKILL 自身
//   stop：工具 execute 写出 holdFile 后无视 signal 等待 1.5 秒；父进程从另一个连接发 stop，
//         子进程把运行结果、结束时刻和 stop 之后再次调用工具的结果写到 resultFile
import { writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { VirtualClock } from '../../packages/kernel/src/index.ts';
import { createAgentHost } from '../../packages/sdk/src/index.ts';
import type { ToolOutcome } from '../../packages/sdk/src/index.ts';

export interface SdkChildConfig {
  db: string;
  mode: 'crash' | 'stop';
  /** crash 模式用虚拟时钟起点；stop 模式用系统时钟 */
  startAt?: number;
  heartbeatMs: number;
  leaseMs: number;
  ackFile?: string;
  holdFile?: string;
  resultFile?: string;
}

const config = JSON.parse(process.argv[2]) as SdkChildConfig;
const policy = {
  version: 2 as const, budget: { daily: { units: 100 }, perRun: { units: 10 } }, tools: { probe: { allow: true } }, maxRisk: 'medium' as const,
};
const host = createAgentHost({
  database: config.db, identity: 'fault', policy, timing: { heartbeatMs: config.heartbeatMs, leaseMs: config.leaseMs },
  ...(config.mode === 'crash' ? { clock: new VirtualClock(config.startAt ?? 0) } : {}),
});

function die(): never {
  if (config.ackFile) {
    const committed = new DatabaseSync(config.db, { readOnly: true });
    writeFileSync(config.ackFile, JSON.stringify(committed.prepare('SELECT seq, id, type FROM events ORDER BY seq').all()));
  }
  process.kill(process.pid, 'SIGKILL');
  throw new Error('unreachable');
}

host.registerTool({
  name: 'probe',
  description: 'A side-effecting call whose outcome the fault test controls.',
  parameters: { type: 'object', properties: { attempt: { type: 'integer' } }, additionalProperties: false },
  risk: 'medium',
  idempotent: false,
  timeoutMs: 10_000,
  async execute() {
    if (config.mode === 'crash') die();
    writeFileSync(config.holdFile!, String(process.pid));
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    return { value: 'late' };
  },
});

await host.start();
let afterStop: ToolOutcome | undefined;
let bodyDone!: () => void;
const body = new Promise<void>((resolve) => { bodyDone = resolve; });
const result = await host.run('fault', async (ctx) => {
  try {
    await ctx.callTool('probe', { attempt: 1 });
    afterStop = await ctx.callTool('probe', { attempt: 2 });
  } finally {
    bodyDone();
  }
});
const endedAt = Date.now();
await body;
await host.close();
if (config.resultFile) writeFileSync(config.resultFile, JSON.stringify({ result, endedAt, afterStop }));
