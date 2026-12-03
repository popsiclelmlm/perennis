import { AttentionPolicy } from './attention.ts';
import type { JsonValue } from '@perennis/protocol';
import type { Storage } from '@perennis/storage';
import type { NotesWorkspace } from './notes.ts';

/** 等待认知处理的一条观察 */
export interface PendingItem {
  observationSeq: number;
  /** 观察事件时间 */
  at: number;
  source?: string;
  payload?: JsonValue;
}

export interface WakePlan {
  /** 本次唤醒处理的观察；可以为空（只丢弃、不唤醒） */
  observationSeqs: number[];
  reason: string;
  /** 不值得处理、直接结束的观察 */
  dropped?: { observationSeq: number; reason: string }[];
}

/** 策略做决定时可以读取的运行时状态 */
export interface PlanningContext {
  storage: Storage;
  notes?: NotesWorkspace;
  /** 当日剩余预算比例（0–1） */
  budgetRemaining: number;
}

/**
 * 决策策略：决定何时唤醒认知、一次处理哪些观察。
 * Perennis 与对照基线只在这一层不同，能力、校验和预算完全共用。
 */
export interface DecisionPolicy {
  readonly id: string;
  plan(pending: readonly PendingItem[], now: number, context?: PlanningContext): WakePlan | undefined;
}

/** 现有行为：每条观察到达后立即单独唤醒一次 */
export class ImmediatePolicy implements DecisionPolicy {
  readonly id = 'immediate';

  plan(pending: readonly PendingItem[]): WakePlan | undefined {
    const [first] = pending;
    return first && { observationSeqs: [first.observationSeq], reason: 'observation' };
  }
}

/**
 * cron 基线：每隔固定时间把期间累积的观察打包成一次唤醒；没有新观察时不调用模型。
 * 时间格点从第一次调用 plan 的时刻开始计算。
 */
export class CronPolicy implements DecisionPolicy {
  readonly id: string;
  private readonly intervalMs: number;
  private readonly maxItems: number;
  private nextAt: number | undefined;

  constructor(intervalMs: number, maxItems = 20) {
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) throw new RangeError('Invalid cron interval');
    if (!Number.isSafeInteger(maxItems) || maxItems < 1) throw new RangeError('Invalid batch size');
    this.intervalMs = intervalMs;
    this.maxItems = maxItems;
    this.id = `cron-${Math.round(intervalMs / 60_000)}m`;
  }

  plan(pending: readonly PendingItem[], now: number): WakePlan | undefined {
    this.nextAt ??= now + this.intervalMs;
    if (now < this.nextAt) return undefined;
    // 跳过错过的格点，保证每个格点最多唤醒一次
    this.nextAt += (Math.floor((now - this.nextAt) / this.intervalMs) + 1) * this.intervalMs;
    if (!pending.length) return undefined;
    return { observationSeqs: pending.slice(0, this.maxItems).map((item) => item.observationSeq), reason: 'interval' };
  }
}

/**
 * 按名称创建策略：
 *   perennis   注意力门（打分、丢弃、攒批）
 *   immediate  每条观察立即单独唤醒（即关闭注意力门的消融对照）
 *   cron-<N>m  基线：每 N 分钟打包一次
 */
export function policyFromName(name: string): DecisionPolicy {
  if (name === 'perennis') return new AttentionPolicy();
  // 调参用变体：perennis-w<分钟>，只改时间窗
  const windowed = /^perennis-w(\d{1,4})$/.exec(name);
  if (windowed) return new AttentionPolicy({ windowMs: Number(windowed[1]) * 60_000 });
  if (name === 'immediate' || name === 'perennis-noattn') return new ImmediatePolicy();
  const cron = /^cron-(\d{1,4})m$/.exec(name);
  if (cron && Number(cron[1]) > 0) return new CronPolicy(Number(cron[1]) * 60_000);
  throw new Error(`Unknown decision policy ${name}`);
}
