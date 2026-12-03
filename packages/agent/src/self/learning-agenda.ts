import type { RunContext } from '@perennis/sdk';
import type { Storage } from '@perennis/storage';
import { canonicalJson } from '@perennis/sdk';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { events, recordAgentEvent } from '../events.ts';

const routes = z.enum(['knowledge', 'tool', 'operator']);
const text = z.string().trim().min(1).max(2000);
const toolName = z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/);
const probeSchema = z.strictObject({ description: text, check: text });
const checkSchema = z.strictObject({ args: z.record(z.string(), z.json()), equals: z.json() });
export const learningUpdateSchema = z.strictObject({
  need: text, route: routes.optional(), proposedTool: toolName.optional(),
  status: z.enum(['learning', 'abandoned']).optional(), probe: probeSchema.optional(),
  expectedContribution: z.number().nonnegative().optional(), estimatedCost: z.number().nonnegative().optional(),
});
type LearningUpdate = z.infer<typeof learningUpdateSchema>;
export interface CatalogEntry { need: string; tool: string; route: z.infer<typeof routes> }
export type LearningItem = {
  id: string;
  need: string;
  motivations: string[];
  route: z.infer<typeof routes>;
  status: 'open' | 'learning' | 'acquired' | 'abandoned';
  mentions: number;
  expectedContribution: number;
  estimatedCost: number;
  proposedTool?: string;
  probe?: z.infer<typeof probeSchema>;
  evidenceId?: string;
};

export function learningId(need: string): string {
  return createHash('sha256').update(need.trim().toLowerCase().replace(/\s+/g, ' ')).digest('hex').slice(0, 20);
}

export function learningAgenda(storage: Storage, catalog: readonly CatalogEntry[] = []): LearningItem[] {
  const items = new Map<string, LearningItem>();
  for (const event of events(storage, 'app.capability.requested', 'app.learning.updated', 'app.learning.acquired')) {
    const { need, proposedTool, reflectionId, evidenceId, route, status, probe, expectedContribution, estimatedCost } =
      event.payload as LearningUpdate & { reflectionId?: string; evidenceId?: string };
    const id = learningId(need);
    const hint = catalog.find((entry) => entry.tool === proposedTool || learningId(entry.need) === id);
    const item = items.get(id) ?? { id, need, motivations: [], route: hint?.route ?? (proposedTool ? 'tool' : 'knowledge'),
      status: 'open', mentions: 0, expectedContribution: 1, estimatedCost: 1, ...(proposedTool ? { proposedTool } : {}) };
    if (event.type === 'app.capability.requested') {
      if (reflectionId && !item.motivations.includes(reflectionId)) {
        item.motivations.push(reflectionId);
        item.mentions += 1;
      }
      if (proposedTool) item.proposedTool ??= proposedTool;
    } else if (event.type === 'app.learning.updated' && item.status !== 'acquired') {
      if (route !== undefined) item.route = route;
      if (status !== undefined) item.status = status;
      if (probe !== undefined) item.probe = probe;
      if (proposedTool !== undefined) item.proposedTool = proposedTool;
      if (expectedContribution !== undefined) item.expectedContribution = expectedContribution;
      if (estimatedCost !== undefined) item.estimatedCost = estimatedCost;
    } else if (event.type === 'app.learning.acquired' && evidenceId) {
      item.status = 'acquired';
      item.evidenceId = evidenceId;
    }
    items.set(id, item);
  }
  const score = (item: LearningItem) => {
    const value = item.mentions * item.expectedContribution;
    if (value === 0) return 0;
    return item.estimatedCost === 0 ? Infinity : value / item.estimatedCost;
  };
  return [...items.values()].sort((a, b) => score(a) === score(b) ? a.id.localeCompare(b.id) : score(b) - score(a));
}

export function updateLearning(storage: Storage, input: unknown, runId?: string): string {
  const update = learningUpdateSchema.parse(input);
  if (update.probe) checkSchema.parse(JSON.parse(update.probe.check));
  const id = learningId(update.need);
  recordAgentEvent(storage, 'app.learning.updated', { ...update, learningId: id }, runId);
  return id;
}

export async function runLearningProbes(storage: Storage, ctx: RunContext, available: readonly string[], codeVersion: string) {
  for (const item of learningAgenda(storage)) {
    if (item.status !== 'learning' || item.route !== 'tool' || !item.proposedTool || !item.probe || !available.includes(item.proposedTool)) continue;
    const { args, equals } = checkSchema.parse(JSON.parse(item.probe.check));
    const outcome = await ctx.callTool(item.proposedTool, args);
    if (outcome.status === 'completed' && canonicalJson(outcome.value) === canonicalJson(equals)) {
      ctx.record('app.learning.acquired', { learningId: item.id, need: item.need, evidenceId: outcome.evidenceId, codeVersion });
    }
  }
}
