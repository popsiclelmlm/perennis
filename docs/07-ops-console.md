# 07 运维控制台：把命令行搬进 Web 后台（方案）

- 状态：负责人已采纳（2026-11-29），交给 Codex 实现。第 8 节的问题已按推荐项决定。
- 目标：负责人**不记命令**也能完成日常运维。看全部状态、支持哪些工具、Perennis 此刻在做什么、智能体每一轮的输出；做启停、审批、确认收入、改配置、导出审计这些操作。
- 原则：
  1. 控制台**不发明新语义**：读数据用和 CLI 相同的函数，写操作调用和 CLI 相同的函数，结果与命令行逐字段一致。
  2. 每个 CLI 命令在控制台里都有对应位置（第 6 节对照表），反过来控制台不做 CLI 做不到的事。
  3. 控制台本身的操作也写进审计（`app.console.action`，含操作者角色和参数摘要）。

## 1. 现状

| 部分 | 现在有什么 | 缺什么 |
|---|---|---|
| `apps/console`（`perennis console`） | 只服务 A 线常驻进程（`runtime.sqlite`）。有对话、健康、此刻在做什么、能力开关、今日用量、目标、动态时间线、暂停 / 恢复 / 停止、配置热更新。Node 原生 http + 原生 JS，无构建步骤；只监听回环地址，令牌放在 URL 的 `#` 后面；CSP 严格 | 不认识 B 线 SDK 宿主和自主目标智能体（`apps/agent`，独立数据库）；没有轮次、策略、自我认知、审批、进化、审计页面；不能启动进程，也看不到依赖服务（网关、搜索隧道）的健康 |
| 命令行 | `perennis …` 约 50 个子命令；`perennis-agent …` 约 10 个 | 要记、要拼参数、要写 Python 过滤事件 |

## 2. 总体结构

```
浏览器 ──(SSH 隧道或本机)──> perennis console（127.0.0.1:4317，令牌）
                                 │
                 ┌───────────────┼──────────────────────────────┐
                 │  实例注册表 .perennis/console.json             │
                 │   - main   A 线常驻进程  .perennis/runtime.sqlite │
                 │   - agent  自主目标智能体 .perennis/agent-real/… │
                 └───────────────┬──────────────────────────────┘
          只读查询（Storage + 现有函数）      写操作（与 CLI 同一函数）     进程管理（spawn / pid / 日志）
```

- **多实例**：一个控制台管理多个 Perennis 实例。每个实例对应一个数据库文件，实例类型决定显示哪些页面：
  - `runtime`：A 线常驻进程；
  - `agent`：自主目标智能体；
  - `sdk`：任意 SDK 宿主，例如 B4 的示例。
- **注册表**：`.perennis/console.json`（gitignore），记录 `{ id, name, kind, database, agentConfig?, logDir? }`。控制台里可以增删实例，删除只是移出列表，不碰数据库。
- **后端**：沿用 `apps/console/src/server.ts`，路由改成 `/api/instances`、`/api/i/:id/<资源>`。SSE 推送沿用现在 300 毫秒轮询事件表的做法，按实例分流。
- **前端**：继续用原生 JS 模块、无构建步骤，与现有代码和 CSP 一致。用 hash 路由（`#/agent/episodes/…`），左侧导航，每页一个模块文件。要画图时手写 SVG，不引第三方库。

## 3. 页面

### 3.1 总览（首页）

每个实例一张卡片：
- 生命周期、在线状态和最后心跳；
- 此刻在做什么（进行中的运行和轮次、处在哪个阶段）；
- 今日预算进度条、本轮 token；
- 告警：待审批数、最近失败、无效计划或反思、预算中止、网关超时。

页面顶部是依赖服务健康：
- 模型网关（`/v1/models`）；
- Grok 7 天额度（magpie quotas）；
- 搜索服务（SearXNG 隧道的 `healthz`）；
- Docker（S2 用）；
- 磁盘空间、数据库大小。

### 3.2 智能体：目标与进度

