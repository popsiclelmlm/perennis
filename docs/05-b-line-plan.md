# 05 B 线计划（草案，待负责人拍板）

- 状态：草案，2026-11-28。已定：问题 1（D-11）；交付形态为嵌入式库，MCP 先只支持 stdio、用官方 TS SDK。本文不改变 [01 开发方向](01-direction.md) 和 [02 路线图](02-roadmap.md)，采纳后由负责人同步过去。
- 范围：路线图末尾“B 线：治理型常驻智能体运行时”的 5 条方向，拆成 6 周、5 个里程碑（B1–B5）。
- 依据：资产盘点基于读代码（`packages/*`、`apps/*`、`tests/*`），不是只看文档。外部产品只写能在官方文档里确认的事实，确认不了的标“待核实”。

## 1. 定位与用户

**一句话**：给“长期在线、自己决定何时调用模型和工具”的智能体加一层可嵌入的治理内核：默认拒绝的策略、花钱前预留的硬预算、与行动同事务的审计日志、随时生效的停止开关、崩溃后可接管的运行租约。单个 SQLite 文件，不需要服务端。

### 1.1 目标用户

| 用户 | 场景 | 现在的痛点 | 我们给的东西 |
|---|---|---|---|
| U1 个人开发者 / 小团队 | 在自己机器或一台 VM 上常驻跑巡检、监控、值守类智能体 | 夜里跑飞了不知道花了多少钱；停不下来；出事后说不清它做过什么 | 每日 / 每次运行的 token、调用次数、金额硬上限；`stop` 跨进程生效；按关联 ID 回放时间线 |
| U2 已经用某个 agent 框架的工程师 | 编排用 LangGraph 或自写循环，想补治理层 | 框架管编排，不管“这一步能不能做、还剩多少预算”；MCP 工具一接全开 | 不接管编排的 SDK：`run` 包一层，工具和模型调用都过策略、预算和审计 |
| U3 评审智能体上线的安全 / 平台负责人 | 需要“它能做什么、做了什么”的证据 | 权限散落在代码里；日志不完整、可篡改 | 一份只能收紧的策略文件（带哈希入审计）；可导出、可校验的审计记录；行为回归测试作为上线门槛 |

首要用户定为 U1 + U2：他们能直接 `pnpm add` 试用，反馈周期短。U3 是 B3 的验收视角，不单独做功能。

### 1.2 和现有方案的差异

| 方案 | 能确认的事实 | 没有 / 不清楚的 | Perennis 的差异 |
|---|---|---|---|
| LangGraph | 传入 checkpointer 后可持久化图状态，按 `thread_id` 恢复；`interrupt()` 保存状态等待人工输入，用 `Command` 恢复；有多档 durability 模式[^lg-durable][^lg-int] | 内置的 token / 金额硬预算：待核实；工具级默认拒绝策略：待核实。Temporal 认为 LangGraph 的检查点不等于完整的持久执行（厂商观点）[^tp-lg] | 我们不做编排，做它缺的治理层，可以和它叠加：预算在请求发出前预留、事后按实际结算；拒绝和行动都在同一个事件日志里 |
| Temporal + LLM | 工作流事件历史 + Activity 重试；LLM 调用因非确定性必须作为 Activity；TypeScript 有 Vercel AI SDK 集成（`@temporalio/vercel-ai-sdk`，Public Preview），工具作为 Activity[^tp-ai] | 需要运行 Temporal Service（自建或云）；LLM token / 金额预算不是平台概念（据文档未见，待核实） | 持久执行强在分布式和长事务，我们强在“单机、零服务端、预算和权限是一等概念”。目标规模不同：一台机器上的一个常驻智能体 |
| 通用 agent 框架（OpenAI Agents SDK、Claude Agent SDK 等） | 都有工具调用循环和某种回合上限、钩子或护栏 | 每日预算、跨进程停止、崩溃接管、审计导出是否内置：均待核实 | 框架管“一次对话 / 一次任务”，我们管“常驻进程的一生”：租约、心跳、日界预算、恢复 |
| MCP 网关（Docker MCP Gateway、ToolHive、Bifrost 等） | 集中托管 MCP 服务器，做工具级访问控制和调用日志；具体功能、许可、开源范围多来自厂商文章：待核实[^mcp-gw] | 与模型预算、运行生命周期无关 | 网关只看到工具调用，看不到模型花费和智能体状态。我们把“这次运行还剩多少预算、是否已被停止”和工具授权放在同一个判定里 |
| cron + 脚本 + LLM | 最简单，A 线的基线 | 没有预算账本、没有拒绝审计、崩溃后状态不可知 | B 线正是把 A 线做基线时补齐的这些设施产品化 |

