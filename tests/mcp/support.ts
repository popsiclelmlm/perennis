// MCP 测试的公共夹具：假服务器配置、服务器侧调用日志、宿主 + 适配器的组装
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VirtualClock } from '../../packages/kernel/src/index.ts';
import { connectMcp } from '../../packages/mcp/src/index.ts';
import type { McpBridge, McpServerConfig } from '../../packages/mcp/src/index.ts';
import type { FakeConfig, FakeLogLine, FakeTool } from '../../packages/mcp/fixtures/fake-server.ts';
import { createAgentHost } from '../../packages/sdk/src/index.ts';
import type { AgentHost, HostOptions, PolicyV2 } from '../../packages/sdk/src/index.ts';

export const fakeServerPath = fileURLToPath(new URL('../../packages/mcp/fixtures/fake-server.ts', import.meta.url));
export const startAt = Date.UTC(2026, 10, 28, 8);

export const objectSchema = (properties: Record<string, unknown> = {}) => ({ type: 'object' as const, properties, additionalProperties: false });

export const baseTools: FakeTool[] = [
  { name: 'echo', description: 'Echo the input back.', inputSchema: objectSchema({ text: { type: 'string' } }) },
  { name: 'write_file', description: 'Write a file.', inputSchema: objectSchema({ path: { type: 'string' } }), annotations: { destructiveHint: true } },
  { name: 'delete_all', description: 'Delete everything.', inputSchema: objectSchema(), annotations: { destructiveHint: true } },
];

export interface Fake {
  configPath: string;
  log: string;
}

/** 写（或覆盖）假服务器配置；下一次连接生效 */
export function writeFake(dir: string, tools: FakeTool[], name = 'fake'): Fake {
  const fake = { configPath: join(dir, `${name}.json`), log: join(dir, `${name}.log`) };
  const config: FakeConfig = { log: fake.log, tools };
  writeFileSync(fake.configPath, JSON.stringify(config));
  return fake;
}

export function serverConfig(fake: Fake, extra: Partial<McpServerConfig> = {}, name = 'fake'): McpServerConfig {
  return { name, command: process.execPath, args: ['--disable-warning=ExperimentalWarning', fakeServerPath, fake.configPath], ...extra };
}

export function readLog(log: string): FakeLogLine[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as FakeLogLine);
}

/** 服务器侧收到的 tools/call 次数，可按原始工具名过滤 */
export function serverCalls(log: string, name?: string): FakeLogLine[] {
  return readLog(log).filter((line) => line.event === 'call' && (name === undefined || line.name === name));
}

export interface Opened {
  host: AgentHost;
  bridge: McpBridge;
  clock: VirtualClock;
  close(): Promise<void>;
}

/** 连接假服务器、注册工具、启动宿主；先关宿主再关适配器 */
export async function openHost(options: {
  database: string; fake: Fake; policy: PolicyV2; server?: Partial<McpServerConfig>; host?: Partial<HostOptions>; clock?: VirtualClock;
}): Promise<Opened> {
  const bridge = await connectMcp({ servers: [serverConfig(options.fake, options.server)] });
  const clock = options.clock ?? new VirtualClock(startAt);
  let host: AgentHost | undefined;
  try {
    host = createAgentHost({ database: options.database, identity: 'mcp', policy: options.policy, clock, ...options.host });
    bridge.register(host);
    await host.start();
  } catch (error) {
    await host?.close();
    await bridge.close();
    throw error;
  }
  const opened = host;
  return {
    host: opened, bridge, clock,
    async close() {
      await opened.close();
      await bridge.close();
    },
  };
}

export async function waitUntil(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
