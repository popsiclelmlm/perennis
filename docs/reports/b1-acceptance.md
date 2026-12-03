# B1 验收记录：嵌入式 SDK 核心

- 日期：2026-11-28
- 范围：[05 B 线计划](../05-b-line-plan.md) 第 4 节。B1-a 迁移 `ModelBudget`；新建 `@perennis/sdk`（宿主、工具注册、`run`、两阶段行动、崩溃恢复、父子预算租约、停止、策略 v2 读取）；`examples/minimal`
- 检查：`pnpm check` 共 149 个测试全部通过（原有 118 个，新增 SDK 用例 31 个，分布在 6 个 `tests/sdk-*.test.ts` 文件）；SDK 用例连续跑 3 遍无失败
- 接口冻结点：提交 `d5c33cd`（`packages/sdk/src/types.ts` 单独提交）。之后对它的改动只有一处注释（`budgetToday.used` 的口径，见第 3 节第 10 条）

## 1. 8 条验收

| # | 验收 | 结果 | 判定位置 |
|---|---|---|---|
| 1 | `pnpm check` 通过，新增 `tests/sdk-*.test.ts` 不少于 15 个用例 | **通过**：149/149，SDK 用例 31 个 | `pnpm check` |
| 2 | `node examples/minimal/main.ts`（Mock 模型）5 秒内退出 0，事件序列包含 `life.started → run.started → action.intended → action.completed → run.finished` | **通过**：本机约 0.25 秒；实际序列 `life.initialized, life.started, policy.loaded, run.started, action.intended, action.completed, app.answer, run.finished, life.session_released`（略去 checkpoint 和 resource 事件），租约全部结算 | `tests/sdk-acceptance.test.ts` 前两个用例 |
| 3 | 策略未列出的工具：返回 `denied/policy`，`execute` 调用 0 次，有一条 `action.denied` | **通过**：另外断言没有 `action.intended`、没有预留子租约 | `tests/sdk-actions.test.ts`“验收 3” |
| 4 | `perRun.units = 3`、每次预留 1：第 4 次返回 `denied/budget`，账本里该运行子租约合计 ≤ 3 | **通过**：父租约 `reserved = 3`，子租约合计恰为 3，唯一一条 `action.denied` 的 reason 为 `budget` | `tests/sdk-budget.test.ts`“验收 4” |
| 5 | 另一个连接在工具执行中发 `stop`：运行在 `heartbeatMs + leaseMs` 内以 `aborted/stopped` 结束；`life.shutdown` 之后没有 `action.intended` | **通过**：子进程（`heartbeatMs = 100`、`leaseMs = 1000`）里工具无视 signal 睡 1.5 秒，父进程用另一个宿主对象（不 `start`）发 `stop`。运行在下一次心跳结束（远小于 1100 ms）；在途调用的结果在 `life.shutdown` 之后照常记为 `action.completed`；运行体随后再次调用得到 `denied/not_running`，`action.intended` 只有一条且序号小于 `life.shutdown` | `tests/sdk-fault.test.ts`“验收 5”，子进程 `tests/fault/sdk-child.ts` |
| 6 | `action.intended` 提交后、`execute` 返回前 kill -9：重启后恰好一条 `action.indeterminate`，`idempotencyKey` 与原事件一致，租约无悬空 | **通过**：沿用 `tests/fault/` 的做法（虚拟时钟、子进程在注入点导出已提交事件后 SIGKILL 自身，`readAck` / `expectKilled` 复用 `support.ts`）。崩溃时有 2 个未结算租约；接管后 `status().indeterminateActions = 1`，`callId`、`idempotencyKey` 一致，因果链指向原 intended；子租约按预留结算、父租约按子租约合计结算，未结束的运行补一条 `run.finished(interrupted)`；再次启动不重复记录 | `tests/sdk-fault.test.ts`“验收 6” |
| 7 | 包边界：`packages/sdk/package.json` 的依赖只含 protocol、kernel、security、storage；`packages/sdk/src` 下没有 `apps/` 导入 | **通过**：测试还检查了 dev / peer / optional 依赖为空、每个导入要么是相对路径、`node:` 内置，要么在允许列表里 | `tests/sdk-acceptance.test.ts`“验收 7” |
| 8 | A 线不受影响：`ModelBudget` 迁移前后，`scenarios/smoke` 用 Mock 跑 `lab run` + `lab report`，`report.json` 去掉时间字段后哈希相同 | **通过**：迁移前（`8a419a9`）与本分支末尾都是 `9daf6244c17c71c7b6d434989c9e1713ab5e1ab1f0ed17d6a23053578c649276`。对象取 `perennis` 和 `perennis-mem`，后者打开严格 token 预算，覆盖迁过去的 `ModelBudget`。报告基于虚拟时钟，目前没有时间字段，脚本仍按键名过滤以防以后加入 | 脚本 `node scripts/a-line-report-hash.ts --expect <sha>`；基线 `scripts/a-line-report.sha256`；`tests/sdk-acceptance.test.ts`“验收 8”每次 `pnpm check` 都跑 |

