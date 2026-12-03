import { newEvent } from '@perennis/protocol';
import type { Storage } from '@perennis/storage';
import { hasLiveSession } from '@perennis/storage';
import type { FeedSource } from './policy-file.ts';
import type { RuntimeSensor } from './runtime.ts';
import { recordFeedItem } from './snapshots.ts';

export interface ParsedFeedItem {
  /** guid / id；缺失时用链接或标题代替，用于去重 */
  key: string;
  title: string;
  url: string;
  /** 发布或更新时间（毫秒）；无法解析时为 undefined */
  publishedAt?: number;
  /** 去掉 HTML 后的正文或摘要 */
  text: string;
}

const maxFeedBytes = 2 * 1024 * 1024;
const maxItemChars = 16 * 1024;
const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name: string) => {
    if (name[0] === '#') {
      const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return entities[name.toLowerCase()] ?? match;
  });
}

/** XML 文本节点：展开 CDATA、解码实体 */
function xmlText(raw: string): string {
  const parts: string[] = [];
  let rest = raw;
  for (;;) {
    const start = rest.indexOf('<![CDATA[');
    if (start < 0) {
      parts.push(decodeEntities(rest));
      break;
    }
    parts.push(decodeEntities(rest.slice(0, start)));
    const end = rest.indexOf(']]>', start);
    parts.push(rest.slice(start + 9, end < 0 ? undefined : end));
    if (end < 0) break;
    rest = rest.slice(end + 3);
  }
  return parts.join('');
}

/** HTML 摘要转纯文本：去掉脚本样式与标签，保留段落换行 */
export function htmlToText(html: string): string {
  return decodeEntities(html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6])\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[ \t\f\v\r]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function element(block: string, names: string[]): { text: string; attributes: string } | undefined {
  for (const name of names) {
    const escaped = name.replace(':', '\\:');
    const match = new RegExp(`<${escaped}(\\s[^>]*)?(?:/>|>([\\s\\S]*?)</${escaped}>)`, 'i').exec(block);
    if (match) return { text: xmlText(match[2] ?? ''), attributes: match[1] ?? '' };
  }
  return undefined;
}

function attribute(attributes: string, name: string): string | undefined {
  const match = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(attributes);
  return match ? decodeEntities(match[2] ?? match[3] ?? '') : undefined;
}

function atomLink(block: string): string | undefined {
  const links = [...block.matchAll(/<link(\s[^>]*)\/?>/gi)].map((match) => match[1]);
  const alternate = links.find((attributes) => (attribute(attributes, 'rel') ?? 'alternate') === 'alternate');
  return alternate === undefined ? undefined : attribute(alternate, 'href');
}

/**
 * 从 RSS 2.0 或 Atom 文档中提取条目。只提取文本，不解析 DTD、不展开外部实体。
 * 这是有意保持简单的提取器，不是通用 XML 解析器；无法识别的条目被跳过。
 */
export function parseFeed(xml: string, base?: string): ParsedFeedItem[] {
  const body = xml.replace(/<!--[\s\S]*?-->/g, '').replace(/<!DOCTYPE[\s\S]*?>/gi, '');
  const blocks = [...body.matchAll(/<(item|entry)(\s[^>]*)?>([\s\S]*?)<\/\1>/gi)];
  const items: ParsedFeedItem[] = [];
  for (const [, , , block] of blocks) {
    const title = htmlToText(element(block, ['title'])?.text ?? '').replace(/\s+/g, ' ').slice(0, 300);
    const linkElement = element(block, ['link']);
    let url = atomLink(block) ?? linkElement?.text.trim() ?? '';
    try {
      url = url ? new URL(url, base).href : '';
    } catch {
      url = '';
    }
    const content = element(block, ['content:encoded', 'content', 'description', 'summary'])?.text ?? '';
    const text = htmlToText(content).slice(0, maxItemChars);
    const dateText = element(block, ['pubDate', 'published', 'updated', 'dc:date'])?.text.trim();
    const parsedDate = dateText ? Date.parse(dateText) : NaN;
    const key = (element(block, ['guid', 'id'])?.text.trim() || url || title).slice(0, 500);
    if (!title && !text) continue;
    if (!url || !/^https?:/.test(url)) continue;
    items.push({ key, title: title || url, url, text, ...(Number.isFinite(parsedDate) ? { publishedAt: parsedDate } : {}) });
  }
  return items;
}

