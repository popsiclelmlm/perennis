import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { applyEdits, registerEvolution, SelfWorkspace } from '../apps/agent/src/tools/evolution.ts';
import { ToolRegistry } from '../apps/agent/src/tools/registry.ts';
import { maxPageBytes, readPage, registerSelfInspection } from '../apps/agent/src/tools/self.ts';
import { CodeMap, describeEpisodeError } from '../packages/agent/src/index.ts';
import { createAgentHost } from '../packages/sdk/src/index.ts';
import { Storage } from '../packages/storage/src/index.ts';
import { gitFixture, modulePath } from './agent/git-fixture.ts';
import { policy, tempDir } from './sdk/support.ts';

const numbered = (count: number) => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n') + '\n';

test('self.read 分段读取：给出总行数、续读行号和提示，读到末尾时不再提示', () => {
  const source = numbered(1000);
  const first = readPage('a.ts', source, 1, 400);
  assert.deepEqual({ ...first, text: undefined }, { file: 'a.ts', line: 1, endLine: 400, totalLines: 1000, text: undefined, nextLine: 401,
    notice: 'Showing lines 1-400 of 1000. Call self.read with line=401 to continue.' });
  assert.equal(first.text.split('\n').at(-1), 'line 400');
  const last = readPage('a.ts', source, 801, 400);
  assert.equal(last.endLine, 1000);
  assert.equal(last.text.split('\n').length, 200);
  assert.equal('nextLine' in last || 'notice' in last, false);
  // 末尾换行不算一行，空文件是 0 行
  assert.equal(readPage('b.ts', 'a\nb\n', 1, 400).totalLines, 2);
  assert.deepEqual(readPage('c.ts', '', 1, 400), { file: 'c.ts', line: 1, endLine: 0, totalLines: 0, text: '' });
  assert.throws(() => readPage('a.ts', source, 1001, 10), (error: Error & { code?: string }) => error.code === 'line_out_of_range');
});

test('self.read 分段读取：按整行守住字节上限，单行超长时截这一行并继续前进', () => {
  const wide = 'x'.repeat(1000);
  const source = Array.from({ length: 100 }, () => wide).join('\n');
  const page = readPage('wide.ts', source, 1, 400);
  assert.ok(Buffer.byteLength(page.text) <= maxPageBytes);
  assert.equal(page.endLine, 65);
  assert.equal(page.text.split('\n').length, 65);
  assert.equal(page.nextLine, 66);
  const huge = readPage('huge.ts', `${'中'.repeat(30_000)}\nnext`, 1, 400);
  assert.equal(huge.lineTruncated, true);
  assert.ok(Buffer.byteLength(huge.text) <= maxPageBytes);
  assert.ok(!huge.text.includes('�'));
  assert.equal(huge.nextLine, 2);
});

test('self.edit 多处替换：按原文定位、不重叠、全有或全无，错误码带段号', () => {
  const source = 'const a = 1;\nconst b = 2;\nconst c = 3;\n';
  assert.equal(applyEdits(source, [{ oldText: 'c = 3', newText: 'c = 30' }, { oldText: 'a = 1', newText: 'a = 10' }]),
    'const a = 10;\nconst b = 2;\nconst c = 30;\n');
  // 替换基于原文：后一段的 oldText 不受前一段的 newText 影响
  assert.equal(applyEdits(source, [{ oldText: 'a = 1', newText: 'b = 2' }, { oldText: 'const b', newText: 'let b' }]),
    'const b = 2;\nlet b = 2;\nconst c = 3;\n');
  const code = (edits: { oldText: string; newText: string }[]) => {
    try { applyEdits(source, edits); return 'ok'; } catch (error) { return (error as { code?: string }).code; }
  };
  assert.equal(code([{ oldText: 'a = 1', newText: '' }, { oldText: 'missing', newText: '' }]), 'edit_not_found.2');
  assert.equal(code([{ oldText: 'const', newText: 'let' }]), 'edit_ambiguous.1');
  assert.equal(code([{ oldText: 'const a = 1;', newText: '' }, { oldText: 'a = 1;\nconst b', newText: '' }]), 'edit_overlap.2');
  assert.equal(describeEpisodeError('edit_not_found.2'), '第 2 处要替换的原文没找到');
  assert.equal(describeEpisodeError('edit_overlap.3'), '第 3 处几处替换的范围重叠');
  assert.equal(describeEpisodeError('line_out_of_range'), '起始行超出文件行数');
});

