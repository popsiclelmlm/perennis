import { ModelBudgetError, newEvent, preparedModelRequestSchema, requireModelProfile } from '@perennis/protocol';
import type { CognitionProvider, ModelRequestUsage, PreparedModelRequest, VerifiedModelProfile } from '@perennis/protocol';
import { ConcurrentResourceLedger } from './ledger.ts';
import type { Storage } from '@perennis/storage';

export interface ModelBudgetLimits {
  maxInputTokens: number;
  maxOutputTokens: number;
  /** 每次认知的输入、输出总额：按预留累计，结算时超出预留的部分也计入，累计超过即视为超支 */
  totalInputTokens: number;
  totalOutputTokens: number;
  maxCalls: number;
  /** 可选的每日 token 上限（UTC 自然日）：按实际用量累计，耗尽后新的预留抛出 BudgetExhaustedError */
  dailyInputTokens?: number;
  dailyOutputTokens?: number;
}

/**
 * capability：预留时使用的能力名，缺省 'cognition.pi'（A 线）。
 * parentLeaseId：把每次模型请求的预留挂到这个父租约下（B 线的运行级预算）；此时日上限由父租约在顶层检查，
 *   子租约的有效期不超过父租约。
 * capabilities：账本接受的能力名集合，缺省只含 capability；挂父租约时必须同时包含父租约的能力名。
 */
export interface ModelBudgetOptions {
  capability?: string;
  parentLeaseId?: string;
  capabilities?: ReadonlySet<string>;
}

export const defaultModelBudget: ModelBudgetLimits = {
  maxInputTokens: 16_384, maxOutputTokens: 4_096, totalInputTokens: 49_152, totalOutputTokens: 12_288, maxCalls: 3,
};

export const usageOverReservedType = 'model.usage_over_reserved';

/**
 * Late usage receipts can settle a previously dispatched request without re-running it.
 * 上报用量超过预留时按实际用量结算，并记一条 model.usage_over_reserved 事件（预留量、实际量、派发 ID），
 * 返回 'over_reserved'；认知不因此失败，总额是否超支由 ModelBudget 和资源账本判断。
 */
export function reconcileModelUsage(storage: Storage, now: () => number, item: ModelRequestUsage,
  fallbackCorrelation?: string): 'settled' | 'over_reserved' | 'reconcile' {
  if (!item.dispatchId) throw new Error('Model usage must identify its dispatch');
  const dispatchId = item.dispatchId;
  return storage.transaction(() => {
    const row = storage.db.prepare('SELECT * FROM model_dispatches WHERE id=?').get(dispatchId);
    if (!row) throw new Error('Unknown model dispatch');
    if (row.status !== 'pending') {
      const prior = storage.db.prepare('SELECT input_tokens,output_tokens,cache_read_tokens FROM usage_ledger WHERE dispatch_id=?').get(dispatchId);
      if (prior?.input_tokens !== item.inputTokens || prior.output_tokens !== item.outputTokens ||
          prior.cache_read_tokens !== item.cacheReadTokens) throw new Error('Conflicting model usage receipt');
      if (row.status !== 'settled') return 'reconcile';
      return storage.db.prepare('SELECT 1 FROM events WHERE type=? AND json_extract(payload,\'$.dispatchId\')=?')
        .get(usageOverReservedType, dispatchId) ? 'over_reserved' : 'settled';
    }
    storage.recordUsage({
      at: Number(row.dispatched_at), correlationId: typeof row.correlation_id === 'string' ? row.correlation_id : fallbackCorrelation,
      model: String(row.model), usage: [item], requestIndex: Number(row.request_index),
    });
    const input = item.inputTokens + item.cacheReadTokens;
    const over = input > Number(row.input_reserved) || item.outputTokens > Number(row.output_reserved);
    const ledger = new ConcurrentResourceLedger(storage, now, new Set(['cognition.pi']));
    ledger.settle(String(row.lease_id), { units: 1, inputTokens: input, outputTokens: item.outputTokens, modelCalls: 1 },
      { allowTokenOverrun: true });
    storage.db.prepare("UPDATE model_dispatches SET status='settled' WHERE id=?").run(dispatchId);
    if (!over) return 'settled';
    storage.append({ ...newEvent(usageOverReservedType, 'resource', now(), {
      dispatchId, requestIndex: Number(row.request_index),
      reserved: { inputTokens: Number(row.input_reserved), outputTokens: Number(row.output_reserved) },
      actual: { inputTokens: input, outputTokens: item.outputTokens },
    }), correlationId: typeof row.correlation_id === 'string' ? row.correlation_id : fallbackCorrelation });
    return 'over_reserved';
  });
}

