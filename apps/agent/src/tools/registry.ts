import { z, ZodError } from 'zod';
import { toolError } from './errors.ts';
import type { ToolInfo } from '@perennis/agent';
import type { JsonValue } from '@perennis/protocol';
import type { AgentHost, JsonSchemaObject, ToolDefinition } from '@perennis/sdk';

export class ToolRegistry {
  readonly tools: ToolInfo[] = [];
  private readonly host: AgentHost;

  private readonly privacy?: { contains(value: unknown): boolean; redact(value: JsonValue): JsonValue };

  constructor(host: AgentHost, privacy?: ToolRegistry['privacy']) {
    this.host = host;
    this.privacy = privacy;
  }

  add<A, R extends JsonValue>(tool: ToolDefinition<A, R>) {
    const privacy = this.privacy;
    this.host.registerTool<A, JsonValue>(privacy ? {
      ...tool,
      validateArguments(args) {
        return privacy.contains(args) ? 'Use a credential reference' : tool.validateArguments?.(args);
      },
      async execute(args, ctx) {
        const result = await tool.execute(args, ctx);
        return { ...result, value: privacy.redact(result.value),
          ...(result.auditResult === undefined ? {} : { auditResult: privacy.redact(result.auditResult) }) };
      },
    } : tool);
    this.tools.push(tool);
  }
}

/** zod 校验失败转成带字段路径的错误码（invalid_arguments.<字段>），模型能看到是哪个字段不对 */
function argumentError(error: unknown): unknown {
  if (!(error instanceof ZodError)) return error;
  const path = (error.issues[0]?.path ?? []).map(String).join('.').toLowerCase().replace(/[^a-z0-9_.-]+/g, '_');
  return toolError(path ? `invalid_arguments.${path}`.slice(0, 64) : 'invalid_arguments', error.issues[0]?.message ?? 'Invalid arguments');
}

export function defineTool<A, R extends JsonValue>(name: string, tool: Omit<ToolDefinition<A, R>, 'name'>): ToolDefinition<A, R> {
  return {
    name, ...tool,
    async execute(args, ctx) {
      try {
        return await tool.execute(args, ctx);
      } catch (error) {
        // JSON.parse 失败（例如 probe.check 不是合法 JSON）同样给出可读的错误码
        if (error instanceof SyntaxError) throw toolError('invalid_json', 'A JSON string argument is not valid JSON');
        throw argumentError(error);
      }
    },
  };
}

export function parameters(properties: Record<string, JsonValue>, required: string[] = Object.keys(properties)) {
  return { type: 'object' as const, properties, required, additionalProperties: false };
}

/** 公开参数从实际校验器生成；UUID 的正则已覆盖其格式约束。 */
export function zodParameters(schema: z.ZodObject): JsonSchemaObject {
  const { $schema: _dialect, ...result } = z.toJSONSchema(schema, {
    io: 'input',
    override: ({ jsonSchema }) => { if (jsonSchema.format === 'uuid' && jsonSchema.pattern) delete jsonSchema.format; },
  });
  return result as JsonSchemaObject;
}
