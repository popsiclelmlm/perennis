# Perennis

Perennis 首期实现单个数字个体的生命内核。运行时用 SQLite 持续保存身份、生命周期、事件和检查点，并提供本地命令控制进程。项目范围见 [Perennis 架构设计](Perennis-Architecture-Design.md)。开发方向、路线图和实施方案见 [docs](docs/README.md)。

## Kiroween offline demo

Perennis combines a long-running agent runtime with a SQLite audit ledger and a policy layer for local and MCP tools. The demo runs a repository review against a bundled fixture and replays recorded model responses locally. It shows what the agent inspected, which tool calls policy blocked, and how to verify the audit trail.

From the repository root, with Node.js 22.22.0 or newer and pnpm 12.16.1:

```bash
pnpm install --frozen-lockfile
pnpm demo:kiroween
```

The command prints paths to a Markdown report and the verified JSONL audit export. The demo requires no API key. Its runtime uses the included fixture and cassette after dependencies are installed.

## 本地运行

需要 Node.js 22.22.0 或更新版本，以及 pnpm 12.16.1。使用 nvm 时，在项目根目录运行 `nvm use` 可切换到验证过的 22.22.3。以下命令从项目根目录运行。

```bash
pnpm install --frozen-lockfile --registry=https://registry.npmjs.org
pnpm perennis init --id perennis-001
pnpm perennis start
```

`start` 在前台运行。用另一个终端执行控制命令。

```bash
pnpm perennis status
pnpm perennis pause
pnpm perennis resume
pnpm perennis stop
```

用 `pnpm perennis events --follow` 实时查看事件。数据库默认保存在 `.perennis/runtime.sqlite`。每条命令都支持 `--db <文件路径>`。暂停期间继续更新心跳，恢复后继续采集时间和进程指标。`stop` 命令和 `SIGINT`、`SIGTERM` 信号都会让运行时保存停止状态。之后用 `pnpm perennis start --restart-stopped` 显式重新启动。

进程异常退出后，现有运行租约最多约五秒过期。租约过期后执行 `pnpm perennis start`，运行时会继续使用原身份和暂停状态。`status` 的 `runtimeOnline` 表示当前持有有效租约。

## 由观察触发的自主目标

常驻的 `start` 通过 Pi 接入 Grok。`observe` 将外部观察写入 SQLite，运行时据此唤醒模型。Grok 可以提出目标，也可以结束本轮。Perennis 接受目标后才允许执行对应的已授权工具，并以实际工具结果验证目标完成。

以下命令在一个独立的数据库中启动常驻流程。

```bash
pnpm perennis init --id perennis-auto --budget 8 --db .perennis/autonomy.sqlite
pnpm perennis start --db .perennis/autonomy.sqlite --allow-runtime-status
```

在另一个终端写入观察，并查看事件。

```bash
pnpm perennis observe --db .perennis/autonomy.sqlite --text 'The local Perennis database moved. The monitoring baseline is missing the current runtime identity and lifecycle.'
pnpm perennis events --db .perennis/autonomy.sqlite --follow
```

事件链可以通过 `observe` 返回的 `id` 和后续事件的 `correlationId` 串起来。成功时会记录 `goal.proposed`、`goal.accepted`、`action.completed`、`goal.completed` 和 `experience.recorded`。已验证的目标和行动凭据会一并提交，重启后会跳过已完成的观察。

`start` 和 `reason` 使用相同的网关选项。当前工作流支持 `read_runtime_status`，授权方式为 `--allow-runtime-status`。要结束演示，可以在另一个终端运行 `pnpm perennis stop --db .perennis/autonomy.sqlite`。

## 文件变化触发核查

`start --watch-file <相对路径>` 将一个文件加入工作区白名单，并允许 Agent 通过 `read_observed_file` 核查该文件的当前观察。`--workspace` 默认使用当前目录。监控多个文件时，逐个传入 `--watch-file`。支持最大 64 KiB 的普通 UTF-8 文本文件，扫描会跳过符号链接和硬链接。

在第一个终端建立基线并启动常驻进程。

```bash
mkdir -p .perennis/file-demo
printf 'baseline_version=1\n' > .perennis/file-demo/monitoring-baseline.md
pnpm perennis init --id perennis-file-demo --budget 8 --db .perennis/file-demo.sqlite
pnpm perennis start --db .perennis/file-demo.sqlite --workspace .perennis/file-demo --watch-file monitoring-baseline.md
```

