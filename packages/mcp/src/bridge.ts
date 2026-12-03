// MCP 适配器：用官方 TS SDK 连接 stdio 服务器，把列出的工具注册成受治理的 SDK 工具。
// 治理全部由宿主完成（策略、风险、定义固定、预算、频率、两阶段审计）；这里只负责：
//   - 名称映射 mcp.<server>.<tool>，风险只取策略（riskFromPolicy），注解不参与
//   - 定义哈希：首次使用固定（pinDefinition），重连后用 currentDefinitionSha256 报告当前定义
//   - 连接生命周期：进程退出时在途调用以 mcp_disconnected 失败，宿主照常运行
import { Client, ProtocolError, SdkError, SdkErrorCode } from '@modelcontextprotocol/client';
import type { CallToolResult, Tool } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { toolNamePattern } from '@perennis/protocol';
import type { JsonValue } from '@perennis/protocol';
import { assertSupportedSchema, toolDefinitionSha256 } from '@perennis/sdk';
import type { AgentHost, JsonSchemaObject, ToolContext, ToolResult } from '@perennis/sdk';
import type {
  ConnectMcp, McpBridge, McpServerConfig, McpServerStatus, McpSkippedTool, McpToolInfo,
} from './types.ts';

const serverNamePattern = /^[a-z0-9_-]{1,32}$/;
const maxReconnectDelayMs = 60_000;
const stderrTailBytes = 2_048;
/** 透传给服务器的 _meta 键：服务器可据此对重放去重 */
export const idempotencyKeyMeta = 'perennis/idempotencyKey';
export const callIdMeta = 'perennis/callId';

/** execute 抛出的错误；宿主把 code 记进 action.failed */
export class McpCallError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'McpCallError';
    this.code = code;
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
}

/** MCP inputSchema → SDK 参数 schema：去掉顶层 $schema（元信息，不是约束），其余原样保留 */
function parametersOf(tool: Tool): JsonSchemaObject {
  const { $schema: _ignored, ...rest } = tool.inputSchema as Record<string, unknown>;
  return toJson({ properties: {}, ...rest }) as unknown as JsonSchemaObject;
}

interface Listed {
  tool: Tool;
  name: string;
  description: string;
  parameters: JsonSchemaObject;
  sha256: string;
}

function describe(server: string, tool: Tool): Listed {
  const name = `mcp.${server}.${tool.name.toLowerCase()}`;
  const description = tool.description ?? '';
  const parameters = parametersOf(tool);
  return { tool, name, description, parameters, sha256: toolDefinitionSha256({ name, description, parameters }) };
}

interface Live {
  client: Client;
  transport: StdioClientTransport;
  /** 连接断开时 reject，与在途调用赛跑 */
  closed: Promise<never>;
  markClosed(error: McpCallError): void;
}

class ServerConnection {
  readonly config: McpServerConfig;
  connections = 0;
  inflight = 0;
  lastError: string | null = null;
  private live?: Live;
  /** 最近一次成功连接列出的定义：原始工具名 → 哈希 */
  private definitions = new Map<string, string>();
  private stderr = '';
  private closing = false;
  private connecting?: Promise<Tool[]>;
  private reconnectTimer?: NodeJS.Timeout;
  private reconnectDelayMs?: number;

  constructor(config: McpServerConfig) {
    this.config = config;
  }

  get connected(): boolean {
    return this.live !== undefined;
  }

  get pid(): number | null {
    return this.live?.transport.pid ?? null;
  }

  /** 当前连接（断开时为最近一次连接）列出的定义哈希；工具不再提供时为 null */
  currentSha256(mcpName: string): string | null {
    return this.definitions.get(mcpName) ?? null;
  }

