import { readFileSync } from 'node:fs';
import type { Storage } from './index.ts';

/** 价格表按模型 ID 存储，单位为每百万 token 的美元价格。 */
interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok?: number;
}

export function readPrices(path: string, explicit: boolean): Record<string, ModelPrice | null> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (!explicit && (error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const prices = JSON.parse(text) as Record<string, ModelPrice | null>;
  for (const [model, price] of Object.entries(prices)) {
    if (price === null) continue;
    const values = [price.inputPerMTok, price.outputPerMTok, price.cacheReadPerMTok ?? 0];
    if (!values.every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0)) {
      throw new Error(`Invalid price for ${model} in ${path}`);
    }
  }
  return prices;
}

export function usageReport(storage: Storage, from: number | undefined, to: number | undefined, prices: Record<string, ModelPrice | null>) {
  let totalCostUsd = 0;
  let unpricedRequests = 0;
  const rows = storage.readUsage(from, to).map((row) => {
    const price = prices[row.model];
    if (!price) {
      unpricedRequests += row.requests;
      return { ...row, cost_usd: null };
    }
    // input_tokens 不含缓存命中部分；缓存命中按缓存价计费，未配置时按输入价
    const cacheRate = price.cacheReadPerMTok ?? price.inputPerMTok;
    const cost = (row.input_tokens * price.inputPerMTok +
      row.cache_read_tokens * cacheRate + row.output_tokens * price.outputPerMTok) / 1e6;
    totalCostUsd += cost;
    return { ...row, cost_usd: Number(cost.toFixed(6)) };
  });
  const unresolved = storage.unresolvedModelDispatches(from, to);
  return { rows, totalCostUsd: Number(totalCostUsd.toFixed(6)), unpricedRequests,
    ...(unresolved.pending || unresolved.reconcile ? { unresolvedDispatches: unresolved } : {}) };
}

export function usageBuckets(storage: Storage, from: number, to: number, granularity: 'day' | 'hour') {
  const modern = storage.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='model_dispatches'").get();
  return storage.db.prepare(`
    SELECT strftime(?, u.at / 1000, 'unixepoch') AS period, u.model,
      ${modern ? "COALESCE(l.capability, 'unknown')" : "'unknown'"} AS capability,
      COUNT(*) AS requests, SUM(u.input_tokens) AS input_tokens, SUM(u.output_tokens) AS output_tokens,
      SUM(u.cache_read_tokens) AS cache_read_tokens
    FROM usage_ledger u
    ${modern ? 'LEFT JOIN model_dispatches d ON d.id = u.dispatch_id LEFT JOIN resource_leases l ON l.id = d.lease_id' : ''}
    WHERE u.at >= ? AND u.at < ? GROUP BY period, u.model, capability ORDER BY period, u.model, capability
  `).all(granularity === 'day' ? '%Y-%m-%d' : '%Y-%m-%d %H:00', from, to);
}