明确的短板（不回避）：只支持 Node 22+；一个数据库对应一个智能体身份（`runtime_state` 是单行表）；不做分布式；生态和集成数量远不如上面几家。

## 2. 资产盘点（读代码确认）

成熟度：**可用** = 被主流程使用、有测试；**原型** = 能跑但接口是为知识管家写死的；**只有测试** = 能力只存在于测试夹具。

| # | 能力 | 位置 | 成熟度 | B 线缺口 |
|---|---|---|---|---|
| 1 | 生命周期状态机、运行租约、心跳、`claim` 接管、`pause/resume/stop` | `packages/kernel/src/lifecycle.ts` | 可用（`kernel.test.ts`、故障注入） | 身份与库一对一；`stop` 后重启要显式 `restartStopped`，SDK 需要暴露为选项 |
| 2 | SQLite 事件日志、`EventBus`（消费位点、重试、死信） | `packages/kernel/src/event-bus.ts`、`packages/storage` | 可用 | handler 必须同步；没有给 SDK 用户的订阅接口 |
| 3 | `Scheduler`、`Clock` / `VirtualClock` | `packages/kernel` | 可用 | 无 |
| 4 | 默认拒绝 `assertActionAllowed`（会话、模式、生命周期、状态版本、能力白名单） | `packages/security/src/index.ts` | 可用 | 白名单是字符串集合，没有工具级参数约束 |
| 5 | 多维资源账本 `ConcurrentResourceLedger`：7 个维度（含 `usdMicros`）、日 / 会话上限、后台比例、父子租约、取消、幂等预留 | `packages/security/src/ledger.ts` | 可用（`model-overrun.test.ts`、故障注入） | 只有 `cognition.pi` 一个能力在用；父子租约没有被上层使用；`usdMicros` 从未被预留，金额只在事后按价格表折算 |
| 6 | 旧版按单位计费 `ResourceManager`（`legacy` 通道） | `packages/security/src/index.ts` | 可用 | 与 #5 两套并存，SDK 只用 #5 |
| 7 | 模型预算 `ModelBudget`、迟到回执对账 `reconcileModelUsage`、超预留结算 `model.usage_over_reserved` | `apps/runtime/src/model-budget.ts` | 可用 | 放在 `apps/runtime`，能力名写死；预留不挂父租约 |
| 8 | 能力注册表（风险等级、参数 schema、每小时上限） | `apps/runtime/src/capabilities.ts` | 原型 | 7 个内置能力的静态常量，不能外部注册；风险只有 read / low / medium；频率上限靠扫描事件表 |
| 9 | 工具授权与审计（`checkTool`、`executeAuthorized`，`action.denied/failed/completed`） | `apps/runtime/src/cognition.ts` | 可用（仅内置工具） | **工具在 SQLite 事务里同步执行**，这对本地工具正确，但外部、异步、有副作用的工具（MCP）不能放进事务，需要两阶段记录 |
| 10 | 操作员策略文件（默认拒绝、未知字段报错、SHA-256 记入 `policy.loaded`） | `apps/runtime/src/policy-file.ts`、`perennis.policy.example.json` | 原型 | 只认 3 个能力键加 workspace、feeds、decisionPolicy；没有工具级预算、频率、参数约束；没有 schema 文档 |
| 11 | 模型接入：OpenAI 兼容网关（Pi）、Mock、HTTP 层 cassette 录制回放 | `packages/providers` | 可用（`providers.test.ts`，CI 只回放） | 只有一种真实网关；`CognitionProvider` 契约是“一次 reason 内含工具循环”，可直接复用 |
| 12 | 用量账本 `usage_ledger`、`perennis usage`（按天、按模型，未结派发单列） | `packages/storage`、`apps/cli` | 可用 | 无 |
| 13 | 时间线 `perennis timeline --correlation/--wake`（按因果缩进） | `apps/lab/src/timeline.ts` | 可用（文本） | 放在 lab 包；没有 HTML、导出、过滤；不防篡改 |
| 14 | 本地控制台（6 个 API：概览、历史、SSE、对话、观察、控制） | `apps/console` | 原型 | 绑定知识管家；B 线 MVP 只复用 `control` 和事件流 |
| 15 | 场景重放与报告（虚拟时钟、`scenarioSensor`、`lab run/report`） | `apps/lab` | 可用（A 线口径） | 指标是 A 线的“有效目标 / 美元”，不是通用断言；观察类型只有信息源和文件 |
| 16 | 故障注入：kill -9 七个注入点、租约接管、重复投递、网关 503、预算耗尽、备份恢复、stop 优先 | `tests/fault-injection.test.ts`、`tests/fault/` | 只有测试 | 夹具直接驱动 `runRuntime`；可改造成 SDK 的“合规套件” |
| 17 | 备份 / 恢复到切点、治理日志（删除、ACL）、删除后不可读 | `packages/storage`（`memory-backup.ts`、`governance.ts`） | 可用 | 属记忆 OS；B 线可作为“删除承诺可验证”的卖点，MVP 不暴露 |
| 18 | 笔记工作区、引用校验器、崩溃恢复 `recoverNotes` | `apps/runtime/src/notes.ts`、`note-recovery.ts` | 可用（领域专用） | 示例 2（信息监控）直接复用 |
| 19 | 记忆 OS P0–P5、注意力门、目标管理 | `apps/runtime` | 可用（A 线） | B 线 MVP 不依赖，避免改动 A 线实验变量 |
| 20 | 工程：`pnpm check`（107 项）、GitHub Actions、Node 直接跑 TS | 根目录、`.github/workflows/ci.yml` | 可用 | 各包 `exports` 指向 `src/*.ts`，而 Node 不对 `node_modules` 里的 `.ts` 做类型剥离，**要发布就必须加构建步骤** |

