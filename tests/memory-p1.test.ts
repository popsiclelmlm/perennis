import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { labMockProvider, runLab } from '../apps/lab/src/index.ts';
import { runCognition } from '../apps/runtime/src/cognition.ts';
import type { CognitionGoalScope } from '../apps/runtime/src/cognition.ts';
import { NotesWorkspace, recordFeedItem } from '../apps/runtime/src/runtime.ts';
import { asFeedItem, readSnapshot } from '../apps/runtime/src/snapshots.ts';
import { LifeKernel, VirtualClock } from '../packages/kernel/src/index.ts';
import type { CognitionRequest, EvidenceRef, JsonValue } from '../packages/protocol/src/index.ts';
import { backupMemory, restoreMemory, Storage } from '../packages/storage/src/index.ts';

const owner = 'perennis-p1';
const frozenTime = Date.UTC(2026, 1, 1);
const cli = fileURLToPath(new URL('../apps/cli/src/main.ts', import.meta.url));
const smoke = fileURLToPath(new URL('../scenarios/smoke/', import.meta.url));
const storageModule = new URL('../packages/storage/src/index.ts', import.meta.url).href;
const runtimeModule = new URL('../apps/runtime/src/runtime.ts', import.meta.url).href;

function fixture(t: { after(callback: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-p1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const database = join(dir, 'original', 'runtime.sqlite');
  const authority = join(dir, 'governance.sqlite');
  const storage = new Storage(database, { create: true });
  const clock = new VirtualClock(frozenTime);
  new LifeKernel(storage, clock).initialize(owner, 50);
  storage.memory.governance.enable(authority);
  return { dir, database, authority, storage, clock };
}

function cliRun(...args: string[]) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { encoding: 'utf8', timeout: 10_000 });
}

function cliSuccess(...args: string[]): string {
  const result = cliRun(...args);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return result.stdout;
}

function feed(storage: Storage, title: string, content: string) {
  const observation = recordFeedItem(storage, { source: 'fixture', url: 'https://example.invalid/feed', title, content }, frozenTime);
  const ref: EvidenceRef = { ownerId: owner, eventId: observation.id, sha256: observation.snapshot };
  return { ...observation, ref };
}

function acceptedGoal(storage: Storage, event: ReturnType<typeof feed>, path: string, goalId: string): void {
  storage.db.prepare("INSERT INTO cognition_work(observation_seq,status,available_at) VALUES (?,'pending',?)").run(event.seq, frozenTime);
  storage.db.prepare(`
    INSERT INTO goals(id,observation_seq,title,rationale,capability,status,created_at,target)
    VALUES (?,?,'test','test','write_note','accepted',?,?)
  `).run(goalId, event.seq, frozenTime, path);
}

function goalScope(storage: Storage, event: ReturnType<typeof feed>, path: string, goalId: string): CognitionGoalScope {
  const item = asFeedItem(storage.readEvent(event.id)!.payload)!;
  return {
    observationId: event.id, capabilities: ['write_note'],
    activeGoalId: () => storage.db.prepare("SELECT id FROM goals WHERE id=? AND status='accepted'").get(goalId)?.id as string | undefined,
    goalCapability: () => 'write_note', goalTarget: () => path,
    readSnapshot: () => readSnapshot(storage, item, event.id),
    propose: () => assert.fail('Expected an already accepted action'),
    complete: () => { /* Keep the accepted goal to exercise stale work after revocation. */ },
  };
}

function toolDispatcher(request: CognitionRequest) {
  let index = 0;
  return (name: string, args: unknown) => request.tools.find((tool) => tool.name === name)!
    .execute(`p1-${index++}`, args, request.signal);
}

function note(slug: string, digest: string, quote: string): string {
  return `---\nid: ${slug}\ntitle: ${slug}\n---\n\n- Shared diagnosis [^1]\n\n[^1]: snap:${digest} "${quote}"\n`;
}

