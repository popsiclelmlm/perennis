import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { buildScenario, fetchScenarioSources, loadBuildConfig, loadScenario } from '../apps/lab/src/index.ts';

const rss = (items: [string, string, string][]) => `<?xml version="1.0"?><rss version="2.0"><channel><title>F</title>
${items.map(([guid, date, title]) => `<item><title>${title}</title><link>https://example.invalid/${guid}</link><guid>${guid}</guid>
<pubDate>${date}</pubDate><description>${title} body text</description></item>`).join('\n')}
</channel></rss>`;

// 窗口 12-01 至 12-05，切点 12-03
const live = rss([
  ['a3', 'Thu, 03 Dec 2026 10:00:00 GMT', 'Alpha 3'],
  ['a2', 'Wed, 02 Dec 2026 10:00:00 GMT', 'Alpha 2'],
]);
const archived = rss([
  ['a2', 'Wed, 02 Dec 2026 10:00:00 GMT', 'Alpha 2'],
  ['a1', 'Tue, 01 Dec 2026 09:00:00 GMT', 'Alpha 1'],
  ['a0', 'Mon, 30 Nov 2026 09:00:00 GMT', 'Alpha 0 (before the window)'],
]);
const beta = rss([
  ['b2', 'Fri, 04 Dec 2026 12:00:00 GMT', 'Beta 2'],
  ['b9', 'Sat, 05 Dec 2026 00:00:00 GMT', 'Beta at the window end'],
  ['b1', 'Sun, 29 Nov 2026 12:00:00 GMT', 'Beta 1 (before the window)'],
]);

function setup(t: { after(fn: () => void): void }, extra: Record<string, unknown> = {}, sources?: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-build-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'demo.json');
  writeFileSync(config, JSON.stringify({
    id: 'demo', window: { start: '2026-12-01T00:00:00Z', end: '2026-12-05T00:00:00Z' }, split: '2026-12-03T00:00:00Z',
    dailyBudget: 50, lock: 'demo.lock.json', oracle: 'demo.oracle.json',
    sources: sources ?? [
      { id: 'alpha', kind: 'release', urls: ['https://example.invalid/alpha.xml', 'https://archive.invalid/alpha.xml'] },
      { id: 'beta', kind: 'blog', urls: ['https://example.invalid/beta.xml'] },
    ],
    ...extra,
  }));
  const bodies: Record<string, Uint8Array | string> = {
    'https://example.invalid/alpha.xml': live,
    // Wayback 的 id_ 存档常是未声明编码的 gzip
    'https://archive.invalid/alpha.xml': gzipSync(archived),
    'https://example.invalid/beta.xml': beta,
  };
  const requested: string[] = [];
  const transport = (async (url: string) => {
    requested.push(url);
    return new Response(bodies[url] as BodyInit);
  }) as unknown as typeof fetch;
  return { dir, config, raw: join(dir, 'raw'), out: join(dir, 'out'), transport, requested };
}

