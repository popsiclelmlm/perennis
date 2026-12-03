import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  balanceSensor, balanceSpend, collectBalances, httpJsonSource, jsonPath, loadBalanceConfig, runRuntime,
} from '../apps/runtime/src/runtime.ts';
import { LifeKernel, VirtualClock } from '../packages/kernel/src/index.ts';
import { BalanceBook, divideDecimal, normalizeDecimal, parseDecimal, Storage } from '../packages/storage/src/index.ts';
import { balanceMigration } from '../packages/storage/src/balance-schema.ts';
import { migrations } from '../packages/storage/src/schema.ts';

const cli = fileURLToPath(new URL('../apps/cli/src/main.ts', import.meta.url));
const t0 = Date.parse('2026-12-01T00:00:00Z');
const hour = 3_600_000;

function memory(now = () => t0) {
  const storage = new Storage(':memory:');
  const book = new BalanceBook(storage, now);
  return { storage, book };
}

function eventsOf(storage: Storage, type: string) {
  return storage.readEvents(0, 1_000).filter((event) => event.type === type);
}

test('the balance migration is appended last and upgrades an existing database in place', (t) => {
  assert.equal(migrations.at(-1), balanceMigration);
  const dir = mkdtempSync(join(tmpdir(), 'perennis-balance-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'runtime.sqlite');
  const prior = migrations.length - 1;
  const raw = new DatabaseSync(path);
  for (const migration of migrations.slice(0, prior)) raw.exec(migration);
  raw.exec(`PRAGMA application_id = 0x50455201; PRAGMA user_version = ${prior};
    INSERT INTO usage_ledger (id, at, model, request_index, input_tokens, output_tokens, cache_read_tokens)
    VALUES ('u1', 1, 'm', 0, 10, 20, 30);`);
  raw.close();
  const storage = new Storage(path);
  t.after(() => storage.close());
  assert.equal(storage.db.prepare('PRAGMA user_version').get()?.user_version, migrations.length);
  assert.equal(storage.db.prepare('SELECT COUNT(*) AS n FROM usage_ledger').get()?.n, 1);
  const kinds = storage.db.prepare('SELECT kind, unit FROM balance_kinds ORDER BY kind').all().map((row) => `${row.kind}:${row.unit}`);
  assert.deepEqual(kinds, ['cny:CNY', 'credits:credit', 'quota_pct:percent', 'requests:request', 'tokens:token', 'usd:USD']);
});

test('snapshots are append-only, keep exact decimals, and every write lands in the event timeline', () => {
  const { storage, book } = memory();
  try {
    book.saveAccount({ id: 'openrouter', name: 'OpenRouter', type: 'api_provider', note: '主账户' });
    const big = '12345678901234567890.123456789';
    const first = book.record({ account: 'openrouter', kind: 'usd', amount: '010.50' });
    const second = book.record({ account: 'openrouter', kind: 'usd', amount: big, observedAt: t0 + 1 });
    assert.equal(first.amount, '10.5');
    assert.equal(second.amount, big);
    assert.equal(book.history('openrouter').length, 2);
    assert.throws(() => storage.db.prepare('UPDATE balance_snapshots SET amount = ? WHERE id = ?').run('0', first.id), /append-only/);
    assert.throws(() => storage.db.prepare('DELETE FROM balance_snapshots WHERE id = ?').run(first.id), /append-only/);
    // 同一时刻再记一次也是新行，不覆盖
    book.record({ account: 'openrouter', kind: 'usd', amount: '9', observedAt: t0 + 1 });
    assert.equal(book.history('openrouter').length, 3);
    assert.equal(book.latest('openrouter', 'usd')?.amount, '9');

    // 不接受浮点数和超精度
    assert.throws(() => book.record({ account: 'openrouter', kind: 'usd', amount: 0.1 as unknown as string }), /decimal strings/);
    assert.throws(() => book.record({ account: 'openrouter', kind: 'usd', amount: '1e3' }), /decimal number/);
    assert.throws(() => book.record({ account: 'openrouter', kind: 'usd', amount: '0.1234567890123456789' }), /decimal places/);
    // 0.1 + 0.2 用定点运算正好是 0.3
    book.adjust({ account: 'openrouter', kind: 'usd', amount: '0.1', reason: 'topup', observedAt: t0 + 2 });
    book.adjust({ account: 'openrouter', kind: 'usd', amount: '0.2', reason: 'topup', observedAt: t0 + 2 });
    const sum = book.history('openrouter', { entry: 'adjustment' })
      .reduce((total, item) => total + parseDecimal(item.amount).units, 0n);
    assert.equal(sum, 3n);
    assert.equal(divideDecimal({ units: 1n, scale: 0 }, 3n), '0.333333');
    assert.equal(normalizeDecimal('-0.000'), '0');

    // 新种类必须给单位，已有种类单位不能变
    assert.throws(() => book.record({ account: 'openrouter', kind: 'gpu_hours', amount: '3' }), /give its unit/);
    book.record({ account: 'openrouter', kind: 'gpu_hours', amount: '3', unit: 'hour' });
    assert.throws(() => book.record({ account: 'openrouter', kind: 'usd', amount: '3', unit: 'CNY' }), /measured in USD/);
    assert.throws(() => book.record({ account: 'missing', kind: 'usd', amount: '1' }), /Unknown balance account/);

    const recorded = eventsOf(storage, 'balance.recorded');
    assert.equal(recorded.length, book.history('openrouter').length);
    const ids = new Set(storage.db.prepare('SELECT event_id FROM balance_snapshots').all().map((row) => row.event_id));
    assert.ok(recorded.every((event) => ids.has(event.id)));
    assert.deepEqual(eventsOf(storage, 'balance.account_saved').map((event) => event.payload),
      [{ account: 'openrouter', name: 'OpenRouter', type: 'api_provider', created: true }]);
  } finally {
    storage.close();
  }
});

test('the CLI records, lists, and shows the history of manual balances', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-balance-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'runtime.sqlite');
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args, '--db', db],
      { encoding: 'utf8', timeout: 8_000 });
    return result;
  };
  const ok = (...args: string[]) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  ok('init', '--id', 'perennis-balance');
  ok('balance', 'account', 'deepseek', '--name', 'DeepSeek', '--type', 'api_provider', '--model', 'deepseek-chat');
  ok('balance', 'set', 'deepseek', 'cny', '100.00', '--at', '2026-12-01T00:00:00Z');
  ok('balance', 'adjust', 'deepseek', 'cny', '50', '--reason', 'topup', '--at', '2026-12-01T06:00:00+00:00', '--note', '支付宝充值');
  ok('balance', 'set', 'deepseek', 'cny', '120.5', '--at', '2026-12-01T12:00:00Z');
  ok('balance', 'threshold', 'deepseek', 'cny', '20');
  const list = ok('balance', 'list');
  assert.deepEqual(list[0].balances, [{ kind: 'cny', unit: 'CNY', amount: '120.5', observedAt: '2026-12-01T12:00:00.000Z',
    source: 'manual', below: '20' }]);
  const history = ok('balance', 'history', 'deepseek', '--kind', 'cny');
  assert.deepEqual(history.map((item: { entry: string; amount: string }) => `${item.entry}:${item.amount}`),
    ['observation:100', 'adjustment:50', 'observation:120.5']);
  const spend = ok('balance', 'spend', '--account', 'deepseek', '--from', '2026-12-01T00:00:00Z', '--to', '2026-12-01T12:00:00Z');
  assert.equal(spend.spend, '29.5');
  // 账户不存在时自动登记
  ok('balance', 'set', 'misc', 'credits', '7');
  assert.equal(ok('balance', 'list').length, 2);
  const bad = run('balance', 'set', 'deepseek', 'cny', '1.5e2');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /decimal number/);
  assert.equal(run('balance', 'adjust', 'deepseek', 'cny', '5').status, 1);
});

