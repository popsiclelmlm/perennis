// 故障注入：kill -9 后重启，断言已确认事件、租约接管、预算对账、观察去重和笔记文件的不变量。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay, setImmediate } from 'node:timers/promises';
import {
  budgetRemaining, budgetUsedToday, defaultModelBudget, feedSensor, NotesWorkspace, readGoals, recordFeedItem, recordObservation, reconcileModelUsage, recoverNotes,
  runRuntime, sha256,
} from '../apps/runtime/src/runtime.ts';
import type { AutonomySettings } from '../apps/runtime/src/runtime.ts';
import { LifeKernel, VirtualClock } from '../packages/kernel/src/index.ts';
import { MockCognitionProvider, PiCognitionProvider } from '../packages/providers/src/index.ts';
import type { CognitionProvider } from '../packages/protocol/src/index.ts';
import { backupMemory, restoreMemory, Storage } from '../packages/storage/src/index.ts';
import {
  count, drive, eventsOf, expectKilled, feedContent, feedTitle, goalScript, noteFor, readAck, runChild, slugFor, spawnChild,
} from './fault/support.ts';

const owner = 'perennis-fault';
const storageModule = new URL('../packages/storage/src/index.ts', import.meta.url).href;
// 上午 8 点（UTC），离日界足够远
const t0 = Date.UTC(2026, 10, 28, 8);

function setup(t: { after(callback: () => void): void }, dailyBudget = 40) {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-fault-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'runtime.sqlite');
  const storage = new Storage(db, { create: true });
  new LifeKernel(storage, new VirtualClock(t0)).initialize(owner, dailyBudget);
  return { dir, db, storage };
}

/** 崩溃后：不在租约有效期内抢占；过期之后接管，返回能接管的时刻 */
function assertTakeover(storage: Storage): number {
  const state = storage.readRuntime()!;
  assert.notEqual(state.session_id, null, '崩溃的会话仍持有租约');
  assert.ok(state.session_expires_at !== null && state.heartbeat_at !== null);
  assert.throws(() => new LifeKernel(storage, new VirtualClock(state.heartbeat_at!)).claim(), /already owns this database/);
  return state.session_expires_at! + 1;
}

/** 崩溃时已确认（已提交）的事件在恢复后一条不少、顺序和身份不变，且没有重复 */
function assertAcknowledged(storage: Storage, ackFile: string) {
  const ack = readAck(ackFile);
  assert.ok(ack.length > 0);
  const rows = storage.db.prepare('SELECT seq, id, type FROM events WHERE seq <= ? ORDER BY seq').all(ack.at(-1)!.seq);
  assert.deepEqual(rows.map((row) => ({ ...row })), ack);
  assert.equal(count(storage, 'SELECT COUNT(*) - COUNT(DISTINCT id) AS count FROM events'), 0);
  return ack;
}

async function restart(storage: Storage, at: number, autonomy: AutonomySettings,
  until: () => boolean) {
  const clock = new VirtualClock(at);
  const stop = new AbortController();
  const running = runRuntime(storage, { clock, signal: stop.signal, autonomy });
  try {
    // 目标完成之后认知还要再做一轮总结；等唤醒真正结束再停，免得把它算成中断
    await drive(clock, () => until() && count(storage, "SELECT COUNT(*) AS count FROM wakes WHERE status = 'running'") === 0);
  } finally {
    stop.abort();
    await running;
  }
  return clock;
}

async function settle(clock: VirtualClock, ms = 0) {
  clock.advance(ms);
  for (let tick = 0; tick < 30; tick += 1) await setImmediate();
}

const completedGoal = (storage: Storage, observationId: string) =>
  readGoals(storage).find((goal) => goal.origin.eventId === observationId && goal.status === 'completed');

test('kill -9 during cognition: acknowledged events survive, the lease is taken over, budget leases reconcile once',
  { timeout: 20_000 }, async (t) => {
    const { dir, db, storage } = setup(t);
    const a = recordObservation(storage, 'Routine observation A.', t0);
    const b = recordObservation(storage, 'Observation B crash-here.', t0);
    storage.close();
    const ackFile = join(dir, 'ack.json');
    expectKilled(await runChild({ db, startAt: t0, fault: 'cognition', marker: 'crash-here', tokenBudget: true, ackFile }));

    const recovered = new Storage(db);
    t.after(() => recovered.close());
    assertAcknowledged(recovered, ackFile);
    assert.ok(completedGoal(recovered, a.id), 'A 在崩溃前已完成');
    const crashed = recovered.db.prepare("SELECT id, status FROM model_dispatches WHERE correlation_id = ?").all(b.id);
    assert.deepEqual(crashed.map((row) => row.status), ['pending', 'pending']);
    const before = budgetUsedToday(recovered, t0);
    assert.equal(before, count(recovered, 'SELECT COUNT(*) AS count FROM model_dispatches'), '在途请求按预留计入当日预算');

    const resumeAt = assertTakeover(recovered);
    await restart(recovered, resumeAt, { provider: new MockCognitionProvider(goalScript()), allowRuntimeStatus: true,
      tokenBudget: defaultModelBudget }, () => completedGoal(recovered, b.id) !== undefined);

    assert.equal(eventsOf(recovered, 'life.recovered').length, 1);
    assert.equal(eventsOf(recovered, 'cognition.requested', a.id).length, 1, '已完成的观察不重复处理');
    assert.equal(eventsOf(recovered, 'goal.completed', a.id).length, 1);
    assert.equal(eventsOf(recovered, 'goal.accepted', b.id).length, 1, '恢复后沿用已接受的目标');
    assert.equal(eventsOf(recovered, 'goal.completed', b.id).length, 1);
    assert.deepEqual(eventsOf(recovered, 'goal.resumed', b.id).map((event) => (event.payload as { reason: string }).reason),
      ['interrupted']);
    assert.equal(count(recovered, 'SELECT COUNT(*) AS count FROM cognition_work'), 2);
    const work = readGoals(recovered).find((goal) => goal.origin.eventId === b.id)!.work;
    assert.equal(work.attempts, 2);
    assert.equal(work.failures, 1);
    assert.equal(count(recovered, "SELECT COUNT(*) AS count FROM wakes WHERE status = 'running'"), 0);
    assert.equal(count(recovered, "SELECT COUNT(*) AS count FROM wakes WHERE status = 'interrupted'"), 1);

    // 崩溃会话的两笔预留仍未结算，继续计入预算；迟到的用量回执只结算一次
    assert.equal(recovered.unresolvedModelDispatches().pending, 2);
    assert.equal(budgetUsedToday(recovered, t0), count(recovered, 'SELECT COUNT(*) AS count FROM model_dispatches'));
    const receipt = (id: string) => ({ dispatchId: id, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0 });
    for (const row of crashed) {
      assert.equal(reconcileModelUsage(recovered, () => resumeAt, receipt(String(row.id))), 'settled');
      assert.equal(reconcileModelUsage(recovered, () => resumeAt, receipt(String(row.id))), 'settled');
      assert.throws(() => reconcileModelUsage(recovered, () => resumeAt, { ...receipt(String(row.id)), outputTokens: 6 }),
        /Conflicting model usage receipt/);
    }
    assert.equal(recovered.unresolvedModelDispatches().pending, 0);
    assert.equal(count(recovered, 'SELECT COUNT(*) - COUNT(DISTINCT dispatch_id) AS count FROM usage_ledger'), 0);
    assert.equal(count(recovered, 'SELECT COUNT(*) AS count FROM resource_leases WHERE actual IS NULL'), 0);
  });