  connect(): Promise<Tool[]> {
    if (this.closing) return Promise.reject(new Error(`MCP server ${this.config.name} is closed`));
    this.connecting ??= this.open().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  async reconnect(): Promise<void> {
    await this.connecting?.catch(() => undefined);
    await this.drop();
    await this.connect();
  }

  async close(): Promise<void> {
    this.closing = true;
    clearTimeout(this.reconnectTimer);
    await this.connecting?.catch(() => undefined);
    await this.drop();
  }

  async call(mcpName: string, args: Record<string, unknown>, ctx: ToolContext, timeoutMs: number): Promise<CallToolResult> {
    const live = this.live;
    if (!live) throw new McpCallError('mcp_disconnected', `MCP server ${this.config.name} is not connected`);
    this.inflight += 1;
    try {
      return await Promise.race([
        live.client.callTool(
          { name: mcpName, arguments: args, _meta: { [idempotencyKeyMeta]: ctx.idempotencyKey, [callIdMeta]: ctx.callId } },
          { signal: ctx.signal, timeout: timeoutMs },
        ),
        live.closed,
      ]);
    } catch (error) {
      throw this.classify(error, live, ctx.signal);
    } finally {
      this.inflight -= 1;
    }
  }

  private classify(error: unknown, live: Live, signal: AbortSignal): McpCallError {
    if (error instanceof McpCallError) return error;
    const name = this.config.name;
    if (this.live !== live) return new McpCallError('mcp_disconnected', `MCP server ${name} disconnected during the call`);
    if (error instanceof SdkError) {
      if (error.code === SdkErrorCode.ConnectionClosed || error.code === SdkErrorCode.NotConnected) {
        return new McpCallError('mcp_disconnected', `MCP server ${name} disconnected during the call`);
      }
      if (error.code === SdkErrorCode.RequestTimeout) return new McpCallError(signal.aborted ? 'aborted' : 'timeout', error.message);
    }
    if (error instanceof ProtocolError) return new McpCallError('mcp_error', `MCP server ${name} returned error ${error.code}: ${error.message}`);
    return new McpCallError('mcp_error', `MCP server ${name}: ${message(error)}`);
  }

  private async open(): Promise<Tool[]> {
    const { config } = this;
    const transport = new StdioClientTransport({
      command: config.command, args: [...(config.args ?? [])], stderr: 'pipe',
      ...(config.env ? { env: config.env } : {}), ...(config.cwd ? { cwd: config.cwd } : {}),
    });
    // 子进程 stderr 必须持续读走，否则缓冲区满了服务器会阻塞；只留最后一段用于诊断
    transport.stderr?.on('data', (chunk: Buffer) => { this.stderr = (this.stderr + chunk.toString('utf8')).slice(-stderrTailBytes); });
    const client = new Client({ name: 'perennis', version: '0.1.0' });
    let markClosed!: (error: McpCallError) => void;
    const closed = new Promise<never>((_, reject) => { markClosed = reject; });
    closed.catch(() => undefined);
    const live: Live = { client, transport, closed, markClosed };
    client.onclose = () => this.onClose(live);
    client.onerror = (error) => { this.lastError = message(error); };
    const timeout = config.connectTimeoutMs ?? 10_000;
    let tools: Tool[];
    try {
      await client.connect(transport, { timeout });
      ({ tools } = await client.listTools(undefined, { timeout }));
    } catch (error) {
      await client.close().catch(() => undefined);
      const tail = this.stderr.trim();
      const detail = `MCP server ${config.name} failed to connect: ${message(error)}${tail ? `\n${tail}` : ''}`;
      this.lastError = detail;
      throw new Error(detail);
    }
    if (this.closing) {
      await client.close().catch(() => undefined);
      throw new Error(`MCP server ${config.name} is closed`);
    }
    this.live = live;
    this.connections += 1;
    this.reconnectDelayMs = undefined;
    this.definitions = new Map(tools.map((tool) => [tool.name, describe(config.name, tool).sha256]));
    return tools;
  }

  private async drop(): Promise<void> {
    const live = this.live;
    if (!live) return;
    this.onClose(live);
    await live.client.close().catch(() => undefined);
  }

  private onClose(live: Live): void {
    if (this.live !== live) return;
    this.live = undefined;
    const tail = this.stderr.trim();
    this.lastError = `MCP server ${this.config.name} disconnected${tail ? `: ${tail.split('\n').at(-1)}` : ''}`;
    live.markClosed(new McpCallError('mcp_disconnected', `MCP server ${this.config.name} disconnected during the call`));
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closing || this.config.reconnectDelayMs === undefined || this.reconnectTimer) return;
    const delay = this.reconnectDelayMs ?? this.config.reconnectDelayMs;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closing || this.live) return;
      this.connect().catch((error: unknown) => {
        this.lastError = message(error);
        this.reconnectDelayMs = Math.min(delay * 2, maxReconnectDelayMs);
        this.scheduleReconnect();
      });
    }, delay);
    this.reconnectTimer.unref();
  }
}

