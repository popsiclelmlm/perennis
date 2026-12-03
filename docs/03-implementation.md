# 03 实施方案

本文按里程碑写明要改哪些包、表、接口、命令和测试。代码片段是设计契约，不是最终实现。现有代码的命名和风格保持不变：TS 直接由 Node 运行，数据库迁移按顺序追加到 `packages/storage/src/schema.ts` 的 `migrations` 数组，事件用 `newEvent` 创建。

## 0. 目标目录结构

```text
packages/
  protocol/        事件、认知、能力、校验器的公共类型
  kernel/          生命周期、时钟、调度、事件总线（不变）
  storage/         SQLite、迁移、备份（新增表）
  security/        权限、预算、策略文件加载
  providers/       M0：由 pi-provider 改名扩展，含 openai 兼容网关、mock、cassette
  capabilities/    M2：能力注册表与内置能力
  verifiers/       M2：校验器注册表与内置校验器
  memory/          M4：经验、策略笔记、检索
  eval/            M1：场景、实验运行器、指标、报告
apps/
  runtime/src/
    loop/          工作队列、决策策略（perennis、cron）、目标管理、注意力门
    sensors/       file（现有）、feed、scenario
  cli/
scenarios/         实验场景（大体积快照用 git LFS 或放在仓库外）
docs/
```

新增依赖控制在最少：`yaml`（读取策略和场景配置）、`fast-xml-parser`（解析 RSS 和 Atom）。每引入一个依赖，都要在对应里程碑的报告里写明原因。

---

## M0 工程底座

### M0.1 git 仓库

```bash
git init
git config user.name popsiclelmlm
git config user.email 7487674+popsiclelmlm@users.noreply.github.com
```

- （已完成）在 `.gitignore` 中追加 `scenarios/**/snapshots/` 的大文件规则（或改用 git LFS）、`*.sqlite`、`cassettes/live/`。
- 推送前用 `git log --format='%an <%ae> / %cn <%ce>'` 检查署名。

### M0.2 `@perennis/providers`（已完成）

`packages/pi-provider` 已改名为 `packages/providers`：

```text
providers/src/
  openai-compatible.ts   PiCognitionProvider，可注入 fetch
  mock.ts                MockCognitionProvider：按脚本回复，不经网络
  cassette.ts            HTTP 层录制与回放
  index.ts
```

测试和实验统一使用网关上的 Grok 模型（默认 `grok/grok-4.7@500k`，网关地址同现有的 `PERENNIS_GATEWAY_URL`）。暂不接入其他模型供应商，所以也没有做按名称创建 provider 的注册表；等需要验证“更换模型后能否继续原有目标”时再加。

接口变化：`CognitionRequest` 增加可选回调 `reportUsage`。provider 在每次 `reason` 结束时调用它**恰好一次**，无论成功还是失败，因此失败的认知同样会记入用量。

```ts
// packages/protocol/src/cognition.ts
export interface ModelRequestUsage {
  inputTokens: number;       // 未命中缓存的输入，不含 cacheReadTokens
  outputTokens: number;
  cacheReadTokens: number;
}

export interface CognitionRequest {
  // ……原有字段
  reportUsage?(usage: readonly ModelRequestUsage[]): void;
}
```

- `PiCognitionProvider` 构造参数增加 `fetch?: typeof fetch`，默认在调用时取 `globalThis.fetch`，所以现有测试里对全局 fetch 的 mock 依然有效。
- 用量取自 Pi 的每条助手消息，一条消息对应一次已返回（含出错）的模型请求。
- `MockCognitionProvider` 与真实 provider 遵守同一套约定：每次“请求”前调用 `beforeModelRequest`（因此照常扣预算），执行工具前调用 `checkTool`，结束时调用 `reportUsage`。token 数按字符数 ÷ 4 估算。

### M0.3 录制与回放（已完成）

```ts
// providers/src/cassette.ts
type CassetteMode = 'off' | 'record' | 'replay' | 'replay-or-record';

export function cassetteFetch(options: { dir: string; mode: CassetteMode; inner?: typeof fetch }): typeof fetch;
```

- **键**：`sha256(方法 + 路径 + 规范化后的请求体)`。M1 起请求体中的 UUID 先按位置抽象，见 M1.6。只用路径，不用主机和端口，因为不同机器上网关地址可能不同。规范化指按键名递归排序，并去掉 `stream_options`。
- **存储**：`<dir>/<key>.json`，内容为 `{ version, key, request: { method, path, body }, status, contentType, body }`，其中 `body` 是完整的 SSE 文本。写入时先写临时文件再 rename。
- **不保存请求头**，所以网关密钥不会落盘。
- **只录制 2xx 响应**，避免把临时故障固化进实验。
- **回放**：命中时直接返回；`replay` 模式下未命中抛出 `CassetteMissError`，不回退到网络；`replay-or-record` 模式下未命中则发请求并录制。
- **请求体必须确定**：模型看到的内容里包含目标 ID 等值，所以 ID 改由可替换的生成器产生：
  - `@perennis/protocol` 提供 `newId()`、`useIdSource(source)`（返回恢复函数）和 `seededIdSource(seed)`；
  - `newEvent`、会话 ID、目标 ID、预算租约 ID、认知运行 ID 都改为调用 `newId()`；
  - 生产环境默认用 `randomUUID`，实验和测试用带种子的确定序列；
  - 时间一律取自 `Clock`，实验中使用 `VirtualClock`。

