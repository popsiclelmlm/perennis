import { newEvent, newId, resourceAmountsSchema, resourceReservationSchema } from '@perennis/protocol';
import type { ResourceAmounts, ResourceLedger, ResourceReservation } from '@perennis/protocol';
import type { Storage } from '@perennis/storage';
import { assertActionAllowed, BudgetExhaustedError } from './index.ts';

const dimensions = ['units', 'inputTokens', 'outputTokens', 'usdMicros', 'cpuMs', 'archiveBytes', 'modelCalls'] as const;
type Dimension = typeof dimensions[number];
type Totals = Record<Dimension, bigint>;
type LeaseRow = {
  id: string; period: string; capability: string; reserved: number; actual: number | null;
  lane: 'legacy' | 'foreground' | 'background'; session_id: string | null; request_id: string | null;
  parent_id: string | null; state_version: number | null; expires_at: number | null;
  requested: string | null; consumed: string | null; stopping: number;
};

function amounts(values: ResourceAmounts): Totals {
  return Object.fromEntries(dimensions.map((key) => [key, BigInt(values[key] ?? 0)])) as Totals;
}

function sum(rows: LeaseRow[]): Totals {
  const total = amounts({});
  for (const row of rows) {
    const encoded = row.actual === null ? row.requested : row.consumed;
    const used = amounts(encoded === null ? { units: row.actual ?? row.reserved } : JSON.parse(encoded));
    for (const key of dimensions) total[key] += used[key];
  }
  return total;
}

export class ConcurrentResourceLedger implements ResourceLedger {
  private readonly signals = new Map<string, AbortController>();
  private readonly limits: { daily?: ResourceAmounts; session?: ResourceAmounts; backgroundPercent?: number };
  private readonly storage: Storage;
  private readonly now: () => number;
  private readonly capabilities: ReadonlySet<string>;

  constructor(storage: Storage, now: () => number, capabilities: ReadonlySet<string>,
    limits: { daily?: ResourceAmounts; session?: ResourceAmounts; backgroundPercent?: number } = {}) {
    this.storage = storage;
    this.now = now;
    this.capabilities = capabilities;
    this.limits = { ...limits, daily: resourceAmountsSchema.parse(limits.daily ?? {}), session: resourceAmountsSchema.parse(limits.session ?? {}) };
    if (!Number.isInteger(limits.backgroundPercent ?? 20) || (limits.backgroundPercent ?? 20) < 0 ||
        (limits.backgroundPercent ?? 20) > 100) throw new RangeError('Invalid background budget percentage');
  }

  reserve(input: ResourceReservation, expectedVersion?: number): { id: string; signal: AbortSignal } {
    const request = resourceReservationSchema.parse(input);
    const id = this.atomic(() => {
      const { db } = this.storage;
      const now = this.now();
      const state = this.storage.readRuntime();
      if (!state) throw new Error('Runtime is not initialized');
      assertActionAllowed(state, request.sessionId, now, request.capability, this.capabilities, expectedVersion);
      const existing = db.prepare('SELECT * FROM resource_leases WHERE session_id=? AND request_id=?')
        .get(request.sessionId, request.requestId) as LeaseRow | undefined;
      const encoded = JSON.stringify(request.amounts);
      if (existing) {
        if (existing.capability !== request.capability || existing.lane !== request.lane ||
            existing.parent_id !== (request.parentLeaseId ?? null) || existing.expires_at !== request.expiresAt ||
            existing.requested !== encoded) throw new Error('Conflicting resource request');
        return existing.id;
      }
      if (request.expiresAt <= now) throw new Error('Resource lease has expired');
      const period = new Date(now).toISOString().slice(0, 10);
      if (request.parentLeaseId) {
        const parent = this.requireActive(request.parentLeaseId);
        if (parent.session_id !== request.sessionId || parent.period !== period || parent.lane !== request.lane ||
            parent.expires_at! < request.expiresAt) throw new Error('Incompatible parent resource lease');
        this.checkLimits(request.amounts, JSON.parse(parent.requested!), this.children(parent.id), true);
      } else {
        const daily = { ...this.limits.daily, units: Math.min(state.daily_budget, this.limits.daily?.units ?? state.daily_budget) };
        const rows = db.prepare('SELECT * FROM resource_leases WHERE period=? AND parent_id IS NULL').all(period) as LeaseRow[];
        this.checkLimits(request.amounts, daily, rows);
        const sessionRows = db.prepare('SELECT * FROM resource_leases WHERE session_id=? AND parent_id IS NULL')
          .all(request.sessionId) as LeaseRow[];
        this.checkLimits(request.amounts, this.limits.session ?? {}, sessionRows);
        if (request.lane === 'background') {
          this.checkLimits(request.amounts, daily, rows.filter((row) => row.lane === 'background'), false,
            BigInt(this.limits.backgroundPercent ?? 20));
        }
      }
      const leaseId = newId();
      db.prepare(`
        INSERT INTO resource_leases(id,period,capability,reserved,lane,session_id,request_id,parent_id,state_version,expires_at,requested)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)
      `).run(leaseId, period, request.capability, request.amounts.units ?? 0, request.lane, request.sessionId,
        request.requestId, request.parentLeaseId ?? null, state.state_version, request.expiresAt, encoded);
      this.storage.append(newEvent('resource.reserved', 'resource', now, {
        id: leaseId, period, capability: request.capability, units: request.amounts.units ?? 0, lane: request.lane,
      }));
      return leaseId;
    });
    const controller = this.signals.get(id) ?? new AbortController();
    this.signals.set(id, controller);
    this.refresh(id);
    return { id, signal: controller.signal };
  }

