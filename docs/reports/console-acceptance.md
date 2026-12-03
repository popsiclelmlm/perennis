# 运维控制台验收

依据 [运维控制台方案](../07-ops-console.md) 第 7 节，在 Node 22 上按 C1 到 C5 完成。所有进程测试使用独立夹具数据库、mock 模型和假网络。健康与隧道测试注入假探测和本地处理器。浏览器只访问回环地址上的控制台夹具。

| 里程碑 | 新增测试 | 验收结果与判定位置 |
|---|---:|---|
| C1 骨架 | 5 | **通过。** 两个独立运行时库的总览分别与 `LifeKernel.status`、`agentStatus` 对账，另验 SDK 宿主分流。追加事件后 SSE 收到目标实例事件与状态，未收到另一实例事件。网关、隧道失败显示告警。令牌、同源 Origin、确认、路径和两个导出格式均有断言。[C1 测试](../../tests/console-c1.test.ts) |
| C2 智能体 | 3 | **通过。** mock 模型跑三轮，覆盖一轮无效计划和一轮被机械判定推翻。CLI 状态、策略、原始关联事件、工具调用、HTTP 502 错误码、反思和模型用量逐项对账。另验目标设立和关闭、校准、只读工作目录、源码和快照。[C2 测试](../../tests/console-c2.test.ts) |
| C3 治理 | 4 | **通过。** 控制台与 CLI 决定审批前看到同一待审批状态，批准恰好执行一次，拒绝执行零次，并发重复决定被拒绝。工具判定等于 `explainTool`。测试核对审批、策略、收入、账号和余额操作的 `app.console.action`，另验策略字段限制、S3 与受保护文件只读、入账幂等和假余额来源。[C3 测试](../../tests/console-c3.test.ts) |
| C4 运维 | 4 | **通过。** 通过实际 CLI 后台入口，以 mock 配置运行单轮、启动常驻、暂停、恢复、停止和重启，并核对退出、PID、日志和审计。非法配置、凭据修改、过期编辑被拒绝。恢复需二次确认，恢复副本与原库隔离。假网关和隧道失败阻断启动。[C4 测试](../../tests/console-c4.test.ts) |
| C5 进化与收尾 | 3 | **通过。** 提案、审批门禁、合入、健康与回滚从事件对账，版本对比逐字段等于 `perennis-agent evolution`。测试读取两个 CLI 的真实 `--help` 输出核对下表，并检查 README 的启动和 SSH 说明。另验凭据、令牌和常见认证值在读取和导出中脱敏。[C5 测试](../../tests/console-c5.test.ts) |

各里程碑提交前均运行 `pnpm check`。基线 249 项，C1 到 C5 分别为 254、257、261、265、268 项。A 线 smoke 报告使用 mock 重新生成并通过原有基线哈希断言。基线值为 `9daf6244c17c71c7b6d434989c9e1713ab5e1ab1f0ed17d6a23053578c649276`。[A 线回归测试](../../tests/sdk-acceptance.test.ts)

## 浏览器自查

每批用本地 mock 控制台截图检查，窄屏视口宽 390 像素。长文本所在容器无整页横向滚动。截图为临时验收材料。

| 里程碑 | 空状态 | 长文本与窄屏 | 错误态与交互 |
|---|---|---|---|
| C1 | 事件筛选无匹配 | 展开的事件 JSON 自动换行 | 网关告警、缺失数据库；原 A 线状态读取与暂停 |
| C2 | 无轮次实例 | 长规划理由在轮次详情内换行 | 缺失轮次提示；两张校准图正常显示 |
| C3 | 无待审批事项 | 长审批理由、标题角标和工具表 | 拒绝原因空白时显示错误 |
| C4 | 暂无日志和备份 | 长日志可在日志窗口内滚动 | 缺配置提示；取消恢复确认时不提交 |
| C5 | 无提案、合入和版本样本 | 长提案效果说明与门禁表 | 缺失数据库提示；已回滚版本显示失败和恢复结果 |

## 交付

- 多实例注册和导航，运行时、智能体及 SDK 实例隔离。总览自动刷新，事件页使用实例 SSE，保留运行时原有的对话、能力开关和配置热更新。
- 智能体目标、净收入、轮次、策略、自我认知、笔记和网页快照。治理页面提供审计、工具、策略、审批、账号、收入、用量及余额。
- 智能体后台进程、日志、常用配置和隧道检查。SQLite 或受治理备份沿用 CLI 的备份与恢复函数。进化页只读展示已记录的门禁、合入、健康和回滚。
- 回环监听、Bearer 令牌、同源 POST、二次确认、凭据脱敏、操作审计与严格 CSP。前端原生 JavaScript 和手写 SVG，增加的包依赖为仓库内部 workspace 引用。

## 偏离与理由

