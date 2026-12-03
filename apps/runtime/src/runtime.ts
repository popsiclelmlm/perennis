import { LifeKernel, Scheduler, SystemClock } from '@perennis/kernel';
import type { Clock } from '@perennis/kernel';
import type { Storage } from '@perennis/storage';
import { AutonomyLoop } from './autonomy.ts';
import type { AutonomySettings } from './autonomy.ts';
import { ChatLoop } from './chat.ts';
import type { ChatSettings } from './chat.ts';
import { runCognition } from './cognition.ts';
import type { CognitionTask } from './cognition.ts';
import { WorkspaceFileSensor } from './file-sensor.ts';
import { ExperienceCompiler } from './skill-compiler.ts';
import { ContinuousLearning } from './continuous-learning.ts';
import type { WatchedFiles } from './file-sensor.ts';
import { recoverNotes } from './note-recovery.ts';

export { recordObservation } from './autonomy.ts';
export { CognitiveMemory, defaultSearchBudget } from './memory.ts';
export { HybridSearch } from './hybrid-search.ts';
export type { HybridSearchOptions, ShardExecutor } from './hybrid-search.ts';
export { defaultModelBudget, reconcileModelUsage, usageOverReservedType } from './model-budget.ts';
export type { ModelBudgetLimits } from './model-budget.ts';
export { defaultGoalRules } from './autonomy.ts';
export type { AutonomySettings, GoalRules } from './autonomy.ts';
export { AttentionPolicy, budgetRemaining, defaultAttention, minhash, similarity } from './attention.ts';
export type { AttentionConfig, AttentionFeatures } from './attention.ts';
export { readGoals } from './goals.ts';
export { budgetUsedToday, chatFailedType, chatMessageType, chatReplyType, isNoiseEvent, recordChatMessage } from './chat.ts';
export type { ChatSettings } from './chat.ts';
export { CronPolicy, ImmediatePolicy, policyFromName } from './policy.ts';
export type { DecisionPolicy, PendingItem, PlanningContext, WakePlan } from './policy.ts';
export { asFeedItem, feedSensorSource, recordFeedItem, sha256 } from './snapshots.ts';
export { maxNoteBytes, normalizeText, NotesWorkspace, notePathPattern, verifyNote } from './notes.ts';
export type { NoteVerification } from './notes.ts';
export { recoverNotes } from './note-recovery.ts';
export { loadPolicyFile } from './policy-file.ts';
export { WorkspaceFileSensor } from './file-sensor.ts';
export {
  cognitionInFlight, ConfigError, configAppliedType, configRejectedType, configRequestedType, configSha256, configWatcher, emptyConfig,
  parseRuntimeConfig, readConfigState, recordConfigApplied, recordConfigRejected, requestConfig,
} from './operator-config.ts';
export type { ConfigOrigin, ConfigState, RuntimeConfig } from './operator-config.ts';
export { capabilityRegistry, isRegisteredCapability, rateLimitDenial } from './capabilities.ts';
export type { CapabilityDeclaration, RegisteredCapability } from './capabilities.ts';
export { mergeClaims, updateNoteTool, writeNoteTool } from './cognition.ts';
export { defaultTriage, triageAgainstNotes } from './note-triage.ts';
export type { TriageDecision, TriageItem } from './note-triage.ts';
export { feedSensor, feedSnapshot, fetchFeed, htmlToText, parseFeed } from './feeds.ts';
export type { ParsedFeedItem } from './feeds.ts';
export type { FeedSource, OperatorPolicy } from './policy-file.ts';
export { ExperienceCompiler } from './skill-compiler.ts';
export { ExperienceJournal } from './skill-experience.ts';
export { SkillRegistry } from './skill-registry.ts';
export { SkillGateway } from './skill-gateway.ts';
export { ContinuousLearning } from './continuous-learning.ts';
export { SchemaInduction } from './schema-induction.ts';
export { SkillRevalidation } from './skill-revalidation.ts';
export { applyBalanceConfig, balanceSensor, collectBalances, httpJsonSource, jsonPath, loadBalanceConfig } from './balance-sources.ts';
export type { BalanceConfig, BalanceSource, HttpJsonReading, HttpJsonSourceConfig } from './balance-sources.ts';
export { balanceSpend, defaultPriceRatio } from './balance-spend.ts';
export type { SpendQuery } from './balance-spend.ts';