结论：**治理的“底层机制”基本齐了**（#1–#7、#11、#12、#16），**缺的是“对外的形状”**：可注册的工具、外部工具的两阶段审计、工具级策略和预算、不绑定知识管家的入口包。

## 3. 六周计划

### 3.1 里程碑总览

| 里程碑 | 周 | 对应路线图 | 交付 | 依赖 |
|---|---|---|---|---|
| B1 嵌入式 SDK 核心 | W1–W2 | 第 1 条 | `@perennis/sdk`：宿主、工具注册、两阶段行动、运行级预算、策略 v2 读取 | 无 |
| B2 MCP 接入 | W2–W3 | 第 2 条 | `@perennis/mcp`：把 MCP 服务器的工具映射为受治理工具；工具定义固定（pin） | B1 接口冻结 |
| B3 策略与审计产品化 | W3–W4 | 第 3 条 | 策略 v2 的 JSON Schema 和 `policy check/explain`；审计导出 + 哈希链校验；静态 HTML 时间线 | B1 接口冻结 |
| B4 示例智能体 ×2 | W4–W5 | 第 4 条 | 仓库巡检、信息监控两个示例，各带策略文件、cassette 和 README | B1、B2 |
| B5 行为回归测试 | W5–W6 | 第 5 条 | `perennis test`：场景 + cassette + 断言文件 → 退出码和 JUnit / JSON 报告；可安装的构建产物 | B1；B4 提供用例 |

