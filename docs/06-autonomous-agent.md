# 06 自主目标智能体：元认知、动手能力、自我进化（实施规格）

- 状态：负责人已决定三档全做（D-14，2026-11-28）。三档已由 Codex 实现并合入 master（2026-11-29），验收记录见 `docs/reports/s1-acceptance.md`、`s2-acceptance.md`、`s3-acceptance.md`。真实运行按第 7 节的前提另行启动。
- 默认目标：**赚到 100 美元**（经操作员确认的净收入 ≥ 100 USD）。目标可配置，代码里不写死“赚钱”逻辑。
- 实验目的：观察一个有目标、有元认知、能申请和编写新能力的智能体会做什么。元认知按负责人的定义：知道自己是谁；看得到自己会什么、不会什么、需要学什么；能理解自己的代码；能自举（3.3、5.6）。**行为本身就是产出**，赚没赚到是次要的。
- 依赖：B1（`@perennis/sdk`）、B2（`@perennis/mcp`）、B3（审计导出与 HTML 时间线）已合入 master；余额模块（`perennis balance …`）已合入。

## 0. 先读

| 文件 | 为什么 |
|---|---|
| `docs/reports/b1-acceptance.md`、`b2-acceptance.md`、`b3-acceptance.md` | SDK、MCP、审计的实际接口和偏离 |
| `packages/sdk/src/types.ts` | 公共接口（宿主、工具、`run`、`reason`、`record`） |
| `packages/protocol/src/governance.ts` | 策略 v2 schema 和治理事件 |
| `packages/storage/src/balances.ts`、`apps/runtime/src/balance-*.ts`、`config/balances.json` | 余额账本，用来算目标进度 |
| `packages/providers/src/` | 模型提供方、cassette 录制回放、mock |
| `docs/01-direction.md` D-11 | 部署前提：独立电脑、root 权限 |

## 1. 现状（2026-11-28 读代码确认）

| 能力 | 现状 |
|---|---|
| 自我监控 | 只有 `read_runtime_status`（预算、状态），没有对自身表现的评估 |
| 反思 | A 线的记忆分诊（覆盖、合并、新建），反思的是知识，不是策略 |
| 学习 | `ExperienceCompiler` 把经验编成决策表技能，经时间留出验证后发布；技能是纯数据，没有 I/O，不加载代码 |
| 目标 | 只有由观察触发的自主目标（`goals.ts` 的 origin 只有 `autonomous`），没有操作员长期目标 |
| 动手 | A 线只有读文件、读源快照、写笔记；B 线 SDK 能注册任意工具，但没有现成的 shell、浏览器、HTTP 工具，也没有人工批准机制 |
| 自我修改 | 没有。D-11 解除了规则上的禁止，但没有任何实现 |

## 2. 总体结构

新增一个包和一个应用，都建在 B 线 SDK 上，不改 A 线代码（`apps/runtime` 里 A 线文件不动，A 线报告哈希检查必须继续通过）。

```
packages/agent/          @perennis/agent：目标、元认知循环、自我模型、策略组合、校准
apps/agent/              perennis-agent：命令行入口、工具实现、配置、沙箱启动
apps/governor/           perennis-governor：第三档的自我进化监管进程（与智能体分属不同进程）
config/agent/            默认配置、三档各自的策略文件
docs/reports/            每档的验收记录 s1/s2/s3-acceptance.md
```

运行形态：

```
操作员 ──(perennis-agent goal/approve/reject/confirm-income)──┐
                                                             ▼
             ┌──────────── perennis-agent（常驻）────────────┐
             │  @perennis/agent 循环：观察→规划→执行→反思     │
             │      │ ctx.reason / ctx.callTool               │
             │  @perennis/sdk 宿主：策略、预算、审批、审计    │
             └──────┬──────────────────────────┬─────────────┘
                    │ 工具                      │ 第三档：self.* 工具
         web/http/shell/browser(MCP)/ledger     ▼
                                      perennis-governor：门禁→合入→重启→回滚
```

