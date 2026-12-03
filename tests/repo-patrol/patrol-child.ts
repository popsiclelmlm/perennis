// 仓库巡检的故障注入子进程（沿用 tests/fault/sdk-child.ts 的做法：注入点由测试装在工具上，不改示例代码）。
//   crash：第 faultCall 次 repo.read_file 开始执行时（action.intended 已提交、execute 尚未返回）导出已提交事件并 SIGKILL 自身
//   stop：第 faultCall 次 repo.read_file 写出 holdFile 后无视 signal 等 1.5 秒；父进程从另一个连接发 stop，
//         子进程把运行结果和结束时刻写到 resultFile
import { writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runPatrol } from '../../examples/repo-patrol/agent.ts';
import { VirtualClock } from '../../packages/kernel/src/index.ts';

export interface PatrolChildConfig {
  db: string;
  outDir: string;
  mode: 'crash' | 'stop';
  faultCall: number;
  heartbeatMs: number;
  leaseMs: number;
  /** crash 模式用虚拟时钟起点；stop 模式用系统时钟 */
  startAt?: number;
  ackFile?: string;
  holdFile?: string;
  resultFile?: string;
}

const config = JSON.parse(process.argv[2]) as PatrolChildConfig;

function die(): never {
  if (config.ackFile) {
    const committed = new DatabaseSync(config.db, { readOnly: true });
    writeFileSync(config.ackFile, JSON.stringify(committed.prepare('SELECT seq, id, type FROM events ORDER BY seq').all()));
  }
  process.kill(process.pid, 'SIGKILL');
  throw new Error('unreachable');
}

let reads = 0;
const { result } = await runPatrol({
  database: config.db, outDir: config.outDir, timing: { heartbeatMs: config.heartbeatMs, leaseMs: config.leaseMs },
  ...(config.mode === 'crash' ? { clock: new VirtualClock(config.startAt ?? 0) } : {}),
  instrument: (tool) => (tool.name !== 'repo.read_file' ? tool : {
    ...tool,
    async execute(args, ctx) {
      reads += 1;
      if (reads === config.faultCall) {
        if (config.mode === 'crash') die();
        writeFileSync(config.holdFile!, String(process.pid));
        await new Promise((resolve) => setTimeout(resolve, 1_500));
      }
      return tool.execute(args, ctx);
    },
  }),
});
if (config.resultFile) writeFileSync(config.resultFile, JSON.stringify({ result: { status: result.status, ...('reason' in result ? { reason: result.reason } : {}) }, endedAt: Date.now() }));
