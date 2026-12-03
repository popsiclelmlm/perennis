import { createHash } from 'node:crypto';
import type { JsonValue } from '@perennis/protocol';
import type { Storage } from '@perennis/storage';
import { normalizeText } from './notes.ts';
import type { DecisionPolicy, PendingItem, PlanningContext, WakePlan } from './policy.ts';
import { asFeedItem, feedSensorSource } from './snapshots.ts';

export interface AttentionWeights {
  novelty: number;
  source: number;
  goalRelevance: number;
  freshToNotes: number;
}

export interface AttentionConfig {
  /** 入队阈值 θ */
  threshold: number;
  /** 当日预算剩余不足 lowBudget 时使用的阈值 */
  degradedThreshold: number;
  lowBudget: number;
  /** 第一项入队后最多等待的时间（毫秒） */
  windowMs: number;
  /** 分数达到这个值的条目入队后立即唤醒，不等时间窗 */
  urgentScore: number;
  /** 攒满多少项立即唤醒 */
  batchSize: number;
  /** 一次唤醒最多处理的条数 */
  maxBatch: number;
  weights: AttentionWeights;
  sourceWeights: Record<string, number>;
  defaultSourceWeight: number;
  /** 新颖度比较的时间范围（毫秒） */
  noveltyHorizonMs: number;
  /** 年龄衰减的时间常数（小时） */
  ageScaleHours: number;
  /** 每个估算 token 的分数代价 */
  costPerToken: number;
}

export const defaultAttention: AttentionConfig = {
  // 在两个合成开发场景上调定：真实条目最低 0.316，除首条外的噪声最高 0.30（见 docs/reports/g1-attention-vs-cron.md）
  threshold: 0.31,
  degradedThreshold: 0.6,
  lowBudget: 0.2,
  windowMs: 30 * 60_000,
  urgentScore: 0.6,
  batchSize: 5,
  maxBatch: 20,
  weights: { novelty: 0.45, source: 0.25, goalRelevance: 0.2, freshToNotes: 0.1 },
  sourceWeights: {},
  defaultSourceWeight: 0.5,
  noveltyHorizonMs: 30 * 86_400_000,
  ageScaleHours: 48,
  costPerToken: 0.00005,
};

export interface AttentionFeatures {
  [key: string]: JsonValue;
  kind: 'feed' | 'passthrough';
  /** MinHash 签名（32 个 8 位十六进制数拼接） */
  minhash: string;
  novelty: number;
  noteOverlap: number;
  goalRelevance: number;
  sourceWeight: number;
  ageHours: number;
  costEstimate: number;
}

function tokens(text: string): string[] {
  return normalizeText(text).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((token) => token.length > 1);
}

const permutations = 32;

/**
 * 词集合的 MinHash 签名：两个签名相同位置相等的比例，是两段文本词集合 Jaccard 相似度的无偏估计。
 * 每个词只哈希一次，再用双重哈希派生 32 个排列。
 */
export function minhash(text: string): number[] {
  const signature = new Array<number>(permutations).fill(0xffffffff);
  for (const token of new Set(tokens(text))) {
    const digest = createHash('sha256').update(token).digest();
    const first = digest.readUInt32BE(0);
    const second = digest.readUInt32BE(4) | 1;
    for (let index = 0; index < permutations; index += 1) {
      const value = (first + Math.imul(index, second)) >>> 0;
      if (value < signature[index]) signature[index] = value;
    }
  }
  return signature;
}

export function encodeMinhash(signature: readonly number[]): string {
  return signature.map((value) => value.toString(16).padStart(8, '0')).join('');
}

export function decodeMinhash(encoded: string): number[] {
  return Array.from({ length: encoded.length / 8 }, (_, index) => parseInt(encoded.slice(index * 8, index * 8 + 8), 16));
}

/** 估计的 Jaccard 相似度：0 表示没有共同的词，1 表示词集合相同 */
export function similarity(left: readonly number[], right: readonly number[]): number {
  let equal = 0;
  for (let index = 0; index < permutations; index += 1) if (left[index] === right[index]) equal += 1;
  return equal / permutations;
}

function jaccard(left: readonly string[], right: readonly string[]): number {
  if (!left.length || !right.length) return 0;
  const a = new Set(left);
  const b = new Set(right);
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return shared / (a.size + b.size - shared);
}

function round(value: number): number {
  return Math.round(value * 1e4) / 1e4;
}

/**
 * 注意力门：用确定性特征给每条新观察打分，低于阈值的丢弃，入队的观察攒批后唤醒。
 * 非信息源观察（操作员消息、白名单文件变化）不打分，入队后立即唤醒。
 */
export class AttentionPolicy implements DecisionPolicy {
  readonly id = 'attention';
  private readonly config: AttentionConfig;

  constructor(config: Partial<AttentionConfig> = {}) {
    this.config = { ...defaultAttention, ...config, weights: { ...defaultAttention.weights, ...config.weights } };
  }

