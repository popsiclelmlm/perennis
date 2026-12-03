import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { generateMemoryBaseline } from '../apps/lab/src/index.ts';
import { recordFeedItem, recordObservation, sha256 } from '../apps/runtime/src/runtime.ts';
import { LifeKernel, VirtualClock } from '../packages/kernel/src/index.ts';
import {
  archiveLocationSchema, backupManifestSchema, bindMemorySnapshot, cognitiveQuerySchema, commitSeqSchema, evidenceRefSchema,
  memoryRevisionSchema, newMemoryEvent, preparedModelRequestSchema, resourceReservationSchema,
} from '../packages/protocol/src/index.ts';
import { MemoryVersionConflict, SqliteMemoryRepository, Storage } from '../packages/storage/src/index.ts';
import { memoryCatalogMigration } from '../packages/storage/src/memory-schema.ts';
import { migrations } from '../packages/storage/src/schema.ts';

const digest = 'a'.repeat(64);

test('P0 contracts validate versions, logical references, exact sequence bounds and provider payloads', () => {
  const { revision } = generateMemoryBaseline('contracts', 1).writes[0];
  assert.ok(memoryRevisionSchema.safeParse(revision).success);
  assert.equal(memoryRevisionSchema.safeParse({ ...revision, schemaVersion: 2 }).success, false);
  assert.equal(memoryRevisionSchema.safeParse({ ...revision, ref: { id: revision.ref.id, version: 0 } }).success, false);
  assert.equal(memoryRevisionSchema.safeParse({ ...revision, validUntil: revision.validFrom }).success, false);
  assert.ok(evidenceRefSchema.safeParse({ ownerId: 'owner', eventId: 'e1', sha256: digest }).success);
  assert.equal(evidenceRefSchema.safeParse({ ownerId: 'owner', eventId: 'e1', sha256: digest, offset: 0 }).success, false);
  assert.equal(archiveLocationSchema.safeParse({ segmentId: 's', generation: '1', frame: 0, offset: -1, length: 2 }).success, false);

  assert.equal(commitSeqSchema.safeParse('01').success, false);
  assert.equal(commitSeqSchema.safeParse('9223372036854775808').success, false);
  assert.deepEqual(bindMemorySnapshot({ asOf: 50, knownThroughCommitSeq: '9007199254740993' }, '9007199254740994', 75), {
    validAt: 50, knownThroughCommitSeq: '9007199254740993',
  });
  assert.throws(() => bindMemorySnapshot({ minCommitSeq: '10', knownThroughCommitSeq: '9' }, '10', 75), /knowledge cutoff/);
  assert.equal(bindMemorySnapshot({ minCommitSeq: '10' }, '9', 75), undefined);
  const budget = {
    deadlineMs: 500, maxShards: 4, maxCandidates: 2_000, maxGraphNodes: 2_000,
    maxArchiveBytes: 0, maxInputTokens: 16_384, maxRetrievalRounds: 3, maxUsdMicros: '0',
  };
  const query = { agentId: 'agent', principal: 'runtime', text: 'FTS', mode: 'factual', budget };
  assert.ok(cognitiveQuerySchema.safeParse({ ...query, asOf: 1, validAt: 1 }).success);
  assert.equal(cognitiveQuerySchema.safeParse({ ...query, asOf: 1, validAt: 2 }).success, false);
  assert.deepEqual(bindMemorySnapshot(cognitiveQuerySchema.parse({ ...query, asOf: 1 }), '12', 50), {
    validAt: 1, knownThroughCommitSeq: '12',
  });
  assert.ok(resourceReservationSchema.safeParse({
    sessionId: 's', capability: 'recall', lane: 'foreground', requestId: '1', expiresAt: 500,
    amounts: { usdMicros: '9007199254740993', inputTokens: 10 },
  }).success);
  assert.equal(preparedModelRequestSchema.safeParse({
    dispatchId: 'd', modelProfileId: 'model@version', inputTokens: 100, maxOutputTokens: -1,
  }).success, false);
  const event = newMemoryEvent('memory.recall_requested', 'test', 42, { queryId: 'q', leaseId: 'l' },
    { correlationId: 'wake', causationId: 'observation' });
  assert.equal(event.schemaVersion, 1);
  assert.equal(event.correlationId, 'wake');
  assert.equal(event.causationId, 'observation');

  const file = { kind: 'catalog', relativePath: 'db/catalog.sqlite', generation: 'v1', bytes: 512, sha256: digest };
  const backup = { formatVersion: 1, archiveId: 'archive', cutCommitSeq: '10', deletionWatermark: '2', indexManifestRefs: [] };
  assert.ok(backupManifestSchema.safeParse({ ...backup, files: [file] }).success);
  assert.equal(backupManifestSchema.safeParse({ ...backup, files: [{ ...file, relativePath: '../catalog.sqlite' }] }).success, false);
});

