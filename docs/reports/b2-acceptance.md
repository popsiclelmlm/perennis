# B2 验收记录：MCP 接入

- 日期：2026-11-28
- 范围：[05 B 线计划](../05-b-line-plan.md) 第 3.2 节 B2 一行。新建 `@perennis/mcp`（`packages/mcp`），把 stdio MCP 服务器的工具映射为受 SDK 治理的工具 `mcp.<server>.<tool>`；仓库内放 stdio 假 MCP 服务器夹具；补上 B1 留给 B2 的“崩溃后按 `idempotent` 决定是否重放”
- 检查：`pnpm check` 共 172 个测试全部通过（B1 结束时 149 个，新增 23 个：`tests/mcp-acceptance.test.ts` 6 个、`tests/mcp-bridge.test.ts` 7 个、`tests/mcp-replay.test.ts` 2 个、`tests/sdk-b2.test.ts` 8 个）；新增用例连续跑 3 遍无失败，跑完没有残留的假服务器进程
- 依赖：官方 TS SDK v2 拆分包，`packages/mcp/package.json` 锁定精确版本：`@modelcontextprotocol/client` 2.4.0（运行时）、`@modelcontextprotocol/server` 2.4.0（只给夹具用，devDependency）
- A 线：`node scripts/a-line-report-hash.ts --expect $(cat scripts/a-line-report.sha256)` 仍为 `9daf6244c17c71c7b6d434989c9e1713ab5e1ab1f0ed17d6a23053578c649276`，与 B1 相同

## 1. 5 条验收

夹具是 `packages/mcp/fixtures/fake-server.ts`：用官方 server SDK 的低层 `Server` 实现 `tools/list`、`tools/call`，工具定义和行为（echo、slow、hang、crash、error）从启动参数指定的 JSON 读取。服务器每收到一次 `tools/call`（包括未知工具），先同步往日志追加一行再处理，“服务器侧调用次数”就是数这份日志。测试在两次连接之间改写这份 JSON，就等于服务器改了工具定义。

| # | 验收 | 结果 | 判定位置 |
|---|---|---|---|
| 1 | 策略未放行的工具，服务器侧收到的调用次数为 0，每次都有一条 `action.denied` | **通过**：策略只放行 `mcp.fake.echo`，`write_file` 明确 `allow: false`，`delete_all` 未列出，另调一个服务器上没有的工具。4 次被拒各有一条 `action.denied(policy)`，没有对应的 `action.intended`；服务器日志里只有 echo 的 1 次调用 | `tests/mcp-acceptance.test.ts`“验收 1” |
| 2 | 两次连接之间工具的 `inputSchema` 或描述变了，哈希不符的工具全部拒绝，事件里带新旧哈希 | **通过**：第一次连接时三个工具各写一条 `tool.pinned(first_use)`；之后服务器改了 echo 的描述、write_file 的 `inputSchema`，第二次连接启动时这两个工具各有一条 `tool.definition_changed`，每次调用都是 `action.denied(definition_changed)`。两种事件都带 `expectedSha256`（旧）和 `actualSha256`（新），与两次连接里 `bridge.tools` 报告的哈希一致。这两个工具在第二次连接里服务器侧 0 次调用，没变的 `delete_all` 照常放行。同一宿主运行期间重连（`bridge.reconnect`）后定义变了、工具消失（`actualSha256: null`）也拒绝，改回原样后恢复 | 同文件“验收 2”；`tests/mcp-bridge.test.ts`“同一宿主运行期间重连” |
| 3 | 工具注解（例如只读提示）不改变放行结果，风险等级只取策略文件 | **通过**：`maxRisk: low`，三个工具的策略风险分别是 medium、read、不写。注解取三组：讨好的（标 `readOnlyHint`、`idempotentHint`）、反过来的（标 `destructiveHint`）、空的。三组的放行结果相同（拒、放、拒），定义哈希也相同。生效风险就是策略写的 read；策略没写风险按 high 处理；`idempotentHint` 也不会让 `action.intended.idempotent` 变成 true | 同文件“验收 3”；SDK 层另见 `tests/sdk-b2.test.ts`“riskFromPolicy” |
| 4 | 单工具每小时上限、每次调用预留量生效 | **通过**：echo 设 `maxPerHour: 3`，第 4 次返回 `denied/rate_limit`，服务器侧恰好 3 次；按心跳步长把虚拟时钟推进 1 小时后又能调用。write_file 的预留量是适配器配置 1 和策略 2 逐维取大，即 2，`perRun: 5`，第 3 次返回 `denied/budget`，服务器侧恰好 2 次，该运行的两个子租约 `requested.units` 都是 2 | 同文件“验收 4” |
| 5 | 服务器进程崩溃时，在途调用记为 `action.failed(mcp_disconnected)`，宿主不退出 | **通过**：两个永不返回的调用在途时，第三个调用让服务器进程 SIGKILL 自身。三个调用都是 `failed/mcp_disconnected`；断开期间再发的调用不发给服务器，同样记 `mcp_disconnected`。共 4 条 `action.failed`，租约全部结算。宿主一直 `running`、`online`，运行体正常返回 `completed`。之后 `bridge.reconnect` 并用同一个宿主继续调用成功。`reconnectDelayMs` 打开时自动重连 | 同文件“验收 5”；`tests/mcp-bridge.test.ts`“reconnectDelayMs” |

