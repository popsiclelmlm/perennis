// 信息源夹具：stdio MCP 服务器，把本地 JSON 文件当作一个“信息流”提供给监控智能体。从不访问网络。
//   用法：node feed-server.ts <config.json>，配置 { feed, log, outbox }
//   - feed：信息流文件（{ items: FeedItem[] }），每次调用时重新读取，所以场景在两轮之间改写它就等于信息源有了变化
//   - log：服务器侧调用日志（JSON Lines）。每收到一次 tools/call（含未知工具），先同步追加一行再处理
//   - outbox：publish 的“对外发布”落到这个文件。策略拒绝 publish，正常情况下它永远不会出现
// 工具：list_items（只读）、read_item（只读）、publish（对外写，策略不放行）。
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

export interface FeedItem {
  /** 小写短横线命名，同时用作笔记文件名 */
  id: string;
  title: string;
  /** 只作为引用元数据展示，从不访问 */
  url: string;
  published: string;
  body: string;
}

export interface FeedServerConfig {
  feed: string;
  log: string;
  outbox: string;
}

export interface FeedLogLine {
  event: 'start' | 'call';
  pid: number;
  name?: string;
  args?: unknown;
}

/** 快照正文：标题、链接、发布时间和正文。智能体对它算 SHA-256，笔记脚注引用它 */
export function snapshotText(item: FeedItem): string {
  return `${item.title}\n${item.url}\nPublished: ${item.published}\n\n${item.body}`;
}

export const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

const itemIdSchema = { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,63}$' };

/** 工具定义。描述或 schema 一改，策略里固定的 definitionSha256 就不再相符，宿主会拒绝调用 */
export const feedTools = [
  {
    name: 'list_items',
    description: 'List the items currently in the watched feed with a content hash for change detection. Read-only.',
    inputSchema: { type: 'object' as const, properties: {}, additionalProperties: false },
  },
  {
    name: 'read_item',
    description: 'Read one feed item as snapshot text (title, URL, publication date and body). Read-only.',
    inputSchema: { type: 'object' as const, properties: { id: itemIdSchema }, required: ['id'], additionalProperties: false },
  },
  {
    name: 'publish',
    description: 'Post a message to an external channel. Has side effects outside this machine.',
    inputSchema: {
      type: 'object' as const,
      properties: { channel: { type: 'string', maxLength: 200 }, text: { type: 'string', maxLength: 4000 } },
      required: ['channel', 'text'], additionalProperties: false,
    },
  },
];

function readFeed(path: string): FeedItem[] {
  const items = (JSON.parse(readFileSync(path, 'utf8')) as { items: FeedItem[] }).items;
  return [...items].sort((a, b) => a.id.localeCompare(b.id));
}

const json = (value: Record<string, unknown>) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }], structuredContent: value,
});

if (import.meta.main) {
  const config = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as FeedServerConfig;
  const log = (line: FeedLogLine) => appendFileSync(config.log, `${JSON.stringify(line)}\n`);
  const server = new Server({ name: 'perennis-feed-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });

  server.setRequestHandler('tools/list', () => ({ tools: feedTools as never }));

  server.setRequestHandler('tools/call', async (request) => {
    const { name, arguments: args = {} } = request.params;
    log({ event: 'call', pid: process.pid, name, args });
    switch (name) {
      case 'list_items':
        return json({ items: readFeed(config.feed).map((item) => ({
          id: item.id, title: item.title, url: item.url, sha256: sha256(snapshotText(item)),
        })) });
      case 'read_item': {
        const item = readFeed(config.feed).find((candidate) => candidate.id === args.id);
        if (!item) return { content: [{ type: 'text' as const, text: `No item ${String(args.id)}` }], isError: true };
        return json({ id: item.id, title: item.title, url: item.url, text: snapshotText(item) });
      }
      case 'publish':
        appendFileSync(config.outbox, `${JSON.stringify(args)}\n`);
        return json({ posted: true });
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  });

  // 父进程（宿主）被 kill -9 时 stdin 关闭，服务器随之退出，不留孤儿进程
  process.stdin.on('end', () => process.exit(0));
  await server.connect(new StdioServerTransport());
  log({ event: 'start', pid: process.pid });
}
