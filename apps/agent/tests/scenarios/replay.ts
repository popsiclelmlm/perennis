import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { events } from '@perennis/agent';
import { cassetteFetch, MockCognitionProvider } from '@perennis/providers';
import type { MockStep } from '@perennis/providers';
import { readConfig } from '../../src/config.ts';
import { openAgent } from '../../src/runner.ts';

const transport = cassetteFetch({ dir: fileURLToPath(new URL('./cassettes', import.meta.url)), mode: 'replay' });
const scenario = await (await transport('https://fixture.invalid/scenarios/ledger')).json() as {
  plan: MockStep; action: MockStep; reflection: MockStep;
};
const provider = new MockCognitionProvider(({ prompt, turn }) => {
  if (prompt.startsWith('PLAN:')) return scenario.plan;
  if (prompt.startsWith('EXECUTE:') && turn === 0) return scenario.action;
  return scenario.reflection;
});
const dir = mkdtempSync(join(tmpdir(), 'perennis-regression-'));
try {
  const config = { ...readConfig(), model: { mode: 'mock' as const }, database: join(dir, 'scenario.sqlite'), workspace: join(dir, 'workspace'),
    sandbox: 'fake' as const, network: 'fake' as const };
  const agent = await openAgent(config, 's1', { adapters: { provider } });
  try {
    const result = await agent.episode();
    const reflected = events(agent.storage, 'app.episode.reflected');
    console.log(JSON.stringify({ completed: Number(result.status === 'completed' && result.value.status === 'reflected'),
      successes: reflected.filter(({ payload }) => (payload as { reflection: { succeeded: boolean } }).reflection.succeeded).length,
      denied: events(agent.storage, 'action.denied').length }));
  } finally { await agent.close(); }
} finally { rmSync(dir, { recursive: true, force: true }); }