  requireActive(id: string): LeaseRow {
    const row = this.lookup(id);
    const state = this.storage.readRuntime();
    if (!row || row.lane === 'legacy' || row.actual !== null || row.stopping || row.expires_at! <= this.now() ||
        !state || state.state_version !== row.state_version) throw new Error('Resource lease is inactive');
    assertActionAllowed(state, row.session_id!, this.now(), row.capability, this.capabilities, row.state_version!);
    if (row.parent_id) this.requireActive(row.parent_id);
    return row;
  }

  refresh(id?: string): void {
    for (const lease of id === undefined ? this.signals.keys() : [id]) {
      try { this.requireActive(lease); } catch (error) {
        this.signals.get(lease)?.abort(error);
        this.signals.delete(lease);
      }
    }
  }

  cancel(id: string): void {
    this.atomic(() => {
      const lease = this.lookup(id);
      if (!lease || lease.lane === 'legacy') throw new Error('Unknown concurrent lease');
      if (lease.actual !== null || lease.stopping) return;
      this.storage.db.prepare(`
        WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT l.id FROM resource_leases l JOIN tree t ON l.parent_id=t.id)
        UPDATE resource_leases SET stopping=1 WHERE id IN (SELECT id FROM tree) AND actual IS NULL
      `).run(id);
      this.storage.append(newEvent('resource.cancelled', 'resource', this.now(), { id }));
    });
    this.refresh();
  }

  /**
   * 结算租约。allowTokenOverrun 只放宽 inputTokens、outputTokens 两个维度：上游上报的实际 token
   * 可能超过预留（例如推理 token 不受 max_tokens 约束），此时按实际用量记账，日预算和会话预算
   * 照常把这些用量算进去，下一次预留会因此更早触顶；调用次数、金额等其他维度仍不得超过预留。
   */
  settle(id: string, actual: ResourceAmounts, options: { allowTokenOverrun?: boolean } = {}): void {
    const validated = resourceAmountsSchema.parse(actual);
    const incoming = amounts(validated);
    this.atomic(() => {
      const lease = this.lookup(id);
      if (!lease || lease.lane === 'legacy') throw new Error('Unknown concurrent lease');
      if (lease.actual !== null) {
        const prior = amounts(JSON.parse(lease.consumed!));
        if (dimensions.every((key) => prior[key] === incoming[key])) return;
        throw new Error('Resource lease is already settled');
      }
      const children = this.children(id);
      if (children.some((child) => child.actual === null)) throw new Error('Child leases remain unsettled');
      const childUse = sum(children);
      const ceiling = amounts(JSON.parse(lease.requested!));
      const overrunAllowed = (key: Dimension) => options.allowTokenOverrun === true && (key === 'inputTokens' || key === 'outputTokens');
      if (dimensions.some((key) => (incoming[key] > ceiling[key] && !overrunAllowed(key)) || incoming[key] < childUse[key])) {
        throw new Error('Lease settlement exceeds its reservation or omits consumed child work');
      }
      this.storage.db.prepare('UPDATE resource_leases SET actual=?,consumed=? WHERE id=?')
        .run(validated.units ?? 0, JSON.stringify(validated), id);
      this.storage.append(newEvent('resource.settled', 'resource', this.now(), { id, actual: validated.units ?? 0 }));
    });
    this.signals.delete(id);
  }

  /**
   * 把未结算租约的上限收缩到 ceiling（B 线：运行结束但还有在途子租约时，父租约只保留子租约占用的量，
   * 不再按整个运行预算占着日额度）。新上限逐维不得高于原上限、不得低于子租约已占用的量。
   */
  shrink(id: string, ceiling: ResourceAmounts): void {
    const validated = resourceAmountsSchema.parse(ceiling);
    const incoming = amounts(validated);
    this.atomic(() => {
      const lease = this.lookup(id);
      if (!lease || lease.lane === 'legacy') throw new Error('Unknown concurrent lease');
      if (lease.actual !== null) throw new Error('Resource lease is already settled');
      const current = amounts(JSON.parse(lease.requested!));
      const childUse = sum(this.children(id));
      if (dimensions.some((key) => incoming[key] > current[key] || incoming[key] < childUse[key])) {
        throw new Error('Lease ceiling must stay between its child usage and the current reservation');
      }
      this.storage.db.prepare('UPDATE resource_leases SET reserved=?,requested=? WHERE id=?')
        .run(validated.units ?? 0, JSON.stringify(validated), id);
      this.storage.append(newEvent('resource.shrunk', 'resource', this.now(), { id, units: validated.units ?? 0 }));
    });
  }

  private checkLimits(request: ResourceAmounts, caps: ResourceAmounts, rows: LeaseRow[], all = false, percent = 100n): void {
    const used = sum(rows);
    const demand = amounts(request);
    for (const key of dimensions) {
      if (!all && caps[key] === undefined) continue;
      if (used[key] + demand[key] > BigInt(caps[key] ?? 0) * percent / 100n) throw new BudgetExhaustedError();
    }
  }

  private children(id: string): LeaseRow[] {
    return this.storage.db.prepare('SELECT * FROM resource_leases WHERE parent_id=?').all(id) as LeaseRow[];
  }

  private lookup(id: string): LeaseRow | undefined {
    return this.storage.db.prepare('SELECT * FROM resource_leases WHERE id=?').get(id) as LeaseRow | undefined;
  }

  private atomic<T>(fn: () => T): T {
    return this.storage.db.isTransaction ? fn() : this.storage.transaction(fn);
  }
}
