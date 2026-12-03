import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export interface Instance {
  id: string;
  name: string;
  kind: 'runtime' | 'agent' | 'sdk';
  database: string;
  agentConfig?: string;
  stage?: 's1' | 's2' | 's3';
  logDir?: string;
  balancesConfig?: string;
}

export function privatePath(path: string): boolean {
  return path.split(/[/\\]/).some((part) => /^\.env(?:\.|$)/i.test(part) || /^secrets$/i.test(part));
}

export function instancePath(base: string, path: string): string {
  if (!path || isAbsolute(path) || path.includes('\\') || path.includes('\0') || path.split('/').includes('..') || privatePath(path)) {
    throw new Error('路径必须位于控制台工作目录内且不能指向凭据');
  }
  const output = resolve(base, path);
  let ancestor = output;
  while (!existsSync(ancestor)) ancestor = dirname(ancestor);
  const actual = relative(realpathSync(base), realpathSync(ancestor));
  if (isAbsolute(actual) || actual === '..' || actual.startsWith(`..${sep}`) || privatePath(actual)) {
    throw new Error('路径不能指向工作目录外或凭据');
  }
  return output;
}

export class InstanceRegistry {
  readonly file: string;
  readonly base: string;
  readonly defaults: Instance[];

  constructor(file: string, base: string, defaults: Instance[]) {
    this.file = file;
    this.base = base;
    this.defaults = defaults;
  }

  list(): Instance[] {
    if (!existsSync(this.file)) return this.defaults;
    const rows: unknown = JSON.parse(readFileSync(this.file, 'utf8'));
    if (!Array.isArray(rows)) throw new Error('实例注册表必须是数组');
    return rows.map((row) => this.validate(row, this.defaults.some((item) =>
      row?.id === item.id && row?.kind === item.kind && row?.database === item.database)));
  }

  validate(row: Record<string, unknown>, fromDefault = false): Instance {
    if (!row || typeof row.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(row.id) ||
        typeof row.name !== 'string' || !row.name.trim() || row.name.length > 120 ||
        (row.kind !== 'runtime' && row.kind !== 'agent' && row.kind !== 'sdk') ||
        typeof row.database !== 'string' || !fromDefault && !/\.sqlite$/i.test(row.database)) {
      throw new Error('无效的实例标识、名称、类型或 SQLite 路径');
    }
    const { id, name, kind, database, agentConfig, logDir, stage, balancesConfig } = row;
    if (!fromDefault) instancePath(this.base, database);
    if (logDir !== undefined && typeof logDir !== 'string') throw new Error('无效的日志目录');
    if (agentConfig !== undefined && (kind !== 'agent' || typeof agentConfig !== 'string' || !agentConfig.endsWith('.json'))) {
      throw new Error('无效的智能体配置文件');
    }
    if (stage !== undefined && (kind !== 'agent' || !['s1', 's2', 's3'].includes(String(stage)))) throw new Error('无效的智能体档位');
    if (balancesConfig !== undefined && (typeof balancesConfig !== 'string' || !balancesConfig.endsWith('.json'))) {
      throw new Error('无效的余额配置文件');
    }
    if (balancesConfig) instancePath(this.base, balancesConfig);
    if (agentConfig) instancePath(this.base, agentConfig);
    if (logDir) instancePath(this.base, logDir);
    return { id, name: name.trim(), kind, database, ...(agentConfig ? { agentConfig } : {}),
      ...(logDir ? { logDir } : {}), ...(balancesConfig ? { balancesConfig } : {}), ...(stage ? { stage: stage as Instance['stage'] } : {}) };
  }

  save(rows: Instance[]): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, `${JSON.stringify(rows, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      renameSync(temp, this.file);
    } finally {
      rmSync(temp, { force: true });
    }
  }
}