test('lab build fetches the whitelist once and rebuilds the same scenario from the saved feeds', async (t) => {
  const { dir, config: path, raw, out, transport, requested } = setup(t);
  const config = loadBuildConfig(path);
  const fetched = await fetchScenarioSources(config, raw, { transport, now: () => Date.parse('2026-12-06T00:00:00Z') });
  assert.equal(fetched.files.length, 3);
  assert.deepEqual(requested, ['https://example.invalid/alpha.xml', 'https://archive.invalid/alpha.xml', 'https://example.invalid/beta.xml']);
  assert.equal(readFileSync(join(raw, 'alpha', '1.xml'), 'utf8'), archived);
  // 已有抓取时拒绝覆盖，避免丢掉已滚出订阅源的条目
  await assert.rejects(fetchScenarioSources(config, raw, { transport }), /already holds a fetch/);

  const first = buildScenario(config, { rawDir: raw, out });
  assert.equal(first.stream.items, 4);
  assert.deepEqual([first.stream.beforeSplit, first.stream.afterSplit], [2, 2]);
  assert.deepEqual(first.sources.map((source) => [source.id, source.items, source.beforeSplit, source.afterSplit]), [
    ['alpha', 3, 2, 1], ['beta', 1, 0, 1],
  ]);
  assert.equal(first.sources[0].oldestInFeed, '2026-11-30T09:00:00.000Z');
  assert.equal(first.oracle, null);
  const scenario = loadScenario(out);
  assert.deepEqual(scenario.stream.map((item) => item.kind === 'feed.item' && item.title), ['Alpha 1', 'Alpha 2', 'Alpha 3', 'Beta 2']);
  assert.equal(JSON.parse(readFileSync(join(out, 'scenario.json'), 'utf8')).split, '2026-12-03T00:00:00.000Z');
  const lock = JSON.parse(readFileSync(join(dir, 'demo.lock.json'), 'utf8'));
  assert.equal(lock.stream.sha256, first.stream.sha256);

  // 加上 oracle 后重建：stream 哈希不变，oracle 与近重复簇被校验并复制
  const [one, two] = scenario.stream.map((item) => item.kind === 'feed.item' ? item.snapshot : '');
  writeFileSync(join(dir, 'demo.oracle.json'), JSON.stringify({
    important: [{ snapshot: one, why: 'first' }], clusters: [{ id: 'c', snapshots: [one, two] }],
    followUps: [{ topic: 'alpha', before: [one], after: [] }],
  }));
  const second = buildScenario(config, { rawDir: raw, out });
  assert.equal(second.stream.sha256, first.stream.sha256);
  assert.deepEqual(second.oracle, { important: 1, clusters: 1 });
  assert.equal(loadScenario(out).oracle.size, 1);

  writeFileSync(join(dir, 'demo.oracle.json'), JSON.stringify({ important: [], clusters: [{ id: 'c', snapshots: ['f'.repeat(64)] }] }));
  assert.throws(() => buildScenario(config, { rawDir: raw, out }), /Cluster c refers to an unknown snapshot/);
  rmSync(join(dir, 'demo.oracle.json'));

  // 原文被改动时拒绝构建，除非显式接受新的锁
  writeFileSync(join(raw, 'beta', '0.xml'), beta.replace('Beta 2', 'Beta two'));
  assert.throws(() => buildScenario(config, { rawDir: raw, out }), /differ from/);
  const updated = buildScenario(config, { rawDir: raw, out, updateLock: true });
  assert.notEqual(updated.stream.sha256, first.stream.sha256);
  assert.equal(JSON.parse(readFileSync(join(dir, 'demo.lock.json'), 'utf8')).stream.sha256, updated.stream.sha256);

  // 只会覆盖由本命令生成的输出目录
  writeFileSync(join(dir, 'other.txt'), 'x');
  assert.throws(() => buildScenario(config, { rawDir: raw, out: dir }), /was not produced by lab build/);
});

test('lab build refuses feeds whose history does not reach the window start unless the config says why', async (t) => {
  const sources = [{ id: 'alpha', kind: 'release', urls: ['https://example.invalid/alpha.xml'] }];
  const { config: path, raw, out, transport } = setup(t, {}, sources);
  await fetchScenarioSources(loadBuildConfig(path), raw, { transport });
  assert.throws(() => buildScenario(loadBuildConfig(path), { rawDir: raw, out }), /does not reach the window start for: alpha/);

  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), sources: [{ ...sources[0], allowTruncated: 'fixture' }] }));
  assert.equal(buildScenario(loadBuildConfig(path), { rawDir: raw, out }).stream.items, 2);
});

test('lab build config is validated strictly', (t) => {
  assert.throws(() => loadBuildConfig(setup(t, { split: '2026-12-06T00:00:00Z' }).config), /split must lie strictly inside/);
  assert.throws(() => loadBuildConfig(setup(t, { extra: true }).config), /unknown field: extra/);
  assert.throws(() => loadBuildConfig(setup(t, {}, [{ id: 'a', kind: 'blog', urls: ['file:///etc/passwd'] }]).config), /non-HTTP URL/);
  assert.throws(() => loadBuildConfig(setup(t, {}, [
    { id: 'a', kind: 'blog', urls: ['https://example.invalid/a'] }, { id: 'a', kind: 'blog', urls: ['https://example.invalid/b'] },
  ]).config), /Duplicate source id/);
});
