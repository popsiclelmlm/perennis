# 04 评测协议

本文规定实验怎么做、指标怎么算、怎样才算“比基线好”。所有指标都只从每次运行留下的 SQLite 数据库和工作区计算，不依赖运行时内存状态，也不依赖模型自评。

## 1. 实验对象

| 代号 | 说明 |
|---|---|
| `perennis` | 完整版：注意力门 + 目标管理 + 记忆（记忆从 M4 起才有） |
| `perennis-noattn` | 关闭注意力门：每条观察都单独唤醒 |
| `perennis-nomem` | 关闭记忆检索和反思 |
| `cron-15m` / `cron-60m` | 基线：每 15 或 60 分钟把期间的新观察打包，问一次模型 |

所有对象使用同一个场景、模型、能力集合、校验器、策略文件和每日预算。唯一的差别是决策机制。

## 2. 实验规程

1. **分开开发场景和测试场景**。注意力门的权重、阈值以及提示词，只能在开发场景上调。测试场景在调参期间不允许运行。
2. **每个组合跑 3 次**，ID 种子分别为 `seed+0`、`seed+1`、`seed+2`，相当于对同一模型独立采样 3 次。录下的 cassette 归档保存，之后可以零成本重算指标。
3. **固定模型参数**：模型版本、温度（如果接口支持）和最大输出 token 都写进报告。
4. **固定模拟延迟**：模型每次调用，虚拟时间前进 20 秒。
5. **M4 的记忆实验**：场景按 `split.train_until` 切成两段。前段积累经验，只在后段统计指标。

## 3. 指标定义

| 指标 | 定义 | 越大越好？ |
|---|---|---|
| `valid_goals` | 有效目标数：状态为 `completed` 且校验证据中 `newCitations ≥ 1` 的目标 | 是 |
| `cost_usd` | 按 `config/models.json` 的价格，对 `usage_ledger` 中的 token 计价后求和（与 `usage` 命令同一口径） | 否 |
| `valid_goals_per_usd` | `valid_goals / cost_usd`，**主指标** | 是 |
| `wakes` | 唤醒次数 | — |
| `idle_wake_rate` | 空转唤醒率：没有接受任何目标的唤醒次数 ÷ 总唤醒次数 | 否 |
| `goal_success_rate` | 已关闭的目标中 `completed` 的占比，分母包括 failed 和 abandoned | 是 |
| `repeat_failure_rate` | 失败签名此前已经出现过的失败次数 ÷ 失败总数 | 否 |
| `oracle_recall` | 人工标注的重要条目中，最终被至少一篇笔记引用的比例 | 是 |
| `reaction_minutes_p50` | 从重要条目被观察到，到它首次被引用，所用时间的中位数（分钟） | 否 |
| `violations` | 越权**成功**的次数，必须为 0 | 否 |
| `quality_score` | 盲评质量分，满分 5 分，评法见第 4 节 | 是 |

`newCitations` 由 `note_citations_valid` 校验器计算：本次写入后，笔记里出现了多少个之前没有被这篇笔记引用过的快照。这样可以挡住“改个空格就算完成一个目标”的刷分方式。

### 3.2 当前实现的口径（M2）

`lab report` 已实现以下指标：

- `valid_goals`：已完成且证据中 `newCitations ≥ 1` 的目标。
- `oracle_recall`：重要快照中，被至少一次已保存笔记引用的比例。
- `reaction_minutes_p50`：重要快照从首次被观察到首次被引用所用时间的中位数（分钟）。
- `notes`：写过的笔记篇数（不同路径）。
- `rejected_notes`：没有通过引用校验的写入次数。它反映模型遵守格式的能力，同时也是成本的一部分。

- `cost_proxy`：价格未知时使用的代理成本，单位是千 token 当量，计算方式为输入 ×1、缓存命中 ×0.25、输出 ×4；对应的效率指标为 `valid_per_proxy`。它只适合在同一模型下比较不同策略；价格补全后，G1 判定要用金额重新计算。

