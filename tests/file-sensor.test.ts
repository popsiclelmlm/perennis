import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { asFileChange, fileSensorSource, WorkspaceFileSensor } from '../apps/runtime/src/file-sensor.ts';
import { LifeKernel, VirtualClock } from '../packages/kernel/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';

test('file scans persist the baseline, ignore links and verify the exact observed bytes', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'perennis-file-sensor-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const workspace = join(directory, 'workspace');
  const outside = join(directory, 'outside');
  mkdirSync(join(workspace, 'config'), { recursive: true });
  mkdirSync(outside);
  const file = join(workspace, 'config', 'monitoring.md');
  const foreign = join(outside, 'foreign.md');
  const path = join(directory, 'runtime.sqlite');
  writeFileSync(file, 'original content');
  writeFileSync(foreign, 'outside the workspace');
  symlinkSync(foreign, join(workspace, 'symbolic-file.md'));
  symlinkSync(outside, join(workspace, 'symbolic-dir'), 'dir');
  linkSync(foreign, join(workspace, 'hardlink.md'));

  const options = { workspace, paths: ['config/monitoring.md', 'symbolic-file.md', 'symbolic-dir/foreign.md', 'hardlink.md'] };
  const clock = new VirtualClock();
  const now = () => clock.now();
  const storage = new Storage(path, { create: true });
  try {
    const kernel = new LifeKernel(storage, clock);
    kernel.initialize('perennis-file-test');
    const session = kernel.claim();
    assert.throws(() => new WorkspaceFileSensor(storage, { workspace, paths: ['../outside/foreign.md'] }), /traversal/);
    assert.throws(() => new WorkspaceFileSensor(storage, { workspace, paths: [foreign] }), /workspace-relative/);
    const sensor = new WorkspaceFileSensor(storage, options);
    const observations = () => storage.readEvents().filter((event) => event.source === fileSensorSource);
    sensor.scan(session, now);
    assert.equal(observations().length, 0);
    assert.deepEqual(storage.db.prepare('SELECT path FROM file_sensor_state').all().map((row) => row.path), ['config/monitoring.md']);

    kernel.control('pause');
    writeFileSync(file, 'verified version');
    writeFileSync(foreign, 'updated outside the workspace');
    sensor.scan(session, now);
    assert.equal(observations().length, 0);
    kernel.control('resume');
    sensor.scan(session, now);
    sensor.scan(session, now);
    const events = observations();
    assert.equal(events.length, 1);
    const change = asFileChange(events[0].payload);
    assert.ok(change);
    const sha256 = createHash('sha256').update('verified version').digest('hex');
    assert.equal(change.sha256, sha256);
    assert.deepEqual(sensor.readVerified(change), { path: change.path, sha256, bytes: 16, content: 'verified version' });
    assert.throws(() => sensor.readVerified({ ...change, path: 'symbolic-file.md' }), { code: 'unavailable' });
    assert.throws(() => sensor.readVerified({ ...change, path: 'unwatched.md' }), { code: 'unavailable' });
    assert.throws(() => sensor.readVerified({ ...change, workspaceId: 'different-workspace' }), { code: 'unavailable' });
    writeFileSync(file, 'newer contents');
    assert.throws(() => sensor.readVerified(change), { code: 'version_mismatch' });
    writeFileSync(file, 'verified version');
    kernel.release(session);
  } finally {
    storage.close();
  }

  const reopened = new Storage(path);
  try {
    const session = new LifeKernel(reopened, clock).claim();
    new WorkspaceFileSensor(reopened, options).scan(session, now);
    assert.equal(reopened.readEvents().filter((event) => event.source === fileSensorSource).length, 1);
  } finally {
    reopened.close();
  }
});
