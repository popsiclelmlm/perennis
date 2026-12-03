// B3 验收 4：timeline --html 生成单个文件，不引用外部资源，显示 SDK 的运行、行动事件和因果链
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { escapeHtml } from '../apps/cli/src/timeline-html.ts';
import { readEvents, tempDir } from './sdk/support.ts';
import { runCli } from './support/cli.ts';
import { governedDb } from './support/governed-db.ts';

/** 静态检查：文件里不能出现任何可能触发网络请求的写法 */
function assertSelfContained(html: string): void {
  assert.doesNotMatch(html, /http/i, 'no "http" anywhere in the file');
  assert.doesNotMatch(html, /\ssrc\s*=/i, 'no src attributes');
  assert.doesNotMatch(html, /<(script|link|img|iframe|object|embed|video|audio|source)\b/i, 'no external-capable elements');
  assert.doesNotMatch(html, /url\s*\(|@import/i, 'no CSS url() or @import');
  // 属性里只允许页内锚点（排除协议相对地址 //host 之类）
  for (const [, target] of html.matchAll(/href="([^"]*)"/g)) assert.ok(target.startsWith('#'), `only in-page links, got ${target}`);
}

test('B3 验收 4：timeline --html 生成自包含的单文件，显示运行、行动结果和因果链', async (t) => {
  const dir = tempDir(t);
  const { database, runIds } = await governedDb(dir);
  const out = join(dir, 'timeline.html');
  const result = await runCli(['timeline', '--db', database, '--html', out]);
  assert.equal(result.status, 0, result.stderr);
  const html = readFileSync(out, 'utf8');
  assert.equal(JSON.parse(result.stdout).bytes, Buffer.byteLength(html));
  assertSelfContained(html);

  const events = readEvents(database);
  const runs = events.filter((event) => event.type === 'run.started');
  assert.equal(runs.length, 2);
  for (const run of runs) {
    const runId = String(run.payload.runId);
    assert.ok(html.includes(`id="run-${runId}"`), `section for run ${runId}`);
  }
  assert.ok(html.includes('run answer-question') && html.includes('run mixed-outcomes'));
  // 每个 SDK 行动事件都有自己的锚点
  const governed = events.filter((event) => event.type.startsWith('run.') || event.type.startsWith('action.'));
  assert.ok(governed.length >= 10);
  for (const event of governed) assert.ok(html.includes(`id="e-${event.id}"`), `${event.type} ${event.id} is shown`);
  for (const type of ['action.intended', 'action.completed', 'action.denied', 'action.failed', 'run.finished']) {
    assert.ok(html.includes(`<span class="type">${type}</span>`), `${type} is shown`);
  }
  assert.match(html, /shell\.exec · denied \(policy\)/);
  assert.match(html, /flaky · failed: /);
  assert.match(html, /<span class="chip completed">1 completed<\/span><span class="chip denied">1 denied<\/span><span class="chip failed">1 failed<\/span>/);

  // 因果链：action.completed 嵌在它的 action.intended 之下，intended 嵌在 run.started 之下
  const intended = events.find((event) => event.type === 'action.intended' && event.payload.tool === 'flaky')!;
  const failed = events.find((event) => event.type === 'action.failed')!;
  assert.equal(failed.causation_id, intended.id);
  const started = events.find((event) => event.id === intended.causation_id)!;
  assert.equal(started.type, 'run.started');
  const startedAt = html.indexOf(`id="e-${started.id}"`);
  const intendedAt = html.indexOf(`id="e-${intended.id}"`);
  const failedAt = html.indexOf(`id="e-${failed.id}"`);
  assert.ok(startedAt < intendedAt && intendedAt < failedAt);
  const nesting = (from: number, to: number) => {
    const between = html.slice(from, to);
    return (between.match(/<ul>/g) ?? []).length - (between.match(/<\/ul>/g) ?? []).length;
  };
  assert.ok(nesting(startedAt, intendedAt) >= 1, 'intended is nested under run.started');
  assert.ok(nesting(intendedAt, failedAt) >= 1, 'failed is nested under intended');
  // 账本事件按租约挂到运行上
  assert.match(html, /budget leases \(\d+ ledger events, linked by lease id\)/);

  // 只看一次运行
  const single = join(dir, 'single.html');
  assert.equal((await runCli(['timeline', '--db', database, '--html', single, '--run', runIds[0]])).status, 0);
  const one = readFileSync(single, 'utf8');
  assertSelfContained(one);
  assert.ok(one.includes(`id="run-${runIds[0]}"`));
  assert.equal((one.match(/<section id="run-/g) ?? []).length, 1);
  assert.ok(!one.includes('id="host"'));

  const unknown = await runCli(['timeline', '--db', database, '--html', join(dir, 'x.html'), '--run', 'nope']);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown run nope/);
});

test('timeline HTML 转义：payload 里的标签和 URL 不会变成可执行内容或外部引用', () => {
  assert.equal(escapeHtml('<script src="https://x">'), '&#60;script src=&#34;&#104;ttps://x&#34;&#62;');
  assert.doesNotMatch(escapeHtml('HTTP Http hTTp'), /http/i);
});
