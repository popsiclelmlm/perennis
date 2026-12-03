import { addDecimal, BalanceBook, divideDecimal, formatDecimal, parseDecimal, subtractDecimal } from '@perennis/storage';
import type { BalanceSnapshot, Decimal, Storage } from '@perennis/storage';

/** 默认的 输入:缓存命中:输出 单价比例，取自本地网关 /v1/models 给 Grok 标的价格比例（2 : 0.5 : 6），只是假设 */
export const defaultPriceRatio = '1:0.25:3';

export interface SpendQuery {
  account: string;
  kind?: string;
  from: number;
  to: number;
  /** 只统计这些模型的 token；缺省用账户登记的模型，账户也没登记时统计全部 */
  models?: readonly string[];
  /** 输入:缓存命中:输出 的单价比例，例如 1:0.25:3 */
  ratio?: string;
}

interface TokenRow { model: string; requests: number; input_tokens: number; cache_read_tokens: number; output_tokens: number }

function iso(time: number): string {
  return new Date(time).toISOString();
}

function point(snapshot: BalanceSnapshot) {
  return { snapshot: snapshot.id, observedAt: iso(snapshot.observedAt), amount: snapshot.amount, source: snapshot.source };
}

function parseRatio(ratio: string): [bigint, bigint, bigint, string] {
  const parts = ratio.split(':');
  if (parts.length !== 3) throw new RangeError('--ratio must look like input:cache:output, for example 1:0.25:3');
  const values = parts.map((part) => parseDecimal(part, '--ratio'));
  if (values.some((value) => value.units < 0n) || values[0].units === 0n) throw new RangeError('--ratio parts must be nonnegative and input must be positive');
  const scale = Math.max(...values.map((value) => value.scale));
  const [a, b, c] = values.map((value) => value.units * 10n ** BigInt(scale - value.scale));
  return [a, b, c, values.map(formatDecimal).join(':')];
}

/**
 * 用两次余额观测的差值反推实际花费：
 *   花费 = 起点余额 − 终点余额 + 期间登记的调整（充值为正，会被加回去，因此不算花费）
 * 再对照同一时段 usage_ledger 的 token，给出综合单价和按假设比例拆出的三项单价。
 * 金额全程用定点十进制；单价是估计值，保留 6 位小数。
 */
