import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { readConfig } from '../apps/agent/src/config.ts';
import { openAgent } from '../apps/agent/src/runner.ts';
import { events } from '../packages/agent/src/index.ts';
import { tempDir } from './sdk/support.ts';

test('S1-e：假搜索、GET 内容摘要、可查证的知识笔记', async (t) => {
  const dir = tempDir(t);
  const config = { ...readConfig(), database: join(dir, 'agent.sqlite'), workspace: join(dir, 'workspace') };
  const body = '<script>hidden</script><p>Fixture evidence</p>' + 'a'.repeat(70_000);
  const hash = createHash('sha256').update(body).digest('hex');
  let pages = 0;
  let queries = 0;
  const agent = await openAgent(config, 's1', { adapters: {
    search: async () => { queries++; return [{ title: 'Fixture', url: 'https://fixture.invalid/page', snippet: 'Evidence' }]; },
    fetch: async (_url, init) => {
      assert.equal(init?.method, 'GET'); pages++; return new Response(body);
    },
  } });
  t.after(() => agent.close());
  const result = await agent.host.run('read-only', async (ctx) => {
    const search = await ctx.callTool<{ items: unknown[] } & { items: { title: string }[] }>('web.search', { query: 'fixture' });
    assert.equal(search.status === 'completed' && search.value.items.length, 1);
    const page = await ctx.callTool<{ text: string; sha256: string }>('web.fetch', { url: 'https://fixture.invalid/page' });
    assert.equal(page.status, 'completed');
    if (page.status !== 'completed') throw new Error('Expected page');
    assert.equal(page.value.sha256, hash);
    assert.match(page.value.text, /^Fixture evidence/);
    assert.ok(Buffer.byteLength(page.value.text) <= 65_536);
    const note = { path: 'result.md', text: 'Fixture results', claims: [{ text: 'Evidence found.', citations: [{ sha256: hash, quote: 'Fixture evidence' }] }] };
    assert.equal((await ctx.callTool('notes.write', note)).status, 'completed');
    note.claims[0].citations[0].quote = 'Missing evidence';
    assert.equal((await ctx.callTool('notes.write', note)).status, 'failed');
    assert.equal((await ctx.callTool('notes.read', { path: 'result.md' })).status, 'completed');
    assert.equal((await ctx.callTool('ledger.read', {})).status, 'completed');
    assert.equal((await ctx.callTool('shell.exec', {})).status, 'denied');
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual([queries, pages], [1, 1]);
  const fetchEvent = events(agent.storage, 'action.completed').find(({ payload }) => (payload as { tool: string }).tool === 'web.fetch')!;
  assert.deepEqual((fetchEvent.payload as { result: unknown }).result, { url: 'https://fixture.invalid/page', sha256: hash, truncated: true });
});

test('S1-e：CLI mock 启动一轮，所有已注册 S1 工具都定位到源码', async (t) => {
  const dir = tempDir(t);
  const config = { ...readConfig(), database: join(dir, 'agent.sqlite'), workspace: join(dir, 'workspace') };
  const file = join(dir, 'fixture.json');
  writeFileSync(file, JSON.stringify({ ...config, database: 'agent.sqlite', workspace: 'workspace' }));
  const result = JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning',
    resolve('apps/agent/src/main.ts'), 'start', '--stage', 's1', '--once', '--config', 'fixture.json'], { cwd: dir, encoding: 'utf8', timeout: 10_000 }));
  assert.deepEqual(result, { status: 'completed', episode: 'reflected' });
  const agent = await openAgent(config, 's1');
  t.after(() => agent.close());
  const tools = agent.code.snapshot().tools;
  for (const { name } of agent.registry.tools) {
    const location = tools[name];
    assert.ok(agent.code.read(location.file).split('\n')[location.line - 1].includes(name));
  }
  assert.equal(agent.inspect().calibration.samples, 1);
});

test('policyDirectory：真实运行可换一份仓库外的策略文件，宿主按它加载', async (t) => {
  const dir = tempDir(t);
  const policies = join(dir, 'policies');
  const base = JSON.parse(readFileSync(resolve('config/agent/s1.policy.json'), 'utf8')) as { budget: { daily: Record<string, number> } };
  base.budget.daily.inputTokens = 123_456_789;
  mkdirSync(policies);
  writeFileSync(join(policies, 's1.policy.json'), JSON.stringify(base));
  const config = { ...readConfig(), database: join(dir, 'agent.sqlite'), workspace: join(dir, 'workspace'), policyDirectory: policies };
  const agent = await openAgent(config, 's1');
  t.after(() => agent.close());
  assert.equal(agent.host.status().budgetToday.limit.inputTokens, 123_456_789);
});

