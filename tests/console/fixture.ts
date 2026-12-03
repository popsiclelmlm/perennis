import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { startConsole } from '../../apps/console/src/server.ts';
import type { ConsoleOptions } from '../../apps/console/src/server.ts';
import { LifeKernel, SystemClock } from '../../packages/kernel/src/index.ts';
import { Storage } from '../../packages/storage/src/index.ts';

export function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'perennis-ops-test-'));
  const clock = new SystemClock();
  let stop: (() => Promise<void>) | undefined;
  const cleanup: (() => void | Promise<void>)[] = [];
  t.after(async () => {
    await stop?.();
    try { for (const finish of cleanup.reverse()) await finish(); }
    finally { rmSync(base, { recursive: true, force: true }); }
  });
  const database = (id: string, name?: string, budget = 0) => {
    const storage = new Storage(join(base, `${id}.sqlite`), { create: true });
    if (name) new LifeKernel(storage, clock).initialize(name, budget);
    cleanup.push(() => storage.close());
    return storage;
  };
  return { base, clock, database, cleanup, async start(options: Partial<ConsoleOptions> = {}) {
    const handle = await startConsole({ base, database: 'runtime.sqlite', port: 0, token: 'fixture-console', health: {}, ...options });
    stop = handle.close;
    const origin = new URL(handle.url).origin;
    const headers = { Authorization: `Bearer ${handle.token}` };
    const get = (path: string, init: RequestInit = {}) => fetch(origin + path, { ...init, headers: { ...headers, ...init.headers } });
    const post = (path: string, body: unknown = {}, overrides: Record<string, string> = {}) =>
      get(path, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...overrides }, body: JSON.stringify(body) });
    async function json(response: Response | Promise<Response>, status = 200) {
      const received = await response;
      const data = await received.json();
      assert.equal(received.status, status, JSON.stringify(data));
      return data;
    }
    return { origin, get, post, json };
  } };
}

// 探测可观测状态，出错时由调用方提供明确的总等待时间。
export async function waitFor<T>(observe: () => T | Promise<T>, accept: (value: T) => boolean, timeoutMs = 6_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await observe();
    if (accept(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('等待夹具状态超时');
}