test('the HTTP JSON adapter reads exact values with an env credential that never reaches the database or events', async (t) => {
  const secret = 'sk-test-0123456789abcdef';
  const seen: (string | undefined)[] = [];
  let status = 200;
  const server = createServer((request, response) => {
    seen.push(request.headers.authorization);
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(status === 200
      ? `{"data":[{"provider":"other","balance":1},{"provider":"acme","balance":{"cents":123456789012345678901,"currency":"USD"},
         "usage":{"tokens":42},"asOf":"2026-12-01T00:00:00Z","apiKey":"${secret}"}]}`
      : `{"error":"bad key ${secret}"}`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/balance`;
  const { storage, book } = memory(() => t0 + hour);
  t.after(() => storage.close());
  book.saveAccount({ id: 'acme', type: 'api_provider' });
  const config = {
    id: 'acme-http', url, credentialEnv: 'ACME_API_KEY',
    readings: [
      { account: 'acme', kind: 'usd', path: 'data[provider=acme].balance.cents', decimalShift: 2, observedAtPath: 'data[provider=acme].asOf' },
      { account: 'acme', kind: 'tokens', path: 'data[provider=acme].usage.tokens' },
    ],
    summary: ['data[provider=acme].balance.currency'],
  };
  const source = httpJsonSource(config, { env: { ACME_API_KEY: secret }, now: () => t0 + hour });
  const result = await collectBalances(storage, [source], { now: () => t0 + hour });
  assert.deepEqual(result.failed, []);
  assert.deepEqual(seen, [`Bearer ${secret}`]);
  const usd = book.latest('acme', 'usd')!;
  assert.equal(usd.amount, '1234567890123456789.01');
  assert.equal(usd.observedAt, t0);
  assert.equal(usd.source, 'acme-http');
  assert.match(usd.rawSha256!, /^[0-9a-f]{64}$/);
  assert.deepEqual(usd.rawSummary, { 'data[provider=acme].balance.currency': 'USD' });
  assert.equal(book.latest('acme', 'tokens')?.amount, '42');

  // 失败时错误信息里的凭据被抹掉；没有设置环境变量时只报变量名
  status = 401;
  const failing = await collectBalances(storage, [source,
    httpJsonSource({ ...config, id: 'acme-noenv' }, { env: {} }),
    httpJsonSource({ ...config, id: 'acme-echo' }, { env: { ACME_API_KEY: secret },
      transport: async () => { throw new Error(`connect failed for token ${secret}`); } }),
  ], { now: () => t0 + 2 * hour });
  assert.deepEqual(failing.failed.map((item) => item.source), ['acme-http', 'acme-noenv', 'acme-echo']);
  assert.match(failing.failed[1].error, /ACME_API_KEY is not set/);
  assert.match(failing.failed[2].error, /\[redacted\]/);
  assert.equal(eventsOf(storage, 'balance.fetch_failed').length, 3);

  // 整个数据库里都找不到凭据
  const dump = storage.db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().flatMap((table) =>
    storage.db.prepare(`SELECT * FROM "${String(table.name)}"`).all().map((row) => JSON.stringify(row)));
  assert.ok(dump.length > 0);
  assert.ok(!dump.some((row) => row.includes(secret)));
  assert.ok(!JSON.stringify(storage.readEvents(0, 1_000)).includes(secret));

  // 配置不能把凭据放进 URL，也不能把敏感字段放进摘要
  assert.throws(() => httpJsonSource({ ...config, url: `http://user:pw@127.0.0.1/x` }), /credentialEnv/);
  assert.throws(() => httpJsonSource({ ...config, url: `${url}?api_key=x` }), /query/);
  assert.throws(() => httpJsonSource({ ...config, summary: ['data[provider=acme].apiKey'] }), /sensitive/);
  assert.equal(jsonPath({ a: [{ n: 'x y', v: 1 }] }, 'a[n=x y].v') !== undefined, true);
  assert.equal(jsonPath({ a: [] }, 'a[0].v'), undefined);
});

test('spend excludes registered top-ups and derives blended and ratio-based unit prices', () => {
  const { storage, book } = memory();
  try {
    book.saveAccount({ id: 'gw', type: 'model_gateway', models: ['grok'] });
    book.record({ account: 'gw', kind: 'usd', amount: '100', observedAt: t0 });
    book.adjust({ account: 'gw', kind: 'usd', amount: '50', reason: 'topup', observedAt: t0 + hour });
    book.record({ account: 'gw', kind: 'usd', amount: '120', observedAt: t0 + 2 * hour });
    storage.recordUsage({ at: t0 + 10, model: 'grok', usage: [{ inputTokens: 600_000, outputTokens: 300_000, cacheReadTokens: 1_000_000 }] });
    storage.recordUsage({ at: t0 + hour + 10, model: 'grok', usage: [{ inputTokens: 400_000, outputTokens: 200_000, cacheReadTokens: 1_000_000 }] });
    // 其他模型和窗口外的请求不计入
    storage.recordUsage({ at: t0 + 20, model: 'other', usage: [{ inputTokens: 9_000_000, outputTokens: 0, cacheReadTokens: 0 }] });
    storage.recordUsage({ at: t0 + 3 * hour, model: 'grok', usage: [{ inputTokens: 9_000_000, outputTokens: 0, cacheReadTokens: 0 }] });

    const report = balanceSpend(storage, { account: 'gw', from: t0, to: t0 + 2 * hour });
    assert.equal(report.balanceChange, '-20');
    assert.equal(report.adjustments.total, '50');
    assert.equal(report.spend, '30');
    assert.deepEqual([report.tokens.input, report.tokens.cacheRead, report.tokens.output], [1_000_000, 2_000_000, 500_000]);
    // 30 美元 / 3.5M token；按 1:0.25:3 加权的 token 为 3M，因此输入 10、缓存 2.5、输出 30
    assert.equal(report.impliedPrices?.blendedPerMTok, '8.571429');
    assert.deepEqual(report.impliedPrices?.assumedRatio, { ratio: '1:0.25:3', inputPerMTok: '10', cacheReadPerMTok: '2.5', outputPerMTok: '30' });
    assert.ok(report.warnings.some((warning) => warning.includes('非消耗变动')));
    assert.deepEqual(report.unexplainedIncreases, []);

    const custom = balanceSpend(storage, { account: 'gw', from: t0, to: t0 + 2 * hour, ratio: '1:0:4', models: ['grok', 'other'] });
    assert.equal(custom.tokens.input, 10_000_000);
    assert.equal(custom.impliedPrices?.assumedRatio?.inputPerMTok, '2.5');

    // 漏登充值时：余额上涨被标出来，花费为负并提示
    book.saveAccount({ id: 'raw' });
    book.record({ account: 'raw', kind: 'usd', amount: '10', observedAt: t0 });
    book.record({ account: 'raw', kind: 'usd', amount: '50', observedAt: t0 + hour });
    const missing = balanceSpend(storage, { account: 'raw', from: t0, to: t0 + hour, models: ['grok'] });
    assert.equal(missing.spend, '-40');
    assert.deepEqual(missing.unexplainedIncreases.map((item) => item.increase), ['40']);
    assert.equal(missing.impliedPrices, null);
    assert.throws(() => balanceSpend(storage, { account: 'raw', from: t0 - 2 * hour, to: t0 - hour }), /two balance observations/);
  } finally {
    storage.close();
  }
});

test('balance.low fires when a balance crosses below its threshold and never stops anything', () => {
  let now = t0;
  const { storage, book } = memory(() => now);
  try {
    book.saveAccount({ id: 'cloud', type: 'cloud' });
    book.record({ account: 'cloud', kind: 'credits', amount: '15' });
    book.setThreshold('cloud', 'credits', '10');
    assert.equal(eventsOf(storage, 'balance.low').length, 0);
    const series = ['9', '8', '12', '5'];
    for (const amount of series) {
      now += hour;
      book.record({ account: 'cloud', kind: 'credits', amount });
    }
    const low = eventsOf(storage, 'balance.low').map((event) => event.payload as { amount: string; below: string; trigger: string });
    assert.deepEqual(low.map((item) => item.amount), ['9', '5']);
    assert.ok(low.every((item) => item.below === '10' && item.trigger === 'crossed'));
    // 补录的旧观测不触发；提高阈值到当前余额之上立即提示一次
    book.record({ account: 'cloud', kind: 'credits', amount: '1', observedAt: t0 });
    book.setThreshold('cloud', 'credits', '6');
    book.setThreshold('cloud', 'credits', '6');
    assert.deepEqual(eventsOf(storage, 'balance.low').map((event) => (event.payload as { trigger: string }).trigger),
      ['crossed', 'crossed', 'threshold_set']);
    book.setThreshold('cloud', 'credits', null);
    assert.equal(book.threshold('cloud', 'credits'), null);
    assert.equal(book.history('cloud').length, 6);
  } finally {
    storage.close();
  }
});

test('the balance sensor polls on its interval, records failures as events, and keeps the runtime alive', { timeout: 5_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'perennis-balance-sensor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'balances.json');
  writeFileSync(path, JSON.stringify({
    pollMinutes: 5,
    accounts: [{ id: 'gw', type: 'model_gateway', thresholds: { quota_pct: '20' } }],
    sources: [{ id: 'gw-quota', type: 'http-json', url: 'http://127.0.0.1:9/quotas',
      readings: [{ account: 'gw', kind: 'quota_pct', path: 'remaining' }] }],
  }));
  const config = loadBalanceConfig(path);
  assert.throws(() => loadBalanceConfig((writeFileSync(path, '{"pollMinutes":1}'), path)), /at least 5/);
  const shipped = loadBalanceConfig(fileURLToPath(new URL('../config/balances.json', import.meta.url)));
  assert.equal(shipped.sources[0].url, 'http://127.0.0.1:3425/v1/magpie/quotas');
  // 示例配置里不能出现邮箱等账户信息
  assert.doesNotMatch(readFileSync(fileURLToPath(new URL('../config/balances.json', import.meta.url)), 'utf8'), /[\w.+-]+@[\w-]+\.[\w.]+/);

  const clock = new VirtualClock(t0);
  const storage = new Storage(':memory:');
  t.after(() => storage.close());
  new LifeKernel(storage, clock).initialize('perennis-balances', 0);
  const values = ['50', 'down', '15'];
  const transport: typeof fetch = async () => {
    const next = values.shift() ?? '15';
    return next === 'down' ? new Response('down', { status: 503 }) : Response.json({ remaining: Number(next) });
  };
  const stop = new AbortController();
  const running = runRuntime(storage, {
    clock, signal: stop.signal, timing: { heartbeatMs: 60_000, sessionLeaseMs: 600_000 },
    sensors: [balanceSensor(config, { transport })],
  });
  const advance = async (ms: number) => {
    clock.advance(ms);
    for (let index = 0; index < 20; index += 1) await setImmediate();
  };
  try {
    await advance(0);
    const book = new BalanceBook(storage);
    assert.equal(book.latest('gw', 'quota_pct')?.amount, '50');
    await advance(5 * 60_000);
    assert.equal(eventsOf(storage, 'balance.fetch_failed').length, 1);
    await advance(5 * 60_000);
    assert.equal(book.latest('gw', 'quota_pct')?.amount, '15');
    assert.equal(eventsOf(storage, 'balance.low').length, 1);
    assert.equal(storage.readRuntime()?.mode, 'running');
  } finally {
    stop.abort();
    await running;
  }
});
