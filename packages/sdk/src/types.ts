// @perennis/sdk 公共接口（B1 接口冻结点）。与 docs/05-b-line-plan.md 第 4.2 节草图的偏离见
// docs/reports/b1-acceptance.md 第 3 节。
import type { Clock } from '@perennis/kernel';
import type {
  CognitionProvider, JsonValue, Lifecycle, PolicyToolRule, PolicyV2, ResourceAmounts, RiskLevel, RunMode,
} from '@perennis/protocol';
import type { ModelBudgetLimits } from '@perennis/security';

export type { PolicyToolRule, PolicyV2, ResourceAmounts, RiskLevel };

export interface HostOptions {
  /** SQLite 文件；一个文件对应一个智能体身份 */
  database: string;
  /** /^[a-zA-Z0-9_-]{1,64}$/，首次打开时初始化；之后必须与库里的身份一致 */
  identity: string;
  /** 策略文件路径或已解析对象。生效权限 = 策略 ∩ 代码声明，策略只能收紧 */
  policy: string | PolicyV2;
  /** 测试用 VirtualClock */
  clock?: Clock;
  /** 缺省 heartbeatMs = 1000、leaseMs = 5000；heartbeatMs 必须小于 leaseMs */
  timing?: { heartbeatMs?: number; leaseMs?: number };
  /** 显式允许从 stopped 重新启动 */
  restartStopped?: boolean;
  /**
   * B2：start() 时对本次恢复出的 action.indeterminate，工具声明 idempotent 的用原参数、原幂等键各重放一次
   * （每个原调用只重放一次，在新运行 sdk.replay 里，照常经过策略、预算和频率检查）。缺省 false：只报告不重放。
   * 开启后，幂等工具的 action.intended 会记录参数原文（args）
   */
  replayIdempotent?: boolean;
  /** 人工审批的最长等待时间；缺省 24 小时，运行结束时也会取消。 */
  approvalTimeoutMs?: number;
  /** 审批通知只给待批数量和新申请编号。 */
  onApprovalRequested?(notice: { pending: number; callId: string }): void | Promise<void>;
}

export type JsonSchemaObject = {
  type: 'object';
  properties: Record<string, JsonValue>;
  required?: string[];
  additionalProperties?: boolean;
};

export interface ToolDefinition<A = unknown, R extends JsonValue = JsonValue> {
  /** /^[a-z][a-z0-9_.-]{0,63}$/；MCP 工具为 mcp.<server>.<tool> */
  name: string;
  description: string;
  /** 执行前按 schema 校验，不合格记 action.denied(schema)。只支持 JSON Schema 的一个子集，含不支持的关键字时注册失败 */
  parameters: JsonSchemaObject;
  /** 声明值；生效值取 max(声明, 策略) */
  risk: RiskLevel;
  /** 决定崩溃后能否安全重放：HostOptions.replayIdempotent 开启时只重放声明为 true 的工具 */
  idempotent: boolean;
  /** 每次调用预留量，缺省 { units: 1 }；策略给出时逐维取较大值 */
  reserve?: ResourceAmounts;
  /** 缺省 30_000；超时记 action.failed(timeout) */
  timeoutMs?: number;
  /** 应用可在持久化参数和请求审批前执行额外校验。 */
  validateArguments?(args: A): string | undefined;
  execute(args: A, ctx: ToolContext): Promise<ToolResult<R>>;
  /**
   * B2：为 true 时生效风险只取策略规则的 risk，策略未写时按 high；声明值 risk 不参与。
   * 用于定义来自外部、不可信的工具（如 MCP 工具，其注解不得影响授权）
   */
  riskFromPolicy?: boolean;
  /**
   * B2：首次使用时固定定义哈希。start() 时库里没有该工具的固定记录就写 tool.pinned；之后哈希不符则调用一律拒绝
   * definition_changed，并写 tool.definition_changed。策略里的 definitionSha256 优先，与当前定义相符时更新固定记录
   */
  pinDefinition?: boolean;
  /**
   * B2：运行期间定义可能变化的工具（如 MCP 服务器重连后重新列出）返回当前定义的哈希；null 表示工具已不再提供。
   * 与注册时的哈希不符时拒绝 definition_changed
   */
  currentDefinitionSha256?(): string | null;
}