启动后，在另一个终端修改文件并查看事件。

```bash
printf 'baseline_version=2\n' > .perennis/file-demo/monitoring-baseline.md
pnpm perennis events --db .perennis/file-demo.sqlite --follow
```

首次有效扫描只保存基线。后续扫描每秒运行，SHA-256 变化时生成一条 `file.changed` 观察。相同内容的连续扫描和重启会沿用 SQLite 中的基线。工具只能使用当前目标的观察 ID，并在返回正文前核对文件的 SHA-256 和字节数。旧版本校验失败时会记录 `action.failed`，目标完成需要一条实际的匹配结果。

发给模型的观察只包含相对路径、哈希和字节数。获准的文件工具会把核对后的正文返回给模型。`action.completed` 保存路径、哈希和字节数作为证据，`goal.completed` 关联该证据。

## 查看和恢复目标

`goals` 返回目标的来源事件、状态、尝试次数和已提交的行动证据。可将查询结果里的目标 ID 赋给 `goal_id`，再用 `--id` 查看单个目标。命令以只读方式打开数据库，常驻进程运行和停止时都可用。

```bash
pnpm perennis goals --db .perennis/file-demo.sqlite
pnpm perennis goals --db .perennis/file-demo.sqlite --id "$goal_id"
```

进程被强制终止后，`start` 会在旧租约过期后继续已接受的目标，沿用原目标 ID，并记录 `goal.resumed`。工具证据与目标完成状态在同一事务中提交。已完成的观察在重启时会被跳过。

临时网关失败最多退避重试两次。`pause` 和 `stop` 会撤销在途尝试的执行权限，保留目标和队列。用 `resume` 恢复暂停，用 `start --restart-stopped` 启动显式停止的运行时。每日预算耗尽时，待处理观察会延至下一个 UTC 自然日，模型请求在发出前会再次核对预算。

## 对话与本地控制台

常驻的 `start` 同时运行对话循环。每条对话消息单独唤醒一次模型，模型只依据运行时事实（状态、预算、目标、最近活动和之前的对话）回答，不提出目标，也不执行行动。每次回复消耗 1–3 个预算单位。预算耗尽时记录 `chat.failed`。暂停期间消息排队，恢复后再回答。进程不在线时发出的消息，启动后补答。

```bash
pnpm perennis chat --db .perennis/autonomy.sqlite --text '你现在在做什么？'
```

回复记为 `chat.replied`，`correlationId` 指向消息。在运维控制台选中常驻运行时，打开「对话与运行状态」可继续对话、查看状态和管理生命周期。

```bash
pnpm perennis console --db .perennis/autonomy.sqlite
```

命令会打印一个形如 `http://127.0.0.1:4317/#token=…` 的链接。用完整链接打开，令牌位于 URL 片段。控制台和常驻进程是两个进程，通过数据库交换状态。选择「交给他处理」时，控制台调用与 `observe` 相同的入口。

### 本机运维与 SSH 远程访问

- 从仓库根目录运行 `pnpm perennis console`。默认端口为 4317，可用 `--port` 调整。首次打开时「主运行时」指向 `.perennis/runtime.sqlite`，也可用 `--db` 指定。总览可登记或移出实例，注册表保存在 `.perennis/console.json`。
- 登记自主智能体时填写数据库和现有配置的仓库相对路径，再按需选 S1、S2 或 S3。测试可准备独立目录，使用 `model.mode: "mock"`、`network: "fake"`、`sandbox: "fake"` 的配置。登记即可浏览已存在的数据，进程由「运维」页主动启动。SDK 宿主也可登记并查看事件、审批和用量。
- 服务只监听回环。远程部署时，在本机执行以下命令，再打开远端控制台打印的完整令牌链接。两端使用相同的端口。

```bash
ssh -N -L 4317:127.0.0.1:4317 operator@server
```

- 所有 API 要求令牌，POST 还要求同源 Origin。令牌拥有单一操作员角色。写操作按实例进入审计，未建库的登记操作写入 `.perennis/console-actions.sqlite`。
- 可用 `PERENNIS_CONSOLE_GATEWAY` 和 `PERENNIS_CONSOLE_SEARCH` 指定本地 HTTP 服务，分别检查 `/v1/models` 和 `/healthz`。设置 `PERENNIS_CONSOLE_MAGPIE=1` 后从 `PERENNIS_CONSOLE_GATEWAY` 的 `/v1/magpie/quotas` 读取 Grok 7 天剩余百分比（只显示百分比，不显示账户信息）；设置 `PERENNIS_CONSOLE_DOCKER=1` 启用 Docker 探测。需要重建搜索隧道时，用 `PERENNIS_CONSOLE_TUNNEL_SCRIPT` 指定管理员预先准备的本机可执行脚本，控制台不传入脚本参数。
- 策略与配置修改需要确认，保存前校验并保留备份。受保护策略只读。备份保存在 `.perennis/console-backups`，恢复生成 `.perennis/console-restores` 下的新数据库，可从总览另行登记。受治理归档恢复需要独立治理日志的相对路径。

