import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runRuntime } from '../apps/runtime/src/runtime.ts';
import { EventBus, LifeKernel, Scheduler, VirtualClock } from '../packages/kernel/src/index.ts';
import { newEvent } from '../packages/protocol/src/index.ts';
import { ResourceManager } from '../packages/security/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';
import { migrations } from '../packages/storage/src/schema.ts';

test('migration and live backup preserve the committed state, events, and checkpoints', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'perennis-backup-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'runtime.sqlite');
  const backup = join(directory, 'backup.sqlite');
  const clock = new VirtualClock(1_000);
  const storage = new Storage(path, { create: true });
  try {
    const kernel = new LifeKernel(storage, clock);
    kernel.initialize('perennis-001');
    kernel.claim();
    const expected = kernel.control('pause');
    assert.equal(storage.db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
    assert.equal(storage.db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1);
    await storage.backupTo(backup);
    await assert.rejects(storage.backupTo(backup), { code: 'EEXIST' });

    const restored = new Storage(backup, { readOnly: true });
    try {
      assert.deepEqual(new LifeKernel(restored, clock).status(), expected);
      assert.deepEqual(restored.readEvents(), storage.readEvents());
      assert.equal(restored.db.prepare('SELECT COUNT(*) AS count FROM checkpoints').get()?.count, 3);
    } finally {
      restored.close();
    }
  } finally {
    storage.close();
  }

  const unrelated = join(directory, 'unrelated.sqlite');
  const db = new DatabaseSync(unrelated);
  db.exec('CREATE TABLE existing_data (value TEXT)');
  db.close();
  assert.throws(() => new Storage(unrelated, { create: true }), /does not belong to Perennis/);
});

test('a v1 database can be inspected before its next writable open migrates it', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'perennis-v1-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'runtime.sqlite');
  const clock = new VirtualClock();
  const original = new DatabaseSync(path);
  original.exec(`
    ${migrations[0]}
    PRAGMA application_id = 0x50455201;
    PRAGMA user_version = 1;
    INSERT INTO runtime_state (singleton, identity_id, created_at, lifecycle, mode, state_version, daily_budget)
    VALUES (1, 'perennis-v1', 0, 'IDLE', 'running', 1, 0);
    INSERT INTO events (id, type, source, timestamp, priority, payload, schema_version)
    VALUES ('legacy-init', 'life.initialized', 'kernel', 0, 0, '{}', 1);
  `);
  original.close();

  const reader = new Storage(path, { readOnly: true });
  const expected = new LifeKernel(reader, clock).status();
  const events = reader.readEvents();
  try {
    assert.equal(expected.id, 'perennis-v1');
    assert.equal(events[0]?.id, 'legacy-init');
    assert.equal(reader.db.prepare('PRAGMA user_version').get()?.user_version, 1);
  } finally {
    reader.close();
  }

  const migrated = new Storage(path);
  try {
    assert.deepEqual(new LifeKernel(migrated, clock).status(), expected);
    assert.deepEqual(migrated.readEvents(), events);
    assert.equal(migrated.db.prepare('PRAGMA user_version').get()?.user_version, migrations.length);
    assert.equal(migrated.db.prepare('SELECT COUNT(*) AS count FROM goals').get()?.count, 0);
  } finally {
    migrated.close();
  }
});

test('the outbox rolls back failed handlers, deduplicates and resumes delivery after reopening', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'perennis-outbox-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'runtime.sqlite');
  const storage = new Storage(path, { create: true });
  const first = newEvent('sample.first', 'test', 10, {});
  const second = newEvent('sample.second', 'test', 5, {});
  try {
    storage.db.exec('CREATE TABLE handled (id TEXT PRIMARY KEY)');
    const sequence = storage.append(first);
    assert.equal(storage.append(first), sequence);
    assert.ok(storage.append(second) > sequence);
    assert.throws(() => storage.transaction(() => {
      storage.append(newEvent('sample.rolled_back', 'test', 10, {}));
      throw new Error('abort transaction');
    }), /abort transaction/);
    assert.equal(storage.readEvents().length, 2);
    const result = new EventBus(storage).drain('worker', (event) => {
      storage.db.prepare('INSERT INTO handled VALUES (?)').run(event.id);
      throw new Error('forced handler failure');
    }, { maxAttempts: 2 });
    assert.deepEqual(result, { delivered: 0, deadLetters: 0, retryPending: true });
    assert.equal(storage.db.prepare('SELECT COUNT(*) AS count FROM handled').get()?.count, 0);
  } finally {
    storage.close();
  }

  const reopened = new Storage(path);
  try {
    const bus = new EventBus(reopened);
    const result = bus.drain('worker', (event) => {
      reopened.db.prepare('INSERT INTO handled VALUES (?)').run(event.id);
      if (event.id === first.id) throw new Error('forced handler failure');
    }, { maxAttempts: 2 });
    assert.deepEqual(result, { delivered: 1, deadLetters: 1, retryPending: false });
    assert.equal(reopened.db.prepare('SELECT id FROM handled').get()?.id, second.id);
    assert.equal(reopened.db.prepare('SELECT attempts FROM event_failures WHERE dead_letter = 1').get()?.attempts, 2);
    assert.equal(bus.drain('worker', () => assert.fail('offset was lost')).delivered, 0);
  } finally {
    reopened.close();
  }
});

