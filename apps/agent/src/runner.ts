import { readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  activeGoal, CodeMap, codeVersion, episodeNarrative, events, IdleBackoff, idleSignals, narrativeTime,
  recordAgentEvent, recordOperatorReply, runEpisode, selfModel, setGoal, unreadOperatorMessages,
} from '@perennis/agent';
import { connectMcp } from '@perennis/mcp';
import type { McpBridge, McpServerConfig } from '@perennis/mcp';
import { requireModelProfile } from '@perennis/protocol';
import type { CognitionProvider, JsonValue, VerifiedModelProfile } from '@perennis/protocol';
import { cassetteFetch, MockCognitionProvider, PiCognitionProvider } from '@perennis/providers';
import { createAgentHost, loadPolicy, pendingApprovals } from '@perennis/sdk';
import { Storage } from '@perennis/storage';
import { registerBootstrap, selfCheckModel } from './bootstrap.ts';
import { root } from './config.ts';
import { capabilityCatalog, effectivePolicy, policyPath, toolInventory } from './inspection.ts';
import { approvalNotifier } from './notification.ts';
import type { AgentConfig, Stage } from './config.ts';
import { registerActions } from './tools/actions.ts';
import { registerEvolution, SelfWorkspace } from './tools/evolution.ts';
import { registerOperator } from './tools/operator.ts';
import { Credentials } from './tools/credentials.ts';
import { sandbox } from './tools/sandbox.ts';
import type { Sandbox } from './tools/sandbox.ts';
import { ScopedFiles } from './tools/files.ts';
import { ToolRegistry } from './tools/registry.ts';
import { messageSender, registerRequests } from './tools/requests.ts';
import type { MessageSender } from './tools/requests.ts';
import { registerLearned } from './tools/learned.ts';
import { registerReadOnly } from './tools/readonly.ts';
import { registerSelfInspection } from './tools/self.ts';
import { fetchPage, registerWeb, webSearch } from './tools/web.ts';
import type { SearchProvider } from './tools/web.ts';

async function model(config: AgentConfig['model'], network: AgentConfig['network'], transport: typeof fetch): Promise<CognitionProvider> {
  if (config.mode === 'gateway') {
    if (network !== 'configured') throw new Error('The gateway model requires explicit configured network mode');
    const profile = (await import(pathToFileURL(resolve(config.profileModule)).href)).default as VerifiedModelProfile | undefined;
    const apiKey = config.credentialEnv ? process.env[config.credentialEnv] : undefined;
    if (config.credentialEnv && !apiKey) throw new Error('The configured model credential is unavailable');
    return new PiCognitionProvider({ gatewayUrl: config.endpoint, modelId: config.modelId, apiKey,
      modelProfile: requireModelProfile(config.modelId, profile), fetch: transport,
      ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }) });
  }
  if (config.mode === 'cassette') {
    return new PiCognitionProvider({ gatewayUrl: config.endpoint, modelId: config.modelId,
      fetch: cassetteFetch({ dir: config.directory, mode: 'replay' }),
      modelProfile: { id: 'agent-cassette-utf8-v1', modelId: config.modelId, contextWindow: 200_000, maxOutputTokens: 8192,
        countInput: (text) => Buffer.byteLength(text), countText: (text) => Buffer.byteLength(text) } });
  }
  return new MockCognitionProvider(({ prompt, turn }) => {
    if (prompt.startsWith('PLAN:')) return { text: JSON.stringify({
      strategyId: 'inspect-ledger', rationale: 'Establish current confirmed progress.',
      steps: [{ tool: 'ledger.read', purpose: 'Read confirmed progress.' }],
      prediction: { outcome: 'Ledger is readable', successCriteria: 'ledger.read completed', confidence: 1, expectedProgressUsd: '0' },
    }) };
    if (prompt.startsWith('EXECUTE:') && turn === 0) return { toolCalls: [{ name: 'ledger.read', args: {} }] };
    return { text: JSON.stringify({ succeeded: true, predictionError: '', lesson: 'Progress follows the ledger.',
      strategyUpdate: 'continue', capabilityGaps: [] }) };
  });
}

const offlineFetch: typeof fetch = async () => new Response('Fixture page', { headers: { 'content-type': 'text/plain' } });

export interface AgentAdapters { provider?: CognitionProvider; search?: SearchProvider; fetch?: typeof fetch; sandbox?: Sandbox; credentials?: Credentials; browser?: McpServerConfig; message?: MessageSender }