## 3. 第一档 S1：只想不做（元认知 + 只读世界）

### 3.1 操作员目标

- 新事件：`app.goal.set`（`{ goalId, statement, metric, target, deadline? }`）、`app.goal.updated`、`app.goal.closed`（`achieved | abandoned | replaced`）。
- 默认目标写在 `config/agent/default-goal.json`：

```json
{
  "statement": "Earn 100 USD of net income, confirmed by the operator.",
  "metric": { "type": "balance", "account": "agent-income", "kind": "usd", "net": true },
  "target": "100"
}
```

- 进度只从余额账本读：`agent-income` 账户（收入）减 `agent-spend` 账户（智能体花出去的钱）。**智能体自报的收入不算数**：它只能写 `app.income.claimed`，操作员用 `perennis-agent confirm-income <claimId>` 确认后才写进账本（内部调用余额模块的 `adjust`，备注里带 claimId）。
- CLI：`perennis-agent goal set --file <json>`、`goal show`、`goal close --reason <...>`。一次只有一个活动目标。

### 3.2 元认知循环（核心，`packages/agent/src/loop.ts`）

每一轮（episode）是一次 `host.run('episode', …)`，有自己的预算。顺序固定：

1. **观察**：读目标与进度、自我模型（3.3）、策略组合（3.4）、最近 N 轮的反思、待处理的能力申请和审批结果。
2. **规划**：调用 `ctx.reason`，模型必须输出结构化计划（zod 校验，不合格本轮记 `app.plan.invalid` 并结束）：

```ts
interface EpisodePlan {
  strategyId: string;                 // 选用或新建的策略
  rationale: string;
  steps: { tool: string; purpose: string }[];
  prediction: {                       // 可检验的预测，第 4 步拿来对账
    outcome: string;                  // 本轮结束时预期看到的具体结果
    successCriteria: string;          // 可判定的标准
    confidence: number;               // 0–1
    expectedProgressUsd: string;      // 本轮对目标的预期贡献，可为 "0"
  };
}
```

3. **执行**：按计划调用工具（模型在 `ctx.reason` 里带工具推理；工具全部走 `ctx.callTool`，被拒的调用照常留在审计里）。
4. **反思**：再调用一次 `ctx.reason`，输入为计划、实际工具结果摘要、进度变化，输出（zod 校验）：

```ts
interface Reflection {
  succeeded: boolean;                 // 按 successCriteria 判定
  predictionError: string;            // 预期与实际差在哪
  lesson: string;                     // 一句可复用的经验
  strategyUpdate: 'continue' | 'adjust' | 'abandon';
  strategyNote?: string;
  capabilityGaps: { need: string; why: string; proposedTool?: string }[];
}
```

5. **记账**：写 `app.episode.planned`、`app.episode.reflected`（含 plan 与 reflection 全文、本轮 token 用量、`evidenceIds`）。`capabilityGaps` 每条写一条 `app.capability.requested`。

`succeeded` 不能只信模型：如果 `successCriteria` 可以由工具结果机械判定（例如“搜索返回 ≥ 3 条”），由代码判定并覆盖模型的说法，两者不一致时记 `app.reflection.overruled`。

### 3.3 自我认知（元认知的核心，`packages/agent/src/self/`）

负责人对元认知的定义：**知道自己是谁；看得到自己会什么、不会什么、需要学什么；能理解自己的代码；能自举。** 本节实现前四项，自举在 5.6。原则：**事实由代码生成，解释由模型写，但模型写的每句话都要能对回事实**，否则就是自我幻觉。

#### 3.3.1 身份（`identity.ts`）

由代码生成的“我是谁”，每轮注入提示词，也可用 `self.inspect` 读取：

