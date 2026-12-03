import type { PolicyV2 } from '@perennis/sdk';
import type { Storage } from '@perennis/storage';
import { calibration, calibrationHistory } from '../calibration.ts';
import { events } from '../events.ts';
import { capabilityMap } from './capabilities.ts';
import type { ToolInfo } from './capabilities.ts';
import { identityFacts } from './identity.ts';
import type { IdentityOptions } from './identity.ts';
import { learningAgenda } from './learning-agenda.ts';
import type { CatalogEntry } from './learning-agenda.ts';
import type { CodeMap, SelfNote } from './code-map.ts';

export * from './code-map.ts';
export * from './capabilities.ts';
export * from './identity.ts';
export * from './learning-agenda.ts';

export function selfModel(storage: Storage, policy: PolicyV2, tools: readonly ToolInfo[], catalog: readonly CatalogEntry[],
  identity: IdentityOptions, code: CodeMap) {
  const learning = learningAgenda(storage, catalog);
  const notes = new Map<string, SelfNote>();
  const staleNotes = new Set<string>();
  for (const { payload } of events(storage, 'app.self.noted').reverse()) {
    const note = payload as SelfNote;
    if (notes.has(note.module) || staleNotes.has(note.module)) continue;
    try { notes.set(note.module, code.validateNote(note)); } catch { staleNotes.add(note.module); }
  }
  return {
    identity: identityFacts(storage, identity), capabilities: capabilityMap(storage, policy, tools, catalog, learning),
    learning, calibration: calibration(calibrationHistory(storage)), notes: [...notes.values()], staleNotes: [...staleNotes], failureModes: events(storage,
      'app.reflection.overruled', 'app.plan.invalid', 'app.reflection.invalid', 'action.denied', 'action.failed')
      .slice(-5).map(({ id, type, payload }) => {
        const { tool, reason, code } = payload as { tool?: string; reason?: string; code?: string };
        return { id, type, tool: tool ?? null, reason: reason ?? code ?? null };
      }),
  };
}
export * from './git.ts';
export * from './proposal.ts';

export function failurePatterns(storage: Storage) {
  const seen = new Map<string, { type: string; tool: string | null; reason: string | null; count: number; lastAt: number }>();
  for (const event of events(storage, 'app.reflection.overruled', 'app.plan.invalid', 'app.reflection.invalid',
    'action.denied', 'action.failed').slice(-100)) {
    const item = event.payload as { tool?: string; reason?: string; code?: string; error?: string };
    const tool = item.tool ?? null;
    const reason = item.reason ?? item.code ?? item.error ?? null;
    const key = JSON.stringify([event.type, tool, reason]);
    const group = seen.get(key) ?? { type: event.type, tool, reason, count: 0, lastAt: event.at };
    group.count++;
    group.lastAt = event.at;
    seen.set(key, group);
  }
  return [...seen.values()].sort((a, b) => b.count - a.count || b.lastAt - a.lastAt).slice(0, 5);
}
