import { runEpisode, setGoal } from '../../packages/agent/src/index.ts';
import type { EpisodePlan, Reflection } from '../../packages/agent/src/index.ts';
import type { Clock } from '../../packages/kernel/src/index.ts';
import { MockCognitionProvider } from '../../packages/providers/src/index.ts';
import type { MockScript } from '../../packages/providers/src/index.ts';
import { createAgentHost } from '../../packages/sdk/src/index.ts';
import type { ModelLimits } from '../../packages/sdk/src/index.ts';
import { Storage } from '../../packages/storage/src/index.ts';

export const codeVersion = 'a'.repeat(40);
export const testPlan: EpisodePlan = {
  strategyId: 'research', rationale: 'Look for a prospect.', steps: [{ tool: 'lookup', purpose: 'Check results.' }],
  prediction: { outcome: 'Three findings', successCriteria: 'lookup count >= 3', confidence: 0.75, expectedProgressUsd: '0' },
};
export const testReflection: Reflection = {
  succeeded: true, predictionError: '', lesson: 'Validate the result count.', strategyUpdate: 'adjust',
  capabilityGaps: [{ need: 'Receive payment', why: 'A prospect needs a payment channel', proposedTool: 'payment.receive' }],
};
export const episodeScript = ({ prompt, turn }: Parameters<MockScript>[0]) => {
  if (prompt.startsWith('PLAN:')) return { text: JSON.stringify(testPlan) };
  if (prompt.startsWith('EXECUTE:') && turn === 0) return { toolCalls: [{ name: 'lookup', args: {} }] };
  return { text: JSON.stringify(testReflection) };
};

export function episodeFixture(database: string, options: { clock?: Clock; crash?: boolean; script?: MockScript; restartStopped?: boolean; codeVersion?: string; modelLimits?: ModelLimits } = {}) {
  const host = createAgentHost({
    database, identity: 'episode-fixture', restartStopped: options.restartStopped, clock: options.clock, timing: { heartbeatMs: 50, leaseMs: 501 },
    policy: { version: 2, maxRisk: 'read', budget: { daily: { units: 100 }, perRun: { units: 10 } }, tools: { lookup: { allow: true } } },
  });
  host.registerTool({
    name: 'lookup', description: 'Return fixture findings.', parameters: { type: 'object', properties: {} },
    risk: 'read', idempotent: false, async execute() {
      if (options.crash) process.kill(process.pid, 'SIGKILL');
      return { value: ['one', 'two'] };
    },
  });
  const storage = new Storage(database);
  return {
    host, storage,
    setGoal: () => setGoal(storage, { statement: 'Find prospects', target: '1',
      metric: { type: 'balance', account: 'agent-income', kind: 'usd', net: true } }),
    episode: () => runEpisode({
      host, storage, provider: new MockCognitionProvider(options.script ?? episodeScript), codeVersion: options.codeVersion ?? codeVersion, tools: ['lookup'],
      ...(options.modelLimits ? { modelLimits: options.modelLimits } : {}),
    }),
    async close() { await host.close(); storage.close(); },
  };
}