第 8 条每改一次共享包都应该重跑；现在它在 `pnpm check` 里，A 线报告有任何变化都会让检查失败。如果以后 A 线有意改变行为，需要同时更新 `scripts/a-line-report.sha256` 并在提交里说明。

## 2. 交付内容

| 位置 | 内容 |
|---|---|
| `packages/security/src/model-budget.ts` | 从 `apps/runtime` 迁来。构造参数新增可选 `{ capability, parentLeaseId, capabilities }`，缺省行为与迁移前一致；挂父租约时子租约有效期不超过父租约 |
| `apps/runtime/src/model-budget.ts` | 只剩再导出，A 线导入路径不变 |
| `packages/security/src/ledger.ts` | 新增 `shrink(id, ceiling)`（增量，A 线不调用），见第 3 节第 9 条 |
| `packages/protocol/src/governance.ts` | 事件类型常量（`run.started/finished`、`action.intended/completed/failed/denied/indeterminate`、`policy.loaded`）、风险等级、策略 v2 的接口与 zod schema、各事件 payload 的 zod schema |
| `packages/sdk/src/` | `types.ts`（冻结点）、`host.ts`（宿主）、`policy.ts`（读取、哈希、规则查找）、`json-schema.ts`（参数校验子集）、`amounts.ts`（多维资源量） |
| `examples/minimal/` | `main.ts`、`policy.json`：只读工具 `facts.lookup` + Mock 模型 |
| `scripts/a-line-report-hash.ts` | 第 8 条的检查脚本 |

## 3. 与接口草图（第 4.2 节）和语义（第 4.3 节）的偏离