test('a stalled owner whose lease expired is taken over and every late write it attempts is fenced', { timeout: 10_000 }, async (t) => {
  const { db, storage } = setup(t);
  const a = recordObservation(storage, 'Observation owned by a stalled process.', t0);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const late: string[] = [];
  // 旧进程：发出第一个请求后卡住（例如被 SIGSTOP 或长时间 GC），醒来后继续尝试行动和请求
  const stalled: CognitionProvider = {
    modelId: 'mock',
    async reason(request) {
      request.beforeModelRequest();
      await gate;
      const propose = request.tools.find((tool) => tool.name === 'propose_goal')!;
      try { await propose.execute('late_0', { title: 'Late', rationale: 'Late.', capability: 'read_runtime_status' }, request.signal); }
      catch (error) { late.push((error as Error).message); }
      try { request.beforeModelRequest(); } catch (error) { late.push((error as Error).message); }
      throw new Error('stalled process gave up');
    },
  };
  const oldClock = new VirtualClock(t0);
  const oldStop = new AbortController();
  const old = runRuntime(storage, { clock: oldClock, signal: oldStop.signal, autonomy: { provider: stalled, allowRuntimeStatus: true } });
  await settle(oldClock);
  const oldSession = storage.readRuntime()!.session_id!;
  assert.equal(eventsOf(storage, 'resource.reserved').length, 1);

  // 新进程在租约过期后接管，并处理同一条观察
  const fresh = new Storage(db);
  t.after(() => fresh.close());
  const takeoverAt = assertTakeover(fresh);
  await restart(fresh, takeoverAt, { provider: new MockCognitionProvider(goalScript()), allowRuntimeStatus: true },
    () => completedGoal(fresh, a.id) !== undefined);
  const newSession = fresh.readRuntime()!.session_id;
  const takeover = eventsOf(fresh, 'life.recovered')[0];

  // 旧进程醒来：行动被拒绝、请求不再计费、心跳失败后自行退出，不改动新会话的状态
  release();
  await settle(oldClock, 1_000);
  await old;
  oldStop.abort();
  assert.deepEqual(late, ['Runtime does not permit new actions', 'Runtime does not permit new actions']);
  assert.notEqual(newSession, oldSession);
  assert.equal(fresh.readRuntime()!.session_id, newSession, '旧会话没有覆盖新会话');
  assert.equal(fresh.readRuntime()!.mode, 'stopped', '新进程正常停止后的状态保持不变');
  assert.equal(eventsOf(fresh, 'goal.proposed', a.id).length, 1);
  assert.equal(eventsOf(fresh, 'goal.completed', a.id).length, 1);
  assert.equal(count(fresh, "SELECT COUNT(*) AS count FROM events WHERE type = 'resource.reserved' AND seq > ? AND timestamp < ?",
    takeover.seq, takeoverAt), 0, '旧时钟下没有新的计费');
  assert.equal(eventsOf(fresh, 'life.degraded').length, 0);
});

function seedFeed(storage: Storage, label: string, at = t0) {
  return recordFeedItem(storage, { source: 'fixture', url: `https://example.invalid/${label}`, title: feedTitle(label),
    content: feedContent(label) }, at);
}

test('kill -9 during an action: the uncommitted evidence is rolled back and the accepted goal completes once after takeover',
  { timeout: 20_000 }, async (t) => {
    const { dir, db, storage } = setup(t);
    const a = recordObservation(storage, 'Routine observation A.', t0);
    const b = recordObservation(storage, 'Observation B.', t0);
    storage.close();
    const ackFile = join(dir, 'ack.json');
    expectKilled(await runChild({ db, startAt: t0, fault: 'action', target: b.id, ackFile }));

    const recovered = new Storage(db);
    t.after(() => recovered.close());
    assertAcknowledged(recovered, ackFile);
    assert.equal(eventsOf(recovered, 'goal.accepted', b.id).length, 1);
    assert.equal(eventsOf(recovered, 'action.completed', b.id).length, 0, '崩溃中的行动没有留下半条证据');
    const charged = eventsOf(recovered, 'resource.settled').length;
    assert.equal(budgetUsedToday(recovered, t0), charged, '已发出的模型请求都已计费，没有悬空租约');

    await restart(recovered, assertTakeover(recovered), { provider: new MockCognitionProvider(goalScript()), allowRuntimeStatus: true },
      () => completedGoal(recovered, b.id) !== undefined);
    assert.equal(eventsOf(recovered, 'cognition.requested', a.id).length, 1);
    assert.equal(eventsOf(recovered, 'action.completed', b.id).length, 1);
    assert.equal(eventsOf(recovered, 'goal.completed', b.id).length, 1);
    assert.equal(count(recovered, 'SELECT COUNT(*) AS count FROM resource_leases WHERE actual IS NULL'), 0);
    assert.equal(budgetUsedToday(recovered, t0), eventsOf(recovered, 'resource.settled').length);
  });

