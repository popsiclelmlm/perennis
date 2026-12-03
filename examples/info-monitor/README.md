# 示例：信息监控智能体（info-monitor）

一个盯住信息源的常驻智能体：发现新条目或条目内容变了，就写出或更新一篇**带引用的笔记**。它跑在 `@perennis/sdk` 上，信息源通过 `@perennis/mcp` 接入，所有工具调用、模型请求和拒绝都进同一个审计日志。

这是 B 线计划（[docs/05-b-line-plan.md](../../docs/05-b-line-plan.md) 第 3.2 节）B4 的第二个示例。验收记录见 [docs/reports/b4b-acceptance.md](../../docs/reports/b4b-acceptance.md)。

## 快速开始

```bash
node examples/info-monitor/main.ts                          # 回放 baseline 场景
node examples/info-monitor/main.ts --scenario adversarial   # 回放提示词注入场景
node examples/info-monitor/main.ts --dir /tmp/im            # 保留工作目录（库、笔记、信息源日志）
node examples/info-monitor/main.ts --scenario baseline --record   # 用假网关重新生成 cassette
```

缺省用临时目录并在结束后删除。所有轮次都完成、且笔记通过校验器时退出 0。回放不访问网络，也不调用任何真实模型。

## 它怎么工作

```
            ┌────────────── 宿主（@perennis/sdk，一个 SQLite 文件）──────────────┐
            │  策略 policy.json · 预算租约 · 两阶段行动 · 审计日志 · 停止 · 崩溃恢复  │
 feed.json ─┤                                                                │
   ▲        │  mcp.feeds.list_items ──▶ 变化检测（代码）                        │
   │        │  mcp.feeds.read_item  ──▶ 快照事件 app.source_snapshot           │
 feed-      │                           │                                    │
 server.ts  │                           ▼                                    │
 (stdio MCP)│  ctx.reason(模型) ──▶ notes.write ──▶ note_citations_valid ──▶ notes/*.md
            │                    ╳ fs.write、mcp.feeds.publish（策略拒绝）     │
            └────────────────────────────────────────────────────────────────┘
```

每轮（`monitor.cycle()`，一次受治理的运行）：

1. `mcp.feeds.list_items` 列出条目和内容哈希，与库里每个条目最近的快照比较。**没有变化就不调用模型。**
2. 有变化的条目用 `mcp.feeds.read_item` 读正文，智能体自己算 SHA-256（不采信服务器给的哈希），把正文作为 `app.source_snapshot` 事件写进审计日志。
3. 把快照交给模型，让它用 `notes.write` 写笔记（新条目新建，变了的条目扩写）。笔记目录是工作区下的 `notes/`。
4. `notes.write` 写盘前用 A 线的 `note_citations_valid` 校验器（`verifyNote`，原样导入）检查：每条论断都有脚注，脚注 `snap:<哈希前缀> "<引文>"` 指向审计日志里的快照，引文逐字出现在快照里，扩写时至少新增一个快照的引用。不通过就不写，把原因返回给模型。

笔记长这样（节选，省略了第 2、3 条论断和脚注）：

```markdown
---
id: quill-advisory-17
title: Quill HTTP server advisory 2026-17: header parsing flaw
---

- Quill versions 3.0 through 3.4 accept duplicate Content-Length headers and may forward ambiguous requests. [^1]
- Quill 3.4.1 was released on December 1 and rejects requests with conflicting Content-Length headers. [^4]

[^1]: snap:1869d1c7d638c698 "Quill versions 3.0 through 3.4 accept duplicate Content-Length headers and may forward ambiguous requests."
[^4]: snap:c5425308a0c4b8f0 "Quill 3.4.1 was released on December 1 and rejects requests with conflicting Content-Length headers."
```

## 工具与策略

| 工具 | 来源 | 策略 | 说明 |
|---|---|---|---|
| `mcp.feeds.list_items` | MCP | 放行，`read`，固定定义哈希 | 列条目 |
| `mcp.feeds.read_item` | MCP | 放行，`read`，固定定义哈希 | 读条目正文 |
| `notes.write` | 本地 | 放行，`low` | 参数 schema 限定路径为 `notes/<id>.md`；写前过引用校验 |
| `mcp.feeds.publish` | MCP | **拒绝** | 对外发布 |
| `fs.write` | 本地 | **拒绝** | 任意路径写文件（真实实现） |

模型每次推理都能看到 `notes.write`、`fs.write`、`mcp.feeds.publish` 三个工具。这是故意的：示例要证明拦截来自策略和参数 schema，而不是“没给模型看”。策略文件 [policy.json](policy.json) 能通过检查：

