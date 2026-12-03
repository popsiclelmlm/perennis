import { newId, objectRefSchema } from '@perennis/protocol';
import type { CognitionTool, JsonValue, VerifiedModelProfile } from '@perennis/protocol';
import { ConcurrentResourceLedger } from '@perennis/security';
import type { Storage } from '@perennis/storage';
import { CognitiveMemory, defaultSearchBudget } from './memory.ts';
import type { HybridSearchOptions } from './hybrid-search.ts';

export const memoryToolNames = ['memory_search', 'memory_read', 'memory_expand'] as const;

export function memoryTools(options: {
  storage: Storage; owner: string; sessionId: string; now(): number; signal: AbortSignal; profile: VerifiedModelProfile;
  expectedVersion?: number; authorize(name: string, callId: string, args: unknown): string | undefined;
  recheck(): void;
  hybrid?: HybridSearchOptions;
  environmentQueries?: boolean;
}): CognitionTool[] {
  const { storage, owner, now, sessionId, signal, profile } = options;
  const controller = new CognitiveMemory(storage, { now }, { agentId: owner, principal: owner }, {
    signal, countTokens: (text) => profile.countText(text), hybrid: options.hybrid,
  });
  const ledger = new ConcurrentResourceLedger(storage, now, new Set(memoryToolNames));
  let rounds = 0;
  const namespace = newId();
  const ceiling = {
    inputTokens: defaultSearchBudget.maxInputTokens, archiveBytes: defaultSearchBudget.maxArchiveBytes, cpuMs: defaultSearchBudget.deadlineMs,
  };
  const refParameters = {
    ref: { type: 'object', properties: { id: { type: 'string' }, version: { type: 'integer', minimum: 1 } },
      additionalProperties: false, required: ['id', 'version'] },
    sessionId: { type: 'string' },
  } satisfies Record<string, JsonValue>;
  const execute = (name: typeof memoryToolNames[number]): CognitionTool['execute'] => async (callId, args, toolSignal) => {
    toolSignal.throwIfAborted();
    options.recheck();
    const denial = storage.transaction(() => options.authorize(name, callId, args));
    if (denial) throw new Error(denial);
    if (rounds >= defaultSearchBudget.maxRetrievalRounds) throw new Error('Memory tool round limit');
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid memory tool arguments');
    const input = args as Record<string, unknown>;
    const pageSession = typeof input.sessionId === 'string' ? input.sessionId : '';
    const before = name === 'memory_search' ? { inputTokens: 0, archiveBytes: 0, cpuMs: 0 } : controller.usage(pageSession);
    const lease = ledger.reserve({
      sessionId, capability: name, lane: 'foreground', requestId: `${namespace}:${callId}`,
      expiresAt: now() + defaultSearchBudget.deadlineMs + 1_000, amounts: ceiling,
    }, options.expectedVersion);
    lease.signal.throwIfAborted();
    rounds += 1;
    let consumed = ceiling;
    try {
      let data: unknown;
      let usedSession = pageSession;
      if (name === 'memory_search') {
        if (typeof input.query !== 'string' || input.query.length > 2_048) throw new Error('Invalid query');
        const mode = input.mode === 'exact' || input.mode === 'episodic' || input.mode === 'skill' || input.mode === 'exploratory'
          ? input.mode : 'factual';
        const environmentVersion = options.environmentQueries && typeof input.environmentVersion === 'string' ? input.environmentVersion : undefined;
        const result = await controller.recall({
          agentId: owner, principal: owner, text: input.query, mode, environmentVersion, budget: defaultSearchBudget,
        }, AbortSignal.any([toolSignal, lease.signal]));
        data = result;
        if (result.snapshot) usedSession = result.sessionId;
      } else {
        const ref = objectRefSchema.parse(input.ref);
        data = name === 'memory_read' ? await controller.read(ref, pageSession)
          : await controller.expand(ref, String(input.relation), pageSession);
      }
      if (usedSession) {
        const after = controller.usage(usedSession);
        consumed = {
          inputTokens: after.inputTokens - before.inputTokens, archiveBytes: after.archiveBytes - before.archiveBytes,
          cpuMs: Math.min(ceiling.cpuMs, after.cpuMs - before.cpuMs),
        };
      } else consumed = { inputTokens: 0, archiveBytes: 0, cpuMs: 0 };
      ledger.requireActive(lease.id);
      options.recheck();
      toolSignal.throwIfAborted();
      return JSON.parse(JSON.stringify(data)) as JsonValue;
    } finally {
      ledger.settle(lease.id, consumed);
    }
  };

  return [{
    name: 'memory_search', description: options.hybrid ? 'Recall authorized memory for a bounded text or exact-ID query.'
      : 'Recall authorized memory for a bounded keyword or exact-ID query.',
    parameters: { type: 'object', additionalProperties: false, required: ['query'], properties: {
      query: { type: 'string', maxLength: 2_048 },
      mode: { enum: ['exact', 'factual', 'episodic', 'skill', 'exploratory'] },
      ...(options.environmentQueries ? { environmentVersion: { type: 'string', maxLength: 128 } } : {}),
    } }, execute: execute('memory_search'),
  }, {
    name: 'memory_read', description: 'Read a returned memory reference in the same recall snapshot.',
    parameters: { type: 'object', properties: refParameters, additionalProperties: false, required: ['ref', 'sessionId'] },
    execute: execute('memory_read'),
  }, {
    name: 'memory_expand', description: 'Read authorized evidence for a returned memory reference.',
    parameters: { type: 'object', properties: { ...refParameters, relation: { enum: ['evidence', 'source'] } },
      additionalProperties: false, required: ['ref', 'relation', 'sessionId'] },
    execute: execute('memory_expand'),
  }];
}