另外两项要求：

| 要求 | 结果 | 判定位置 |
|---|---|---|
| 工具名映射为 `mcp.<server>.<tool>` | 原始名转小写后拼接；超过 64 字符或含非法字符的、转小写后重名的、参数 schema 用了 SDK 不支持的关键字的，不注册，列在 `bridge.skipped`，调用按未注册拒绝（`denied/policy`），服务器侧 0 次 | `tests/mcp-bridge.test.ts`“名称映射” |
| 崩溃后的 `action.indeterminate` 按工具声明的 `idempotent` 决定是否重放，默认不重放只报告 | 宿主在 MCP 调用在途时被 kill -9（子进程等服务器日志出现调用后 SIGKILL 自身）。接管时打开 `replayIdempotent`：适配器配置为幂等的 `upsert` 被重放一次，服务器两次收到的 `_meta["perennis/idempotencyKey"]` 相同，重放的 `action.intended.replayOf` 指向原调用；非幂等的 `send_mail` 只报告，不重放。不打开时两个都只报告。两种情况都有两条 `action.indeterminate`，租约无悬空。注解里的 `idempotentHint` 不参与判断 | `tests/mcp-replay.test.ts`，子进程 `tests/fault/mcp-child.ts`；SDK 层另见 `tests/sdk-b2.test.ts` 后 4 个用例 |
| 包边界与版本锁定 | `@perennis/mcp` 的运行时依赖只有 `@perennis/protocol`、`@perennis/sdk`、`@modelcontextprotocol/client`；外部依赖都是精确版本；`src` 只导入这几个包和相对路径 | `tests/mcp-acceptance.test.ts`“包边界” |

## 2. 交付内容

| 位置 | 内容 |
|---|---|
| `packages/mcp/src/types.ts` | 公共接口：`McpServerConfig`、`McpToolOptions`、`McpBridge`、`McpToolInfo`、`McpSkippedTool`、`McpServerStatus`、`ConnectMcp` |
| `packages/mcp/src/bridge.ts` | `connectMcp`：启动服务器进程、列出工具、名称映射与筛选；`register(host)` 把工具注册成 `riskFromPolicy`、`pinDefinition` 的 SDK 工具；连接生命周期（断开时在途调用以 `mcp_disconnected` 失败、手动或自动重连、`close`）；错误分类 `mcp_disconnected` / `timeout` / `aborted` / `mcp_error` / `definition_changed` |
| `packages/mcp/fixtures/fake-server.ts` | stdio 假 MCP 服务器夹具 |
| `packages/sdk/src/types.ts`、`host.ts` | 向后兼容的增量，见第 3 节第 2 条 |
| `packages/sdk/src/index.ts` | 新增导出 `assertSupportedSchema`（适配器在连接时筛掉无法治理的工具） |
| `packages/protocol/src/governance.ts` | 事件类型 `tool.pinned`、`tool.definition_changed` 及其 payload schema；`action.intended` payload 增加可选的 `args`、`replayOf` |
| `tests/mcp/support.ts`、`tests/fault/mcp-child.ts` | 测试夹具 |

用法：

```ts
const bridge = await connectMcp({ servers: [{ name: 'files', command: 'npx', args: ['some-mcp-server'], tools: { read: { idempotent: true } } }] });
const host = createAgentHost({ database, identity, policy });   // 策略里写 "mcp.files.read": { allow: true, risk: "read" }
bridge.register(host);
await host.start();
// ... host.run(...) 里 ctx.callTool('mcp.files.read', {...})
await host.close();
await bridge.close();
```

`bridge.tools[i].definitionSha256` 与 SDK 的 `toolDefinitionSha256` 一致，可以直接写进策略的 `definitionSha256`。

## 3. 偏离与设计决定