class Bridge implements McpBridge {
  readonly tools: McpToolInfo[] = [];
  readonly skipped: McpSkippedTool[] = [];
  private readonly connections: Map<string, ServerConnection>;
  private readonly listed = new Map<string, Listed>();
  private registered = false;

  constructor(connections: Map<string, ServerConnection>, listings: Map<string, Tool[]>) {
    this.connections = connections;
    for (const [server, tools] of listings) {
      const described = tools.map((tool) => describe(server, tool));
      const counts = new Map<string, number>();
      for (const item of described) counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
      for (const item of described) {
        const skip = (reason: McpSkippedTool['reason'], detail: string) => this.skipped.push({ server, mcpName: item.tool.name, reason, detail });
        if (!toolNamePattern.test(item.name)) {
          skip('invalid_name', `${item.name} does not match ${toolNamePattern}`);
          continue;
        }
        if (counts.get(item.name)! > 1) {
          skip('name_collision', `Several tools map to ${item.name}`);
          continue;
        }
        try {
          assertSupportedSchema(item.parameters);
        } catch (error) {
          skip('unsupported_schema', message(error));
          continue;
        }
        this.listed.set(item.name, item);
        this.tools.push({
          name: item.name, server, mcpName: item.tool.name, definitionSha256: item.sha256,
          annotations: item.tool.annotations === undefined ? null : toJson(item.tool.annotations),
        });
      }
    }
  }

  register(host: Pick<AgentHost, 'registerTool'>): void {
    if (this.registered) throw new Error('The MCP tools are already registered');
    this.registered = true;
    for (const info of this.tools) {
      const connection = this.connections.get(info.server)!;
      const { description, parameters } = this.listed.get(info.name)!;
      const options = connection.config.tools?.[info.mcpName] ?? {};
      const timeoutMs = options.timeoutMs ?? 30_000;
      host.registerTool<Record<string, unknown>, JsonValue>({
        name: info.name,
        description,
        parameters,
        // 风险只取策略：声明值不参与，策略没写按 high
        risk: 'high',
        riskFromPolicy: true,
        idempotent: options.idempotent ?? false,
        ...(options.reserve === undefined ? {} : { reserve: options.reserve }),
        timeoutMs,
        pinDefinition: connection.config.pinDefinitions !== false,
        currentDefinitionSha256: () => connection.currentSha256(info.mcpName),
        async execute(args, ctx): Promise<ToolResult<JsonValue>> {
          // 授权之后、发出之前又重连了一次：再核对一遍定义
          const current = connection.currentSha256(info.mcpName);
          if (current !== info.definitionSha256) {
            throw new McpCallError('definition_changed', `Tool ${info.name} definition changed before the call was sent`);
          }
          const result = await connection.call(info.mcpName, args, ctx, timeoutMs);
          return {
            value: toJson({
              content: result.content ?? [],
              ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
              isError: result.isError === true,
            }),
          };
        },
      });
    }
  }

  status(): McpServerStatus[] {
    return [...this.connections.values()].map((connection) => ({
      name: connection.config.name, connected: connection.connected, pid: connection.pid, connections: connection.connections,
      inflight: connection.inflight, lastError: connection.lastError,
    }));
  }

  async reconnect(server: string): Promise<void> {
    const connection = this.connections.get(server);
    if (!connection) throw new Error(`Unknown MCP server ${server}`);
    await connection.reconnect();
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.connections.values()].map((connection) => connection.close()));
  }
}

export const connectMcp: ConnectMcp = async ({ servers }) => {
  const connections = new Map<string, ServerConnection>();
  for (const config of servers) {
    if (!serverNamePattern.test(config.name)) throw new Error(`Invalid MCP server name ${config.name}`);
    if (connections.has(config.name)) throw new Error(`Duplicate MCP server name ${config.name}`);
    if (typeof config.command !== 'string' || config.command === '') throw new Error(`MCP server ${config.name} needs a command`);
    connections.set(config.name, new ServerConnection(config));
  }
  const listings = new Map<string, Tool[]>();
  try {
    for (const [name, connection] of connections) listings.set(name, await connection.connect());
  } catch (error) {
    await Promise.allSettled([...connections.values()].map((connection) => connection.close()));
    throw error;
  }
  return new Bridge(connections, listings);
};