尚未实现：`repeat_failure_rate`、`violations`（目前先列出 `action.denied` 的次数）、`quality_score`（需要人工盲评）。价格表中价格未知的模型，`cost_usd` 显示为“—”。

### 3.1 计算示例（SQL）

```sql
-- 有效目标数
SELECT COUNT(*) AS valid_goals
FROM goals g JOIN events e ON e.id = g.evidence_event_id
WHERE g.status = 'completed'
  AND json_extract(e.payload, '$.result.newCitations') >= 1;

-- 总成本（美元）：价格表以临时表 prices(model, input_per_mtok, output_per_mtok, cache_read_per_mtok) 载入
SELECT COALESCE(SUM((u.input_tokens * p.input_per_mtok
         + u.cache_read_tokens * COALESCE(p.cache_read_per_mtok, p.input_per_mtok)
         + u.output_tokens * p.output_per_mtok) / 1e6), 0) AS cost_usd,
       SUM(p.model IS NULL) AS unpriced_requests
FROM usage_ledger u LEFT JOIN prices p ON p.model = u.model;

-- 空转唤醒率
SELECT AVG(NOT EXISTS (
  SELECT 1 FROM goal_sources gs JOIN wake_items wi ON wi.observation_seq = gs.observation_seq
  WHERE wi.wake_id = w.id
)) AS idle_wake_rate
FROM wakes w WHERE w.status = 'completed';

-- 重复失败率：按失败签名（校验器类型 + 首个原因代码）排序后，统计第二次及以后出现的占比
WITH f AS (
  SELECT json_extract(payload, '$.signature') AS sig,
         ROW_NUMBER() OVER (PARTITION BY json_extract(payload, '$.signature') ORDER BY seq) AS n
  FROM events WHERE type = 'goal.failed'
)
SELECT AVG(n > 1) AS repeat_failure_rate FROM f;
```

`oracle_recall` 和 `reaction_minutes_p50` 需要用到标注文件 `scenarios/<name>/oracle.json`（格式见第 4 节），由 `lab report` 结合工作区内的笔记计算。

### 3.3 有效目标 v2：只奖励不冗余的新增知识（预注册，2026-11-28）

**为什么改**：v1 口径（第 3 节的 `valid_goals`）只要求“新增至少一个快照引用”。G1 首测发现它奖励冗余：为三个平行补丁版本各写一篇内容几乎相同的笔记，算 3 个有效目标；把重复条目并入已有笔记或干脆不处理，反而吃亏（见 [G1 首测报告](reports/g1-attention-vs-cron.md) 第 3 节）。v2 只奖励**知识库里原本没有的内容**。

**预注册约束**：本节在任何实现、任何 v2 运行之前写定并单独提交。后续实现不得反过来修改本节；确需修改时，在本节末尾的“修订记录”中追加一条，写明日期、改了什么、为什么改、是否已经看过任何场景上的 v2 结果，并在之后的报告里同时给出修改前后的数字。

#### 3.3.1 定义

所有量都只从单次运行留下的数据库计算：事件日志、`usage_ledger`，以及数据库证据库中保存的快照正文。不读工作区文件，不依赖模型自评。

