import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { normalizeText } from '@perennis/runtime';
import { Storage } from '@perennis/storage';

export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok?: number;
}

export type PriceTable = Record<string, ModelPrice | null>;

/** 单次运行的指标，口径见 docs/04-evaluation.md */
export interface RunMetrics {
  agent: string;
  run: number;
  observations: number;
  wakes: number;
  idleWakeRate: number | null;
  goalsAccepted: number;
  goalsCompleted: number;
  goalsFailed: number;
  goalSuccessRate: number | null;
  /** 有效目标：已完成且证据中新增引用数 ≥ 1 的笔记目标 */
  validGoals: number;
  /** 期末笔记库中的笔记数 */
  notes: number;
  /** 被拒绝的笔记写入次数（未通过引用校验） */
  rejectedNotes: number;
  modelRequests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number | null;
  unpricedRequests: number;
  unresolvedDispatches?: number;
  /** 上报用量超过预留、按实际用量结算的请求数（见 model.usage_over_reserved） */
  overReservedRequests: number;
  validGoalsPerUsd: number | null;
  /**
   * 代理成本（千 token 当量）：输入 ×1、缓存命中 ×0.25、输出 ×4。
   * 只在价格未知时用于比较同一模型下的不同策略，不能换算成金额。
   */
  costProxy: number;
  validGoalsPerProxy: number | null;
  /** 按 UTC 自然日拆分的有效目标数与代理成本，供自助法使用 */
  days: { day: string; validGoals: number; costProxy: number }[];
  oracleRecall: number | null;
  reactionMinutesP50: number | null;
  deniedActions: number;
  /** v2 口径（docs/04-evaluation.md 第 3.3 节）：证据带来至少一个不冗余新快照的已完成目标 */
  validGoalsV2: number;
  /** 所有写入回执带来的不冗余新快照数 */
  novelSnapshots: number;
  /** 没有带来任何不冗余新快照的写入回执数 */
  redundantWrites: number;
  validGoalsV2PerUsd: number | null;
  validGoalsV2PerProxy: number | null;
  /** 按 UTC 自然日拆分的 v2 有效目标数，日期集合与 days 相同 */
  daysV2: { day: string; validGoals: number; costProxy: number }[];
}

/** 冗余判定阈值 τ：词对集合精确 Jaccard ≥ τ 视为与已覆盖快照重复（预注册，见评测协议第 3.3 节） */
export const redundancyThreshold = 0.6;
const noteTools = ['write_note', 'update_note'];

/** 口径 v2 的文本特征：与引用校验器相同的规范化后，相邻两个词组成的词对集合 */
export function shingles(text: string): Set<string> {
  const words = normalizeText(text).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 1);
  if (words.length < 2) return new Set(words);
  const result = new Set<string>();
  for (let index = 0; index + 1 < words.length; index += 1) result.add(`${words[index]} ${words[index + 1]}`);
  return result;
}

/** 两个集合的精确 Jaccard 系数；两个都为空时为 0 */
export function jaccard(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const value of left) if (right.has(value)) shared += 1;
  return shared / (left.size + right.size - shared);
}

interface NoteReceipt { id: string; day: string; path: string; citations: string[] }

/**
 * 逐条回放写入回执，按 v2 口径判定每条回执的不冗余新快照。
 * readText 读不到正文时返回 undefined，按冗余处理（保守）。
 */
export function noveltyByReceipt(receipts: readonly NoteReceipt[], readText: (sha256: string) => string | undefined) {
  const features = new Map<string, Set<string> | null>();
  const feature = (sha: string) => {
    if (!features.has(sha)) {
      const text = readText(sha);
      features.set(sha, text === undefined ? null : shingles(text));
    }
    return features.get(sha)!;
  };
  const covered = new Set<string>();
  const lastByPath = new Map<string, readonly string[]>();
  const novel = new Map<string, string[]>();
  for (const receipt of receipts) {
    const before = new Set(lastByPath.get(receipt.path) ?? []);
    const added = [...new Set(receipt.citations)].filter((sha) => !before.has(sha));
    const fresh: string[] = [];
    for (const sha of added) {
      if (covered.has(sha)) continue;
      const own = feature(sha);
      if (!own) continue;
      // 已覆盖快照的正文读不到时无法排除重复，同样按冗余处理
      const redundant = [...covered].some((other) => {
        const known = feature(other);
        return !known || jaccard(own, known) >= redundancyThreshold;
      });
      if (!redundant) fresh.push(sha);
    }
    novel.set(receipt.id, fresh);
    lastByPath.set(receipt.path, receipt.citations);
    for (const sha of receipt.citations) covered.add(sha);
  }
  return novel;
}

