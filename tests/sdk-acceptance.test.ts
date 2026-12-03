// B1 验收：最小示例（第 2 条）、包边界（第 7 条）、A 线报告哈希（第 8 条）
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runMinimal } from '../examples/minimal/main.ts';
import { aLineReportHash } from '../scripts/a-line-report-hash.ts';
import { isSubsequence, query, tempDir } from './sdk/support.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

test('验收 2：node examples/minimal/main.ts 5 秒内退出 0', () => {
  const started = Date.now();
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'examples/minimal/main.ts')], {
    encoding: 'utf8', timeout: 5_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(Date.now() - started < 5_000);
  assert.match(result.stdout, /^completed: Answer: Perennis is/);
});

test('验收 2：最小示例的事件序列包含 life.started → run.started → action.intended → action.completed → run.finished，租约全部结算', async (t) => {
  const database = join(tempDir(t), 'agent.sqlite');
  const result = await runMinimal(database);
  assert.equal(result.status, 'completed');
  assert.ok(isSubsequence(['life.started', 'run.started', 'action.intended', 'action.completed', 'run.finished'], result.events),
    result.events.join(' '));
  assert.equal(query(database, 'SELECT 1 FROM resource_leases WHERE actual IS NULL').length, 0);
});

test('验收 7：packages/sdk 只依赖 protocol、kernel、security、storage，源码里没有 apps/ 或禁用包的导入', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'packages/sdk/package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>;
  const allowed = ['@perennis/kernel', '@perennis/protocol', '@perennis/security', '@perennis/storage'];
  assert.deepEqual(Object.keys(manifest.dependencies ?? {}).sort(), allowed);
  for (const field of ['devDependencies', 'peerDependencies', 'optionalDependencies']) assert.equal(manifest[field], undefined, field);
  const sourceDir = join(root, 'packages/sdk/src');
  const files = readdirSync(sourceDir, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'));
  assert.ok(files.length >= 5);
  for (const file of files) {
    const text = readFileSync(join(sourceDir, file), 'utf8');
    const specifiers = [...text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((match) => match[1]);
    for (const specifier of specifiers) {
      assert.ok(!/(^|\/)apps\//.test(specifier), `${file} imports ${specifier}`);
      assert.ok(specifier.startsWith('.') || specifier.startsWith('node:') || allowed.includes(specifier), `${file} imports ${specifier}`);
    }
  }
});

test('验收 8：scenarios/smoke 用 Mock 跑 lab run + lab report，report.json 去掉时间字段后的哈希与迁移前基线一致', () => {
  const baseline = readFileSync(join(root, 'scripts/a-line-report.sha256'), 'utf8').trim();
  assert.equal(aLineReportHash(), baseline);
  // 命令行入口同样可用（供改共享包时手动检查）
  const output = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'scripts/a-line-report-hash.ts'),
    '--expect', baseline], { encoding: 'utf8' });
  assert.equal(output.trim(), baseline);
});