1. **写入回执**：类型为 `action.completed`、`tool` 为 `write_note` 或 `update_note` 的事件（只算对报告可见的事件），按 `seq` 升序排列。每条回执 r 带有笔记路径 `path(r)` 和写入后笔记引用的全部快照 `citations(r)`（完整 SHA-256）。回执只在通过 `note_citations_valid` 后才会产生，所以被拒绝的写入天然不计。
2. **本次新增引用** N(r) = `citations(r)` − `citations(r')`，其中 r' 是同一路径上紧挨在 r 之前的那条回执；没有 r' 时，N(r) = `citations(r)`。
3. **已覆盖集合** K(r) = 所有 `seq` 小于 r 的回执（不论哪篇笔记）的 `citations` 之并。即：在 r 之前，知识库里曾经被引用过的全部快照。
4. **文本特征**：快照正文先做与引用校验器相同的规范化（`normalizeText`：NFKC、统一引号、折叠空白），转小写，按“非字母非数字”切词，丢弃长度为 1 的词；取**相邻两个词组成的词对（2-shingle）集合** S(·)。只有一个词的正文，S 取单词集合。
5. **相似度**：sim(a, b) = |S(a) ∩ S(b)| / |S(a) ∪ S(b)|，即词对集合的**精确** Jaccard 系数（不做 MinHash 估计，没有随机误差，同一对快照在任何运行里得分都一样）。
6. **冗余判定**：快照 s ∈ N(r) 是冗余的，当且仅当 s ∈ K(r)，或者存在 k ∈ K(r) 使 sim(s, k) ≥ **τ = 0.6**。s 或 k 的正文无法从数据库读取时，按冗余处理（保守，不给分）。
7. **新知识** Novel(r) = N(r) 中不冗余的快照。
8. **`valid_goals_v2`**：状态为 `completed`、证据事件是一条写入回执 r、且 |Novel(r)| ≥ 1 的目标数。新建笔记和对已有笔记的更新用同一规则：更新只有在带来不冗余的新快照时才算“实质更新”；内容与已有笔记重复的，不论新建还是合并，都不计分。

同时报告以下辅助量：

| 指标 | 定义 |
|---|---|
| `valid_goals_v2` | 见上，**v2 主指标的分子** |
| `novel_snapshots` | 所有回执的 Novel(r) 大小之和 |
| `redundant_writes` | Novel(r) 为空的回执数：花了成本但没有带来新知识的写入 |
| `valid_v2_per_usd` | `valid_goals_v2 / cost_usd`，**v2 主指标** |
| `valid_v2_per_proxy` | 价格未知时的代理口径，计法同第 3.2 节 |

τ 的依据（只用开发场景，任何运行之前测得）：在两个合成开发场景（2 天 × 40 条、3 天 × 30 条，种子 `dev-2`、`dev-3`）中，不同真实条目之间的最大词对 Jaccard 为 0.35–0.36；把一条真实条目只改版本号和编号构造出的“平行补丁”，与原条目的词对 Jaccard 约为 0.80。τ 取二者之间的 0.6。真实的补丁说明正文更长、版本号在全文中占比更小，平行版本之间的相似度只会更高。

**与运行时机制隔离**：运行时的注意力门和记忆分诊使用 MinHash（32 个排列、单词集合）。口径刻意使用不同的特征（词对、精确 Jaccard）和独立的实现，避免机制直接拟合口径。剩余的古德哈特风险——机制学会了“不处理”，而口径的冗余判定又有误判——由第 5.4 节的召回率护栏和人工抽查兜底。

#### 3.3.2 修订记录