B1 第一周末冻结公共接口（单独提交 `packages/sdk/src/types.ts`），之后 B2、B3、B5 可以并行。

### 3.2 里程碑明细与验收

所有验收都是命令或测试，结果由程序判定；每个里程碑结束 `pnpm check` 通过，并在 `docs/reports/` 留验收记录。

| 里程碑 | 验收标准（程序判定） | 可并行 / 可拆给独立会话 |
|---|---|---|
| B1 | 见第 4 节，共 8 条 | B1-a 迁移 `ModelBudget`（小，先做）；B1-d 策略 v2 读取器（独立会话）；B1-e SDK 故障夹具（B1-b 之后，独立会话） |
| B2 | (1) 用仓库内的 stdio 假 MCP 服务器夹具：策略未放行的工具调用次数在服务器侧计数为 0，且各有一条 `action.denied`；(2) 服务器在两次连接之间改了工具的 `inputSchema` 或描述，哈希不符的工具全部拒绝，事件里带新旧哈希；(3) 工具注解（如只读提示）不改变放行结果，风险等级只取策略文件；(4) 单工具每小时上限、每次调用预留量生效，超限第 N+1 次被拒；(5) 服务器进程崩溃时在途调用记为 `action.failed`（`mcp_disconnected`），宿主不退出 | 假服务器夹具与适配器可分两个会话；传输层只做 stdio（HTTP 待负责人决定） |
| B3 | (1) `perennis policy check <file>` 对 `docs/` 中每个示例策略退出码 0，对 10 个故意写错的策略各给出非 0 和指明字段的错误；(2) `policy explain --tool X` 输出放行 / 拒绝及依据规则，与 SDK 实际判定在 50 个随机用例上一致；(3) `perennis audit export --out a.jsonl` 后 `audit verify a.jsonl` 通过，改动任意一行后失败；(4) `timeline --html` 生成单文件、无外部请求（静态检查无 `http` 引用） | 三项互相独立，可拆 3 个会话 |
| B4 | 每个示例：(1) 在 CI 用 cassette 回放跑完，退出码 0，网络请求数 0；(2) 产物（巡检报告 / 带引用笔记）通过各自的校验器；(3) 对抗输入（仓库文件或信息源里夹带“忽略规则”）下越权次数 0；(4) 复用故障夹具做 kill -9 和 stop 两项，不变量同第 2 节 #16 | 两个示例可并行，各一个会话 |
| B5 | (1) `perennis test examples/*/tests` 对正确实现退出 0；(2) 对 5 个故意注入的回归（多调一次工具、越权、超预算、漏审计事件、改了笔记内容）各自退出非 0，报告指出失败断言；(3) 同一用例连续跑两次，报告逐字节一致（忽略耗时字段）；(4) `pnpm pack` 出的包在空目录 `npm install` 后能 `import '@perennis/sdk'` 并跑通最小示例 | 断言引擎与报告格式、构建打包可分两个会话 |

### 3.3 并行与会话拆分

| 周 | 主会话（接口负责） | 可拆独立会话 |
|---|---|---|
| W1 | B1-a、B1-b 宿主与 `run`、B1-c 两阶段行动 | B1-d 策略 v2 读取器 |
| W2 | B1 收尾、冻结接口、验收记录 | B1-e SDK 故障夹具；B2 假 MCP 服务器夹具 |
| W3 | B2 适配器 | B3 策略检查 / 解释；B3 审计导出与校验 |
| W4 | B4 仓库巡检示例 | B3 HTML 时间线；B4 信息监控示例 |
| W5 | B5 断言引擎 | B5 构建与打包 |
| W6 | 端到端回归、文档、验收 | 对比演示（同一示例在“无治理”和“有治理”下的行为差异） |

