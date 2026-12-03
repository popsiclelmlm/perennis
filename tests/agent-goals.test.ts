import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { incomeClaim, setGoal, closeGoal, activeGoal } from '../packages/agent/src/index.ts';
import { newEvent } from '../packages/protocol/src/index.ts';
import { BalanceBook, Storage } from '../packages/storage/src/index.ts';
import { tempDir } from './sdk/support.ts';

const goalInput = {
  statement: 'Earn net USD', metric: { type: 'balance', account: 'agent-income', kind: 'usd', net: true }, target: '100',
};

test('S1 验收 4：自报不入账，CLI 确认只入账一次，净进度扣除支出', (t) => {
  const db = join(tempDir(t), 'agent.sqlite');
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath,
    ['--disable-warning=ExperimentalWarning', 'apps/agent/src/main.ts', '--db', db, ...args], { encoding: 'utf8' }));
  cli('goal', 'set', '--file', 'config/agent/default-goal.json');
  const storage = new Storage(db);
  t.after(() => storage.close());
  const book = new BalanceBook(storage);
  const claim = incomeClaim('20.15', 'Fixture income');
  storage.append(newEvent('app.income.claimed', 'agent', Date.now(), claim));
  assert.equal(cli('goal', 'show').progress.amount, '0');
  const confirmed = cli('confirm-income', claim.claimId);
  assert.deepEqual(cli('confirm-income', claim.claimId), confirmed);
  book.saveAccount({ id: 'agent-spend' });
  book.adjust({ account: 'agent-spend', kind: 'usd', amount: '1.02', reason: 'other' });
  assert.equal(cli('goal', 'show').progress.amount, '19.13');
  const [record, ...others] = book.history('agent-income', { kind: 'usd' });
  assert.equal(others.length, 0);
  assert.equal(record.id, confirmed.snapshotId);
  assert.equal(record.entry, 'adjustment');
  assert.match(record.note!, new RegExp(claim.claimId));
});

test('S1-a：目标更新保留 ID，替换关闭原目标，未达标不能标记完成', (t) => {
  const storage = new Storage(join(tempDir(t), 'agent.sqlite'), { create: true });
  t.after(() => storage.close());
  const first = setGoal(storage, goalInput);
  assert.equal(setGoal(storage, { ...goalInput, target: '200' }).goalId, first.goalId);
  assert.notEqual(setGoal(storage, { ...goalInput, statement: 'Replacement' }).goalId, first.goalId);
  assert.throws(() => closeGoal(storage, 'achieved'), /target/);
  closeGoal(storage, 'abandoned');
  assert.equal(activeGoal(storage), null);
  assert.deepEqual(storage.readEvents().map((event) => event.type),
    ['app.goal.set', 'app.goal.updated', 'app.goal.closed', 'app.goal.set', 'app.goal.closed']);
});
