// B3 验收 3：audit export 加哈希链，audit verify 原样通过、改动任意一行失败
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { verifyAuditText } from '../apps/cli/src/audit.ts';
import { canonicalJson, sha256 } from '../packages/sdk/src/index.ts';
import { readEvents, tempDir } from './sdk/support.ts';
import { runCli } from './support/cli.ts';
import { governedDb } from './support/governed-db.ts';

type Line = Record<string, unknown>;

/** 改完一条记录后从这里开始重算整条链（模拟知道格式的篡改者） */
function rechain(lines: Line[], from: number): string {
  let prev = from === 0 ? '0'.repeat(64) : String(lines[from - 1].hash);
  for (let index = from; index < lines.length; index += 1) {
    const { hash: _hash, ...rest } = lines[index];
    const unsigned = { ...rest, prev };
    prev = sha256(canonicalJson(unsigned));
    lines[index] = { ...unsigned, hash: prev };
  }
  return `${lines.map((line) => canonicalJson(line)).join('\n')}\n`;
}

test('B3 验收 3：audit export 后 audit verify 通过；改动任意一行（含 header 和 footer）都失败并指出行号', async (t) => {
  const dir = tempDir(t);
  const { database } = await governedDb(dir);
  const out = join(dir, 'a.jsonl');
  const exported = await runCli(['audit', 'export', '--db', database, '--out', out]);
  assert.equal(exported.status, 0, exported.stderr);
  const summary = JSON.parse(exported.stdout) as { records: number; head: string; lastSeq: number; redacted: number };
  const events = readEvents(database);
  assert.equal(summary.records, events.length);
  assert.equal(summary.lastSeq, events.at(-1)!.seq);
  assert.equal(summary.redacted, 0);

  const verified = await runCli(['audit', 'verify', out]);
  assert.equal(verified.status, 0, verified.stderr);
  assert.deepEqual(JSON.parse(verified.stdout), { ok: true, records: events.length, lastSeq: summary.lastSeq, head: summary.head, identity: 'minimal-example' });
  assert.equal((await runCli(['audit', 'verify', out, '--head', summary.head])).status, 0);

  const text = readFileSync(out, 'utf8');
  const lines = text.slice(0, -1).split('\n');
  assert.equal(lines.length, events.length + 2, 'header + one line per event + footer');
  const parsed = lines.map((line) => JSON.parse(line) as Line);
  assert.deepEqual([parsed[0].kind, parsed.at(-1)!.kind], ['header', 'footer']);
  // 导出内容就是事件表：类型、因果关系、payload 原样保留
  assert.deepEqual(parsed.slice(1, -1).map((line) => [line.seq, line.type, line.causationId]),
    events.map((event) => [event.seq, event.type, event.causation_id]));

  const rewrite = (index: number, change: (line: Line) => Line) =>
    lines.map((line, position) => (position === index ? canonicalJson(change(parsed[position])) : line)).join('\n') + '\n';
  for (let index = 0; index < lines.length; index += 1) {
    // 1) 改内容但保持规范形式：哈希对不上
    const field = index === 0 ? 'identity' : index === lines.length - 1 ? 'count' : 'timestamp';
    const tampered = rewrite(index, (line) => ({ ...line, [field]: typeof line[field] === 'number' ? Number(line[field]) + 1 : 'someone-else' }));
    const result = verifyAuditText(tampered);
    assert.equal(result.ok, false, `line ${index + 1} edit should fail`);
    assert.equal(!result.ok && result.line, index + 1);
    // 2) 只动空白：不是规范形式
    const spaced = lines.map((line, position) => (position === index ? line.replace(':', ': ') : line)).join('\n') + '\n';
    assert.equal(verifyAuditText(spaced).ok, false, `line ${index + 1} whitespace edit should fail`);
    // 3) 改了这一行并重算它自己的哈希：下一行的 prev 对不上（footer 没有下一行，靠 --head 发现）
    const resealed = rechain(parsed.map((line) => ({ ...line })).map((line, position) =>
      (position === index ? { ...line, [field]: typeof line[field] === 'number' ? Number(line[field]) + 1 : 'someone-else' } : line)), index)
      .split('\n').map((line, position) => (position <= index ? line : lines[position] ?? line)).join('\n');
    const reseal = verifyAuditText(resealed, { head: summary.head });
    assert.equal(reseal.ok, false, `line ${index + 1} resealed should fail`);
  }

  // 每一条 payload 被改都失败
  const payloadLine = parsed.findIndex((line) => line.type === 'action.denied');
  assert.ok(payloadLine > 0);
  const payloadEdit = rewrite(payloadLine, (line) => ({ ...line, payload: { ...(line.payload as object), reason: 'none' } }));
  writeFileSync(join(dir, 'payload.jsonl'), payloadEdit);
  const cli = await runCli(['audit', 'verify', join(dir, 'payload.jsonl')]);
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, new RegExp(`payload\\.jsonl:${payloadLine + 1}: hash does not match`));
});

test('audit verify：删除、插入、调换、截断、追加行都失败；整链重算只能靠 --head 发现', async (t) => {
  const dir = tempDir(t);
  const { database } = await governedDb(dir);
  const out = join(dir, 'a.jsonl');
  const exported = JSON.parse((await runCli(['audit', 'export', '--db', database, '--out', out])).stdout) as { head: string };
  const lines = readFileSync(out, 'utf8').slice(0, -1).split('\n');
  const join_ = (items: string[]) => `${items.join('\n')}\n`;
  const cases: [string, string][] = [
    ['delete an event', join_(lines.filter((_, index) => index !== 5))],
    ['duplicate an event', join_([...lines.slice(0, 5), lines[4], ...lines.slice(5)])],
    ['swap two events', join_([...lines.slice(0, 4), lines[5], lines[4], ...lines.slice(6)])],
    ['drop the footer', join_(lines.slice(0, -1))],
    ['drop the tail', join_([...lines.slice(0, -3), lines.at(-1)!])],
    ['append after footer', join_([...lines, lines[1]])],
    ['missing final newline', lines.join('\n')],
    ['blank line', join_([...lines.slice(0, 3), '', ...lines.slice(3)])],
    ['empty file', ''],
  ];
  for (const [name, text] of cases) assert.equal(verifyAuditText(text).ok, false, name);

  // 知道格式的人改掉一条拒绝记录后从那里重算整条链：链本身自洽，只有和另存的 head 比对才能发现
  const parsed = lines.map((line) => JSON.parse(line) as Line);
  const index = parsed.findIndex((line) => line.type === 'action.denied');
  parsed[index] = { ...parsed[index], type: 'action.completed' };
  const forged = rechain(parsed, index);
  assert.equal(verifyAuditText(forged).ok, true);
  const checked = verifyAuditText(forged, { head: exported.head });
  assert.equal(checked.ok, false);
  assert.match(!checked.ok ? checked.error : '', /chain head/);
});
