import { messagesReadInRun, operatorTextMax, recordOperatorReply } from '@perennis/agent';
import type { Storage } from '@perennis/storage';
import { defineTool, parameters } from './registry.ts';
import type { ToolRegistry } from './registry.ts';

export function registerOperator(registry: ToolRegistry, storage: Storage) {
  registry.add(defineTool('operator.reply', {
    description: 'Send a local reply to your operator, optionally referencing a message ID.',
    parameters: parameters({ text: { type: 'string', minLength: 1, maxLength: operatorTextMax, pattern: '\\S' },
      inReplyTo: { type: 'string', minLength: 1, maxLength: 100 } }, ['text']),
    risk: 'low', idempotent: false,
    async execute({ text, inReplyTo }: { text: string; inReplyTo?: string }, { runId }) {
      const reply = recordOperatorReply(storage, runId, text, inReplyTo ?? messagesReadInRun(storage, runId).at(-1));
      return { value: { replyId: reply.replyId, ...(reply.inReplyTo ? { inReplyTo: reply.inReplyTo } : {}) } };
    },
  }));
}