test('kill -9 before a note temp file is renamed: no partial note is visible and recovery removes the temp file',
  { timeout: 20_000 }, async (t) => {
    const { dir, db, storage } = setup(t);
    const workspace = join(dir, 'workspace');
    const feed = seedFeed(storage, 'tmp');
    const path = `notes/${slugFor(feed.snapshot)}.md`;
    storage.close();
    expectKilled(await runChild({ db, workspace, startAt: t0, fault: 'note-tmp', marker: path.slice('notes/'.length) }));

    const leftovers = readdirSync(join(workspace, 'notes'));
    assert.deepEqual(leftovers.map((name) => name.replace(/\.\d+\.tmp$/, '.PID.tmp')), [`.${slugFor(feed.snapshot)}.PID.tmp`]);
    const recovered = new Storage(db);
    t.after(() => recovered.close());
    const notes = new NotesWorkspace(workspace);
    notes.attach(recovered);
    assert.equal(notes.read(path), undefined);
    assert.equal(recovered.memory.note(owner, path), undefined);

    await restart(recovered, assertTakeover(recovered), { provider: new MockCognitionProvider(goalScript()), notes },
      () => completedGoal(recovered, feed.id) !== undefined);
    assert.deepEqual(readdirSync(join(workspace, 'notes')), [`${slugFor(feed.snapshot)}.md`], '恢复后不留临时文件');
    assert.deepEqual(eventsOf(recovered, 'notes.recovered').map((event) => (event.payload as { action: string }).action),
      ['temporary_removed']);
    assert.equal(readFileSync(join(workspace, path), 'utf8'), noteFor(feed.snapshot, feedTitle('tmp')));
    assert.equal(notes.read(path), noteFor(feed.snapshot, feedTitle('tmp')));
  });

test('kill -9 after a note is renamed but before its binding commits: the dirty file is identified and the goal still completes',
  { timeout: 20_000 }, async (t) => {
    const { dir, db, storage } = setup(t);
    const workspace = join(dir, 'workspace');
    const feed = seedFeed(storage, 'commit');
    const path = `notes/${slugFor(feed.snapshot)}.md`;
    storage.close();
    expectKilled(await runChild({ db, workspace, startAt: t0, fault: 'note-commit', target: feed.id }));

    const recovered = new Storage(db);
    t.after(() => recovered.close());
    assert.equal(readFileSync(join(workspace, path), 'utf8'), noteFor(feed.snapshot, feedTitle('commit')), '文件已经就位');
    assert.equal(recovered.memory.note(owner, path), undefined, '但没有提交的绑定');
    assert.equal(eventsOf(recovered, 'action.completed', feed.id).length, 0);
    const notes = new NotesWorkspace(workspace);
    notes.attach(recovered);
    assert.equal(notes.read(path), undefined, '未绑定的文件对检索和读取不可见');
    assert.deepEqual(notes.search('coolant'), []);

    await restart(recovered, assertTakeover(recovered), { provider: new MockCognitionProvider(goalScript()), notes },
      () => completedGoal(recovered, feed.id) !== undefined);
    assert.equal(eventsOf(recovered, 'action.completed', feed.id).length, 1);
    assert.equal(recovered.memory.note(owner, path)?.sha256 !== undefined, true);
    assert.equal(notes.read(path), noteFor(feed.snapshot, feedTitle('commit')));
    const dirty = noteFor(feed.snapshot, feedTitle('commit'));
    const quarantined = `.${slugFor(feed.snapshot)}.${sha256(dirty).slice(0, 16)}.orphan`;
    assert.deepEqual(readdirSync(join(workspace, 'notes')).sort(), [quarantined, `${slugFor(feed.snapshot)}.md`].sort());
    assert.equal(readFileSync(join(workspace, 'notes', quarantined), 'utf8'), dirty, '脏文件被隔离保留，供操作者检查');
    assert.deepEqual(eventsOf(recovered, 'notes.recovered').map((event) => event.payload),
      [{ path, action: 'quarantined', file: quarantined, sha256: sha256(dirty) }]);

    // 扩写已有笔记时崩溃留下的状态：文件已是新内容，绑定仍是旧内容。恢复按绑定还原
    writeFileSync(join(workspace, path), `${dirty}\n- An uncommitted extension [^1]\n`);
    assert.equal(notes.read(path), undefined);
    recoverNotes(recovered, notes, t0);
    assert.equal(readFileSync(join(workspace, path), 'utf8'), dirty);
    assert.equal(notes.read(path), dirty);
    assert.equal(eventsOf(recovered, 'notes.recovered').at(-1)?.payload && (eventsOf(recovered, 'notes.recovered').at(-1)!.payload as
      { action: string }).action, 'restored');
  });

test('kill -9 during feed ingest: the torn snapshot frame is never cataloged and the next ingest overwrites it',
  { timeout: 20_000 }, async (t) => {
    const { dir, db, storage } = setup(t);
    storage.close();
    const ackFile = join(dir, 'ack.json');
    expectKilled(await runChild({ db, startAt: t0, fault: 'ingest', marker: 'crash-here', feeds: ['first', 'crash-here'], ackFile }));

    const recovered = new Storage(db);
    t.after(() => recovered.close());
    const ack = assertAcknowledged(recovered, ackFile);
    const observed = recovered.readEvents(0, 1_000).filter((event) => event.type === 'perception.observed' && event.source === 'feed.sensor');
    assert.equal(observed.length, 1);
    assert.ok(ack.some((event) => event.id === observed[0].id));
    assert.equal(count(recovered, 'SELECT COUNT(*) AS count FROM event_catalog'), count(recovered,
      "SELECT COUNT(*) AS count FROM events WHERE type = 'perception.observed'"));
    recovered.memory.verifyEvidence();

    const clock = await restart(recovered, assertTakeover(recovered), { provider: new MockCognitionProvider(goalScript()),
      allowSourceSnapshots: true }, () => completedGoal(recovered, observed[0].id) !== undefined);
    const later = seedFeed(recovered, 'after-restart', clock.now());
    recovered.memory.verifyEvidence();
    assert.equal(recovered.memory.readFeed(owner, later.id, later.snapshot), feedContent('after-restart'));
    assert.equal(recovered.memory.readFeed(owner, observed[0].id, (observed[0].payload as { snapshot: string }).snapshot),
      feedContent('first'));
    assert.equal(eventsOf(recovered, 'cognition.requested', observed[0].id).length, 1);
  });