- 当前目标、净收入进度条、收入和支出明细（余额账本）。
- 待确认的收入申报列表，每条有一个“确认入账”按钮，对应 `confirm-income`。
- 设置、更换、关闭目标（表单），对应 `goal set|close`。

### 3.3 智能体：轮次（核心页面）

- 列表，每轮一行：
  - 开始时间、耗时、状态（reflected / invalid_plan / invalid_reflection / aborted / failed / interrupted）；
  - 策略、置信度、是否成功、是否被代码推翻（overruled）；
  - 模型调用次数、token、工具调用数（成功 / 失败 / 拒绝）；
  - 代码版本。
- 点进一轮看详情：
  1. **规划**：理由、步骤、预测（结果、判定标准、置信度、预期收入）。计划无效时显示错误原因和原文摘录。
  2. **执行**：工具调用时间线，每次调用显示参数摘要、结果摘要或错误码、耗时、预留与结算。网页抓取显示 URL 和快照哈希，可展开快照正文。
  3. **反思**：是否成功、预测误差、经验、策略更新、能力缺口。被推翻时并排显示模型说法和代码判定。
  4. **模型调用**：每次请求的输入输出 token、耗时、是否重试或超时。
  5. **原始事件**：本轮全部事件的 JSON，可复制。
- 筛选：按状态、策略、时间段、只看失败。

### 3.4 智能体：策略

策略表格：状态、轮数、token、进度、每千 token 进度、UCB 分、最近经验、是否被自动暂停。点开看这个策略下的所有轮次。

### 3.5 智能体：自我认知

- **身份**：身份 ID、首次启动时间、轮数、代码版本、档位、沙箱模式、组成（模型、包）。
- **能力地图**：会、要批准、有工具但不让做、不会，四列。每项附实测成功率和最近一次调用。
- **学习议程**：排序列表，显示状态、路径、提及次数、动机（链接到对应的反思）、probe，以及标记“学会了”的证据。
- **校准**：Brier 分数随轮数的折线，加 10 档校准曲线（置信度对实际成功率）。
- **代码地图**：模块树、导出符号、工具实现位置（点击显示源码片段）、自我说明及其校验状态（有效 / 作废）。
- **最近失败模式**：经验聚类后的前 5 条。

### 3.6 智能体：笔记与工作目录

工作目录文件浏览（只读）。笔记按 Markdown 渲染，引用可点开对应网页快照里的原文，高亮被引用的那段话。

### 3.7 工具与策略

- 已注册工具表：名称、说明、参数 schema、声明风险、策略判定（放行 / 需审批 / 拒绝，用 `explainTool` 算出并显示依据规则）、每小时上限、预留量。另有最近 24 小时的调用统计：成功次数、失败次数按错误码分组、拒绝次数按原因分组。
- 策略文件：显示路径、SHA-256、全文，并有一个“检查”按钮（对应 `policy check`）。
- 改策略：S3 下策略文件是受保护路径，控制台只读。S1 / S2 允许编辑预算等字段，见第 8 节问题 3。

### 3.8 审批（S2 / S3）

- 待审批队列：工具、风险、参数原文（凭据只显示引用名）、理由、截止时间、所属轮次。每条有批准（可附备注）和拒绝（必须写原因）两个按钮，对应 `approve` / `reject`。
- 已处理的历史。
- 账号申请：显示平台、用途、用户名；“已手动开通”时选择凭据引用名，对应 `account fulfill`。
- 有新审批时，浏览器标题和图标显示待审批数。

### 3.9 事件

- 实时事件流：按类型前缀筛选（app、action、model、run、resource、life），按运行 ID 或关联 ID 过滤，全文搜索；点击一条展开 JSON。
- 噪声事件（心跳、检查点）默认折叠。
- 按钮：导出 HTML 时间线（`timeline --html`）、导出审计（`audit export`）、校验审计文件（上传或选文件，对应 `audit verify`）。

### 3.10 用量与余额