/** 快照正文：标题 + 纯文本摘要，信息源条目的引用都以它为准 */
export function feedSnapshot(item: ParsedFeedItem): string {
  return item.text ? `${item.title}\n\n${item.text}` : item.title;
}

/** 按白名单抓取一个信息源，限制大小与时长；只接受 http(s) 最终地址 */
export async function fetchFeed(feed: FeedSource, signal?: AbortSignal, transport: typeof fetch = globalThis.fetch) {
  const response = await transport(feed.url, {
    redirect: 'follow',
    signal: AbortSignal.any([AbortSignal.timeout(20_000), ...(signal ? [signal] : [])]),
    headers: { Accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8', 'User-Agent': 'perennis-feed-sensor' },
  });
  if (!response.ok) throw new Error(`Feed ${feed.id} returned HTTP ${response.status}`);
  const finalUrl = new URL(response.url || feed.url);
  if (finalUrl.protocol !== 'https:' && finalUrl.protocol !== 'http:') throw new Error(`Feed ${feed.id} redirected to a non-HTTP URL`);
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > maxFeedBytes) throw new Error(`Feed ${feed.id} is larger than ${maxFeedBytes} bytes`);
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > maxFeedBytes) throw new Error(`Feed ${feed.id} is larger than ${maxFeedBytes} bytes`);
  return parseFeed(new TextDecoder('utf-8').decode(buffer), finalUrl.href);
}

/**
 * 真实运行用的信息源感知器：按策略文件中的白名单轮询。
 * 与文件感知器一致，第一次成功抓取只建立基线（记为已见），之后的新条目才成为观察。
 */
export function feedSensor(feeds: readonly FeedSource[], transport?: typeof fetch): RuntimeSensor {
  return {
    id: 'feeds',
    async run({ storage, clock, sessionId, signal }) {
      if (!feeds.length) return;
      const nextAt = new Map(feeds.map((feed) => [feed.id, clock.now()]));
      while (!signal.aborted) {
        for (const feed of feeds) {
          if (signal.aborted || clock.now() < nextAt.get(feed.id)!) continue;
          nextAt.set(feed.id, clock.now() + feed.pollMinutes * 60_000);
          await pollFeed(storage, feed, clock.now(), sessionId, signal, transport);
        }
        const wait = Math.max(1_000, Math.min(...nextAt.values()) - clock.now());
        try {
          await clock.sleep(wait, signal);
        } catch (error) {
          if (!signal.aborted) throw error;
        }
      }
    },
  };
}

async function pollFeed(storage: Storage, feed: FeedSource, now: number, sessionId: string, signal: AbortSignal, transport?: typeof fetch) {
  let items: ParsedFeedItem[];
  try {
    items = await fetchFeed(feed, signal, transport);
  } catch (error) {
    if (signal.aborted) return;
    storage.append(newEvent('sensor.failed', 'feed.sensor', now, {
      feed: feed.id, error: error instanceof Error ? error.message.slice(0, 300) : 'Error',
    }));
    return;
  }
  storage.transaction(() => {
    const state = storage.readRuntime();
    if (!state || state.session_id !== sessionId || state.mode !== 'running' || !hasLiveSession(state, now)) return;
    const baseline = !storage.db.prepare('SELECT 1 FROM feed_items_seen WHERE feed_id = ? LIMIT 1').get(feed.id);
    const mark = storage.db.prepare(`
      INSERT INTO feed_items_seen (feed_id, item_key, first_seen_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING
    `);
    // 订阅源通常新条目在前；按旧到新的顺序产生观察
    for (const item of [...items].reverse()) {
      if (mark.run(feed.id, item.key, now).changes !== 1 || baseline) continue;
      recordFeedItem(storage, { source: feed.id, url: item.url, title: item.title, content: feedSnapshot(item) }, now);
    }
    if (baseline) storage.append(newEvent('sensor.baseline', 'feed.sensor', now, { feed: feed.id, items: items.length }));
  });
}