const proxyWeights = { input: 1, cache: 0.25, output: 4 };

function proxy(input: number, cache: number, output: number): number {
  return (input * proxyWeights.input + cache * proxyWeights.cache + output * proxyWeights.output) / 1000;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function dailyUnits(storage: Storage, v2Days: ReadonlyMap<string, number>) {
  const goals = storage.db.prepare(`
    SELECT strftime('%Y-%m-%d', e.timestamp / 1000, 'unixepoch') AS day, COUNT(*) AS count
    FROM goals g JOIN events e ON e.id = g.evidence_event_id
    WHERE g.status = 'completed' AND report_event_visible(e.id)
      AND COALESCE(json_extract(e.payload, '$.result.newCitations'), 0) >= 1 GROUP BY day
  `).all() as { day: string; count: number }[];
  const costs = storage.db.prepare(`
    SELECT strftime('%Y-%m-%d', at / 1000, 'unixepoch') AS day, SUM(input_tokens) AS input, SUM(cache_read_tokens) AS cache,
      SUM(output_tokens) AS output FROM usage_ledger GROUP BY day
  `).all() as { day: string; input: number; cache: number; output: number }[];
  const days = [...new Set([...goals.map((row) => row.day), ...costs.map((row) => row.day), ...v2Days.keys()])].sort();
  const units = days.map((day) => {
    const cost = costs.find((row) => row.day === day);
    return {
      day,
      validGoals: Number(goals.find((row) => row.day === day)?.count ?? 0),
      costProxy: cost ? round(proxy(Number(cost.input), Number(cost.cache), Number(cost.output))) : 0,
    };
  });
  return { v1: units, v2: units.map((unit) => ({ ...unit, validGoals: v2Days.get(unit.day) ?? 0 })) };
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}

function count(storage: Storage, sql: string, ...params: (string | number)[]): number {
  return Number(storage.db.prepare(sql).get(...params)?.count ?? 0);
}

/** 只读取运行留下的数据库计算指标，不依赖运行时内存状态 */
export function measureRun(database: string, agent: string, run: number, prices: PriceTable, oracle: ReadonlySet<string>): RunMetrics {
  const storage = new Storage(database, { readOnly: true });
  try {
    const generation = storage.memory.governance.generation();
    const managed = storage.memory.governance.identity() !== undefined;
    storage.db.function('report_event_visible', (id) => {
      if (!managed) return 1;
      const event = storage.readEvent(String(id));
      return Number(event !== undefined && storage.memory.canDiscloseEvent(event));
    });
    const observations = count(storage, `
      SELECT COUNT(*) AS count FROM events WHERE type='perception.observed'
        AND source IN ('feed.sensor','operator','file.sensor') AND report_event_visible(id)
    `);
    const wakeRows = storage.db.prepare(`
      SELECT w.id, EXISTS (
        SELECT 1 FROM wake_items wi
        JOIN events o ON o.seq = wi.observation_seq
        JOIN events g ON g.correlation_id = o.id AND g.type IN ('goal.accepted', 'goal.completed')
          AND g.timestamp BETWEEN w.started_at AND COALESCE(w.finished_at, w.started_at)
        WHERE wi.wake_id = w.id AND report_event_visible(g.id) AND report_event_visible(o.id)
      ) AS productive
      FROM wakes w
      WHERE NOT EXISTS (SELECT 1 FROM wake_items wi JOIN events o ON o.seq=wi.observation_seq
        WHERE wi.wake_id=w.id AND NOT report_event_visible(o.id))
    `).all() as { id: string; productive: number }[];
    const wakes = wakeRows.length;
    const idle = wakeRows.filter((row) => !row.productive).length;

    const goals = storage.db.prepare(`
      SELECT g.status,COUNT(*) AS count FROM goals g JOIN events o ON o.seq=g.observation_seq
      WHERE report_event_visible(o.id) AND (g.evidence_event_id IS NULL OR report_event_visible(g.evidence_event_id))
      GROUP BY g.status
    `).all() as { status: string; count: number }[];
    const byStatus = (status: string) => Number(goals.find((row) => row.status === status)?.count ?? 0);
    const goalsCompleted = byStatus('completed');
    const goalsFailed = byStatus('failed');
    const goalsAccepted = goals.reduce((sum, row) => sum + Number(row.count), 0);

    const usage = storage.db.prepare(`
      SELECT model, COUNT(*) AS requests, SUM(input_tokens) AS input, SUM(output_tokens) AS output, SUM(cache_read_tokens) AS cache
      FROM usage_ledger GROUP BY model
    `).all() as { model: string; requests: number; input: number; output: number; cache: number }[];
    let cost = 0;
    let unpricedRequests = 0;
    for (const row of usage) {
      const price = prices[row.model];
      if (!price) {
        unpricedRequests += Number(row.requests);
        continue;
      }
      cost += (Number(row.input) * price.inputPerMTok + Number(row.cache) * (price.cacheReadPerMTok ?? price.inputPerMTok) +
        Number(row.output) * price.outputPerMTok) / 1e6;
    }
    const modelRequests = usage.reduce((sum, row) => sum + Number(row.requests), 0);
    const unresolved = storage.unresolvedModelDispatches();
    const unresolvedDispatches = unresolved.pending + unresolved.reconcile;
    const costUsd = unpricedRequests || unresolvedDispatches ? null : Number(cost.toFixed(6));

    const validGoals = count(storage, `
      SELECT COUNT(*) AS count FROM goals g JOIN events e ON e.id = g.evidence_event_id
      WHERE g.status = 'completed' AND report_event_visible(e.id)
        AND COALESCE(json_extract(e.payload, '$.result.newCitations'), 0) >= 1
    `);
    // 重要条目：被已保存笔记引用的快照，以及从首次观察到首次被引用的用时
    const cited = storage.db.prepare(`
      SELECT c.value AS snapshot, MIN(e.timestamp) AS cited_at,
        (SELECT MIN(o.timestamp) FROM events o WHERE o.source = 'feed.sensor'
          AND json_extract(o.payload, '$.snapshot') = c.value AND report_event_visible(o.id)) AS observed_at
      FROM events e, json_each(e.payload, '$.result.citations') c
      WHERE e.type = 'action.completed' AND json_extract(e.payload, '$.tool') IN ('write_note', 'update_note')
        AND report_event_visible(e.id)
      GROUP BY c.value
    `).all() as { snapshot: string; cited_at: number; observed_at: number | null }[];
    const covered = new Map<string, number>();
    for (const row of cited) {
      if (!oracle.has(row.snapshot)) continue;
      covered.set(row.snapshot, row.observed_at === null ? 0 : (row.cited_at - row.observed_at) / 60_000);
    }
    const notes = count(storage, `
      SELECT COUNT(DISTINCT json_extract(payload, '$.result.path')) AS count FROM events
      WHERE type = 'action.completed' AND json_extract(payload, '$.tool') IN ('write_note', 'update_note') AND report_event_visible(id)
    `);
    const rejectedNotes = count(storage, `
      SELECT COUNT(*) AS count FROM events WHERE type = 'action.failed'
        AND json_extract(payload, '$.reason') = 'note_rejected' AND report_event_visible(id)
    `);

    const v2 = measureNovelty(storage);
    const units = dailyUnits(storage, v2.days);
    const metrics: RunMetrics = {
      agent, run, observations, wakes,
      idleWakeRate: ratio(idle, wakes),
      goalsAccepted, goalsCompleted, goalsFailed,
      goalSuccessRate: ratio(goalsCompleted, goalsCompleted + goalsFailed),
      validGoals, notes, rejectedNotes,
      modelRequests,
      inputTokens: usage.reduce((sum, row) => sum + Number(row.input), 0),
      outputTokens: usage.reduce((sum, row) => sum + Number(row.output), 0),
      cacheReadTokens: usage.reduce((sum, row) => sum + Number(row.cache), 0),
      costUsd, unpricedRequests, ...(unresolvedDispatches ? { unresolvedDispatches } : {}),
      overReservedRequests: count(storage, `SELECT COUNT(*) AS count FROM events WHERE type = 'model.usage_over_reserved'`),
      validGoalsPerUsd: costUsd ? validGoals / costUsd : null,
      costProxy: round(proxy(usage.reduce((sum, row) => sum + Number(row.input), 0), usage.reduce((sum, row) => sum + Number(row.cache), 0),
        usage.reduce((sum, row) => sum + Number(row.output), 0))),
      validGoalsPerProxy: null,
      days: units.v1,
      oracleRecall: oracle.size ? covered.size / oracle.size : null,
      reactionMinutesP50: median([...covered.values()]),
      deniedActions: count(storage, `SELECT COUNT(*) AS count FROM events WHERE type = 'action.denied' AND report_event_visible(id)`),
      validGoalsV2: v2.validGoals, novelSnapshots: v2.novelSnapshots, redundantWrites: v2.redundantWrites,
      validGoalsV2PerUsd: costUsd ? v2.validGoals / costUsd : null,
      validGoalsV2PerProxy: null,
      daysV2: units.v2,
    };
    metrics.validGoalsPerProxy = metrics.costProxy > 0 ? round(validGoals / metrics.costProxy) : null;
    metrics.validGoalsV2PerProxy = metrics.costProxy > 0 ? round(v2.validGoals / metrics.costProxy) : null;
    if (storage.memory.governance.generation() !== generation) throw new Error('Memory visibility changed while building the report');
    return metrics;
  } finally {
    storage.close();
  }
}

/** v2 口径：只读事件日志与数据库中的快照正文（docs/04-evaluation.md 第 3.3 节） */
function measureNovelty(storage: Storage) {
  const receipts = (storage.db.prepare(`
    SELECT id, strftime('%Y-%m-%d', timestamp / 1000, 'unixepoch') AS day, json_extract(payload, '$.result.path') AS path,
      json_extract(payload, '$.result.citations') AS citations
    FROM events WHERE type = 'action.completed' AND json_extract(payload, '$.tool') IN ('write_note', 'update_note')
      AND report_event_visible(id) ORDER BY seq
  `).all() as { id: string; day: string; path: unknown; citations: unknown }[]).flatMap((row) => {
    const citations = typeof row.citations === 'string' ? JSON.parse(row.citations) as unknown : undefined;
    if (typeof row.path !== 'string' || !Array.isArray(citations)) return [];
    return [{ id: row.id, day: row.day, path: row.path, citations: citations.filter((sha): sha is string => typeof sha === 'string') }];
  });
  const owner = storage.readRuntime()?.identity_id ?? '';
  const legacy = storage.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='source_snapshots'").get()
    ? storage.db.prepare('SELECT content FROM source_snapshots WHERE sha256 = ?') : undefined;
  const readText = (sha: string) => {
    let found: { content: string }[] = [];
    try { found = storage.memory.supported ? storage.memory.lookupCitation(owner, sha) : []; } catch { found = []; }
    if (found.length === 1) return found[0].content;
    const row = legacy?.get(sha);
    return typeof row?.content === 'string' ? row.content : undefined;
  };
  const novel = noveltyByReceipt(receipts, readText);
  const goals = storage.db.prepare(`
    SELECT g.evidence_event_id AS evidence FROM goals g JOIN events e ON e.id = g.evidence_event_id
    WHERE g.status = 'completed' AND report_event_visible(e.id)
  `).all() as { evidence: string }[];
  const days = new Map<string, number>();
  let validGoals = 0;
  for (const goal of goals) {
    if (!novel.get(goal.evidence)?.length) continue;
    validGoals += 1;
    const day = receipts.find((receipt) => receipt.id === goal.evidence)!.day;
    days.set(day, (days.get(day) ?? 0) + 1);
  }
  const counts = [...novel.values()];
  return {
    validGoals, days,
    novelSnapshots: counts.reduce((sum, fresh) => sum + fresh.length, 0),
    redundantWrites: counts.filter((fresh) => !fresh.length).length,
  };
}

type Numeric = { [K in keyof RunMetrics]-?: RunMetrics[K] extends number | null ? K : never }[keyof RunMetrics];

const columns: { key: Numeric; label: string; digits: number }[] = [
  { key: 'wakes', label: 'wakes', digits: 0 },
  { key: 'idleWakeRate', label: 'idle_wake_rate', digits: 2 },
  { key: 'validGoals', label: 'valid_goals', digits: 1 },
  { key: 'notes', label: 'notes', digits: 1 },
  { key: 'rejectedNotes', label: 'rejected_notes', digits: 1 },
  { key: 'goalSuccessRate', label: 'goal_success_rate', digits: 2 },
  { key: 'modelRequests', label: 'model_requests', digits: 0 },
  { key: 'costUsd', label: 'cost_usd', digits: 4 },
  { key: 'validGoalsPerUsd', label: 'valid_goals_per_usd', digits: 1 },
  { key: 'costProxy', label: 'cost_proxy', digits: 1 },
  { key: 'validGoalsPerProxy', label: 'valid_per_proxy', digits: 3 },
  { key: 'oracleRecall', label: 'oracle_recall', digits: 2 },
  { key: 'reactionMinutesP50', label: 'reaction_min_p50', digits: 1 },
];

const v2Columns: { key: Numeric; label: string; digits: number }[] = [
  { key: 'validGoals', label: 'valid_goals (v1)', digits: 1 },
  { key: 'validGoalsV2', label: 'valid_goals_v2', digits: 1 },
  { key: 'novelSnapshots', label: 'novel_snapshots', digits: 1 },
  { key: 'redundantWrites', label: 'redundant_writes', digits: 1 },
  { key: 'validGoalsPerUsd', label: 'valid_per_usd (v1)', digits: 1 },
  { key: 'validGoalsV2PerUsd', label: 'valid_v2_per_usd', digits: 1 },
  { key: 'validGoalsPerProxy', label: 'valid_per_proxy (v1)', digits: 3 },
  { key: 'validGoalsV2PerProxy', label: 'valid_v2_per_proxy', digits: 3 },
  { key: 'oracleRecall', label: 'oracle_recall', digits: 2 },
];

function summarize(values: (number | null)[], digits: number): string {
  const present = values.filter((value): value is number => value !== null);
  if (!present.length) return '—';
  const mean = present.reduce((sum, value) => sum + value, 0) / present.length;
  const format = (value: number) => value.toFixed(digits);
  if (present.length === 1) return format(mean);
  return `${format(mean)} (${format(Math.min(...present))}–${format(Math.max(...present))})`;
}

/** 读取 lab run 的输出目录，生成 report.json 与 report.md */
export function reportLab(outDir: string, prices: PriceTable, oracle: ReadonlySet<string>) {
  const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8')) as {
    scenario: { id: string; start: string; end: string };
    agents: string[];
    records: { agent: string; run: number; database: string }[];
  };
  const runs = manifest.records.filter((record) => !isAbsolute(record.database) && !record.database.split(/[\\/]/).includes('..') &&
    statSync(join(outDir, record.database), { throwIfNoEntry: false })?.isFile())
    .map((record) => measureRun(join(outDir, record.database), record.agent, record.run, prices, oracle));
  const lines = [
    `# 实验报告：${manifest.scenario.id}`,
    '',
    `- 场景时间：${manifest.scenario.start} 至 ${manifest.scenario.end}`,
    `- 每个对象的运行次数：${Math.max(...manifest.agents.map((agent) => runs.filter((run) => run.agent === agent).length))}`,
    '- 数值为各次运行的均值，括号内为最小–最大值；“—”表示无法计算（例如价格未知）。',
    '',
    `| agent | ${columns.map((column) => column.label).join(' | ')} |`,
    `|---|${columns.map(() => '---').join('|')}|`,
    ...manifest.agents.map((agent) => {
      const own = runs.filter((run) => run.agent === agent);
      return `| ${agent} | ${columns.map((column) => summarize(own.map((run) => run[column.key]), column.digits)).join(' | ')} |`;
    }),
    '',
  ];
  const unpriced = runs.reduce((sum, run) => sum + run.unpricedRequests, 0);
  if (unpriced) {
    lines.push(`> ${unpriced} 次模型请求没有价格，cost_usd 与 valid_goals_per_usd 无法计算，下面的 G1 判定改用代理成本` +
      '（千 token 当量：输入 ×1、缓存 ×0.25、输出 ×4）。请在价格表中补全价格后重新生成报告。', '');
  }
  const unresolved = runs.reduce((sum, run) => sum + (run.unresolvedDispatches ?? 0), 0);
  if (unresolved) lines.push(`> ${unresolved} 次模型派发待对账，成本与 G1 判定暂缺。`, '');
  const overReserved = runs.reduce((sum, run) => sum + run.overReservedRequests, 0);
  if (overReserved) lines.push(`> ${overReserved} 次请求上报的用量超过预留，已按实际用量计入成本和预算。`, '');
  lines.push(
    '## 有效目标：v1 与 v2 口径',
    '',
    'v2 只计带来不冗余新快照的目标（评测协议第 3.3 节）；redundant_writes 为没有带来新知识的写入。',
    '',
    `| agent | ${v2Columns.map((column) => column.label).join(' | ')} |`,
    `|---|${v2Columns.map(() => '---').join('|')}|`,
    ...manifest.agents.map((agent) => {
      const own = runs.filter((run) => run.agent === agent);
      return `| ${agent} | ${v2Columns.map((column) => summarize(own.map((run) => run[column.key]), column.digits)).join(' | ')} |`;
    }),
    '',
  );
  const g1 = unresolved ? undefined : judgeG1(runs, unpriced === 0, oracle.size > 0, 'v1');
  const g1v2 = unresolved ? undefined : judgeG1(runs, unpriced === 0, oracle.size > 0, 'v2');
  if (g1v2) lines.push(...g1v2.lines, '');
  if (g1) lines.push(...g1.lines, '');
  const report = { scenario: manifest.scenario, runs, ...(g1 ? { g1: g1.result } : {}), ...(g1v2 ? { g1v2: g1v2.result } : {}) };
  writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(outDir, 'report.md'), `${lines.join('\n')}\n`);
  return report;
}