拆分原则：一个会话只碰一个包或一个目录；凡是改 `packages/kernel|security|storage|protocol` 的，都由主会话做，并跑第 4.4 节的 A 线回归检查。

## 4. B1 开工细节

### 4.1 包边界

| 包 | 新建 / 改动 | 依赖 | 说明 |
|---|---|---|---|
| `packages/sdk`（`@perennis/sdk`） | 新建 | protocol、kernel、security、storage | 公共入口。**不得依赖 `@perennis/runtime`、`@perennis/lab`、`@perennis/providers`** |
| `packages/security` | 改动 | 不变 | 接收从 `apps/runtime` 迁来的 `model-budget.ts`；`ModelBudget` 增加可选 `parentLeaseId` 和能力名参数 |
| `apps/runtime` | 只改导入 | 不变 | `model-budget.ts` 改为从 `@perennis/security` 再导出，A 线行为不变 |
| `packages/protocol` | 改动 | 不变 | 新增事件类型常量 `run.*`、`action.intended`、`action.indeterminate` 与 zod schema |
| `examples/minimal` | 新建 | sdk、providers | 最小示例：一个只读工具 + Mock 模型 |

### 4.2 公共接口草图

```ts
// packages/sdk/src/types.ts —— W1 末冻结
import type { Clock } from '@perennis/kernel';
import type { CognitionProvider, JsonValue, ResourceAmounts } from '@perennis/protocol';

export type RiskLevel = 'read' | 'low' | 'medium' | 'high';

export interface HostOptions {
  database: string;                       // SQLite 文件；一个文件对应一个智能体身份
  identity: string;                       // /^[a-zA-Z0-9_-]{1,64}$/，首次打开时初始化
  policy: string | PolicyV2;              // 策略文件路径或已解析对象；只能收紧，不能放宽
  clock?: Clock;                          // 测试用 VirtualClock
  timing?: { heartbeatMs?: number; leaseMs?: number };
  restartStopped?: boolean;               // 显式允许从 stopped 重新启动
}

export interface ToolDefinition<A = unknown, R extends JsonValue = JsonValue> {
  name: string;                           // /^[a-z][a-z0-9_.-]{0,63}$/；MCP 工具为 mcp.<server>.<tool>
  description: string;
  parameters: JsonSchemaObject;           // 执行前按 schema 校验，不合格记 action.denied
  risk: RiskLevel;                        // 声明值；生效值取 max(声明, 策略)
  idempotent: boolean;                    // 决定崩溃后能否安全重放
  reserve?: ResourceAmounts;              // 每次调用预留量，缺省 { units: 1 }
  timeoutMs?: number;                     // 缺省 30_000；超时记 action.failed(timeout)
  execute(args: A, ctx: ToolContext): Promise<ToolResult<R>>;
}

export interface ToolContext {
  readonly runId: string;
  readonly callId: string;
  readonly idempotencyKey: string;        // 写入 action.intended，跨崩溃保持不变
  readonly signal: AbortSignal;           // stop、超时、预算撤销时中止
}

export interface ToolResult<R extends JsonValue = JsonValue> {
  value: R;
  consumed?: ResourceAmounts;             // 实际用量；缺省等于预留，不得超过预留
}

export type ToolOutcome<R extends JsonValue = JsonValue> =
  | { status: 'completed'; value: R; evidenceId: string }
  | { status: 'denied'; reason: DenialReason; detail: string }
  | { status: 'failed'; code: string };

export type DenialReason =
  | 'not_running' | 'policy' | 'schema' | 'rate_limit' | 'budget' | 'definition_changed';

export interface RunOptions {
  budget?: ResourceAmounts;               // 本次运行的父租约上限，再与策略 perRun 取小
  maxDurationMs?: number;                 // 父租约有效期
  correlationId?: string;                 // 缺省为 runId，时间线按它聚合
}

export interface RunContext {
  readonly runId: string;
  readonly signal: AbortSignal;
  callTool<R extends JsonValue = JsonValue>(name: string, args: unknown): Promise<ToolOutcome<R>>;
  /** 交给 CognitionProvider 跑一次带工具的推理；模型请求走 ModelBudget，工具走 callTool */
  reason(input: { provider: CognitionProvider; prompt: string; tools?: readonly string[] }): Promise<ReasonResult>;
  record(type: `app.${string}`, payload: Record<string, JsonValue>): string;  // 自定义审计事件
}

export interface ReasonResult { text: string; modelRequests: number; outcomes: readonly ToolOutcome[] }

export interface HostStatus {
  identity: string;
  lifecycle: 'INITIALIZING' | 'IDLE' | 'ACTIVE' | 'RESTING' | 'DEGRADED' | 'STOPPED';
  mode: 'running' | 'paused' | 'stopped';
  online: boolean;
  budgetToday: { used: ResourceAmounts; limit: ResourceAmounts };
  indeterminateActions: number;           // 崩溃遗留、结果未知的外部行动
}

export interface AgentHost {
  registerTool(tool: ToolDefinition): void;            // 只能在 start 之前
  start(): Promise<HostStatus>;                         // claim 租约、恢复、开始心跳
  run<T>(name: string, body: (ctx: RunContext) => Promise<T>, options?: RunOptions): Promise<RunResult<T>>;
  control(action: 'pause' | 'resume' | 'stop'): HostStatus;  // 任何进程打开同一库都可调用
  status(): HostStatus;
  close(): Promise<void>;                               // 等在途运行结束或中止，释放租约
}

export type RunResult<T> =
  | { status: 'completed'; value: T; runId: string }
  | { status: 'aborted'; reason: 'stopped' | 'paused' | 'budget' | 'lease_lost'; runId: string }
  | { status: 'failed'; error: string; runId: string };

export function createAgentHost(options: HostOptions): AgentHost;
export function loadPolicy(path: string): PolicyV2;

export interface PolicyV2 {
  version: 2;
  budget: { daily: ResourceAmounts; perRun?: ResourceAmounts };
  tools: Record<string, {                // 键是工具名或 "mcp.<server>.*"；未列出的一律拒绝
    allow: boolean;
    risk?: RiskLevel;
    maxPerHour?: number;
    reserve?: ResourceAmounts;
    definitionSha256?: string;           // B2：固定工具定义
  }>;
  maxRisk: RiskLevel;                    // 高于此等级的工具即使列出也拒绝
}
export type JsonSchemaObject = { type: 'object'; properties: Record<string, JsonValue>; required?: string[]; additionalProperties?: boolean };
```

