// 断网钩子：用 NODE_OPTIONS="--import=<本文件 URL>?log=<日志>" 装进进程（示例会把 NODE_OPTIONS 传给 MCP 服务器进程）。
// 装上时写一行 armed；任何建立网络连接或解析域名的尝试都写一行 blocked 并抛错。
// 所有 TCP / TLS 连接最终都经过 net.Socket.prototype.connect（fetch / undici、http、https、tls 都是），
// 另外单独拦 fetch、dns，让日志能指出是哪个接口。子进程的 stdio 管道不经过 connect，不受影响。
import { appendFileSync } from 'node:fs';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { basename } from 'node:path';
import tls from 'node:tls';

const log = new URL(import.meta.url).searchParams.get('log');
if (!log) throw new Error('no-network guard needs ?log=<file>');

const write = (line: Record<string, unknown>) => appendFileSync(log, `${JSON.stringify({ pid: process.pid, ...line })}\n`);
write({ event: 'armed', script: basename(process.argv[1] ?? '') });

const blocked = (api: string): Error => {
  write({ event: 'blocked', api });
  return new Error(`Network access blocked by the test guard (${api})`);
};

net.Socket.prototype.connect = function connect() {
  throw blocked('net.Socket.connect');
} as never;
net.connect = net.createConnection = (() => { throw blocked('net.connect'); }) as never;
tls.connect = (() => { throw blocked('tls.connect'); }) as never;
http.request = http.get = (() => { throw blocked('http.request'); }) as never;
https.request = https.get = (() => { throw blocked('https.request'); }) as never;
dns.lookup = (() => { throw blocked('dns.lookup'); }) as never;
dns.resolve = (() => { throw blocked('dns.resolve'); }) as never;
dns.promises.lookup = (async () => { throw blocked('dns.promises.lookup'); }) as never;
dns.promises.resolve = (async () => { throw blocked('dns.promises.resolve'); }) as never;
globalThis.fetch = (async () => { throw blocked('fetch'); }) as never;
syncBuiltinESMExports();