test('AC-01 existing tools fail closed immediately and after restart for a deleted logical source', async (t) => {
  const { dir, database, storage, clock } = fixture(t);
  let current = storage;
  t.after(() => current.close());
  const quote = 'The runtime logged a significant memory leak after startup.';
  const text = `应用启动后出现内存泄漏。 ${quote}`;
  const a = feed(storage, 'obsolete title A', text);
  const b = feed(storage, 'available title B', text);
  assert.equal(a.snapshot, b.snapshot);
  const pathA = 'notes/source-a.md';
  const pathB = 'notes/source-b.md';
  const workspace = join(dir, 'workspace');
  const notes = new NotesWorkspace(workspace);
  const session = new LifeKernel(storage, clock).claim();
  acceptedGoal(storage, a, pathA, 'goal-a');
  acceptedGoal(storage, b, pathB, 'goal-b');

  const reasoning = async (store: Storage, view: NotesWorkspace, calls: (call: ReturnType<typeof toolDispatcher>) => Promise<void>) =>
    runCognition(store, session, () => clock.now(), new AbortController().signal, {
      prompt: 'exercise the existing tools', allowSourceSnapshots: true, notes: view,
      goals: [goalScope(store, a, pathA, 'goal-a'), goalScope(store, b, pathB, 'goal-b')],
      provider: {
        modelId: 'p1-test',
        async reason(request) {
          request.beforeModelRequest();
          await calls(toolDispatcher(request));
          return { text: 'checked', totalTokens: 0 };
        },
      },
    });

  await reasoning(storage, notes, async (call) => {
    for (const [item, path, slug] of [[a, pathA, 'source-a'], [b, pathB, 'source-b']] as const) {
      const source = await call('read_source_snapshot', { observationId: item.id }) as { untrusted_source: string };
      assert.equal(source.untrusted_source, text);
      await call('write_note', { observationId: item.id, path, content: note(slug, item.snapshot, quote) });
      assert.match(JSON.stringify(await call('read_note', { path })), /Shared diagnosis/);
    }
    assert.deepEqual(storage.memory.note(owner, pathA)?.sources, [a.id]);
    assert.deepEqual(storage.memory.note(owner, pathB)?.sources, [b.id]);
    assert.match(JSON.stringify(await call('search_notes', { query: 'Shared diagnosis' })), /source-a/);
  });
  storage.memory.flushIndex();
  assert.equal(storage.memory.search(owner, '内存泄漏').length, 2);
  let releaseRead!: () => void;
  const openedRead = storage.memory.readVisible(owner, { ownerId: owner, kind: 'event', eventId: a.id }, async () => {
    const buffered = storage.memory.readEvidence(a.ref);
    await new Promise<void>((release) => { releaseRead = release; });
    return buffered;
  });
  cliSuccess('memory-delete', '--db', database, '--event', a.id);
  releaseRead();
  assert.deepEqual(await openedRead, { status: 'unavailable' });
  assert.ok(existsSync(join(workspace, pathA)), 'the deletion precedes asynchronous physical cleanup');
  const blocked = async (call: ReturnType<typeof toolDispatcher>) => {
    await assert.rejects(async () => call('read_source_snapshot', { observationId: a.id }), /unavailable/);
    await assert.rejects(async () => call('write_note', { observationId: a.id, path: pathA, content: note('source-a', a.snapshot, quote) }),
      /unavailable/);
    assert.deepEqual(await call('read_note', { path: pathA }), { path: pathA, exists: false });
    const result = await call('search_notes', { query: 'Shared diagnosis' }) as { results: JsonValue[] };
    assert.match(JSON.stringify(result), /source-b/);
    assert.doesNotMatch(JSON.stringify(result), /source-a/);
    assert.equal((await call('read_source_snapshot', { observationId: b.id }) as { untrusted_source: string }).untrusted_source, text);
  };
  await reasoning(storage, notes, blocked);
  assert.deepEqual(storage.memory.lookupCitation(owner, a.snapshot, a.id), []);
  assert.equal(storage.memory.lookupCitation(owner, b.snapshot, b.id)[0].eventId, b.id);
  assert.deepEqual(storage.memory.search(owner, '内存泄漏', 1).map(({ id }) => id), [b.id]);
  assert.doesNotMatch(cliSuccess('replay', '--db', database), /obsolete title A|source-a\.md/);

  storage.close();
  current = new Storage(database);
  const recoveredNotes = new NotesWorkspace(workspace);
  await reasoning(current, recoveredNotes, blocked);
  cliSuccess('memory-compact', '--db', database);
  assert.equal(existsSync(join(workspace, pathA)), false);
  assert.ok(existsSync(join(workspace, pathB)));
  assert.equal(recoveredNotes.read(pathA), undefined);
  assert.match(recoveredNotes.read(pathB)!, /Shared diagnosis/);
});

