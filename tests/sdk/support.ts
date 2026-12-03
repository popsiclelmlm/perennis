// SDK 测试的公共夹具：临时库、策略、计数工具、只读查询
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import type { VirtualClock } from '../../packages/kernel/src/index.ts';
import type { JsonValue } from '../../packages/protocol/src/index.ts';
import type { PolicyV2, ToolContext, ToolDefinition } from '../../packages/sdk/src/index.ts';

export function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-sdk-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function policy(overrides: Partial<PolicyV2> = {}): PolicyV2 {
  return {
    version: 2,
    budget: { daily: { units: 1_000 } },
    tools: { probe: { allow: true } },
    maxRisk: 'read',
    ...overrides,
  };
}

export interface Probe extends ToolDefinition<{ n?: number }, JsonValue> {
  calls: number;
  contexts: ToolContext[];
}

/** 计数工具：execute 被调用的次数记在 calls 上；behave 可替换执行逻辑 */
export function probe(overrides: Partial<ToolDefinition<{ n?: number }, JsonValue>> = {},
  behave?: (args: { n?: number }, ctx: ToolContext) => Promise<{ value: JsonValue; consumed?: Record<string, number> }>): Probe {
  const tool: Probe = {
    name: 'probe',
    description: 'Counts calls.',
    parameters: { type: 'object', properties: { n: { type: 'integer', minimum: 0 } }, additionalProperties: false },
    risk: 'read',
    idempotent: true,
    calls: 0,
    contexts: [],
    async execute(args, ctx) {
      tool.calls += 1;
      tool.contexts.push(ctx);
      return behave ? behave(args, ctx) : { value: { ok: true, n: args.n ?? null } };
    },
    ...overrides,
  };
  return tool;
}

export function readEvents(database: string): { seq: number; id: string; type: string; correlation_id: string | null;
  causation_id: string | null; payload: Record<string, JsonValue> }[] {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    return (db.prepare('SELECT seq,id,type,correlation_id,causation_id,payload FROM events ORDER BY seq').all() as
      { seq: number; id: string; type: string; correlation_id: string | null; causation_id: string | null; payload: string }[])
      .map((row) => ({ ...row, payload: JSON.parse(row.payload) as Record<string, JsonValue> }));
  } finally {
    db.close();
  }
}

export function query<T = Record<string, unknown>>(database: string, sql: string, ...params: (string | number)[]): T[] {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    // node:sqlite 的行对象没有原型，展开成普通对象便于 deepEqual
    return db.prepare(sql).all(...params).map((row) => ({ ...row })) as T[];
  } finally {
    db.close();
  }
}

export const typesOf = (database: string) => readEvents(database).map((event) => event.type);

/** 断言 expected 按顺序出现在 actual 里（允许中间夹别的事件） */
export function isSubsequence(expected: readonly string[], actual: readonly string[]): boolean {
  let index = 0;
  for (const item of actual) if (item === expected[index]) index += 1;
  return index === expected.length;
}

/** 推进虚拟时钟直到条件成立；每步之间让出事件循环，让心跳等定时任务跑完 */
export async function drive(clock: VirtualClock, until: () => boolean, { stepMs = 100, maxSteps = 500 } = {}): Promise<void> {
  for (let step = 0; step < maxSteps && !until(); step += 1) {
    clock.advance(stepMs);
    for (let spin = 0; spin < 5; spin += 1) await setImmediate();
  }
  if (!until()) throw new Error('Condition not reached while driving the virtual clock');
}
