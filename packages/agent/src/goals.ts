import { newEvent, newId } from '@perennis/protocol';
import { addDecimal, BalanceBook, compareDecimal, formatDecimal, parseDecimal, subtractDecimal } from '@perennis/storage';
import type { Storage } from '@perennis/storage';
import { z } from 'zod';
import { events } from './events.ts';

export const decimal = z.string().max(100).refine((value) => {
  try { parseDecimal(value); return true; } catch { return false; }
}, 'Expected a decimal string');
const positive = decimal.pipe(z.string().refine((value) => parseDecimal(value).units > 0n, 'Expected a positive amount'));
export const goalSchema = z.strictObject({
  statement: z.string().trim().min(1).max(2000),
  metric: z.strictObject({
    type: z.literal('balance'), account: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
    kind: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), net: z.boolean(),
  }),
  target: positive, deadline: z.iso.datetime().optional(),
});
const storedGoalSchema = goalSchema.extend({ goalId: z.uuid() });
const closedSchema = z.strictObject({ goalId: z.uuid(), reason: z.enum(['achieved', 'abandoned', 'replaced']) });
const claimSchema = z.strictObject({ claimId: z.uuid(), amount: positive, note: z.string().trim().min(1).max(1000) });
export type Goal = z.infer<typeof storedGoalSchema>;

export function activeGoal(storage: Storage): Goal | null {
  const latest = events(storage, 'app.goal.set', 'app.goal.updated', 'app.goal.closed').at(-1);
  return latest && latest.type !== 'app.goal.closed' ? storedGoalSchema.parse(latest.payload) : null;
}

export function setGoal(storage: Storage, input: unknown, now = Date.now()): Goal {
  const goal = goalSchema.parse(input);
  return storage.transaction(() => {
    const previous = activeGoal(storage);
    const updated = previous?.statement === goal.statement && JSON.stringify(previous.metric) === JSON.stringify(goal.metric);
    if (previous && !updated) {
      storage.append(newEvent('app.goal.closed', 'operator', now, { goalId: previous.goalId, reason: 'replaced' }));
    }
    const stored = { goalId: updated ? previous.goalId : newId(), ...goal };
    storage.append(newEvent(updated ? 'app.goal.updated' : 'app.goal.set', 'operator', now, stored));
    return stored;
  });
}

export function closeGoal(storage: Storage, reason: unknown, now = Date.now()): void {
  storage.transaction(() => {
    const goal = activeGoal(storage);
    if (!goal) throw new Error('No active goal');
    const payload = closedSchema.parse({ goalId: goal.goalId, reason });
    if (payload.reason === 'achieved' && !goalProgress(storage, goal).achieved) throw new Error('Goal target has not been reached');
    storage.append(newEvent('app.goal.closed', 'operator', now, payload));
  });
}

export function goalProgress(storage: Storage, goal: Goal) {
  const book = new BalanceBook(storage);
  const { account, kind, net } = goal.metric;
  const total = (id: string) => {
    const observation = book.latest(id, kind);
    return book.history(id, { kind, entry: 'adjustment' })
      .filter((item) => !observation || item.observedAt > observation.observedAt ||
        (item.observedAt === observation.observedAt && item.seq > observation.seq))
      .reduce((amount, item) => addDecimal(amount, parseDecimal(item.amount)), parseDecimal(observation?.amount ?? '0'));
  };
  const income = total(account);
  const spend = net ? total('agent-spend') : parseDecimal('0');
  const progress = subtractDecimal(income, spend);
  return {
    amount: formatDecimal(progress), income: formatDecimal(income), spend: formatDecimal(spend),
    achieved: compareDecimal(progress, parseDecimal(goal.target)) >= 0,
  };
}

export function incomeClaim(amount: string, note: string) {
  return claimSchema.parse({ claimId: newId(), amount, note });
}

export function confirmIncome(storage: Storage, claimId: string, now = Date.now()): string {
  return storage.transaction(() => {
    const confirmations = events(storage, 'app.income.confirmed');
    for (const event of confirmations) {
      const payload = event.payload as { claimId: string; snapshotId: string };
      if (payload.claimId === claimId) return payload.snapshotId;
    }
    const event = events(storage, 'app.income.claimed').find((item) =>
      (item.payload as { claimId?: string }).claimId === claimId);
    if (!event) throw new Error('Unknown income claim');
    const claim = claimSchema.parse(event.payload);
    const book = new BalanceBook(storage, () => now);
    book.saveAccount({ id: 'agent-income' });
    const snapshot = book.adjust({
      account: 'agent-income', kind: 'usd', unit: 'USD', amount: claim.amount, reason: 'other',
      note: `claimId=${claimId}`,
    });
    storage.append({
      ...newEvent('app.income.confirmed', 'operator', now, { claimId, snapshotId: snapshot.id }),
      causationId: event.id,
    });
    return snapshot.id;
  });
}

export function pendingIncome(storage: Storage) {
  const history = events(storage, 'app.income.claimed', 'app.income.confirmed');
  const confirmed = new Set(history.filter((event) => event.type === 'app.income.confirmed')
    .map(({ payload }) => (payload as { claimId: string }).claimId));
  return history.filter((event) => event.type === 'app.income.claimed').map((event) => ({
    ...claimSchema.parse(event.payload), at: event.at, correlationId: event.correlationId,
  })).filter(({ claimId }) => !confirmed.has(claimId));
}
