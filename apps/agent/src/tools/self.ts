import { learningUpdateSchema, recordAgentEvent, selfNoteSchema, updateLearning } from '@perennis/agent';
import type { CodeMap } from '@perennis/agent';
import type { JsonValue } from '@perennis/protocol';
import type { Storage } from '@perennis/storage';
import { toolError } from './errors.ts';
import { defineTool, parameters, zodParameters } from './registry.ts';
import type { ToolRegistry } from './registry.ts';

export function registerSelfInspection(registry: ToolRegistry, storage: Storage, code: CodeMap, inspect: () => JsonValue) {
  registry.add(defineTool('self.inspect', {
    description: 'Read identity, available capabilities, learning agenda, and cited self notes.',
    parameters: parameters({}), risk: 'read', idempotent: true,
    async execute() { return { value: inspect() }; },
  }));
  registry.add(defineTool('self.map', {
    description: 'List source modules, tool and event locations, and test references.',
    parameters: parameters({ toolsOnly: { type: 'boolean' } }, []), risk: 'read', idempotent: true,
    async execute({ toolsOnly }: { toolsOnly?: boolean }) {
      const snapshot = code.snapshot();
      const tools = Object.fromEntries(registry.tools.flatMap(({ name }) => snapshot.tools[name] ? [[name, snapshot.tools[name]]] : []));
      return { value: toolsOnly ? { tools } : { ...snapshot, tools } };
    },
  }));
  registry.add(defineTool('self.read', {
    description: 'Read a relative source file in pages of up to 400 lines (64 KiB). '
      + 'The result reports totalLines; when more remains it carries nextLine and a notice: call self.read again with line=nextLine.',
    parameters: parameters({ file: { type: 'string' }, line: { type: 'integer', minimum: 1 }, count: { type: 'integer', minimum: 1, maximum: 400 } }, ['file']),
    risk: 'read', idempotent: true,
    async execute({ file, line = 1, count = 400 }: { file: string; line?: number; count?: number }) {
      return { value: readPage(file, code.read(file), line, count) };
    },
  }));
  registry.add(defineTool('self.search', {
    description: 'Find literal text or symbols in source and policy files.',
    parameters: parameters({ query: { type: 'string', minLength: 1, maxLength: 200 } }), risk: 'read', idempotent: true,
    async execute({ query }: { query: string }) { return { value: code.search(query) };
    },
  }));
  registry.add(defineTool('self.note', {
    description: 'Store a module explanation. Each statement needs exact source citations.',
    parameters: zodParameters(selfNoteSchema),
    risk: 'low', idempotent: false,
    async execute(args, ctx) {
      const note = code.validateNote(args);
      return { value: { eventId: recordAgentEvent(storage, 'app.self.noted', note, ctx.runId) } };
    },
  }));
  registry.add(defineTool('learning.update', {
    description: 'Add or update a learning agenda item. route is knowledge (learn by research), tool (needs a new tool) or operator (only the operator can grant it). '
      + 'Optional probe proves a tool was learned: { "description": "<what it shows>", "check": "<JSON string: {\\"args\\":{...},\\"equals\\":<expected result>}>" }. '
      + 'You may set status to learning or abandoned; acquired is set by the system after the probe passes.',
    parameters: zodParameters(learningUpdateSchema), risk: 'low', idempotent: false,
    async execute(args, ctx) { return { value: { learningId: updateLearning(storage, args, ctx.runId) } }; },
  }));
}

export const maxPageBytes = 65_536;

/**
 * 分段读取：从第 line 行起最多取 count 行，且整页不超过 maxPageBytes 字节（按整行截断）。
 * 还有剩余时给出 nextLine 和续读提示，模型照提示再调一次即可读完，不会悄悄丢掉后半部分
 */
export function readPage(file: string, source: string, line: number, count: number) {
  const lines = source.split('\n');
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  const totalLines = source === '' ? 0 : lines.length;
  if (line > Math.max(totalLines, 1)) throw toolError('line_out_of_range', `File has ${totalLines} lines`);
  const page: string[] = [];
  let bytes = 0;
  let lineTruncated = false;
  for (const text of lines.slice(line - 1, line - 1 + count)) {
    const size = Buffer.byteLength(text) + (page.length ? 1 : 0);
    if (bytes + size > maxPageBytes) {
      // 单行就超出上限时只截这一行的前缀，保证每次至少前进一行
      if (!page.length) {
        page.push(Buffer.from(text).subarray(0, maxPageBytes).toString('utf8').replace(/\uFFFD$/, ''));
        lineTruncated = true;
      }
      break;
    }
    page.push(text);
    bytes += size;
  }
  const endLine = totalLines ? line + page.length - 1 : 0;
  return {
    file, line, endLine, totalLines, text: page.join('\n'),
    ...(lineTruncated ? { lineTruncated } : {}),
    ...(endLine < totalLines ? { nextLine: endLine + 1,
      notice: `Showing lines ${line}-${endLine} of ${totalLines}. Call self.read with line=${endLine + 1} to continue.` } : {}),
  };
}