[运维控制台验收与 CLI 对照表](docs/reports/console-acceptance.md)

### 在控制台里配置和查看状态

右侧「状态」页实时显示进程健康（在线、心跳、近一小时故障和最近的错误）、此刻在做什么（正在处理哪条观察或对话、已经多久、这一轮调用了哪些工具、队列里还有多少）、当前生效的工具和订阅源，以及今日（UTC）每小时的预算、模型请求和 token 用量。

顶栏「配置」打开配置面板，可以修改每日预算、工具权限、订阅源、监控文件、模型和决策策略。预算保存后立即生效。其余各项点「应用配置」后写入一条 `config.requested`，常驻进程等当前这一轮结束，释放租约并在同一进程内按新配置重建，然后记录 `config.applied`。身份、暂停状态和待处理队列都保持不变。新配置无法构建时（例如监控目录不存在）记录 `config.rejected`，进程继续使用原配置。网关密钥只从环境变量读取，不能在页面上配置。

`start` 带了能力参数（`--allow-runtime-status`、`--watch-file`、`--policy`、`--model` 等）时，以这些参数为准。不带这些参数时，沿用库里上次生效的配置，如果进程离线期间在控制台提交过新配置，则优先使用新配置。启动时给了策略文件，它仍是上限，控制台不能打开策略文件拒绝的能力。

```bash
pnpm perennis start --db .perennis/autonomy.sqlite --restart-stopped
```

## 用 Pi 和 Grok 单次推理

`reason` 使用 Pi Agent Core 运行一次认知任务。默认通过 `http://127.0.0.1:3425/v1/chat/completions` 调用 `grok/grok-4.7@500k`。可以用 `--gateway`、`--model` 或 `PERENNIS_GATEWAY_URL`、`PERENNIS_MODEL` 覆盖默认值。网关需要密钥时，从环境变量 `PERENNIS_GATEWAY_API_KEY` 读取。

以下命令用独立的数据库验证同一个只读工具的两种权限。`reason` 在运行期间独占该数据库，结束时释放租约。

```bash
pnpm perennis init --id perennis-grok --budget 8 --db .perennis/grok.sqlite
prompt='调用 read_runtime_status 一次。成功就只返回身份 ID，权限被拒绝就只返回 DENIED。'
pnpm perennis reason --db .perennis/grok.sqlite --prompt "$prompt" --allow-runtime-status
pnpm perennis reason --db .perennis/grok.sqlite --prompt "$prompt"
pnpm perennis events --db .perennis/grok.sqlite
```

每次网关请求扣除 1 个每日预算单位，一次 `reason` 最多发出 4 次请求。`read_runtime_status` 默认拒绝执行，只有操作员传入 `--allow-runtime-status` 才能读取身份和生命周期。CLI 结果包含工具判定，事件日志分别记录 `action.completed` 和 `action.denied`。

## 录制模型响应与统计用量

`start` 和 `reason` 可以用 `--cassette <目录>` 把网关响应录到本地，之后用 `--cassette-mode replay` 在不访问网关的情况下重放。录制文件不包含请求头，网关密钥不会写入磁盘。只录制成功的响应。

```bash
pnpm perennis reason --db .perennis/grok.sqlite --prompt "$prompt" --allow-runtime-status --cassette .perennis/cassettes/demo
pnpm perennis reason --db .perennis/grok.sqlite --prompt "$prompt" --allow-runtime-status --cassette .perennis/cassettes/demo --cassette-mode replay
```

`--cassette-mode` 可选 `off`、`record`、`replay`、`replay-or-record`，只给 `--cassette` 时默认为 `record`。命令行运行使用真实时钟和随机 ID，请求内容每次可能不同，所以回放不保证命中；要逐字节重放，需要在测试或实验中配合虚拟时钟和 `seededIdSource`。