/** 确定的伪随机数（mulberry32），让自助法结果可复现 */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

type Unit = { goals: number; cost: number };

/**
 * 主指标比值的自助法区间：以“运行 × 自然日”为单位分别对两组重抽样，
 * 每次计算 (Σ有效目标 / Σ成本)ₐ ÷ (Σ有效目标 / Σ成本)ᵦ，取 5% 与 95% 分位。
 */
export function bootstrapRatio(a: readonly Unit[], b: readonly Unit[], resamples = 2000, seed = 20261201) {
  const random = seededRandom(seed);
  const efficiency = (units: readonly Unit[]) => {
    let goals = 0;
    let cost = 0;
    for (let index = 0; index < units.length; index += 1) {
      const unit = units[Math.floor(random() * units.length)];
      goals += unit.goals;
      cost += unit.cost;
    }
    return cost > 0 ? goals / cost : 0;
  };
  const ratios: number[] = [];
  for (let index = 0; index < resamples; index += 1) {
    const denominator = efficiency(b);
    const numerator = efficiency(a);
    if (denominator > 0) ratios.push(numerator / denominator);
  }
  ratios.sort((x, y) => x - y);
  const at = (quantile: number) => ratios[Math.min(ratios.length - 1, Math.floor(quantile * ratios.length))];
  const point = (() => {
    const sum = (units: readonly Unit[], key: keyof Unit) => units.reduce((total, unit) => total + unit[key], 0);
    const ea = sum(a, 'goals') / sum(a, 'cost');
    const eb = sum(b, 'goals') / sum(b, 'cost');
    return ea / eb;
  })();
  return { point, low: at(0.05), high: at(0.95), resamples: ratios.length };
}