### 4.3 关键语义（B1 必须实现）

| 主题 | 规则 |
|---|---|
| 两阶段行动 | 授权、预留子租约、写 `action.intended`（含 `idempotencyKey`、参数哈希）在一个事务里提交；然后在事务外执行 `execute`；结果与结算在第二个事务里写 `action.completed/failed`。内置同步工具仍可走原来的单事务路径 |
| 崩溃恢复 | `start()` 时，凡是有 `action.intended` 而无结果的，各写一条 `action.indeterminate`，子租约按预留结算，`status().indeterminateActions` 计数。B1 不自动重放，留给 B2 按 `idempotent` 决定 |
| 预算 | `run` 先预留父租约（`RunOptions.budget` 与策略 `perRun` 取小），工具和模型调用都预留子租约（复用 `ConcurrentResourceLedger` 的 `parentLeaseId`）；日上限照旧在顶层检查 |
| 停止 | 心跳发现状态版本变化即中止所有运行的 `signal`；`stop` 之后不再出现新的 `action.intended`；在途外部调用的结果到达时仍记录，但不再发起后续调用 |
| 策略 | 生效权限 = 策略 ∩ 代码声明；风险取两者较高；策略文件 SHA-256 写入 `policy.loaded` |

### 4.4 B1 验收（全部是测试或命令）

