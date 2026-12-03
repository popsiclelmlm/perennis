import { execFile } from 'node:child_process';
import { statfsSync } from 'node:fs';
import { promisify } from 'node:util';

const run = promisify(execFile);
export type HealthName = 'gateway' | 'quota' | 'search' | 'docker';
export type HealthChecks = Partial<Record<HealthName, () => Promise<unknown>>>;

export function loopbackProbe(origin: string | undefined, path: string) {
  if (!origin) return;
  return async () => {
    const url = new URL(path, origin);
    if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
        url.username || url.password) throw new Error('检查地址必须是无凭据的本地 HTTP 服务');
    const response = await fetch(url, { signal: AbortSignal.timeout(1500), redirect: 'error' });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  };
}

/**
 * Grok 额度：读本地网关的 /v1/magpie/quotas（结构化 JSON，毫秒级），只取 grok 的 7 天窗口剩余百分比。
 * 不调用 magpie 命令行：它启动要好几秒，输出里还带各账户的邮箱，不能显示在页面上
 */
export function magpieQuotaProbe(gateway: string | undefined) {
  if (!gateway) return undefined;
  return async () => {
    const url = new URL('/v1/magpie/quotas', gateway);
    if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
        url.username || url.password) throw new Error('检查地址必须是无凭据的本地 HTTP 服务');
    const response = await fetch(url, { signal: AbortSignal.timeout(3000), redirect: 'error' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json() as { data?: { provider?: unknown; windows?: { name?: unknown; remaining?: unknown }[] }[] };
    const window = body.data?.find((item) => item.provider === 'grok')?.windows?.find((item) => item.name === '7 days');
    if (typeof window?.remaining !== 'number') throw new Error('No Grok quota window');
    return `7 天剩余 ${window.remaining}%`;
  };
}

export function healthEnvironment(): HealthChecks {
  return {
    gateway: loopbackProbe(process.env.PERENNIS_CONSOLE_GATEWAY, '/v1/models'),
    search: loopbackProbe(process.env.PERENNIS_CONSOLE_SEARCH, '/healthz'),
    quota: process.env.PERENNIS_CONSOLE_MAGPIE === '1' ? magpieQuotaProbe(process.env.PERENNIS_CONSOLE_GATEWAY) : undefined,
    docker: process.env.PERENNIS_CONSOLE_DOCKER === '1' ? async () => {
      // 固定使用本地套接字，避免 Docker context 将探测转发到远端。
      await run('docker', ['--host', 'unix:///var/run/docker.sock', 'info', '--format', '{{.ServerVersion}}'], { timeout: 1500 });
    } : undefined,
  };
}

export async function dependencyHealth(base: string, checks: HealthChecks) {
  const disk = statfsSync(base);
  const dependencies = await Promise.all((['gateway', 'quota', 'search', 'docker'] as const).map(async (name) => {
    const check = checks[name];
    if (!check) return { name, status: 'unconfigured' };
    try {
      const value = await check();
      return { name, status: 'ok', ...(name === 'quota' && typeof value === 'string' ? { detail: value } : {}) };
    } catch {
      return { name, status: 'warning', detail: '服务无法访问或检查失败' };
    }
  }));
  return { dependencies, disk: { availableBytes: disk.bavail * disk.bsize, totalBytes: disk.blocks * disk.bsize } };
}

export function tunnelEnvironment(base: string): (() => Promise<void>) | undefined {
  const script = process.env.PERENNIS_CONSOLE_TUNNEL_SCRIPT;
  if (!script) return;
  return async () => {
    try { await run(script, [], { cwd: base, timeout: 15_000, maxBuffer: 16_384 }); }
    catch { throw new Error('隧道重建失败，请检查本机启动脚本'); }
  };
}