export async function openAgent(config: AgentConfig, stage: Stage, options: { restartStopped?: boolean; adapters?: AgentAdapters } = {}) {
  const basePolicy = loadPolicy(policyPath(config, stage));
  const policy = effectivePolicy(basePolicy, stage);
  const transport = options.adapters?.fetch ?? (config.network === 'configured' ? fetch : offlineFetch);
  const provider = options.adapters?.provider ?? await model(config.model, config.network, transport);
  const version = codeVersion(root);
  const workspace = new ScopedFiles(config.workspace);
  const snapshots = new ScopedFiles(join(dirname(config.database), 'agent-snapshots'));
  const storage = new Storage(config.database, { create: true });
  const host = createAgentHost({ database: config.database, identity: config.identity, policy, restartStopped: options.restartStopped,
    approvalTimeoutMs: config.approvalTimeoutMs, onApprovalRequested: approvalNotifier(config.approvalWebhookEnv, transport) });
  const credentials = options.adapters?.credentials ?? new Credentials('secrets',
    [config.search.credentialEnv ?? 'BRAVE_SEARCH_KEY', ...(config.approvalWebhookEnv ? [config.approvalWebhookEnv] : []),
      ...(config.model.mode === 'gateway' && config.model.credentialEnv ? [config.model.credentialEnv] : [])]);
  const registry = new ToolRegistry(host, credentials);
  const executor = stage !== 's1' ? options.adapters?.sandbox ?? sandbox(config.sandbox, workspace.root, config.dockerImage) : undefined;
  const catalog = capabilityCatalog();
  let code: CodeMap;
  const inspect = (includeOperator = true) => selfModel(storage, policy,
    includeOperator ? registry.tools : registry.tools.filter(({ name }) => name !== 'operator.reply'), catalog, {
    identity: config.identity, database: isAbsolute(config.database) ? basename(config.database) : config.database,
    stage, sandbox: config.sandbox, model: provider.modelId, codeVersion: version,
  }, code);
  const search = options.adapters?.search ?? (config.network === 'configured' || options.adapters?.fetch ?
    webSearch(config.search, transport) : async () => []);
  let browser: McpBridge | undefined;
  try {
    const browserConfig = options.adapters?.browser ?? config.browser;
    if (stage !== 's1' && browserConfig) {
      browser = await connectMcp({ servers: [{ ...browserConfig, name: 'browser' }] });
      browser.register({ registerTool: (tool) => registry.add(tool) });
    }
    const self = stage === 's3' ? new SelfWorkspace(root, config.selfDirectory ?? 'self', version, storage) : undefined;
    code = new CodeMap(self?.path ?? root);
    registerSelfInspection(registry, storage, code, inspect);
    if (self) {
      registerEvolution(registry, self);
      registerBootstrap(registry, storage, root, config, version);
      await registerLearned(registry, root);
    }
    registerReadOnly(registry, storage, workspace, code, snapshots);
    const page = fetchPage(transport, (hash, text) => snapshots.write(`${hash}.txt`, String(credentials.redact(text))));
    registerWeb(registry, search, page);
    if (executor) {
      registerActions(registry, { workspace, executor, credentials, credentialOrigins: config.credentialOrigins ?? {}, transport, page });
      const send = options.adapters?.message ?? (config.network === 'configured'
        ? messageSender(config.messages ?? {}, transport, credentials) : async () => ({ sent: false }));
      registerRequests(registry, storage, send);
    }
    registerOperator(registry, storage);
    if (!activeGoal(storage) && !events(storage, 'app.goal.set').length) {
      setGoal(storage, JSON.parse(readFileSync(join(root, 'config/agent/default-goal.json'), 'utf8')));
    }
    await host.start();
    recordAgentEvent(storage, 'app.agent.inventory', {
      stage, sandbox: config.sandbox, model: provider.modelId, codeVersion: version, tools: toolInventory(registry.tools),
    });
    return {
      host, storage, inspect, registry, code, version,
      episode: () => runEpisode({
        host, storage, provider, codeVersion: version, tools: registry.tools.map((tool) => tool.name),
        run: { maxDurationMs: config.episodeMaxMs }, pauseAfter: config.strategyPauseEpisodes,
        ...(config.modelLimits ? { modelLimits: config.modelLimits } : {}),
        observeSelf: (includeOperator) => {
          const { identity, capabilities, learning, calibration, failureModes, staleNotes } = inspect(includeOperator);
          return JSON.parse(JSON.stringify({ identity: { ...identity, strategyHistory: identity.strategyHistory.slice(-10) },
            capabilities, learning: learning.slice(0, 5), calibration: { brier: calibration.brier, samples: calibration.samples },
            accountCredentials: events(storage, 'app.account.fulfilled').slice(-10).map(({ payload }) => payload),
            failureModes, staleNotes: staleNotes.slice(0, 10),
            pendingApprovals: pendingApprovals(storage).map(({ callId, tool, expiresAt }) => ({ callId, tool, expiresAt })),
            approvalOutcomes: events(storage, 'action.approved', 'action.rejected', 'action.approval_expired', 'action.approval_cancelled')
              .slice(-5).map(({ type, payload }) => ({ type, callId: (payload as { callId: string }).callId })) })) as JsonValue;
        },
      }),
      async close() { await host.close(); storage.close(); await Promise.all([executor?.close?.(), browser?.close()]); },
    };
  } catch (error) {
    await host.close();
    storage.close();
    await Promise.all([executor?.close?.(), browser?.close()]);
    throw error;
  }
}

