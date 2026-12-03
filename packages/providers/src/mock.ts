import { ModelBudgetError, requireModelProfile } from '@perennis/protocol';
import type { CognitionProvider, CognitionRequest, CognitionResult, JsonValue, ModelRequestUsage, VerifiedModelProfile } from '@perennis/protocol';
import { prepareDispatch, systemPrompt } from './model-dispatch.ts';

export interface MockToolCall {
  name: string;
  args: unknown;
}

/** 模拟模型的一次回复：要么调用工具，要么给出最终文本 */
export type MockStep = { toolCalls: MockToolCall[] } | { text: string };

export interface MockToolOutcome {
  name: string;
  callId: string;
  /** 工具返回值；被拒绝或执行出错时为 undefined */
  result?: JsonValue;
  /** 拒绝原因或错误信息 */
  error?: string;
}

export interface MockTurn {
  prompt: string;
  /** 从 0 开始的模型请求序号 */
  turn: number;
  toolNames: readonly string[];
  /** 上一轮工具调用的结果，第一轮为空 */
  outcomes: readonly MockToolOutcome[];
}

export type MockScript = (turn: MockTurn) => MockStep;

const maxTurns = 8;

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * 不经网络、按脚本回复的认知组件，用于测试和实验流水线。
 * 与真实 provider 遵守同一套约定：每次“请求”前调用 beforeModelRequest，工具执行前调用 checkTool，
 * 结束时调用一次 reportUsage。
 */
export class MockCognitionProvider implements CognitionProvider {
  readonly modelId: string;
  readonly supportsPreparedRequests = true;
  readonly modelProfile: VerifiedModelProfile;
  private readonly script: MockScript;

  constructor(script: MockScript, modelId = 'mock', profile?: VerifiedModelProfile) {
    this.script = script;
    this.modelId = modelId;
    this.modelProfile = profile ?? {
      id: 'mock-utf8-v1', modelId, contextWindow: 200_000, maxOutputTokens: 8_192,
      countInput: (body) => Buffer.byteLength(body), countText: (text) => Buffer.byteLength(text),
    };
  }

  async reason(request: CognitionRequest): Promise<CognitionResult> {
    const usage: ModelRequestUsage[] = [];
    let outcomes: MockToolOutcome[] = [];
    const messages: unknown[] = [{ role: 'system', content: systemPrompt }, { role: 'user', content: request.prompt }];
    try {
      for (let turn = 0; turn < maxTurns; turn += 1) {
        request.signal.throwIfAborted();
        const prepared = request.modelBudget && prepareDispatch({
          model: this.modelId, messages,
          tools: request.tools.map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } })),
        }, requireModelProfile(this.modelId, this.modelProfile), request.modelBudget.remainingOutputTokens()).prepared;
        request.beforeModelRequest(prepared);
        const step = this.script({
          prompt: request.prompt, turn, toolNames: request.tools.map((tool) => tool.name), outcomes,
        });
        const output = JSON.stringify(step);
        const outputTokens = prepared ? this.modelProfile.countText(output) : estimateTokens(output);
        if (prepared && outputTokens > prepared.maxOutputTokens) {
          usage.push({ dispatchId: prepared.dispatchId, inputTokens: prepared.inputTokens,
            outputTokens: prepared.maxOutputTokens, cacheReadTokens: 0 });
          throw new ModelBudgetError('model_budget_exceeded');
        }
        usage.push({
          ...(prepared ? { dispatchId: prepared.dispatchId } : {}),
          inputTokens: prepared?.inputTokens ?? estimateTokens(request.prompt), outputTokens, cacheReadTokens: 0,
        });
        if ('text' in step) {
          return { text: step.text, totalTokens: usage.reduce((sum, item) => sum + item.inputTokens + item.outputTokens, 0) };
        }
        messages.push({ role: 'assistant', tool_calls: step.toolCalls.map((call, index) => ({
          id: `mock_${turn}_${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) },
        })) });
        outcomes = [];
        for (const [index, call] of step.toolCalls.entries()) {
          const callId = `mock_${turn}_${index}`;
          const tool = request.tools.find((candidate) => candidate.name === call.name);
          const denial = tool ? request.checkTool(call.name, callId, call.args) : `Tool not found: ${call.name}`;
          if (denial !== undefined || !tool) {
            outcomes.push({ name: call.name, callId, error: denial });
            continue;
          }
          try {
            outcomes.push({ name: call.name, callId, result: await tool.execute(callId, call.args, request.signal) });
          } catch (error) {
            request.signal.throwIfAborted();
            outcomes.push({ name: call.name, callId, error: error instanceof Error ? error.message : String(error) });
          }
        }
        for (const item of outcomes) messages.push({
          role: 'tool', tool_call_id: item.callId,
          content: item.error ?? JSON.stringify(item.result),
        });
      }
      throw new Error('The mock script did not finish within the turn limit');
    } finally {
      request.reportUsage?.(usage);
    }
  }
}