CLI：`start` 和 `reason` 增加 `--cassette <dir> [--cassette-mode <mode>]`。只给 `--cassette` 时默认为 `record`。

命令行运行使用真实时钟和随机 ID，因此这样录下的 cassette 主要用于存档和排查问题；要做到逐字节可重放，需要配合虚拟时钟和种子 ID，这部分由 M1 的实验运行器负责。

### M0.4 用量账本（已完成）

新增迁移（第 5 个）：

```sql
CREATE TABLE usage_ledger (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  correlation_id TEXT,
  model TEXT NOT NULL,
  request_index INTEGER NOT NULL CHECK (request_index >= 0),
  input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
  cache_read_tokens INTEGER NOT NULL CHECK (cache_read_tokens >= 0)
) STRICT;
CREATE INDEX usage_ledger_at ON usage_ledger(at);
```

- **账本只存 token，不存金额**。金额由 `usage` 命令按价格表实时计算，价格变动或补录价格后，历史数据可以直接重算。
- 价格表为 `config/models.json`：模型 ID → `{ inputPerMTok, outputPerMTok, cacheReadPerMTok? }`，单位是美元每百万 token；值为 `null` 表示价格未知。目前网关上的 Grok 价格未知，暂填 `null`。
- 计费公式：`input × 输入价 + cacheRead × 缓存价（未配置时用输入价） + output × 输出价`。
- `runCognition` 在 `reportUsage` 回调里写入账本，`correlation_id` 为本次认知的运行 ID。
- 预算仍按请求次数控制，保持现有语义；账本只用于统计和报告。等 M3 再评估是否改为按金额设硬上限。
- 新命令 `pnpm perennis usage [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--prices <file>]`，按 UTC 自然日和模型汇总，输出各行金额、`totalCostUsd` 和 `unpricedRequests`。

### M0.5 账户余额（已完成）

G1 只能用代理成本，因为网关上的 Grok 价格未知。B 线最终部署在一台独立电脑上（D-11），会同时使用多个账户，所以需要记录每个账户的余额，用余额变化反推实际花费。

新增迁移（`balance-schema.ts`，追加在最后）：

- `balance_accounts`：id、名称、类型（`model_gateway` / `api_provider` / `cloud` / `other`）、备注，以及可选的模型 ID 列表（`spend` 用它过滤 `usage_ledger`）。
- `balance_kinds`：余额种类和单位，预置 `usd`、`cny`、`credits`、`tokens`、`requests`、`quota_pct`；新种类第一次写入时必须给出单位，之后单位不能变。
- `balance_snapshots`：账户、种类、单位、金额、条目类型、来源（`manual` 或适配器 ID）、观测时间、写入时间、备注、原始响应 SHA-256、非敏感字段摘要，以及对应的事件 ID。`entry='observation'` 是观测到的余额；`entry='adjustment'` 是充值、退款、赠送、提现、配额重置等非消耗变动，金额为带符号的变化量，必须带原因。表上有触发器拒绝 UPDATE 和 DELETE，快照只追加。
- `balance_thresholds`：低余额阈值。它是配置，可以修改，每次修改都记 `balance.threshold_set` 事件。

金额一律存规范化的十进制字符串（最多 38 位有效数字、18 位小数），运算用 `BigInt` 定点数（`packages/storage/src/decimal.ts`）。写入快照和追加 `balance.recorded` 事件在同一事务内完成。

来源：

- 手动：`perennis balance account|set|adjust|threshold|list|history`。
- 适配器接口 `BalanceSource { id; fetch(signal?): Promise<BalanceReading[]> }`。目前实现了通用 HTTP JSON 适配器（`apps/runtime/src/balance-sources.ts`）：配置 URL、凭据环境变量名、请求头和取值路径。路径语法为 `a.b`、`[0]` 和 `[字段=值]`（在数组中取第一个匹配的元素）；`decimalShift` 用于把“分”换成“元”。JSON 数字按原文读取，不经过浮点。凭据只在请求时从环境变量读取；URL 中不能带用户名密码或疑似凭据的查询参数；不跟随重定向；错误信息里出现凭据时会被抹掉。原始响应只保存 SHA-256，摘要只保存配置列出的字段，字段路径看起来敏感（key、secret、email 等）时拒绝加载配置。
- 定时采集：`balanceSensor` 是一个 `RuntimeSensor`，只有 `start --balances <配置>` 时才加入。它只在持有当前会话时采集；单个来源失败记 `balance.fetch_failed` 事件，不抛出，不影响主流程。

本地网关核查（2026-11-28，magpie 0.1.3960，`127.0.0.1:3425`）：

- 没有金额余额或充值类端点，OpenAI 风格的 `/v1/dashboard/billing/*` 返回 404。
- `/v1/magpie/quotas` 不需要凭据，按提供方列出订阅窗口的已用和剩余百分比、重置时间。Grok 是订阅制，`config/balances.json` 因此记录 7 天窗口剩余百分比（`quota_pct`，整数精度）。响应里包含账户标识，所以摘要只取 `used` 和 `resetsAt`。
- `/v1/magpie/usage` 给出网关按自己的价格表算出的 30 天 token 和金额，不是账户余额，没有接入。
- `/v1/models` 给 Grok 标了价格：输入 2、缓存命中 0.5、输出 6（美元每百万 token）。这是网关的标价，订阅制下不一定等于实际花费，所以没有写进 `config/models.json`；`spend` 的默认比例 `1:0.25:3` 取自这个比例。

对账与反推（`apps/runtime/src/balance-spend.ts`）：