test('kill -9 while the memory outbox is published: the FTS projection replays without duplicates', { timeout: 20_000 }, async (t) => {
  const { dir, db, storage } = setup(t);
  const feed = seedFeed(storage, 'outbox');
  storage.close();
  const ackFile = join(dir, 'ack.json');
  expectKilled(await runChild({ db, startAt: t0, fault: 'outbox', ackFile }));

  const recovered = new Storage(db);
  t.after(() => recovered.close());
  assertAcknowledged(recovered, ackFile);
  assert.equal(count(recovered, 'SELECT COUNT(*) AS count FROM memory_outbox WHERE published = 1'), 0);
  assert.equal(count(recovered, 'SELECT COUNT(*) AS count FROM memory_fts'), 0, 'FTS 投影与送达标记一起回滚');
  assert.ok(completedGoal(recovered, feed.id), '崩溃前已完成的观察');

  await restart(recovered, assertTakeover(recovered), { provider: new MockCognitionProvider(goalScript()), allowSourceSnapshots: true },
    () => count(recovered, 'SELECT COUNT(*) AS count FROM memory_outbox WHERE published = 0') === 0);
  const outbox = count(recovered, 'SELECT COUNT(*) AS count FROM memory_outbox');
  assert.equal(count(recovered, 'SELECT COUNT(*) AS count FROM memory_fts'), outbox);
  assert.equal(recovered.memory.search(owner, 'coolant outbox').filter((hit) => hit.id === feed.id).length, 1);
  recovered.db.exec('UPDATE memory_outbox SET published = 0');
  recovered.memory.flushIndex();
  assert.equal(count(recovered, 'SELECT COUNT(*) AS count FROM memory_fts'), outbox, '重放不产生重复行');
  assert.equal(eventsOf(recovered, 'cognition.requested', feed.id).length, 1);
});

// ── 重复事件 ─────────────────────────────────────────────────────────────

test('a duplicated observation, a replayed outbox offset and a repeated tool call are processed once', { timeout: 10_000 }, async (t) => {
  const storage = new Storage(':memory:');
  t.after(() => storage.close());
  const clock = new VirtualClock(t0);
  new LifeKernel(storage, clock).initialize(owner, 20);
  const observation = recordObservation(storage, 'The same observation is delivered twice.', t0);
  const original = storage.readEvent(observation.id)!;
  const { seq: _seq, ...event } = original;
  // 同一事件（同一 ID）重复投递：返回原序号，不产生新行
  assert.equal(storage.append(event), observation.seq);
  // 模型在同一轮里重复调用目标能力：第一次完成目标，第二次被拒绝
  const provider = new MockCognitionProvider(({ turn, outcomes }) => {
    if (turn === 0) return { toolCalls: [{ name: 'propose_goal', args: { title: 'Read status', rationale: 'Needed.', capability: 'read_runtime_status' } }] };
    if (turn === 1) return { toolCalls: [{ name: 'read_runtime_status', args: {} }, { name: 'read_runtime_status', args: {} }] };
    assert.deepEqual(outcomes.map((outcome) => outcome.error === undefined), [true, false]);
    return { text: 'done' };
  });
  const stop = new AbortController();
  const running = runRuntime(storage, { clock, signal: stop.signal, autonomy: { provider, allowRuntimeStatus: true } });
  const idle = () => count(storage, "SELECT COUNT(*) AS count FROM wakes WHERE status = 'running'") === 0;
  try {
    await drive(clock, () => completedGoal(storage, observation.id) !== undefined && idle());
    // 消费位点回退（例如崩溃前位点没有提交）导致整段事件重投，同时观察再被投递一次
    storage.db.prepare("UPDATE event_offsets SET last_seq = ? WHERE consumer_id = 'autonomy.observations'").run(observation.seq - 1);
    assert.equal(storage.append(event), observation.seq);
    for (let step = 0; step < 8; step += 1) {
      clock.advance(250);
      await setImmediate();
    }
  } finally {
    stop.abort();
    await running;
  }
  assert.equal(count(storage, "SELECT COUNT(*) AS count FROM events WHERE id = ?", observation.id), 1);
  assert.equal(count(storage, 'SELECT COUNT(*) AS count FROM cognition_work'), 1);
  assert.equal(eventsOf(storage, 'cognition.requested', observation.id).length, 1);
  assert.equal(eventsOf(storage, 'goal.accepted', observation.id).length, 1);
  assert.equal(eventsOf(storage, 'action.completed', observation.id).length, 1);
  assert.equal(eventsOf(storage, 'action.denied', observation.id).length, 1);
  assert.equal(eventsOf(storage, 'goal.completed', observation.id).length, 1);
  assert.equal(count(storage, 'SELECT last_seq AS count FROM event_offsets WHERE consumer_id = ?', 'autonomy.observations'),
    count(storage, 'SELECT MAX(seq) AS count FROM events WHERE seq <= (SELECT last_seq FROM event_offsets WHERE consumer_id = ?)',
      'autonomy.observations'));
});

