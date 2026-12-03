import { MockCognitionProvider } from '@perennis/providers';
import type { MockStep, MockToolCall, MockTurn } from '@perennis/providers';

interface PromptItem {
  observationId: string;
  kind: string;
  title?: string;
  snapshot?: string;
  /** 记忆分诊的提示，只有开记忆的对象才有 */
  memory?: { decision: string; notePath: string; newLines: string[] };
}

/** 从唤醒提示中取出观察列表（单条为 "Observation: {...}"，多条为 "Observations: [...]"） */
function promptItems(prompt: string): PromptItem[] {
  const many = /^Observations: (.*)$/m.exec(prompt);
  if (many) return JSON.parse(many[1]) as PromptItem[];
  const one = /^Observation: (.*)$/m.exec(prompt);
  if (!one) return [];
  const parsed = JSON.parse(one[1]) as PromptItem | string;
  return typeof parsed === 'string' ? [] : [parsed];
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'note';
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * 实验流水线用的确定性“模型”：为每条非噪声的信息源条目提出写笔记目标，读取快照，
 * 用快照第一行作为引文写一条笔记，然后结束。提示中带记忆分诊的“merge”建议时，
 * 改为在同一轮里提出 update_note 目标并用新增的行合并进已有笔记。
 * 它不评判内容，只用来验证运行器、策略和指标；它不会自己发现近重复，因此不开记忆的对象总是新建笔记。
 */
export function labMockProvider(): MockCognitionProvider {
  return scriptedMock(true);
}

/** 旧流程：等目标被接受后，下一轮才读取快照。只用于对比请求数 */
export function labTwoTurnMockProvider(): MockCognitionProvider {
  return scriptedMock(false);
}

/** sameTurn：在提目标的同一轮里读取快照（三组共用的流程） */
function scriptedMock(sameTurn: boolean): MockCognitionProvider {
  let pending: { observationId: string; notePath: string; title: string }[] = [];
  /** 上一轮各次读取在 outcomes 中的位置 */
  let reads: number[] = [];
  const writeNotes = (outcomes: MockTurn['outcomes']): MockToolCall[] => pending.flatMap((item, index) => {
    const result = record(outcomes[reads[index]]?.result);
    const source = typeof result?.untrusted_source === 'string' ? result.untrusted_source : '';
    const snapshot = typeof result?.snapshot === 'string' ? result.snapshot : '';
    const quote = source.split('\n').find((line) => line.trim().length >= 20)?.trim().slice(0, 300);
    if (!quote || !snapshot) return [];
    const id = item.notePath.slice('notes/'.length, -'.md'.length);
    return [{ name: 'write_note', args: {
      observationId: item.observationId,
      path: item.notePath,
      content: `---\nid: ${id}\ntitle: ${item.title}\n---\n\n- ${quote} [^1]\n\n[^1]: snap:${snapshot.slice(0, 16)} "${quote.replaceAll('"', "'")}"\n`,
    } }];
  });
  return new MockCognitionProvider(({ prompt, turn, outcomes, toolNames }: MockTurn): MockStep => {
    const notes = toolNames.includes('write_note');
    if (turn === 0) {
      const items = promptItems(prompt).filter((item) => item.kind === 'feed' && !item.title?.includes('[noise]'));
      const merges = notes ? items.filter((item) => item.memory?.decision === 'merge' && item.memory.newLines.length) : [];
      pending = items.filter((item) => !merges.includes(item)).map((item) => ({
        observationId: item.observationId, title: item.title ?? item.observationId, notePath: `notes/${slug(item.title ?? item.observationId)}.md`,
      }));
      const calls: MockToolCall[] = [];
      reads = [];
      for (const item of pending) {
        calls.push({ name: 'propose_goal', args: {
          observationId: item.observationId,
          title: `Record ${item.title}`.slice(0, 160),
          rationale: 'The source item may contain information worth recording.',
          capability: notes ? 'write_note' : 'read_source_snapshot',
          ...(notes ? { notePath: item.notePath } : {}),
        } });
        if (sameTurn) {
          reads.push(calls.length);
          calls.push({ name: 'read_source_snapshot', args: { observationId: item.observationId } });
        }
      }
      for (const item of merges) {
        const { notePath, newLines } = item.memory!;
        calls.push({ name: 'propose_goal', args: {
          observationId: item.observationId, title: `Merge ${item.title ?? item.observationId}`.slice(0, 160),
          rationale: 'A near-duplicate of a cited source adds a new line.', capability: 'update_note', notePath,
        } }, { name: 'update_note', args: {
          observationId: item.observationId, path: notePath,
          claims: [{ text: newLines[0], quote: newLines[0] }],
        } });
      }
      if (!calls.length) return { text: 'No observation justifies a goal.' };
      return { toolCalls: calls };
    }
    if (turn === 1 && !sameTurn) {
      pending = pending.filter((_item, index) => record(outcomes[index]?.result)?.status === 'accepted');
      reads = pending.map((_item, index) => index);
      if (pending.length) {
        return { toolCalls: pending.map((item) => ({ name: 'read_source_snapshot', args: { observationId: item.observationId } })) };
      }
    }
    if (notes && turn === (sameTurn ? 1 : 2)) {
      const writes = writeNotes(outcomes);
      if (writes.length) return { toolCalls: writes };
    }
    return { text: `Handled ${pending.length} observation(s).` };
  }, 'lab-mock');
}