| # | 改了什么 | 为什么 |
|---|---|---|
| 1 | `createAgentHost`、`loadPolicy` 在 `types.ts` 里写成函数类型 `CreateAgentHost`、`LoadPolicy`，实现由 `index.ts` 按这两个类型导出 | `.ts` 文件里不能只有函数声明没有实现；签名与草图相同 |
| 2 | `PolicyV2`、`RiskLevel`（以及拆出来的 `PolicyToolRule`）定义在 `@perennis/protocol`，与 zod schema 放在一起，SDK 再导出 | SDK 不能直接依赖 zod（第 7 条只允许 4 个包）；B3 的 `policy check` 也需要同一份 schema。schema 与手写接口之间有编译期一致性检查 |
| 3 | `RunResult` 的中止原因加了 `'timeout'`（另起类型名 `RunAbortReason`） | 草图有 `maxDurationMs` 但没有对应的结束原因；用 `budget` 表示会和真正的预算耗尽混在一起 |
| 4 | `reason()` 的入参命名为 `ReasonInput`，增加可选 `limits`（`Partial<ModelBudgetLimits>`，缺省取 `defaultModelBudget`） | 草图没有说单次推理的 token / 调用次数上限从哪来；`ModelBudget` 必须有这些参数 |
| 5 | `RunContext` 增加只读 `correlationId`；`HostStatus` 增加 `policySha256`；`lifecycle`、`mode` 直接用 protocol 的 `Lifecycle`、`RunMode`（取值相同） | 前者让运行体能把自己的外部日志和时间线对上；后者让调用方不读事件表也能确认生效的策略 |
| 6 | `registerTool` 改为泛型 `registerTool<A, R>(tool: ToolDefinition<A, R>)` | 草图的非泛型签名下，带参数类型的工具必须强制转换才能注册 |
| 7 | 工具上报的 `consumed` 超过预留时不报错，按预留结算，并在 `action.completed` 里标 `consumedClamped: true` | 草图写“不得超过预留”；但走到这一步副作用已经发生，把它记成失败反而让审计和事实不符 |
| 8 | `control()` 不需要先 `start()`；`close()` 以 `aborted/lease_lost` 中止在途运行 | 草图写“任何进程打开同一库都可调用”，操作员进程不应该为了发 stop 去抢租约；`close` 是宿主主动交出租约，没有更贴切的已有原因，没有为此再加枚举值 |
| 9 | 新增 `ConcurrentResourceLedger.shrink`：运行结束而子调用仍在途时，父租约上限收缩到子租约占用的量（事件 `resource.shrunk`） | 父租约要等所有子租约结算才能结算。没有收缩时，一个被 stop / pause 中止的运行会一直按整个运行预算占着日额度，直到在途调用返回（最长到工具超时），期间新运行会被误判为预算耗尽 |
| 10 | `budgetToday.used` 的口径：已结束的运行按实际用量；进行中的运行按其子租约（已结算取实际、未结算取预留），不按父租约的上限 | 父租约在没有 `perRun` 时上限可能是当日全部剩余或占位上限，按它报告会让状态失真。`types.ts` 只改了这一处注释 |
| 11 | 宿主在 `start` 后生命周期保持 `IDLE`，运行期间不切到 `ACTIVE` | `LifeKernel.setActivity` 会递增状态版本，而账本以状态版本判断租约是否有效；并发运行时切换一次就会让其他运行的子租约全部失效 |
| 12 | 每次模型请求从运行预算里扣 `units: 1`（外加 token 和 `modelCalls`） | 沿用 A 线 `ModelBudget` 的预留口径，没有为 SDK 另做一套 |
| 13 | 策略里的 `definitionSha256` 在 B1 就生效：工具定义（名称、描述、参数 schema 的规范 JSON）哈希不符时拒绝为 `definition_changed` | 草图标为 B2；实现只有几行，提前做可以让 B2 只管 MCP 侧的取值 |
| 14 | 参数 schema 只支持 JSON Schema 的一个子集（`type`、`properties`、`required`、`additionalProperties`（布尔）、`enum`、`const`、数值和长度边界、`pattern`、`items`、`minItems/maxItems` 及注解）；含其他关键字时 `registerTool` 直接报错 | 不引入新依赖；静默忽略不认识的关键字等于放宽约束，与默认拒绝冲突 |
| 15 | 崩溃恢复时，未结束的运行补一条 `run.finished`，`status: 'interrupted'`；运行结束时父租约若延后结算，`run.finished.consumed` 为 `null`，结算时另有 `resource.settled` | 时间线上每个 `run.started` 都能找到结束事件 |
| 16 | 模型调用只受预算约束，不经过策略的 `tools` 白名单 | 草图的 `PolicyV2` 没有模型相关字段；模型请求的能力名是内部的 `sdk.model` |
| 17 | SDK 库里的 `runtime_state.daily_budget` 初始化为 `Number.MAX_SAFE_INTEGER` | 日上限由账本按策略 `budget.daily` 检查；这一列是 A 线的单位日预算，留 0 会挡住一切 |

## 4. 已知限制（不在 B1 范围内处理）

- 没有 `perRun` 也没有 `RunOptions.budget` 时，一次运行的父租约会预留当日全部剩余额度，同一时刻的第二个运行会以 `aborted/budget` 结束。要并发运行就在策略里设 `perRun`（示例策略已设）。
- 跨 UTC 零点的运行：账本要求父子租约在同一自然日，零点之后的子调用会被拒为 `budget`。
- 频率上限按事件表里最近一小时的 `action.intended` 计数，没有专门索引；B3 做审计导出时一起评估。
- `indeterminateActions` 是累计值，B1 没有“确认已处理”的操作；也不自动重放（按计划留给 B2 依 `idempotent` 决定）。
- 崩溃时如果模型请求在途，恢复时对应的 `model_dispatches` 标为 `reconcile`、租约按预留结算；迟到的用量回执不会再改账。
- 工具无视 signal 时，`close()` 最长要等到该工具的 `timeoutMs`。