export interface ToolContext {
  readonly runId: string;
  readonly callId: string;
  /** 写入 action.intended，跨崩溃保持不变 */
  readonly idempotencyKey: string;
  /** stop、pause、超时、运行到期时中止 */
  readonly signal: AbortSignal;
}

export interface ToolResult<R extends JsonValue = JsonValue> {
  value: R;
  /** 可选的审计结果，用于只记录内容哈希等摘要；调用方仍收到 value */
  auditResult?: JsonValue;
  /** 实际用量；缺省等于预留，超过预留的维度按预留结算 */
  consumed?: ResourceAmounts;
}

export type ToolOutcome<R extends JsonValue = JsonValue> =
  | { status: 'completed'; value: R; evidenceId: string }
  | { status: 'denied'; reason: DenialReason; detail: string }
  | { status: 'failed'; code: string };

export type DenialReason =
  | 'not_running' | 'policy' | 'schema' | 'rate_limit' | 'budget' | 'definition_changed' | 'approval';

export interface RunOptions {
  /** 本次运行的父租约上限，再与策略 perRun、当日剩余额度逐维取小 */
  budget?: ResourceAmounts;
  /** 父租约有效期，缺省 3_600_000；到期以 aborted(timeout) 结束 */
  maxDurationMs?: number;
  /** 缺省为 runId，时间线按它聚合 */
  correlationId?: string;
}

/** 模型预算：缺省取 @perennis/security 的 defaultModelBudget，逐项覆盖 */
export type ModelLimits = Partial<ModelBudgetLimits>;

export interface ReasonInput {
  provider: CognitionProvider;
  prompt: string;
  /** 允许模型调用的已注册工具名；缺省不给工具 */
  tools?: readonly string[];
  limits?: ModelLimits;
}

export interface RunContext {
  readonly runId: string;
  readonly correlationId: string;
  readonly signal: AbortSignal;
  callTool<R extends JsonValue = JsonValue>(name: string, args: unknown): Promise<ToolOutcome<R>>;
  /** 交给 CognitionProvider 跑一次带工具的推理；模型请求走 ModelBudget（挂在运行的父租约下），工具走 callTool */
  reason(input: ReasonInput): Promise<ReasonResult>;
  /** 自定义审计事件，返回事件 ID */
  record(type: `app.${string}`, payload: Record<string, JsonValue>): string;
}

export interface ReasonResult {
  text: string;
  modelRequests: number;
  outcomes: readonly ToolOutcome[];
}

export interface HostStatus {
  identity: string;
  lifecycle: Lifecycle;
  mode: RunMode;
  online: boolean;
  /** used：已结束的运行按实际用量，进行中的运行按其子租约（已结算取实际、未结算取预留）；limit 即策略 budget.daily */
  budgetToday: { used: ResourceAmounts; limit: ResourceAmounts };
  /** 崩溃遗留、结果未知的外部行动（累计） */
  indeterminateActions: number;
  /** 生效策略的 SHA-256，与 policy.loaded 事件一致 */
  policySha256: string;
}

export type RunAbortReason = 'stopped' | 'paused' | 'budget' | 'lease_lost' | 'timeout';

export type RunResult<T> =
  | { status: 'completed'; value: T; runId: string }
  | { status: 'aborted'; reason: RunAbortReason; runId: string }
  | { status: 'failed'; error: string; runId: string };

export interface AgentHost {
  /** 只能在 start 之前 */
  registerTool<A, R extends JsonValue>(tool: ToolDefinition<A, R>): void;
  /** claim 租约、写 policy.loaded、恢复崩溃遗留、开始心跳 */
  start(): Promise<HostStatus>;
  run<T>(name: string, body: (ctx: RunContext) => Promise<T>, options?: RunOptions): Promise<RunResult<T>>;
  /** 任何进程打开同一库都可调用，不需要 start */
  control(action: 'pause' | 'resume' | 'stop'): HostStatus;
  status(): HostStatus;
  /** 中止在途运行并等它们结束、等在途工具结果落库（最长到工具超时），释放租约 */
  close(): Promise<void>;
}

export type CreateAgentHost = (options: HostOptions) => AgentHost;
export type LoadPolicy = (path: string) => PolicyV2;