test('self.edit 和 self.read 经 SDK 宿主：多处替换落盘，失败不改文件并记录错误码，分段读取可续读', async (t) => {
  const dir = tempDir(t);
  const repo = gitFixture(dir);
  const database = join(dir, 'agent.sqlite');
  const tools = Object.fromEntries(['self.edit', 'self.read'].map((name) => [name, { allow: true }]));
  const host = createAgentHost({ database, identity: 'edit-fixture', policy: policy({ maxRisk: 'medium', tools }) });
  const storage = new Storage(database);
  t.after(async () => { await host.close(); storage.close(); });
  const worktree = new SelfWorkspace(repo.root, join(dir, 'self'), repo.version, storage);
  const registry = new ToolRegistry(host);
  registerEvolution(registry, worktree);
  const source = join(dir, 'source');
  mkdirSync(join(source, 'apps/agent/src'), { recursive: true });
  writeFileSync(join(source, 'apps/agent/src/long.ts'), numbered(450));
  registerSelfInspection(registry, storage, new CodeMap(source), () => ({}));
  await host.start();
  const target = join(worktree.path, modulePath);
  // 结果里还有 evidenceId 等审计字段，这里只比较状态、返回值和错误码
  const outcome = (value: unknown) => {
    const { status, value: returned, code } = value as { status: string; value?: unknown; code?: string };
    return { status, ...(returned === undefined ? {} : { value: returned }), ...(code === undefined ? {} : { code }) };
  };
  const result = await host.run('edits', async (ctx) => {
    const base = readFileSync(target, 'utf8');
    const ok = await ctx.callTool('self.edit', { file: modulePath, edits: [{ oldText: 'fixture = 1', newText: 'fixture = 2' }, { oldText: 'export', newText: 'export /* 改 */' }] });
    assert.deepEqual(outcome(ok), { status: 'completed', value: { file: modulePath, replaced: 2 } });
    const edited = readFileSync(target, 'utf8');
    assert.equal(edited, base.replace('export', 'export /* 改 */').replace('fixture = 1', 'fixture = 2'));
    const missing = await ctx.callTool('self.edit', { file: modulePath, edits: [{ oldText: 'fixture = 2', newText: 'fixture = 3' }, { oldText: 'absent', newText: '' }] });
    assert.deepEqual(outcome(missing), { status: 'failed', code: 'edit_not_found.2' });
    assert.equal(readFileSync(target, 'utf8'), edited);
    assert.deepEqual(outcome(await ctx.callTool('self.edit', { file: modulePath, text: 'x', edits: [{ oldText: 'fixture', newText: 'y' }] })),
      { status: 'failed', code: 'invalid_arguments.edits' });
    assert.deepEqual(outcome(await ctx.callTool('self.edit', { file: modulePath })),
 { status: 'failed', code: 'invalid_arguments.text' });
    assert.equal((await ctx.callTool('self.edit', { file: modulePath, edits: [] })).status, 'denied');
    // 旧形式（text + replace）照常可用
    assert.equal((await ctx.callTool('self.edit', { file: modulePath, text: 'fixture = 4', replace: 'fixture = 2' })).status, 'completed');
    assert.match(readFileSync(target, 'utf8'), /fixture = 4/);

    const first = await ctx.callTool<{ nextLine?: number; totalLines: number }>('self.read', { file: 'apps/agent/src/long.ts' });
    assert.equal(first.status === 'completed' && first.value.nextLine, 401);
    const rest = await ctx.callTool<{ nextLine?: number; text: string }>('self.read', { file: 'apps/agent/src/long.ts', line: 401 });
    assert.equal(rest.status === 'completed' && rest.value.nextLine, undefined);
    assert.equal(rest.status === 'completed' && rest.value.text.split('\n').at(-1), 'line 450');
    assert.deepEqual(outcome(await ctx.callTool('self.read', { file: 'apps/agent/src/long.ts', line: 451 })),
 { status: 'failed', code: 'line_out_of_range' });
  });
  assert.equal(result.status, 'completed', JSON.stringify(result));
});
