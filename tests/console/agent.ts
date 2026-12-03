import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentConfig } from '../../apps/agent/src/config.ts';

export function mockConfig(base: string, patch: Partial<AgentConfig> = {}): AgentConfig {
  return {
    identity: 'agent-fixture', database: join(base, 'agent.sqlite'), workspace: join(base, 'workspace'),
    sandbox: 'fake', model: { mode: 'mock' }, intervalMs: 10_000, episodeMaxMs: 15_000,
    strategyPauseEpisodes: 5, network: 'fake',
    search: { provider: 'searxng', endpoint: 'http://127.0.0.1:9/search' },
    ...patch,
  };
}

export function writeConfig(base: string, patch: Partial<AgentConfig> = {}) {
  const config = mockConfig(base, patch);
  writeFileSync(join(base, 'agent.json'), JSON.stringify(config));
  return config;
}