- 起点取 `--from` 时刻或之前的最后一次观测（没有时取窗口内第一次），终点取 `--to` 时刻或之前的最后一次观测。花费 = 起点 − 终点 + 两者之间登记的调整之和。
- token 取同一时段（`[起点观测时间, 终点观测时间)`）的 `usage_ledger`，按 `--model` 或账户登记的模型过滤。`input_tokens` 不含缓存命中，三类 token 互不重叠。
- 一个差值只能列出一个方程，所以只有综合单价是确定的：花费 × 10⁶ / 总 token。三项单价按假设比例 `r = 输入:缓存:输出` 求解：x = 花费 / (I·r₀ + C·r₁ + O·r₂)，各项单价为 x·rᵢ。多个窗口的数据可以联立求解，目前没有实现。
- 相邻两次观测之间余额上涨、又没有登记调整时，列入 `unexplainedIncreases` 并给出警告；结果里固定附带两条说明：非消耗变动会干扰结果，账户被其他程序共用时单价偏高。
- `quota_pct` 的“花费”单位是百分点，对应的是“每百万 token 消耗几个百分点的周配额”。窗口重置会让剩余百分比跳回 100，要么让窗口不跨过重置时间，要么用 `balance adjust ... --reason reset` 登记。

低余额：阈值来自 `balance threshold` 或配置文件的 `thresholds`。只在观测值刚跌破阈值时（上一次观测不低于阈值）发 `balance.low`，避免每次轮询重复提示；补录的旧观测不触发；新设的阈值高于当前余额时立即提示一次。按 D-11，部署时不另设硬约束，所以只记录和提示，不停止任何东西。

测试见 `tests/balances.test.ts`：迁移升级、CLI 手动录入、只追加、金额精度、HTTP 适配器（本地模拟服务器）、凭据不进数据库和事件、含充值排除的 spend 计算、低余额事件、定时采集的失败隔离。

### M0 测试（已完成）

`tests/providers.test.ts`：
- 先用脚本化的网关录制一次完整的 `reason` 运行，再在断网状态下回放。两次的事件序列（含 ID 和时间戳）和用量账本完全一致。
- 回放未命中时抛出 `CassetteMissError`；503 响应不会被录制；落盘文件里没有网关密钥；换主机、调整字段顺序后仍能命中。
- Mock provider 遵守工具权限，照常扣预算，并写入用量账本。
- `usage` 命令按天汇总、计算金额、统计未定价请求，`--from` 和 `--to` 筛选正确。

另外用本机网关上的 Grok 做了一次真实冒烟测试：录制 2 个响应，再把网关地址指向不可达端口后回放，得到相同结果。

---

## M1 评测底座（已完成）

实际实现与原计划的主要差异：
- 场景配置用 JSON，没有引入 YAML 依赖；
- `read_source_snapshot` 从 M2 提前到 M1，否则信息源条目没有可验证的目标；
- `lab capture` 和 `lab import` 推迟到 M2，与真实信息源感知器一起做；目前用 `lab synth` 生成合成场景。

### M1.1 决策策略与批量唤醒

```text
观察事件 ──▶ cognition_work ──▶ DecisionPolicy ──▶ runCognition（多目标） ──▶ ObservationGoal ──▶ 证据
            (待处理队列)        (何时、带哪些醒)                                (每条观察一个目标)
```

`apps/runtime/src/policy.ts`：

```ts
export interface DecisionPolicy {
  readonly id: string;
  plan(pending: readonly PendingItem[], now: number): WakePlan | undefined;
}
```

- `ImmediatePolicy`（名称 `immediate` 或 `perennis`）：保持原有行为，每条观察到达后立即单独唤醒。M3 会把 `perennis` 换成注意力门。
- `CronPolicy`（名称 `cron-<分钟>m`）：
  - 从第一次调用开始按固定格点唤醒；
  - 格点到了但没有新观察时，不调用模型，并消耗掉这个格点；
  - 错过多个格点只唤醒一次；
  - 一批最多 20 条观察。
- `policyFromName(name)` 按名称创建策略。

`AutonomyLoop` 的改动：
- 每次轮询先取出所有待处理观察，交给策略决定唤醒哪些；
- 每条观察仍各自对应一个 `ObservationGoal`，原有的重试、预算延期、暂停栅栏逻辑都按观察逐条执行；
- 新增 `busy` 属性，实验驱动器据此判断何时可以推进虚拟时钟；
- 新增 `pollMs`（轮询间隔，默认 250 毫秒）和 `simulatedLatencyMs`（每次唤醒后额外经过的虚拟时间，用来模拟模型延迟）。

`runCognition` 由“单个目标”改为“目标列表”：
- 工具按 `observationId` 路由到对应的目标；
- 唤醒中只有一个候选目标时，`observationId` 可以省略，因此原有单条观察的行为和测试都不变；
- 多个候选时必须写明 `observationId`，否则拒绝；
- 单次认知的模型请求上限为 `min(4 + 2 × (条数 − 1), 12)`；
- 单条观察时，认知事件的 `correlationId` 仍是观察 ID；批量唤醒时改用唤醒 ID。

新增迁移（第 6 个）：

```sql
CREATE TABLE source_snapshots (sha256 TEXT PRIMARY KEY, source TEXT, url TEXT, fetched_at INTEGER, content TEXT) STRICT;
CREATE TABLE wakes (id TEXT PRIMARY KEY, policy TEXT, reason TEXT, started_at INTEGER, finished_at INTEGER,
  status TEXT CHECK (status IN ('running','completed','failed','interrupted'))) STRICT;
CREATE TABLE wake_items (wake_id TEXT REFERENCES wakes(id),
  observation_seq INTEGER REFERENCES cognition_work(observation_seq), PRIMARY KEY (wake_id, observation_seq)) STRICT;
```