test('AC-05 backup fixes a commit point, restores with current governance and rejects incomplete archives', async (t) => {
  const { dir, database, authority, storage } = fixture(t);
  const a = feed(storage, 'deleted after cut', 'Old source A');
  const b = feed(storage, 'ACL later denied', 'Old source B');
  const c = feed(storage, 'visible survivor', 'The committed survivor of the original archive.');
  const x = feed(storage, 'removed during copy', 'Removed concurrently');
  storage.memory.flushIndex();
  const oldSegment = storage.memory.segments()[0];
  const bundle = join(dir, 'backup');
  let after!: ReturnType<typeof feed>;
  try {
    await backupMemory(storage, bundle, { afterSnapshot() {
      after = feed(storage, 'after the commit point', 'Out of scope');
      storage.memory.governance.change(owner, 'event', x.id, frozenTime);
      storage.memory.compact();
      assert.ok(existsSync(join(storage.memory.root, `${oldSegment.id}.seg`)), 'backup pins the old bytes through compaction');
    } });
    storage.memory.governance.change(owner, 'event', a.id, frozenTime);
    storage.memory.governance.change(owner, 'event', b.id, frozenTime, owner, false);
  } finally { storage.close(); }
  renameSync(dirname(database), join(dir, 'offline-original'));
  const restoredTo = join(dir, 'restored');
  mkdirSync(restoredTo);
  const restored = JSON.parse(cliSuccess('restore', '--input', bundle, '--output', restoredTo, '--governance', authority)) as
    { database: string; workspace: string };
  const copy = new Storage(restored.database, { readOnly: true });
  try {
    assert.equal(copy.readEvent(after.id), undefined);
    assert.equal(copy.memory.readEvidence(a.ref), undefined);
    assert.equal(copy.memory.readEvidence(b.ref), undefined);
    assert.equal(copy.memory.readEvidence(x.ref), undefined);
    assert.equal(copy.memory.readEvidence(c.ref)?.toString(), 'The committed survivor of the original archive.');
    assert.equal(copy.memory.search(owner, 'survivor')[0].id, c.id);
  } finally { copy.close(); }
  assert.match(cliSuccess('timeline', '--db', restored.database, '--correlation', c.id), /visible survivor/);
  assert.equal(cliSuccess('timeline', '--db', restored.database, '--correlation', b.id), '');
  const reportDir = join(dir, 'report');
  mkdirSync(reportDir);
  const reportPath = join(reportDir, 'catalog');
  cpSync(restoredTo, reportPath, { recursive: true });
  writeFileSync(join(reportDir, 'manifest.json'), JSON.stringify({
    scenario: { id: 'p1', dir: smoke, start: '2026-02-01', end: '2026-02-02' },
    agents: ['perennis'], records: [{ agent: 'perennis', run: 0, database: relative(reportDir, join(reportPath, 'runtime.sqlite')) }],
  }));
  assert.match(cliSuccess('lab', 'report', reportDir), /perennis/);
  const report = JSON.parse(readFileSync(join(reportDir, 'report.json'), 'utf8'));
  assert.equal(report.runs.length, 1);
  assert.equal(report.runs[0].observations, 1);

  const manifest = JSON.parse(readFileSync(join(bundle, 'backup-manifest.json'), 'utf8')) as
    { cutCommitSeq: string; files: { kind: string; relativePath: string }[] };
  assert.equal(manifest.cutCommitSeq, String(x.seq));
  const segment = manifest.files.find((entry) => entry.kind === 'segment')!;
  const missing = join(dir, 'missing-segment');
  cpSync(bundle, missing, { recursive: true });
  rmSync(join(missing, segment.relativePath));
  await assert.rejects(restoreMemory(missing, join(dir, 'bad-missing'), authority), /ENOENT/);
  const corrupt = join(dir, 'bad-segment');
  cpSync(bundle, corrupt, { recursive: true });
  appendFileSync(join(corrupt, segment.relativePath), 'corruption');
  await assert.rejects(restoreMemory(corrupt, join(dir, 'bad-digest'), authority), /checksum mismatch/);
  await assert.rejects(restoreMemory(bundle, join(dir, 'bad-journal'), join(dir, 'missing.sqlite')), /journal is unavailable/);
  const gap = join(dir, 'gap.sqlite');
  cpSync(authority, gap);
  const damagedJournal = new DatabaseSync(gap);
  damagedJournal.exec('DELETE FROM decisions WHERE seq=2');
  damagedJournal.close();
  await assert.rejects(restoreMemory(bundle, join(dir, 'bad-gap'), gap), /journal has a gap/);
  await assert.rejects(restoreMemory(join(bundle, 'runtime.sqlite'), join(dir, 'bad-sqlite')), /standalone SQLite/);
  for (const output of ['bad-missing', 'bad-digest', 'bad-journal', 'bad-gap', 'bad-sqlite']) {
    assert.equal(existsSync(join(dir, output)), false);
  }

  const legacy = new Storage(':memory:');
  try {
    new LifeKernel(legacy, new VirtualClock(frozenTime)).initialize(owner);
    const inline = feed(legacy, 'self contained', 'SQLite inline evidence');
    const sqlite = join(dir, 'legacy.sqlite');
    await legacy.backupTo(sqlite);
    const old = await restoreMemory(sqlite, join(dir, 'legacy-restored'));
    const inspection = new Storage(old.database, { readOnly: true });
    try { assert.equal(inspection.memory.readEvidence(inline.ref)?.toString(), 'SQLite inline evidence'); }
    finally { inspection.close(); }
  } finally { legacy.close(); }
});