- 每日、每小时 token 和调用次数，按模型和能力分组。
- 今日预算与上限。
- 余额模块的账户列表、历史曲线、阈值告警，有“立即拉取”按钮，对应 `balance fetch`。

### 3.11 进化（S3）

补丁提案列表，显示动机、预期效果、门禁每一项的结果、是否需要审批。另有版本列表（合入时间、来源补丁、健康检查结果、是否回滚）和版本对比表（`evolution`）。

### 3.12 运维

- **进程管理**：
  - 启动常驻（`start --detach`）、只跑一轮（`--once`）、暂停、恢复、停止、从停止状态重启（`--restart-stopped`）；
  - 显示 pid、启动时间、运行时长；
  - 启动前先检查依赖服务，比如隧道不通就提示，并提供“重建隧道”按钮。
- **日志**：`*.out.log`、`*.err.log` 实时查看，支持关键字过滤。
- **配置**：
  - 显示 `agent.json`；
  - 可以改常用字段（轮间隔、模型限额、超时、搜索服务），保存时先过 schema 校验，提示需要重启才生效；
  - 凭据字段只显示环境变量名。
- **备份**：数据库备份和恢复，对应 `backup` / `restore`。恢复要二次确认。
- **A 线常驻进程**：保留现有的对话面板和能力开关。

## 4. 后端 API（草案）

| 路由 | 说明 |
|---|---|
| `GET /api/instances` / `POST /api/instances` / `DELETE /api/instances/:id` | 实例注册表 |
| `GET /api/health` | 依赖服务健康（网关、额度、搜索、Docker、磁盘） |
| `GET /api/i/:id/overview` | 实例卡片数据 |
| `GET /api/i/:id/stream` | SSE：新事件和状态变化 |
| `GET /api/i/:id/episodes?status=&strategy=&before=` / `GET /api/i/:id/episodes/:runId` | 轮次列表和详情（按 `run.started` 的 runId 聚合事件） |
| `GET /api/i/:id/strategies`、`/self`、`/calibration`、`/learning`、`/code-map`、`/notes`、`/notes/*path`、`/snapshots/:sha256` | 智能体只读数据 |
| `GET /api/i/:id/tools`、`/policy`；`POST /api/i/:id/policy/check` | 工具与策略 |
| `GET /api/i/:id/approvals`；`POST /api/i/:id/approvals/:callId`（approve / reject） | 审批 |
| `POST /api/i/:id/goal`、`/income/:claimId/confirm`、`/accounts/:id/fulfill` | 目标与收入 |
| `GET /api/i/:id/events?type=&correlation=&q=&after=` | 事件查询 |
| `POST /api/i/:id/export/timeline`、`/export/audit`；`POST /api/audit/verify` | 导出与校验（返回文件下载） |
| `GET /api/i/:id/usage`、`/balances`；`POST /api/balances/fetch` | 用量与余额 |
| `GET /api/i/:id/evolution` | 进化 |
| `POST /api/i/:id/process`（start / once / pause / resume / stop / restart）；`GET /api/i/:id/logs?stream=out&tail=` | 进程与日志 |
| `GET/PUT /api/i/:id/config`；`POST /api/i/:id/backup`、`/restore` | 配置与备份 |

数据的唯一来源是实例数据库和现有包里的函数：`agentStatus`、`evolutionStats`、`selfModel`、`pendingApprovals`、`decideApproval`、`confirmIncome`、`setGoal`、`explainTool`、审计导出、HTML 时间线生成、余额模块。缺的查询加在对应包里，CLI 也能复用，不写在控制台里。

## 5. 安全

- 只监听回环地址，加访问令牌，这两条保持现状。部署到独立电脑后，从自己的机器用 SSH 隧道访问：`ssh -L 4317:127.0.0.1:4317 …`。不直接暴露公网。
- 写操作全部用 POST，要求带令牌头，并检查 Origin，防 CSRF。
- 有后果的操作弹二次确认：停止、拒绝、恢复备份、删除实例、改配置。弹窗写明后果，比如“停止后需要用重启按钮才能再启动”。
- 凭据、`.env`、`secrets/` 的内容永不经过控制台 API。审批里的参数原文照样显示，因为凭据本来就只以引用名出现。
- 控制台的每个写操作都写一条 `app.console.action` 事件，带操作类型和参数摘要。审计导出里能看到“谁在控制台做了什么”。