test('the scheduler skips missed ticks, rejects duplicates and cancels timed-out work', { timeout: 2_000 }, async () => {
  const clock = new VirtualClock();
  const scheduler = new Scheduler(clock);
  const ticks: number[] = [];
  const job = { id: 'tick', intervalMs: 10, timeoutMs: 10, run: () => { ticks.push(clock.now()); } };
  const cancel = scheduler.every(job);
  assert.throws(() => scheduler.every(job), /already registered/);
  const running = scheduler.run(new AbortController().signal);
  clock.advance(35);
  await setImmediate();
  assert.deepEqual(ticks, [35]);
  clock.advance(5);
  await setImmediate();
  assert.deepEqual(ticks, [35, 40]);
  cancel();
  await running;

  let taskSignal: AbortSignal | undefined;
  scheduler.every({ id: 'slow', intervalMs: 5, timeoutMs: 20, run: async (signal) => {
    taskSignal = signal;
    await clock.sleep(999, signal);
  } });
  const failure = assert.rejects(scheduler.run(new AbortController().signal), /timed out/);
  clock.advance(5);
  await setImmediate();
  assert.equal(taskSignal?.aborted, false);
  clock.advance(20);
  await failure;
  assert.equal(taskSignal?.aborted, true);
});

test('reservation and settlement enforce capability, budget, and shutdown in the same database', () => {
  const storage = new Storage(':memory:');
  try {
    const clock = new VirtualClock();
    const kernel = new LifeKernel(storage, clock);
    const resources = new ResourceManager(storage, () => clock.now());
    kernel.initialize('perennis-budget', 10);
    const session = kernel.claim();
    assert.throws(() => resources.reserve(session, 'shell', 1), /denied/);
    assert.throws(() => resources.reserve(session, 'cognition.mock', 11), /exhausted/);
    const lease = resources.reserve(session, 'cognition.mock', 9);
    assert.throws(() => resources.reserve(session, 'cognition.mock', 1), /unsettled/);
    assert.throws(() => resources.settle(lease, 10), /reconciliation/);
    resources.settle(lease, 3);
    resources.settle(lease, 3);
    assert.throws(() => resources.reserve(session, 'cognition.mock', 8), /exhausted/);
    const last = resources.reserve(session, 'cognition.mock', 7);
    kernel.control('stop');
    assert.throws(() => resources.reserve(session, 'cognition.mock', 1), /does not permit/);
    resources.settle(last, 7);
    const replacement = kernel.claim({ restartStopped: true });
    assert.throws(() => resources.reserve(session, 'cognition.mock', 1), /does not permit/);
    assert.throws(() => resources.reserve(replacement, 'cognition.mock', 1), /exhausted/);
    assert.equal(storage.readEvents().filter((event) => event.type === 'resource.settled').length, 2);
  } finally {
    storage.close();
  }
});

test('runtime heartbeats, senses, checkpoints, pauses and honors remote stop on a virtual clock', { timeout: 2_000 }, async () => {
  const storage = new Storage(':memory:');
  const clock = new VirtualClock();
  const kernel = new LifeKernel(storage, clock);
  const cancellation = new AbortController();
  kernel.initialize('perennis-runtime');
  const running = runRuntime(storage, { clock, signal: cancellation.signal });
  const advance = async (seconds: number) => {
    for (let tick = 0; tick < seconds; tick += 1) {
      clock.advance(1_000);
      await setImmediate();
    }
  };
  const observations = () => storage.readEvents().filter((event) => event.type === 'perception.observed');
  try {
    await advance(10);
    assert.deepEqual(observations().map((event) => event.source), ['time', 'system']);
    kernel.control('pause');
    await advance(10);
    assert.equal(observations().length, 2);
    assert.equal(kernel.status().lastHeartbeatAt, 20_000);
    kernel.control('resume');
    await advance(40);
    assert.equal(observations().length, 10);
    const checkpoint = storage.db.prepare('SELECT MAX(created_at) AS latest FROM checkpoints').get();
    assert.equal(checkpoint?.latest, 60_000);
    kernel.control('stop');
    await advance(1);
    await running;
    assert.equal(kernel.status().lifecycle, 'STOPPED');
  } finally {
    cancellation.abort();
    await running;
    storage.close();
  }
});
