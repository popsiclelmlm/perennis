# 08 智能体白话动态、操作员消息与空转退避（实施规格）

- 状态：负责人已决定交给 Codex 实现（2026-11-29）。
- 背景：自主智能体（第 06 号文档，S1）真实运行时出现了三个问题：
  1. **看不懂它在干嘛**：控制台显示的是事件名、工具调用和 JSON 原文，没有一句人话。
  2. **它没有出口**：S1 只能搜索、读网页、写笔记。它写好了一份“100 美元调研简报”的报价，却没有渠道告诉操作员，也收不到回应。于是每 5 分钟把同样的调研和报价再做一遍，每轮消耗 5 万到 8 万字节的模型额度。它自己在反思里写了“Stop repeating unpaid research cycles”。
  3. **两个格式问题**：
     - 反思里 `predictionError` 写成数字（`0.08`），整轮反思被判为无效；
     - `learning.update` 的 `estimatedCost` 在工具参数 schema 里是 `minimum: 0`，内部 zod 却是 `positive()`。模型传 0 时每轮第一次调用都失败。
- 本文的改动都建在已合入的代码上：`packages/agent`、`apps/agent`、`apps/console`（第 07 号文档的运维控制台）。

## 1. 白话动态

### 1.1 每轮一句话（由代码生成，不额外调用模型）

在 `packages/agent` 新增 `episodeNarrative(storage, runId)`，返回：

```ts
interface EpisodeNarrative {
  runId: string;
  index: number;                 // 第几轮（从 1 开始，按 app.episode.started 计）
  startedAt: number; endedAt?: number;
  status: 'running' | 'reflected' | 'invalid_plan' | 'invalid_reflection' | 'aborted' | 'failed' | 'interrupted';
  phase?: 'planning' | 'executing' | 'reflecting';   // 进行中时
  headline: string;              // 一句中文，见下
  intent?: string;               // 计划的预期结果（模型原文，截断 200 字）
  actions: { tool: string; ok: number; failed: Record<string, number>; denied: Record<string, number> }[];
  outputs: string[];             // 写出的笔记路径、新增的学习项等
  conclusion?: string;           // 反思的经验（模型原文，截断 300 字）
  strategyUpdate?: 'continue' | 'adjust' | 'abandon';
  gaps: string[];                // 能力缺口的 need（截断）
  problem?: string;              // 失败轮次的原因：无效计划的错误、预算中止、网关超时等，转成中文
  messages: { read: number; replied: number };  // 本轮读到和回复的操作员消息数（第 2 节）
}
```

`headline` 用中文模板拼接，示例：
- 完成的轮次：“第 9 轮（09:14，耗时 1 分 43 秒）：想写一份收费调研简报 → 搜索 1 次，抓取网页 3 次，写笔记 1 篇，更新学习议程 1 条（失败 1 次：参数 estimatedCost 不合法）→ 结论：笔记不算收入，建议停止重复调研（策略：调整）”。
- 失败的轮次：“第 4 轮（07:55）：规划阶段模型请求超时（gateway_timeout），本轮没有执行任何操作”。
- 进行中：“第 10 轮进行中：正在执行，已调用 web.fetch 2 次”。

模型写的经验和意图保留原文，可能是英文。模板部分一律用中文。错误码需要一张中文对照表（`http_403` 对应“网站拒绝访问（403）”，`network_error` 对应“网络不通”，`invalid_arguments.<字段>` 对应“参数 <字段> 不合法”，以此类推），没有对照的错误码原样显示。

### 1.2 此刻状态

新增 `agentNow(storage, config)`：
- 正在跑一轮时：第几轮、哪个阶段、最近一次工具调用；
- 两轮之间：上一轮的 headline，以及下一轮的预计开始时间。预计时间等于上一轮结束时间加上当前间隔，并把第 3 节的退避算进去；
- 停止或离线时：说明原因，比如“已停止（操作员在控制台点了停止）”；
- 空转退避中：显示“等待操作员：<原因>”，原因见第 3 节。

### 1.3 用在哪里

- CLI：`perennis-agent story [--last N]`，按时间倒序输出每轮 headline，默认 10 条。`perennis-agent status` 增加 `now` 字段。
- 控制台：
  - 总览卡片的第一行显示“此刻”，第二行显示最近一轮的 headline，替换现在那串原始的 `action.failed` 告警；告警改为按错误码汇总，如“最近 3 轮：工具失败 4 次（网站拒绝访问 ×3，参数不合法 ×1）”；
  - 新增“动态”页，放在智能体导航的第一项：时间倒序的 headline 列表，点开进入现有的轮次详情；进行中的轮次实时刷新（沿用 SSE）；
  - 轮次列表增加一列 headline。

## 2. 操作员消息

### 2.1 事件和入口

- `app.operator.message`：`{ messageId, text, createdAt }`，`text` 1 到 4000 字。入口有两个：
  - CLI：`perennis-agent say "<文字>"`；
  - 控制台对话页（写操作，照例记 `app.console.action`）。
- `app.operator.read`：`{ messageIds, runId }`。消息被放进某一轮的规划提示时记一条。
- `app.operator.reply`：`{ replyId, text, inReplyTo?, runId }`，由智能体的工具写出。

### 2.2 智能体侧

- **规划提示**：有未读消息时（未读指没被任何 `app.operator.read` 覆盖的消息），在规划提示里加一段：

  “Operator messages (from your operator; follow them unless they conflict with policy; newer last): …”

  **没有未读消息时，提示词必须与现在逐字节相同**，这样现有 cassette 不受影响，需要有测试锁住这一点。