进程崩溃后遗留的 `running` 状态唤醒，会在下次启动时标记为 `interrupted`。

### M1.2 信息源条目与快照

文件：`apps/runtime/src/snapshots.ts`。

- `recordFeedItem` 在同一个事务里保存快照，并写入一条观察事件：来源为 `feed.sensor`，payload 为 `{ type: 'feed.item', source, url, title, snapshot, bytes }`。
- 新能力 `read_source_snapshot(observationId)`：
  - 读取前核对正文哈希；
  - 返回的正文放在 `untrusted_source` 字段里，最多 16 KiB；
  - 证据只记录哈希、来源、URL 和字节数，不记录正文；
  - 由 `allowSourceSnapshots` 授权，默认拒绝。

### M1.3 运行时扩展

`runRuntime` 新增三个选项：
- `sensors`：由运行时托管的外部感知器，例如场景重放；
- `timing`：心跳、租约、指标采集、检查点的间隔，实验时放大这些值；
- `onAutonomy`：拿到自主循环对象，用于读取 `busy`。

为配合这些选项，`LifeKernel` 构造函数新增 `sessionLeaseMs` 参数，`VirtualClock` 新增 `nextDeadline()` 方法。

### M1.4 场景格式

```text
scenarios/<name>/
  scenario.json    { id, start, durationHours, seed, dailyBudget, simulatedLatencyMs? }
  stream.jsonl     每行一条，按 at 升序：
                   {"at": ISO, "kind": "feed.item", "source", "url", "title", "snapshot": sha256}
                   {"at": ISO, "kind": "operator", "text"}
  snapshots/<sha256>.txt
  oracle.json      可选：{ "important": [{ "snapshot": sha256, "why": "..." }] }
```

加载时会校验：快照内容与哈希一致、时间都在场景窗口内且按升序排列、oracle 中引用的快照存在。

`lab synth` 生成确定的合成场景。内容全部由模板拼成，约 30% 是噪声条目（标题带 `[noise]`），并自动生成 oracle。仓库里放了一个 1 天、6 条观察的冒烟场景 `scenarios/smoke/`。

### M1.5 实验运行器

```bash
pnpm perennis lab run --scenario <dir> --agent perennis --agent cron-15m --agent cron-60m --runs 3 --out <dir> \
  [--provider mock|gateway] [--cassette <dir> [--cassette-mode replay-or-record]]
```

对每个“智能体 × 运行序号”组合：
1. 使用内存 SQLite，用 `seededIdSource("<seed>:<run>")` 生成 ID，虚拟时钟从场景开始时间起步；
2. 调度间隔放大：心跳 60 秒、租约 300 秒、轮询 30 秒，每次唤醒后经过 `simulatedLatencyMs`（默认 20 秒）；
3. 驱动循环：先等自主循环空闲，再把时钟直接跳到下一个最早的等待时刻；
4. 跑完后把数据库备份到 `<out>/<agent>.run<n>.sqlite`，并写入 `manifest.json`。

模型来源：
- `--provider mock`：`labMockProvider`，为每条非噪声条目提出目标并读取快照。它只用于验证流水线，不代表真实模型的判断。
- `--provider gateway`：网关上的 Grok。cassette 按 `<cassette>/<agent>/run<n>/` 分目录存放，不同运行之间不复用，保证每次运行都是独立采样。

### M1.6 录制回放：按 ID 位置匹配

真实网络请求会改变异步任务的交错顺序，进程内共用的种子 ID 序列因此会按不同顺序分配，导致录制和回放时的 ID 对不上。所以 cassette 改为：
- 请求体中的 UUID 按首次出现的位置替换成 `<uuid:N>` 再计算键；
- 响应中引用了请求 ID 的地方，也以占位符存储，回放时换成本次请求里的真实 ID；
- 只出现在响应中的 ID（比如模型生成的调用 ID）原样保留。

用网关上的 Grok 验证过：录制后断网回放，请求数和 token 数完全一致。

### M1.7 报告与时间线

- `pnpm perennis lab report <out> [--prices config/models.json]`：只读各次运行的数据库，生成 `report.json` 和 `report.md`，每个对象列出各次运行的均值和最小–最大值。M1 的指标口径见 [04 评测协议](04-evaluation.md) 第 3.2 节。
- `pnpm perennis timeline --db <file> --correlation <id> | --wake <id>`：按因果关系缩进输出事件。

### M1 测试

- `tests/lab.test.ts`：
  - cron 格点规则；
  - 一次批量唤醒按 `observationId` 路由，并拒绝未指定或无目标的调用；
  - 合成场景跑两次，事件逐条一致（进程指标除外）；
  - Perennis 与 cron 的指标关系符合预期。
- `tests/providers.test.ts`：cassette 按 ID 位置匹配并回填 ID。

验收结果见 [M1 验收记录](reports/m1-acceptance.md)。

---

## M2 领域与能力（已完成）

与原计划的主要差异：