test('the seeded virtual-clock baseline resolves retrospective corrections without reading future versions', (t) => {
  const fixture = generateMemoryBaseline('p0-reference', 3);
  assert.deepEqual(fixture, generateMemoryBaseline('p0-reference', 3));
  assert.notEqual(fixture.ownerId, generateMemoryBaseline('different', 3).ownerId);
  const storage = new Storage(':memory:');
  t.after(() => storage.close());
  const clock = new VirtualClock(fixture.startAt);
  const catalog = new SqliteMemoryRepository(storage, clock);
  const watermarks = [catalog.currentCommitSeq()];
  for (const { committedAt, revision } of fixture.writes) {
    clock.advance(committedAt - clock.now());
    const expectedVersion = revision.ref.version === 1 ? null : revision.ref.version - 1;
    const saved = catalog.appendRevision(revision, expectedVersion);
    assert.equal(saved.committedAt, committedAt);
    watermarks.push(saved.commitSeq);
  }
  for (const { id, validAt, afterWrite, expected } of fixture.checks) {
    const snapshot = catalog.bindSnapshot({ validAt, knownThroughCommitSeq: watermarks[afterWrite] });
    assert.ok(snapshot);
    assert.deepEqual(catalog.readAt(fixture.ownerId, id, snapshot)?.ref ?? null, expected);
  }
  const correction = fixture.writes.at(-1)!.revision;
  assert.equal(catalog.readVersion(fixture.ownerId, correction.ref, watermarks[fixture.writes.length - 1]), undefined);
  assert.equal(catalog.readVersion('other-owner', correction.ref), undefined);
  const events = storage.readEvents();
  assert.ok(events.every((event, index) => event.type === 'memory.record_committed' &&
    (event.payload as { commitSeq: string }).commitSeq === watermarks[index + 1]));
});

test('version append is transactional, idempotent and rejects a competing revision', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'perennis-memory-repository-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const path = join(temp, 'runtime.sqlite');
  const first = new Storage(path, { create: true });
  const second = new Storage(path);
  t.after(() => { first.close(); second.close(); });
  const clock = new VirtualClock(1_000);
  const catalog = new SqliteMemoryRepository(first, clock);
  const other = new SqliteMemoryRepository(second, clock);
  const initial = generateMemoryBaseline('retries', 1).writes[0].revision;
  const saved = catalog.appendRevision(initial, null);
  const next = { ...initial, ref: { ...initial.ref, version: 2 }, title: 'revision 2' };
  first.db.exec(`
    CREATE TEMP TRIGGER reject_head_update BEFORE UPDATE ON memory_heads
    BEGIN SELECT RAISE(ABORT, 'injected head failure'); END;
  `);
  assert.throws(() => catalog.appendRevision(next, 1), /injected head failure/);
  first.db.exec('DROP TRIGGER reject_head_update');
  assert.equal(other.currentCommitSeq(), saved.commitSeq);
  assert.equal(other.readVersion(initial.ownerId, next.ref), undefined);
  const published = other.appendRevision(next, 1);
  assert.deepEqual(catalog.appendRevision(next, 1), published);
  assert.deepEqual(catalog.appendRevision(initial, null), saved);
  assert.throws(() => catalog.appendRevision({ ...next, title: 'competing revision' }, 1), MemoryVersionConflict);
  assert.equal(first.readEvents().length, 2);
  const backupPath = join(temp, 'backup.sqlite');
  await first.backupTo(backupPath);
  const copy = new Storage(backupPath, { readOnly: true });
  try {
    assert.deepEqual(new SqliteMemoryRepository(copy, clock).readVersion(initial.ownerId, next.ref), published);
  } finally {
    copy.close();
  }
});

