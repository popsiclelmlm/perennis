// 最小示例：一个只读工具 + Mock 模型，跑一次受治理的运行，打印事件序列。
// 用法：node examples/minimal/main.ts [--db <file>]（缺省用临时目录，结束后删除）
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MockCognitionProvider } from '@perennis/providers';
import { createAgentHost } from '@perennis/sdk';
import type { MockStep, MockTurn } from '@perennis/providers';

const facts: Record<string, string> = {
  perennis: 'Perennis is an embeddable governance kernel for long-running agents.',
  budget: 'Every tool and model call reserves budget before it runs.',
};

/** Mock 模型：第一轮查资料，拿到结果后给出最终回答 */
function script({ turn, outcomes }: MockTurn): MockStep {
  if (turn === 0) return { toolCalls: [{ name: 'facts.lookup', args: { topic: 'perennis' } }] };
  const found = outcomes[0]?.result as { text?: string } | undefined;
  return { text: found?.text ? `Answer: ${found.text}` : 'No fact found.' };
}

export interface MinimalResult {
  status: string;
  answer?: string;
  events: string[];
}

export async function runMinimal(database: string): Promise<MinimalResult> {
  const host = createAgentHost({
    database, identity: 'minimal-example', policy: join(import.meta.dirname, 'policy.json'),
  });
  host.registerTool<{ topic: string }, { topic: string; text: string | null }>({
    name: 'facts.lookup',
    description: 'Look up a short fact by topic. Read-only.',
    parameters: {
      type: 'object',
      properties: { topic: { type: 'string', enum: Object.keys(facts) } },
      required: ['topic'],
      additionalProperties: false,
    },
    risk: 'read',
    idempotent: true,
    timeoutMs: 2_000,
    async execute({ topic }) {
      return { value: { topic, text: facts[topic] ?? null } };
    },
  });
  let result;
  try {
    await host.start();
    result = await host.run('answer-question', async (ctx) => {
      const reply = await ctx.reason({
        provider: new MockCognitionProvider(script), prompt: 'What is Perennis?', tools: ['facts.lookup'],
      });
      ctx.record('app.answer', { text: reply.text, modelRequests: reply.modelRequests });
      return reply.text;
    });
  } finally {
    await host.close();
  }
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const events = (db.prepare('SELECT type FROM events ORDER BY seq').all() as { type: string }[]).map((row) => row.type);
    return { status: result.status, ...(result.status === 'completed' ? { answer: result.value } : {}), events };
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const index = process.argv.indexOf('--db');
  const temporary = index === -1 ? mkdtempSync(join(tmpdir(), 'perennis-minimal-')) : undefined;
  const database = index === -1 ? join(temporary!, 'agent.sqlite') : process.argv[index + 1];
  try {
    const result = await runMinimal(database);
    const shown = result.events.filter((type) => !type.startsWith('life.checkpoint') && !type.startsWith('resource.'));
    process.stdout.write(`${result.status}: ${result.answer ?? ''}\n${shown.join('\n')}\n`);
    if (result.status !== 'completed') process.exitCode = 1;
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
}
