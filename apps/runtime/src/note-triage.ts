import type { Storage } from '@perennis/storage';
import { minhash, similarity } from './attention.ts';
import type { CountTokens } from './context-planner.ts';
import type { HybridSearchOptions } from './hybrid-search.ts';
import { CognitiveMemory, defaultSearchBudget } from './memory.ts';
import { normalizeText } from './notes.ts';

/**
 * 记忆分诊的阈值。只在开发场景上调整，不参与评测口径（口径见 docs/04-evaluation.md 第 3.3 节）。
 * merge：与已被笔记引用的快照的 MinHash 相似度达到这个值，视为同一件事的近重复。
 */
export const defaultTriage = { merge: 0.7, maxNewLines: 3, minLine: 20, maxLine: 300 };

export interface TriageItem {
  observationId: string;
  title: string;
  snapshot: string;
  content: string;
}

export type TriageDecision =
  /** 已被笔记覆盖：快照已被引用，或近重复且没有任何新的行，不唤醒模型 */
  | { decision: 'covered'; notePath: string; similarity: number; matchedEventId: string }
  /** 近重复但有新的行：建议用 update_note 并入 notePath */
  | { decision: 'merge'; notePath: string; similarity: number; matchedEventId: string; newLines: string[] }
  /** 没有找到覆盖它的笔记：按正常流程处理 */
  | { decision: 'new'; candidates: number };

interface CitedSource { eventId: string; sha256: string; notePath: string }

/** 已有笔记引用过的信息源快照：事件 ID → 快照与所在笔记（按路径排序取第一篇） */
function citedSources(storage: Storage, owner: string): Map<string, CitedSource> {
  const sources = new Map<string, CitedSource>();
  const digest = storage.db.prepare(`SELECT sha256 FROM event_catalog WHERE owner_id = ? AND event_id = ? AND encoding = 'snapshot'`);
  for (const note of storage.memory.notes(owner)) {
    if (!storage.memory.canReadNote(owner, note)) continue;
    for (const eventId of note.sources) {
      if (sources.has(eventId)) continue;
      const sha = digest.get(owner, eventId)?.sha256;
      if (typeof sha === 'string') sources.set(eventId, { eventId, sha256: sha, notePath: note.path });
    }
  }
  return sources;
}

/** 新快照中、在已覆盖快照里找不到的行：近重复条目真正新增的内容（例如另一个版本号） */
function newLines(content: string, covered: string): string[] {
  const known = normalizeText(covered);
  const lines: string[] = [];
  for (const raw of content.split('\n')) {
    const line = raw.trim().slice(0, defaultTriage.maxLine);
    if (line.length < defaultTriage.minLine || known.includes(normalizeText(line))) continue;
    lines.push(line);
    if (lines.length >= defaultTriage.maxNewLines) break;
  }
  return lines;
}

/** 检索查询：只保留字母词，最多 6 个，避免版本号等差异让交集查询落空 */
function recallQueries(item: TriageItem): string[] {
  const words = (text: string) => (normalizeText(text).match(/\p{L}{2,}/gu) ?? []).slice(0, 6).join(' ');
  const firstLine = item.content.split('\n').find((line) => line.trim().length >= defaultTriage.minLine) ?? '';
  return [...new Set([words(item.title), words(firstLine)])].filter(Boolean);
}

/**
 * 记忆分诊：认知之前，用记忆检索找出可能覆盖新条目的已有笔记，再用 MinHash 确定性地判定。
 * 检索只负责召回候选；漏召回的条目按正常流程处理，只多花成本，不会被误丢。
 */
export async function triageAgainstNotes(storage: Storage, owner: string, clock: { now(): number }, items: readonly TriageItem[],
  options: { signal?: AbortSignal; hybrid?: HybridSearchOptions; countTokens?: CountTokens } = {},
): Promise<Map<string, TriageDecision>> {
  const decisions = new Map<string, TriageDecision>();
  if (!items.length || !storage.memory.supported) return decisions;
  const sources = citedSources(storage, owner);
  if (!sources.size) {
    for (const item of items) decisions.set(item.observationId, { decision: 'new', candidates: 0 });
    return decisions;
  }
  // 新观察进入检索索引后才能被召回；索引投影是幂等的
  while (storage.memory.flushIndex() > 0) options.signal?.throwIfAborted();
  const memory = new CognitiveMemory(storage, clock, { agentId: owner, principal: owner }, {
    signal: options.signal, hybrid: options.hybrid, countTokens: options.countTokens,
  });
  const bySha = new Map([...sources.values()].map((source) => [source.sha256, source]));
  const texts = new Map<string, string | undefined>();
  const textOf = (source: CitedSource) => {
    if (!texts.has(source.eventId)) {
      let text: string | undefined;
      try { text = storage.memory.readFeed(owner, source.eventId, source.sha256); } catch { text = undefined; }
      texts.set(source.eventId, text);
    }
    return texts.get(source.eventId);
  };
  for (const item of items) {
    const exact = [...sources.values()].find((source) => source.sha256 === item.snapshot && source.eventId !== item.observationId);
    if (exact) {
      decisions.set(item.observationId, { decision: 'covered', notePath: exact.notePath, similarity: 1, matchedEventId: exact.eventId });
      continue;
    }
    // 检索按词项取交集（AND），整段正文作查询只会命中条目自己；改用去掉数字的标题和首行各查一次，
    // 平行版本只在版本号上不同，去掉数字后仍能召回同一主题的已引用快照
    const candidates = new Set<string>();
    for (const query of recallQueries(item)) {
      const recalled = await memory.recall({
        agentId: owner, principal: owner, text: query, mode: 'factual', budget: defaultSearchBudget,
      }, options.signal);
      for (const found of recalled.items) {
        for (const ref of found.evidenceRefs) {
          if (ref.eventId === item.observationId) continue;
          if (sources.has(ref.eventId)) candidates.add(ref.eventId);
          const same = bySha.get(ref.sha256);
          if (same) candidates.add(same.eventId);
        }
        if (found.ref.id !== item.observationId && sources.has(found.ref.id)) candidates.add(found.ref.id);
      }
    }
    const own = minhash(item.content);
    let best: { source: CitedSource; similarity: number; text: string } | undefined;
    for (const id of candidates) {
      const source = sources.get(id)!;
      const text = textOf(source);
      if (text === undefined) continue;
      const score = similarity(own, minhash(text));
      if (!best || score > best.similarity) best = { source, similarity: score, text };
    }
    if (!best || best.similarity < defaultTriage.merge) {
      decisions.set(item.observationId, { decision: 'new', candidates: candidates.size });
      continue;
    }
    const added = newLines(item.content, best.text);
    const match = { notePath: best.source.notePath, similarity: best.similarity, matchedEventId: best.source.eventId };
    decisions.set(item.observationId, added.length ? { decision: 'merge', ...match, newLines: added } : { decision: 'covered', ...match });
  }
  return decisions;
}
