// 故障注入测试的公共夹具：确定性的 Mock 脚本、子进程启动和虚拟时钟驱动。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { VirtualClock } from '../../packages/kernel/src/index.ts';
import type { MockScript, MockStep } from '../../packages/providers/src/index.ts';
import type { Storage } from '../../packages/storage/src/index.ts';

export const childScript = fileURLToPath(new URL('./child.ts', import.meta.url));

/** 子进程配置，以 JSON 传入 */
export interface ChildConfig {
  db: string;
  /** 笔记工作区；给出时启用 write_note 目标 */
  workspace?: string;
  /** 虚拟时钟起点 */
  startAt: number;
  /** 崩溃注入点，见 child.ts */
  fault?: string;
  /** 使用 token 预算（产生 model_dispatches 与并发租约） */
  tokenBudget?: boolean;
  /** 注入点只作用于这条观察（事件关联 ID） */
  target?: string;
  /** 注入点只作用于提示或路径包含该字符串的请求 */
  marker?: string;
  /** 子进程启动后由感知器摄入的信息源条目标签 */
  feeds?: string[];
  /** 崩溃点触发时把已提交事件写到这个文件 */
  ackFile?: string;
  /** 进入在途行动时创建的标记文件，以及等待父进程放行的文件 */
  holdFile?: string;
  releaseFile?: string;
  /** 运行到这么多虚拟毫秒仍未崩溃则以退出码 3 结束 */
  budgetMs?: number;
}

export interface ChildResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

export function spawnChild(config: ChildConfig, timeoutMs = 10_000) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', childScript, JSON.stringify(config)], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  const done = new Promise<ChildResult>((resolve) => child.on('exit', (code, signal) => {
    clearTimeout(timer);
    resolve({ code, signal, stderr });
  }));
  return { child, done };
}

export async function runChild(config: ChildConfig): Promise<ChildResult> {
  return spawnChild(config).done;
}

/** 崩溃点触发时由子进程通过只读连接导出的“已提交”事件 */
export function readAck(file: string): { seq: number; id: string; type: string }[] {
  return JSON.parse(readFileSync(file, 'utf8')) as { seq: number; id: string; type: string }[];
}

export function expectKilled(result: ChildResult): void {
  assert.equal(result.signal, 'SIGKILL', `子进程没有在注入点崩溃：code=${result.code}\n${result.stderr}`);
}

export const feedTitle = (label: string) => `Coolant pump vibration report ${label} exceeded the alarm threshold`;

export function feedContent(label: string): string {
  return `${feedTitle(label)}\n\nOperators recorded the event ${label} and scheduled an inspection.`;
}

export function slugFor(snapshot: string): string {
  return `n-${snapshot.slice(0, 12)}`;
}

export function noteFor(snapshot: string, title: string): string {
  const slug = slugFor(snapshot);
  return `---\nid: ${slug}\ntitle: ${title}\n---\n\n- ${title} [^1]\n\n[^1]: snap:${snapshot} "${title}"\n`;
}

/**
 * 确定性的目标脚本：先提出目标，被接受后调用目标能力，最后给出文本。
 * 已有被接受的目标时（恢复）直接调用能力。信息源观察在启用笔记时写一篇引用快照的笔记。
 */
export function goalScript(hooks: { beforeTurn?(turn: number, prompt: string): void } = {}): MockScript {
  return ({ prompt, turn, toolNames, outcomes }): MockStep => {
    hooks.beforeTurn?.(turn, prompt);
    const resumed = prompt.includes('Resume the existing accepted goal');
    const snapshot = /"snapshot":"([0-9a-f]{64})"/.exec(prompt)?.[1];
    const title = /"title":"([^"]+)"/.exec(prompt)?.[1];
    const observationId = /"observationId":"([^"]+)"/.exec(prompt)?.[1];
    const note = toolNames.includes('write_note') && snapshot && title;
    const source = !note && toolNames.includes('read_source_snapshot') && observationId;
    const capability = note ? 'write_note' : source ? 'read_source_snapshot' : 'read_runtime_status';
    const args = note ? { path: `notes/${slugFor(snapshot)}.md`, content: noteFor(snapshot, title) }
      : source ? { observationId } : {};
    const use = (): MockStep => ({ toolCalls: [{ name: capability, args }] });
    const last = outcomes.at(-1);
    if (turn === 0) {
      if (resumed || !toolNames.includes('propose_goal')) return use();
      return { toolCalls: [{ name: 'propose_goal', args: {
        title: 'Verify the observation', rationale: 'The observation needs a verified record.', capability,
        ...(note ? { notePath: `notes/${slugFor(snapshot)}.md` } : {}),
      } }] };
    }
    if (last?.name === 'propose_goal' && last.result && typeof last.result === 'object' &&
        !Array.isArray(last.result) && last.result.status === 'accepted') return use();
    return { text: 'done' };
  };
}

/** 推进虚拟时钟直到条件成立 */
export async function drive(clock: VirtualClock, until: () => boolean, { stepMs = 250, maxSteps = 200 } = {}): Promise<void> {
  for (let step = 0; step < maxSteps && !until(); step += 1) {
    clock.advance(stepMs);
    await setImmediate();
    await setImmediate();
  }
  assert.ok(until(), '在给定步数内没有达到期望状态');
}

export function count(storage: Storage, sql: string, ...params: (string | number)[]): number {
  return Number(storage.db.prepare(sql).get(...params)?.count ?? 0);
}

export function eventsOf(storage: Storage, type: string, correlationId?: string) {
  return storage.readEvents(0, 100_000).filter((event) => event.type === type &&
    (correlationId === undefined || event.correlationId === correlationId));
}