| 项目 | 实现与理由 |
|---|---|
| API 草案中的 DELETE 和 PUT | 实例移除、配置保存均使用 POST，同源校验覆盖全部变更。为现有 A 线面板保留旧 API 别名及 NDJSON 流，新页面使用实例化 API 和 SSE。 |
| 注册及备份路径 | 登记使用控制台工作目录内的相对路径。首次没有注册表时，`--db` 是主运行时入口。实例移出后数据库继续保留。恢复只接受控制台生成的备份，结果写入新目录，原库仍供现有实例使用，符合 CLI 的空目录恢复语义。 |
| 不同档位的策略文件 | S1/S2 的仓库默认策略本身就在保护清单中。可编辑的是登记配置指向、位于工作目录内且不受保护的策略副本；保存只接受 `budget`、已有规则的 `maxPerHour` 和 `reserve`。S3 始终只读。 |
| 外部依赖 | 总览探测需显式启用，HTTP 健康探测只走配置的回环服务。重建隧道只能调用管理员配置的本机可执行脚本，与主机部署方式解耦。开发验收使用假服务。 |
| 审计 | 已建库操作写入对应实例的事件表；无库的登记操作写入本地审计库。事件记录操作者角色、操作和参数摘要，包含通过请求校验后但被业务规则拒绝的尝试。检查、校验与导出是只读操作。导出沿用 CLI 格式，脱敏会改变导出链头。 |
| 历史记录不足 | 无工具清单的旧智能体下次启动时补齐；SDK 宿主可用生命周期、用量、事件和审批，本期未定义通用的宿主工具清单或启动命令。进化门禁只显示已有记录，无历史结果显示「无记录」。 |

## 已知限制

- 轮次的模型耗时来自调度到用量上报的时间。账本缺少每次请求的重试标记及独立超时记录时，详情保留调度状态和原始事件。工具参数按原事件显示，只有参数哈希的历史调用展示哈希。工作目录对普通 Markdown 标题、列表、强调、行内代码与代码块做安全渲染，支持笔记证据高亮。
- 轮次默认显示最近 100 条匹配记录；事件页窗口 200 条，可用起始游标和筛选追踪旧数据；日志读取最近 128 KiB、最多 500 行；余额历史返回最近 300 条；用量显示近 30 天及 UTC 当日小时明细。大库宜以筛选、离线 CLI 和归档为主。
- 已登记的智能体可由控制台启停。A 线和外部 SDK 宿主的启动仍使用各自的终端入口。恢复后可登记副本，切换实例和验证恢复结果由操作员决定。
- 页面显示的源码来自本机可读的检出，旧版本或其他主机版本的源码以其检出为准。同一端口的远程访问由 SSH 转发提供。多用户、只读账号和审批通知按方案列入第二期。

## 全部 CLI 命令对照表

每行对应帮助中的一个命令或子命令。`timeline` 的两种输出模式分列。全局帮助、数据库及配置参数随命令入口使用。

