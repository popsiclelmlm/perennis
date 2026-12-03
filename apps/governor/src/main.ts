#!/usr/bin/env node
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadPolicy } from '@perennis/sdk';
import { Storage } from '@perennis/storage';
import { readConfig } from '../../agent/src/config.ts';
import { cliLauncher, Supervisor } from './supervise.ts';
import { Governor } from './gates.ts';

async function main() {
  const { values } = parseArgs({ options: {
    repo: { type: 'string' }, db: { type: 'string' }, self: { type: 'string' }, once: { type: 'boolean' },
    config: { type: 'string' }, 'gate-only': { type: 'boolean' }, 'health-ms': { type: 'string' }, 'max-daily': { type: 'string' },
  } });
  const root = values.repo ?? fileURLToPath(new URL('../../..', import.meta.url));
  const configFile = resolve(values.config ?? join(root, 'config/agent/agent.json'));
  const config = values['gate-only'] ? undefined : readConfig(configFile);
  const database = resolve(values.db ?? config?.database ?? '.perennis/agent.sqlite');
  const data = resolve(values.self ?? config?.selfDirectory ?? 'self');
  const storage = new Storage(database);
  const integer = (raw: string | undefined, fallback: number) => {
    const value = Number(raw ?? fallback);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error('Expected a positive integer');
    return value;
  };
  const supervisor = config && new Supervisor({ root, data, storage, identity: config.identity,
    policy: loadPolicy(join(root, 'config/agent/s3.policy.json')),
    healthMs: integer(values['health-ms'], 30 * 60_000), launch: cliLauncher(process.cwd(), configFile, database, data),
  });
  try {
    do {
      const activeStorage = supervisor?.storage ?? storage;
      const governor = new Governor({ root, data, storage: activeStorage,
        maxDaily: integer(values['max-daily'], 3), approvalTimeoutMs: config?.approvalTimeoutMs,
      });
      const queued = supervisor?.queued();
      const result = queued ? { status: 'merged' as const, merge: queued } : await governor.next();
      const activation = result.status === 'merged' && supervisor ? await supervisor.activate(result.merge) : undefined;
      if (values.once) { console.log(JSON.stringify({ ...result, activation })); return; }
      if (result.status !== 'merged' && result.status !== 'rejected') await sleep(5000);
    } while (true);
  } finally { (supervisor?.storage ?? storage).close(); }
}

try { await main(); }
catch { console.error('Governor failed'); process.exitCode = 1; }
