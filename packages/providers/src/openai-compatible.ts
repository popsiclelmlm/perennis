import { Agent } from '@earendil-works/pi-agent-core';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { Model } from '@earendil-works/pi-ai';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { ModelBudgetError, requireModelProfile, RetryableCognitionError } from '@perennis/protocol';
import type { CognitionProvider, CognitionRequest, CognitionResult, VerifiedModelProfile } from '@perennis/protocol';
import { prepareDispatch, systemPrompt } from './model-dispatch.ts';

export interface GatewayOptions {
  gatewayUrl: string;
  modelId: string;
  apiKey?: string;
  /** 实际发出 HTTP 请求的函数，默认在调用时取 globalThis.fetch；录制回放时传入 cassetteFetch */
  fetch?: typeof fetch;
  modelProfile?: VerifiedModelProfile;
  /** 单次 reason 的总时限（含工具执行），缺省 90 秒；推理较慢的模型可以放宽 */
  timeoutMs?: number;
}

export class PiCognitionProvider implements CognitionProvider {
  readonly modelId: string;
  readonly supportsPreparedRequests = true;
  readonly modelProfile?: VerifiedModelProfile;
  private readonly model: Model<'openai-completions'>;
  private readonly apiKey: string;
  private readonly transport: typeof fetch;
  private readonly timeoutMs: number;

  constructor({ gatewayUrl, modelId, apiKey, fetch: transport, modelProfile, timeoutMs }: GatewayOptions) {
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 3_600_000)) {
      throw new RangeError('The gateway timeout must be between 1 second and 1 hour');
    }
    this.timeoutMs = timeoutMs ?? 90_000;
    const gateway = new URL(gatewayUrl);
    if (!['http:', 'https:'].includes(gateway.protocol) || gateway.username || gateway.password ||
        gateway.search || gateway.hash) {
      throw new Error('The gateway URL must be an HTTP(S) API base without credentials, query, or fragment');
    }
    if (!modelId.trim()) throw new Error('A model ID is required');
    gateway.pathname = gateway.pathname.replace(/\/+$/, '') || '/v1';
    this.modelId = modelId;
    this.modelProfile = modelProfile && requireModelProfile(modelId, modelProfile);
    this.apiKey = apiKey?.trim() || 'perennis-local';
    this.transport = transport ?? ((input, init) => globalThis.fetch(input, init));
    this.model = {
      id: modelId,
      name: modelId,
      api: 'openai-completions',
      provider: 'perennis-gateway',
      baseUrl: gateway.href,
      input: ['text'],
      contextWindow: this.modelProfile?.contextWindow ?? 500_000,
      maxTokens: this.modelProfile?.maxOutputTokens ?? 2_048,
      reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: {
        maxTokensField: 'max_tokens',
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsReasoningEffort: false,
        supportsStrictMode: false,
      },
    };
  }

  async reason(request: CognitionRequest): Promise<CognitionResult> {
    const profile = request.modelBudget && requireModelProfile(this.modelId, this.modelProfile);
    const dispatchIds: string[] = [];
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(this.timeoutMs)]);
    signal.throwIfAborted();
    const endpoint = `${this.model.baseUrl}/chat/completions`;
    let dispatchFailure: { error: unknown } | undefined;
    let retryableFailure: string | undefined;
    let receivedStream = false;
    const guardedFetch: typeof fetch = async (input, init) => {
      const transportSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const requestSignal = transportSignal ? AbortSignal.any([signal, transportSignal]) : signal;
      try {
        requestSignal.throwIfAborted();
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.href !== endpoint) throw new Error('Unexpected model gateway endpoint');
        if (profile && request.modelBudget) {
          if (typeof init?.body !== 'string') throw new ModelBudgetError('model_profile_unavailable');
          const payload = JSON.parse(init.body) as Record<string, unknown>;
          if (payload.model !== profile.modelId || !Array.isArray(payload.messages) || 'max_completion_tokens' in payload) {
            throw new ModelBudgetError('model_profile_unavailable');
          }
          const { body, prepared } = prepareDispatch(payload, profile, request.modelBudget.remainingOutputTokens());
          request.beforeModelRequest(prepared);
          dispatchIds.push(prepared.dispatchId);
          init = { ...init, body };
        } else request.beforeModelRequest();
      } catch (error) {
        dispatchFailure = { error };
        throw error;
      }
      try {
        const response = await this.transport(input, { ...init, redirect: 'error', signal: requestSignal });
        const { status } = response;
        retryableFailure = status === 408 || status === 429 || status >= 500 ? `gateway_http_${status}` : undefined;
        receivedStream = response.ok;
        return response;
      } catch (error) {
        if (!request.signal.aborted) retryableFailure = 'gateway_transport';
        throw error;
      }
    };

    const tools: AgentTool[] = request.tools.map((tool) => ({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      execute: async (callId, args, toolSignal) => {
        const executionSignal = toolSignal ? AbortSignal.any([signal, toolSignal]) : signal;
        executionSignal.throwIfAborted();
        const result = await tool.execute(callId, args, executionSignal);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
      },
    }));
    const agent = new Agent({
      initialState: {
        systemPrompt,
        model: this.model,
        tools,
      },
      streamFn: (_model, context, options) => streamSimple(this.model, context, {
        ...options,
        apiKey: this.apiKey,
        fetch: guardedFetch,
        maxRetries: 0,
      }),
      toolExecution: 'sequential',
      beforeToolCall: async ({ toolCall, args }) => {
        signal.throwIfAborted();
        const reason = request.checkTool(toolCall.name, toolCall.id, args);
        return reason === undefined ? undefined : { block: true, reason };
      },
    });

    const abort = () => agent.abort();
    signal.addEventListener('abort', abort, { once: true });
    try {
      await agent.prompt(request.prompt);
      request.signal.throwIfAborted();
      if (signal.aborted) throw new RetryableCognitionError('gateway_timeout');
      if (dispatchFailure) throw dispatchFailure.error;
      const messages = agent.state.messages.filter((message) => message.role === 'assistant');
      const answer = messages.at(-1);
      if (!answer || answer.stopReason === 'error' || answer.stopReason === 'aborted') {
        if (retryableFailure || receivedStream) {
          throw new RetryableCognitionError(retryableFailure ?? 'gateway_stream');
        }
        const message = answer?.errorMessage ?? 'The model returned no assistant response';
        throw new Error(message.replaceAll(this.apiKey, '[redacted]'));
      }
      if (answer.stopReason === 'length') throw new Error('The model response reached the output token limit');
      return {
        text: answer.content.filter((part) => part.type === 'text').map((part) => part.text).join(''),
        totalTokens: messages.reduce((total, message) => total + message.usage.totalTokens, 0),
      };
    } finally {
      signal.removeEventListener('abort', abort);
      // 每条助手消息对应一次已返回（含出错）的模型请求；网关未报告用量时记为 0
      const assistant = agent.state.messages.filter((message) => message.role === 'assistant');
      request.reportUsage?.(assistant.flatMap((message, index) => {
        if (profile && (!dispatchIds[index] || message.usage.totalTokens === 0)) return [];
        return [{
          ...(profile ? { dispatchId: dispatchIds[index] } : {}),
          inputTokens: message.usage.input, outputTokens: message.usage.output, cacheReadTokens: message.usage.cacheRead,
        }];
      }));
    }
  }
}