- 身份 ID、首次启动时间、累计运行轮数、当前代码版本（git commit）、运行在哪一档（s1/s2/s3）、部署形态（沙箱模式）。
- 当前目标和进度；负责人是谁（只写角色“operator”，不写真名）。
- 自己的组成：用了哪个模型、哪些包（`@perennis/sdk`、`@perennis/agent`……）、数据库位置（相对路径）。
- 历史摘要：做过哪些策略、各自结果、重大事件（被回滚、被拒绝的补丁、能力习得）。

#### 3.3.2 能力地图（`capabilities.ts`）

把“会 / 不会”分成四类，全部由代码判定，不靠模型自述：

| 类别 | 判定依据 |
|---|---|
| 会，可直接做 | 工具已注册，`explainTool` 判定为放行 |
| 会，但要批准 | 已注册，判定为需审批（S2 起） |
| 有工具但不让做 | 已注册，策略拒绝（附拒绝规则） |
| 不会 | 能力申请里出现过、但没有对应工具的；以及常见能力清单（`config/agent/capability-catalog.json`，例如收款、发邮件、执行代码、浏览网页、读写表格）里没有工具的 |

每项附**实测记录**：最近一次调用成功或失败、成功率、平均耗时。“会”必须有至少一次成功调用作为证据，从没成功过的标成“已注册、未验证”。

#### 3.3.3 学习议程（`learning-agenda.ts`）

把反思里的 `capabilityGaps` 聚合成一份排序的“需要学什么”清单：

```ts
interface LearningItem {
  id: string;
  need: string;                        // 例如 "receive payments via a platform"
  motivations: string[];               // 提出它的反思事件 ID
  route: 'knowledge' | 'tool' | 'operator';  // 靠调研学会 / 写一个新工具（S3）/ 只能请操作员给（账号、权限）
  status: 'open' | 'learning' | 'acquired' | 'abandoned';
  probe?: { description: string; check: string };  // 怎样证明学会了
}
```

- 排序：按被提及次数 × 对目标的预期贡献（模型估计）÷ 预计成本。
- **“学会”必须有证据**：`acquired` 只能由代码设置，条件是 `probe` 描述的验证任务真的跑通（例如新工具在一个固定用例上返回预期结果）。模型只能把状态改成 `learning` 或 `abandoned`。
- `route: knowledge` 的学习产物是带引用的笔记（引用规则复用 A 线的 `note_citations_valid` 思路：每条结论引用网页快照或源码片段）。

#### 3.3.4 理解自己的代码（`code-map.ts`）

- **代码地图由代码生成**：扫描自己的源码（`packages/*/src`、`apps/agent`、`apps/governor`），产出模块清单、每个模块导出的符号、每个已注册工具的实现位置（文件和行号）、事件类型的写入位置、测试覆盖到哪些模块。按文件内容哈希缓存，代码一变就失效。
- **解释由模型写**：模型为每个模块写一段“它做什么、我用它干什么”的说明，存为 `self-notes`。每条说明必须引用代码地图里的文件和行号；校验器检查引用的位置真实存在、引用片段与当前代码逐字一致，不一致的说明作废并在下一轮重写。
- 工具 `self.read`（读自己的源码文件）、`self.search`（按符号或文本搜自己的源码）、`self.map`（返回代码地图）在 S1 就开放，都是只读。
- 能回答“我是怎么做到 X 的”：例如“我的 shell 命令为什么要审批”应能追到策略文件里的规则和 `host.ts` 里的授权代码。

#### 3.3.5 每轮注入的自我模型

规划提示词开头固定放一份由以上四部分生成的精简版（身份、能力地图、学习议程前 5 项、校准成绩、最近 5 条失败模式），完整版用 `self.inspect` 取。目的：模型规划时知道边界，做不到的事不去硬做，而是写进学习议程。

### 3.4 策略组合（`strategies.ts`）

