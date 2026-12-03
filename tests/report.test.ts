import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bootstrapRatio, jaccard, noveltyByReceipt, redundancyThreshold, shingles } from '../apps/lab/src/index.ts';

test('the bootstrap ratio interval is reproducible and centred on the efficiency ratio', () => {
  const base = [{ goals: 10, cost: 100 }, { goals: 12, cost: 110 }, { goals: 8, cost: 90 }, { goals: 11, cost: 105 }];
  const same = bootstrapRatio(base, base);
  assert.ok(Math.abs(same.point - 1) < 1e-9);
  assert.ok(same.low <= 1 && same.high >= 1);
  assert.deepEqual(bootstrapRatio(base, base), same);

  const twice = bootstrapRatio(base.map((unit) => ({ ...unit, goals: unit.goals * 2 })), base);
  assert.ok(Math.abs(twice.point - 2) < 1e-9);
  assert.ok(twice.low > 1.5 && twice.high < 2.6, JSON.stringify(twice));
  assert.equal(twice.resamples, 2000);
});

test('v2 shingles use the citation normalization and exact Jaccard on word pairs', () => {
  assert.deepEqual([...shingles('Node “22”  LTS a released')], ['node 22', '22 lts', 'lts released']);
  assert.deepEqual([...shingles('Single')], ['single']);
  assert.equal(jaccard(shingles('a b c d e'), shingles('a b c d e')), 0);
  assert.equal(jaccard(shingles('one two three four'), shingles('one two three four')), 1);
  assert.equal(jaccard(shingles('one two three'), shingles('two three four')), 1 / 3);
  assert.equal(redundancyThreshold, 0.6);
});

test('v2 novelty counts only snapshots that the knowledge base did not already cover', () => {
  const base = 'Kubernetes v1.37.3 fixes the scheduler deadlock on nodes with many pods and patches the kubelet credential leak';
  const texts: Record<string, string> = {
    a: base,
    // 平行补丁：只有版本号不同，词对 Jaccard 远高于 τ
    b: base.replace('v1.37.3', 'v1.36.7'),
    c: 'SQLite 3.52 changes the default journal mode to WAL for new databases created by the command line shell',
    d: 'pnpm 11 removes the deprecated store layout and requires Node 22 or newer for every workspace command',
  };
  const receipts = [
    { id: 'r1', day: 'd1', path: 'notes/k8s.md', citations: ['a'] },
    // 同一快照写进另一篇笔记：已覆盖
    { id: 'r2', day: 'd1', path: 'notes/k8s-copy.md', citations: ['a'] },
    // 近重复并入已有笔记：冗余
    { id: 'r3', day: 'd1', path: 'notes/k8s.md', citations: ['a', 'b'] },
    // 对已有笔记的实质更新：新内容
    { id: 'r4', day: 'd2', path: 'notes/k8s.md', citations: ['a', 'b', 'c'] },
    // 新笔记
    { id: 'r5', day: 'd2', path: 'notes/pnpm.md', citations: ['d'] },
    // 正文读不到：保守按冗余处理
    { id: 'r6', day: 'd2', path: 'notes/missing.md', citations: ['x'] },
  ];
  const novel = noveltyByReceipt(receipts, (sha) => texts[sha]);
  assert.deepEqual(Object.fromEntries(novel), { r1: ['a'], r2: [], r3: [], r4: ['c'], r5: ['d'], r6: [] });
  // 改写笔记、丢掉旧引用不会让旧快照重新变成“新知识”
  const rewrite = noveltyByReceipt([
    { id: 'r1', day: 'd1', path: 'notes/k8s.md', citations: ['a'] },
    { id: 'r2', day: 'd1', path: 'notes/k8s.md', citations: ['c'] },
    { id: 'r3', day: 'd1', path: 'notes/k8s.md', citations: ['a', 'c'] },
  ], (sha) => texts[sha]);
  assert.deepEqual(Object.fromEntries(rewrite), { r1: ['a'], r2: ['c'], r3: [] });
});