test('AC-07 interrupted compaction preserves old references, real read pins and backup pins', async (t) => {
  const { dir, database, storage } = fixture(t);
  t.after(() => storage.close());
  const a = feed(storage, 'remove this frame', 'Deleted bytes');
  const b = feed(storage, 'retain this frame', 'The stable body of B');
  assert.equal(storage.memory.segments().length, 1);
  const old = storage.memory.segments()[0];
  const oldPath = join(storage.memory.root, `${old.id}.seg`);
  const reader = storage.memory.pinEvidence(b.ref)!;
  assert.equal(reader.read()?.toString(), 'The stable body of B');
  const crash = (key: 'beforeSwitch' | 'afterSwitch') => {
    const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `
      import { Storage } from ${JSON.stringify(storageModule)};
      const db = new Storage(process.argv[1]);
      db.memory.compact({ [process.argv[2]]: () => process.kill(process.pid, 'SIGKILL') });
    `, database, key], { encoding: 'utf8', timeout: 5_000 });
    assert.equal(child.signal, 'SIGKILL', child.error?.message ?? child.stderr);
  };
  await backupMemory(storage, join(dir, 'backup'), { afterSnapshot() {
    storage.memory.governance.change(owner, 'event', a.id, frozenTime);
    crash('beforeSwitch');
    const before = new Storage(database);
    try {
      assert.equal(before.memory.segments(true)[0].id, old.id);
      assert.deepEqual(before.memory.readEvidence(b.ref), Buffer.from('The stable body of B'));
      before.memory.collect();
    } finally { before.close(); }
    crash('afterSwitch');
    const after = new Storage(database);
    try {
      assert.notEqual(after.memory.segments(true)[0].id, old.id);
      assert.equal(after.memory.readEvidence(a.ref), undefined);
      assert.deepEqual(after.memory.readEvidence(b.ref), Buffer.from('The stable body of B'));
      after.memory.collect();
      assert.ok(existsSync(oldPath));
      assert.equal(reader.read()?.toString(), 'The stable body of B');
    } finally { after.close(); }
  } });
  storage.memory.collect();
  assert.ok(existsSync(oldPath), 'the original reader lasts beyond the backup');
  reader.release();
  storage.memory.collect();
  assert.equal(existsSync(oldPath), false);
  assert.deepEqual(storage.memory.readEvidence(b.ref), Buffer.from('The stable body of B'));
  assert.equal(storage.memory.readEvidence(a.ref), undefined);
});

