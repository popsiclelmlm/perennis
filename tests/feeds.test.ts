import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { captureFeeds, importFeeds, loadScenario } from '../apps/lab/src/index.ts';
import { feedSensor, parseFeed, runRuntime } from '../apps/runtime/src/runtime.ts';
import { LifeKernel, VirtualClock } from '../packages/kernel/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';

const rss = (items: string[]) => `<?xml version="1.0"?>
<!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom">
<channel><title>Fixture</title><atom:link href="https://example.invalid/feed" rel="self"/>
${items.join('\n')}
</channel></rss>`;

const itemA = `<item><title>SQLite &amp; WAL</title><link>https://example.invalid/a</link><guid>a-1</guid>
<pubDate>Tue, 01 Dec 2026 08:00:00 GMT</pubDate>
<description><![CDATA[<p>Checkpoints now run <b>earlier</b>.</p><script>alert(1)</script><p>Second &#x2014; paragraph.</p>]]></description></item>`;
const itemB = `<item><title>Node release</title><link>https://example.invalid/b</link><guid>b-1</guid><pubDate>Wed, 02 Dec 2026 09:30:00 GMT</pubDate>
<content:encoded>&lt;p&gt;Full &amp;amp; encoded text&lt;/p&gt;</content:encoded><description>short</description></item>`;
const itemBad = '<item><title>No link</title><link>javascript:alert(1)</link></item>';
const itemRelative = '<item><title>Relative</title><link>/r</link><description>text</description></item>';

test('the feed extractor reads RSS and Atom text without executing markup or entities', () => {
  const items = parseFeed(rss([itemA, itemB, itemBad, itemRelative]), 'https://example.invalid/feed');
  assert.equal(items.length, 3);
  // 相对链接按订阅源地址解析；没有基准地址时跳过
  assert.equal(items[2].url, 'https://example.invalid/r');
  assert.equal(parseFeed(rss([itemRelative])).length, 0);
  assert.deepEqual(items[0], {
    key: 'a-1', title: 'SQLite & WAL', url: 'https://example.invalid/a',
    publishedAt: Date.parse('2026-12-01T08:00:00Z'), text: 'Checkpoints now run earlier .\nSecond — paragraph.',
  });
  assert.equal(items[1].url, 'https://example.invalid/b');
  assert.equal(items[1].text, 'Full & encoded text');
  assert.ok(!JSON.stringify(items).includes('alert'));
  assert.ok(!JSON.stringify(items).includes('passwd'));

  const atom = parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>tag:x,2026:1</id><title type="html">A &lt;em&gt;title&lt;/em&gt;</title>
    <link rel="replies" href="https://example.invalid/comments"/><link href="https://example.invalid/post"/>
    <updated>2026-12-03T10:00:00Z</updated><summary>Summary text</summary></entry></feed>`);
  assert.deepEqual(atom, [{
    key: 'tag:x,2026:1', title: 'A title', url: 'https://example.invalid/post',
    publishedAt: Date.parse('2026-12-03T10:00:00Z'), text: 'Summary text',
  }]);
});

test('the feed sensor baselines the first poll and observes only new items afterwards', { timeout: 5_000 }, async (t) => {
  const clock = new VirtualClock(Date.parse('2026-12-01T00:00:00Z'));
  const storage = new Storage(':memory:');
  t.after(() => storage.close());
  new LifeKernel(storage, clock).initialize('perennis-feeds', 0);
  let body = rss([itemA]);
  let fail = false;
  const transport: typeof fetch = async () => fail ? new Response('down', { status: 503 })
    : new Response(body, { headers: { 'Content-Type': 'application/rss+xml' } });
  const stop = new AbortController();
  // 一次推进 5 分钟：放大心跳和租约，避免租约在心跳前过期
  const running = runRuntime(storage, {
    clock, signal: stop.signal, timing: { heartbeatMs: 60_000, sessionLeaseMs: 600_000 }, sensors: [feedSensor([{ id: 'fixture', url: 'https://example.invalid/feed', pollMinutes: 5 }], transport)],
  });
  const observed = () => storage.readEvents(0, 1_000).filter((event) => event.source === 'feed.sensor' && event.type === 'perception.observed');
  const advance = async (ms: number) => {
    clock.advance(ms);
    for (let index = 0; index < 20; index += 1) await setImmediate();
  };
  try {
    await advance(0);
    assert.equal(observed().length, 0);
    body = rss([itemB, itemA]);
    await advance(5 * 60_000);
    assert.deepEqual(observed().map((event) => (event.payload as { title: string }).title), ['Node release']);
    fail = true;
    await advance(5 * 60_000);
    assert.equal(storage.readEvents(0, 1_000).filter((event) => event.type === 'sensor.failed').length, 1);
    fail = false;
    await advance(5 * 60_000);
    assert.equal(observed().length, 1);
  } finally {
    stop.abort();
    await running;
  }
  const snapshot = storage.db.prepare('SELECT content FROM source_snapshots').get();
  assert.equal(snapshot?.content, 'Node release\n\nFull & encoded text');
});

test('saved feeds import into a scenario and live capture writes one as it goes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-import-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'fixture.xml');
  writeFileSync(file, rss([itemA, itemB, itemB, itemBad, '<item><title>Undated</title><link>https://example.invalid/u</link></item>']));
  const imported = importFeeds([{ path: file, source: 'fixture' }], join(dir, 'imported'));
  assert.deepEqual(imported, { items: 2, hours: 48, skipped: 1 });
  const scenario = loadScenario(join(dir, 'imported'));
  assert.equal(scenario.start, Date.parse('2026-12-01T00:00:00Z'));
  assert.deepEqual(scenario.stream.map((item) => item.kind === 'feed.item' && item.title), ['SQLite & WAL', 'Node release']);

  const captured = await captureFeeds([{ id: 'fixture', url: 'https://example.invalid/feed', pollMinutes: 5 }], join(dir, 'captured'), {
    durationMs: 50, transport: async () => new Response(rss([itemA, itemB])),
  });
  assert.equal(captured.items, 2);
  assert.equal(loadScenario(join(dir, 'captured')).stream.length, 2);
});