export class ModelBudget {
  readonly profile: VerifiedModelProfile;
  private readonly storage: Storage;
  private readonly ledger: ConcurrentResourceLedger;
  private readonly limits: ModelBudgetLimits;
  private readonly sessionId: string;
  private readonly now: () => number;
  private readonly capability: string;
  private readonly parentLeaseId: string | undefined;
  private readonly dispatches = new Map<string, { input: number; output: number }>();
  private input = 0;
  private output = 0;
  private mismatch = false;
  private overspent = false;

  constructor(storage: Storage, provider: CognitionProvider, sessionId: string, now: () => number, limits: ModelBudgetLimits,
    options: ModelBudgetOptions = {}) {
    if (!provider.supportsPreparedRequests) throw new ModelBudgetError('model_profile_unavailable');
    this.profile = requireModelProfile(provider.modelId, provider.modelProfile);
    if (Object.values(limits).some((value) => value !== undefined && (!Number.isSafeInteger(value) || value < 1))) {
      throw new RangeError('Invalid model budget');
    }
    this.storage = storage;
    this.sessionId = sessionId;
    this.now = now;
    this.limits = limits;
    this.capability = options.capability ?? 'cognition.pi';
    this.parentLeaseId = options.parentLeaseId;
    this.ledger = new ConcurrentResourceLedger(storage, now, options.capabilities ?? new Set([this.capability]), {
      daily: {
        ...(limits.dailyInputTokens ? { inputTokens: limits.dailyInputTokens } : {}),
        ...(limits.dailyOutputTokens ? { outputTokens: limits.dailyOutputTokens } : {}),
      },
    });
  }

  remainingOutputTokens(): number {
    return Math.min(this.limits.maxOutputTokens, this.limits.totalOutputTokens - this.output);
  }

  /** 结算后检查：用量对不上时画像不可信；超预留累计超过本次认知的总额时按超支处理 */
  verifySettledUsage(): void {
    if (this.mismatch) throw new ModelBudgetError('model_profile_unavailable');
    if (this.overspent) throw new ModelBudgetError('model_budget_exceeded');
  }

  dispatch(input: PreparedModelRequest | undefined, expectedVersion?: number, correlationId?: string): void {
    const parsed = preparedModelRequestSchema.safeParse(input);
    if (!parsed.success || parsed.data.modelProfileId !== this.profile.id) throw new ModelBudgetError('model_profile_unavailable');
    const { dispatchId, inputTokens, maxOutputTokens } = parsed.data;
    if (this.dispatches.has(dispatchId) || this.dispatches.size >= this.limits.maxCalls ||
        inputTokens > this.limits.maxInputTokens || inputTokens > this.limits.totalInputTokens - this.input ||
        maxOutputTokens > this.remainingOutputTokens() || maxOutputTokens > this.profile.maxOutputTokens ||
        inputTokens + maxOutputTokens > this.profile.contextWindow) throw new ModelBudgetError('model_budget_exceeded');
    const at = this.now();
    this.storage.transaction(() => {
      let expiresAt = at + 90_000;
      if (this.parentLeaseId !== undefined) {
        expiresAt = Math.min(expiresAt, Number(this.ledger.requireActive(this.parentLeaseId).expires_at));
      }
      const reservation = this.ledger.reserve({
        sessionId: this.sessionId, capability: this.capability, lane: 'foreground',
        requestId: dispatchId, expiresAt,
        ...(this.parentLeaseId === undefined ? {} : { parentLeaseId: this.parentLeaseId }),
        amounts: { units: 1, inputTokens, outputTokens: maxOutputTokens, modelCalls: 1 },
      }, expectedVersion);
      this.storage.db.prepare(`
        INSERT INTO model_dispatches(id,lease_id,session_id,model,profile,correlation_id,request_index,dispatched_at,
          input_reserved,output_reserved,status) VALUES (?,?,?,?,?,?,?,?,?,?,'pending')
      `).run(dispatchId, reservation.id, this.sessionId, this.profile.modelId, this.profile.id, correlationId ?? null,
        this.dispatches.size, at, inputTokens, maxOutputTokens);
    });
    this.dispatches.set(dispatchId, { input: inputTokens, output: maxOutputTokens });
    this.input += inputTokens;
    this.output += maxOutputTokens;
  }

  record(usage: readonly ModelRequestUsage[], correlationId: string): void {
    for (const item of usage) {
      const reserved = item.dispatchId ? this.dispatches.get(item.dispatchId) : undefined;
      if (!reserved) continue;
      const status = reconcileModelUsage(this.storage, this.now, item, correlationId);
      if (status === 'reconcile') this.mismatch = true;
      if (status !== 'over_reserved') continue;
      // 超出预留的部分照常计入本次认知的总额；累计超过总额即超支
      this.input += Math.max(0, item.inputTokens + item.cacheReadTokens - reserved.input);
      this.output += Math.max(0, item.outputTokens - reserved.output);
      if (this.input > this.limits.totalInputTokens || this.output > this.limits.totalOutputTokens) this.overspent = true;
    }
  }
}