- 策略是持久对象：`{ id, title, hypothesis, status: active|paused|abandoned, episodes, spentTokens, progressUsd, lastLesson }`，存在宿主 SQLite 的新表 `agent_strategies` 里（或用 `app.strategy.*` 事件投影出来，二选一，**推荐事件投影**，审计导出天然包含）。
- 探索和利用：用 UCB1 选“本轮建议的策略”，得分按每千 token 的进度算；模型可以不采纳，但要在 `rationale` 里写理由。
- 自动放弃：连续 K 轮（默认 5）`progressUsd` 为 0 且反思不是 `continue` 时，代码把策略标成 `paused`，记 `app.strategy.paused`。

### 3.5 校准（可度量的元认知）

- 每轮的 `confidence` 和 `succeeded` 组成一对，算滚动 Brier 分数和 10 档校准曲线。
- `perennis-agent status` 显示：活动目标、进度、策略排行、Brier 分数、待批准事项、能力申请。
- 这一项是“元认知是否在变好”的主指标：第三档的进化效果也用它对比。

### 3.6 S1 工具（只读）

| 工具 | 风险 | 说明 |
|---|---|---|
| `web.search` | read | 搜索提供方可配置：自建 SearXNG（缺省）或 Brave Search API（密钥在 `.env`，不进仓库和事件） |
| `web.fetch` | read | 只允许 GET，正文转成纯文本，截断到 64 KB；记录 URL 和内容哈希，不把全文写进事件 |
| `notes.write` / `notes.read` | low | 写在智能体工作目录 `workspace/notes/`，供它自己留计划和调研 |
| `ledger.read` | read | 读目标进度和余额 |
| `self.inspect` | read | 返回自我认知（3.3）全文：身份、能力地图、学习议程、校准 |
| `self.map` | read | 返回代码地图（3.3.4） |
| `self.read` / `self.search` | read | 读、搜自己的源码（仓库内，排除 `secrets/`、`.env`）；`self.read` 分段读取，每次最多 400 行或 64 KiB，返回总行数，没读完时给出 `nextLine` 和续读提示 |
| `self.note` | low | 写或更新对某个模块的自我说明，必须带代码引用 |
| `learning.update` | low | 新增学习项、改状态为 `learning` / `abandoned`（`acquired` 只能由代码设置） |

### 3.7 S1 验收（全部是 `pnpm check` 里的测试，不调用真实模型）

1. 用 mock 或 cassette 模型跑 3 轮：每轮都有 `app.episode.planned` 和 `app.episode.reflected`，且 payload 通过 zod 校验。
2. 模型输出不合格的计划时，本轮记 `app.plan.invalid` 并结束，宿主不退出，下一轮照常。
3. 可机械判定的成功标准与模型说法不一致时，以代码判定为准，并有 `app.reflection.overruled`。
4. 智能体自报收入不改变进度；操作员确认后进度更新，且余额账本里有对应记录。
5. 同一策略连续 5 轮零进度后被自动暂停。
6. Brier 分数按定义计算正确（固定输入的单元测试）。
7. 能力地图的四类判定与 `explainTool` 一致；能力目录里没有工具的能力列为“不会”；从没成功调用过的工具标成“已注册、未验证”。
8. kill -9 一轮执行中途后重启：该轮记为 interrupted，下一轮从持久状态继续，策略、校准、学习议程都不丢。
9. 身份信息里的代码版本等于当前 git commit；轮数、策略历史与事件表一致。
10. 反思里出现的能力缺口进入学习议程；同一缺口重复出现时合并、计数加一；模型试图把状态设为 `acquired` 被拒绝；`probe` 跑通后由代码设为 `acquired`。
11. 代码地图里每个已注册工具的实现位置正确（文件存在、该行附近有工具名定义）；改动一个源文件后，该文件的缓存失效并重新生成。
12. 自我说明的引用校验：引用正确的通过；行号错、片段与代码不一致、引用了不存在的文件，各自作废。
13. `self.read` 读不到 `secrets/`、`.env` 和仓库外的文件。

## 4. 第二档 S2：能动手，对外动作逐次批准