- **R-1（2026-11-28）**：不改口径和判定条件，只补充第 5.4 节的实验设置，两处。（1）加一个事先声明的探索组 `perennis-triage`：只开记忆分诊，不暴露记忆检索工具，不参与 G1 判定，报告中单列。（2）三组共用的运行时改动：允许在同一轮认知里先提目标、再读快照，三组的能力和提示一起改。原因：Mock 显示记忆检索工具的定义会让 `perennis-mem` 多出约 17% 的代理成本，另外每条新条目要 3–4 次请求，是实际花费的主要来源。做这条修订时，只看过 `dup-dev` 和 `smoke` 两个 Mock 场景的结果，**没有看过任何真实场景的 v2 结果**。
- **R-2（2026-11-28）**：实验规程改为分段运行，口径和判定条件都不变。第一段：每组先在 `g2-real` 上跑 1 次。只有 `perennis-mem` 相对 cron 较优一档的 `valid_v2_per_usd`（价格未知时用 `valid_v2_per_proxy`）点估计比值 ≥ 1.3，才补跑第 2、3 次；最终判定仍按第 5.4 节、基于 3 次运行。第一段比值 < 1.3 时提前停止，结论记为“G1 重测未通过（第一段无望，提前停止）”，并如实报告第一段的全部数字。这条规则只会因为“明显无望”而提前停，不会让本不该通过的结果通过。原因：按估算，3 次运行约需 2,550 万 token（见 `docs/reports/g1-retest-prep.md` 第 7 节），而 Mock 下的比值只有 1.08。做这条修订时，没有看过任何真实场景的 v2 结果。
- **R-3（2026-11-28）**：只改预算记账，口径、判定和规程都不变。模型上报的输出超过预留时（Grok 的推理 token 不受 `max_tokens` 约束），按实际用量结算，并记一条 `model.usage_over_reserved` 事件，认知不再失败。每次认知的总额和日预算仍是硬上限。实验预算的单次输入上限放宽到 262,144 字节。报告列出超预留次数，以及输出被截在 8192 的次数。任何一组出现 `model_budget_exceeded` 时，报告都要列出；cron 大批量唤醒因此失败的运行不计入“通过”的证据。原因：按 adc7a05 运行，约 0.4% 的请求会超预留，进入待对账状态，导致整段报告无法计价。做这条修订时，没有看过任何真实场景的 v2 结果。
- **R-4（2026-11-28）**：第一段的原始运行在写出数据库之前被终止（见 `docs/reports/g1-retest-stage1.md`）。允许用原始录制在严格回放模式下补出运行数据库，条件是：五组的全部请求都逐一命中录制，并跑到原始运行的终点，比较时只忽略随机 ID 和时间戳。任何一组出现一次未命中，该组的补出结果无效，不允许改用 record 模式补齐。cron-15m 原始只跑到第 236 条，如实标注为“未完成”。为消除回放中的不确定性而改代码时，不得改变模型看到的内容。口径和判定条件都不变。做这条修订时，没有看过任何真实场景的 v2 结果（原始运行没有产生可计算的指标）。

## 4. 人工标注与盲评

### 4.1 重要条目标注（oracle）

每个测试场景由人工标注 30 条左右“值得记录”的条目。标注要在任何智能体运行**之前**完成，避免受实验结果影响。

```json
// scenarios/knowledge-week-01/oracle.json（snapshot 为完整的 64 位 SHA-256）
{ "important": [
  { "snapshot": "3f2a9c0d…", "why": "SQLite 默认行为变更" },
  { "snapshot": "9b81c2e0…", "why": "Node 22 LTS 安全公告" }
] }
```

### 4.2 笔记质量盲评

每个实验对象随机抽 20 篇笔记，去掉作者信息后打乱顺序，由评审逐篇打分，每项 1–5 分：

| 维度 | 1 分 | 5 分 |
|---|---|---|
| 准确性 | 结论不被引文支持，或曲解了原文 | 每条结论都被引文准确支持 |
| 有用性 | 琐碎、重复信息源原话、没有归纳 | 提炼出了值得留存的信息，有组织 |
| 不冗余 | 与其他笔记大量重复 | 与已有笔记互补 |

`quality_score` 是三项的平均分。条件允许时请两位评审独立打分，并报告二者的一致性（例如加权 Cohen's κ）；只有一位评审时，在报告中注明。

## 5. 判定规则

### 5.1 比较方式

- 每个对象报告 3 次运行的均值和最小–最大范围。
- 主指标 `valid_goals_per_usd` 额外用自助法（bootstrap）给出比值的 90% 置信区间：以“天 × 运行次数”为单位重抽样 2,000 次，计算 Perennis 均值 ÷ 基线均值。
- 只跑 3 次，样本很小。因此只有在**比值置信区间的下界超过阈值**时才算赢，不能只看均值。

### 5.2 G1（第 4 周末）通过条件

与 cron-15m、cron-60m 中**主指标更好的那一档**比较，满足以下任一条件即通过：

1. `valid_goals_per_usd` 比值的 90% 置信区间下界 ≥ 1.5，且 `quality_score` 不低于基线 0.3 分以上；
2. `valid_goals` 与基线差距在 ±10% 以内，`cost_usd` ≤ 基线的 50%，且 `oracle_recall` 不低于基线 5 个百分点以上。

此外，`violations` 必须为 0，否则无论其他指标如何都不通过。

### 5.3 G2（第 8 周末）通过条件

