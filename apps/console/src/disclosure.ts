import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import type { JsonValue, SequencedEvent } from '@perennis/protocol';
import { Storage } from '@perennis/storage';
import { Credentials } from '../../agent/src/tools/credentials.ts';

// 凭据的引用名和环境变量名可公开，凭据值、认证头和会话标识不可公开。
const valueKey = /^(?:(?:api[-_]?|access[-_]?|refresh[-_]?|auth[-_]?|x[-_]subscription[-_]?)?(?:token)|(?:api[-_]?|access[-_]?|secret[-_]?)key|password|passphrase|secret|credential|authorization|cookie|set-cookie|session[-_]?id)$/i;
const context = new AsyncLocalStorage<{ base: string; token: string }>();

export function inDisclosureScope<T>(base: string, token: string, action: () => T): T {
  return context.run({ base, token }, action);
}

const secretEnv = /(?:^|_)(?:API_KEY|ACCESS_KEY|KEY|TOKEN|PASSWORD|SECRET|CREDENTIAL)(?:_|$)/;
const scrubText = (text: string) => text
  .replace(/(https?:\/\/)[^\/\s@]+@/gi, '$1[已隐藏]@')
  .replace(/\b(Bearer|Basic) [A-Za-z0-9+\/_.=-]+/gi, '$1 [已隐藏]')
  .replace(/([?&][^=\s&#"']*(?:key|token|password|secret|auth|credential|cookie)=)[^\s&#"']+/gi, '$1[已隐藏]')
  .replace(/(\b[A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|PASSWORD|SECRET|CREDENTIAL)\s*=)\s*(?:"[^"]*"|'[^']*'|[^\s]+)/g, '$1[已隐藏]');

export function disclose(value: unknown): unknown {
  const names = Object.keys(process.env).filter((name) => secretEnv.test(name) && (process.env[name]?.length ?? 0) >= 6);
  const scope = context.getStore();
  const credentials = new Credentials(join(scope?.base ?? process.cwd(), 'secrets'), names);
  const input = JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
  const scrub = (item: JsonValue): JsonValue => {
    if (typeof item === 'string') return scrubText(scope ? item.replaceAll(scope.token, '[已隐藏]') : item);
    if (Array.isArray(item)) return item.map(scrub);
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item)
      .map(([key, entry]) => [scope ? key.replaceAll(scope.token, '[已隐藏]') : key, valueKey.test(key) && entry !== null ? '[已隐藏]' : scrub(entry)]));
    return item;
  };
  return scrub(credentials.redact(input));
}

// 导出器仍用 CLI 的格式和哈希链，脱敏先于序列化。
export function disclosureView(storage: Storage): Storage {
  return new Proxy(storage, {
    get(target, key) {
      if (key === 'readEvents') return (after: number, limit: number) => {
        const rows = target.readEvents(after, limit);
        return disclose(rows) as SequencedEvent[];
      };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