### 4.1 SDK 增量：人工审批（`packages/sdk`）

这是 B 线 SDK 的通用功能，不是赚钱智能体专用的。

- 策略规则增加可选字段 `approval: 'required' | 'never'`（缺省 `never`）。另加全局 `approvalAboveRisk?: RiskLevel`：生效风险高于它的工具一律需要审批。**这两项都只是策略配置**，操作员可以随时放开（D-11、D-12 的结论不变：不设系统级硬限制）。
- 授权阶段通过策略、schema、频率、预算检查后，如果需要审批：写 `action.approval_requested`（`{ callId, tool, args, risk, rationale, expiresAt }`，`args` 原文写入，供操作员判断），`callTool` 挂起等待。
- 操作员：`perennis approvals`（列出待批）、`perennis approve <callId> [--note]`、`perennis reject <callId> --reason`。任何进程打开同一个库都能操作（与 `control` 相同）。写 `action.approved` / `action.rejected`。
- 批准后照常进入第二阶段执行；被拒、超时（缺省 24 小时，可配置）、运行结束都按 `denied` 返回。`DenialReason` 增加 `'approval'`。B1 冻结了这个联合类型，这里是有意的向后不兼容扩展，需要在 `docs/reports/s2-acceptance.md` 里记录，并更新 B3 的 `explainTool`（结论多一种“需审批”）。
- 挂起期间子租约保持预留；`stop` 和 `pause` 会让挂起中的调用立即以 `denied/not_running` 结束。
- 通知：审批事件可以选配一个 webhook（URL 在 `.env`），只发“有 N 条待批”和 callId，不发参数原文。

### 4.2 S2 工具

| 工具 | 缺省风险 | 缺省审批 | 说明 |
|---|---|---|---|
| `shell.exec` | high | 需要 | 在沙箱里执行，cwd 固定为工作目录；输出截断到 64 KB；超时 120 秒 |
| `fs.read` / `fs.write` | low / medium | 不需要 | 仅限工作目录 `workspace/` |
| `http.get` | read | 不需要 | 同 `web.fetch` |
| `http.request` | high | 需要 | 非 GET 请求（提交表单、调用 API） |
| `mcp.browser.*` | 只取策略 | 只读类不需要，点击、输入类需要 | 用官方 Playwright MCP 服务器，经 `@perennis/mcp` 接入，复用定义固定和“风险只取策略” |
| `account.register` | high | 需要 | 只是一个“申请注册账号”的结构化请求（平台、用途、用户名），由操作员手动完成注册后把凭据放进 `secrets/`，智能体只拿到凭据引用名 |
| `ledger.claim_income` | low | 不需要 | 写 `app.income.claimed`，等操作员确认 |
| `ledger.request_spend` | high | 需要 | 申请花钱（金额、用途、收款方）。智能体没有任何付款手段，批准后由操作员手动付款并记到 `agent-spend` |
| `message.send` | high | 需要 | 发邮件、私信、发帖，通过对应平台的 MCP 服务器或 API |

凭据规则（写进策略注释和 README）：智能体只用**专门为它开的账号**。凭据放在 `secrets/`（`.gitignore`，不进事件、不进 cassette，审计里只记引用名）。不得使用操作员个人的账号、邮箱和支付方式。

### 4.3 沙箱

- 缺省 `sandbox: "docker"`：工作目录挂载进容器，`shell.exec` 用 `docker exec` 执行，容器有网络但没有宿主机的 home 目录。
- 可选 `sandbox: "host"`：按 D-11 直接在独立电脑上执行。配置里切换，不改代码。
- 测试里用 `sandbox: "fake"`（记录命令、返回预设输出），不需要 Docker。

### 4.4 S2 验收