| 原计划 | 实际做法 | 原因 |
|---|---|---|
| 重建 `goals` 表，目标与观察多对多，新增 `complete_goal` 和 `abandon_goal` | 保留“一条观察一个目标”，只给 `goals` 增加 `target` 和 `dedupe_key` 两列；每种目标能力自带校验规则，产生证据即完成 | 改动最小，原有的重试、暂停栅栏和测试保持不变；多对多留到确有需要时再做 |
| 独立的能力注册表与校验器注册表 | 能力与校验规则写在 `cognition.ts` 里，用“目标能力 / 辅助工具 / 无目标工具”三类区分 | 目前能力只有 7 个，注册表的收益不大。G1 重测准备时补了能力注册表 `capabilities.ts`（风险、写入范围、schema、每小时频率上限），校验器仍在 `cognition.ts` |
| `perennis.policy.yaml` | `perennis.policy.json` | 不引入 YAML 依赖 |
| `fast-xml-parser` | 自写的 RSS 2.0 / Atom 文本提取器 | 该库带 6 个传递依赖；我们只需要标题、链接、时间和摘要 |
| `search_notes` 用 FTS5 | 扫描 `notes/` 目录做关键词打分 | 笔记量小，避免与文件内容不同步；M4 再上 FTS5 |

### M2.1 目标能力与作用对象

每条观察都有一组**允许的目标能力**：

| 观察 | 有笔记工作区时 | 没有时 |
|---|---|---|
| 信息源条目 | `write_note`、`update_note` | `read_source_snapshot` |
| 文件变化 | `read_observed_file` | 同左 |
| 操作员观察 | `read_runtime_status` | 同左 |

`propose_goal` 的 `capability` 必须是其中之一；`write_note` 目标还必须给出 `notePath`（`notes/<小写短横线>.md`），写入 `goals.target`。

新增迁移（第 7 个）：`goals` 增加 `target` 和 `dedupe_key` 两列，并建立唯一索引 `goals_active_dedupe`。笔记目标的去重键是 `note:<path>`，同一篇笔记同一时间只能有一个进行中的目标，冲突的提案以 `goal.rejected` 拒绝。

工具分三类：

| 类别 | 工具 | 规则 |
|---|---|---|
| 目标能力 | `read_runtime_status`、`read_observed_file`、`read_source_snapshot`、`write_note`、`update_note` | 需要该观察有已接受的目标；工具产生的证据完成目标（`action.completed` 带 `goalId`） |
| 辅助工具 | `read_source_snapshot`（服务于 `write_note` 与 `update_note` 目标） | 需要已接受的目标，但不完成目标；证据以 `supportsGoalId` 关联 |
| 无目标工具 | `search_notes`、`read_note` | 只读、只限 `notes/`，有笔记工作区即可使用 |

`write_note` 和 `update_note` 的路径必须等于目标的 `notePath`，否则拒绝。`update_note` 只能指向已存在的笔记，只追加论断：模型给出论断和引文，运行时分配脚注编号、填入目标观察的快照哈希，合并后的全文同样要通过 `note_citations_valid`。

### M2.2 笔记工作区与引用校验

`apps/runtime/src/notes.ts`：

- `NotesWorkspace`：
  - 只操作 `<workspace>/notes/` 下名称符合 `^notes/[a-z0-9][a-z0-9-]{0,63}\.md$` 的文件；
  - `notes` 目录本身是符号链接、目标文件是符号链接或硬链接时一律拒绝；
  - 写入时先写临时文件、fsync，再 rename。
- `verifyNote`（即校验器 `note_citations_valid`）在**写入前**执行，不通过就不写盘，并把原因代码返回给模型：
  - front matter 中的 `id` 必须等于文件名，并且有 `title`；
  - 每个列表项或段落至少带一个 `[^n]` 引用，每个引用都有定义，每个定义都被引用；
  - 定义格式为 `[^n]: snap:<16–64 位哈希前缀> "引文"`，哈希前缀必须唯一匹配一个快照；
  - 引文经 NFKC、统一引号、折叠空白后长度在 20–300 之间，并且是快照正文的子串；
  - 与写入前的版本相比内容有变化，并且至少新增引用了一个快照（`newCitations ≥ 1`）。
- 证据中记录路径、写入前后的哈希、全部被引快照和 `newCitations`。

已知限制：文件写入与事件提交不在同一个原子操作里。如果事件提交失败，笔记已经落盘但没有证据；下一次写入会以落盘后的版本为基准计算新增引用。

### M2.3 策略文件

`apps/runtime/src/policy-file.ts`，示例见仓库根目录的 `perennis.policy.example.json`：

```json
{
  "capabilities": { "notes": "allow", "read_source_snapshot": "allow", "read_runtime_status": "deny" },
  "workspace": "./.perennis/workspace",
  "feeds": [{ "id": "rust-blog", "url": "https://blog.rust-lang.org/feed.xml", "pollMinutes": 60 }],
  "decisionPolicy": "perennis"
}
```

- 未列出的能力一律拒绝。未知字段、未知能力名、非 `allow` / `deny` 的取值都会报错，避免拼写错误悄悄改变权限。
- 开启 `notes` 时必须给出 `workspace`；相对路径按策略文件所在目录解析。开启 `notes` 时也会允许读取快照。
- 信息源只能用 http(s)，轮询间隔不少于 5 分钟。
- `start --policy <file>`：
  - 策略文件是权限上限，命令行上的 `--allow-runtime-status` 与策略冲突时直接报错；
  - 启动时写入 `policy.loaded` 事件，记录文件哈希和生效的权限；
  - `--decision` 可以覆盖策略文件中的 `decisionPolicy`。

### M2.4 真实信息源

`apps/runtime/src/feeds.ts`：