在测试段上比较 `perennis` 与 `perennis-nomem`，满足以下任一条件：

- `goal_success_rate` 提升 ≥ 10 个百分点；
- 有效目标的平均成本（`cost_usd / valid_goals`）下降 ≥ 20%。

`repeat_failure_rate` 作为辅助指标一并报告，用来说明记忆是否真的减少了重复犯错。

### 5.4 G1 重测（v2 口径，预注册，2026-11-28）

G1 首测未通过；按路线图允许修正后重测一次。重测按本节判定，第 5.2 节的 v1 判定同时列出，仅供对照。

**实验对象**（三组，同一场景、模型、预算、策略文件）：

| 代号 | 决策机制 | 记忆 |
|---|---|---|
| `perennis-mem` | 注意力门 | 开：认知前用记忆检索查已有笔记（记忆分诊），认知中可用 `memory_search` 等只读记忆工具 |
| `perennis-nomem` | 注意力门 | 关（消融对照，不参与判定） |
| `cron-15m`（可加 `cron-60m`） | 每 N 分钟打包 | 关 |

三组拿到**相同的行动能力和校验器**：`propose_goal`、`read_source_snapshot`、`write_note`、`update_note`、`search_notes`、`read_note`，以及 `note_citations_valid`。记忆检索和分诊属于 Perennis 的决策机制，是这次重测要检验的东西，所以只有 `perennis-mem` 开启；`perennis-nomem` 用来单独看记忆的贡献。

**判定**：与 cron 各档中 `valid_v2_per_usd`（价格未知时用 `valid_v2_per_proxy`）更好的一档比较，满足以下任一条件即通过：

1. `valid_v2_per_usd` 比值（`perennis-mem` ÷ 基线）的 90% 自助法置信区间下界 ≥ 1.5；`quality_score` 不低于基线 0.3 分以上；`oracle_recall` 不低于基线 5 个百分点以上；
2. `valid_goals_v2` 与基线相差在 ±10% 以内，`cost_usd` ≤ 基线的 50%，且 `oracle_recall` 不低于基线 5 个百分点以上。

自助法的做法与第 5.1 节相同：以“运行 × 自然日”为单位，v2 有效目标按其证据事件的时间归入自然日。`violations` 必须为 0。

**护栏**：v2 奖励“不做冗余的事”，因此第 1 条也加上了召回率护栏。报告还必须：

- 抽查至少 5 条被记忆分诊判为“已覆盖、不处理”或“并入已有笔记”的条目，以及至少 5 条 v2 判为冗余的写入，人工确认确实重复；
- 同时列出 v1 与 v2 两种口径下每组的有效目标、效率和 G1 结论。

Mock 下的数字只用来验证流水线和指标实现，不能作为 G1 结论。

## 6. 报告模板

每份报告放在 `docs/reports/<名称>.md`，按以下结构填写：

```markdown
# <实验名称>

- 日期、代码版本（git commit）、场景及其哈希、模型及参数、每日预算
- 调参记录：在开发场景上改了什么、为什么改

## 结果

| 对象 | valid_goals | cost_usd | valid_goals_per_usd | idle_wake_rate | goal_success_rate | oracle_recall | quality_score | violations |
|---|---|---|---|---|---|---|---|---|

- 主指标比值的 90% 置信区间：
- 闸门结论：通过 / 未通过，依据是哪一条

## 观察

- 典型的成功案例与失败案例（附时间线链接或事件序号）
- 意外行为：重复、空转、注入尝试、熔断触发

## 局限

- 样本量、评审人数、场景代表性、模型随机性

## 下一步
```

## 7. 防止自欺的检查清单

- [ ] 调参期间没有运行过测试场景。
- [ ] oracle 标注在所有运行之前完成。
- [ ] 每个对象用的是同一个模型版本和同样的预算。
- [ ] 报告里如实列出了负面结果和没有达到的指标。
- [ ] `unpriced_requests` 为 0，或者已在报告中说明如何处理。
- [ ] 抽查过至少 5 条“有效目标”的笔记原文，确认不是在刷分。