export function balanceSpend(storage: Storage, query: SpendQuery) {
  const book = new BalanceBook(storage);
  const account = book.account(query.account);
  if (!account) throw new Error(`Unknown balance account ${query.account}`);
  if (!(query.from < query.to)) throw new RangeError('--from must be earlier than --to');
  const kinds = book.kinds(account.id);
  const kind = query.kind ?? (kinds.length === 1 ? kinds[0] : undefined);
  if (!kind) throw new Error(kinds.length ? `Account ${account.id} has several kinds (${kinds.join(', ')}); pass --kind` : `Account ${account.id} has no balance snapshots`);
  const start = book.observationAtOrBefore(account.id, kind, query.from) ??
    book.history(account.id, { kind, from: query.from, to: query.to, entry: 'observation' })[0];
  const end = book.observationAtOrBefore(account.id, kind, query.to);
  if (!start || !end || end.observedAt <= start.observedAt) {
    throw new Error('Need two balance observations at different times around the window to compute spend');
  }
  const unit = end.unit;
  const warnings: string[] = [
    '充值、退款、赠送、配额重置等非消耗变动会混进余额差值；只有用 balance adjust 登记过的变动会被排除。',
    'usage_ledger 只记录本数据库发出的请求；同一账户被其他程序共用时，隐含单价会偏高。',
  ];
  if (start.observedAt > query.from) warnings.push(`起点没有更早的观测，改用窗口内第一次观测 ${iso(start.observedAt)}。`);
  if (end.observedAt < query.to) warnings.push(`终点取窗口结束前最后一次观测 ${iso(end.observedAt)}。`);

  const adjustments = book.history(account.id, { kind, from: start.observedAt + 1, to: end.observedAt, entry: 'adjustment' });
  const adjustmentTotal = adjustments.reduce<Decimal>((total, item) => addDecimal(total, parseDecimal(item.amount)), { units: 0n, scale: 0 });
  const change = subtractDecimal(parseDecimal(start.amount), parseDecimal(end.amount));
  const spend = addDecimal(change, adjustmentTotal);

  // 相邻两次观测之间余额上涨、又没有登记调整时，多半是漏登的充值或配额重置
  const observations = book.history(account.id, { kind, from: start.observedAt, to: end.observedAt, entry: 'observation' });
  const unexplained = [];
  for (let index = 1; index < observations.length; index += 1) {
    const [a, b] = [observations[index - 1], observations[index]];
    const covered = adjustments.filter((item) => item.observedAt > a.observedAt && item.observedAt <= b.observedAt)
      .reduce<Decimal>((total, item) => addDecimal(total, parseDecimal(item.amount)), { units: 0n, scale: 0 });
    const consumed = addDecimal(subtractDecimal(parseDecimal(a.amount), parseDecimal(b.amount)), covered);
    if (consumed.units < 0n) {
      unexplained.push({ from: iso(a.observedAt), to: iso(b.observedAt), increase: formatDecimal({ ...consumed, units: -consumed.units }) });
    }
  }
  if (unexplained.length) warnings.push(`有 ${unexplained.length} 段余额上涨没有登记调整，结果可能偏低；如是充值或重置，请用 balance adjust 补登。`);
  if (spend.units < 0n) warnings.push('花费为负：期间可能有未登记的充值或配额重置。');

  const models = query.models?.length ? [...query.models] : account.models ?? undefined;
  const rows = storage.db.prepare(`
    SELECT model, COUNT(*) AS requests, SUM(input_tokens) AS input_tokens, SUM(cache_read_tokens) AS cache_read_tokens,
           SUM(output_tokens) AS output_tokens
    FROM usage_ledger WHERE at >= ? AND at < ? GROUP BY model ORDER BY model
  `).all(start.observedAt, end.observedAt) as unknown as TokenRow[];
  const used = rows.filter((row) => !models || models.includes(row.model));
  const totals = used.reduce((sum, row) => ({
    requests: sum.requests + row.requests, input: sum.input + BigInt(row.input_tokens),
    cacheRead: sum.cacheRead + BigInt(row.cache_read_tokens), output: sum.output + BigInt(row.output_tokens),
  }), { requests: 0, input: 0n, cacheRead: 0n, output: 0n });
  const allTokens = totals.input + totals.cacheRead + totals.output;
  const unresolved = storage.unresolvedModelDispatches(start.observedAt, end.observedAt);
  if (unresolved.pending || unresolved.reconcile) warnings.push('窗口内有尚未对账的模型请求，token 可能不全。');

  const [w0, w1, w2, ratio] = parseRatio(query.ratio ?? defaultPriceRatio);
  let impliedPrices = null;
  if (allTokens > 0n && spend.units > 0n) {
    const perMillion = { units: spend.units * 1_000_000n, scale: spend.scale };
    const weighted = totals.input * w0 + totals.cacheRead * w1 + totals.output * w2;
    impliedPrices = {
      unit: `${unit} per 1M tokens`,
      blendedPerMTok: divideDecimal(perMillion, allTokens),
      assumedRatio: weighted > 0n ? {
        ratio,
        inputPerMTok: divideDecimal({ ...perMillion, units: perMillion.units * w0 }, weighted),
        cacheReadPerMTok: divideDecimal({ ...perMillion, units: perMillion.units * w1 }, weighted),
        outputPerMTok: divideDecimal({ ...perMillion, units: perMillion.units * w2 }, weighted),
      } : null,
      note: '一个差值只能确定一个方程：综合单价是确定的，三项单价依赖假设比例。多个窗口的数据可以联立求解。',
    };
  } else if (allTokens === 0n) warnings.push('窗口内 usage_ledger 没有匹配的 token，无法估计单价。');

  return {
    account: account.id, kind, unit,
    window: { from: iso(query.from), to: iso(query.to), start: point(start), end: point(end) },
    balanceChange: formatDecimal(change),
    adjustments: {
      total: formatDecimal(adjustmentTotal),
      items: adjustments.map((item) => ({ observedAt: iso(item.observedAt), reason: item.reason, amount: item.amount, note: item.note })),
    },
    spend: formatDecimal(spend),
    unexplainedIncreases: unexplained,
    tokens: {
      models: models ?? 'all', requests: totals.requests, input: Number(totals.input), cacheRead: Number(totals.cacheRead),
      output: Number(totals.output), byModel: used,
    },
    impliedPrices,
    warnings,
  };
}
