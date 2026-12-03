// 测试用 stdio 假 MCP 服务器（官方 server SDK 的低层 Server）。
//   用法：node fake-server.ts <config.json>
//   配置在启动时读一次：测试在两次连接之间改配置文件，就等于服务器改了工具定义。
//   服务器侧计数：每收到一次 tools/call（包括未知工具），先同步往 log 追加一行 JSON，再处理。
import { appendFileSync, readFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

export type FakeBehavior = 'echo' | 'slow' | 'hang' | 'crash' | 'error';

export interface FakeTool {
  name: string;
  description?: string;
  inputSchema: { type: 'object'; [key: string]: unknown };
  annotations?: Record<string, unknown>;
  /** 缺省 echo：把参数原样放进结果。slow 等 delayMs 后 echo；hang 永不返回；crash 记一行后 SIGKILL 自身；error 返回 isError */
  behavior?: FakeBehavior;
  delayMs?: number;
}

export interface FakeConfig {
  /** 调用日志（JSON Lines）：{ event: 'start', pid } 与 { event: 'call', pid, name, args, meta } */
  log: string;
  tools: FakeTool[];
}

export interface FakeLogLine {
  event: 'start' | 'call';
  pid: number;
  name?: string;
  args?: unknown;
  meta?: Record<string, unknown>;
}

const config = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as FakeConfig;
const log = (line: FakeLogLine) => appendFileSync(config.log, `${JSON.stringify(line)}\n`);

const server = new Server({ name: 'perennis-fake', version: '1.0.0' }, { capabilities: { tools: {} } });

server.setRequestHandler('tools/list', () => ({
  tools: config.tools.map(({ name, description, inputSchema, annotations }) => ({
    name, inputSchema, ...(description === undefined ? {} : { description }), ...(annotations === undefined ? {} : { annotations }),
  })) as never,
}));

server.setRequestHandler('tools/call', async (request) => {
  const { name, arguments: args = {}, _meta } = request.params;
  log({ event: 'call', pid: process.pid, name, args, ...(_meta === undefined ? {} : { meta: _meta as Record<string, unknown> }) });
  const tool = config.tools.find((item) => item.name === name);
  if (!tool) throw new Error(`Unknown tool ${name}`);
  const echo = { content: [{ type: 'text' as const, text: JSON.stringify(args) }], structuredContent: { tool: name, args } };
  switch (tool.behavior ?? 'echo') {
    case 'slow':
      await new Promise((resolve) => setTimeout(resolve, tool.delayMs ?? 500));
      return echo;
    case 'hang':
      return new Promise<never>(() => undefined);
    case 'crash':
      process.kill(process.pid, 'SIGKILL');
      return new Promise<never>(() => undefined);
    case 'error':
      return { content: [{ type: 'text' as const, text: `tool ${name} failed` }], isError: true };
    default:
      return echo;
  }
});

await server.connect(new StdioServerTransport());
log({ event: 'start', pid: process.pid });
