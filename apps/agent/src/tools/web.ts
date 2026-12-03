import { createHash } from 'node:crypto';
import { toolError } from './errors.ts';
import type { JsonValue } from '@perennis/protocol';
import { maxTextBytes } from './files.ts';
import { defineTool, parameters } from './registry.ts';
import type { ToolRegistry } from './registry.ts';

export type SearchHit = { title: string; url: string; snippet: string };
export type SearchProvider = (query: string, signal: AbortSignal) => Promise<SearchHit[]>;
export type SearchConfig = { provider: 'searxng' | 'brave'; endpoint: string; credentialEnv?: string };

export function publicUrl(raw: string): URL {
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        [...url.searchParams.keys()].some((key) => /key|token|secret|pass|session|auth|credential|cookie|email/i.test(key))) throw new Error();
    url.hash = '';
    return url;
  } catch { throw toolError('invalid_url', 'Expected an HTTP URL without credentials'); }
}

const plain = (text: string) => text.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
  .replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim();

export function webSearch(config: SearchConfig, transport: typeof fetch, env: NodeJS.ProcessEnv = process.env): SearchProvider {
  const base = publicUrl(config.endpoint);
  return async (query, signal) => {
    const url = new URL(base);
    url.searchParams.set('q', query);
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (config.provider === 'searxng') url.searchParams.set('format', 'json');
    else {
      const credential = env[config.credentialEnv ?? 'BRAVE_SEARCH_KEY'];
      if (!credential) throw toolError('search_unavailable', 'Search credential is unavailable');
      headers['X-Subscription-Token'] = credential;
    }
    const response = await transport(url, { headers, signal, redirect: 'error' }).catch((error: unknown) => {
      if (signal.aborted) throw error;
      throw toolError('search_unavailable', 'The search provider cannot be reached');
    });
    if (!response.ok) throw toolError(`search_http_${response.status}`, 'Search provider returned an error');
    const { text } = await bodyText(response, 512 * 1024);
    const value = JSON.parse(text) as { results?: unknown[]; web?: { results?: unknown[] } };
    const entries = config.provider === 'searxng' ? value.results : value.web?.results;
    if (!Array.isArray(entries)) throw toolError('search_invalid', 'Search provider returned invalid results');
    return entries.slice(0, 20).flatMap((entry) => {
      if (!entry || typeof entry !== 'object') return [];
      const { title, url: raw, content, description } = entry as Record<string, unknown>;
      if (typeof raw !== 'string' || typeof title !== 'string') return [];
      try {
        return [{ url: publicUrl(raw).href, title: plain(title).slice(0, 300), snippet: plain(String(content ?? description ?? '')).slice(0, 500) }];
      } catch { return []; }
    });
  };
}

export async function bodyText(response: Response, retainBytes: number) {
  const hash = createHash('sha256');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        hash.update(next.value);
        const remaining = retainBytes - bytes;
        if (remaining > 0) chunks.push(next.value.subarray(0, remaining));
        bytes += next.value.length;
        if (bytes > 4 * 1024 * 1024) throw toolError('too_large', 'Response exceeded the transfer limit');
      }
    } finally { await reader.cancel(); }
  }
  return { text: new TextDecoder().decode(Buffer.concat(chunks)), sha256: hash.digest('hex'), truncated: bytes > retainBytes };
}

export function fetchPage(transport: typeof fetch, remember: (hash: string, text: string) => void) {
  return async ({ url: raw }: { url: string }, signal: AbortSignal) => {
    // 手动跟随重定向（最多 5 跳），每一跳都重新检查 URL，避免被重定向到带凭据的地址
    let url = publicUrl(raw).href;
    let response: Response | undefined;
    for (let hop = 0; ; hop += 1) {
      response = await transport(url, { method: 'GET', signal, redirect: 'manual' }).catch((error: unknown) => {
        if (signal.aborted) throw error;
        throw toolError('network_error', 'The page cannot be reached');
      });
      const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
      if (!location) break;
      if (hop >= 5) throw toolError('too_many_redirects', 'The page redirects too many times');
      await response.body?.cancel();
      url = publicUrl(new URL(location, url).href).href;
    }
    if (!response.ok) throw toolError(`http_${response.status}`, 'The page returned an HTTP error');
    const result = await bodyText(response, maxTextBytes);
    const text = Buffer.from(plain(result.text)).subarray(0, maxTextBytes).toString('utf8').replace(/\uFFFD$/, '');
    remember(result.sha256, text);
    const auditResult = { url, sha256: result.sha256, truncated: result.truncated };
    return { value: { ...auditResult, text }, auditResult };
  };
}

export function registerWeb(registry: ToolRegistry, search: SearchProvider, page: ReturnType<typeof fetchPage>) {
  registry.add(defineTool('web.search', {
    description: 'Search for public information.',
    parameters: parameters({ query: { type: 'string', minLength: 1, maxLength: 300 } }), risk: 'read', idempotent: true,
    async execute({ query }: { query: string }, { signal }) { return { value: { items: await search(query, signal) } }; },
  }));
  registry.add(defineTool('web.fetch', {
    description: 'Read a public web page as plain text.',
    parameters: parameters({ url: { type: 'string', maxLength: 2048 } }), risk: 'read', idempotent: true,
    async execute(args: { url: string }, { signal }): Promise<{ value: JsonValue; auditResult: JsonValue }> { return page(args, signal); },
  }));
}
