import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { recordAgentEvent } from '../../packages/agent/src/index.ts';
import { episodeFixture, episodeScript } from '../agent/support.ts';

const [checkout, database, codeVersion] = process.argv.slice(2);
const code = await import(pathToFileURL(join(checkout, 'apps/agent/src/fixture.ts')).href) as { fixture: number };
const agent = episodeFixture(database, {
  restartStopped: true, codeVersion, script: (turn) => {
    if (code.fixture === 13) throw new Error('Fixture episode crash');
    return episodeScript(turn);
  },
});
const lifecycle = { pid: process.pid, codeVersion, fixture: code.fixture };
try {
  await agent.host.start();
  recordAgentEvent(agent.storage, 'app.agent.started', lifecycle);
  const result = await agent.episode();
  if (result.status === 'failed') process.exitCode = 1;
  else while (agent.host.status().mode === 'running') await sleep(25);
} finally {
  await agent.host.close();
  recordAgentEvent(agent.storage, 'app.agent.closed', lifecycle);
  agent.storage.close();
}