每次模型请求的 token 用量记录在 `usage_ledger` 表中。`usage` 按 UTC 自然日和模型汇总，并按 `config/models.json` 中的价格计算金额。价格单位是美元每百万 token，值为 `null` 表示价格未知，这类请求会计入 `unpricedRequests`。

```bash
pnpm perennis usage --db .perennis/grok.sqlite --from 2026-12-01 --to 2026-12-07
```

## 账户余额与实际花费

价格未知时，`usage` 只能给出 token。余额模块记录各个账户的余额（美元、人民币、点数、token、请求数、配额百分比等，种类可扩展），再用两次余额之差反推实际花了多少。快照只追加，每次写入都会产生一个 `balance.recorded` 事件。

手动录入：

```bash
pnpm perennis balance account deepseek --name DeepSeek --type api_provider --model deepseek-chat
pnpm perennis balance set deepseek cny 100.00 --at 2026-12-01T00:00:00Z
pnpm perennis balance adjust deepseek cny 50 --reason topup --note "充值"   # 充值、退款等非消耗变动
pnpm perennis balance set deepseek cny 120.50
pnpm perennis balance list
pnpm perennis balance history deepseek --kind cny
```

金额写成十进制字符串，按定点数保存，不经过浮点。新的余额种类第一次出现时要用 `--unit` 给出单位。账户不存在时 `set` 会按默认值自动登记。

从接口采集：在 `config/balances.json` 里配置账户和 HTTP JSON 来源（URL、凭据环境变量名、取值路径），然后拉取一次，或者在 `start` 时加 `--balances` 按 `pollMinutes` 定时拉取（默认不启用）。凭据只在请求时从环境变量读取，不写入数据库、事件或日志；原始响应只保存 SHA-256 和配置里列出的非敏感字段。拉取失败记一个 `balance.fetch_failed` 事件，不影响运行时。

```bash
pnpm perennis balance fetch --config config/balances.json
pnpm perennis start --balances config/balances.json
```

仓库里的 `config/balances.json` 已经配好本地 magpie 网关的 `/v1/magpie/quotas`。网关上的 Grok 是订阅制，没有金额余额，所以记录的是 7 天窗口剩余百分比（种类 `quota_pct`，精度 1%）。网关没有余额或充值类端点（`/v1/dashboard/billing/*` 等返回 404）。

反推花费：

```bash
pnpm perennis balance spend --account deepseek --from 2026-12-01 --to 2026-12-07 [--kind cny] [--model <id> ...] [--ratio 1:0.25:3]
```

花费 = 起点余额 − 终点余额 + 期间登记的调整。结果里同时给出同时段 `usage_ledger` 的 token，以及每百万 token 的隐含单价：综合单价，以及按“输入 : 缓存命中 : 输出”的假设比例拆出的三项单价（默认 `1:0.25:3`）。没有登记的充值、退款或配额重置会让结果偏低，相邻观测之间的余额上涨会列在 `unexplainedIncreases` 里。同一账户被别的程序共用时，隐含单价会偏高。

低余额提示：`balance threshold <account> <kind> <amount|off>`，也可以在配置文件的 `thresholds` 中设置。余额刚跌破阈值时发一个 `balance.low` 事件，只做提示，不会停止任何东西。

## 知识笔记与真实信息源

`start --policy` 读取操作员策略文件，示例见 [perennis.policy.example.json](perennis.policy.example.json)。策略文件是权限的上限：其中没有列为 `allow` 的能力一律拒绝，命令行参数也不能放开它拒绝的能力。

开启 `notes` 后，信息源中的条目可以成为“写笔记”目标。智能体读取快照，再把带引用的笔记写进工作区的 `notes/` 目录。笔记写入前会经过校验：每条结论都要有脚注，脚注里的引文必须逐字出现在被引用的快照中，并且每次写入都要新增至少一个被引用的快照。不通过校验的笔记不会写入磁盘，模型会收到具体的原因。

```bash
cp perennis.policy.example.json perennis.policy.json
pnpm perennis init --id perennis-notes --budget 100 --db .perennis/notes.sqlite
pnpm perennis start --db .perennis/notes.sqlite --policy perennis.policy.json
```

信息源感知器第一次抓取时只建立基线，之后的新条目才会唤醒模型。每个订阅源最多每 5 分钟抓取一次，单次最多 2 MiB。

已经下载的订阅源文件可以导入成实验场景，也可以按真实时间持续采集。

