// 故障注入子进程：在虚拟时钟上运行 Perennis runtime，按配置在确定的位置 SIGKILL 自身或暂停。
// 注入点全部由本测试脚本安装（SQLite 临时触发器、Mock 脚本钩子、fs 打桩），不改变生产代码的行为。
import fs, { existsSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay, setImmediate } from 'node:timers/promises';
import { defaultModelBudget, NotesWorkspace, recordFeedItem, runRuntime } from '../../apps/runtime/src/runtime.ts';
import type { RuntimeSensor } from '../../apps/runtime/src/runtime.ts';
import { VirtualClock } from '../../packages/kernel/src/index.ts';
import { MockCognitionProvider } from '../../packages/providers/src/index.ts';
import { Storage } from '../../packages/storage/src/index.ts';
import type { ChildConfig } from './support.ts';
import { feedContent, feedTitle, goalScript } from './support.ts';

const config = JSON.parse(process.argv[2]) as ChildConfig;
const storage = new Storage(config.db);
const committed = new DatabaseSync(config.db, { readOnly: true });

/** 只读连接只看得到已提交的事务：这就是崩溃那一刻“已确认”的事件 */
function acknowledge(): void {
  if (!config.ackFile) return;
  const rows = committed.prepare('SELECT seq, id, type FROM events ORDER BY seq').all();
  writeFileSync(config.ackFile, JSON.stringify(rows));
}

function die(): never {
  acknowledge();
  process.kill(process.pid, 'SIGKILL');
  throw new Error('unreachable');
}

/** 同步等待：在途行动持有写锁期间，父进程的 stop 只能排在它后面 */
function hold(): void {
  if (config.holdFile) writeFileSync(config.holdFile, String(process.pid));
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 5_000;
  if (config.releaseFile) {
    while (!existsSync(config.releaseFile) && Date.now() < deadline) Atomics.wait(cell, 0, 0, 5);
  } else {
    Atomics.wait(cell, 0, 0, 300);
  }
}

storage.db.function('fault_die', () => die());
storage.db.function('fault_hold', () => { hold(); return 0; });
// 只在目标观察（config.target）的行动上触发，前面的观察照常完成
const onAction = (tool: string, call: string) => storage.db.exec(`
  CREATE TEMP TRIGGER fault_action BEFORE INSERT ON events
  WHEN NEW.type = 'action.completed' AND json_extract(NEW.payload, '$.tool') = '${tool}'
    AND NEW.correlation_id = '${config.target ?? ''}'
  BEGIN SELECT ${call}; END
`);

let beforeTurn: ((turn: number, prompt: string) => void) | undefined;
switch (config.fault) {
  case undefined:
    break;
  // 认知进行中：第二次模型请求已登记预算租约、尚未返回
  case 'cognition':
    beforeTurn = (turn, prompt) => { if (turn === 1 && prompt.includes(config.marker!)) die(); };
    break;
  // 行动执行中：目标能力已执行，证据与目标完成尚未提交
  case 'action':
    onAction('read_runtime_status', 'fault_die()');
    break;
  // 笔记写入中：临时文件已写完并 fsync，改名之前
  case 'note-tmp': {
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (String(to).endsWith(config.marker!)) die();
      return rename(from, to);
    };
    syncBuiltinESMExports();
    break;
  }
  // 笔记写入中：文件已改名就位，绑定与证据所在的事务尚未提交
  case 'note-commit':
    onAction('write_note', 'fault_die()');
    break;
  // 记忆 ingest 中：事件与快照帧已写入，目录（Catalog）行提交之前
  case 'ingest':
    storage.db.exec(`
      CREATE TEMP TRIGGER fault_ingest BEFORE INSERT ON event_catalog
      WHEN NEW.title LIKE '%${config.marker}%' BEGIN SELECT fault_die(); END
    `);
    break;
  // outbox 提交中：FTS 投影已写入，送达标记所在的事务尚未提交
  case 'outbox':
    storage.db.exec(`
      CREATE TEMP TRIGGER fault_outbox BEFORE UPDATE OF published ON memory_outbox
      WHEN NEW.published = 1 BEGIN SELECT fault_die(); END
    `);
    break;
  // stop 优先：行动在事务内暂停，父进程此时发出 stop
  case 'hold-action':
    onAction('read_runtime_status', 'fault_hold()');
    break;
  // stop 优先：模型请求在途（无事务），父进程发出 stop 后再放行
  case 'hold-request':
    beforeTurn = (turn, prompt) => { if (turn === 1 && prompt.includes(config.marker!)) hold(); };
    break;
  default:
    throw new Error(`Unknown fault ${config.fault}`);
}

const clock = new VirtualClock(config.startAt);
const notes = config.workspace ? new NotesWorkspace(config.workspace) : undefined;
const provider = new MockCognitionProvider(goalScript({ beforeTurn }));
// 信息源感知器：启动时依次摄入配置中的条目，每条一个事务
const sensors: RuntimeSensor[] = config.feeds?.length ? [{
  id: 'fault-feed',
  async run({ storage: target, clock: time }) {
    for (const label of config.feeds!) {
      recordFeedItem(target, { source: 'fixture', url: `https://example.invalid/${label}`, title: feedTitle(label),
        content: feedContent(label) }, time.now());
    }
  },
}] : [];
let finished = false;
const running = runRuntime(storage, {
  clock, sensors,
  autonomy: {
    provider, allowRuntimeStatus: true, allowSourceSnapshots: true, ...(notes ? { notes } : {}),
    ...(config.tokenBudget ? { tokenBudget: defaultModelBudget } : {}),
  },
}).finally(() => { finished = true; });

const budget = config.budgetMs ?? 60_000;
for (let elapsed = 0; elapsed < budget && !finished; elapsed += 250) {
  clock.advance(250);
  await setImmediate();
  await setImmediate();
  // 留出实时空隙：真实运行时大部分时间在睡眠，别的进程（如 perennis stop）才拿得到写锁
  await delay(1);
}
if (!finished) {
  // 注入点没有触发：以非零码结束，让父进程报告失败
  process.exitCode = 3;
  process.exit();
}
await running;
storage.close();
committed.close();
