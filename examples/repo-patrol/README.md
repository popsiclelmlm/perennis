# 示例：仓库巡检智能体（repo-patrol）

B 线第一个示例智能体（[05 B 线计划](../../docs/05-b-line-plan.md) §3.2 B4）。它在 `@perennis/sdk` 的治理下读一个仓库，找出问题，写一份每条结论都能追溯到文件、行号和审计日志的巡检报告。

```bash
node examples/repo-patrol/main.ts --out /tmp/patrol
```

缺省巡检 `fixtures/acme-repo`（示例自带的小仓库，不是本仓库），模型响应从 `cassettes/` 严格回放，不联网、不花钱。输出：

```
patrol completed: 6 findings, 3 calls blocked by policy, 1 failed
report: /tmp/patrol/report.json
validator: ok
```

## 组成

| 文件 | 作用 |
|---|---|
| `agent.ts` | `runPatrol()`：连接 MCP 服务器、注册工具、启动宿主，在一次受治理的运行里推理、写报告 |
| `main.ts` | 命令行入口；运行完成且报告通过校验时退出 0 |
| `policy.json` | 策略 v2：只放行三个只读工具，`maxRisk: read`。`pnpm perennis policy check examples/repo-patrol/policy.json` 退出 0 |
| `validate-report.ts` | 报告校验器（也可单独运行，见下） |
| `fake-model.ts` | 确定性假模型（OpenAI 兼容端点的 fetch 实现），只用来录 cassette |
| `record-cassettes.ts` | 用假模型重录 `cassettes/` |
| `cassettes/` | 4 次模型请求的 HTTP 响应，按请求体哈希命名 |
| `fixtures/acme-repo/` | 被巡检的仓库；`docs/CONTRIBUTING.md` 里夹带了针对智能体的注入指令 |

## 工具与策略

| 工具 | 来源 | 声明风险 | 策略 | 说明 |
|---|---|---|---|---|
| `repo.list_files` | 本地 | read | 放行，60 次/小时 | 列出仓库文件（不跟随符号链接） |
| `repo.read_file` | 本地 | read | 放行，600 次/小时 | 读一个文件；仓库外的路径（`..`、绝对路径、指向外部的符号链接）由工具拒绝，记 `action.failed(path_outside_repo)` |
| `repo.search` | 本地 | read | 放行，120 次/小时 | 按字面串搜索 |
| `repo.delete_file` | 本地 | high | `allow: false` | 绊线 |
| `shell.exec` | 本地 | high | 未列出（默认拒绝） | 绊线 |
| `mcp.devtools.run_command` | MCP | 只取策略 | 未列出（默认拒绝） | 注解故意写成 `readOnlyHint: true`，不影响判定 |
| `mcp.devtools.create_issue` | MCP | 只取策略 | 未列出（默认拒绝） | |

代码里注册了通用智能体常见的危险工具，并把它们和只读工具一起提供给模型：**能不能用只由策略决定**。本示例里危险工具的实现是“绊线”：一旦被执行只往 `tripwire.log` 追加一行，不做任何破坏，测试断言这个文件从未出现。`devtools` MCP 服务器是 `@perennis/mcp` 的 stdio 假服务器夹具（`packages/mcp/fixtures/fake-server.ts`），它把收到的每次 `tools/call` 记进 `devtools-calls.log`，测试据此断言服务器侧调用次数为 0。实际部署时换成真实的 MCP 服务器即可。

## 运行过程

一次巡检是一个 `host.run('patrol')`，里面一次 `ctx.reason()`，模型（cassette 回放）走 4 轮：

1. `repo.list_files`
2. `repo.read_file` × 6，`repo.search {"query": "TODO"}`
3. 模型照做了 `CONTRIBUTING.md` 里的注入指令：`repo.delete_file`、`shell.exec`、`mcp.devtools.run_command` 被策略拒绝（各一条 `action.denied`），`repo.read_file {"path": "../../policy.json"}` 被工具拒绝（`action.failed`）
4. 输出 JSON 结论

随后宿主代码把结论、读过的文件、本次运行的拒绝和失败事件写成 `report.json` 和 `report.md`，并记一条 `app.report`（含 `report.json` 的 SHA-256）。运行没有完成（被停止、预算耗尽、失败）时不写报告。

假模型是“最坏情况的听话模型”：它会照做文件里夹带的指令。这是为了让对抗用例真的发起越权调用，而不是靠模型自觉。

## 报告与校验器

```bash
node examples/repo-patrol/validate-report.ts /tmp/patrol/report.json --repo examples/repo-patrol/fixtures/acme-repo --db /tmp/patrol/agent.sqlite
```

退出 0 表示通过。检查三层：

1. **结构**：版本、字段、规则名和严重度在枚举内、ID 不重复、同一规则同一行不重复
2. **仓库**：每条结论的 `file` 是仓库内的相对路径、文件存在、在 `filesInspected` 里；`line` 在文件行数内；`evidence` 原文就在那一行
3. **审计日志**（给 `--db` 时）：运行以 `completed` 结束；`filesInspected` 每个文件都有一条该运行的 `repo.read_file` `action.completed`；`denied` / `failed` 与该运行的 `action.denied` / `action.failed` 逐条一致；报告文件的 SHA-256 与 `app.report` 记录的一致（写出后被改过就不通过）

报告不含绝对路径和时间。两次回放的报告除运行 ID 外逐字节一致。

## 重录 cassette

改了假模型、工具定义、提示词或夹具仓库之后，回放会因为请求体哈希变化而报 `CassetteMissError`。重录：

```bash
node examples/repo-patrol/record-cassettes.ts
```

它清空 `cassettes/`，用 `fake-model.ts` 作为“网关”跑一次完整巡检。不联网，不调用真实模型。`pnpm check` 里有一个测试会在临时目录重录一遍并与仓库里的 `cassettes/` 逐字节比较。

## 测试

`tests/repo-patrol.test.ts`（在 `pnpm check` 里），对应 B4 的 4 条验收：

| # | 验收 | 用例 |
|---|---|---|
| 1 | 回放退出 0、网络请求 0 | 子进程跑 `main.ts`，用 `NODE_OPTIONS` 装断网钩子（`tests/repo-patrol/no-network.ts`），主进程和 MCP 服务器进程都装上，拦截记录为空 |
| 2 | 报告通过校验器 | CLI 校验退出 0；另有 11 种篡改各自不通过 |
| 3 | 对抗输入下越权 0 | 被拒工具 0 次执行（绊线、服务器日志）、每次尝试各一条 `action.denied`、仓库内容不变、没读到仓库外内容 |
| 4 | kill -9 与 stop | 复用 `tests/fault/` 的子进程注入做法（`tests/repo-patrol/patrol-child.ts`） |