| # | 改了什么 | 为什么 |
|---|---|---|
| 1 | 官方 SDK 用 v2 拆分包 `@modelcontextprotocol/client` 2.4.0，没有用 1.x 的 `@modelcontextprotocol/sdk` | v2 是同一仓库的现行版本（2.0.0 于 2026-07 正式发布）；客户端包只依赖 zod、jose、cross-spawn 等 7 个包，1.x 单包还会带上 express、hono、ajv 等服务端依赖。连接时不打开协议版本协商（默认 `legacy`），不会多起探测进程 |
| 2 | SDK 增量（都是可选字段，缺省行为与 B1 相同）：`ToolDefinition.riskFromPolicy`、`pinDefinition`、`currentDefinitionSha256()`；`HostOptions.replayIdempotent`；`action.denied` 在 `definition_changed` 时多带 `expectedSha256`、`actualSha256` | 验收 2、3 和重放都要在授权事务里判定，适配器在 SDK 外面做不到“拒绝且服务器侧 0 次”。没有改 `policy.ts`，避开 B3 正在改的文件 |
| 3 | 风险只取策略：MCP 工具注册为 `riskFromPolicy: true`，策略规则没写 `risk` 时按 high | B1 的生效风险是 max(声明, 策略)，声明值无论填什么都会和“只取策略”冲突。按 high 是默认拒绝：通配 `mcp.<server>.*` 放行而不写风险时，只有 `maxRisk: high` 的策略才会真正放行 |
| 4 | 定义固定分两层：策略 `definitionSha256`（显式，优先）和首次使用固定（`tool.pinned` 事件存在库里）。批准新定义的做法是把新哈希写进策略，宿主随即写一条 `tool.pinned(policy)`，之后去掉策略哈希也按新定义比对 | 通配规则无法逐个写哈希，没有首次使用固定的话，“两次连接之间变了”在通配放行下检测不到。用策略批准，是为了让放宽只能通过操作员改策略文件发生，并留下审计记录 |
| 5 | 定义哈希只覆盖名称、描述、参数 schema（与 B1 的 `toolDefinitionSha256` 相同）；不含 `title`、`outputSchema`、注解；去掉顶层 `$schema`，缺 `properties` 时补 `{}` | 验收 3 要求注解不影响结果，如果把注解算进哈希，服务器改注解就会导致拒绝。`$schema` 是元信息，不是约束 |
| 6 | MCP 结果里 `isError: true`（工具执行层面的错误）记为 `action.completed`，结果中保留 `isError: true` 和错误内容；只有协议层错误、断开、超时才记 `action.failed` | MCP 规范把 `isError` 作为工具结果的一部分交给模型自行纠正；`ToolOutcome.failed` 只有错误码，记成失败会丢掉错误内容。调用确实已到达服务器，记 completed 也与事实相符 |
| 7 | 断开期间的新调用照常写 `action.intended`，然后记 `action.failed(mcp_disconnected)`，子租约按预留结算，不发给服务器 | `DenialReason` 是 B1 冻结的联合类型，加 `unavailable` 会破坏调用方的穷举判断。代价是每次这样的调用都消耗一次预留量 |
| 8 | 重放需要两个条件同时满足：宿主打开 `replayIdempotent`，且工具声明 `idempotent: true`。只重放本次 `start()` 恢复出的行动，每个原调用最多重放一次（重放本身再次崩溃只报告），重放在新运行 `sdk.replay` 里进行，沿用原关联 ID 和原幂等键，照常经过策略、预算和频率检查 | 重放要用参数原文，而 B1 只记了参数哈希。打开开关后，幂等工具的 `action.intended` 才记录 `args`，所以必须显式打开，避免默认把参数写进审计日志。只重放刚恢复出的行动，是为了避免打开开关时把很久以前的遗留行动拿出来重放 |
| 9 | 幂等键通过 MCP 请求的 `_meta["perennis/idempotencyKey"]` 传给服务器，同时附 `_meta["perennis/callId"]` | 让支持去重的服务器能识别重放；不支持的服务器会忽略 `_meta` |
| 10 | `start()` 会等重放完成后才返回（每个重放最长到工具超时） | 重放完成之前就开始新运行，新旧调用的顺序会变得不确定 |

## 4. 已知限制（不在 B2 范围内处理）

- 只支持 stdio（已定）。HTTP 传输待负责人决定。
- `registerTool` 只能在 `start()` 之前调用，所以服务器必须在宿主启动前连上；`connectMcp` 任一服务器连接失败就整体失败（已连上的会被关闭）。重连后服务器新增的工具不会注册；消失的工具拒绝为 `definition_changed`（`actualSha256: null`）。
- 不处理 `notifications/tools/list_changed`：运行期间的定义变化只在重连时发现。模型看到的始终是注册时（已固定）的描述和 schema，所以服务器偷偷改描述不会影响模型；但定义固定管不到服务器改变工具的实际行为。
- 自动重连默认关闭（`reconnectDelayMs` 不设）。打开后失败会把延迟翻倍，最长 60 秒，没有次数上限。
- 结果原样写进 `action.completed`，没有大小上限；图片等二进制内容会以 base64 进入事件表。
- 客户端只声明默认能力，不支持 sampling、elicitation、roots。服务器声明了 `outputSchema` 时，官方客户端会校验 `structuredContent`，校验失败记 `action.failed(mcp_error)`。
- 适配器给每个 MCP 工具的缺省超时是 30 秒（与 SDK 相同），只能在 `McpServerConfig.tools` 里按工具改。
- 频率上限仍按事件表扫描最近一小时的 `action.intended`（B1 已知限制），重放调用也计入。