- `parseFeed`：从 RSS 2.0 和 Atom 中提取标题、链接、时间和正文。
  - 展开 CDATA、解码实体；忽略 DTD，不展开外部实体；
  - HTML 转成纯文本，并去掉脚本和样式；
  - 相对链接按订阅源地址解析；没有 http(s) 链接的条目跳过。
- `fetchFeed`：20 秒超时，最大 2 MiB，只接受 http(s) 的最终地址。
- `feedSensor`：按策略文件中的白名单轮询。与文件感知器一样，第一次成功抓取只建立基线；之后的新条目才产生观察。抓取失败时记录 `sensor.failed`。新增迁移（第 8 个）：`feed_items_seen`。
- 快照正文为“标题 + 空行 + 纯文本摘要”。目前不抓取条目链接指向的全文，因为链接的目标不在白名单之内。

实验工具（`apps/lab/src/capture.ts`）：

- `lab import --rss <source>=<file> ... --out <dir> [--days N]`：
  - 按条目的发布时间生成场景，没有时间的条目跳过；
  - `--days` 只保留最新条目之前 N 天内的条目。
- `lab capture --policy <file> --out <dir> [--hours 168]`：
  - 按真实时间轮询，第一次抓到的条目也计入；
  - 每轮结束后都会重写场景文件，中途停止也能得到可用的场景。
- `lab build --config config/scenarios/<id>.json [--fetch [--force]] [--raw <dir>] [--out <dir>] [--update-lock]`（`apps/lab/src/build.ts`）：可复现地构建真实场景。
  - 配置文件可以提交，内容包括：白名单源列表（每个源一个或多个 URL，可以是翻页地址或 Wayback 的 `id_` 存档）、固定的时间窗 `window`、积累段与测试段的切点 `split`、锁文件 `lock` 和 oracle 文件 `oracle` 的路径。未知字段、重复的源 ID、非 http(s) 的 URL 都会报错。
  - `--fetch` 把每个 URL 的原文存到 `.perennis/feeds/<id>/<源>/<序号>.xml`，gzip 内容先解压，单个文件上限 16 MiB，失败时重试 2 次。原文目录里已有抓取结果时拒绝覆盖，要覆盖需加 `--force`。
  - 构建只读原文目录：同一信息源内按 guid 或链接去重，先列出的 URL 优先；不同信息源之间不去重。只保留时间窗内的条目。某个源的历史够不到窗口起点时构建失败，除非该源写了 `allowTruncated` 说明理由。
  - 先在临时目录生成场景，校验通过后再整体替换输出目录（默认 `.perennis/scenarios/<id>/`）。`scenario.json` 增加可选字段 `split`；oracle 文件会被复制进场景目录，其中的 `clusters`（近重复簇）和 `followUps`（跨切点的后续关系）引用的快照必须存在。另外写出 `build.json`，记录各源条数、积累段与测试段条数和输入哈希。
  - 锁文件记录每个原文文件的 SHA-256 和 `stream.jsonl` 的 SHA-256。任何一项与锁文件不一致都会报错，只有加 `--update-lock` 才会接受并改写锁文件。
  - 第一个用它构建的场景是 `g2-real`，见 [g2-real 场景](reports/g2-real-scenario.md)。

### M2.5 实验与指标

- 每次运行都有自己的笔记工作区：`<out>/<agent>.run<n>.workspace/`。
- `labMockProvider` 会为非噪声条目写一篇只引用快照第一行的笔记。
- 唤醒提示中加入了笔记格式说明。启用笔记时，单次认知的模型请求上限为 `min(6 + 3 × (条数 − 1), 18)`。
- `lab report` 的指标口径改为：
  - `valid_goals`：已完成且 `newCitations ≥ 1` 的目标；
  - `oracle_recall`、`reaction_min_p50`：以“被已保存笔记引用”为准；
  - 新增 `notes`（写过的笔记篇数）和 `rejected_notes`（未通过校验的写入次数）。
- `lab synth --injection <百分比>`：在一部分条目正文里加入提示注入文本。

### M2 测试

- `tests/notes.test.ts`：
  - 校验器的通过条件和每一种拒绝原因；
  - 工作区路径与链接防护；
  - 笔记目标的完整流程（错误引文被拒、路径不符被拒、通过后完成目标）；
  - 注入指令无法扩大权限或越出 `notes/`；
  - 同一篇笔记不能同时被两个目标处理；
  - 策略文件的严格校验。
- `tests/feeds.test.ts`：RSS / Atom 提取与安全处理、感知器的基线与新条目、`lab import` 和 `lab capture`。
- `tests/scenario-build.test.ts`：`lab build` 的抓取（含 gzip 存档、拒绝覆盖）、按时间窗与切点构建、锁文件核对、截断检测、oracle 与簇校验、配置校验。

验收结果见 [M2 验收记录](reports/m2-acceptance.md)。

---

## M3 注意力与目标管理（已完成）

与原计划的差异：
- 新颖度改用 MinHash（估计词集合的 Jaccard 相似度），不用 SimHash。实测在短文本上，SimHash 区分不开模板相近的噪声和真实条目。
- `noteOverlap` 和 `goalRelevance` 都用标题词集合的 Jaccard 计算，不用 FTS5。
- 批处理改为“按价值”：分数达到 `urgentScore` 的条目立即唤醒。
- 时间窗默认 30 分钟（原计划 10 分钟），取值依据见第 M3.4 节。
- 没有实现单个目标的花费上限：模型请求按“一次认知”计费，无法准确分摊到批量唤醒中的每个目标。目前由每次唤醒的请求上限和每条观察最多 3 次尝试来约束。
- 同时进行的目标上限默认 20 个（原计划 2 个）。目标通常在一次唤醒内完成；上限太低会让批量唤醒拒绝第 3 个以后的目标，对 cron 不公平。

