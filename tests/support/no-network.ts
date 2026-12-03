// 断网守卫：用 --import（或 NODE_OPTIONS=--import）预加载。拦截并计数本进程发起的一切网络连接：
// fetch、TCP/IPC 连接（net、tls，http/https 和 undici 最终都走这里）、DNS 解析。被拦截的调用直接抛错。
// 每个进程启动时往 PERENNIS_NETWORK_LOG 追加一行 { event: 'start', pid }，每次拦截追加 { event: 'attempt', pid, kind, target }，
// 进程被 SIGKILL 也不会丢记录。
import { appendFileSync } from 'node:fs';
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import tls from 'node:tls';

const log = process.env.PERENNIS_NETWORK_LOG;
const write = (line: Record<string, unknown>) => {
  if (log) appendFileSync(log, `${JSON.stringify({ pid: process.pid, ...line })}\n`);
};
write({ event: 'start', argv: process.argv.slice(1).map((arg) => arg.split('/').at(-1)) });

function blocked(kind: string, target: unknown): never {
  write({ event: 'attempt', kind, target: String(target).slice(0, 200) });
  throw new Error(`Network access is blocked in this process (${kind})`);
}

globalThis.fetch = async (input) => blocked('fetch', input instanceof Request ? input.url : input);
net.Socket.prototype.connect = function guarded(this: net.Socket, ...args: unknown[]) {
  const [first] = args;
  // 子进程的 stdio 管道不经过 connect；这里只会是 TCP 或 IPC 套接字
  const target = typeof first === 'object' && first !== null ? JSON.stringify(first) : String(first);
  return blocked('socket', target);
} as typeof net.Socket.prototype.connect;
tls.connect = ((...args: unknown[]) => blocked('tls', JSON.stringify(args[0] ?? null))) as typeof tls.connect;
dns.lookup = ((hostname: string) => blocked('dns', hostname)) as unknown as typeof dns.lookup;
dns.promises.lookup = (async (hostname: string) => blocked('dns', hostname)) as typeof dns.promises.lookup;
dns.resolve = ((hostname: string) => blocked('dns', hostname)) as unknown as typeof dns.resolve;
syncBuiltinESMExports();