## 6. CLI 对照表（节选）

| 命令 | 控制台位置 |
|---|---|
| `perennis-agent start [--once] [--detach] [--restart-stopped]` | 运维 → 进程管理 |
| `perennis-agent status` | 总览卡片；智能体 → 目标与进度、策略、自我认知 |
| `perennis-agent goal set|show|close`、`confirm-income` | 智能体 → 目标与进度 |
| `perennis-agent approvals|approve|reject`、`account fulfill` | 审批 |
| `perennis-agent evolution` | 进化 |
| `perennis events [--follow]` | 事件 |
| `perennis timeline --html`、`audit export|verify` | 事件页的导出按钮 |
| `perennis policy check|explain` | 工具与策略 |
| `perennis status|pause|resume|stop` | 总览卡片和运维 |
| `perennis balance …`、`usage` | 用量与余额 |
| `perennis backup|restore` | 运维 → 备份 |
| `perennis chat`、`observe`、`goals` | A 线实例的对话面板（保留现状） |
| 记忆和技能相关的 `memory-*`、`skill-*`、`learning-*` | 第一期不做，见第 7 节 |

实现时要把 `perennis --help` 和 `perennis-agent` 的全部命令列成完整表，每条标“已覆盖 / 第二期 / 不做（理由）”，放进验收记录。

## 7. 分期

| 里程碑 | 内容 | 验收要点 |
|---|---|---|
| C1 骨架 | 实例注册表、多实例路由、左侧导航、总览页、依赖服务健康、事件页（含导出） | API 测试：两个夹具数据库（runtime + agent）各自返回正确的总览数据；SSE 能推新事件；健康检查在网关或隧道不通时显示告警 |
| C2 智能体 | 目标与进度、轮次列表和详情、策略、自我认知、笔记浏览 | 用 mock 模型跑 3 轮（含 1 轮无效计划、1 轮被推翻）：轮次 API 的数据与 `perennis-agent status` 和事件表一致；详情页的工具调用、错误码、反思与事件逐条对应 |
| C3 治理 | 工具与策略、审批、确认收入、用量与余额 | 审批：控制台批准后挂起的调用恰好执行 1 次，拒绝则 0 次，与 CLI 相同；工具页的判定与 `explainTool` 一致；每个写操作有 `app.console.action` |
| C4 运维 | 进程管理、日志、配置编辑、备份恢复、隧道检查 | 用 mock 配置从控制台启动常驻、停止、重启；配置保存时不合法的值被拒绝；恢复需要二次确认 |
| C5 进化与收尾 | 进化页、CLI 对照表、使用说明 | 对照表无遗漏；README 写清启动方式和远程访问方式 |
| 第二期 | 记忆和技能运维（`memory-*`、`skill-*`）、多用户 / 只读账号、通知（审批推送到手机） | 另行规划 |

前端在每个里程碑结束时用内置浏览器截图自查：空状态、长文本、错误态、窄屏。

## 8. 已定事项（2026-11-29）

1. **实现方**：Codex，按第 7 节里程碑顺序做。
2. **远程访问**：SSH 隧道。控制台只监听回环地址，不做公网访问，不改防火墙和 nginx。
3. **改策略**：S1 / S2 的策略文件允许在控制台编辑预算和上限字段（`budget`、`maxPerHour`、`reserve`）。保存前先过 `policy check`，写入前自动备份原文件，并记一条 `app.console.action`。S3 的策略文件和受保护路径一律只读。
4. **进程管理**：控制台负责启动、只跑一轮、暂停、恢复、停止、重启。
5. **A 线记忆和技能运维**：放第二期，第一期不做。