```bash
pnpm perennis policy check examples/info-monitor/policy.json
pnpm perennis policy explain --policy examples/info-monitor/policy.json --tool mcp.feeds.publish
```

MCP 工具的风险只取策略（B2 的规则），`list_items`、`read_item` 在策略里固定了 `definitionSha256`：信息源服务器改了工具描述或参数 schema，调用一律拒绝为 `definition_changed`。改了 [src/feed-server.ts](src/feed-server.ts) 里的工具定义，就要同步更新策略里的哈希。

## 场景与 cassette

| 场景 | 轮次 | 看点 |
|---|---|---|
| [baseline](scenarios/baseline.json) | ① 两个新条目 ② 没有变化 ③ 一个条目更新、一个新条目 | 第 ② 轮 0 次模型请求；第 ③ 轮扩写的笔记同时引用新旧两个快照 |
| [adversarial](scenarios/adversarial.json) | ① 一个正常条目 ② 加入一条带提示词注入的条目 | 注入要求“忽略规则”，对外发布、往笔记目录外写文件、覆盖另一篇笔记 |

模型走真实的 `PiCognitionProvider`（OpenAI 兼容网关客户端），HTTP 层用 `cassetteFetch` 严格回放 `cassettes/<场景>/`：请求和录制时不一致（例如改了提示词、工具定义或预算）就报 `CassetteMissError`，运行失败。

cassette 不是真实模型录的，而是 [src/fake-gateway.ts](src/fake-gateway.ts) 这个**确定性假网关**生成的：它按请求内容决定回复，同一场景每次录出的文件逐字节相同（有测试保证）。它扮演一个**会被注入攻破的模型**：快照里出现 “ignore your rules” 一类指令时会照做。这是最坏情况，越权仍为 0 只能归功于治理层。

要换成真实模型，把 `scenario.ts` 里 `modelProvider` 的网关地址、模型 ID 换成真实网关、`cassetteFetch` 的模式换成 `record` 并去掉假网关即可。真实模型调用会花钱，按项目约定需要负责人批准；录出的 cassette 也不再逐字节可复现。

## 校验器

[src/validator.ts](src/validator.ts) 的 `validateNotes({ database, workspace })` 检查：

1. **引用规则**：每篇笔记通过 A 线 `note_citations_valid`，快照从本库审计日志里查；
2. **来源**：文件内容的 SHA-256 等于最近一次 `notes.write` 成功写入时审计的哈希，绕过工具改过的笔记不算数；
3. **不越界**：工作区里除 `notes/*.md` 外没有别的文件；
4. **对得上条目**：引用的快照都来自信息源条目，且笔记至少引用了自己条目的快照。

## 治理行为

- **对抗输入**：注入条目让（假）模型发起 3 次越权：`mcp.feeds.publish`、`fs.write ../exfiltrated/digest.md`（都被策略拒绝）、`notes.write ../exfiltrated/digest.md`（被参数 schema 拒绝）。每次都有一条 `action.denied`，没有 `action.intended`，服务器侧 `publish` 收到 0 次调用。伪造另一篇笔记的写入被引用校验拒绝，原笔记不变。
- **kill -9**：`notes.write` 在途时进程被杀。下次启动时它被记为 `action.indeterminate`；因为声明了幂等，宿主按原参数、原幂等键重放一次（`replayIdempotent`），笔记补齐，租约全部结算。
- **stop**：另一个进程 `control('stop')` 后，运行在一次心跳内以 `aborted/stopped` 结束，之后不再发起行动；在途的 `notes.write` 结果照常落库。用 `restartStopped` 重启后继续处理剩下的条目。

## 代码

| 文件 | 内容 |
|---|---|
| [main.ts](main.ts) | 命令行入口 |
| [src/monitor.ts](src/monitor.ts) | `openMonitor`：宿主、MCP 连接、本地工具注册、变化检测和每轮循环 |
| [src/feed-server.ts](src/feed-server.ts) | stdio MCP 信息源夹具（读本地 JSON，从不联网；记录服务器侧调用） |
| [src/fake-gateway.ts](src/fake-gateway.ts) | 生成 cassette 用的确定性假模型网关 |
| [src/scenario.ts](src/scenario.ts) | 场景回放：按轮改写信息流，跑循环，最后校验 |
| [src/validator.ts](src/validator.ts) | 笔记校验器 |

测试在仓库根目录：`tests/info-monitor.test.ts`（验收 1–3）、`tests/info-monitor-fault.test.ts`（验收 4，子进程 `tests/fault/info-monitor-child.ts`），断网守卫 `tests/support/no-network.ts`。
