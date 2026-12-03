import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { events } from '@perennis/agent';
import type { CatalogEntry, ToolInfo } from '@perennis/agent';
import { readPolicy, toolDefinitionSha256 } from '@perennis/sdk';
import type { Storage } from '@perennis/storage';
import { root } from './config.ts';
import type { AgentConfig, Stage } from './config.ts';
import { learnedPolicy } from './tools/learned.ts';

export function policyPath(config: Pick<AgentConfig, 'policyDirectory'>, stage: Stage) {
  return resolve(root, config.policyDirectory ?? 'config/agent', `${stage}.policy.json`);
}

export function effectivePolicy(policy: ReturnType<typeof readPolicy>['policy'], stage: Stage) {
  return stage === 's3' ? { ...policy, tools: { ...policy.tools, ...learnedPolicy(root) } } : policy;
}

export function capabilityCatalog(): CatalogEntry[] {
  return JSON.parse(readFileSync(resolve(root, 'config/agent/capability-catalog.json'), 'utf8')) as CatalogEntry[];
}

export function toolInventory(tools: readonly ToolInfo[]) {
  return tools.map(({ name, description, parameters, risk, riskFromPolicy, reserve }) => {
    const tool = { name, description, parameters, risk, ...(riskFromPolicy === undefined ? {} : { riskFromPolicy }),
      ...(reserve === undefined ? {} : { reserve }) };
    return { ...tool, definitionSha256: toolDefinitionSha256(tool) };
  });
}

export interface AgentInventory {
  stage: Stage;
  sandbox: AgentConfig['sandbox'];
  model: string;
  codeVersion: string;
  tools: ReturnType<typeof toolInventory>;
}

export function recordedInventory(storage: Storage) {
  const latest = events(storage, 'app.agent.inventory').at(-1);
  return latest ? latest.payload as unknown as AgentInventory : null;
}
