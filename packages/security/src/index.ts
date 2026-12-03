import { newEvent, newId } from '@perennis/protocol';
import { hasLiveSession } from '@perennis/storage';
import type { RuntimeState, Storage } from '@perennis/storage';
export { ConcurrentResourceLedger } from './ledger.ts';

const mockCapabilities: ReadonlySet<string> = new Set(['cognition.mock']);

export class BudgetExhaustedError extends Error {
  constructor() {
    super('Daily budget is exhausted');
    this.name = 'BudgetExhaustedError';
  }
}

export function assertActionAllowed(
  state: RuntimeState, sessionId: string, now: number, capability: string,
  allowedCapabilities = mockCapabilities, expectedVersion?: number,
): void {
  if (state.session_id !== sessionId || !hasLiveSession(state, now) || state.mode !== 'running' ||
      (state.lifecycle !== 'IDLE' && state.lifecycle !== 'ACTIVE') ||
      (expectedVersion !== undefined && state.state_version !== expectedVersion)) {
    throw new Error('Runtime does not permit new actions');
  }
  if (!allowedCapabilities.has(capability)) throw new Error(`Capability is denied: ${capability}`);
}

export class ResourceManager {
  private readonly storage: Storage;
  private readonly now: () => number;
  private readonly allowedCapabilities: ReadonlySet<string>;

  constructor(storage: Storage, now = Date.now, allowedCapabilities = mockCapabilities) {
    this.storage = storage;
    this.now = now;
    this.allowedCapabilities = new Set(allowedCapabilities);
  }

  reserve(sessionId: string, capability: string, units: number): string {
    return this.recordUsage(sessionId, capability, units, null);
  }

  checkAvailable(sessionId: string, capability: string, units: number, expectedVersion?: number): void {
    this.storage.transaction(() => this.requireAvailable(sessionId, capability, units, this.now(), expectedVersion));
  }

  charge(sessionId: string, capability: string, units: number,
    { expectedVersion, correlationId }: { expectedVersion?: number; correlationId?: string } = {},
  ): void {
    this.recordUsage(sessionId, capability, units, units, expectedVersion, correlationId);
  }

  private requireAvailable(sessionId: string, capability: string, units: number, now: number, expectedVersion?: number) {
    if (!Number.isSafeInteger(units) || units < 1) throw new RangeError('Usage must be a positive integer');
    const state = this.storage.readRuntime();
    if (!state) throw new Error('Runtime is not initialized');
    assertActionAllowed(state, sessionId, now, capability, this.allowedCapabilities, expectedVersion);
    const { db } = this.storage;
    const pending = db.prepare("SELECT 1 FROM resource_leases WHERE actual IS NULL AND lane='legacy'").get();
    if (pending) throw new Error('An unsettled lease is holding the execution slot');
    const period = new Date(now).toISOString().slice(0, 10);
    const row = db.prepare(`
      SELECT COALESCE(SUM(COALESCE(actual,reserved)),0) AS total FROM resource_leases WHERE period=? AND parent_id IS NULL
    `).get(period);
    if (units > state.daily_budget - Number(row?.total)) throw new BudgetExhaustedError();
    return period;
  }

  private recordUsage(sessionId: string, capability: string, units: number, actual: number | null,
    expectedVersion?: number, correlationId?: string,
  ): string {
    return this.storage.transaction(() => {
      const now = this.now();
      const period = this.requireAvailable(sessionId, capability, units, now, expectedVersion);
      const id = newId();
      this.storage.db.prepare('INSERT INTO resource_leases (id, period, capability, reserved, actual) VALUES (?, ?, ?, ?, ?)')
        .run(id, period, capability, units, actual);
      this.storage.append({ ...newEvent('resource.reserved', 'resource', now, { id, period, capability, units }), correlationId });
      if (actual !== null) this.storage.append({ ...newEvent('resource.settled', 'resource', now, { id, actual }), correlationId });
      return id;
    });
  }

  settle(id: string, actual: number): void {
    if (!Number.isSafeInteger(actual) || actual < 0) throw new RangeError('Usage must be a nonnegative integer');
    this.storage.transaction(() => {
      const { db } = this.storage;
      const row = db.prepare("SELECT reserved, actual FROM resource_leases WHERE id = ? AND lane='legacy'").get(id);
      if (!row) throw new Error('Unknown resource lease');
      if (row.actual === actual) return;
      if (row.actual !== null) throw new Error('Resource lease is already settled');
      if (actual > Number(row.reserved)) throw new Error('Usage exceeds the reservation and requires reconciliation');
      db.prepare('UPDATE resource_leases SET actual = ? WHERE id = ?').run(actual, id);
      this.storage.append(newEvent('resource.settled', 'resource', this.now(), { id, actual }));
    });
  }
}
export { defaultModelBudget, ModelBudget, reconcileModelUsage, usageOverReservedType } from './model-budget.ts';
export type { ModelBudgetLimits, ModelBudgetOptions } from './model-budget.ts';
