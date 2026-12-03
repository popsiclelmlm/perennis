import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export const root = fileURLToPath(new URL('../../..', import.meta.url));
const envName = z.string().regex(/^[A-Z_][A-Z0-9_]*$/);
const configSchema = z.strictObject({
  identity: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), database: z.string(), workspace: z.string(),
  sandbox: z.enum(['docker', 'host', 'fake']),
  model: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('mock') }),
    z.strictObject({ mode: z.literal('gateway'), endpoint: z.string(), modelId: z.string(), profileModule: z.string(),
      credentialEnv: envName.optional(), timeoutMs: z.int().min(1_000).max(3_600_000).optional() }),
    z.strictObject({ mode: z.literal('cassette'), directory: z.string(), modelId: z.string(), endpoint: z.string() }),
  ]),
  idleBackoff: z.strictObject({
    enabled: z.boolean().optional(), afterEpisodes: z.int().positive().optional(),
    maxIntervalMs: z.int().min(1).max(2_147_483_647).optional(),
  }).optional(),
  intervalMs: z.int().min(1).max(2_147_483_647), strategyPauseEpisodes: z.int().positive(),
  episodeMaxMs: z.int().min(1).max(2_147_483_647), network: z.enum(['fake', 'configured']),
  selfDirectory: z.string().min(1).optional(),
  /** 策略文件目录（相对仓库根目录），缺省 config/agent；真实运行可指向仓库外、预算更宽的一份 <stage>.policy.json */
  policyDirectory: z.string().min(1).optional(),
  /** 每次推理的模型限额，逐项覆盖 SDK 默认值（单次输入 16K、每次推理最多 3 次调用，是给短任务定的） */
  modelLimits: z.strictObject({
    maxInputTokens: z.int().positive().optional(), maxOutputTokens: z.int().positive().optional(),
    totalInputTokens: z.int().positive().optional(), totalOutputTokens: z.int().positive().optional(),
    maxCalls: z.int().positive().optional(),
  }).optional(),
  dockerImage: z.string().min(1).optional(),
  browser: z.strictObject({ command: z.string().min(1), args: z.array(z.string()).optional() }).optional(),
  messages: z.record(z.string(), z.strictObject({ endpoint: z.string(), credentialRef: z.string().optional() })).optional(),
  credentialOrigins: z.record(z.string(), z.string()).optional(),
  approvalTimeoutMs: z.int().min(1).max(2_147_483_647).optional(),
  approvalWebhookEnv: envName.optional(),
  search: z.strictObject({ provider: z.enum(['searxng', 'brave']), endpoint: z.string(), credentialEnv: envName.optional() }),
});
export type AgentConfig = z.infer<typeof configSchema>;
export type Stage = 's1' | 's2' | 's3';

export function validateConfig(value: unknown): AgentConfig {
  return configSchema.parse(value);
}

export function readConfig(file = join(root, 'config/agent/agent.json')): AgentConfig {
  return validateConfig(JSON.parse(readFileSync(file, 'utf8')));
}