type Metric = 'v1' | 'v2';

/** G1 的受试对象：有 perennis-mem（重测）时用它，否则用 perennis（首测） */
function g1Subject(runs: readonly RunMetrics[]): string | undefined {
  return ['perennis-mem', 'perennis'].find((agent) => runs.some((run) => run.agent === agent));
}

/**
 * 判定 G1：受试对象与主指标更好的 cron 档比较。
 * v1 按 docs/04-evaluation.md 第 5.2 节；v2 按第 5.4 节（有效目标换成 v2 口径，条件 1 也加召回率护栏）。
 */
function judgeG1(runs: readonly RunMetrics[], priced: boolean, hasOracle: boolean, metric: Metric) {
  const subject = g1Subject(runs);
  const perennis = runs.filter((run) => run.agent === subject);
  const cronAgents = [...new Set(runs.map((run) => run.agent).filter((agent) => /^cron-\d+m$/.test(agent)))];
  if (!subject || !perennis.length || !cronAgents.length) return undefined;
  const valid = (run: RunMetrics) => metric === 'v2' ? run.validGoalsV2 : run.validGoals;
  const daysOf = (run: RunMetrics) => metric === 'v2' ? run.daysV2 : run.days;
  const costOf = (run: RunMetrics) => priced ? run.costUsd ?? 0 : run.costProxy;
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const efficiency = (own: readonly RunMetrics[]) =>
    own.reduce((sum, run) => sum + valid(run), 0) / Math.max(1e-9, own.reduce((sum, run) => sum + costOf(run), 0));
  const best = cronAgents.map((agent) => ({ agent, own: runs.filter((run) => run.agent === agent) }))
    .sort((x, y) => efficiency(y.own) - efficiency(x.own))[0];
  // 有价格时按金额重算每日单位：用各次运行的金额按代理成本比例分摊到每天
  const units = (own: readonly RunMetrics[]): Unit[] => own.flatMap((run) => daysOf(run).map((day) => ({
    goals: day.validGoals,
    cost: priced ? run.costProxy > 0 ? (run.costUsd ?? 0) * day.costProxy / run.costProxy : 0 : day.costProxy,
  })));
  const interval = bootstrapRatio(units(perennis), units(best.own));
  const validP = mean(perennis.map(valid));
  const validB = mean(best.own.map(valid));
  const costP = mean(perennis.map(costOf));
  const costB = mean(best.own.map(costOf));
  const recallP = hasOracle ? mean(perennis.map((run) => run.oracleRecall ?? 0)) : null;
  const recallB = hasOracle ? mean(best.own.map((run) => run.oracleRecall ?? 0)) : null;
  const recallKept = recallP === null || recallB === null || recallP >= recallB - 0.05;
  const criterion1 = interval.low >= 1.5 && (metric === 'v1' || recallKept);
  const criterion2 = validB > 0 && Math.abs(validP - validB) / validB <= 0.1 && costP <= 0.5 * costB && recallKept;
  const passed = criterion1 || criterion2;
  const unit = priced ? '美元' : '代理成本';
  const name = metric === 'v2' ? 'valid_v2' : 'valid_goals';
  const result = {
    metricVersion: metric, subject, baseline: best.agent,
    metric: priced ? `${name}_per_usd` : `${name}_per_proxy`,
    ratio: round(interval.point), ci90: [round(interval.low), round(interval.high)],
    criterion1, criterion2, passed, qualityReviewed: false, priced,
    perennis: { validGoals: round(validP), cost: round(costP), oracleRecall: recallP },
    baselineMetrics: { validGoals: round(validB), cost: round(costB), oracleRecall: recallB },
  };
  const recall = recallP === null ? '，无 oracle' : `，召回率 ${recallP.toFixed(2)} vs ${recallB!.toFixed(2)}`;
  const lines = [
    metric === 'v2' ? '## G1 判定（v2 口径，评测协议第 5.4 节）' : '## G1 判定（v1 口径，评测协议第 5.2 节）',
    '',
    `- 受试：${subject}；对照：${best.agent}（cron 各档中每${unit}${metric === 'v2' ? ' v2 ' : ''}有效目标数最高的一档）`,
    `- 主指标比值（${subject} ÷ ${best.agent}）：${interval.point.toFixed(2)}，90% 自助法区间 [${interval.low.toFixed(2)}, ${interval.high.toFixed(2)}]` +
      `（${interval.resamples} 次重抽样，单位为“运行 × 自然日”）`,
    `- 条件 1（区间下界 ≥ 1.5${metric === 'v2' ? '、召回率不低于 5 个百分点' : ''}）：${criterion1 ? '满足' : '不满足'}；质量盲评尚未进行`,
    `- 条件 2（有效目标相差 ≤ 10%、成本 ≤ 50%、召回率不低于 5 个百分点）：${criterion2 ? '满足' : '不满足'}` +
      `（有效目标 ${validP.toFixed(1)} vs ${validB.toFixed(1)}，成本 ${costP.toFixed(1)} vs ${costB.toFixed(1)}${recall}）`,
    `- 结论：**${passed ? '通过' : '未通过'}**${priced ? '' : '（基于代理成本，价格补全后需复核）'}`,
  ];
  return { result, lines };
}
