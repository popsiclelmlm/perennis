// @perennis/mcp：把 stdio MCP 服务器的工具映射为受 @perennis/sdk 治理的工具
export type * from './types.ts';
export { callIdMeta, connectMcp, idempotencyKeyMeta, McpCallError } from './bridge.ts';