```bash
pnpm perennis lab import --rss rust=rust.xml --rss node=node.atom --out .perennis/scenarios/real --days 7
pnpm perennis lab capture --policy perennis.policy.json --out .perennis/scenarios/live --hours 168
```

## 对照实验

`lab` 在虚拟时钟下回放一个场景，比较不同的决策策略。它们共用同一套能力、校验和预算，只有决定“何时唤醒模型、一次处理哪些观察”的方式不同：

- `perennis`：注意力门，给每条观察打分，丢弃低分条目，其余攒批唤醒；
- `perennis-noattn`：每条观察到达后立即单独唤醒；
- `cron-<分钟>m`：基线，每隔固定时间把期间的观察打包成一次唤醒。

场景格式和指标口径见 [docs](docs/README.md)。价格未知时，`lab report` 改用代理成本给出 G1 判定。

```bash
pnpm perennis lab synth --out .perennis/scenarios/week --days 7 --items-per-day 70
pnpm perennis lab run --scenario .perennis/scenarios/week --agent perennis --agent cron-15m --agent cron-60m --out .perennis/lab/week
pnpm perennis lab report .perennis/lab/week
```

默认使用不联网的 Mock 模型，它只用于检验流水线。`--provider gateway` 改用网关上的 Grok，可以配合 `--cassette <目录>` 录制，之后加上 `--cassette-mode replay` 离线重放。仓库中的 `scenarios/smoke` 是一个 1 天、6 条观察的小场景，适合先用真实模型试跑。

```bash
pnpm perennis lab run --scenario scenarios/smoke --agent perennis --agent cron-60m --provider gateway --cassette .perennis/cassettes/smoke --out .perennis/lab/smoke
```

`record` 模式会按顺序记下每次请求尝试，包括失败的（非 2xx 响应、传输错误、超时、读响应体时断流），所以 `--cassette-mode replay` 能逐字复现原始运行，连网关故障也一起复现。`replay-or-record` 仍然只缓存成功的响应。

**长时间的真实运行**：

- `--provider gateway` 默认把每次运行的活库写在磁盘上，位置是 `<out>/<对象>.run<n>-XXXX/live/runtime.sqlite`，相当于默认开启 `--external-archive`。进程即使被强杀，已经提交的事件也留在这里。用 `--in-memory` 可以改回内存数据库。
- 加 `--detach`，运行器会在新的进程组里重新启动自己并立即返回：标准输入关闭，输出写进 `<out>/lab-run.out.log` 和 `<out>/lab-run.err.log`，进程号写进 `<out>/lab-run.pid`。发起它的终端或会话结束后，运行照常跑完。不要依赖终端或会话里的后台任务来跑真实实验。

```bash
pnpm perennis lab run --scenario .perennis/scenarios/g2-real --agent perennis-mem --agent cron-15m --provider gateway \
  --model-profile <module.mjs> --cassette .perennis/cassettes/g2 --cassette-mode record --parallel 2 --out .perennis/lab/g2 --detach
tail -f .perennis/lab/g2/lab-run.err.log
kill -- -"$(cat .perennis/lab/g2/lab-run.pid)"   # 需要时停止整个进程组（含 --parallel 的子进程）
```

用 `timeline` 查看一次唤醒或一条观察的完整因果链。

```bash
pnpm perennis timeline --db .perennis/lab/smoke/perennis.run0.sqlite --wake <唤醒 ID>
```

## 治理工具：策略检查、审计导出与 HTML 时间线

这组命令服务于 `@perennis/sdk`（B 线）。策略 v2 的格式见 [JSON Schema](docs/schemas/policy-v2.schema.json)，示例在 [docs/policies](docs/policies) 和 [examples/minimal](examples/minimal/policy.json)。

`policy check` 校验一个或多个策略文件。非法时退出 1，并逐条写出出错字段，例如 `error tools["repo.read"].risk: ...`。同一对象里的重复键也算错误，因为 JSON 只保留最后一个值。合法但不会生效的写法只给 warning，例如风险高于 `maxRisk` 的放行规则。加 `--json` 输出机器可读的结果。

```bash
pnpm perennis policy check docs/policies/read-only.policy.json examples/minimal/policy.json
pnpm perennis policy schema --out docs/schemas/policy-v2.schema.json   # 改了 protocol 里的 schema 后重新生成
```

