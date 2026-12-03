// MCP 故障注入子进程：宿主经适配器调用假服务器上一个永不返回的工具，服务器侧收到调用后 SIGKILL 宿主自身。
// 这样崩溃点确定落在“action.intended 已提交、MCP 调用已发出、结果未回”之间。
import { existsSync, readFileSync } from 'node:fs';
import { VirtualClock } from '../../packages/kernel/src/index.ts';
import { connectMcp } from '../../packages/mcp/src/index.ts';
import type { McpServerConfig } from '../../packages/mcp/src/index.ts';
import { createAgentHost } from '../../packages/sdk/src/index.ts';
import type { PolicyV2 } from '../../packages/sdk/src/index.ts';

export interface McpChildConfig {
  db: string;
  startAt: number;
  policy: PolicyV2;
  server: McpServerConfig;
  /** 服务器调用日志；出现一条 call 即 SIGKILL */
  log: string;
  calls: { tool: string; args: Record<string, unknown> }[];
  replayIdempotent: boolean;
}

const config = JSON.parse(process.argv[2]!) as McpChildConfig;
const bridge = await connectMcp({ servers: [config.server] });
const host = createAgentHost({
  database: config.db, identity: 'mcp', policy: config.policy, clock: new VirtualClock(config.startAt), replayIdempotent: config.replayIdempotent,
});
bridge.register(host);
await host.start();
void host.run('doomed', async (ctx) => Promise.all(config.calls.map((call) => ctx.callTool(call.tool, call.args))));
const received = () => existsSync(config.log) ? readFileSync(config.log, 'utf8').split('\n').filter((line) => line.includes('"event":"call"')).length : 0;
while (received() < config.calls.length) await new Promise((resolve) => setTimeout(resolve, 5));
process.kill(process.pid, 'SIGKILL');
