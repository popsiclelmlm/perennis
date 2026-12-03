// 信息监控示例的 kill -9 子进程（沿用 sdk-child.ts 的做法：注入点由测试通过 hooks 安装，不改示例代码）。
//   before：第一次 notes.write 的 execute 开始时（action.intended 已提交、笔记尚未写盘）导出已提交事件并 SIGKILL 自身
//   after：第一次 notes.write 写盘之后、返回之前导出并 SIGKILL 自身
import { writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { VirtualClock } from '../../packages/kernel/src/index.ts';
import { openScenarioMonitor } from '../../examples/info-monitor/src/scenario.ts';
import type { Workdir } from '../../examples/info-monitor/src/scenario.ts';

export interface InfoMonitorChildConfig {
  workdir: Workdir;
  cassettes: string;
  mode: 'before' | 'after';
  startAt: number;
  ackFile: string;
}

const config = JSON.parse(process.argv[2]) as InfoMonitorChildConfig;

function die(): never {
  const committed = new DatabaseSync(config.workdir.database, { readOnly: true });
  writeFileSync(config.ackFile, JSON.stringify(committed.prepare('SELECT seq, id, type FROM events ORDER BY seq').all()));
  process.kill(process.pid, 'SIGKILL');
  throw new Error('unreachable');
}

const monitor = await openScenarioMonitor({
  workdir: config.workdir, cassettes: config.cassettes, clock: new VirtualClock(config.startAt),
  hooks: {
    beforeExecute(tool) {
      if (config.mode === 'before' && tool === 'notes.write') die();
    },
    afterWrite() {
      if (config.mode === 'after') die();
    },
  },
}, config.startAt);
await monitor.cycle();
await monitor.close();
process.exitCode = 3;
