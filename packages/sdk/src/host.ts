// AgentHost：宿主生命周期与运行租约、工具注册、run、两阶段行动、崩溃恢复、父子预算租约、停止信号。
import { LifeKernel, Scheduler, SystemClock } from '@perennis/kernel';
import type { Clock } from '@perennis/kernel';
import {
  governanceEventTypes as types, ModelBudgetError, newEvent, newId, resourceAmountsSchema, riskLevels, riskRank, toolNamePattern,
} from '@perennis/protocol';
import type { CognitionTool, JsonValue, LifeEvent, ResourceAmounts, RiskLevel } from '@perennis/protocol';
import { BudgetExhaustedError, ConcurrentResourceLedger, defaultModelBudget, ModelBudget } from '@perennis/security';
import { hasLiveSession, Storage } from '@perennis/storage';
import type { RuntimeState } from '@perennis/storage';
import {
  clampTo, dimensions, maxAmounts, sumTotals, toAmounts, toTotals, unboundedCount, unboundedUsdMicros,
} from './amounts.ts';
import type { Totals } from './amounts.ts';
import { approvalDecision, pendingApprovals, requestApproval, requiresApproval } from './approvals.ts';
import { assertSupportedSchema, validateJson } from './json-schema.ts';
import { canonicalJson, findRule, readPolicy, sha256, toolDefinitionSha256 } from './policy.ts';
import type { LoadedPolicy } from './policy.ts';
import type {
  AgentHost, DenialReason, HostOptions, HostStatus, ReasonInput, ReasonResult, RunAbortReason, RunContext, RunOptions,
  RunResult, ToolDefinition, ToolOutcome,
} from './types.ts';

const runCapability = 'sdk.run';
const modelCapability = 'sdk.model';
const toolCapability = (name: string) => `tool.${name}`;
const hourMs = 3_600_000;
const maxTimer = 2_147_483_647;
const approvalPollMs = 100;

type LeaseRow = { id: string; parent_id: string | null; requested: string | null; consumed: string | null; actual: number | null };

/** 授权阶段的拒绝：事务回滚后记一条 action.denied */
class Denial extends Error {
  readonly reason: DenialReason;
  /** 写进 action.denied 的结构化字段，例如 definition_changed 的新旧哈希 */
  readonly data: Record<string, JsonValue>;
  constructor(reason: DenialReason, detail: string, data: Record<string, JsonValue> = {}) {
    super(detail);
    this.reason = reason;
    this.data = data;
  }
}

/** 运行被中止：callTool、reason 在已中止的运行里抛出它，run 据此给出 aborted */
class RunAborted extends Error {
  readonly reason: RunAbortReason;
  constructor(reason: RunAbortReason) {
    super(`Run aborted: ${reason}`);
    this.name = 'AbortError';
    this.reason = reason;
  }
}

interface RegisteredTool {
  definition: ToolDefinition<unknown, JsonValue>;
  reserve: ResourceAmounts;
  timeoutMs: number;
  definitionSha256: string;
}

/** 崩溃恢复时记下的 indeterminate 行动，供 replayIdempotent 重放 */
interface Recovered {
  tool: string;
  idempotent: boolean;
  idempotencyKey: string;
  intendedEventId: string;
  correlationId: string | null;
  args?: JsonValue;
  replayOf?: string;
}

/** 重放调用沿用原幂等键，并在 action.intended 里指向原调用 */
interface ReplayOf {
  idempotencyKey: string;
  intendedEventId: string;
}

interface ReservedIntent {
  leaseId: string;
  reserve: ResourceAmounts;
  eventId: string;
  payload: Record<string, JsonValue>;
  approvalExpiresAt?: number;
}

interface RunState {
  runId: string;
  correlationId: string;
  leaseId: string;
  startedEventId: string;
  expiresAt: number;
  controller: AbortController;
  abortReason?: RunAbortReason;
  finished: boolean;
  callIndex: number;
}

function isTotals(value: unknown): value is ResourceAmounts {
  return resourceAmountsSchema.safeParse(value).success;
}

function leaseUse(row: LeaseRow): Totals {
  const encoded = row.actual === null ? row.requested : row.consumed;
  return toTotals(encoded === null ? { units: 0 } : JSON.parse(encoded) as ResourceAmounts);
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(code) ? code : 'error';
}

function toJsonValue(value: unknown): JsonValue | undefined {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? undefined : JSON.parse(text) as JsonValue;
  } catch {
    return undefined;
  }
}

class Host implements AgentHost {
  private readonly options: HostOptions;
  private readonly storage: Storage;
  private readonly clock: Clock;
  private readonly kernel: LifeKernel;
  private readonly policy: LoadedPolicy;
  private readonly heartbeatMs: number;
  private readonly tools = new Map<string, RegisteredTool>();
  /** 首次使用固定的定义哈希与当前定义不符的工具：工具名 → 固定的哈希 */
  private readonly pinMismatch = new Map<string, string>();
  private readonly runs = new Map<string, { state: RunState; done: Promise<unknown> }>();
  private readonly inflight = new Set<Promise<unknown>>();
  private phase: 'new' | 'started' | 'halted' | 'closing' | 'closed' = 'new';
  private haltReason: RunAbortReason = 'lease_lost';
  private ledger?: ConcurrentResourceLedger;
  private capabilities: ReadonlySet<string> = new Set();
  private sessionId?: string;
  private version = 0;
  private schedulerStop?: AbortController;
  private schedulerDone?: Promise<void>;