| CLI 命令 | 判定 | 对应位置或理由 |
|---|---|---|
| `perennis init` | 不做 | 新建 A 线身份、选择治理日志属于主机初始化。 |
| `perennis start` | 不做 | A 线启动涉及运行目录、模型、录制和记忆参数，保留原终端入口。智能体使用独立的启动命令。 |
| `perennis observe` | 已覆盖 | 对话与运行状态 → 交给他处理。 |
| `perennis chat` | 已覆盖 | 对话与运行状态 → 聊天。 |
| `perennis console` | 已覆盖 | 启动控制台的入口。 |
| `perennis goals` | 已覆盖 | 对话与运行状态 → 目标与动态。特定目标 ID 可用事件页搜索。 |
| `perennis reason` | 不做 | 单次推理会独占运行时且执行策略由终端决定。 |
| `perennis status` | 已覆盖 | 总览、运维及运行状态。 |
| `perennis pause` | 已覆盖 | 运维或运行时面板。 |
| `perennis resume` | 已覆盖 | 运维或运行时面板。 |
| `perennis stop` | 已覆盖 | 运维或运行时面板，需确认。 |
| `perennis events` | 已覆盖 | 事件，可按游标读取及实时跟随。 |
| `perennis replay` | 已覆盖 | 事件 → 起始游标，输入 CLI 的起始序号减一。当前 CLI 的 `--dry-run` 与事件读取走同一分支。 |
| `perennis backup` | 已覆盖 | 运维 → 创建备份。 |
| `perennis restore` | 已覆盖 | 运维 → 恢复备份，输出新目录。 |
| `perennis memory-search` | 第二期 | 记忆运维。 |
| `perennis memory-recall` | 第二期 | 记忆运维。 |
| `perennis memory-index` | 第二期 | 记忆索引运维。 |
| `perennis memory-index-switch` | 第二期 | 记忆索引运维。 |
| `perennis memory-delete` | 第二期 | 记忆治理。 |
| `perennis memory-acl` | 第二期 | 记忆治理。 |
| `perennis memory-compact` | 第二期 | 记忆治理。 |
| `perennis skill-capture` | 第二期 | 技能运维。 |
| `perennis skill-compile` | 第二期 | 技能运维。 |
| `perennis skill-work` | 第二期 | 技能运维。 |
| `perennis skill-status` | 第二期 | 技能运维。 |
| `perennis skill-publish` | 第二期 | 技能治理。 |
| `perennis skill-search` | 第二期 | 技能运维。 |
| `perennis skill-run` | 第二期 | 技能运维。 |
| `perennis skill-rollback` | 第二期 | 技能治理。 |
| `perennis skill-propagate` | 第二期 | 技能治理。 |
| `perennis learning-step` | 第二期 | A 线学习任务。 |
| `perennis learning-clusters` | 第二期 | A 线学习聚类。 |
| `perennis learning-schema` | 第二期 | A 线学习治理。 |
| `perennis learning-revalidations` | 第二期 | A 线学习治理。 |
| `perennis skill-environment` | 第二期 | 技能治理。 |
| `perennis skill-revalidate` | 第二期 | 技能治理。 |
| `perennis usage` | 已覆盖 | 用量与余额，使用默认价格表与最近时间窗口。 |
| `perennis timeline` | 不做 | 终端文本时间线保留关联和 wake 输出选项。网页提供实时事件和 HTML 时间线。 |
| `perennis timeline --html` | 已覆盖 | 事件 → 导出 HTML 时间线，支持运行与关联筛选。 |
| `perennis approvals` | 已覆盖 | 审批 → 待审批。 |
| `perennis approve` | 已覆盖 | 审批 → 批准。 |
| `perennis reject` | 已覆盖 | 审批 → 拒绝，必填原因且需确认。 |
| `perennis policy check` | 已覆盖 | 工具与策略 → 检查。 |
| `perennis policy explain` | 已覆盖 | 工具与策略 → 展开已注册工具的判定依据。 |
| `perennis policy schema` | 已覆盖 | 工具与策略 → 查看 JSON Schema。 |
| `perennis audit export` | 已覆盖 | 事件 → 导出审计。 |
| `perennis audit verify` | 已覆盖 | 事件 → 校验审计文件，支持预期链头。 |
| `perennis balance account` | 不做 | 账户登记沿用余额配置或 CLI。 |
| `perennis balance set` | 不做 | 手工覆盖观测余额继续在 CLI 操作。 |
| `perennis balance adjust` | 不做 | 通用充值、退款和调整继续在 CLI 操作；网页只提供方案明确的收入确认。 |
| `perennis balance list` | 已覆盖 | 用量与余额 → 余额账户和当前读数。 |
| `perennis balance history` | 已覆盖 | 用量与余额 → 查看历史。 |
| `perennis balance threshold` | 不做 | 阈值在余额配置或 CLI 维护，页面显示已有阈值告警。 |
| `perennis balance spend` | 不做 | 自定义时间、模型比率及消耗分析保留 CLI。 |
| `perennis balance fetch` | 已覆盖 | 用量与余额 → 立即拉取余额。 |
| `perennis lab run` | 不做 | 实验执行属于 A 线实验环境。 |
| `perennis lab report` | 不做 | 实验报告由原实验流程生成。 |
| `perennis lab synth` | 不做 | 实验流量合成。 |
| `perennis lab synth-memory` | 不做 | 实验记忆夹具合成。 |
| `perennis lab benchmark-memory` | 不做 | 实验记忆性能基准。 |
| `perennis lab benchmark-hybrid` | 不做 | 实验混合检索性能基准。 |
| `perennis lab import` | 不做 | 实验源文件导入。 |
| `perennis lab capture` | 不做 | 实验息源抓取。 |
| `perennis lab build` | 不做 | 实验场景构建与锁文件更新。 |
| `perennis-agent start` | 已覆盖 | 运维 → 启动常驻、只跑一轮、从停止状态重启，均使用 CLI 后台入口。 |
| `perennis-agent status` | 已覆盖 | 总览、目标与进度、策略、自我认知。 |
| `perennis-agent story` | 已覆盖 | 智能体 → 动态。 |
| `perennis-agent say` | 已覆盖 | 智能体 → 对话。 |
| `perennis-agent goal set` | 已覆盖 | 目标与进度 → 设置、更换目标。 |
| `perennis-agent goal show` | 已覆盖 | 目标与进度 → 当前目标。 |
| `perennis-agent goal close` | 已覆盖 | 目标与进度 → 关闭目标。新目标替代旧目标时由 `setGoal` 记录替换。 |
| `perennis-agent confirm-income` | 已覆盖 | 目标与进度 → 确认入账。 |
| `perennis-agent approvals` | 已覆盖 | 审批 → 待审批。 |
| `perennis-agent approve` | 已覆盖 | 审批 → 批准。 |
| `perennis-agent reject` | 已覆盖 | 审批 → 拒绝。 |
| `perennis-agent account fulfill` | 已覆盖 | 审批 → 账号申请 → 已手动开通。 |
| `perennis-agent evolution` | 已覆盖 | 进化 → 按版本对比。 |
| `perennis-agent self-check` | 不做 | 自检会启动 S3 验证实例，由监管和离线门禁运行。 |