/** 由运行时托管的外部感知器，例如实验场景重放或信息源轮询 */
export interface RuntimeSensor {
  readonly id: string;
  run(context: { storage: Storage; clock: Clock; sessionId: string; signal: AbortSignal }): Promise<void>;
}

/** 调度间隔。实验在虚拟时钟下回放多天数据时放大这些值，减少无意义的循环 */
export interface RuntimeTiming {
  heartbeatMs?: number;
  sessionLeaseMs?: number;
  sensorsMs?: number;
  checkpointMs?: number;
}

interface RunOptions {
  clock?: Clock;
  signal?: AbortSignal;
  restartStopped?: boolean;
  onReady?(status: ReturnType<LifeKernel['status']>): void;
  cognition?: CognitionTask;
  autonomy?: AutonomySettings;
  /** 与操作者对话；提供时运行对话循环（单次 reason 不运行） */
  chat?: ChatSettings;
  skillLearning?: boolean;
  files?: WatchedFiles;
  sensors?: readonly RuntimeSensor[];
  timing?: RuntimeTiming;
  /** 自主循环创建后回调，实验驱动器用它判断循环是否正在处理唤醒 */
  onAutonomy?(loop: { readonly busy: boolean }): void;
  /** 热加载配置：触发后结束本次运行并释放租约（不记停止），调用方随即按新配置重新运行 */
  reload?: AbortSignal;
}