export async function launchAgent(config: AgentConfig, stage: Stage, once: boolean, restartStopped: boolean,
  options: { adapters?: AgentAdapters; signal?: AbortSignal } = {}) {
  const agent = await openAgent(config, stage, { restartStopped, adapters: options.adapters });
  const { storage } = agent;
  const lifecycle = { pid: process.pid, codeVersion: agent.version };
  recordAgentEvent(storage, 'app.agent.started', lifecycle);
  const stopped = new AbortController();
  const signal = options.signal ? AbortSignal.any([stopped.signal, options.signal]) : stopped.signal;
  const stop = () => stopped.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const idle = !once && config.idleBackoff?.enabled !== false
    ? new IdleBackoff(config.intervalMs, config.idleBackoff ?? {}, idleSignals(storage)) : null;
  let lastWake: string | undefined;
  const interval = () => idle?.interval ?? config.intervalMs;
  const observeIdle = () => {
    if (!idle) return null;
    const change = idle.observe(idleSignals(storage));
    if (change?.resumed) recordAgentEvent(storage, 'app.agent.resumed', { reason: change.reason, intervalMs: idle.baseInterval });
    return change;
  };
  try {
    while (!signal.aborted) {
      const { mode, online } = agent.host.status();
      if (!online || mode === 'stopped') return { status: 'stopped' };
      let endedAt = Date.now();
      if (mode === 'running') {
        observeIdle();
        const result = await agent.episode();
        if (once) return { status: result.status, ...('value' in result ? { episode: result.value.status } : {}) };
        const terminal = storage.db.prepare(`
          SELECT timestamp FROM events WHERE type='run.finished' AND json_extract(payload,'$.runId')=? ORDER BY seq DESC LIMIT 1
        `).get(result.runId);
        endedAt = Number(terminal?.timestamp ?? Date.now());
        if (idle) {
          const changed = observeIdle();
          const narrative = episodeNarrative(storage, result.runId);
          const notice = idle.complete(narrative, changed !== null);
          if (notice) storage.transaction(() => {
            recordAgentEvent(storage, 'app.agent.idle', { ...notice });
            recordOperatorReply(storage, result.runId,
              `我在等你：${notice.reason}；下一轮 ${narrativeTime(endedAt + notice.nextIntervalMs)}`);
          });
        }
      } else if (once) return { status: 'paused' };

      let deadline = endedAt + interval();
      while (!signal.aborted && Date.now() < deadline) {
        if (agent.host.status().mode === 'stopped') return { status: 'stopped' };
        await sleep(Math.max(0, Math.min(1000, deadline - Date.now())), undefined, { signal }).catch((error) => {
          if (!signal.aborted) throw error;
        });
        if (signal.aborted) break;
        if (observeIdle()?.resumed) deadline = endedAt + interval();
        if (agent.host.status().mode === 'running') {
          const [message] = unreadOperatorMessages(storage, 1, true);
          if (message && message.messageId !== lastWake) {
            lastWake = message.messageId;
            recordAgentEvent(storage, 'app.agent.woken', { messageId: message.messageId });
            break;
          }
        }
      }
    }
    return { status: 'stopped' };
  } finally {
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
    await agent.close();
    const closed = new Storage(config.database);
    try { recordAgentEvent(closed, 'app.agent.closed', lifecycle); } finally { closed.close(); }
  }
}

export async function runSelfCheck(config: AgentConfig) {
  const check = selfCheckModel();
  const agent = await openAgent(config, 's3', { adapters: { provider: check.provider } });
  try {
    const state = await agent.episode();
    if (state.status !== 'completed' || state.value.status !== 'reflected') throw new Error('Child self-check episode failed');
    return check.result();
  } finally { await agent.close(); }
}