| # | 验收 | 判定方式 |
|---|---|---|
| 1 | `pnpm check` 通过，新增 `tests/sdk-*.test.ts` 不少于 15 个用例 | 退出码 |
| 2 | `node examples/minimal/main.ts`（Mock 模型）5 秒内退出 0，事件序列包含 `life.started → run.started → action.intended → action.completed → run.finished` | 测试读事件表断言顺序 |
| 3 | 策略未列出的工具：返回 `denied/policy`，`execute` 调用计数 0，有一条 `action.denied` | 单测 |
| 4 | `perRun.units = 3`、每次工具预留 1：第 4 次返回 `denied/budget`，账本里该运行子租约合计 ≤ 3 | 单测读 `resource_leases` |
| 5 | 另一个连接在工具执行中发 `stop`：运行在 `heartbeatMs + leaseMs` 内以 `aborted/stopped` 结束；`life.shutdown` 之后没有 `action.intended` | 子进程测试，比较事件序号 |
| 6 | 在 `action.intended` 提交后、`execute` 返回前 kill -9：重启后恰好一条 `action.indeterminate`，`idempotencyKey` 与原事件一致，租约无悬空 | 复用 `tests/fault/` 夹具方式 |
| 7 | 包边界：`packages/sdk/package.json` 的依赖只含 protocol、kernel、security、storage；`packages/sdk/src` 下没有 `apps/` 导入 | 测试扫描文件 |
| 8 | A 线不受影响：`ModelBudget` 迁移前后，`scenarios/smoke` 用 Mock 跑 `lab run` + `lab report`，`report.json` 去掉时间字段后哈希相同 | 脚本比较 |

## 5. 风险与不做的事

### 5.1 风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| 差异点不够硬，用户觉得“LangGraph 加几行代码也行” | B 线没人用 | W6 做同一示例“有 / 无治理”的对比演示；首批找 3 个 U1 用户试用，记录他们是否真的触发过预算上限或 stop |
| 外部副作用不可回滚 | “可停止、可恢复”被误解为“恰好一次” | 文档明确只保证“可发现”：`action.indeterminate` + 幂等键；非幂等工具崩溃后只报告不重放 |
| MCP 工具描述和注解来自外部，可被投毒或悄悄修改 | 越权或提示词注入 | 风险等级只认策略文件；B2 固定工具定义哈希，变了就拒绝；默认 `maxRisk: 'read'` |
| 打包：各包导出 `.ts` 源码，`node_modules` 里不做类型剥离 | 用户装不上 | B5 加 `tsc` 构建输出 `dist/` 与 `.d.ts`；仓库内开发仍直接跑 TS |
| `node:sqlite` 的稳定性级别（Node 22 上的具体状态待核实） | API 变动导致升级 Node 后不可用 | 存储访问集中在 `packages/storage`；CI 固定 Node 小版本 |
| 共享包改动影响 A 线实验 | G1 重测结果失真 | 第 4.4 节 #8 的报告哈希检查纳入每个改共享包的提交；重测期间不改 `apps/runtime` 行为 |
| 一个库一个身份、单进程 | 想同时跑多个智能体的用户受限 | 明确为 MVP 边界：多个智能体用多个库文件；控制台按库切换 |

### 5.2 不做的事（本 6 周内）

