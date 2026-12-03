import type { JsonValue } from '@perennis/protocol';
import type { Storage } from '@perennis/storage';

/**
 * 能力注册表：每个对外可调用的行动能力声明风险等级、写入范围、参数 schema 与调用频率上限。
 * 频率上限按虚拟时钟的滑动一小时计算，成功与失败的调用都计入（被拒的写入同样消耗算力）。
 */
export interface CapabilityDeclaration {
  name: string;
  /** goal：可作为目标能力并产生完成证据；support：服务于目标的辅助读取；query：不依赖目标的检索 */
  kind: 'goal' | 'support' | 'query';
  /** read：只读；low：只写受校验的工作区路径且可追加；medium：可整体改写工作区文件 */
  risk: 'read' | 'low' | 'medium';
  /** 允许写入的工作区前缀；只读能力为空 */
  writes?: 'notes/';
  /** 调用参数的 JSON Schema（不含多目标时按需追加的 observationId） */
  parameters: ObjectSchema;
  maxPerHour: number;
}

/** 对象参数 schema：properties 与 required 单独成型，便于按需追加 observationId */
export interface ObjectSchema {
  [key: string]: JsonValue;
  type: 'object';
  properties: { [key: string]: JsonValue };
  required: string[];
  additionalProperties: false;
}

const notePath = { type: 'string', pattern: '^notes/[a-z0-9][a-z0-9-]{0,63}\\.md$' };
const byObservation: ObjectSchema = {
  type: 'object', properties: { observationId: { type: 'string' } }, required: ['observationId'], additionalProperties: false,
};

export const capabilityRegistry = {
  read_runtime_status: {
    name: 'read_runtime_status', kind: 'goal', risk: 'read', maxPerHour: 120,
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
  read_observed_file: { name: 'read_observed_file', kind: 'goal', risk: 'read', maxPerHour: 120, parameters: byObservation },
  read_source_snapshot: { name: 'read_source_snapshot', kind: 'support', risk: 'read', maxPerHour: 240, parameters: byObservation },
  search_notes: {
    name: 'search_notes', kind: 'query', risk: 'read', maxPerHour: 240,
    parameters: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 200 } },
      required: ['query'], additionalProperties: false },
  },
  read_note: {
    name: 'read_note', kind: 'query', risk: 'read', maxPerHour: 240,
    parameters: { type: 'object', properties: { path: notePath }, required: ['path'], additionalProperties: false },
  },
  write_note: {
    name: 'write_note', kind: 'goal', risk: 'medium', writes: 'notes/', maxPerHour: 60,
    parameters: {
      type: 'object',
      properties: { path: notePath, content: { type: 'string', minLength: 1, maxLength: 32_768 } },
      required: ['path', 'content'], additionalProperties: false,
    },
  },
  update_note: {
    name: 'update_note', kind: 'goal', risk: 'low', writes: 'notes/', maxPerHour: 60,
    parameters: {
      type: 'object',
      properties: {
        path: notePath,
        claims: {
          type: 'array', minItems: 1, maxItems: 5,
          items: {
            type: 'object',
            properties: {
              text: { type: 'string', minLength: 1, maxLength: 500 },
              quote: { type: 'string', minLength: 20, maxLength: 300 },
            },
            required: ['text', 'quote'], additionalProperties: false,
          },
        },
      },
      required: ['path', 'claims'], additionalProperties: false,
    },
  },
} satisfies Record<string, CapabilityDeclaration>;

export type RegisteredCapability = keyof typeof capabilityRegistry;

export function isRegisteredCapability(name: string): name is RegisteredCapability {
  return Object.hasOwn(capabilityRegistry, name);
}

/** 检查频率上限；超限时返回拒绝原因 */
export function rateLimitDenial(storage: Storage, name: string, now: number): string | undefined {
  if (!isRegisteredCapability(name)) return undefined;
  const { maxPerHour } = capabilityRegistry[name];
  // 事件按 seq 追加、时间单调，从最新的事件往回扫到窗口起点即可，不必扫全表
  const rows = storage.db.prepare(`
    SELECT type, timestamp, json_extract(payload, '$.tool') AS tool FROM events ORDER BY seq DESC
  `).iterate() as Iterable<{ type: string; timestamp: number; tool: unknown }>;
  let used = 0;
  for (const row of rows) {
    if (row.timestamp <= now - 3_600_000) break;
    if ((row.type === 'action.completed' || row.type === 'action.failed') && row.tool === name) used += 1;
    if (used >= maxPerHour) return `Rate limit reached for ${name} (${maxPerHour} per hour)`;
  }
  return undefined;
}
