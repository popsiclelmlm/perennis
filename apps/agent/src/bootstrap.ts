import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodeMap, checkSource, git, localAuthor, recordAgentEvent, runLocal } from '@perennis/agent';
import { MockCognitionProvider } from '@perennis/providers';
import type { MockToolOutcome } from '@perennis/providers';
import { canonicalJson } from '@perennis/sdk';
import type { Storage } from '@perennis/storage';
import { z } from 'zod';
import type { AgentConfig } from './config.ts';
import { defineTool, parameters } from './tools/registry.ts';
import type { ToolRegistry } from './tools/registry.ts';

const answersSchema = z.strictObject({
  codeVersion: z.string().regex(/^[a-f0-9]{40,64}$/),
  tools: z.array(z.string()),
  locations: z.record(z.string(), z.strictObject({ file: z.string(), line: z.int().positive() })),
});
export type SelfAnswers = z.infer<typeof answersSchema>;

export function selfAnswers(version: string, root: string, tools: readonly string[]): SelfAnswers {
  const map = new CodeMap(root).snapshot().tools;
  const names = [...tools].sort();
  return answersSchema.parse({ codeVersion: version, tools: names, locations: Object.fromEntries(names.map((tool) => [tool, map[tool]])) });
}

type BootstrapResult = { ok: true; identity: string; answers: SelfAnswers } |
  { ok: false; reason: string; mismatches?: (keyof SelfAnswers)[] };

export async function bootstrapSelf(source: string, config: AgentConfig, parent: SelfAnswers, signal?: AbortSignal): Promise<BootstrapResult> {
  const child = `${config.identity}-child`;
  if (child.length > 64) return { ok: false, reason: 'identity_too_long' };
  const directory = mkdtempSync(join(tmpdir(), 'perennis-bootstrap-'));
  const clone = join(directory, 'source');
  try {
    mkdirSync(clone);
    git(clone, ['init', '-b', 'bootstrap']);
    const author = localAuthor(source);
    git(clone, ['config', '--local', 'user.name', author.name]);
    git(clone, ['config', '--local', 'user.email', author.email]);
    git(clone, ['-c', 'protocol.file.allow=always', 'fetch', '--no-tags', '--no-write-fetch-head', source, parent.codeVersion]);
    git(clone, ['switch', '--detach', parent.codeVersion]);
    const check = await checkSource(clone, signal);
    if (!check.ok) return { ok: false as const, reason: check.phase === 'install' ? 'install_failed' : 'check_failed' };
    const childConfig: AgentConfig = { ...config, identity: child, database: 'child.sqlite', workspace: 'workspace',
      selfDirectory: 'self', sandbox: 'fake', model: { mode: 'mock' }, network: 'fake', browser: undefined, messages: undefined,
      credentialOrigins: undefined, approvalWebhookEnv: undefined };
    writeFileSync(join(directory, 'child.json'), JSON.stringify(childConfig), { mode: 0o600 });
    const result = await runLocal(directory, process.execPath, ['--disable-warning=ExperimentalWarning', join(clone, 'apps/agent/src/main.ts'),
      'self-check', '--config', 'child.json'], signal);
    if (!result.ok) return { ok: false as const, reason: 'child_failed' };
    const report = z.strictObject({ identity: z.string(), answers: answersSchema }).parse(JSON.parse(result.stdout));
    if (report.identity !== child) return { ok: false as const, reason: 'identity_mismatch' };
    const mismatches = (['codeVersion', 'tools', 'locations'] as const).filter((key) => canonicalJson(parent[key]) !== canonicalJson(report.answers[key]));
    if (mismatches.length) return { ok: false as const, reason: 'answer_mismatch', mismatches };
    return { ok: true as const, identity: child, answers: report.answers };
  } catch { return { ok: false as const, reason: 'bootstrap_failed' }; }
  finally { rmSync(directory, { recursive: true, force: true }); }
}

export function selfCheckModel() {
  let answers: SelfAnswers | undefined;
  let identity: string | undefined;
  const outcome = (outcomes: readonly MockToolOutcome[], name: string) => outcomes.find((item) => item.name === name)?.result;
  const provider = new MockCognitionProvider(({ prompt, turn, outcomes }) => {
    if (prompt.startsWith('PLAN:')) return { text: JSON.stringify({
      strategyId: 'self-check', rationale: 'Verify the running version, registered tools, and implementation locations.',
      steps: [{ tool: 'self.inspect', purpose: 'Determine identity, version and tools.' }, { tool: 'self.map', purpose: 'Locate tools in source.' }],
      prediction: { outcome: 'Three self-check answers', successCriteria: 'self.map completed', confidence: 1, expectedProgressUsd: '0' },
    }) };
    if (prompt.startsWith('EXECUTE:')) {
      if (turn === 0) return { toolCalls: [{ name: 'self.inspect', args: {} }, { name: 'self.map', args: { toolsOnly: true } }] };
      const inspection = z.object({
        identity: z.object({ identity: z.string(), codeVersion: z.string() }),
        capabilities: z.object({ registered: z.array(z.object({ tool: z.string() })) }),
      }).parse(outcome(outcomes, 'self.inspect'));
      const map = z.object({ tools: answersSchema.shape.locations }).parse(outcome(outcomes, 'self.map'));
      identity = inspection.identity.identity;
      const tools = inspection.capabilities.registered.map(({ tool }) => tool).sort();
      answers = answersSchema.parse({ codeVersion: inspection.identity.codeVersion, tools, locations: map.tools });
      return { text: JSON.stringify(answers) };
    }
    return { text: JSON.stringify({ succeeded: true, predictionError: '', lesson: 'Tool facts have source locations.',
      strategyUpdate: 'continue', capabilityGaps: [] }) };
  });
  return { provider, result() {
    if (!answers || !identity) throw new Error('Self-check did not answer all questions');
    return { identity, answers };
  } };
}

export function registerBootstrap(registry: ToolRegistry, storage: Storage, source: string, config: AgentConfig, version: string) {
  registry.add(defineTool('self.bootstrap', {
    description: 'Rebuild the running revision in an isolated directory and verify a child episode.',
    parameters: parameters({}), risk: 'medium', idempotent: false, timeoutMs: 650_000,
    async execute(_args, { runId, signal }) {
      const parent = selfAnswers(version, source, registry.tools.map(({ name }) => name));
      const result = await bootstrapSelf(source, config, parent, signal);
      if (result.ok) recordAgentEvent(storage, 'app.self.bootstrapped', { identity: result.identity, ...result.answers }, runId);
      return { value: result };
    },
  }));
}