test('工具失败带具体错误码（模型能看到原因）；web.fetch 跟随安全的重定向；notes.read 空路径列出笔记', async (t) => {
  const dir = tempDir(t);
  const config = { ...readConfig(), database: join(dir, 'agent.sqlite'), workspace: join(dir, 'workspace') };
  const agent = await openAgent(config, 's1', { adapters: {
    search: async () => [],
    fetch: async (input, init) => {
      assert.equal(init?.redirect, 'manual');
      const url = String(input);
      if (url === 'https://fixture.invalid/old') return new Response(null, { status: 301, headers: { location: '/new' } });
      if (url === 'https://fixture.invalid/new') return new Response('<p>Moved page</p>');
      if (url === 'https://fixture.invalid/leak') return new Response(null, { status: 302, headers: { location: 'https://fixture.invalid/x?token=abc' } });
      if (url === 'https://fixture.invalid/loop') return new Response(null, { status: 302, headers: { location: '/loop' } });
      if (url === 'https://fixture.invalid/down') throw new TypeError('fetch failed');
      return new Response('Forbidden', { status: 403 });
    },
  } });
  t.after(() => agent.close());
  const result = await agent.host.run('codes', async (ctx) => {
    const code = async (tool: string, args: unknown) => {
      const outcome = await ctx.callTool(tool, args);
      return outcome.status === 'failed' ? outcome.code : outcome.status;
    };
    const moved = await ctx.callTool<{ text: string; url: string }>('web.fetch', { url: 'https://fixture.invalid/old' });
    assert.equal(moved.status === 'completed' && moved.value.url, 'https://fixture.invalid/new');
    assert.equal(moved.status === 'completed' && moved.value.text, 'Moved page');
    assert.equal(await code('web.fetch', { url: 'https://fixture.invalid/blocked' }), 'http_403');
    assert.equal(await code('web.fetch', { url: 'https://fixture.invalid/leak' }), 'invalid_url');
    assert.equal(await code('web.fetch', { url: 'https://fixture.invalid/loop' }), 'too_many_redirects');
    assert.equal(await code('web.fetch', { url: 'https://fixture.invalid/down' }), 'network_error');
    assert.equal(await code('notes.read', { path: 'missing.md' }), 'not_found');
    assert.equal(await code('notes.read', { path: '../escape.md' }), 'invalid_path');
    const empty = await ctx.callTool<{ notes: string[] }>('notes.read', { path: '' });
    assert.deepEqual(empty.status === 'completed' && empty.value.notes, []);
    assert.equal((await ctx.callTool('notes.write', { path: 'plans/first.md', text: 'Plan' })).status, 'completed');
    // 研究笔记的引用错误各有错误码，模型能据此改正
    assert.equal(await code('notes.write', { path: 'r.md', text: 'R', claims: [{ text: 'Claim', citations: [] }] }), 'claim_needs_citation');
    assert.equal(await code('notes.write', { path: 'r.md', text: 'R', claims: [{ text: 'Claim', citations: [{ sha256: 'f'.repeat(64), quote: 'x' }] }] }), 'citation_unknown_page');
    const page = await ctx.callTool<{ sha256: string }>('web.fetch', { url: 'https://fixture.invalid/old' });
    const sha256 = page.status === 'completed' ? page.value.sha256 : '';
    assert.equal(await code('notes.write', { path: 'r.md', text: 'R', claims: [{ text: 'Claim', citations: [{ sha256, quote: 'Not on page' }] }] }), 'citation_quote_mismatch');
    assert.equal(await code('notes.write', { path: 'r.md', text: 'R', claims: [{ text: 'Claim', citations: [{ sha256, quote: 'Moved page' }] }] }), 'completed');
    // 宿主在执行前拒绝结构不完整的探查，仍返回字段路径。
    const invalidProbe = await ctx.callTool('learning.update', { need: 'Receive payments', probe: { description: 'x' } });
    assert.equal(invalidProbe.status, 'denied');
    if (invalidProbe.status === 'denied') {
      assert.equal(invalidProbe.reason, 'schema');
      assert.match(invalidProbe.detail, /probe\.check/);
    }
    assert.equal(await code('learning.update', { need: 'Receive payments', route: 'tool', probe: { description: 'x', check: '{not json' } }), 'invalid_json');
    const listed = await ctx.callTool<{ notes: string[] }>('notes.read', { path: '' });
    assert.deepEqual(listed.status === 'completed' && listed.value.notes, ['plans/first.md', 'r.md']);
  });
  assert.equal(result.status, 'completed', JSON.stringify(result));
});
