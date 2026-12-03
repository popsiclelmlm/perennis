// @perennis/mcp 公共接口：把 stdio MCP 服务器的工具映射为受 @perennis/sdk 治理的工具 mcp.<server>.<tool>
import type { JsonValue, ResourceAmounts } from '@perennis/protocol';
import type { AgentHost } from '@perennis/sdk';

/** 单个 MCP 工具的治理参数。注解（readOnlyHint、idempotentHint 等）一律不参与，只认这里和策略文件 */
export interface McpToolOptions {
  /** 崩溃后能否重放（配合 HostOptions.replayIdempotent），缺省 false */
  idempotent?: boolean;
  /** 每次调用预留量，缺省 { units: 1 }；策略 reserve 给出时逐维取较大值 */
  reserve?: ResourceAmounts;
  /** 缺省 30_000 */
  timeoutMs?: number;
}

export interface McpServerConfig {
  /** /^[a-z0-9_-]{1,32}$/，工具名前缀 mcp.<name>. */
  name: string;
  command: string;
  args?: readonly string[];
  /** 子进程环境：官方 SDK 的安全默认集（HOME、PATH 等）再叠加这里的变量 */
  env?: Record<string, string>;
  cwd?: string;
  /** 键是 MCP 服务器上的原始工具名 */
  tools?: Record<string, McpToolOptions>;
  /** 首次使用固定工具定义哈希（见 ToolDefinition.pinDefinition），缺省 true */
  pinDefinitions?: boolean;
  /** 建立连接、列出工具的超时，缺省 10_000 */
  connectTimeoutMs?: number;
  /** 进程退出后自动重连的初始延迟（失败时翻倍，最长 60 秒）；缺省不自动重连，需调用 reconnect() */
  reconnectDelayMs?: number;
}

export interface McpConnectOptions {
  servers: readonly McpServerConfig[];
}

export interface McpToolInfo {
  /** mcp.<server>.<tool>（工具名转小写） */
  name: string;
  server: string;
  /** 服务器上的原始工具名 */
  mcpName: string;
  /** 与 SDK 的 toolDefinitionSha256 一致，可直接写进策略的 definitionSha256 */
  definitionSha256: string;
  /** 只记录，不参与授权 */
  annotations: JsonValue | null;
}

export interface McpSkippedTool {
  server: string;
  mcpName: string;
  reason: 'invalid_name' | 'name_collision' | 'unsupported_schema';
  detail: string;
}

export interface McpServerStatus {
  name: string;
  connected: boolean;
  pid: number | null;
  /** 成功建立过的连接次数（含首次） */
  connections: number;
  inflight: number;
  lastError: string | null;
}

export interface McpBridge {
  /** 首次连接列出、可以注册的工具 */
  readonly tools: readonly McpToolInfo[];
  /** 名称或参数 schema 不合要求、不会注册的工具（调用时按未注册拒绝） */
  readonly skipped: readonly McpSkippedTool[];
  /** 把 tools 注册到宿主；必须在 host.start() 之前，只能调用一次 */
  register(host: Pick<AgentHost, 'registerTool'>): void;
  status(): McpServerStatus[];
  /** 重新启动服务器进程并重新列出工具；定义变了的工具此后一律拒绝 definition_changed */
  reconnect(server: string): Promise<void>;
  /** 关闭全部连接，在途调用记 action.failed(mcp_disconnected)。应在 host.close() 之后调用 */
  close(): Promise<void>;
}

export type ConnectMcp = (options: McpConnectOptions) => Promise<McpBridge>;
