// 多维资源量的小工具：与 ConcurrentResourceLedger 的 7 个维度一致，内部用 bigint 计算
import { resourceAmountsSchema } from '@perennis/protocol';
import type { ResourceAmounts } from '@perennis/protocol';

export const dimensions = ['units', 'inputTokens', 'outputTokens', 'usdMicros', 'cpuMs', 'archiveBytes', 'modelCalls'] as const;
export type Dimension = typeof dimensions[number];
export type Totals = Partial<Record<Dimension, bigint>>;

/** 没有任何上限约束的维度，父租约用这个占位上限（计数 1e12，金额 1e12 美元） */
export const unboundedCount = 1_000_000_000_000n;
export const unboundedUsdMicros = 1_000_000_000_000_000_000n;

export function toTotals(values: ResourceAmounts | undefined): Totals {
  const totals: Totals = {};
  for (const key of dimensions) if (values?.[key] !== undefined) totals[key] = BigInt(values[key]);
  return totals;
}

export function toAmounts(totals: Totals): ResourceAmounts {
  const result: Record<string, number | string> = {};
  for (const key of dimensions) {
    const value = totals[key];
    if (value === undefined) continue;
    result[key] = key === 'usdMicros' ? value.toString() : Number(value);
  }
  return resourceAmountsSchema.parse(result);
}

/** 逐维取较大值（缺省维度视为 0） */
export function maxAmounts(...values: (ResourceAmounts | undefined)[]): ResourceAmounts {
  const result: Totals = {};
  for (const value of values) {
    for (const [key, amount] of Object.entries(toTotals(value)) as [Dimension, bigint][]) {
      if (result[key] === undefined || amount > result[key]) result[key] = amount;
    }
  }
  return toAmounts(result);
}

/** 逐维求和（缺省维度视为 0） */
export function sumTotals(values: readonly Totals[]): Totals {
  const result: Totals = {};
  for (const value of values) {
    for (const [key, amount] of Object.entries(value) as [Dimension, bigint][]) result[key] = (result[key] ?? 0n) + amount;
  }
  return result;
}

/** 把 value 逐维压到 ceiling 以内（ceiling 缺省的维度视为 0） */
export function clampTo(value: ResourceAmounts, ceiling: ResourceAmounts): { amounts: ResourceAmounts; clamped: boolean } {
  const cap = toTotals(ceiling);
  const result: Totals = {};
  let clamped = false;
  for (const [key, amount] of Object.entries(toTotals(value)) as [Dimension, bigint][]) {
    const limit = cap[key] ?? 0n;
    result[key] = amount > limit ? limit : amount;
    if (amount > limit) clamped = true;
  }
  return { amounts: toAmounts(result), clamped };
}