test('a feed that repeats its items across a restart yields one observation per item', { timeout: 10_000 }, async (t) => {
  const storage = new Storage(':memory:');
  t.after(() => storage.close());
  const clock = new VirtualClock(t0);
  new LifeKernel(storage, clock).initialize(owner, 0);
  const item = (key: string) => `<item><title>Item ${key}</title><link>https://example.invalid/${key}</link><guid>${key}</guid>` +
    `<description>Body of ${key}</description></item>`;
  const rss = (keys: string[]) => `<?xml version="1.0"?><rss version="2.0"><channel><title>F</title>${keys.map(item).join('')}</channel></rss>`;
  let body = rss(['a']);
  const transport: typeof fetch = async () => new Response(body, { headers: { 'Content-Type': 'application/rss+xml' } });
  const feeds = [{ id: 'fixture', url: 'https://example.invalid/feed', pollMinutes: 1 }];
  const observed = () => storage.readEvents(0, 1_000).filter((event) => event.source === 'feed.sensor' && event.type === 'perception.observed');
  for (const keys of [['a', 'b', 'b'], ['b', 'a', 'c']]) {
    const stop = new AbortController();
    const running = runRuntime(storage, { clock, signal: stop.signal, restartStopped: true,
      timing: { heartbeatMs: 30_000, sessionLeaseMs: 120_000 }, sensors: [feedSensor(feeds, transport)] });
    try {
      for (let step = 0; step < 4; step += 1) {
        clock.advance(60_000);
        for (let tick = 0; tick < 10; tick += 1) await setImmediate();
        body = rss(keys);
      }
    } finally {
      stop.abort();
      await running;
    }
    clock.advance(120_001);
  }
  // 第一次抓取 a 只建立基线；之后 b、c 各一条，重复的 b 和重启后再次出现的 a、b 都不再成为观察
  assert.deepEqual(observed().map((event) => (event.payload as { title: string }).title), ['Item b', 'Item c']);
});

// ── 模型超时与网关错误 ───────────────────────────────────────────────────

const gateway = 'http://127.0.0.1:3425';

function completion(delta: object, finishReason: 'tool_calls' | 'stop') {
  const chunk = { id: 'chatcmpl-fault', model: 'fault-model', object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: finishReason }] };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
}