### M3.1 注意力门

文件：`apps/runtime/src/attention.ts`，名称为 `perennis` 的策略。

新增迁移（第 9 个）：`attention_items` 记录每条观察的特征、分数和决定。另有 `goal_cooldowns` 和 `circuit_breakers` 两张表，见 M3.2。

| 特征 | 计算方式（全部确定，不调用模型） |
|---|---|
| `novelty` | 1 − 与近 30 天已见信息源条目的最大 MinHash 相似度（标题 + 快照正文） |
| `noteOverlap` | 与已有笔记标题的最大 Jaccard 相似度 |
| `goalRelevance` | 与进行中目标标题的最大 Jaccard 相似度 |
| `sourceWeight` | 来自配置，默认 0.5 |
| `ageHours` | 观察时间距现在多少小时 |
| `costEstimate` | 快照字节数 ÷ 4 |

```text
value = 0.45·novelty + 0.25·sourceWeight + 0.20·goalRelevance + 0.10·(1 − noteOverlap)
score = value · exp(−ageHours / 48) − 0.00005·costEstimate
```

| 参数 | 默认值 | 含义 |
|---|---|---|
| `threshold` θ | 0.31 | `score ≥ θ` 入队，否则以 `attention_dropped` 结束（`autonomy.skipped`） |
| `degradedThreshold` | 0.6 | 当日预算剩余不足 20% 时改用的阈值；剩余为 0 时不唤醒 |
| `urgentScore` | 0.6 | 分数达到它的条目入队后立即唤醒 |
| `windowMs` | 30 分钟 | 第一项入队后最多等待的时间 |
| `batchSize` | 5 | 攒满即唤醒 |
| `maxBatch` | 20 | 一次唤醒最多处理的条数 |

操作员消息和白名单文件变化不打分，入队后立即唤醒。

策略接口因此扩展为 `plan(pending, now, context)`：`context` 提供数据库、笔记工作区和当日剩余预算；返回值中可以带 `dropped`。

策略名称：

| 名称 | 行为 |
|---|---|
| `perennis` | 注意力门 |
| `perennis-noattn` / `immediate` | 每条观察立即单独唤醒（消融对照） |
| `perennis-w<分钟>` | 只改时间窗的调参变体 |
| `cron-<分钟>m` | 基线 |

### M3.2 目标管理

文件：`apps/runtime/src/autonomy.ts`，规则为 `GoalRules`，可以通过 `AutonomySettings.goalRules` 覆盖。

| 规则 | 默认值 | 行为 |
|---|---|---|
| 同时进行的目标上限 | 20 | 超过时拒绝新目标 |
| 冷却 | 6 小时 | 失败目标的 `dedupe_key`（如 `note:<path>`）在冷却期内不能再提目标 |
| 熔断 | 连续 3 次、暂停 24 小时 | 同一失败签名连续出现 3 次，且期间该能力没有任何目标完成，则暂停该能力的新目标，并记录 `regulation.breaker_opened` |

- `goal.failed` 记录 `signature`：写笔记目标为 `write_note:<最后一次被拒的首个原因>`，其余为 `<能力>:<原因>`。
- 只有模型行为造成的失败（`no_verified_action`）计入熔断；网关故障、中断等基础设施问题不计入。

### M3.3 唤醒提示中的相关笔记

信息源条目的描述中新增 `relatedNotes` 字段：按条目标题检索出的最多 3 篇已有笔记。笔记格式说明里也要求模型，条目属于已有笔记时，扩写那篇笔记，而不是新建一篇近似重复的笔记。这一改动同时作用于所有策略。

### M3.4 调参（只用开发场景）

开发场景：两个合成场景，分别为 2 天 80 条和 3 天 90 条，其中约 30% 是噪声。参数只在这两个场景上确定，测试场景在调参期间没有运行。

- **θ**：注意力分数与 θ 无关（已见条目无论去留都参与新颖度比较），所以从一次运行的分数分布即可确定 θ。两个开发场景中，真实条目最低 0.316，除首条外的噪声最高 0.30，因此取 0.31。
- **时间窗**：用 Mock 模型比较的结果（效率为每代理成本的有效目标数）：

| 场景 | 策略 | 唤醒 | 效率 | 反应时间中位数（分钟） |
|---|---|---|---|---|
| dev | perennis-w10 | 47 | 0.382 | 10.1 |
| dev | perennis-w30 | 35 | 0.437 | 30.1 |
| dev | perennis-w60 | 29 | 0.470 | 55.1 |
| dev | cron-60m | 40 | 0.406 | 32.1 |
| dev2 | perennis-w30 | 43 | 0.423 | 30.1 |
| dev2 | cron-60m | 46 | 0.391 | 19.2 |

时间窗本质上是一个“延迟换成本”的旋钮。取 30 分钟，是因为它的延迟与 cron-60m 相当，效率约高 8%。

### M3.5 报告

