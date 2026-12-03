import { existsSync, lstatSync, readdirSync } from 'node:fs';
import type { JsonValue } from '@perennis/protocol';
import { ScopedFiles } from './files.ts';

export const credentialPattern = '^[a-z0-9][a-z0-9_-]{0,63}$';
const referencePattern = new RegExp(credentialPattern);

export class Credentials {
  private readonly directory: string;
  private readonly environment: readonly string[];

  constructor(directory: string, environment: readonly string[] = []) {
    this.directory = directory;
    this.environment = environment;
  }

  resolve(reference: string): string {
    if (!referencePattern.test(reference) || !existsSync(this.directory)) throw new Error('Unknown credential reference');
    try {
      const value = new ScopedFiles(this.directory).read(reference).trim();
      if (!value) throw new Error();
      return value;
    } catch { throw new Error('Unknown credential reference'); }
  }

  references(): string[] {
    return lstatSync(this.directory, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(this.directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && referencePattern.test(entry.name)).map(({ name }) => name).sort() : [];
  }

  private values(): string[] {
    const names = this.references().flatMap((name) => {
      try { return [this.resolve(name)]; } catch { return []; }
    });
    return [...names, ...this.environment.map((key) => process.env[key] ?? '')].filter(Boolean).sort((a, b) => b.length - a.length);
  }

  contains(value: unknown): boolean {
    const raw = JSON.stringify(value) ?? '';
    return this.values().some((secret) => raw.includes(JSON.stringify(secret).slice(1, -1)));
  }

  redact(value: JsonValue): JsonValue {
    const secrets = this.values();
    const clean = (input: string) => secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), input);
    const visit = (input: JsonValue): JsonValue => {
      if (typeof input === 'string') return clean(input);
      if (Array.isArray(input)) return input.map(visit);
      if (input && typeof input === 'object') return Object.fromEntries(Object.entries(input).map(([key, item]) => [clean(key), visit(item)]));
      return input;
    };
    return visit(value);
  }
}
