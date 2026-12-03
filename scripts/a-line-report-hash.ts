// A 线回归检查（B 线计划第 4.4 节第 8 条）：用 Mock 模型对 scenarios/smoke 跑 lab run + lab report，
// 去掉 report.json 里的时间字段后输出 SHA-256。改共享包前后各跑一次，两次哈希必须相同。
// 用法：node scripts/a-line-report-hash.ts [--expect <sha256>]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const cli = join(root, 'apps/cli/src/main.ts');
// 两个对象：perennis 走旧路径，perennis-mem 打开严格 token 预算，覆盖 ModelBudget
const agents = ['perennis', 'perennis-mem'];

/** 时间字段：墙钟耗时和生成时刻。报告基于虚拟时钟，目前没有这类字段，保留过滤以防以后加入 */
const timeKey = /(^|_)(generated|started|finished|real|elapsed|wall)[A-Za-z]*$|(At|Ms)$/;

function strip(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(strip);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([key]) => !timeKey.test(key)).map(([key, item]) => [key, strip(item)]));
  }
  return value;
}

export function aLineReportHash(): string {
  const out = mkdtempSync(join(tmpdir(), 'perennis-aline-'));
  try {
    const node = [process.execPath, '--disable-warning=ExperimentalWarning', cli];
    execFileSync(node[0], [...node.slice(1), 'lab', 'run', '--scenario', 'scenarios/smoke',
      ...agents.flatMap((agent) => ['--agent', agent]), '--provider', 'mock', '--out', out], { cwd: root, stdio: 'pipe' });
    execFileSync(node[0], [...node.slice(1), 'lab', 'report', out], { cwd: root, stdio: 'pipe' });
    const report = strip(JSON.parse(readFileSync(join(out, 'report.json'), 'utf8')));
    return createHash('sha256').update(JSON.stringify(report)).digest('hex');
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const hash = aLineReportHash();
  process.stdout.write(`${hash}\n`);
  const index = process.argv.indexOf('--expect');
  if (index !== -1 && process.argv[index + 1] !== hash) {
    process.stderr.write(`A 线报告哈希变化：期望 ${process.argv[index + 1]}\n`);
    process.exitCode = 1;
  }
}
