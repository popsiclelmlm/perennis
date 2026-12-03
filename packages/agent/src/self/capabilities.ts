import type { JsonValue } from '@perennis/protocol';
import { explainTool, toolDefinitionSha256 } from '@perennis/sdk';
import type { PolicyV2, ToolDefinition } from '@perennis/sdk';
import type { Storage } from '@perennis/storage';
import { events } from '../events.ts';
import type { CatalogEntry, LearningItem } from './learning-agenda.ts';

export type ToolInfo = Pick<ToolDefinition, 'name' | 'description' | 'parameters' | 'risk' | 'riskFromPolicy' | 'reserve' | 'currentDefinitionSha256'>;
type Category = 'allowed' | 'approval' | 'denied' | 'unavailable';
type Measurement = { status: 'completed' | 'failed'; durationMs: number };

export function capabilityMap(storage: Storage, policy: PolicyV2, tools: readonly ToolInfo[], catalog: readonly CatalogEntry[],
  learning: readonly LearningItem[]) {
  const starts = new Map<string, number>();
  const pins = new Map<string, string>();
  const measured = new Map<string, Measurement[]>();
  for (const event of events(storage, 'action.intended', 'action.completed', 'action.failed', 'tool.pinned')) {
    const { callId, tool, result, sha256 } = event.payload as { callId: string; tool: string; result?: JsonValue; sha256: string };
    if (event.type === 'tool.pinned') {
      pins.set(tool, sha256);
      continue;
    }
    if (event.type === 'action.intended') starts.set(callId, event.at);
    else if (starts.has(callId)) {
      const history = measured.get(tool) ?? [];
      const mcpError = result && typeof result === 'object' && !Array.isArray(result) && result.isError === true;
      history.push({ status: event.type === 'action.completed' && !mcpError ? 'completed' : 'failed', durationMs: event.at - starts.get(callId)! });
      measured.set(tool, history);
    }
  }
  const category: Record<string, Category> = { allow: 'allowed', deny: 'denied', approval: 'approval' };
  const known = tools.map((tool) => {
    const definition = toolDefinitionSha256(tool);
    const explanation = explainTool(policy, tool.name, {
      declaredRisk: tool.risk, riskFromPolicy: tool.riskFromPolicy, reserve: tool.reserve, definitionSha256: definition,
    });
    const changed = tool.currentDefinitionSha256 && tool.currentDefinitionSha256() !== definition ||
      !explanation.definition.pinned && pins.has(tool.name) && pins.get(tool.name) !== definition;
    const history = measured.get(tool.name) ?? [];
    const successes = history.filter(({ status }) => status === 'completed').length;
    return {
      tool: tool.name, category: changed ? 'denied' as const : category[explanation.decision], verified: successes > 0,
      rule: explanation.rule?.key ?? null, detail: changed ? 'Tool definition changed' : explanation.detail,
      last: history.at(-1) ?? null, successRate: history.length ? successes / history.length : null,
      averageMs: history.length ? history.reduce((sum, item) => sum + item.durationMs, 0) / history.length : null,
    };
  });
  const missing = new Map<string, { need: string; tool: string | null; category: Category }>();
  for (const item of [...learning.map((entry) => ({ need: entry.need, tool: entry.proposedTool })), ...catalog]) {
    if (item.tool && tools.some(({ name }) => name === item.tool)) continue;
    missing.set(item.tool ?? item.need.toLowerCase(), { need: item.need, tool: item.tool ?? null, category: 'unavailable' });
  }
  return { registered: known, missing: [...missing.values()] };
}