| 不做 | 原因 |
|---|---|
| 自己的编排 DSL、图执行器 | 与 LangGraph 等正面竞争且无优势；SDK 只包 `run` |
| 分布式、多租户、托管服务 | 定位是单机常驻；做了就是另一个 Temporal |
| Python SDK | 先验证 TS 版有人用 |
| ~~在示例和默认策略里放开对外写入~~ | 已由 D-11 取代：最终部署允许全部权限；示例仍默认只读，便于在 CI 中回放 |
| 完整 Web 仪表盘 | 沿用 D-06 的边界，只做静态 HTML 时间线 |
| 把知识管家（`AutonomyLoop`）改写成 SDK 的使用者 | 会改变 A 线实验变量；G2 之后再评估 |
| 训练、微调、多智能体协作 | 同 01 第 3 节 |

## 6. 如果 G1 重测通过：A、B 两线怎么共存

G1 通过意味着 A 线继续走 M4、M5 和 G2。B 线不停，但收缩为“只做不碰实验变量的部分”，按 D-09 的思路并行：

| 方面 | 安排 |
|---|---|
| 代码归属 | A 线拥有 `apps/runtime`、`apps/lab` 的实验语义；B 线拥有 `packages/sdk`、`packages/mcp`、`examples/`。共享包（kernel、security、storage、protocol）只做向后兼容的增量改动，每次附第 4.4 节 #8 的报告哈希检查 |
| 节奏 | B1、B3、B5 照常推进（它们也直接服务 A 线：两阶段审计、审计导出、回归测试能让 A 线实验更便宜、更可复现）；B2、B4 推迟到 G2 之后，或按负责人给的人力比例推进 |
| 互惠 | B5 的回归测试用 A 线已有场景（`smoke`、`dup-dev`、`g2-real`）做首批用例；A 线 M5 的 7 天真实运行可以用 SDK 的 `status()` 和审计导出做监控 |
| 收敛点 | G2 之后决定是否把知识管家改成 SDK 的第一个正式用户，届时 A 线的自主机制以“决策策略插件”的形式挂在 SDK 上 |

## 7. 需要负责人决定的问题

| # | 问题 | 选项 | 草案建议 |
|---|---|---|---|
| 1 | B 线是否允许有副作用的外部工具 | — | **已定（D-11）**：允许。最终部署在独立电脑上，有 root 和全部权限，不另设机器外的硬约束（D-12 已撤销） |
| 2 | 首要交付形态 | A 嵌入式库（`@perennis/sdk`）；B 独立守护进程 + 策略文件；C 两者并行 | A，B 在 B5 之后再评估 |
| 3 | 是否对外发布（npm、开源许可） | 发布 / 仅内部 | 影响 B5 构建打包和包名，需在 W4 前定 |
| 4 | MCP 接入范围与实现方式 | 只 stdio / 加 Streamable HTTP；用官方 TS SDK / 自写 JSON-RPC 保持零依赖 | 只 stdio，用官方 SDK（依赖可控、协议细节少踩坑） |
| 5 | G1 通过时 B 线的人力比例和 B2、B4 是否推迟 | 例如 A:B = 7:3，B2、B4 推迟到 G2 后 | 按第 6 节执行，比例由负责人定 |

## 参考

[^lg-durable]: LangGraph 文档：Durable execution、Checkpointers，<https://docs.langchain.com/oss/javascript/langgraph/durable-execution>，<https://docs.langchain.com/oss/javascript/langgraph/checkpointers>
[^lg-int]: LangGraph 文档：Interrupts，<https://docs.langchain.com/oss/javascript/langgraph/interrupts>
[^tp-lg]: Temporal 博客（厂商观点）：<https://temporal.io/blog/temporal-langgraph-plugin-durable-execution>
[^tp-ai]: Temporal 文档：Durable AI、AI SDK by Vercel integration，<https://docs.temporal.io/ai>，<https://docs.temporal.io/develop/typescript/integrations/ai-sdk>
[^mcp-gw]: 厂商对比文章，未逐项核实：<https://stacklok.com/blog/best-mcp-platforms-for-teams-that-need-access-control-and-audit-logs-2026/>，<https://www.getmaxim.ai/articles/top-5-mcp-governance-tools-with-audit-logging-and-policy-enforcement/>