`policy explain` 只看策略文件，给出某个工具会被放行还是拒绝，以及依据哪条规则。判定顺序和 SDK 授权一致：先找规则（精确键优先，其次最长的 `mcp.<server>.*`），再看 `allow`，然后取声明风险和策略风险中较高的一个与 `maxRisk` 比较，最后比对固定的定义哈希。`--risk` 是代码里声明的风险，缺省为 `read`。参数 schema、每小时上限和预算要到调用时才能判定，输出里会单独列出。

```bash
pnpm perennis policy explain --policy docs/policies/mcp-github.policy.json --tool mcp.github.create_issue --risk low
```

`audit export` 把事件日志导出成 JSONL。每行带上一行的哈希 `prev` 和本行哈希 `hash`，首行是 header，末行是 footer（记录数和最后序号）。`audit verify` 校验整条链：任意一行被改动、删除、插入或调换，或文件被截断，都会退出 1 并报出行号。导出时打印的 `head` 是链末端的哈希。有人改完从头重算整条链时，只有拿另存的 `head` 比对才能发现，所以需要更强保证时，把它保存到机器外。

```bash
pnpm perennis audit export --db agent.sqlite --out audit.jsonl
pnpm perennis audit verify audit.jsonl --head <导出时打印的 head>
```

`timeline --html` 生成单个静态 HTML 文件，可以离线打开或作为附件转交。文件里没有脚本、外链样式和图片，也不会出现 `http` 字样（payload 里的网址会转成字符引用）。每次运行单独一节，节内按因果链缩进，显示行动的完成、拒绝、失败和结果未知，账本事件按租约挂在对应运行下。用 `--run <runId>` 或 `--correlation <id>` 只看一条链。

```bash
pnpm perennis timeline --db agent.sqlite --html timeline.html
```

## 事件与备份

```bash
pnpm perennis replay --from 1 --dry-run
pnpm perennis backup --output .perennis/runtime-backup.sqlite
pnpm perennis status --db .perennis/runtime-backup.sqlite
```

回放按提交序号读取事件并以 JSON Lines 输出。备份通过 SQLite Backup API 生成一致快照，可以用同样的查询命令检查。

## 开发检查

```bash
pnpm check
```

检查覆盖虚拟时钟、事件事务和消费重试、预算预留与结算、在线备份、进程强制终止后的恢复，以及 Pi 的工具权限和预算。Pi 回归测试使用固定的流式响应。预算以 UTC 自然日为周期，用 `init --budget <整数>` 设置额度，默认值为零。

## 自主目标智能体

`pnpm perennis-agent start --stage s1 --once` 用默认 mock 与假网络跑一轮，并把状态写入 `.perennis/agent.sqlite`。使用 `goal set --file <json>` 设置目标，`goal show` 查看账本进度，`status` 查看策略、校准和学习议程。去掉 `--once` 持续运行，使用 `--detach` 后台启动。

S2 的策略默认逐次审批高风险工具。用 `pnpm perennis approvals` 查询申请，`pnpm perennis approve <callId>` 或 `pnpm perennis reject <callId> --reason <text>` 决定。使用不同数据库时传 `--db`。S2 支持 `docker`、`host` 和 `fake` 三种沙箱；Docker 使用本地已有镜像，默认把工作目录挂载到容器的工作目录。浏览器由操作员在 `browser` 配置中指定预装的 Playwright MCP stdio 命令，权限由策略逐工具决定。

请使用专门为智能体开设的账号。凭据放入忽略的 `secrets/` 或 `.env`，工具参数只传引用名。个人账号、邮箱和支付方式不属于智能体工具配置。账号人工创建后可用 `account fulfill <requestId> --credential <ref>` 登记引用。用 `confirm-income <claimId>` 确认收入；支出经人工支付后，用现有 `balance adjust` 命令记录到账户 `agent-spend`。消息配置使用平台端点和收件人别名。

S3 将提案提交到 `self/worktree` 对应的隔离 Git 仓库。监管进程由操作员独立启动。先启动 `pnpm perennis-agent start --stage s3 --detach`，再运行 `pnpm perennis-governor`，两个进程使用同一数据库与自我工作目录。保护路径的合入申请使用前述审批命令。监管只推进本地 `evolved` 分支，在独立检出启动版本并监测健康。用 `pnpm perennis-agent evolution` 查看按版本汇总的 Brier 分数、每千 token 进度和失败或拒绝率。

默认配置适用于离线运行。真实网关需要在操作员配置中显式选择 `model.mode: "gateway"`、配置经过验证的模型 profile 模块，并启用 `network: "configured"`。启用与额度由负责人决定。