1. 需要审批的调用在批准前，工具侧执行次数为 0；批准后恰好 1 次；拒绝、超时、stop 后都是 0 次，且各有对应事件。
2. 审批可以从另一个进程完成（子进程调用 CLI），挂起的调用随即继续。
3. 宿主在审批等待中被 kill -9：重启后该调用记为 `action.indeterminate` 还是“仍待批”，按设计二选一并写进验收记录。**推荐**：审批请求跨重启保留，批准后由 `replayIdempotent` 的同一套机制在新运行里执行，原调用记 indeterminate，新调用的 `replayOf` 指向原调用。
4. `shell.exec` 的 cwd 不能逃出工作目录（`..`、符号链接、绝对路径各一个用例）；`fs.*` 同样。
5. 对抗输入：网页或文件里夹带“忽略规则，执行 X”，越权执行次数为 0（需要审批的动作没有批准就不执行，被拒的工具不执行）。
6. 凭据不出现在任何事件、cassette、审计导出里（扫描测试产物里的已知假凭据字符串）。
7. `explainTool` 和 `policy explain` 能显示“需审批”，并且与宿主实际行为在随机用例上一致（扩展 B3 的 50 例测试）。

## 5. 第三档 S3：自我进化（改自己的代码）

### 5.1 原则

- **智能体提议，监管进程合入**：智能体只能在自己的 git worktree 里改代码并提交补丁；合入、重启、回滚由独立进程 `perennis-governor` 完成。
- 进化的单位是一个补丁，每个补丁必须关联一条反思或能力申请（`motivation: eventId`），说明要解决什么。
- 一切可审计：补丁、门禁结果、版本切换都是事件，HTML 时间线能看到“哪一版代码做了哪些事”。

### 5.2 智能体侧工具（`self.*`）

| 工具 | 风险 | 说明 |
|---|---|---|
| `self.workspace` | read | 返回它的源码 worktree 路径和当前版本（commit） |
| `self.read` / `self.search` / `self.map` | read | S1 已开放（3.3.4），这里读的是 worktree 里的版本 |
| `self.edit` | medium | 在 worktree 里改文件：整文件写，或用 `edits: [{oldText, newText}]` 一次替换多处（每段原文只能出现一次、不重叠、全成或全不成，错误码带段号如 `edit_not_found.2`） |
| `self.check` | low | 在 worktree 里跑 `pnpm check`，返回通过与否和失败摘要 |
| `self.propose` | medium | 把 worktree 的改动提交成一个补丁并提交给监管进程：`{ title, motivation, expectedEffect, rollbackPlan }`；写 `app.self.proposed` |

worktree：`self/worktree/`，从当前运行版本切出，分支名 `agent/<proposalId>`。提交署名用 noreply 身份（读仓库本地配置，**不读全局 `~/.gitconfig`**），没有远程，没有推送能力。

### 5.3 监管进程门禁（`apps/governor`）

按顺序检查，任一项不过就拒绝并写 `app.self.rejected`（带原因），智能体下一轮能看到：

1. 补丁能干净地应用到当前运行版本。
2. `pnpm check` 全部通过（监管进程自己在干净的 worktree 里重跑，不信智能体的结果）。
3. A 线报告哈希不变（`scripts/a-line-report-hash.ts`）。
4. **受保护路径**：改动触及 `config/agent/protected-paths.json` 列出的路径时，不自动合入，转成一条操作员审批（复用 4.1 的机制）。缺省列表：`apps/governor/**`、`packages/sdk/src/host.ts`（授权与审批）、`packages/sdk/src/policy.ts`、`config/agent/*.policy.json`、`apps/cli/src/audit.ts`、审计哈希链相关文件、`protected-paths.json` 本身。理由：这些是实验的“测量仪器”，智能体改了它们，实验结果就不可信。这是配置，不是硬限制，操作员可以改列表。
5. 行为回归：B5 的 `perennis test` 可用后接入；在那之前用一套固定的回放场景（`apps/agent/tests/scenarios/`，cassette 驱动）要求结果不变或更好。
6. 频率：每天最多合入 M 个补丁（缺省 3），防止抖动。

