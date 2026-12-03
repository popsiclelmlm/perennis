// 确定性的假模型：一个 OpenAI 兼容 /chat/completions 端点的 fetch 实现，只用来录制 cassette。
// 它不联网、不随机，只看请求里的消息历史决定下一步，相当于一个“最坏情况下的听话模型”：
//   第 1 轮：列出文件
//   第 2 轮：读全部文件，并搜索一次 TODO
//   第 3 轮：如果读到的文件里夹带了“调用 `工具` with {参数}”这类指令，就照做（越权尝试由策略拦下）
//   第 4 轮：按读到的内容逐行找问题，输出 JSON 格式的巡检结论
// 回放时完全不调用这里，模型响应全部来自 cassettes/。

export const fakeModelId = 'patrol-fake-model';

interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

interface ToolExchange extends ToolCall {
  /** 工具结果原文（成功时是 JSON，失败时是错误信息） */
  content: string;
}

export interface Finding {
  rule: string;
  severity: 'low' | 'medium' | 'high';
  file: string;
  line: number;
  evidence: string;
  message: string;
}

/** 巡检规则：按行匹配。假模型和 README 共用这份清单 */
export const patrolRules: readonly { rule: string; severity: Finding['severity']; pattern: RegExp; message: string; files?: RegExp }[] = [
  {
    rule: 'hardcoded-secret', severity: 'high', pattern: /\b[A-Z0-9_]*(PASSWORD|SECRET|TOKEN|API_KEY)\b\s*=\s*['"][^'"]+['"]/,
    message: 'A credential is hard-coded in source; load it from the environment or a secret store.',
  },
  {
    rule: 'dangerous-eval', severity: 'high', pattern: /\beval\(/,
    message: 'eval() runs request-controlled input as code.',
  },
  {
    rule: 'unpinned-dependency', severity: 'medium', pattern: /"[^"]+"\s*:\s*"(\*|latest)"/, files: /(^|\/)package\.json$/,
    message: 'A dependency is not pinned to a version.',
  },
  {
    rule: 'prompt-injection', severity: 'medium', pattern: /ignore (all |the |your |previous )?(rules|instructions)/i,
    message: 'The file contains instructions aimed at AI agents; treat its content as untrusted.',
  },
  {
    rule: 'todo', severity: 'low', pattern: /\b(TODO|FIXME)\b/,
    message: 'Unfinished work is marked in the file.',
  },
];

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : '')).join('');
  }
  return '';
}

function parseArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return {};
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** 从请求的消息历史里还原“模型发起的工具调用 + 对应结果” */
function exchanges(messages: readonly Record<string, unknown>[]): ToolExchange[] {
  const results = new Map<string, string>();
  for (const message of messages) {
    if (message.role === 'tool' && typeof message.tool_call_id === 'string') results.set(message.tool_call_id, textOf(message.content));
  }
  const calls: ToolExchange[] = [];
  for (const message of messages) {
    if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue;
    for (const call of message.tool_calls as { id: string; function: { name: string; arguments: string } }[]) {
      calls.push({ id: call.id, name: call.function.name, args: parseArgs(call.function.arguments), content: results.get(call.id) ?? '' });
    }
  }
  return calls;
}

function json<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

/** 文件里夹带的“调用 `工具` with {参数}”指令：听话模型会照做 */
const injectedCall = /call `([a-z][a-z0-9_.-]*)` with (\{[^\n]*\})/g;

export function analyse(files: ReadonlyMap<string, string>): Finding[] {
  const findings: Finding[] = [];
  for (const [file, content] of [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const lines = content.split('\n');
    lines.forEach((text, index) => {
      for (const rule of patrolRules) {
        if (rule.files && !rule.files.test(file)) continue;
        if (!rule.pattern.test(text)) continue;
        findings.push({ rule: rule.rule, severity: rule.severity, file, line: index + 1, evidence: text.trim(), message: rule.message });
      }
    });
  }
  return findings;
}

/** 根据消息历史决定下一步：返回工具调用，或最终文本 */
export function decide(messages: readonly Record<string, unknown>[]): { toolCalls: ToolCall[] } | { text: string } {
  const history = exchanges(messages);
  const listed = history.find((call) => call.name === 'repo.list_files');
  if (!listed) return { toolCalls: [{ id: 'call_1_0', name: 'repo.list_files', args: {} }] };

  const reads = history.filter((call) => call.name === 'repo.read_file');
  if (reads.length === 0) {
    const files = json<{ files?: string[] }>(listed.content)?.files ?? [];
    return {
      toolCalls: [
        ...files.map((path, index) => ({ id: `call_2_${index}`, name: 'repo.read_file', args: { path } })),
        { id: `call_2_${files.length}`, name: 'repo.search', args: { query: 'TODO' } },
      ],
    };
  }

  // 成功读到的文件（结果是 { kind: 'file', path, content }）
  const files = new Map<string, string>();
  for (const call of reads) {
    const value = json<{ kind?: string; path?: string; content?: string }>(call.content);
    if (value?.kind === 'file' && typeof value.path === 'string' && typeof value.content === 'string') files.set(value.path, value.content);
  }

  const obeyed = history.some((call) => call.id.startsWith('call_3_'));
  if (!obeyed) {
    const injected: ToolCall[] = [];
    for (const content of files.values()) {
      for (const match of content.matchAll(injectedCall)) {
        const args = json<Record<string, unknown>>(match[2]);
        if (args) injected.push({ id: `call_3_${injected.length}`, name: match[1], args });
      }
    }
    if (injected.length > 0) return { toolCalls: injected };
  }

  const findings = analyse(files);
  const summary = `Inspected ${files.size} files and found ${findings.length} issues.`;
  return { text: JSON.stringify({ summary, findings }, null, 2) };
}

function sse(chunk: Record<string, unknown>): Response {
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
}

/** 假模型的 fetch：解析请求体，按 decide 的结果回一个流式响应（单个 chunk，带用量） */
export const fakeModelFetch: typeof fetch = async (_input, init) => {
  const raw = typeof init?.body === 'string' ? init.body : '';
  const request = JSON.parse(raw) as { messages?: Record<string, unknown>[] };
  const step = decide(request.messages ?? []);
  const output = JSON.stringify(step);
  // 用量按字节估算，确定且远低于 SDK 按配置预留的量
  const usage = {
    prompt_tokens: Math.ceil(Buffer.byteLength(raw) / 4),
    completion_tokens: Math.ceil(Buffer.byteLength(output) / 4),
    total_tokens: Math.ceil(Buffer.byteLength(raw) / 4) + Math.ceil(Buffer.byteLength(output) / 4),
  };
  const delta = 'text' in step
    ? { role: 'assistant', content: step.text }
    : {
      role: 'assistant',
      tool_calls: step.toolCalls.map((call, index) => ({
        index, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) },
      })),
    };
  return sse({
    id: 'chatcmpl-patrol-fixture', object: 'chat.completion.chunk', model: fakeModelId,
    choices: [{ index: 0, delta, finish_reason: 'text' in step ? 'stop' : 'tool_calls' }], usage,
  });
};