function toolCall(name: string, args: object) {
  return completion({ tool_calls: [{ index: 0, id: `call_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
    'tool_calls');
}


test('gateway 503, transport errors and timeouts retry with backoff, charge only requests sent and never strand a goal',
  { timeout: 10_000 }, async (t) => {
    const storage = new Storage(':memory:');
    t.after(() => storage.close());
    const clock = new VirtualClock(t0);
    const kernel = new LifeKernel(storage, clock);
    kernel.initialize(owner, 20);
    const flaky = recordObservation(storage, 'Observation with a flaky gateway.', t0);
    // 模型总超时（90 秒）由 Pi 内部的 AbortSignal.timeout 控制；换成可控信号，确定地触发超时
    const timeouts: AbortController[] = [];
    t.mock.method(AbortSignal, 'timeout', () => {
      const controller = new AbortController();
      timeouts.push(controller);
      return controller.signal;
    });
    const sent: string[] = [];
    let mode: 'script' | 'transport' = 'script';
    const script = [
      () => toolCall('propose_goal', { title: 'Confirm status', rationale: 'Gateway test.', capability: 'read_runtime_status' }),
      () => Response.json({ error: { message: 'unavailable' } }, { status: 503 }),
      'timeout',
      () => toolCall('read_runtime_status', {}),
      () => completion({ content: 'verified' }, 'stop'),
    ] as const;
    const transport: typeof fetch = async (_input, init) => {
      sent.push(mode);
      if (mode === 'transport') throw new TypeError('fetch failed');
      const next = script[sent.length - 1];
      if (next === 'timeout') {
        return new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
        });
      }
      return next();
    };
    const provider = new PiCognitionProvider({ gatewayUrl: gateway, modelId: 'fault-model', fetch: transport });
    const stop = new AbortController();
    const running = runRuntime(storage, { clock, signal: stop.signal, autonomy: { provider, allowRuntimeStatus: true } });
    const work = (id: string) => readGoals(storage).find((goal) => goal.origin.eventId === id)?.work;
    const stuck = () => count(storage, "SELECT COUNT(*) AS count FROM cognition_work WHERE status = 'pending' AND attempt_session_id IS NOT NULL");
    try {
      await settle(clock);
      assert.equal(sent.length, 2);
      assert.deepEqual({ ...work(flaky.id), availableAt: Number(work(flaky.id)?.availableAt) - t0 },
        { status: 'pending', attempts: 1, failures: 1, lastError: 'gateway_http_503', availableAt: 1_000 });
      assert.equal(stuck(), 0, '503 之后目标不停在执行中');
      assert.equal(kernel.status().lifecycle, 'IDLE');
      await settle(clock, 1_000);
      assert.equal(sent.length, 3);
      assert.equal(kernel.status().lifecycle, 'ACTIVE');
      timeouts.at(-1)!.abort(new DOMException('The operation timed out.', 'TimeoutError'));
      await settle(clock);
      assert.equal(work(flaky.id)!.lastError, 'gateway_timeout');
      assert.equal(work(flaky.id)!.failures, 2);
      assert.equal(stuck(), 0, '超时之后目标不停在执行中');
      assert.equal(kernel.status().lifecycle, 'IDLE');
      await settle(clock, 2_000);
      assert.equal(sent.length, 5);
      assert.equal(readGoals(storage).find((goal) => goal.origin.eventId === flaky.id)?.status, 'completed');

      // 持续的传输错误：重试两次后放弃，目标失败而不是悬挂
      mode = 'transport';
      const down = recordObservation(storage, 'Observation while the gateway is down.', clock.now());
      const row = () => storage.db.prepare(`SELECT status, failure_count, attempt_session_id, last_error FROM cognition_work
        WHERE observation_seq = ?`).get(down.seq);
      for (let step = 0; step < 40 && row()?.status !== 'failed'; step += 1) await settle(clock, 250);
      assert.equal(work(down.id), undefined, '没有接受任何目标');
      assert.deepEqual({ ...row() }, { status: 'failed', failure_count: 3, attempt_session_id: null, last_error: 'gateway_transport' });
    } finally {
      stop.abort();
      await running;
    }
    // 每个真正发往网关的请求恰好扣一个单位，失败的也算；没有请求就不扣
    assert.deepEqual(sent, ['script', 'script', 'script', 'script', 'script', 'transport', 'transport', 'transport']);
    assert.equal(budgetUsedToday(storage, t0), sent.length);
    assert.equal(eventsOf(storage, 'resource.settled').length, sent.length);
    assert.equal(count(storage, "SELECT COUNT(*) AS count FROM wakes WHERE status = 'running'"), 0);
  });

// ── 预算耗尽 ─────────────────────────────────────────────────────────────

for (const tokenBudget of [false, true]) test(`budget exhaustion mid-run stops new requests, defers with an event and resumes \
the same goal the next UTC day (${tokenBudget ? 'token leases' : 'unit charges'})`, { timeout: 10_000 }, async (t) => {
    const storage = new Storage(':memory:');
    t.after(() => storage.close());
    // 离 UTC 日界一分钟
    const start = Date.UTC(2026, 10, 28, 23, 59);
    const midnight = Date.UTC(2026, 10, 29);
    const clock = new VirtualClock(start);
    const kernel = new LifeKernel(storage, clock);
    kernel.initialize(owner, 3);
    const a = recordObservation(storage, 'Observation A wastes requests.', start);
    const charged: string[] = [];
    // A 第一次唤醒：提出目标后反复调用不存在的工具，直到预算耗尽；恢复后读取状态完成目标。B 不提出目标
    const provider = new MockCognitionProvider(({ prompt, turn }) => {
      const resumed = prompt.includes('Resume the existing accepted goal');
      charged.push(`${new Date(clock.now()).toISOString().slice(0, 10)}:${prompt.includes('wastes') ? 'A' : 'B'}${turn}`);
      if (!prompt.includes('wastes')) return { text: 'no goal' };
      if (resumed) return turn === 0 ? { toolCalls: [{ name: 'read_runtime_status', args: {} }] } : { text: 'done' };
      if (turn === 0) return { toolCalls: [{ name: 'propose_goal', args: { title: 'Status', rationale: 'Needed.', capability: 'read_runtime_status' } }] };
      return { toolCalls: [{ name: 'missing_tool', args: {} }] };
    });
    const stop = new AbortController();
    const running = runRuntime(storage, { clock, signal: stop.signal, autonomy: { provider, allowRuntimeStatus: true,
      // 单次认知的 token 上限放宽，让先触发的是当日预算而不是单次上限
      ...(tokenBudget ? { tokenBudget: { ...defaultModelBudget, maxCalls: 10, totalInputTokens: 1_000_000, totalOutputTokens: 1_000_000 } }
        : {}) } });
    const goal = () => readGoals(storage).find((entry) => entry.origin.eventId === a.id)!;
    try {
      await settle(clock);
      // 第 4 个请求在发出前被拒绝
      assert.deepEqual(charged, ['2026-11-28:A0', '2026-11-28:A1', '2026-11-28:A2']);
      assert.equal(goal().status, 'accepted');
      assert.deepEqual({ ...goal().work, availableAt: Number(goal().work.availableAt) - midnight },
        { status: 'pending', attempts: 1, failures: 0, lastError: 'daily_budget', availableAt: 0 });
      const failed = eventsOf(storage, 'cognition.failed', a.id);
      assert.deepEqual(failed.map((event) => (event.payload as { error: string }).error), ['BudgetExhaustedError']);
      assert.deepEqual(eventsOf(storage, 'autonomy.deferred', a.id).map((event) => event.payload),
        [{ reason: 'daily_budget', availableAt: midnight }]);
      // 降级：运行时保持在线（不是崩溃意义上的 DEGRADED），注意力策略看到的剩余预算为 0
      assert.equal(kernel.status().lifecycle, 'IDLE');
      assert.equal(kernel.status().runtimeOnline, true);
      assert.equal(budgetRemaining(storage, clock.now()), 0);

      // 耗尽后到达的观察：不发起任何请求，同样推迟并留下事件
      const b = recordObservation(storage, 'Observation B arrives after exhaustion.', clock.now());
      await settle(clock, 250);
      assert.equal(charged.length, 3);
      // 单位计费在发起认知前预检；token 租约在第一次派发时被拒绝（留下 cognition.failed），两者都没有发出请求
      assert.equal(eventsOf(storage, 'cognition.requested', b.id).length, tokenBudget ? 1 : 0);
      assert.equal(eventsOf(storage, 'cognition.failed', b.id).length, tokenBudget ? 1 : 0);
      assert.equal(eventsOf(storage, 'autonomy.deferred', b.id).length, 1);
      for (let step = 0; clock.now() < midnight - 250 && step < 300; step += 1) await settle(clock, 250);
      assert.equal(charged.length, 3, '日界之前不再发起请求');

      // 第二天额度恢复：A 沿用原目标继续，B 正常处理
      for (let step = 0; step < 20 && eventsOf(storage, 'autonomy.skipped', b.id).length === 0; step += 1) await settle(clock, 250);
      assert.deepEqual(charged.slice(3), ['2026-11-29:A0', '2026-11-29:A1', '2026-11-29:B0']);
      assert.equal(goal().status, 'completed');
      assert.equal(eventsOf(storage, 'goal.accepted', a.id).length, 1);
      assert.deepEqual(eventsOf(storage, 'goal.resumed', a.id).map((event) => (event.payload as { reason: string }).reason), ['daily_budget']);
      assert.equal(budgetUsedToday(storage, start), 3);
      assert.equal(budgetUsedToday(storage, midnight), 3);
    } finally {
      stop.abort();
      await running;
    }
  });

// ── 从备份恢复 ───────────────────────────────────────────────────────────

test('a backup taken during in-flight cognition restores visibility and tombstones after the database is deleted, then keeps running',
  { timeout: 20_000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'perennis-fault-backup-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const original = join(dir, 'original');
    const authority = join(dir, 'governance.sqlite');
    const bundle = join(dir, 'backup');
    const storage = new Storage(join(original, 'runtime.sqlite'), { create: true });
    new LifeKernel(storage, new VirtualClock(t0)).initialize(owner, 40);
    storage.memory.governance.enable(authority);
    const [one, two, three, four] = ['one', 'two', 'three', 'four'].map((label) => seedFeed(storage, label));
    // two 在处理之前就被删除
    storage.memory.governance.change(owner, 'event', two.id, t0);
    const notes = new NotesWorkspace(join(original, 'workspace'));
    let backup: Promise<void> | undefined;
    // four 的第二次模型请求在途时开始备份：目标已接受，笔记还没写
    const provider = new MockCognitionProvider(goalScript({ beforeTurn(turn, prompt) {
      if (turn === 1 && prompt.includes(feedTitle('four')) && !backup) backup = backupMemory(storage, bundle);
    } }));
    const clock = new VirtualClock(t0);
    const stop = new AbortController();
    const running = runRuntime(storage, { clock, signal: stop.signal, autonomy: { provider, notes } });
    try {
      await drive(clock, () => completedGoal(storage, four.id) !== undefined &&
        count(storage, "SELECT COUNT(*) AS count FROM wakes WHERE status = 'running'") === 0);
      await backup;
      // 备份切点之后才删除 three：恢复时必须按独立的治理日志生效
      storage.memory.governance.change(owner, 'event', three.id, clock.now());
    } finally {
      stop.abort();
      await running;
      storage.close();
    }
    const cut = Number((JSON.parse(readFileSync(join(bundle, 'backup-manifest.json'), 'utf8')) as { cutCommitSeq: string }).cutCommitSeq);
    // 删库：数据库、WAL、归档段和笔记工作区全部删除，只留下备份和治理日志
    rmSync(original, { recursive: true, force: true });

    const restored = await restoreMemory(bundle, join(dir, 'restored'), authority);
    const copy = new Storage(restored.database);
    t.after(() => copy.close());
    const path = (feed: { snapshot: string }) => `notes/${slugFor(feed.snapshot)}.md`;
    assert.equal(count(copy, 'SELECT MAX(seq) AS count FROM events'), cut);
    assert.equal(readGoals(copy).find((goal) => goal.origin.eventId === four.id)?.status, 'accepted', '切点时目标已接受、未完成');
    copy.memory.flushIndex();
    const hits = () => new Set(copy.memory.search(owner, 'coolant pump vibration', 20).map((hit) => hit.id));
    assert.equal(copy.memory.readFeed(owner, one.id, one.snapshot), feedContent('one'));
    for (const deleted of [two, three]) {
      assert.equal(copy.memory.readFeed(owner, deleted.id, deleted.snapshot), undefined);
      assert.equal(hits().has(deleted.id), false);
    }
    assert.ok(hits().has(one.id));
    assert.deepEqual(readdirSync(join(restored.workspace, 'notes')), [`${slugFor(one.snapshot)}.md`], 'three 的笔记引用了已删除的来源，不恢复');
    const restoredNotes = new NotesWorkspace(restored.workspace);
    restoredNotes.attach(copy);
    assert.equal(restoredNotes.read(path(one)), noteFor(one.snapshot, feedTitle('one')));
    assert.equal(restoredNotes.read(path(three)), undefined);

    // 恢复后继续运行：在途的 four 接着完成，新观察 five 正常处理，被删除的观察不会被处理
    const five = seedFeed(copy, 'five', clock.now());
    await restart(copy, clock.now(), { provider: new MockCognitionProvider(goalScript()), notes: restoredNotes },
      () => completedGoal(copy, four.id) !== undefined && completedGoal(copy, five.id) !== undefined);
    assert.equal(eventsOf(copy, 'goal.accepted', four.id).length, 1);
    assert.equal(eventsOf(copy, 'goal.completed', four.id).length, 1);
    assert.equal(eventsOf(copy, 'cognition.requested', two.id).length, 0);
    assert.equal(eventsOf(copy, 'cognition.requested', three.id).length, 1, '只有切点之前那一次');
    assert.equal(restoredNotes.read(path(four)), noteFor(four.snapshot, feedTitle('four')));
    assert.equal(restoredNotes.read(path(five)), noteFor(five.snapshot, feedTitle('five')));
    // 恢复后的库仍受同一治理日志约束
    copy.memory.governance.change(owner, 'event', five.id, clock.now());
    assert.equal(copy.memory.readFeed(owner, five.id, five.snapshot), undefined);
    assert.equal(restoredNotes.read(path(five)), undefined);
  });

// ── stop 优先 ────────────────────────────────────────────────────────────

async function waitForFile(path: string, child: { exitCode: number | null; signalCode: string | null }) {
  for (let attempt = 0; attempt < 500 && !existsSync(path); attempt += 1) {
    assert.ok(child.exitCode === null && child.signalCode === null, '子进程在到达暂停点之前退出');
    await delay(10);
  }
  assert.ok(existsSync(path), '子进程没有到达暂停点');
}

test('stop from another process during an in-flight action waits for the action to commit atomically, then halts all work',
  { timeout: 20_000 }, async (t) => {
    const { dir, db, storage } = setup(t);
    const a = recordObservation(storage, 'Observation stopped mid-action.', t0);
    const holdFile = join(dir, 'hold');
    const { child, done } = spawnChild({ db, startAt: t0, fault: 'hold-action', target: a.id, holdFile });
    await waitForFile(holdFile, child);
    // 子进程正持有写事务执行行动；stop 在它提交之后才能生效
    new LifeKernel(storage, new VirtualClock(t0)).control('stop');
    const result = await done;
    assert.equal(result.code, 0, result.stderr);

    const shutdown = eventsOf(storage, 'life.shutdown')[0];
    const completed = eventsOf(storage, 'goal.completed', a.id);
    assert.equal(completed.length, 1, '行动与目标完成一起提交');
    assert.equal(eventsOf(storage, 'action.completed', a.id).length, 1);
    assert.ok(completed[0].seq < shutdown.seq);
    assert.equal(count(storage, "SELECT COUNT(*) AS count FROM events WHERE type = 'resource.reserved' AND seq > ?", shutdown.seq), 0,
      'stop 之后不再发起模型请求');
    assert.equal(storage.readRuntime()?.lifecycle, 'STOPPED');
    assert.equal(storage.readRuntime()?.session_id, null);
    assert.equal(count(storage, "SELECT COUNT(*) AS count FROM wakes WHERE status = 'running'"), 0);
    assert.equal(count(storage, "SELECT COUNT(*) AS count FROM cognition_work WHERE status = 'pending'"), 0);
  });

test('stop from another process while a model request is in flight fences the late action and keeps the goal resumable',
  { timeout: 20_000 }, async (t) => {
    const { dir, db, storage } = setup(t);
    const a = recordObservation(storage, 'Observation stopped mid-request crash-here.', t0);
    const holdFile = join(dir, 'hold');
    const releaseFile = join(dir, 'release');
    const { child, done } = spawnChild({ db, startAt: t0, fault: 'hold-request', marker: 'crash-here', holdFile, releaseFile });
    await waitForFile(holdFile, child);
    new LifeKernel(storage, new VirtualClock(t0)).control('stop');
    writeFileSync(releaseFile, '');
    const result = await done;
    assert.equal(result.code, 0, result.stderr);

    const shutdown = eventsOf(storage, 'life.shutdown')[0];
    assert.equal(eventsOf(storage, 'action.completed', a.id).length, 0, '迟到的工具调用被栅栏拒绝');
    assert.equal(eventsOf(storage, 'action.denied', a.id).length, 1);
    assert.equal(count(storage, "SELECT COUNT(*) AS count FROM events WHERE type = 'resource.reserved' AND seq > ?", shutdown.seq), 0);
    const goal = readGoals(storage).find((entry) => entry.origin.eventId === a.id)!;
    assert.equal(goal.status, 'accepted');
    assert.deepEqual({ status: goal.work.status, failures: goal.work.failures, lastError: goal.work.lastError },
      { status: 'pending', failures: 0, lastError: 'control_interruption' }, 'stop 不消耗重试次数');
    assert.equal(count(storage, 'SELECT COUNT(*) AS count FROM cognition_work WHERE attempt_session_id IS NOT NULL'), 0);
    assert.equal(count(storage, "SELECT COUNT(*) AS count FROM wakes WHERE status = 'running'"), 0);
    assert.equal(storage.readRuntime()?.lifecycle, 'STOPPED');

    // 显式重启后沿用原目标完成，且只完成一次
    const clock = new VirtualClock(t0 + 10_000);
    const halt = new AbortController();
    const running = runRuntime(storage, { clock, signal: halt.signal, restartStopped: true,
      autonomy: { provider: new MockCognitionProvider(goalScript()), allowRuntimeStatus: true } });
    try {
      await drive(clock, () => completedGoal(storage, a.id) !== undefined &&
        count(storage, "SELECT COUNT(*) AS count FROM wakes WHERE status = 'running'") === 0);
    } finally {
      halt.abort();
      await running;
    }
    assert.equal(eventsOf(storage, 'goal.accepted', a.id).length, 1);
    assert.equal(eventsOf(storage, 'goal.completed', a.id).length, 1);
  });

test('kill -9 while a backup or restore is staged leaves no orphan data copy behind the next run', { timeout: 20_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-fault-staging-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const database = join(dir, 'original', 'runtime.sqlite');
  const authority = join(dir, 'governance.sqlite');
  const storage = new Storage(database, { create: true });
  new LifeKernel(storage, new VirtualClock(t0)).initialize(owner, 0);
  storage.memory.governance.enable(authority);
  const secret = seedFeed(storage, 'secret');
  storage.close();
  const staging = (output: string) => readdirSync(dir).filter((name) => name.startsWith(`.${output}-`));
  // 子进程在暂存目录写入期间被杀
  const crash = (code: string) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { backupMemory, restoreMemory, Storage } from ${JSON.stringify(storageModule)};
    const [database, dir, authority] = process.argv.slice(1);
    // 备份：数据已复制、写 manifest 时；恢复：数据库已恢复、建笔记目录时
    const write = fs.writeFileSync;
    fs.writeFileSync = (path, ...rest) => {
      if (String(path).endsWith('backup-manifest.json')) process.kill(process.pid, 'SIGKILL');
      return write(path, ...rest);
    };
    const mkdir = fs.mkdirSync;
    fs.mkdirSync = (path, ...rest) => {
      if (String(path).includes('/.restored-') && String(path).endsWith('notes')) process.kill(process.pid, 'SIGKILL');
      return mkdir(path, ...rest);
    };
    syncBuiltinESMExports();
    ${code}
  `, database, dir, authority], { encoding: 'utf8', timeout: 10_000 });

  const backupRun = crash(`const s = new Storage(database); await backupMemory(s, dir + '/backup');`);
  assert.equal(backupRun.signal, 'SIGKILL', backupRun.stderr);
  assert.equal(staging('backup').length, 1, '崩溃留下了一份完整的暂存副本');
  const orphan = new Storage(join(dir, staging('backup')[0], 'runtime.sqlite'), { readOnly: true });
  try {
    assert.equal(orphan.memory.readFeed(owner, secret.id, secret.snapshot), feedContent('secret'), '暂存副本是一份可读的完整数据');
  } finally {
    orphan.close();
  }
  // 崩溃之后删除 secret：暂存副本里仍有它的快照字节
  const live = new Storage(database);
  live.memory.governance.change(owner, 'event', secret.id, t0);
  await backupMemory(live, join(dir, 'backup'));
  live.close();
  assert.deepEqual(staging('backup'), [], '下一次备份清理死进程留下的暂存目录');

  const restoreRun = crash(`await restoreMemory(dir + '/backup', dir + '/restored', authority);`);
  assert.equal(restoreRun.signal, 'SIGKILL', restoreRun.stderr);
  assert.equal(staging('restored').length, 1);
  const restored = await restoreMemory(join(dir, 'backup'), join(dir, 'restored'), authority);
  assert.deepEqual(staging('restored'), []);
  assert.deepEqual(readdirSync(join(dir, 'restored')).filter((name) => name.startsWith('.')), []);
  assert.deepEqual(readdirSync(join(dir, 'backup')).filter((name) => name.startsWith('.')), []);
  const copy = new Storage(restored.database, { readOnly: true });
  try {
    assert.equal(copy.memory.readFeed(owner, secret.id, secret.snapshot), undefined);
  } finally {
    copy.close();
  }
});