  constructor(options: HostOptions) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(options.identity)) throw new Error('Invalid identity');
    const { heartbeatMs = 1_000, leaseMs = 5_000 } = options.timing ?? {};
    for (const value of [heartbeatMs, leaseMs]) {
      if (!Number.isSafeInteger(value) || value < 1 || value > maxTimer) throw new RangeError('Invalid host timing');
    }
    if (options.approvalTimeoutMs !== undefined && (!Number.isSafeInteger(options.approvalTimeoutMs) ||
        options.approvalTimeoutMs < 1 || options.approvalTimeoutMs > maxTimer)) throw new RangeError('Invalid approval timeout');
    if (heartbeatMs >= leaseMs) throw new RangeError('The heartbeat interval must be shorter than the lease');
    this.options = options;
    this.heartbeatMs = heartbeatMs;
    this.policy = readPolicy(options.policy);
    this.clock = options.clock ?? new SystemClock();
    this.storage = new Storage(options.database, { create: true });
    try {
      this.kernel = new LifeKernel(this.storage, this.clock, { sessionLeaseMs: leaseMs });
      const state = this.storage.readRuntime();
      // 日上限由账本按策略检查；runtime_state.daily_budget 设为最大值，避免它再叠加一道单位上限
      if (!state) this.kernel.initialize(options.identity, Number.MAX_SAFE_INTEGER);
      else if (state.identity_id !== options.identity) {
        throw new Error(`Database belongs to identity ${state.identity_id}, not ${options.identity}`);
      }
    } catch (error) {
      this.storage.close();
      throw error;
    }
  }

  registerTool<A, R extends JsonValue>(input: ToolDefinition<A, R>): void {
    if (this.phase !== 'new') throw new Error('Tools must be registered before start');
    const tool = input as unknown as ToolDefinition<unknown, JsonValue>;
    if (typeof tool.name !== 'string' || !toolNamePattern.test(tool.name)) throw new Error(`Invalid tool name ${String(tool.name)}`);
    if (this.tools.has(tool.name)) throw new Error(`Tool ${tool.name} is already registered`);
    if (typeof tool.description !== 'string') throw new Error(`Tool ${tool.name} needs a description`);
    if (tool.parameters?.type !== 'object') throw new Error(`Tool ${tool.name} parameters must be an object schema`);
    assertSupportedSchema(tool.parameters);
    if (!riskLevels.includes(tool.risk)) throw new Error(`Tool ${tool.name} has an invalid risk level`);
    if (typeof tool.idempotent !== 'boolean') throw new Error(`Tool ${tool.name} must declare idempotent`);
    if (typeof tool.execute !== 'function') throw new Error(`Tool ${tool.name} needs an execute function`);
    for (const key of ['riskFromPolicy', 'pinDefinition'] as const) {
      if (tool[key] !== undefined && typeof tool[key] !== 'boolean') throw new Error(`Tool ${tool.name} ${key} must be a boolean`);
    }
    if (tool.currentDefinitionSha256 !== undefined && typeof tool.currentDefinitionSha256 !== 'function') {
      throw new Error(`Tool ${tool.name} currentDefinitionSha256 must be a function`);
    }
    const timeoutMs = tool.timeoutMs ?? 30_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxTimer) throw new RangeError(`Tool ${tool.name} has an invalid timeout`);
    const reserve = resourceAmountsSchema.parse(tool.reserve ?? { units: 1 });
    this.tools.set(tool.name, { definition: tool, reserve, timeoutMs, definitionSha256: toolDefinitionSha256(tool) });
  }

  async start(): Promise<HostStatus> {
    if (this.phase !== 'new') throw new Error('The host can only be started once');
    this.capabilities = new Set([runCapability, modelCapability, ...[...this.tools.keys()].map(toolCapability)]);
    this.ledger = new ConcurrentResourceLedger(this.storage, () => this.clock.now(), this.capabilities, {
      daily: this.policy.policy.budget.daily,
    });
    this.sessionId = this.kernel.claim({ restartStopped: this.options.restartStopped === true });
    this.version = this.kernel.status().version;
    const recovered = this.storage.transaction(() => {
      this.storage.append(newEvent(types.policyLoaded, 'operator', this.clock.now(), {
        version: 2, sha256: this.policy.sha256, source: this.policy.source,
        tools: Object.keys(this.policy.policy.tools).sort(), maxRisk: this.policy.policy.maxRisk,
      }));
      this.pinDefinitions();
      return this.recover();
    });
    this.phase = 'started';
    const scheduler = new Scheduler(this.clock);
    scheduler.every({
      id: 'heartbeat', intervalMs: this.heartbeatMs, timeoutMs: Math.max(this.heartbeatMs, 3_000),
      run: () => this.tick(),
    });
    this.schedulerStop = new AbortController();
    this.schedulerDone = scheduler.run(this.schedulerStop.signal).catch(() => undefined);
    if (this.options.replayIdempotent === true) await this.replay(recovered);
    return this.status();
  }

  async run<T>(name: string, body: (ctx: RunContext) => Promise<T>, options: RunOptions = {}): Promise<RunResult<T>> {
    if (this.phase === 'new' || this.phase === 'closing' || this.phase === 'closed') throw new Error('The host is not started');
    const runId = newId();
    // 先跑一次心跳检查：上次心跳之后发生的 pause / resume / stop 在这里生效
    this.tick();
    if (this.phase === 'halted') return { status: 'aborted', reason: this.haltReason, runId };
    if (!this.permitsActions(this.storage.readRuntime(), this.clock.now())) return { status: 'aborted', reason: this.reasonFromState(), runId };
    const maxDurationMs = options.maxDurationMs ?? hourMs;
    if (!Number.isSafeInteger(maxDurationMs) || maxDurationMs < 1 || maxDurationMs > maxTimer) throw new RangeError('Invalid run duration');
    if (options.budget !== undefined) resourceAmountsSchema.parse(options.budget);
    const correlationId = options.correlationId ?? runId;

    let state: RunState;
    try {
      state = this.storage.transaction(() => {
        const now = this.clock.now();
        const budget = this.runBudget(options.budget);
        if (BigInt(budget.units ?? 0) === 0n) throw new BudgetExhaustedError();
        const expiresAt = now + maxDurationMs;
        const lease = this.ledger!.reserve({
          sessionId: this.sessionId!, capability: runCapability, lane: 'foreground', requestId: runId, expiresAt, amounts: budget,
        }, this.version);
        const startedEventId = this.append(types.runStarted, correlationId, undefined, {
          runId, name, leaseId: lease.id, budget, expiresAt,
        });
        return { runId, correlationId, leaseId: lease.id, startedEventId, expiresAt, controller: new AbortController(), finished: false, callIndex: 0 };
      });
    } catch (error) {
      if (error instanceof BudgetExhaustedError) return { status: 'aborted', reason: 'budget', runId };
      if (error instanceof Error && error.message === 'Runtime does not permit new actions') {
        return { status: 'aborted', reason: this.reasonFromState(), runId };
      }
      throw error;
    }

    const done = this.execute(state, body, maxDurationMs);
    this.runs.set(runId, { state, done });
    try {
      return await done;
    } finally {
      this.runs.delete(runId);
    }
  }

  control(action: 'pause' | 'resume' | 'stop'): HostStatus {
    if (this.phase === 'closed') throw new Error('The host is closed');
    this.kernel.control(action);
    if (this.phase === 'started') this.tick();
    return this.status();
  }

  status(): HostStatus {
    const kernel = this.kernel.status();
    const today = new Date(this.clock.now()).toISOString().slice(0, 10);
    const { db } = this.storage;
    const tops = db.prepare('SELECT id,parent_id,requested,consumed,actual FROM resource_leases WHERE period=? AND parent_id IS NULL AND lane<>\'legacy\'')
      .all(today) as LeaseRow[];
    // 已结算的父租约按实际用量计；进行中的运行按子租约（已结算取实际、未结算取预留）计，不按父租约的占位上限计
    const used = sumTotals(tops.map((row) => row.actual !== null ? leaseUse(row)
      : sumTotals((db.prepare('SELECT id,parent_id,requested,consumed,actual FROM resource_leases WHERE parent_id=?').all(row.id) as LeaseRow[]).map(leaseUse))));
    const indeterminate = db.prepare('SELECT COUNT(*) AS count FROM events WHERE type=?').get(types.actionIndeterminate);
    return {
      identity: kernel.id,
      lifecycle: kernel.lifecycle,
      mode: kernel.mode,
      online: kernel.runtimeOnline,
      budgetToday: { used: toAmounts(used), limit: this.policy.policy.budget.daily },
      indeterminateActions: Number(indeterminate?.count ?? 0),
      policySha256: this.policy.sha256,
    };
  }

  async close(): Promise<void> {
    if (this.phase === 'closed' || this.phase === 'closing') return;
    const started = this.phase === 'started' || this.phase === 'halted';
    this.phase = 'closing';
    for (const { state } of this.runs.values()) this.abortRun(state, 'lease_lost');
    await Promise.allSettled([...this.runs.values()].map(({ done }) => done));
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
    this.schedulerStop?.abort();
    await this.schedulerDone;
    if (started && this.sessionId) this.kernel.release(this.sessionId);
    this.storage.close();
    this.phase = 'closed';
  }

  // ---- 运行 ----

  private async execute<T>(state: RunState, body: (ctx: RunContext) => Promise<T>, maxDurationMs: number): Promise<RunResult<T>> {
    const { runId } = state;
    const timer = new AbortController();
    this.clock.sleep(maxDurationMs, timer.signal).then(() => this.abortRun(state, 'timeout'), () => undefined);
    const ctx: RunContext = {
      runId,
      correlationId: state.correlationId,
      signal: state.controller.signal,
      callTool: <R extends JsonValue>(name: string, args: unknown) => this.callTool(state, name, args) as Promise<ToolOutcome<R>>,
      reason: (input) => this.reason(state, input),
      record: (type, payload) => {
        if (state.finished) throw new Error('The run has finished');
        if (typeof type !== 'string' || !/^app\.[a-zA-Z0-9_.-]{1,64}$/.test(type)) throw new Error('Custom events must use the app.* namespace');
        const value = toJsonValue(payload);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Custom event payloads must be JSON objects');
        return this.storage.transaction(() => this.append(type, state.correlationId, state.startedEventId, value as Record<string, JsonValue>));
      },
    };
    const aborted = new Promise<{ kind: 'aborted' }>((resolve) => {
      if (state.controller.signal.aborted) resolve({ kind: 'aborted' });
      state.controller.signal.addEventListener('abort', () => resolve({ kind: 'aborted' }), { once: true });
    });
    // 运行体可能无视 signal 继续跑：运行在中止时立即结束，之后它发起的调用一律拒绝
    const work = Promise.resolve().then(() => body(ctx))
      .then((value) => ({ kind: 'value' as const, value }), (error: unknown) => ({ kind: 'error' as const, error }));
    const outcome = await Promise.race([work, aborted]);
    timer.abort();

    let result: RunResult<T>;
    if (outcome.kind === 'value') result = { status: 'completed', value: outcome.value, runId };
    else if (outcome.kind === 'aborted' || state.abortReason) result = { status: 'aborted', reason: state.abortReason ?? 'stopped', runId };
    else if (outcome.error instanceof RunAborted) result = { status: 'aborted', reason: outcome.error.reason, runId };
    else if (outcome.error instanceof BudgetExhaustedError ||
        (outcome.error instanceof ModelBudgetError && outcome.error.code === 'model_budget_exceeded')) {
      result = { status: 'aborted', reason: 'budget', runId };
    } else {
      result = { status: 'failed', error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error), runId };
    }
    state.finished = true;
    this.storage.transaction(() => {
      const consumed = this.trySettleParent(state.leaseId, true);
      this.append(types.runFinished, state.correlationId, state.startedEventId, {
        runId, status: result.status,
        ...(result.status === 'aborted' ? { reason: result.reason } : {}),
        ...(result.status === 'failed' ? { error: result.error.slice(0, 500) } : {}),
        consumed: consumed ?? null,
      });
    });
    if (!state.controller.signal.aborted) state.controller.abort(new RunAborted(state.abortReason ?? 'stopped'));
    return result;
  }

  private abortRun(state: RunState, reason: RunAbortReason): void {
    if (state.finished || state.controller.signal.aborted) return;
    state.abortReason = reason;
    state.controller.abort(new RunAborted(reason));
  }

  /** 父租约上限：RunOptions.budget、策略 perRun、当日剩余额度逐维取小；都没有约束的维度用占位上限 */
  private runBudget(requested: ResourceAmounts | undefined): ResourceAmounts {
    const { daily, perRun } = this.policy.policy.budget;
    const state = this.storage.readRuntime()!;
    const dailyCaps = toTotals({ ...daily, units: Math.min(state.daily_budget, daily.units ?? state.daily_budget) });
    const today = new Date(this.clock.now()).toISOString().slice(0, 10);
    // 与账本一致：未结算的顶层租约按预留计
    const rows = this.storage.db.prepare('SELECT id,parent_id,requested,consumed,actual FROM resource_leases WHERE period=? AND parent_id IS NULL')
      .all(today) as LeaseRow[];
    const used = sumTotals(rows.map(leaseUse));
    const budget = toTotals(requested);
    const run = toTotals(perRun);
    const result: Totals = {};
    for (const key of dimensions) {
      const candidates = [budget[key], run[key]];
      if (key === 'units' || daily[key] !== undefined) {
        const remaining = (dailyCaps[key] ?? 0n) - (used[key] ?? 0n);
        candidates.push(remaining > 0n ? remaining : 0n);
      }
      const bounded = candidates.filter((value): value is bigint => value !== undefined);
      const fallback = key === 'usdMicros' ? unboundedUsdMicros : unboundedCount;
      result[key] = bounded.reduce((min, value) => (value < min ? value : min), fallback);
    }
    return toAmounts(result);
  }

  // ---- 两阶段行动 ----

  private async callTool(state: RunState, name: string, args: unknown, replayOf?: ReplayOf): Promise<ToolOutcome> {
    const work = this.callToolInner(state, name, args, replayOf);
    this.inflight.add(work);
    try {
      return await work;
    } finally {
      this.inflight.delete(work);
    }
  }

  private async callToolInner(state: RunState, name: string, args: unknown, replayOf?: ReplayOf): Promise<ToolOutcome> {
    const callId = newId();
    const index = state.callIndex++;
    const argsSha256 = sha256(canonicalJson(args));
    const idempotencyKey = replayOf?.idempotencyKey ?? sha256(`${state.runId}\n${index}\n${name}\n${argsSha256}`).slice(0, 32);
    const tool = this.tools.get(name);

    // 第一阶段：授权、预留子租约、写 action.intended，一个事务提交
    const authorized = this.storage.transaction(() => {
      const { db } = this.storage;
      db.exec('SAVEPOINT sdk_authorize');
      try {
        const intent = this.authorize(state, name, tool, args, { callId, argsSha256, idempotencyKey, replayOf });
        db.exec('RELEASE sdk_authorize');
        return intent;
      } catch (error) {
        db.exec('ROLLBACK TO sdk_authorize; RELEASE sdk_authorize');
        const denial = this.toDenial(error);
        this.append(types.actionDenied, state.correlationId, state.startedEventId, {
          tool: name, callId, runId: state.runId, reason: denial.reason, detail: denial.message, ...denial.data,
        });
        return denial;
      }
    });
    if (authorized instanceof Denial) return { status: 'denied', reason: authorized.reason, detail: authorized.message };

    const registered = tool!;
    const intended = authorized.approvalExpiresAt === undefined ? authorized : await this.waitForApproval(state, registered, authorized);
    if (intended instanceof Denial) return { status: 'denied', reason: intended.reason, detail: intended.message };

    // 第二阶段：在事务外执行；超时、stop 通过 signal 通知工具
    const timeout = new AbortController();
    const timer = new AbortController();
    const signal = AbortSignal.any([state.controller.signal, timeout.signal]);
    const expired = this.clock.sleep(registered.timeoutMs, timer.signal)
      .then(() => { timeout.abort(new Error('Tool timed out')); return { kind: 'timeout' as const }; }, () => new Promise<never>(() => undefined));
    const executed = Promise.resolve()
      .then(() => registered.definition.execute(args, { runId: state.runId, callId, idempotencyKey, signal }))
      .then((result) => ({ kind: 'ok' as const, result }), (error: unknown) => ({ kind: 'error' as const, error }));
    const settled = await Promise.race([executed, expired]);
    timer.abort();

    // 第三阶段：结果与结算在第二个事务里写入；运行已被停止时照样记录
    const { leaseId, reserve, eventId: intendedEventId } = intended;
    const base = { tool: name, callId, runId: state.runId, idempotencyKey };
    const outcome = this.storage.transaction((): ToolOutcome => {
      const fail = (code: string, extra: Record<string, JsonValue> = {}): ToolOutcome => {
        this.append(types.actionFailed, state.correlationId, intendedEventId, { ...base, code, ...extra });
        this.ledger!.settle(leaseId, reserve);
        return { status: 'failed', code };
      };
      if (settled.kind === 'timeout') return fail('timeout');
      if (settled.kind === 'error') {
        const code = signal.aborted && state.controller.signal.aborted ? 'aborted' : errorCode(settled.error);
        return fail(code, { error: settled.error instanceof Error ? settled.error.name : 'Error' });
      }
      const value = toJsonValue(settled.result?.value);
      if (value === undefined) return fail('invalid_result');
      const declared = settled.result.consumed;
      const { amounts: consumed, clamped } = declared !== undefined && isTotals(declared) ? clampTo(declared, reserve) : { amounts: reserve, clamped: false };
      const evidenceId = this.append(types.actionCompleted, state.correlationId, intendedEventId, {
        ...base, result: settled.result.auditResult === undefined ? value : toJsonValue(settled.result.auditResult) ?? null,
        consumed, ...(clamped ? { consumedClamped: true } : {}),
      });
      this.ledger!.settle(leaseId, consumed);
      return { status: 'completed', value, evidenceId };
    });
    if (state.finished) this.storage.transaction(() => this.trySettleParent(state.leaseId));
    return outcome;
  }

  private authorize(state: RunState, name: string, tool: RegisteredTool | undefined, args: unknown,
    ids: { callId: string; argsSha256: string; idempotencyKey: string; replayOf?: ReplayOf }): ReservedIntent {
    const now = this.clock.now();
    if (state.finished || state.controller.signal.aborted) throw new Denial('not_running', 'The run has ended');
    if (!this.permitsActions(this.storage.readRuntime(), now)) throw new Denial('not_running', 'The host does not permit new actions');
    if (!tool) throw new Denial('policy', `Tool ${name} is not registered`);
    const rule = findRule(this.policy.policy, name);
    if (!rule?.allow) throw new Denial('policy', `Tool ${name} is not allowed by the policy`);
    const declared = tool.definition.risk;
    // riskFromPolicy：外部工具的声明（含注解）不参与，策略没写风险就按最高处理
    const risk: RiskLevel = tool.definition.riskFromPolicy === true ? rule.risk ?? 'high'
      : rule.risk !== undefined && riskRank(rule.risk) > riskRank(declared) ? rule.risk : declared;
    if (riskRank(risk) > riskRank(this.policy.policy.maxRisk)) {
      throw new Denial('policy', `Tool ${name} risk ${risk} exceeds maxRisk ${this.policy.policy.maxRisk}`);
    }
    this.checkDefinition(name, tool, rule.definitionSha256);
    const schemaError = validateJson(tool.definition.parameters, args);
    const validation = schemaError ?? tool.definition.validateArguments?.(args);
    if (validation) throw new Denial('schema', validation);
    this.checkRate(name, rule.maxPerHour, now);
    const reserve = maxAmounts(tool.reserve, rule.reserve);
    const approval = requiresApproval(this.policy.policy, rule, risk);
    const lease = this.ledger!.reserve({
      sessionId: this.sessionId!, capability: toolCapability(name), lane: 'foreground', requestId: ids.callId,
      parentLeaseId: state.leaseId, expiresAt: approval ? state.expiresAt : Math.min(now + tool.timeoutMs, state.expiresAt), amounts: reserve,
    }, this.version);
    const recordArgs = this.options.replayIdempotent === true && tool.definition.idempotent ? toJsonValue(args) : undefined;
    const payload: Record<string, JsonValue> = {
      tool: name, callId: ids.callId, runId: state.runId, idempotencyKey: ids.idempotencyKey, argsSha256: ids.argsSha256,
      risk, idempotent: tool.definition.idempotent, leaseId: lease.id, reserve,
      ...(recordArgs === undefined ? {} : { args: recordArgs }),
      ...(ids.replayOf ? { replayOf: ids.replayOf.intendedEventId } : {}),
    };
    if (approval) {
      const expiresAt = now + (this.options.approvalTimeoutMs ?? 24 * hourMs);
      const eventId = requestApproval(this.storage, {
        tool: name, callId: ids.callId, runId: state.runId, idempotencyKey: ids.idempotencyKey, risk,
        idempotent: tool.definition.idempotent, leaseId: lease.id, args: toJsonValue(args) ?? null,
        rationale: 'Effective policy requires operator approval', expiresAt,
      }, { now, correlationId: state.correlationId, causationId: state.startedEventId });
      return { leaseId: lease.id, reserve, eventId, payload, approvalExpiresAt: expiresAt };
    }
    const eventId = this.append(types.actionIntended, state.correlationId, state.startedEventId, payload);
    return { leaseId: lease.id, reserve, eventId, payload };
  }

  private checkRate(name: string, maxPerHour: number | undefined, now: number): void {
    if (maxPerHour === undefined) return;
    const recent = this.storage.db.prepare(`
      SELECT COUNT(*) AS count FROM events WHERE type=? AND timestamp>? AND json_extract(payload,'$.tool')=?
    `).get(types.actionIntended, now - hourMs, name);
    if (Number(recent?.count ?? 0) >= maxPerHour) throw new Denial('rate_limit', `Tool ${name} reached ${maxPerHour} calls per hour`);
  }

  private async waitForApproval(state: RunState, tool: RegisteredTool, intent: ReservedIntent): Promise<ReservedIntent | Denial> {
    const callId = String(intent.payload.callId);
    const name = tool.definition.name;
    const expiresAt = intent.approvalExpiresAt!;
    const signal = state.controller.signal;
    if (this.options.onApprovalRequested) {
      const notice = { callId, pending: pendingApprovals(this.storage, this.clock.now()).length };
      void Promise.resolve().then(() => this.options.onApprovalRequested!(notice)).catch(() => undefined);
    }
    const finish = (denial: Denial, terminal?: string) => {
      if (terminal) this.append(terminal, state.correlationId, intent.eventId, { callId, tool: name, runId: state.runId });
      this.append(types.actionDenied, state.correlationId, intent.eventId, {
        callId, tool: name, runId: state.runId, reason: denial.reason, detail: denial.message, ...denial.data,
      });
      this.ledger!.settle(intent.leaseId, {});
      if (state.finished) this.trySettleParent(state.leaseId);
      return denial;
    };
    while (true) {
      const result = this.storage.transaction(() => {
        const now = this.clock.now();
        if (state.finished || signal.aborted || now >= state.expiresAt || !this.permitsActions(this.storage.readRuntime(), now)) {
          return finish(new Denial('not_running', 'The run ended before approval'), types.actionApprovalCancelled);
        }
        if (now >= expiresAt) return finish(new Denial('approval', 'Approval expired'), types.actionApprovalExpired);
        const decision = approvalDecision(this.storage, callId);
        if (decision === 'rejected') return finish(new Denial('approval', 'The operator rejected the request'));
        if (decision !== 'approved') return;
        const rule = findRule(this.policy.policy, name)!;
        try {
          this.checkDefinition(name, tool, rule.definitionSha256);
          this.checkRate(name, rule.maxPerHour, now);
        } catch (error) { return finish(this.toDenial(error)); }
        const eventId = this.append(types.actionIntended, state.correlationId, intent.eventId, intent.payload);
        return { ...intent, eventId };
      });
      if (result) return result;
      await this.clock.sleep(Math.max(1, Math.min(approvalPollMs, expiresAt - this.clock.now())), signal).catch((error) => {
        if (!signal.aborted) throw error;
      });
    }
  }

  /** 定义固定：策略哈希、首次使用的固定哈希、运行期间的当前定义，任一不符即拒绝，并带上新旧哈希 */
  private checkDefinition(name: string, tool: RegisteredTool, policyPin: string | undefined): void {
    const registered = tool.definitionSha256;
    const changed = (expected: string, actual: string | null, detail: string): never => {
      throw new Denial('definition_changed', `Tool ${name} ${detail}`, { expectedSha256: expected, actualSha256: actual });
    };
    if (policyPin !== undefined && policyPin !== registered) changed(policyPin, registered, `definition ${registered} does not match ${policyPin}`);
    const pinned = this.pinMismatch.get(name);
    if (policyPin === undefined && pinned !== undefined) changed(pinned, registered, `definition ${registered} does not match the pinned ${pinned}`);
    if (tool.definition.currentDefinitionSha256) {
      let current: string | null;
      try {
        current = tool.definition.currentDefinitionSha256();
      } catch {
        current = null;
      }
      if (current === null) changed(registered, null, 'is no longer offered');
      else if (current !== registered) changed(registered, current, `definition changed from ${registered} to ${current}`);
    }
  }

  private toDenial(error: unknown): Denial {
    if (error instanceof Denial) return error;
    if (error instanceof BudgetExhaustedError) return new Denial('budget', 'The run or daily budget is exhausted');
    if (error instanceof Error && /Incompatible parent resource lease/.test(error.message)) {
      return new Denial('budget', 'The run budget lease cannot cover this call');
    }
    if (error instanceof Error && /Runtime does not permit new actions|Resource lease (is inactive|has expired)/.test(error.message)) {
      return new Denial('not_running', 'The host does not permit new actions');
    }
    throw error;
  }

  // ---- 模型推理 ----

  private async reason(state: RunState, input: ReasonInput): Promise<ReasonResult> {
    if (state.finished || state.controller.signal.aborted) throw new RunAborted(state.abortReason ?? 'stopped');
    const names = input.tools ?? [];
    for (const name of names) if (!this.tools.has(name)) throw new Error(`Tool ${name} is not registered`);
    if (!input.provider.supportsPreparedRequests) throw new ModelBudgetError('model_profile_unavailable');
    const budget = new ModelBudget(this.storage, input.provider, this.sessionId!, () => this.clock.now(),
      { ...defaultModelBudget, ...input.limits }, { capability: modelCapability, parentLeaseId: state.leaseId, capabilities: this.capabilities });
    const outcomes: ToolOutcome[] = [];
    let modelRequests = 0;
    const tools: CognitionTool[] = names.map((name) => {
      const { definition } = this.tools.get(name)!;
      return {
        name, description: definition.description, parameters: definition.parameters,
        execute: async (_callId, args) => {
          const outcome = await this.callTool(state, name, args);
          outcomes.push(outcome);
          if (outcome.status === 'completed') return outcome.value;
          throw new Error(outcome.status === 'denied' ? `Tool call denied (${outcome.reason}): ${outcome.detail}` : `Tool call failed: ${outcome.code}`);
        },
      };
    });
    const work = input.provider.reason({
      prompt: input.prompt, tools, signal: state.controller.signal, modelBudget: budget,
      beforeModelRequest: (prepared) => {
        if (state.finished || state.controller.signal.aborted) throw new RunAborted(state.abortReason ?? 'stopped');
        budget.dispatch(prepared, this.version, state.correlationId);
        modelRequests += 1;
      },
      checkTool: (toolName) => (names.includes(toolName) ? undefined : `Tool ${toolName} is not offered`),
      reportUsage: (usage) => budget.record(usage, state.correlationId),
    });
    // 运行被 stop / pause 中止时 run 先返回，推理还在收尾：provider 在 finally 里上报用量、结算模型子租约。
    // 记进 inflight 让 close() 等它收尾；运行已结束时，迟到的用量结算之后再尝试结算父租约，避免租约悬空
    this.inflight.add(work);
    let result: Awaited<typeof work>;
    try {
      result = await work;
    } finally {
      this.inflight.delete(work);
      if (state.finished) this.storage.transaction(() => this.trySettleParent(state.leaseId));
    }
    budget.verifySettledUsage();
    return { text: result.text, modelRequests, outcomes };
  }

  // ---- 心跳、停止 ----

  private permitsActions(state: RuntimeState | undefined, now: number): boolean {
    return state !== undefined && state.session_id === this.sessionId && hasLiveSession(state, now) && state.mode === 'running' &&
      (state.lifecycle === 'IDLE' || state.lifecycle === 'ACTIVE') && state.state_version === this.version;
  }

  private reasonFromState(): RunAbortReason {
    const state = this.storage.readRuntime();
    if (state?.mode === 'stopped') return 'stopped';
    if (state?.mode === 'paused') return 'paused';
    return 'lease_lost';
  }

  private abortAll(reason: RunAbortReason): void {
    for (const { state } of this.runs.values()) this.abortRun(state, reason);
  }

  /** 心跳：状态版本变化即中止所有运行；stop 或丢失租约后宿主进入 halted，不再接受新运行 */
  private tick(): void {
    if (this.phase !== 'started') return;
    let state: RuntimeState | undefined;
    try {
      state = this.storage.readRuntime();
      if (!state || state.session_id !== this.sessionId) {
        this.halt(state?.mode === 'stopped' ? 'stopped' : 'lease_lost');
        return;
      }
      if (state.state_version !== this.version) {
        // 会话还在而版本变了：只可能是 pause / resume。旧版本下的子租约全部失效
        this.abortAll('paused');
        if (state.mode === 'running') this.version = state.state_version;
      }
      if (!this.kernel.heartbeat(this.sessionId!)) this.halt('lease_lost');
    } catch {
      // 数据库暂时忙：本次心跳跳过，租约到期前还有机会；真到期了下次心跳会发现
    }
  }

  private halt(reason: RunAbortReason): void {
    this.haltReason = reason;
    this.phase = 'halted';
    this.abortAll(reason);
    this.schedulerStop?.abort();
  }

  // ---- 结算与恢复 ----

  /** 子租约都已结算时按子租约合计结算父租约，返回结算量；还有在途子租约时返回 undefined（之后再结算） */
  private trySettleParent(leaseId: string, shrink = false): ResourceAmounts | undefined {
    const { db } = this.storage;
    const lease = db.prepare('SELECT id,parent_id,requested,consumed,actual FROM resource_leases WHERE id=?').get(leaseId) as LeaseRow | undefined;
    if (!lease) return undefined;
    if (lease.actual !== null) return JSON.parse(lease.consumed!) as ResourceAmounts;
    const children = db.prepare('SELECT id,parent_id,requested,consumed,actual FROM resource_leases WHERE parent_id=?').all(leaseId) as LeaseRow[];
    if (children.some((child) => child.actual === null)) {
      // 运行已结束但还有在途子调用：父租约只保留子租约占用的量，其余额度立即还给当日预算
      if (shrink) this.ledger!.shrink(leaseId, toAmounts({ units: 0n, ...sumTotals(children.map(leaseUse)) }));
      return undefined;
    }
    const consumed = toAmounts({ units: 0n, ...sumTotals(children.map(leaseUse)) });
    // 模型 token 可能按实际用量超过预留（allowTokenOverrun），父租约同样放宽这两个维度
    this.ledger!.settle(leaseId, consumed, { allowTokenOverrun: true });
    return consumed;
  }

  /**
   * start() 时固定工具定义：策略 definitionSha256 优先；否则对 pinDefinition 的工具取库里最近一条 tool.pinned，
   * 没有就以当前定义写一条。不符的工具记一条 tool.definition_changed，之后的调用一律拒绝
   */
  private pinDefinitions(): void {
    const latest = this.storage.db.prepare(`
      SELECT json_extract(payload,'$.sha256') AS sha256 FROM events WHERE type=? AND json_extract(payload,'$.tool')=? ORDER BY seq DESC LIMIT 1
    `);
    for (const [name, tool] of this.tools) {
      const policyPin = findRule(this.policy.policy, name)?.definitionSha256;
      const pinDefinition = tool.definition.pinDefinition === true;
      if (policyPin === undefined && !pinDefinition) continue;
      const previous = pinDefinition ? latest.get(types.toolPinned, name)?.sha256 as string | undefined : undefined;
      const current = tool.definitionSha256;
      const record = (type: string, payload: Record<string, JsonValue>) => this.storage.append(newEvent(type, 'sdk', this.clock.now(), payload));
      if (policyPin !== undefined) {
        if (policyPin !== current) {
          record(types.toolDefinitionChanged, { tool: name, expectedSha256: policyPin, actualSha256: current, source: 'policy' });
        } else if (pinDefinition && previous !== current) {
          // 操作员在策略里批准了新定义：更新固定记录，以后去掉策略哈希也按新定义比对
          record(types.toolPinned, { tool: name, sha256: current, source: 'policy' });
        }
      } else if (previous === undefined) {
        record(types.toolPinned, { tool: name, sha256: current, source: 'first_use' });
      } else if (previous !== current) {
        this.pinMismatch.set(name, previous);
        record(types.toolDefinitionChanged, { tool: name, expectedSha256: previous, actualSha256: current, source: 'first_use' });
      }
    }
  }

  /** replayIdempotent：本次恢复出的幂等行动各重放一次；工具未注册、参数未记录、本身就是重放的跳过（只报告） */
  private async replay(recovered: readonly Recovered[]): Promise<void> {
    for (const item of recovered) {
      if (!item.idempotent || item.args === undefined || item.replayOf !== undefined || !this.tools.has(item.tool)) continue;
      const result = await this.run('sdk.replay', async (ctx) => {
        const entry = this.runs.get(ctx.runId);
        if (!entry) throw new Error('The replay run is not registered');
        return this.callTool(entry.state, item.tool, item.args, { idempotencyKey: item.idempotencyKey, intendedEventId: item.intendedEventId });
      }, item.correlationId === null ? {} : { correlationId: item.correlationId });
      if (result.status === 'aborted' && result.reason !== 'budget') break;
    }
  }

  /** start() 时处理崩溃遗留：有 intended 无结果的行动记 indeterminate，悬空租约结算，未结束的运行记 interrupted */
  private recover(): Recovered[] {
    const recovered: Recovered[] = [];
    const { db } = this.storage;
    const now = this.clock.now();
    const intended = db.prepare(`
      SELECT i.id, i.payload, i.correlation_id FROM events i
      WHERE i.type=? AND NOT EXISTS (
        SELECT 1 FROM events o WHERE o.type IN (?,?,?) AND json_extract(o.payload,'$.callId')=json_extract(i.payload,'$.callId'))
      ORDER BY i.seq
    `).all(types.actionIntended, types.actionCompleted, types.actionFailed, types.actionIndeterminate) as
      { id: string; payload: string; correlation_id: string | null }[];
    for (const row of intended) {
      const payload = JSON.parse(row.payload) as Record<string, JsonValue>;
      this.storage.append({
        ...newEvent(types.actionIndeterminate, 'sdk', now, {
          tool: payload.tool, callId: payload.callId, runId: payload.runId, idempotencyKey: payload.idempotencyKey,
          idempotent: payload.idempotent, intendedEventId: row.id, leaseId: payload.leaseId,
        }),
        ...(row.correlation_id === null ? {} : { correlationId: row.correlation_id }), causationId: row.id,
      });
      recovered.push({
        tool: String(payload.tool), idempotent: payload.idempotent === true, idempotencyKey: String(payload.idempotencyKey),
        intendedEventId: row.id, correlationId: row.correlation_id,
        ...('args' in payload ? { args: payload.args } : {}),
        ...(typeof payload.replayOf === 'string' ? { replayOf: payload.replayOf } : {}),
      });
    }
    const waiting = db.prepare(`
      SELECT r.id, r.payload, r.correlation_id FROM events r WHERE r.type=? AND json_type(r.payload,'$.leaseId')='text'
      AND NOT EXISTS (
        SELECT 1 FROM events e WHERE e.type IN (?,?,?) AND json_extract(e.payload,'$.callId')=json_extract(r.payload,'$.callId'))
      ORDER BY r.seq
    `).all(types.actionApprovalRequested, types.actionIntended, types.actionDenied, types.actionIndeterminate) as
      { id: string; payload: string; correlation_id: string | null }[];
    for (const row of waiting) {
      const { tool, callId, runId, idempotencyKey, idempotent, leaseId } = JSON.parse(row.payload) as Record<string, JsonValue>;
      this.storage.append({
        ...newEvent(types.actionIndeterminate, 'sdk', now, {
          tool, callId, runId, idempotencyKey, idempotent, leaseId, intendedEventId: row.id, phase: 'approval',
        }),
        correlationId: row.correlation_id ?? undefined, causationId: row.id,
      });
      this.ledger!.settle(String(leaseId), {});
    }
    // 悬空租约：先叶子后父节点。叶子按预留结算（结果未知时按最坏情况计），父节点按子租约合计
    const orphaned = () => db.prepare(`
      SELECT id,parent_id,requested,consumed,actual FROM resource_leases
      WHERE actual IS NULL AND lane<>'legacy' AND (session_id IS NOT ? OR session_id IS NULL)
    `).all(this.sessionId ?? null) as LeaseRow[];
    for (let pending = orphaned(); pending.length; pending = orphaned()) {
      const parents = new Set(pending.map((row) => row.parent_id).filter((id) => id !== null));
      const leaves = pending.filter((row) => !parents.has(row.id));
      for (const leaf of leaves) {
        const children = db.prepare('SELECT 1 FROM resource_leases WHERE parent_id=? LIMIT 1').get(leaf.id);
        if (children) this.trySettleParent(leaf.id);
        else {
          this.ledger!.settle(leaf.id, JSON.parse(leaf.requested!) as ResourceAmounts);
          db.prepare("UPDATE model_dispatches SET status='reconcile' WHERE lease_id=? AND status='pending'").run(leaf.id);
        }
      }
    }
    const unfinished = db.prepare(`
      SELECT s.id, s.payload, s.correlation_id FROM events s
      WHERE s.type=? AND NOT EXISTS (
        SELECT 1 FROM events f WHERE f.type=? AND json_extract(f.payload,'$.runId')=json_extract(s.payload,'$.runId'))
      ORDER BY s.seq
    `).all(types.runStarted, types.runFinished) as { id: string; payload: string; correlation_id: string | null }[];
    for (const row of unfinished) {
      const payload = JSON.parse(row.payload) as { runId: string; leaseId: string };
      const lease = db.prepare('SELECT consumed FROM resource_leases WHERE id=?').get(payload.leaseId);
      this.storage.append({
        ...newEvent(types.runFinished, 'sdk', now, {
          runId: payload.runId, status: 'interrupted',
          consumed: typeof lease?.consumed === 'string' ? JSON.parse(lease.consumed) as JsonValue : null,
        }),
        ...(row.correlation_id === null ? {} : { correlationId: row.correlation_id }), causationId: row.id,
      });
    }
    return recovered;
  }

  private append(type: string, correlationId: string, causationId: string | undefined, payload: Record<string, JsonValue>): string {
    const event: LifeEvent = {
      ...newEvent(type, 'sdk', this.clock.now(), payload), correlationId, ...(causationId === undefined ? {} : { causationId }),
    };
    this.storage.append(event);
    return event.id;
  }
}

export function createAgentHost(options: HostOptions): AgentHost {
  return new Host(options);
}