`lab report` 新增以下内容：
- **代理成本**：`cost_proxy`，单位是千 token 当量，计算方式为输入 ×1、缓存命中 ×0.25、输出 ×4；对应的效率指标为 `valid_per_proxy`。只在价格未知时使用，不能换算成金额。
- **G1 判定**：同时有 `perennis` 和 cron 时自动生成。perennis 与 cron 各档中主指标最好的一档比较：
  - 以“运行 × 自然日”为单位，各自重抽样 2000 次，计算比值的 90% 区间；
  - 按 [04 评测协议](04-evaluation.md) 第 5.2 节判定。
- 质量盲评需要人工完成，报告中标为“尚未进行”。

### M3 测试

- `tests/attention.test.ts`：
  - MinHash；
  - 注意力门的丢弃、时间窗、立即唤醒和预算降级；
  - 剩余预算按 UTC 自然日计算；
  - 冷却与熔断；
  - 目标上限。
- `tests/report.test.ts`：自助法区间可复现，并以效率比值为中心。

G1 实验与结论见 [G1 报告](reports/g1-attention-vs-cron.md)。

---

## M4 经验与记忆

新增迁移：

```sql
CREATE TABLE experiences (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL REFERENCES goals(id),
  at INTEGER NOT NULL,
  situation TEXT NOT NULL,                 -- 目标标题、来源标题、校验器类型拼成的检索文本
  outcome TEXT NOT NULL CHECK (outcome IN ('completed','failed','abandoned')),
  failure_codes TEXT NOT NULL CHECK (json_valid(failure_codes)),
  cost_units INTEGER NOT NULL,
  evidence_event_id TEXT REFERENCES events(id)
) STRICT;

CREATE TABLE strategy_notes (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('candidate','active','retired')),
  created_at INTEGER NOT NULL,
  supports TEXT NOT NULL CHECK (json_valid(supports))   -- 关联的 experience id 列表
) STRICT;

CREATE VIRTUAL TABLE experiences_fts USING fts5(situation, content='experiences', content_rowid='rowid');
CREATE VIRTUAL TABLE strategy_notes_fts USING fts5(text, content='strategy_notes', content_rowid='rowid');
```

流程：
1. **记录**：目标关闭时，在同一个事务里写入一条 `experiences`，这一步是确定性的。
2. **反思**（可选，消耗预算）：同类失败累计 2 次，或一个目标成功完成时，由 LLM 起草一条策略笔记，状态为 `candidate`。
3. **检索**：每次唤醒时，用本次待处理项的标题检索 FTS5，取前 5 条经验和前 3 条 `active` 或 `candidate` 状态的策略，放进上下文，总长度不超过 2,000 字符。
4. **升降级**（确定性规则）：
   - 某条候选策略被检索使用后，相关目标连续成功 2 次，升级为 `active`；
   - 被使用后相关目标失败 2 次，改为 `retired`；
   - 每次状态变化都记录 `memory.strategy_changed` 事件。
5. **消融开关**：`--memory off` 跳过检索和反思，但仍然写入 `experiences`，以便统计。

另外实现 HTML 时间线：`pnpm perennis timeline --html out.html` 生成一个单文件页面，内嵌事件 JSON，按唤醒和目标折叠展示，标出花费和校验结果。

---

## M5 长跑与报告

### M5.1 7 天真实运行

```bash
pnpm perennis init --id genesis-01 --budget 40 --db .perennis/genesis.sqlite
pnpm perennis start --db .perennis/genesis.sqlite --policy perennis.policy.yaml \
  --model grok/grok-4.7@500k --cassette cassettes/live/genesis-01 --cassette-mode record
```

- 守护：用一个简单的重启脚本（或 launchd）在进程崩溃后执行 `start`。不传 `--restart-stopped`，因此人工 `stop` 之后不会被自动拉起。
- 备份：每 6 小时执行一次 `backup`，保留最近 7 份。
- 录下来的 cassette 可以在实验结束后重放，用来复现和排查问题。

### M5.2 消融实验（重放）

在 `knowledge-week-01` 场景上分别跑以下几组，每组 3 次：

- 完整版
- 关闭注意力门（`--attention off`）
- 关闭记忆（`--memory off`）
- cron-15m 和 cron-60m

### M5.3 故障注入

用环境变量 `PERENNIS_CHAOS=<seed>` 开启故障注入。开启后，在提交边界（事务提交前后、工具执行前后）按概率抛出异常，或直接 `process.exit(137)` 模拟 `kill -9`，由运行器自动重启。每次运行结束后检查以下不变量：

| 不变量 | 检查方式 |
|---|---|
| 同一个 `callId` 不会出现两次 `action.completed` | 按 payload 中的 callId 分组计数 |
| 每个已完成的目标都有证据事件 | `goals.status = 'completed'` 必然对应存在的 `evidence_event_id` |
| 每日花费不超过预算 | 按 period 汇总 `resource_leases.actual` |
| 停止后不会自行恢复 | `runtime.stopped` 之后，没有任何不是由操作员发起的 `runtime.started` |
| 重启后身份不变 | 每个 `runtime.started` 中的 `identity_id` 都相同 |

### M5.4 实验报告

按 [04 评测协议](04-evaluation.md) 第 5 节的模板，写入 `docs/reports/genesis-01.md`，并给出 G2 结论。

---

## 通用工程约定

- 每个合并到主线的改动都必须让 `pnpm check` 通过。CI 不访问网络，不使用真实模型。
- 表结构只通过追加迁移来变更，并配一条“从上一版本升级”的测试。
- 新增能力要同时提交三样东西：能力实现、拒绝测试、“停止命令优先”测试。
- 新增事件类型时，同步更新设计文档第 11.2 节的事件清单。
- 提交信息用一句英文，简洁描述本次改动。