export async function runRuntime(storage: Storage, options: RunOptions = {}): Promise<void> {
  const { clock = new SystemClock(), signal, onReady, restartStopped, cognition, autonomy, files, sensors = [], reload } = options;
  const { heartbeatMs = 1_000, sessionLeaseMs = 5_000, sensorsMs = 10_000, checkpointMs = 60_000 } = options.timing ?? {};
  if (heartbeatMs >= sessionLeaseMs) throw new RangeError('The heartbeat interval must be shorter than the session lease');
  if (signal?.aborted) return;
  const kernel = new LifeKernel(storage, clock, { sessionLeaseMs });
  const notes = autonomy?.notes ?? cognition?.notes;
  notes?.attach(storage);
  const fileSensor = files && new WorkspaceFileSensor(storage, files);
  const sessionId = kernel.claim({ restartStopped, active: cognition !== undefined });
  if (notes) {
    // 取得租约之后才清理崩溃残留，避免删掉另一个仍在运行的进程的临时文件
    try {
      recoverNotes(storage, notes, clock.now());
    } catch (error) {
      kernel.recordFailure(sessionId, error);
      throw error;
    }
  }
  const cognitionVersion = cognition ? kernel.status().version : undefined;
  const autonomous = autonomy && new AutonomyLoop(storage, kernel, clock, sessionId, autonomy, fileSensor);
  if (autonomous) options.onAutonomy?.(autonomous);
  const runtimeCancellation = new AbortController();
  const finished = new AbortController();
  const runtimeSignal = AbortSignal.any([runtimeCancellation.signal, finished.signal, ...(signal ? [signal] : []), ...(reload ? [reload] : [])]);
  const scheduler = new Scheduler(clock);
  scheduler.every({
    id: 'heartbeat', intervalMs: heartbeatMs, timeoutMs: 3_000,
    run: () => {
      if (!kernel.heartbeat(sessionId)) runtimeCancellation.abort(new Error('The runtime session has ended'));
      else if (cognition || autonomous) {
        const { version } = kernel.status();
        autonomous?.cancelInvalidatedWake(version);
        if (cognition && version !== cognitionVersion) {
          runtimeCancellation.abort(new Error('Cognition was cancelled by a runtime state change'));
        }
      }
    },
  });
  scheduler.every({
    id: 'sensors', intervalMs: sensorsMs, timeoutMs: 3_000,
    run: () => {
      const { user, system } = process.cpuUsage();
      kernel.recordObservations(sessionId, [
        { sensorId: 'time', type: 'time.tick', data: { utc: new Date(clock.now()).toISOString() } },
        { sensorId: 'system', type: 'system.metrics', data: {
          rssBytes: process.memoryUsage.rss(), userCpuMicros: user, systemCpuMicros: system,
          uptimeSeconds: process.uptime(),
        } },
      ]);
    },
  });
  scheduler.every({
    id: 'checkpoint', intervalMs: checkpointMs, timeoutMs: 3_000,
    run: () => kernel.checkpoint(sessionId),
  });
  scheduler.every({
    id: 'memory-index', intervalMs: sensorsMs, timeoutMs: 3_000,
    run: () => { storage.memory.flushIndex(); },
  });
  if (!cognition && options.skillLearning) {
    const compiler = new ExperienceCompiler(storage, clock);
    const learning = new ContinuousLearning(storage, clock);
    scheduler.every({ id: 'skill-learning', intervalMs: sensorsMs, timeoutMs: 3_000, run: (signal) => {
      compiler.registry.propagate();
      compiler.experience.importRuntime();
      if (kernel.status().mode === 'running') {
        learning.work(sessionId, signal);
        compiler.work(sessionId, signal);
      }
    } });
  }
  const scanFiles = () => fileSensor?.scan(sessionId, () => clock.now());
  if (fileSensor) scheduler.every({ id: 'file-sensor', intervalMs: 1_000, timeoutMs: 3_000, run: scanFiles });

  const runScheduler = async () => {
    try {
      scanFiles();
      onReady?.(kernel.status());
      await scheduler.run(runtimeSignal);
    } catch (error) {
      runtimeCancellation.abort(error);
      kernel.recordFailure(sessionId, error);
      throw error;
    }
  };

  const supervise = (work: Promise<void>) => work.catch((error: unknown) => {
    runtimeCancellation.abort(error);
    kernel.recordFailure(sessionId, error);
    throw error;
  });

  try {
    const running = runScheduler();
    // 单次认知（reason）不运行外部感知器
    const sensing = cognition ? [] : sensors.map((sensor) => supervise(sensor.run({ storage, clock, sessionId, signal: runtimeSignal })));
    if (!cognition && options.chat) sensing.push(supervise(new ChatLoop(storage, clock, sessionId, options.chat).run(runtimeSignal)));
    if (!cognition) {
      if (!autonomous) {
        const results = await Promise.allSettled([running, ...sensing]);
        const failure = results.find((result) => result.status === 'rejected');
        if (failure) throw failure.reason;
      } else {
        const worker = supervise(autonomous.run(runtimeSignal));
        const results = await Promise.allSettled([running, worker, ...sensing]);
        const failure = results.find((result) => result.status === 'rejected');
        if (failure) throw failure.reason;
      }
      return;
    }
    const reasoning = runCognition(storage, sessionId, () => clock.now(), runtimeSignal,
      { ...cognition, expectedVersion: cognitionVersion })
      .finally(() => finished.abort());
    const [schedulerResult, cognitionResult] = await Promise.allSettled([running, reasoning]);
    if (schedulerResult.status === 'rejected') throw schedulerResult.reason;
    if (cognitionResult.status === 'rejected') throw cognitionResult.reason;
    await cognition.onResult(cognitionResult.value);
  } finally {
    if (signal?.aborted) kernel.control('stop', sessionId);
    else if (cognition || reload?.aborted) kernel.release(sessionId);
  }
}