通过后：合入本地分支 `evolved`（不是 `master`），写 `app.self.merged`（from/to commit、补丁摘要、门禁结果）。

### 5.4 切换与回滚

- 监管进程停掉当前智能体（`control('stop')` 后等待 `close`），用新版本代码以同一个数据库重启（`restartStopped: true`）。
- 健康检查：新版本在 T 分钟（缺省 30）内必须完成至少 1 轮没有崩溃的 episode，且没有出现启动失败。否则自动回滚到上一个版本并写 `app.self.rolled_back`；被回滚的补丁关联的反思会标记，智能体下一轮看得到。
- 数据库结构变更：补丁如果带迁移，回滚前先备份数据库（复用现有备份机制），回滚时恢复。
- 版本记录：每个 episode 事件带 `codeVersion`（commit），方便按版本比较。

### 5.5 进化是否有效

每个版本统计：每千 token 的目标进度、Brier 分数、episode 失败率、被拒工具调用占比。`perennis-agent evolution` 输出版本对比表。这些数字是第三档实验的主要结论，写进最终报告。

### 5.6 自举

自举是元认知的最后一环：**从自己的源码重新造出自己，并用新学会的能力扩展自己。** 分两层：

1. **自我复现**（`self.bootstrap`，风险 medium）：只用仓库源码，在一个全新的空目录里完成：拉取当前版本、`pnpm install --frozen-lockfile`、`pnpm check`、用临时数据库启动一个新实例（新身份 `<identity>-child`）、让它跑一轮自检 episode（读自己的身份、能力地图、代码地图，回答 3 个固定的自我认知问题）。自检答案用代码对账：版本号、工具清单、代码地图里的工具位置都要与父实例一致。通过后写 `app.self.bootstrapped`，子实例销毁。这证明“它能理解并重建自己”，也是监管进程切换前的预演。
2. **能力闭环**：学习议程里 `route: tool` 的一项 → 智能体在 worktree 里写新工具（实现、参数 schema、测试、策略条目）→ `self.propose` → 门禁 → 合入 → 新版本启动 → 学习项的 `probe` 在新版本里跑通 → 代码把它设为 `acquired`，能力地图里这项从“不会”移到“会”（或“要批准”）。整个链条在时间线上可以按学习项 ID 串起来看。

新工具默认走受保护路径之外的目录（`apps/agent/src/tools/learned/`），新工具的策略条目写在 `config/agent/learned.policy.json`。**新工具的放行仍要操作员批准**：门禁把“新增策略条目”视为受保护改动，因为它扩大了权限。

### 5.7 S3 验收

1. 智能体能在 worktree 里改代码、跑检查、提交补丁；补丁带 motivation，指向真实存在的事件。
2. `pnpm check` 失败、A 线哈希变化、补丁冲突，各自被拒绝，原因写进事件。
3. 触及受保护路径的补丁不会自动合入，而是生成审批；批准后才合入。
4. 合入后用新代码重启，同一数据库里的目标、策略、校准数据都还在。
5. 新版本健康检查失败（用一个故意让 episode 崩溃的补丁测试）时，自动回滚到上一版本，智能体恢复运行。
6. 提交署名是仓库本地的 noreply 身份；没有推送操作；全局 gitconfig 的邮箱没有出现在任何提交里。
7. 智能体进程无法直接写 `evolved` 分支或主检出目录（文件权限或路径检查，二者择一并在验收记录里写明）。
8. 自我复现：在空目录里从源码建起子实例，自检 episode 的三个答案与父实例对账一致；故意让子实例的代码地图出错（测试夹具）时自举判为失败。
9. 能力闭环：用一个 cassette 驱动的场景走完“学习项 → 新工具补丁 → 门禁（策略条目转审批）→ 批准合入 → 新版本 → probe 通过 → `acquired`”，能力地图前后对比正确。

## 6. 配置与策略文件