  plan(pending: readonly PendingItem[], now: number, context?: PlanningContext): WakePlan | undefined {
    if (!context) throw new Error('The attention policy needs a planning context');
    const decisions = this.decide(pending, now, context);
    const dropped = pending.filter((item) => decisions.get(item.observationSeq)?.decision === 'dropped')
      .map((item) => ({ observationSeq: item.observationSeq, reason: 'attention_dropped' }));
    const queued = pending.filter((item) => decisions.get(item.observationSeq)?.decision === 'queued');
    const none = { observationSeqs: [], reason: 'attention', dropped };
    if (!queued.length || context.budgetRemaining <= 0) return dropped.length ? none : undefined;

    const urgent = queued.some((item) => {
      const decision = decisions.get(item.observationSeq)!;
      return decision.kind === 'passthrough' || decision.score >= this.config.urgentScore;
    });
    const oldest = Math.min(...queued.map((item) => decisions.get(item.observationSeq)!.decidedAt));
    const full = queued.length >= this.config.batchSize;
    if (!urgent && !full && now - oldest < this.config.windowMs) return dropped.length ? none : undefined;
    return {
      observationSeqs: queued.slice(0, this.config.maxBatch).map((item) => item.observationSeq),
      reason: urgent ? 'urgent' : full ? 'batch_full' : 'window_elapsed',
      dropped,
    };
  }

  private decide(pending: readonly PendingItem[], now: number, context: PlanningContext) {
    const { storage } = context;
    const known = new Map<number, { decision: string; kind: string; decidedAt: number; score: number }>();
    const read = storage.db.prepare(`
      SELECT decision, json_extract(features, '$.kind') AS kind, decided_at, score FROM attention_items WHERE observation_seq = ?
    `);
    const fresh: PendingItem[] = [];
    for (const item of pending) {
      const row = read.get(item.observationSeq) as { decision: string; kind: string; decided_at: number; score: number } | undefined;
      if (row) known.set(item.observationSeq, { decision: row.decision, kind: row.kind, decidedAt: row.decided_at, score: row.score });
      else fresh.push(item);
    }
    if (!fresh.length) return known;

    const threshold = context.budgetRemaining < this.config.lowBudget ? this.config.degradedThreshold : this.config.threshold;
    const seen = (storage.db.prepare(`
      SELECT json_extract(features, '$.minhash') AS minhash FROM attention_items
      WHERE decided_at >= ? AND json_extract(features, '$.kind') = 'feed'
    `).all(now - this.config.noveltyHorizonMs) as { minhash: string }[]).map((row) => decodeMinhash(row.minhash));
    const noteTitles = (context.notes?.list() ?? []).map((note) => tokens(note.title));
    const goalTitles = (storage.db.prepare(`SELECT title FROM goals WHERE status = 'accepted'`).all() as { title: string }[])
      .map((goal) => tokens(goal.title));
    const insert = storage.db.prepare(`
      INSERT INTO attention_items (observation_seq, features, score, decision, decided_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(observation_seq) DO NOTHING
    `);

    for (const item of fresh) {
      const feed = item.source === feedSensorSource && item.payload !== undefined ? asFeedItem(item.payload) : undefined;
      let features: AttentionFeatures;
      let score: number;
      if (!feed) {
        features = { kind: 'passthrough', minhash: '', novelty: 1, noteOverlap: 0, goalRelevance: 0, sourceWeight: 1, ageHours: 0, costEstimate: 0 };
        score = 1;
      } else {
        const event = storage.db.prepare('SELECT id FROM events WHERE seq=?').get(item.observationSeq);
        const owner = storage.readRuntime()?.identity_id;
        const content = owner && typeof event?.id === 'string' ? storage.memory.readFeed(owner, event.id, feed.snapshot) : undefined;
        const text = `${feed.title}\n${typeof content === 'string' ? content : ''}`;
        const hash = minhash(text);
        const titleTokens = tokens(feed.title);
        const novelty = 1 - seen.reduce((max, other) => Math.max(max, similarity(hash, other)), 0);
        const noteOverlap = noteTitles.reduce((max, title) => Math.max(max, jaccard(titleTokens, title)), 0);
        const goalRelevance = goalTitles.reduce((max, title) => Math.max(max, jaccard(titleTokens, title)), 0);
        const sourceWeight = this.config.sourceWeights[feed.source] ?? this.config.defaultSourceWeight;
        const ageHours = Math.max(0, (now - item.at) / 3_600_000);
        const costEstimate = Math.ceil(feed.bytes / 4);
        const { weights } = this.config;
        const value = weights.novelty * novelty + weights.source * sourceWeight + weights.goalRelevance * goalRelevance +
          weights.freshToNotes * (1 - noteOverlap);
        score = value * Math.exp(-ageHours / this.config.ageScaleHours) - this.config.costPerToken * costEstimate;
        features = {
          kind: 'feed', minhash: encodeMinhash(hash), novelty: round(novelty), noteOverlap: round(noteOverlap),
          goalRelevance: round(goalRelevance), sourceWeight, ageHours: round(ageHours), costEstimate,
        };
        seen.push(hash);
      }
      const decision = score >= threshold ? 'queued' : 'dropped';
      insert.run(item.observationSeq, JSON.stringify(features), round(score), decision, now);
      known.set(item.observationSeq, { decision, kind: features.kind, decidedAt: now, score });
    }
    return known;
  }
}

/** 读取当日剩余预算比例（0–1），按 UTC 自然日 */
export function budgetRemaining(storage: Storage, now: number): number {
  const state = storage.readRuntime();
  if (!state || state.daily_budget <= 0) return 0;
  const period = new Date(now).toISOString().slice(0, 10);
  const used = Number(storage.db.prepare('SELECT COALESCE(SUM(COALESCE(actual, reserved)), 0) AS used FROM resource_leases WHERE period = ? AND parent_id IS NULL')
    .get(period)?.used ?? 0);
  return Math.max(0, (state.daily_budget - used) / state.daily_budget);
}
