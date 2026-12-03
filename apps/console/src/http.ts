import type { IncomingMessage, ServerResponse } from 'node:http';
import { newEvent } from '@perennis/protocol';
import type { JsonValue } from '@perennis/protocol';
import type { Storage } from '@perennis/storage';
import { disclose } from './disclosure.ts';

export const securityHeaders = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
    "img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function readJson(request: IncomingMessage, maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
  if (!/^application\/json\b/i.test(request.headers['content-type'] ?? '')) throw new HttpError(415, '需要 JSON 请求体');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new HttpError(413, '请求体过大');
    chunks.push(chunk as Buffer);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    throw new HttpError(400, '无效的 JSON 请求体');
  }
}

export function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { ...securityHeaders, 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(disclose(value)));
}

export function requireConfirmation(body: Record<string, unknown>): void {
  if (body.confirmed !== true) throw new HttpError(409, '请先确认此操作的后果');
}

export function consoleAction(storage: Storage, now: number, action: string, instance: string | null, parameters: JsonValue = {}) {
  storage.append(newEvent('app.console.action', 'console', now, { role: 'operator', action, instance, parameters }));
}