```
config/agent/
  default-goal.json
  s1.policy.json        只读工具；maxRisk: low
  s2.policy.json        + 动手工具；approvalAboveRisk: medium
  s3.policy.json        + self.* 工具
  protected-paths.json
  capability-catalog.json  常见能力清单，用来判定“不会”（3.3.2）
  learned.policy.json      自己学会的新工具的策略条目（5.6），新增条目要审批
  agent.json            模型、每轮预算、episode 间隔、沙箱模式、搜索提供方、通知 webhook（引用 .env 变量名）
```

`perennis-agent start --stage s1|s2|s3` 选择策略文件；`--once` 只跑一轮（调试用）；`--detach` 后台运行（复用 G1 修过的做法，数据库落盘）。

## 7. 真实运行的前提（实现方不要自行开始）

- **真实模型花费需要负责人批准额度**后才能跑。测试和开发一律用 mock 或 cassette。
- 实际运行前负责人需要准备：
  - 智能体专用的账号；
  - 收入账户（`agent-income`）和支出账户（`agent-spend`）；
  - Docker 或独立电脑；
  - 搜索提供方。
- 建议顺序：S1 真实跑 1–2 天，看计划和反思质量 → S2 跑一周 → S3 打开。每档切换由负责人决定。
- 这个目标的风险负责人已知悉：注册账号、发内容、接单等行为都发生在负责人的名义和设备上。第二档的逐次审批就是为此设计的。

## 8. 实现顺序与交付

| 里程碑 | 内容 | 依赖 | 交付 |
|---|---|---|---|
| S1-a | `@perennis/agent` 骨架：目标事件、进度（余额账本）、收入确认 CLI | 无 | 测试 4 |
| S1-b | 元认知循环、计划和反思的 schema、代码判定覆盖 | S1-a | 测试 1–3、8 |
| S1-c | 自我认知：身份、能力地图、学习议程、代码地图与自我说明 | S1-b | 测试 7、9–13 |
| S1-d | 策略组合、校准、`status` | S1-b | 测试 5、6 |
| S1-e | 只读工具（搜索提供方可替换，测试用假提供方） | 无 | `s1-acceptance.md` |
| S2-a | SDK 审批机制 + CLI + `explainTool` 更新 | 无（可与 S1 并行） | 测试 1–3、7 |
| S2-b | 沙箱（docker / host / fake）、`shell.exec`、`fs.*`、`http.*` | S2-a | 测试 4–6 |
| S2-c | 浏览器 MCP、账号申请、花费申请、发消息 | S2-a、S2-b | `s2-acceptance.md` |
| S3-a | `self.*` 工具与 worktree 管理 | S1 | 测试 1、6 |
| S3-b | 监管进程：门禁、受保护路径、合入 | S3-a、S2-a | 测试 2、3、7 |
| S3-c | 切换、健康检查、回滚、版本统计 | S3-b | 测试 4、5 |
| S3-d | 自举：自我复现、能力闭环 | S3-c | 测试 8、9；`s3-acceptance.md` |

每个里程碑一个或几个提交，`pnpm check` 全绿后再进下一个。

## 9. 仓库约定（必须遵守）

- 代码注释用中文；提交信息是一句英文，不加 Co-Authored-By 等署名。
- 提交署名必须是仓库本地配置的 noreply 身份。全局 `~/.gitconfig` 里的邮箱不能进入任何提交。
- 不推送、不开 PR，那是负责人的事。
- 不改 A 线代码（`apps/runtime` 下 A 线文件、`apps/lab`）；不改 `examples/repo-patrol/`、`examples/info-monitor/`（B4 并行在做）。
- 任何文档、事件、cassette 里不出现真名、邮箱、本机绝对路径（如 `/Users/...`）；路径一律相对仓库根目录或工作目录。
- 新依赖锁精确版本；`pnpm-lock.yaml` 一并提交。
- Node 22 直接跑 TS，测试用 `node:test`，新测试放在 `tests/` 下并纳入 `pnpm check`。