test('P1 recovers a killed ingest and replays the Catalog outbox without duplicate FTS rows', (t) => {
  const { storage, database } = fixture(t);
  t.after(() => storage.close());
  const committed = feed(storage, 'committed feed', 'A distinct persistence marker');
  const { id, bytes } = storage.memory.segments()[0];
  const segment = join(storage.memory.root, `${id}.seg`);
  const worker = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `
    import { Storage } from ${JSON.stringify(storageModule)};
    import { recordFeedItem } from ${JSON.stringify(runtimeModule)};
    const db = new Storage(process.argv[1]);
    db.db.function('die', () => process.kill(process.pid, 'SIGKILL'));
    db.db.exec('CREATE TEMP TRIGGER stop_at_catalog BEFORE INSERT ON event_catalog BEGIN SELECT die(); END');
    recordFeedItem(db, {source:'fixture',url:'https://example.invalid',title:'uncommitted',content:'This frame never committed'}, 10);
  `, database], { encoding: 'utf8', timeout: 5_000 });
  assert.equal(worker.signal, 'SIGKILL', worker.error?.message ?? worker.stderr);
  assert.ok(statSync(segment).size > bytes);
  const recovered = new Storage(database);
  try {
    assert.equal(recovered.readEvents().some((event) => JSON.stringify(event.payload).includes('uncommitted')), false);
    recovered.memory.collect();
    assert.equal(statSync(segment).size, bytes);
    assert.equal(recovered.memory.flushIndex(), 1);
    assert.equal(recovered.memory.search(owner, 'persistence marker')[0].id, committed.id);
    recovered.db.exec('UPDATE memory_outbox SET published=0');
    assert.equal(recovered.memory.flushIndex(), 1);
    assert.equal(recovered.memory.search(owner, 'persistence marker').length, 1);
    assert.equal(recovered.db.prepare('SELECT COUNT(*) AS count FROM memory_fts').get()?.count, 1);
  } finally { recovered.close(); }
});

test('P1 a standalone backup stays self-contained when the first archived event commits during copying', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-p1-first-backup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const database = new Storage(join(dir, 'runtime.sqlite'), { create: true });
  t.after(() => database.close());
  new LifeKernel(database, new VirtualClock(frozenTime)).initialize(owner);
  const standalone = join(dir, 'legacy-cut.sqlite');
  const writing = database.backupTo(standalone);
  const later = feed(database, 'first archive', 'This commit uses the external archive.');
  await writing;
  const opened = new Storage(standalone, { readOnly: true });
  try {
    assert.equal(opened.memory.governance.identity(), undefined);
    assert.equal(opened.readEvent(later.id), undefined);
  } finally { opened.close(); }
  const managed = join(dir, 'managed');
  assert.equal(JSON.parse(cliSuccess('backup', '--db', database.path, '--output', managed)).governance,
    database.memory.governance.identity()?.governance_path);
  assert.ok(existsSync(join(managed, 'backup-manifest.json')));
});

test('AC-05 the lab can publish and report a restored external-archive run', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-p1-lab-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [run] = await runLab({
    scenarioDir: smoke, agents: ['perennis-noattn'], runs: 1, outDir: dir, externalArchive: true, provider: labMockProvider,
  });
  assert.ok(run.backupPath && existsSync(join(run.backupPath, 'backup-manifest.json')));
  assert.ok(run.governancePath && existsSync(run.governancePath));
  assert.ok(existsSync(run.database) && existsSync(join(run.workspace, 'notes')));
  assert.match(cliSuccess('lab', 'report', dir), /perennis-noattn/);
  const storage = new Storage(run.database, { readOnly: true });
  try {
    const event = storage.readEvents(0, 1_000).find((entry) => entry.source === 'feed.sensor')!;
    assert.ok(event);
    assert.match(cliSuccess('timeline', '--db', run.database, '--correlation', event.id), /perception\.observed/);
  } finally { storage.close(); }
});