test('writable upgrade preserves existing rows and maps legacy observations into stable references', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-memory-migration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'runtime.sqlite');
  const version = migrations.indexOf(memoryCatalogMigration);
  assert.ok(version > 0);
  const raw = new DatabaseSync(path);
  for (const migration of migrations.slice(0, version)) raw.exec(migration);
  raw.exec(`
    PRAGMA application_id = 0x50455201;
    PRAGMA user_version = ${version};
    INSERT INTO runtime_state (singleton, identity_id, created_at, lifecycle, mode, state_version, daily_budget)
    VALUES (1, 'legacy', 0, 'IDLE', 'running', 1, 10);
    INSERT INTO resource_leases (id, period, capability, reserved, actual) VALUES ('legacy-lease', '1970-01-01', 'cognition.pi', 3, 2);
  `);
  const body = '原始信息源快照';
  const snapshot = sha256(body);
  raw.prepare('INSERT INTO source_snapshots VALUES (?, ?, ?, ?, ?)').run(snapshot, 'fixture', 'https://example.invalid/a', 1, body);
  const insert = raw.prepare(`
    INSERT INTO events (id, type, source, timestamp, priority, correlation_id, causation_id, payload, schema_version)
    VALUES (?, 'perception.observed', 'feed.sensor', ?, 0, ?, ?, ?, 1)
  `);
  const payload = JSON.stringify({
    type: 'feed.item', source: 'fixture', url: 'https://example.invalid/a', title: 'Before upgrade', snapshot,
    bytes: Buffer.byteLength(body),
  });
  insert.run('legacy-a', 1, 'legacy-correlation', null, payload);
  insert.run('legacy-b', 2, 'legacy-correlation', 'legacy-a', payload);
  raw.close();

  const before = new Storage(path, { readOnly: true });
  const clock = new VirtualClock(100);
  const expectedState = new LifeKernel(before, clock).status();
  const expectedEvents = before.readEvents();
  assert.equal(before.db.prepare('PRAGMA user_version').get()?.user_version, version);
  before.close();

  const upgraded = new Storage(path);
  t.after(() => upgraded.close());
  assert.equal(upgraded.db.prepare('PRAGMA user_version').get()?.user_version, migrations.length);
  assert.deepEqual(new LifeKernel(upgraded, clock).status(), expectedState);
  assert.deepEqual(upgraded.readEvents(), expectedEvents);
  assert.equal(upgraded.db.prepare('SELECT actual FROM resource_leases WHERE id = ?').get('legacy-lease')?.actual, 2);
  const catalog = new SqliteMemoryRepository(upgraded, clock);
  const a = catalog.readLegacyEvent('legacy', 'legacy-a')!;
  const b = catalog.readLegacyEvent('legacy', 'legacy-b')!;
  assert.deepEqual(a.evidence, { ownerId: 'legacy', eventId: 'legacy-a', sha256: snapshot });
  assert.deepEqual(b.evidence, { ...a.evidence, eventId: 'legacy-b' });
  assert.equal(b.event.causationId, 'legacy-a');
  assert.equal(b.event.correlationId, 'legacy-correlation');
  assert.equal(b.encoding, 'source-snapshot-utf8-v1');
  assert.equal(catalog.readLegacyEvent('other', 'legacy-b'), undefined);
  assert.equal(catalog.readLegacyEvent('legacy', 'legacy-b', a.commitSeq), undefined);
  const newObservation = recordObservation(upgraded, 'After upgrade', clock.now());
  assert.equal(catalog.readLegacyEvent('legacy', newObservation.id)?.commitSeq, String(newObservation.seq));
  const newFeed = recordFeedItem(upgraded, { source: 'fixture', url: 'https://example.invalid/c', title: 'New feed', content: body }, clock.now());
  assert.equal(catalog.readLegacyEvent('legacy', newFeed.id)?.evidence.sha256, snapshot);
  upgraded.db.prepare('UPDATE source_snapshots SET content = ? WHERE sha256 = ?').run('已损坏息源快照', snapshot);
  assert.equal(catalog.readLegacyEvent('legacy', 'legacy-b'), undefined);
});

test('lab synth-memory writes the reproducible, versioned P0 fixture through the CLI', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'perennis-memory-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'nested', 'baseline.json');
  const cli = fileURLToPath(new URL('../apps/cli/src/main.ts', import.meta.url));
  const run = () => spawnSync(process.execPath, [
    '--disable-warning=ExperimentalWarning', cli, 'lab', 'synth-memory', '--out', path, '--seed', 'p0-reference', '--objects', '3',
  ], { encoding: 'utf8', timeout: 5_000 });
  const result = run();
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { out: path, formatVersion: 1, writes: 4, checks: 4 });
  const contents = readFileSync(path, 'utf8');
  assert.deepEqual(JSON.parse(contents), generateMemoryBaseline('p0-reference', 3));
  assert.equal(createHash('sha256').update(contents).digest('hex'), '161177c0305c8426e15671bd98825e88e2ce744a82dfff7d3c4e27b7136f1723');
  assert.equal(run().status, 1);
  assert.equal(readFileSync(path, 'utf8'), contents);
});