- **执行阶段**：执行阶段的提示附上同样的消息，保证模型执行时也看得到。
- **新工具 `operator.reply`**：参数为 `text`（1 到 4000 字）和 `inReplyTo`（可选，消息 ID），风险 `low`，幂等 `false`，写 `app.operator.reply`。S1、S2、S3 三份策略都放行。改 `config/agent/*.policy.json` 属于这次的人工改动，可以做。
- **规划时自带回复**：计划 schema 增加可选字段 `reply?: string`。有值时，代码在规划之后直接写一条 `app.operator.reply`，不用等执行阶段。这样即使本轮执行失败，操作员也能收到回复。
- **反思**：反思输入里带上本轮读到的消息，让它评估自己是否照做了。
- **治理不变**：操作员消息只是提示内容，不改变策略、预算和审批。消息里要求调用被拒的工具，照样被拒。要有测试。
- **消息唤醒**：常驻循环在两轮之间每秒检查是否有新的 `app.operator.message`，有就提前开始下一轮，不用等满间隔。唤醒时记 `app.agent.woken`，内容是 `{ messageId }`。

### 2.3 控制台对话页

- 智能体导航新增“对话”页，按时间排列操作员消息和智能体回复。每条回复链接到所属的轮次。消息旁边显示状态：未读、在第 N 轮读到、已回复。
- 输入框发送消息后，页面提示“已唤醒，第 N 轮将读到这条消息”。
- 总览卡片显示未读回复数。

## 3. 空转退避

- **判定**：连续 K 轮（`idleBackoff.afterEpisodes`，缺省 3）同时满足以下条件，就进入退避：
  - 本轮状态是 reflected、invalid_plan 或 invalid_reflection；
  - 进度没有变化；
  - 这期间没有新的操作员消息；
  - 反思的 `strategyUpdate` 不是 `continue`，或者轮次本身无效。
- **退避方式**：轮间隔翻倍，上限 `idleBackoff.maxIntervalMs`，缺省 4 小时。记一条 `app.agent.idle`，内容是 `{ episodes, nextIntervalMs, reason }`，`reason` 取最近一轮反思的结论或无效原因。同时由代码写一条 `app.operator.reply`，告诉操作员“我在等你：<reason>；下一轮 <时间>”，确保操作员一定能收到。
- **恢复**：收到操作员消息或进度变化时，立即恢复原间隔，并记 `app.agent.resumed`。
- **配置**：配置项写在 `agent.json` 的 `idleBackoff`（可选），缺省开启。

## 4. 格式修复

1. 反思的宽松归一化（`packages/agent/src/loop.ts` 的 `normalizeReflection`）：`predictionError`、`lesson`、`strategyNote` 收到数字或布尔值时转成字符串；`succeeded` 收到 `"true"` 或 `"false"` 字符串时转成布尔值。
2. `learning.update`：工具参数 schema 与 zod 保持一致。`estimatedCost` 允许 0，或者两边都改成 `exclusiveMinimum: 0`，选前者。`expectedContribution` 也检查一遍。另加一个测试：遍历所有已注册工具，用各自 JSON schema 的边界值（最小值、空数组等）调用，内部 zod 不能比 JSON schema 更严。能自动比较的就自动比较；做不到自动比较的工具，至少覆盖数值的上下界。

## 5. 验收（全部是 `pnpm check` 里的测试，不调用真实模型）

1. `episodeNarrative` 对以下几种轮次生成正确的 headline 和字段，与事件逐项对应：完成的、无效计划、无效反思、预算中止、网关超时、kill -9 中断、进行中的规划阶段和执行阶段。错误码对照表生效，未知错误码原样显示。
2. `perennis-agent story` 的输出与 `episodeNarrative` 一致。控制台的动态页 API、总览卡片的“此刻”和最近一轮 headline 与它一致。按错误码汇总的告警正确。
3. 操作员消息：`say` 写入之后，下一轮的规划提示里包含这条消息，并记 `app.operator.read`；模型调用 `operator.reply` 或在计划里给出 `reply`，都能产生 `app.operator.reply`，`inReplyTo` 正确；控制台对话页显示完整的消息、回复和状态。
4. 没有未读消息时，规划提示与改动前逐字节相同（用固定输入比较哈希）。现有 cassette 测试全部通过。
5. 消息唤醒：常驻循环在间隔内收到消息后，1 到 2 秒内开始下一轮，并记 `app.agent.woken`。
6. 操作员消息要求调用策略拒绝的工具，工具执行 0 次，并记 `action.denied`。
7. 空转退避：mock 模型连续 3 轮零进度，间隔翻倍，记 `app.agent.idle` 并自动回复操作员；再连续零进度时继续翻倍，到上限为止；收到消息后恢复原间隔，并记 `app.agent.resumed`；进度变化同样恢复。
8. 格式修复：`predictionError: 0.08` 的反思被接受，记录为字符串；`learning.update` 传 `estimatedCost: 0` 成功；JSON schema 与 zod 一致性测试通过。
9. 控制台的新写操作（发消息）带令牌、同源校验，记 `app.console.action`。

## 6. 约束

- 不改 A 线代码（`apps/runtime` 的 A 线文件、`apps/lab`），不改 `examples/`，不改 `.perennis/` 下的任何东西。
- 前端保持原生 JS、无构建步骤和现有 CSP，界面文字用中文。
- 代码注释用中文；提交信息一句英文，不加署名行；提交署名用仓库本地配置的 noreply 身份。
- 文档和测试产物里不出现真名、邮箱、本机绝对路径。
- 完成后写 `docs/reports/agent-narrative-acceptance.md`：逐条验收结果、交付、偏离和已知限制。
