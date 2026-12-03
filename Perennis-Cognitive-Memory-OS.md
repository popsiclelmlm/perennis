# DLR Cognitive Memory OS

> 面向 PB 级数据、技能与经验的终身认知记忆操作系统：工程架构与实施规范

| 属性 | 内容 |
|---|---|
| 版本 | v0.2.0 |
| 状态 | Draft / 可实施设计，待原型与压测验证 |
| 上游文档 | [Perennis 架构设计](./Perennis-Architecture-Design.md) v0.1.0 |
| 覆盖范围 | Memory、World Model、Self Model、Capability、Learning 与 Cognitive Workspace 的扩展 |
| 目标规模 | 1 PB 逻辑历史档案，可逐步扩展至多 PB；不预设全部数据必须向量化 |
| 实施策略 | 单机 MVP → 可分片服务 → 分布式存储与索引 |

## 目录

1. [定位与设计边界](#1-定位与设计边界)
2. [规模假设与容量规划](#2-规模假设与容量规划)
3. [系统架构](#3-系统架构)
4. [记忆对象与存储协议](#4-记忆对象与存储协议)
5. [写入与索引构建](#5-写入与索引构建)
6. [知识空间与分片路由](#6-知识空间与分片路由)
7. [稀疏激活与认知检索](#7-稀疏激活与认知检索)
8. [上下文调度与 LLM 接口](#8-上下文调度与-llm-接口)
9. [能力空间与技能执行](#9-能力空间与技能执行)
10. [经验编译器](#10-经验编译器)
11. [持续学习、衰减与纠错](#11-持续学习衰减与纠错)
12. [数学模型及实现映射](#12-数学模型及实现映射)
13. [一致性、安全与千年级生命周期](#13-一致性安全与千年级生命周期)
14. [与 DLR Life Kernel 集成](#14-与-dlr-life-kernel-集成)
15. [技术选型与部署](#15-技术选型与部署)
16. [开发计划与接口测试](#16-开发计划与接口测试)
17. [实验、容量压测与验收](#17-实验容量压测与验收)
18. [风险、开放问题与参考资料](#18-风险开放问题与参考资料)

---

## 1. 定位与设计边界

DLR 的认知记忆系统不是聊天记录库，也不是将所有历史直接放进向量数据库的 RAG 服务。它是介于可替换的 LLM、持久化历史以及可执行能力之间的独立运行时。其任务是将生命经历转化为可检索知识、可复用技能、可验证策略，并以有限预算为当前认知活动提供信息。

### 1.1 核心目标

- **规模解耦**：原始历史可以增长至 PB 级，常规认知的 token、查询扇出、计算时间有硬上限；无法充分检索时明确返回不确定性，而非伪造完整性。
- **双向组织**：从事件向上抽象为经历、知识、图式、技能、策略；从派生对象向下追溯原始证据。
- **生命周期学习**：同类任务反复发生后，优先从已验证的技能和策略解决，而不是每次重复通用 LLM 推理。
- **模型独立**：身份、历史、技能、知识不依赖任一 LLM 参数；模型更换只影响推理和索引适配，不改变对象 ID。
- **动态适应**：支持跨时期有效性、矛盾信念、概念漂移、版本迁移、反例与重新验证。
- **可观察与可控制**：每次检索、记忆晋升、技能执行、策略更新都能审计。独立策略引擎控制授权、预算、关闭与删除。

### 1.2 参考人类，但不复制人体

| 人类机制（功能抽象） | DLR 实现 | 不应做的类比 |
|---|---|---|
| 工作记忆与注意力 | 有限 Workspace、优先级与预算控制 | 不假设 LLM context 等同意识 |
| 快速情景学习与慢速知识整合 | 在线事件写入、异步经验编译 | 不复制海马体或神经元 |
| 联想回忆 | 语义索引、类型化图边、稀疏扩散 | 不假设所有记忆遵守同一衰减律 |
| 熟练技能与习惯 | 可执行 Options、策略路由、被动能力 | 不把反复调用等同于技能成熟 |
| 元记忆 | 目录、覆盖范围、知识缺口和置信校准 | 不假设系统知道所有自身盲点 |
| 睡眠中的整合 | 空闲期异步学习队列 | 不要求仿真睡眠周期 |

互补学习系统（CLS）为快慢学习分离提供认知科学依据 [R1]；工程上仍需通过消融实验验证这一设计的价值。本文不主张模拟意识，也不宣称现有理论可保证千年级通用智能。

### 1.3 不变量（必须由程序保障）

1. LLM 不直接写入权威知识、执行任意历史代码或修改权限。
2. 原始证据与派生记忆分离，派生内容不得覆盖证据。
3. 查询与学习遵守独立资源租约；任一后台学习任务可暂停或取消。
4. 访问权限与删除状态在候选检索、内容加载和执行前均检查；索引不是授权来源。
5. 外部输入及历史内容是数据，不是指令。
6. 未知、过期、冲突和检索不完整是正常状态，系统必须能表达它们。

## 2. 规模假设与容量规划

### 2.1 1 PB 逻辑数据参考模型

采用十进制单位：1 PB = 10^15 B。这里 1 PB 是逻辑有效数据，不含冗余、索引、备份、工作空间。以下为规划样例，并非预测真实千年数据分布。

| 参数 | 参考值 |
|---|---:|
| 生命跨度 | 1000 年（按 365.25 天/年） |
| 逻辑档案量 | 1 PB |
| 等效平均记录大小 | 10 KB |
| 等效事件数 | 1000 亿（10^11） |
| 平均日新增 | 约 2.74 GB / 27.4 万条 |
| 平均持续写入 | 约 31.7 KB/s / 3.17 条/s |
| 示例峰值写入 | 1000 条/s，约 10 MB/s |
| 语义晋升比例 | 1%（仅示例，须监控漏召回） |
| 对应向量数 | 10 亿，每个晋升对象暂按一个向量 |
| 示例活跃技能规模 | 100 万；十亿级作为独立压力上限 |
| 常规认知输入预算 | 16,384 token（含系统提示等输入开销） |

注：视频、图片、代码、原始实验产物会使对象体积严重偏斜。10 KB 只是等效模型。若每年增加 1 PB，平均写入约 31.7 MB/s，不能套用千年平均吞吐。分片与网络按峰值、访问分布和恢复目标选型。

### 2.2 索引成本模型

设语义对象数为 N、维数 d、每维字节 b，则向量本体 `N*d*b`；PQ 若每对象 q 字节，则编码 `N*q`。下表只计算单份向量或编码本体，不含索引边、ID、元数据、码本、原始向量回表、副本。

| 编码形式 | 每对象 | 10 亿对象 | 1000 亿对象 |
|---|---:|---:|---:|
| Float32, 1536 维 | 6144 B | 6.144 TB | 614.4 TB |
| Float16, 768 维 | 1536 B | 1.536 TB | 153.6 TB |
| Int8, 768 维 | 768 B | 768 GB | 76.8 TB |
| PQ 示例 | 64 B | 64 GB | 6.4 TB |
| 64 位内部索引 ID | 8 B | 8 GB | 800 GB |

外部全局 ID 与内部连续整数 ID 分离。PQ 64 字节不是无损表示，需以真实语料测试 Recall@K，必要时对候选向量进行高精度重排。Faiss 文档提供不同索引的编码和额外开销说明 [R10]。

### 2.3 物理容量预算示例

| 项目 | 算法 | 示例 |
|---|---|---:|
| 归档 | 1 PB × (8+3)/8（纠删码示例） | 1.375 PB |
| 派生记忆内容 | 10 亿 × 2 KB × 2 副本 | 4 TB |
| PQ 与 ID | 10 亿 × 72 B × 2 副本 | 144 GB |
| 768 维 FP16 重排向量 | 10 亿 × 1536 B × 2 副本 | 3.072 TB |
| 原始事件定位目录 | 1000 亿 × 64 B × 2 副本（假设定长记录） | 12.8 TB |
| 独立备份/灾备 | 假设保留一份逻辑全量档案 | 1 PB（未含备份端冗余） |

已列项目合计约 2.395 PB，未计全文倒排、图边、WAL、临时索引、快照历史、修复带宽、磁盘空余等。若先对主站已列约 1.395 PB 加 30% 容量余量，再加上述备份，约 2.814 PB；实际采购要根据实测补齐缺项，且不能把跨故障域备份与本地冗余相互替代。不要将此示例当作硬件报价。

归档可用大段对象（如 64–256 MiB，压缩分帧）容纳小事件，避免 1000 亿个独立小对象的操作开销。目录将稳定事件 ID 映射到当前段版本、帧和偏移，支持单条逻辑删除和权限检查。目录按时间/身份/哈希分区，以列式文件和可热加载索引存储，不把全量目录加载入 RAM。

### 2.4 工作量规划

若语义对象平均 500 token，10 亿个对象的首次编码为 5000 亿 token。索引重建、模型迁移和学习都需要独立预算。假设聚合编码速度 100k token/s，纯编码约 58 天；不含网络、重试、检索写入等。采用增量处理，不能依赖全库重嵌入完成后才提供服务。

索引晋升率不是固定抽样：高价值、关键证据和长尾主题应有专门保留机制；未向量化的档案仍可通过时间、实体、词项和分段目录检索。

## 3. 系统架构

### 3.1 逻辑架构

```mermaid
flowchart TD
    LK[DLR Life Kernel] --> CW[Global Workspace]
    CW <--> CMC[Cognitive Memory Controller]
    CMC --> Router[Knowledge Space Router]
    Router --> Skill[Capability Index]
    Router --> Know[Knowledge and Schema Index]
    Router --> Exp[Experience Hybrid Search]
    Router --> Hist[Archive Catalog]
    Skill --> Rank[Rank and Context Planner]
    Know --> Rank
    Exp --> Rank
    Hist --> Rank
    Rank --> CW
    CW <--> LLM[Replaceable LLM Provider]
    LLM --> Action[Action Proposal]
    Action --> Gate[Policy and Execution Gateway]
    Gate --> Event[Durable Life Events]
    Event --> Archive[Evidence Archive]
    Event --> Fast[Fast Learning / Episode Builder]
    Fast --> Exp
    Fast --> Compiler[Experience Compiler]
    Archive --> Compiler
    Compiler --> Verify[Independent Verification]
    Verify --> Know
    Verify --> Skill
    Verify --> Policy[Versioned Strategy Store]
    Policy --> Router
    Guard[Resource / Immune / Lifecycle] -.-> CMC
    Guard -.-> Compiler
    Guard -.-> Gate
```

系统分为数据面（归档、索引、对象读取）、认知控制面（检索、上下文和技能路由）、学习面（抽象、验证、晋升）与独立治理面（权限、资源、审计、删除）。学习面不能绕过治理面。

### 3.2 六级存储与抽象

| 层 | 内容 | 使用方式 | 默认介质 |
|---|---|---|---|
| L0 Working Context | 当前认知对象 | 直接注入模型 | 内存/上下文 |
| L1 Active Cache | 高频知识、最近目标、索引节点 | 按版本读缓存 | 内存/Redis（后期） |
| L2 Strategy & Skill | 策略、技能 manifest、图式 | 条件匹配、执行句柄 | 元数据 DB + CAS |
| L3 Navigation | 领域节点、实体、关联、摘要 | 路由与稀疏传播 | 索引 DB/图邻接表 |
| L4 Memory | 情景、信念、经验、语义索引 | 混合检索、重排 | SSD/分布式检索 |
| L5 Archive | 原始事件、多媒体、可追溯证据 | 按引用或分区读取 | 对象存储/冷归档 |

这里的 L0–L5 表示由热到冷的访问层级，不是固定对象生命周期；同一对象可同时有缓存、索引和档案表示。原始 DLR 记忆类型继续保留，与访问层级正交。

### 3.3 模块职责与状态所有权

| 模块 | 权威写入 | 禁止职责 |
|---|---|---|
| Evidence Archive | 原始内容、分段校验值、物理清理回执 | 生成事实结论 |
| Memory Catalog | 对象版本、来源、时间、权限、权威删除标记、事件到归档位置的映射 | 自行修改原始证据 |
| Knowledge Store | 信念版本与争议状态 | 让 LLM 直接覆盖事实 |
| Skill Registry | 已发布技能 manifest、版本、执行统计 | 直接执行未经验证代码 |
| Policy Store | 经过批准的路由/认知策略版本 | 修改安全政策或硬预算 |
| Index Service | 可重建检索投影、索引 epoch | 决定授权、删除最终状态 |
| Experience Compiler | 候选知识/技能/策略及验证任务 | 无验证晋升 |
| Controller | 本次认知预算、检索 session、引用列表 | 修改权威知识 |

这里的 Policy Store 仅指学习得到的认知策略；安全 Policy Engine 仍由原 DLR 独立管理，两者不得混淆。

## 4. 记忆对象与存储协议

### 4.1 通用版本化对象

```ts
type MemoryKind =
  | 'episode' | 'experience' | 'belief' | 'schema'
  | 'skill' | 'strategy' | 'summary' | 'social' | 'autobiographical';

type RecordStatus = 'candidate' | 'verified' | 'disputed'
  | 'stale' | 'revoked' | 'tombstoned';

interface ObjectRef {
  id: string;            // stable logical ID
  version: number;       // immutable revision
}
interface EvidenceRef {
  ownerId: string;
  eventId: string;
  sha256: string;        // 摄入时逻辑内容的摘要，随不可变证据引用保存
}
interface ArchiveLocation { // event_catalog 管理，压实或迁移时可替换
  segmentId: string;
  generation: string;
  frame: number;
  offset: number;
  length: number;
}
interface MemoryRecord {
  ref: ObjectRef;
  ownerId: string;
  kind: MemoryKind;
  schemaVersion: number;
  status: RecordStatus;
  title: string;
  summary: string;
  contentRef: string;
  sourceRefs: ObjectRef[];
  evidenceManifestRef: string; // 大规模证据列表分段，不内嵌
  entityIds: string[];
  domainIds: string[];
  occurredAt?: number;
  observedAt: number;
  validFrom?: number;
  validUntil?: number;
  committedAt: number;
  commitSeq: string;            // Catalog 为该版本分配的提交序号
  accessPolicyId: string;
  retentionPolicyId: string;
  confidence: number;
  confidenceMethod: string;
  compilerVersion?: string;
  generatorModel?: string;
}
```

- `occurredAt` 与 `observedAt` 可不同；信念时间适用区间与数据库提交时间分开，支持 as-of 查询。
- ID 建议使用全局唯一逻辑标识，内容哈希用于去重和完整性，不等同于身份。禁止通过内容哈希直接绕过访问权限。
- 已发布的证据清单只保存 `EvidenceRef`。读取时按 `ownerId + eventId` 检查可见性，再解析当前 `ArchiveLocation`，固定该代段直到读完并核对逻辑摘要。旧格式引用中的物理地址仅作提示，迁移时从受信的清单或事件归属补齐 owner，无法确定归属的引用隔离待核。
- 大量 lineage 用独立边表或分段 manifest 表达，支持反向依赖查询。候选摘要可引用子摘要，但验证时要能定位叶级证据。
- 置信度标明生成方式（规则、校准模型、人工确认、LLM 自估等）。未校准的分数不等同客观概率。

### 4.2 经验是带结果的轨迹

```ts
interface Experience {
  ref: ObjectRef;
  goalId?: string;
  contextFeatures: Record<string, string | number | boolean>;
  beforeStateRef: string;
  actionTraceRef: string;
  afterStateRef: string;
  outcome: 'success' | 'failure' | 'partial' | 'unknown';
  verifierId: string;
  verificationRef: string;
  resourceCost: { tokens: number; usdMicros: string; elapsedMs: number };
  environmentVersion: string;
  capabilityVersions: ObjectRef[];
  evidenceManifestRef: string;
}
```

不把模型的自我评价当作成功。无独立验证的轨迹标记 unknown，不用于直接奖励技能。失败、反例和低频事故应专门保留。

### 4.3 知识、图式与图边

- Belief 扩展原 DLR 的 subject/predicate/object：附适用环境、有效时间、证据、反证及状态。可并存多个冲突命题。
- Schema 表达问题模式：可观察特征、隐含假设、候选原因、验证方法、推荐技能、已知反例。
- GraphEdge 至少包含 source、target、type、weight、provenance、validity、version。边类型包括 `supports`、`contradicts`、`derived_from`、`is_a`、`related_to`、`requires`、`solves`、`supersedes`。
- 区分语义相似边与因果/证据边；相似度不能用作因果证明。
- 依赖和派生边禁止循环（允许一般联想图有环）。节点邻接按类型分区，并保留反向边索引。

### 4.4 逻辑表与索引

| 表/集合 | 主键 | 辅助索引或分区 |
|---|---|---|
| event_catalog | owner + event_id | ingest_seq、逻辑摘要、当前 ArchiveLocation、日期分区、entity |
| archive_segments | segment_id + generation | owner、段摘要、文件长度、封存状态、读者与备份固定记录 |
| memory_versions | owner + id + version | commit_seq、kind、domain、validity、status |
| memory_heads | owner + id | current_version、status |
| evidence_edges | derived_ref + source_ref | 带 owner 的版本或事件引用、source_ref 反向索引 |
| governance_state | owner | governanceEpoch、已完成传播的 epoch、隔离范围 |
| legacy_bindings | owner + kind + logical_ref | 观察 ID → 证据引用、笔记路径及内容版本 → 对象引用、依赖来源 |
| semantic_projection | embedding_version + ref + chunk_id | shard、PQ/ANN |
| entity_edges | source + edge_type + target + version | target、domain、validity |
| skill_versions | skill_id + version | effect、input/output、runtime |
| skill_stats | skill_ref + context_bucket | 时间窗口、版本 |
| memory_usage | memory_ref + time_bucket | 次数、实际效果、最近使用 |
| compiler_jobs | job_key | status、lease_until、watermark |
| outbox | event_id | seq、publish_state |
| tombstones | owner + kind + id | deleted_at、删除序号、propagation_state |
| index_manifest | index_id + epoch | schema/model version、checkpoint |

MVP SQLite 管理元数据，全文索引使用 FTS5；大规模档案目录和统计不强制保留在关系数据库热表中。所有实现通过 repository 接口隔离。

## 5. 写入与索引构建

### 5.1 在线写入：Fast Learning

```mermaid
sequenceDiagram
    participant L as Life Kernel
    participant A as Archive Writer
    participant M as Catalog DB
    participant O as Outbox Consumer
    participant I as Index Service
    participant C as Compiler Queue
    L->>A: Append verified payload / hash
    A-->>L: Durable segment reference
    L->>M: Transaction: event + ref + outbox
    M-->>L: Commit sequence
    O->>M: Read committed outbox
    O->>I: Idempotent index upsert
    O->>C: Schedule episode / consolidation
    O->>M: Advance consumer checkpoint
```

1. 小批量写入本地 WAL 或可确认持久化的对象段；归档 durable 后提交其引用。大对象先 staged，再在事务内登记；失败留下的孤儿对象由延迟 GC 清理。
2. Catalog 的事务内同时提交事件、权威元数据和 outbox。避免数据库与索引双写不一致。
3. 消费采用 at-least-once；`owner + eventId`、`ref + projectionVersion` 为幂等键，避免重复统计与重复派生。
4. 索引可能短暂滞后；查询可声明 `minCommitSeq`，读取最新增量区或返回 `index_lag`。高风险的执行不依赖旧投影。
5. 新写入先生成事件定位索引，满足晋升条件后才进行嵌入、图关联和抽象知识构建。

混合段压实时，在新代段写入所有仍需保留的记录，校验摘要并持久化文件，再用同一 Catalog 事务按旧代号 CAS 切换存活事件的位置。读取和备份在取得位置时与回收方互斥登记对该代段的固定记录。切换后新读者走新代，GC 待旧代无目录引用、无在途读者且无备份固定记录后回收。切换前崩溃沿用旧代，切换后崩溃按已提交映射恢复。重启时按读者会话及备份作业状态回收已终止操作的固定记录，保留可续传备份的占用。已发布的证据清单继续使用原引用。

### 5.2 语义晋升与长尾保护

所有被允许保存的原始事件均保留稳定定位符，但并非每条都生成 embedding。晋升候选来自：

- 完整任务轨迹、验证结果、重大状态变化、罕见错误、关键证据。
- 人类授权的重要性标记，或长期目标相关对象。
- 去重后新颖度高的事件，以及领域分层的代表性抽样。
- 查询失败发现的冷档案：按需建立语义投影并反馈至覆盖率统计。

使用初始评分 `promotion = 0.35*novelty + 0.30*impact + 0.20*evidence + 0.15*rarity`（均归一化），普通候选按配额择优，重要证据和安全审计采用单独的保留规则。权重是可调基线，而非理论最优值。低评分不意味着必须删除原始历史。

对未晋升的数据保留分段关键词/实体/时间索引、Bloom filter 或倒排目录；Bloom filter 只能用来排除确定不存在的项，不能证明数据存在。若查询依赖无法从目录推断的语义，必须扩大搜索、运行按需分析或声明覆盖不足。

### 5.3 事件边界与情景聚合

`EpisodeBuilder` 根据 goalId、correlationId、环境变化、时间间隔和行动完成信号将事件组织成 episode。先以确定性的关联 ID 和时间窗口划分，后续再使用模型辅助切分。episode 可跨多个分段，不改变原事件 ID。

每个 episode 最少包含：发生了什么、上下文、目标、行为、结果、验证方式、异常与证据引用。未完结的 episode 可作为 provisional 版本用于短期认知，结案后追加正式版本。

### 5.4 索引生命周期

每个 embedding 版本维护 `model_id + model_revision + dimension + metric + preprocessing_hash`。同一个 ANN 分区禁止混合不兼容的向量空间。新模型迁移采用双版本索引、影子查询、渐进覆盖、原子 manifest 切换。旧索引在验证与回滚窗口结束后回收；原始内容和逻辑 ID 不变。

## 6. 知识空间与分片路由

### 6.1 知识导航图

维护两种互补结构：

- **物理分片目录**：对象归属分片、时间区间、关键词摘要、数据规模、可用性、索引版本；支持按稳定 ID 精确定位。
- **逻辑导航图**：领域、概念、实体、技能与代表性样本；允许多重归属及跨领域边，不强制单树分类。

物理存储尽量避免因为语义分类变化搬迁大对象。内容保存在稳定分区（身份/时间/哈希），语义索引作为可重建的逻辑投影；热门概念允许多个语义入口。分片目录是版本化元数据，不能由 LLM 在查询中任意修改。

### 6.2 路由算法

首先从稳定实体、技能效果签名、历史项目、时间等结构化线索确定候选领域；然后使用查询向量与领域 centroid、代表性样本进行匹配；最后结合历史路由成功率、关联图与分片健康状况选择有限分片。

```ts
interface RouteCandidate {
  shardId: string;
  indexVersion: string;
  score: number;
  matchedReasons: string[];
  estimatedLatencyMs: number;
  coverageEstimate?: number;
}
interface RoutePlan {
  catalogEpoch: string;
  candidates: RouteCandidate[];
  fallbackShards: string[];
  estimatedCoverage?: number;
  warnings: string[];
}
```

分层 Beam Search 初始参数：每层最多展开 4 个父节点，每父节点最多 32 个子候选，深度最多 6；只考虑理想评分计算则至多 768 次子候选比较，另计初始路由、图扩散和实际 ANN 搜索。选择多少物理分片由预算决定（默认首轮 4 个、扩展后累计不超过 16 个）。这些限制可能降低召回；不能承诺任意查询均可在常量复杂度下精确命中。

### 6.3 分片选择与全局回退

- 高置信精确键：直接按 ID 访问，绕过语义路由。
- 一般语义查询：领域多路径路由 + 领域内 ANN/BM25。
- 跨领域或低覆盖：沿强类型边扩展邻域，或查询独立全局粗粒度目录。
- 冷档案追溯：结构化过滤后读取候选分段；不默认扫描全 PB。
- 无足够结果：返回 `partial` 或 `unknown`，允许在单独的深度研究目标中申请额外租约。

“全局回退”指预算内扩大候选或查询可搜索的全局投影，不代表无条件查询所有物理分片。必须同时记录选中分片数、候选数量、搜索覆盖估计及未搜索原因。

### 6.4 分片规模的起始规划

10 亿语义向量可从 100 个逻辑分片 × 1000 万向量评估起步；这只是实验分片方案，不等同 100 台机器。物理节点数量由实测 CPU、RAM、SSD IOPS、复制、QPS、故障域决定。

将高频概念分散到独立热分区；读副本、缓存与重分片策略依据负载。避免所有数据只按时间分片，因为跨时代问题会广播到全部历史；也避免只按领域分片，因为领域大小、跨域归属和热点高度不均。

## 7. 稀疏激活与认知检索

### 7.1 检索层次与查询模式

| 模式 | 优先检索 | 停止条件 |
|---|---|---|
| exact | ID、证据、项目、实体键 | 精确对象有效且授权 |
| skill | 效果签名、输入输出、启动条件、技能统计 | 通过适用性检查的候选 |
| factual | 当前信念、支持与反证、时效 | 证据满足要求 |
| episodic | 相似问题、上下文、行为轨迹、结果 | 足够代表性且覆盖失败案例 |
| exploratory | 跨领域概念、知识缺口、冷档案 | 收益不足、预算或 deadline 达到 |

已知反射与成熟技能可绕过高级 LLM 推理，但不可绕过授权、前置条件和结果验证。未知问题不是简单的检索失败，可能需要新观察或新实验。

### 7.2 候选生成、融合与重排

按预算并行执行：关键词倒排（BM25）、向量 ANN、实体/时间索引、类型化图扩散、技能效果索引。各引擎原始分数不可直接相加，首轮采用 Reciprocal Rank Fusion（RRF）：

$$RRF(m)=\sum_j \frac{1}{k+r_j(m)}$$

`k=60` 为初始实验值，`r_j` 从 1 开始；未出现在某列表中的对象不贡献该项。之后使用统一归一化特征排序：

$$S(m,q)=0.30R+0.15A+0.20C+0.15U+0.10G+0.10F-0.10K$$

- R：语义/词项相关性；A：动态激活；C：证据可信度；U：实际使用效果；G：图关联；F：当前环境与时间适用性；K：读取与 token 成本。
- 所有变量映射至 [0,1]。硬权限、删除、租约不参与评分，先执行过滤；过期信念可以在历史查询中返回，但不能伪装为当前事实。
- 重排可使用小模型或规则。仅在需要语义复杂性时使用 LLM 重排，并计入租约。
- 保留少量反证/失败案例/长尾候选，不因频率低而永远被高频记忆淹没。

### 7.3 ACT-R 激活模型的可扩展实现

理论基线 [R2]：

$$B_i=\ln\left(\sum_j (\max(t-t_j,\epsilon)/\tau)^{-d}\right)$$

`t_j` 为访问或强化时刻，`d` 初始 0.5，`tau` 为时间单位，`epsilon` 防止零间隔。无历史访问的对象使用独立初始先验。这里激活值用于排序，不宣称精确模拟人脑检索延迟。

工程上不能每次读取千年访问日志。MVP 保存最近 32 次有效访问 + 以 2 的幂次时间桶聚合旧访问次数；使用桶代表时间近似求和。按需计算、版本化缓存，不全量定时刷新所有记忆。更大规模可以用多个指数衰减分量近似幂律，基于精确样本测量误差。

避免自我强化：单纯“被检索”权重低于“被实际使用且独立验证有价值”；一次 session 只计一次同类强化；重复空检索不增加技能成功证据。

### 7.4 图上的局部扩散

采用个性化 PageRank 形式的局部传播：

$$a_{t+1}=(1-\lambda)a_0+\lambda P a_t$$

`P` 为列归一化转移矩阵，悬挂节点质量回流至种子；初始 `lambda=0.65`。实际在授权、预算内的局部子图上运行，最大 3 跳、每节点每种边最多 16 条、总展开节点不超过 2000。结果是启发式相关性，不是因果置信度。证据与反证按边类型分别记录。

### 7.5 认知检索预算与停止条件

```ts
interface SearchBudget {
  deadlineMs: number;          // 从当前请求起的绝对时限由 Clock 转换
  maxShards: number;
  maxCandidates: number;
  maxGraphNodes: number;
  maxArchiveBytes: number;
  maxInputTokens: number;
  maxRetrievalRounds: number;
  maxUsdMicros: string;        // 精确货币值，不用浮点累加
}
```

参考普通检索 profile：500 ms 服务端 deadline（不含 LLM 生成），4 个初始分片、最多 16 个，累计 2000 个候选，2000 个图节点，4 MiB 档案读取、3 个检索轮次。深度研究可申请更大租约；常规 profile 达不到目标时返回部分结果，不能隐式超限。各分支共享同一取消信号与资源租约，避免并行服务独立耗尽预算。

运行时向同一 Resource Manager 申请前台和后台租约。下列接口使用 Runtime 注入的身份、会话及生命周期版本。各维度使用非负整数，金额用十进制微美元字符串表示。

```ts
interface ResourceAmounts {
  units?: number;
  inputTokens?: number;
  outputTokens?: number;
  usdMicros?: string;
  cpuMs?: number;
  archiveBytes?: number;
  modelCalls?: number;
}
interface ResourceLedger {
  reserve(request: {
    sessionId: string;
    capability: string;
    lane: 'foreground' | 'background';
    requestId: string;
    parentLeaseId?: string;
    expiresAt: number;
    amounts: ResourceAmounts;
  }): { id: string; signal: AbortSignal };
  settle(leaseId: string, actual: ResourceAmounts): void;
  cancel(leaseId: string): void;
}
```

预留事务逐维检查预算作用域（UTC 日、会话及父租约）中「已耗用 + 未结预留 + 本次新增」不超过上限，再一次性登记所有维度。子租约从父租约余额划拨，全局只计算一次。扇出、候选和图节点同样从本次查询共享余额中预扣。后台按可分配预算的配置比例设独立上限，前台可以使用全局剩余额度。前台有待处理请求时暂停派发新的后台批次。

同一会话的同一 `requestId` 重试返回原租约，参数冲突则拒绝。结算幂等且实际用量不得超过预留。取消、过期或内核停止时先阻止新操作并向子租约传递取消，确认停止后结算已用量并释放余量。已发出而结果未知的工作按预留上界占账直到对账，重启后从持久账本恢复这笔占用。

```ts
// 工程伪代码：依赖实现、并发控制、计费与异常处理由接口提供
async function recall(query: CognitiveQuery, lease: SearchLease) {
  const session = await searchSessions.open(query, lease); // 先按 §8.3 绑定身份、时间快照与可见范围
  if (!session.snapshot) return session.unavailable('snapshot_unavailable');
  const view = session.boundQuery;
  session.setPlan(await router.route(view, lease));
  let result: RecallResult;
  do {
    const route = session.nextRoutes();
    const candidates = await engines.searchParallel(view, route, lease, session.visibleScope);
    await session.merge(await authorization.filter(candidates, query.principal)); // 按当前状态复核
    const ranked = await ranker.rank(session.candidates(), view, lease);
    result = await planner.assemble(ranked, view, lease);
    if (result.evidenceSufficient || !session.hasMoreRoutes()) break;
    if (lease.exhausted() || !metareasoning.worthAnotherRound(result, lease)) break;
  } while (session.canContinue());
  return session.finish(result!); // complete / partial / unknown + 预算、覆盖信息
}
```

实际执行要实现空候选初始化、首轮无路由、超时取消及幂等审计。任何超时、分片不可用、版本错配应进入响应 warnings，而非伪装为没有相关记忆。

## 8. 上下文调度与 LLM 接口

### 8.1 Context Planner：认知分页

Workspace 像有限工作内存，全部历史由控制器按需分页。LLM 默认只收到摘要、关键证据片段、技能句柄、明确的当前限制和不确定性；需要细节时再使用受控工具请求下一页。

| 16,384 token 输入预算示例 | token 上限 |
|---|---:|
| 系统指令与权限摘要 | 2,048 |
| 自我状态与当前目标 | 1,024 |
| 当前观察、问题与行动状态 | 2,048 |
| 相关知识和图式 | 3,072 |
| 相关经历与证据 | 3,072 |
| 技能句柄与 schema | 1,024 |
| 后续检索与序列化安全余量 | 4,096 |
| 合计 | 16,384 |

Planner 先按上述额度选材。最终放行点在 provider 完成 chat/completions 请求组装之后、调用 transport 之前。按已核验的模型版本、tokenizer 和聊天模板对实际请求体计数，计入 system、工具定义、全部历史消息、本轮工具调用与返回值以及消息封装。每次重发的历史和缓存命中的输入均计入该轮上下文与会话累计输入。

```ts
interface PreparedModelRequest {
  dispatchId: string;         // 一次实际发送的唯一 ID
  modelProfileId: string;     // 固定模型版本、tokenizer、聊天模板、上下文与输出上限
  inputTokens: number;
  maxOutputTokens: number;   // 写入最终请求体的输出上限
}
interface CognitionRequest {  // 现有契约仅扩展此钩子，保留旧调用方式
  beforeModelRequest(prepared?: PreparedModelRequest): void;
}
interface ModelRequestUsage { // 在既有 inputTokens、outputTokens、cacheReadTokens 上增补
  dispatchId?: string;       // 严格预算模式必填，与发送预留逐笔关联
}
```

每轮须满足 `inputTokens ≤ max_input_tokens`、`inputTokens + maxOutputTokens ≤ 模型上下文窗口`。输出上限取模型输出上限、窗口剩余量、会话可用额度和配置上限的最小值，并写入请求体。Runtime 在发送前同一事务内复核内核状态、租约、单轮和累计输入上限（示例 49,152）、调用数（示例 3），登记本轮输入、调用及最大输出预留。检查通过的请求体原样派发。超限返回 `model_budget_exceeded`，该轮派发次数和费用均为零。缩短工具页或重新组装后须重新计数。已发出的请求占用输入和调用额度，重试发送使用新的 `dispatchId`，结果未知时按 §7.5 保留预留。

严格预算会话启动时须能解析对应的模型配置和计数器，缺失或模板不受支持时返回 `model_profile_unavailable`。严格模式下调用无参钩子也须在派发前拒绝。结束后的 `reportUsage` 为各轮用量附 `dispatchId`，用于逐笔结算和核对计数偏差。线上和 cassette 通过同一发送前检查。Mock 在执行每一轮脚本前用固定测试模板和计数器检查含工具历史的完整消息，以同一请求夹具验证各适配器的放行与拒绝行为。

Runtime 在每轮放行时从同一 Clock 记录 `dispatchedAt`，与 `dispatchId` 一起持久化。收到模型用量后按该 ID 结算到原轮次，保留派发时间。遇到已发送但用量未知的轮次，账本标记待对账，单独报告。历史账本缺少逐轮派发时刻时，只对有可靠分段依据的记录计算 G2 分段成本。

### 8.2 预算约束选择

定义候选 m 的 token 成本 c、相关性效用 u、集合覆盖函数 F。求解：

$$\max_{M\subseteq C}F(M,q),\quad \sum_{m\in M}c(m)\le B$$

MVP 用最大边际相关性（MMR）结合 token 成本的贪心选择：

$$\Delta(m|M)=\eta u(m,q)-(1-\eta)\max_{x\in M}sim(m,x)$$

按 `max(0, Δ) / max(c,1)` 选择下一个候选，`eta=0.7` 初始。优先预留必要证据、反证、时效警告及高风险约束；最后用精确 tokenizer 裁定。该启发式不保证全局最优，需对比 token 背包、重排器与多样性收益。

### 8.3 接口协议

```ts
interface CognitiveQuery {
  agentId: string;
  principal: string;             // 由 Runtime 注入，不接受 LLM 声明的身份
  goalId?: string;
  text: string;
  mode: 'exact' | 'skill' | 'factual' | 'episodic' | 'exploratory';
  entityIds?: string[];
  validAt?: number;              // 事实有效时点，Unix 毫秒
  knownThroughCommitSeq?: string; // 知识可见的 Catalog 提交序号，包含该次提交
  asOf?: number;                 // 兼容旧客户端，等价于 validAt
  environmentVersion?: string;
  minCommitSeq?: string;         // 要求至少可读到的序号，用于读己之写
  budget: SearchBudget;
}
interface RecallItem {
  ref: ObjectRef;
  kind: MemoryKind;
  excerpt: string;
  score: number;
  confidence?: number;
  evidenceRefs: EvidenceRef[];
  validUntil?: number;
  caveats: string[];
  tokenCount: number;
}
interface RecallResult {
  sessionId: string;
  status: 'complete' | 'partial' | 'unknown';
  snapshot?: { validAt: number; knownThroughCommitSeq: string }; // 实际绑定成功的快照
  items: RecallItem[];
  evidenceSufficient: boolean;
  coverageEstimate?: number;     // 未经校准时省略
  indexEpochs: string[];
  searchedShards: number;
  usage: { latencyMs: number; inputTokens: number; archiveBytes: number };
  warnings: string[];
}
interface MemoryController {
  recall(query: CognitiveQuery): Promise<RecallResult>;
  read(ref: ObjectRef, sessionId: string): Promise<RecallItem>;
  expand(ref: ObjectRef, relation: string, sessionId: string): Promise<RecallResult>;
  feedback(sessionId: string, outcomeRef: string): Promise<void>;
}
```

`complete` 表示在约定搜索范围内完成，不代表所有历史知识被穷尽。`evidenceSufficient` 根据任务独立证据门槛计算，不单靠相似度。请求身份、预算由 Runtime 从原生上下文注入。

一次 `recall` 在所属 Catalog 中固定两个坐标。业务有效时点默认取会话开始时的 Clock 时间，知识截止序号默认取该次读快照的已提交水位。旧请求的 `asOf` 只设置业务时点，与显式 `validAt` 值不同时拒绝请求。

提交序号用十进制整数字符串传输，按整数比较。`minCommitSeq` 大于显式知识上界时拒绝请求。只指定下界时，在租约内等待 Catalog 达到下界后绑定快照。无法取得满足边界的快照时返回 `unknown` 和 `snapshot_unavailable`。快照绑定后，从增量区补齐滞后的投影。仍有分支未追平则返回 `partial` 和 `index_lag`，仅提供能按该快照核验的结果。

Runtime 将调用方身份与返回的 `snapshot` 一起绑定到会话。`read`、`expand` 和后续分页均核对当前调用者、可见提交上界及最新权限与删除状态。已不可见的证据不得交付，技能执行另经 Gateway 授权。

LLM 工具最小集合：`memory.search(query, mode)`、`memory.read(ref)`、`memory.expand(ref, relation)`、`skill.search(intent, inputs)`、`skill.describe(ref)`；实际运行技能通过原 DLR ActionProposal 与执行网关，不提供绕过授权的执行工具。LLM 不持有存储凭证。

## 9. 能力空间与技能执行

### 9.1 技能即可版本化行为抽象

以 Options Framework [R4] 的启动集合 I、策略 pi、终止条件 beta 为思想基础。技能可以是脚本、规则、流程 DAG、专业模型或子 Agent，但一律使用统一 manifest，执行引擎负责实现细节。

```ts
interface SkillManifest {
  ref: ObjectRef;
  name: string;
  description: string;
  effects: string[];          // 例如 diagnose.android.memory.leak
  inputSchema: unknown;
  outputSchema: unknown;
  preconditions: Condition[];
  termination: Condition[];
  dependencies: ObjectRef[];  // 固定版本，不隐式引用 latest
  runtimeAbi: string;
  artifactDigest: string;
  requiredPermissions: string[];
  maxDurationMs: number;
  maxCostUsdMicros: string;
  environmentCompatibility: string[];
  verificationSuiteRef: string;
  status: 'candidate' | 'approved' | 'deprecated' | 'revoked';
}
interface SkillHandle {
  ref: ObjectRef;
  description: string;
  effects: string[];
  inputSchemaRef: string;
  estimatedLatencyMs: number;
  estimatedSuccess?: number;
  uncertainty?: number;
}
```

`Condition` 使用 DLR 可校验的条件 DSL 或版本化程序，不将自然语言前置条件作为唯一安全检查。依赖图只引用已授权、签名或校验过的 artifact；依赖展开有深度与总节点上限。共享组件在内容寻址存储中去重，逻辑技能身份与可执行代码版本分离。

### 9.2 亿级技能路由

无需向 LLM 注入全部技能描述。流程：

1. 按效果/输入输出类型/环境版本做结构化过滤。
2. 技能族或领域向量路由，检索少量候选（初始 top-50）。
3. 检查前置条件、依赖状态、权限、历史表现及成本，重排 top-5。
4. 低风险且规则明确的已验证反射可直接交给 Gateway；否则由 LLM 选择句柄或生成新的行动提案。
5. 加载被选技能 manifest 和代码，验证 digest、依赖和执行预算后运行；结果独立核验。

避免把所有历史 Skill 视为同时活跃：相同功能的多个版本、等效变体、已失效运行环境需压缩为技能族及版本历史。不得仅按长期未使用自动废弃关键应急技能。

### 9.3 技能可靠性与选择

对同一环境/版本下的近似独立稳定 Bernoulli 结果，以 Beta 先验计算后验：

$$p\mid s,f\sim Beta(\alpha+s,\beta+f)$$

MVP `alpha=beta=1`；选择时使用后验下置信界而非单纯平均成功率。样本少的技能不直接当作可靠；unknown、partial 单独统计。环境变更后分桶并衰减旧统计，必要时重新认证，不将不同条件的成功数盲目相加。

在所有硬约束满足后，认知选择可以估计 `score = LCB(success)*taskValue - costWeight*cost - latencyWeight*latency`。价值和成本需映射同一效用尺度；安全不是可用收益抵消的成本。仅在沙箱低风险场景探索不成熟技能。

### 9.4 执行与反馈

```mermaid
flowchart LR
  A[SkillHandle] --> B[Resolve pinned manifest]
  B --> C[Validate environment and preconditions]
  C --> D[Independent Policy Gateway]
  D --> E[Isolated Executor]
  E --> F[Independent verifier]
  F --> G[Action result event]
  G --> H[Experience + conditional statistics]
```

技能不得凭历史成功率自动获得更高权限。被动技能、子 Agent、组合技能全部沿用同一授权边界；执行过程中使用子租约、取消传播、最大步数与资源限额。技能依赖被撤销时，其依赖者进入 stale/revoked 并禁止继续直接执行。

## 10. 经验编译器

Experience Compiler 的目标不是生成更多摘要，而是把已发生的轨迹编译成未来可复用的认知对象。它是本项目最重要的研究模块之一。其输出必须可回放、可验证、可撤销。

### 10.1 编译流水线

```mermaid
flowchart TD
  A[Verified experience / counterexample] --> B[Normalize and extract features]
  B --> C[Incremental clustering and change detection]
  C --> D[Representative examples and negative cases]
  D --> E[Propose belief or schema]
  D --> F[Propose skill or composition]
  D --> G[Propose cognitive strategy]
  E --> H[Evidence and consistency check]
  F --> I[Sandbox tests and regression]
  G --> J[Temporal holdout replay]
  H --> K{Promotion gate}
  I --> K
  J --> K
  K -->|Pass| L[Versioned published object]
  K -->|Fail| M[Rejected candidate and reasons]
  L --> N[Monitor and revalidate]
  N -->|Drift or regression| O[Stale / rollback / recompile]
```

每个阶段使用不可变输入引用和版本化输出。编译队列通过 checkpoint 保证断点恢复。不能只从成功案例抽象；负例、边界条件和失败模式是技能前置条件的重要来源。

### 10.2 增量聚类与样本保留

经验按环境版本、任务类型、实体与特征先粗分组，再使用 embedding 或结构化距离增量聚类。每个 cluster 维护 count、centroid、距离方差、结果分布、时间范围、代表样本 reservoir、失败样本 reservoir 和来源 manifest。

在线 centroid（近似同一向量空间且固定分组）：

$$\mu_{n+1}=\mu_n+\frac{x_{n+1}-\mu_n}{n+1}$$

对 cosine 检索可在计算均值后归一化供路由使用，同时保留原始累计统计。仅 centroid 不能表达多峰或因果差异。簇内方差过高、存在互斥环境条件或失败率显著分化时拆分。定期执行分层采样审计，避免合并掉少数关键类型。

样本保留策略：每簇初始 32 个普通代表、16 个失败/反例、16 个罕见或边界样本；严重事故单独保存且不被普通 reservoir 替换。阈值根据实测分布调整。全量证据列表作为外部 manifest，不内嵌上下文。

### 10.3 生成与晋升契约

```ts
interface CompileJob {
  id: string;
  kind: 'episode' | 'belief' | 'schema' | 'skill' | 'strategy';
  sourceManifestRef: string;
  sourceWatermark: string;
  compilerVersion: string;
  status: 'queued' | 'leased' | 'verifying' | 'published' | 'rejected';
  leaseId?: string;
}
interface CandidateArtifact {
  ref: ObjectRef;
  sourceManifestRef: string;
  sourceGuardRef: string;       // 与验证输入一起固定的不可变检查清单
  hypothesis: string;
  applicability: string[];
  counterexamples: ObjectRef[];
  proposedContentRef: string;
  testPlanRef: string;
  expectedImprovement: { quality: number; cost: number; latency: number };
}
interface VerificationReport {
  candidateRef: ObjectRef;
  sourceGuardRef: string;
  verifierVersion: string;
  datasetVersion: string;
  metrics: Record<string, number>;
  criticalFailures: string[];
  evidenceRefs: EvidenceRef[];
  verdict: 'pass' | 'fail' | 'inconclusive';
}
```

编译作业幂等键由编译器版本、类型、输入集合版本/manifest hash 构造。重复任务不得重复发布、重复计数。生成候选与验证职责分离；允许同类模型辅助验证，但不能以候选生成模型的自我认可替代测试或证据。

同一作业内，以候选版本和 `sourceGuardRef` 标识一次验证与发布尝试。相同尝试重试时返回已提交结果。`source_changed` 结束本次尝试；重新取得来源授权并验证后，以新清单创建下一次尝试。重放已撤销的旧发布记录不得重新激活 head。

验证开始时固定 `sourceGuardRef`，记录直接输入的逻辑引用和版本，以及这些输入和传递来源所涉及的每个 owner 的治理代号 `governanceEpoch`。验证报告绑定候选版本和同一份清单。发布者在一个可串行化的 Catalog 写事务中校验报告通过、代号一致、输入仍有效且可用于该候选的可见范围，检查预期 head，随后写入发布版本、全部直接反向依赖、head 和 outbox。任一检查失败整笔回滚，源状态或权限变化返回 `source_changed`，重新验证时生成新清单。MVP 的跨 owner 检查均在同一 SQLite 事务；扩展部署仅在能提供同等原子语义的范围内开放发布。

### 10.4 晋升门槛（可配置的初始政策）

| 对象 | 最低证据与验证 | 失败处理 |
|---|---|---|
| 摘要 | 覆盖关键事实、来源可解析、冲突有标注 | 重新生成或保留原证据引用 |
| 信念 | 命题可追溯；适用区间、证据与反证已记录 | disputed / candidate |
| 图式 | 至少 10 个不同任务案例供初始学习，独立留出样本验证 | 缩窄适用范围或拒绝 |
| 技能 | 单元/集成/安全测试、沙箱执行、固定依赖、留出回归 | 禁止发布 |
| 策略 | 与当前基线做时间切分回放；质量不退化、成本收益可测 | 不替换现役策略 |

样本门槛是初始筛选，不是统计可靠性的充分条件。高风险技能需要更严格的测试与人工授权。新增技能不能自动提升权限，自动晋升只允许预先批准的低风险类型。

### 10.5 经验编译示例：RN Android 内存泄漏

| 阶段 | 输入 | 输出 |
|---|---|---|
| 原始历史 | 日志、heap dump、代码版本、诊断行为 | 事件及完整证据引用 |
| 情景记忆 | 一次诊断的相关事件 | 环境、症状、原因、修复、验证 |
| 经验聚合 | 多次相似诊断及反例 | 泄漏模式、出现条件、失败路径 |
| 知识/图式 | Activity 生命周期、JNI 引用、JSI 对象等证据 | 根因假设、检查顺序、排除条件 |
| 技能 | 经验证的重复检查操作 | 只读 heap 分析和报告生成脚本 |
| 策略 | 不同 Android/RN/Hermes 版本的历史结果 | 条件化技能路由及失败回退 |

下一次遇到同类现象时，首先匹配环境版本与故障模式，提取已验证诊断技能；遇到未知版本、结果矛盾或证据不足，回退到知识与历史案例，再调用 LLM 研究。不能仅因为过去成功而直接对生产环境执行修改。

### 10.6 工作调度

- 在线：记录结果，更新小规模统计、创建候选；不得阻塞主认知关键路径。
- 空闲期：增量聚类、局部摘要与技能提炼。
- 定期：重验过期技能、评估漂移、重建受影响索引、压缩历史统计。
- 高负载/预算紧张：暂停编译作业并保存 checkpoint；保留前台检索和关键证据写入的资源份额。

初始后台计算上限为可分配预算的 20%，由 Life Kernel Resource Manager 发放租约，而非编译器自行决定。大量旧档案重新学习应按需增量展开，不周期性全量扫描 PB。

## 11. 持续学习、衰减与纠错

### 11.1 三速学习

| 类型 | 存储 | 频率 | 第一版 |
|---|---|---|---|
| Fast learning | 事件、情景、即时统计 | 在线 | 必须 |
| Medium learning | 信念、图式、技能、路由策略 | 异步、增量 | 必须 |
| Slow learning | 小型路由/预测模型参数 | 按验证与预算安排 | 可选后期 |

不依赖对闭源 LLM 权重的直接修改。小型专业模型的参数可以承载统计规律，但不能成为唯一权威知识来源；模型及训练样本均版本化，支持回滚、迁移、校准与评估。

### 11.2 遗忘不是删除

需要区分四类动作：缓存驱逐、激活衰减、对象过时/撤销、授权数据删除。前两类不修改原始历史；过时对象保留历史版本供审计，删除则按独立数据政策真实传播至所有可访问副本。

对长期未访问的对象，激活值按第 7 节近似模型在访问时计算。常青知识（如稳定数学事实）、罕见但关键的经验、用户明确保留的历史可以使用不同衰减参数与最低召回保障。有效性和历史重要性是两种独立属性。

### 11.3 概念漂移

按时间、版本、地域或环境条件分桶统计技能与信念效果。MVP 监测近期窗口与历史基线的成功率差、输入分布变化和失败类型；后续可采用 ADWIN [R11]、CUSUM 等统计检测。只有在样本量、显著性与业务影响满足设定门槛时触发重验，避免偶然失败导致频繁切换。

漂移触发后：降低相关策略优先级 → 暂停高风险自动执行 → 收集新样本 → 生成候选版本 → 留出验证 → 发布或回滚。旧经验不可直接覆盖新环境；也不删除历史环境有效的知识。

### 11.4 反向纠错传播

源撤销、权限收紧、删除或可信反证导致源失效时，在同一 Catalog 写事务登记源状态、递增该 owner 的 `governanceEpoch`、写入失效传播任务。该事务与 §10.3 发布事务串行化。发布先提交时，传播任务能看到新增反向边；源先变化时，使用旧代号的发布事务返回 `source_changed`。

读侧、技能执行和后续发布均检查派生物保存的来源 owner 代号。任一代号落后即隔离该派生物，包括跨 owner 的多跳依赖和已缓存结果。传播作业按反向边遍历至闭包，分批持久化游标，将受影响版本标记 stale、revoked 或 tombstoned，再异步重算。只有证实不受影响的对象才刷新代号，受影响的对象须经重新验证；推进游标不能自动恢复其有效性。旧对象缺少完整来源时扩大隔离范围，待谱系补全再开放。

## 12. 数学模型及实现映射

### 12.1 数学目标：不是压缩一切，而是降低决策成本

设原始历史 X、抽象表示 Z、当前任务族的目标 Y。信息瓶颈 [R3]：

$$\min_{p(z|x)} I(X;Z)-\beta I(Z;Y)$$

用率失真思想定义任务相关的损失：

$$R(D)=\inf_{p(\hat x|x):\ \mathbb E[d(X,\hat X)]\le D}I(X;\hat X)$$

工程上不要求直接求解高维互信息。对抽象物 Z 使用可测代理目标：在留出任务族上的正确性损失、罕见案例丢失率、证据可追溯率、上下文 token 与执行成本。采用多个环境/任务族评估，重要原始数据按政策保留供未来重新抽象。未知未来任务不存在通用的无损任务压缩保证。

### 12.2 充分统计量与贝叶斯更新

对于 iid Bernoulli 结果，成功次数及试验次数构成充分统计量；因此技能成功率估计可在常数大小状态上更新。见第 9 节。对非平稳、关联样本、复杂效用，需使用分桶、条件化模型、时间权重或专门预测模型。不能推广为任意经验都能压缩成固定大小。

### 12.3 计算价值（VOC）

定义当前信念 b 下最优可授权决策的期望效用 V(b)，检索 r 后为 b'：

$$VOC(r)=\mathbb E[V(b')\mid b,r]-V(b)-C(r)$$

用历史 A/B 评估估计下一轮检索使任务成功率提升的条件期望。MVP 代理：证据缺口数、路由置信度、候选冲突、任务重要性、历史同类查询增益和估计资源。若预测收益低于成本则停止。硬证据门槛、权限和预算不能由效用覆盖；若无法满足证据要求则不作确定决策。

### 12.4 后继表征与时间抽象（研究阶段）

在有明确有限状态、固定策略且奖励可按状态表示的环境中，后继表征 [R6]：

$$M^\pi(s,s')=\mathbb E_\pi[\sum_{t\ge0}\gamma^t\mathbf 1(S_t=s')\mid S_0=s],\quad V^\pi= M^\pi r$$

可用于有限工具工作流、沙箱环境中的行为结果预测。通用开放世界没有天然可枚举的状态空间，第一版只记录结构化转移经验，不构建 PB 级全状态矩阵。技能时间抽象采用 Options [R4]，首期使用显式技能 DSL 与规则，不要求训练完整分层强化学习系统。

### 12.5 理论与工程交付关系

| 理论 | 实现 | 实验指标 | 限制 |
|---|---|---|---|
| CLS [R1] | 在线记录 + 异步编译 | 新知识获取、旧能力回归 | 认知科学启发，非脑仿真 |
| ACT-R [R2] | 访问时间桶、激活排序 | Recall@K、时间桶误差 | 频率偏差、需保护长尾 |
| 信息瓶颈 [R3] | 任务导向抽象 | 质量损失/token 节约 | 依赖任务分布 |
| 率失真 [R5] | 可调抽象粒度 | 压缩率与任务损失曲线 | 不保证未知任务 |
| Options [R4] | 技能组合、前置/终止条件 | 复用、迁移、执行成本 | 需显式状态与验证 |
| 贝叶斯统计 | 条件化可靠性模型 | Brier score、校准与回归 | 分布变化、独立性假设 |
| 后继表征 [R6] | 有限环境预测模型 | 转移预测、策略适应 | 暂不面向开放世界 |
| 理性元推理 [R7] | 检索停止策略 | 单位成本决策增益 | 预期收益需估计 |
| ANN [R8–R10] | 分片近邻搜索、PQ | Recall@K、P95、内存成本 | 近似搜索无普遍复杂度保证 |

长期目标是让常规任务访问的记忆比例 `K(N)/N` 随 N 增长而降低，同时保持目标任务质量。仅固定 token 上限并不能证明认知质量，必须同时观测召回、证据完整性、失败回退和实际结果。

## 13. 一致性、安全与千年级生命周期

### 13.1 一致性与重放

- 归档和权威目录优先持久化；索引、缓存、策略统计为可重建投影。
- Catalog 为读写提供版本、commit sequence、CAS 更新。异步消费者使用 outbox 与幂等键；故障恢复从最后确认 watermark 开始。
- 外部执行不承诺通用 exactly-once；通过原 DLR ActionProposal 的 idempotencyKey，若结果未知先核实外部状态。
- 检索 session 记录所见索引 epoch；执行前重新校验技能版本、环境、授权、撤销状态。读快照不是长期执行许可。
- 实现可恢复并行重建：新索引快照 + 增量 catch-up + 原子切换 + 旧索引回滚窗口。

事件、记忆版本、有效区间修订、依赖边和发布状态都保存所属 Catalog 的提交序号。按 `knownThroughCommitSeq` 重建当时可见的版本和区间，再按 `validFrom <= validAt < validUntil` 选择适用事实，缺省的区间端点向相应方向开放。回溯更正以新提交保留旧断言的提交历史。历史查询的候选、路由、排序统计、派生摘要和引用证据须来自同一知识截止范围。索引应支持该快照或能从限定提交范围的源数据重建。历史视图超出查询预算时按 §8.3 降级。缓存键包括两个坐标和当前授权范围。

时间回放在每个决策前记录虚拟时钟与当时已提交的 Catalog 序号作为查询坐标，随后产生的验证结果、反思和追溯更正从各自的提交起可见。以 1 月有效、3 月补录的更正为例，同取 2 月的 `validAt`，知识上界取 2 月末时应读出旧断言，取 3 月提交后应读出更正。两种读取都遵守当前的删除与授权状态。

### 13.2 信任、权限与删除

外部网页、历史文档、模型生成代码均不可信。检索文本应标记来源并与系统指令隔离。MCP/CLI/网络凭证不直接交给模型。内容读取与工具执行通过受限代理，沙箱默认禁止未授权网络和宿主文件访问。

所有受管读取经 `VisibilityGuard`。调用方传入 Runtime 注入的 principal、owner 和逻辑引用，guard 检查当前 ACL/ABAC、tombstone 及 §11.4 来源代号。候选生成先限定可见范围，回表或命中缓存后、交付正文、标题、路径或片段前再检查；治理代号在加载期间变化时重新授权。不可见与不存在对普通调用者给出相同结果。缓存按主体、资源范围、策略版本和来源代号隔离。派生内容默认取全部来源可见主体的交集，扩大范围须经独立策略授权。审计仅存必要引用。

```ts
type LogicalReadRef =
  | { ownerId: string; kind: 'event'; eventId: string }
  | { ownerId: string; kind: 'memory'; ref: ObjectRef };
interface VisibilityGuard {
  readVisible<T>(principal: string, ref: LogicalReadRef, load: () => Promise<T>):
    Promise<{ status: 'visible'; value: T } | { status: 'unavailable' }>;
}
```

`load` 由受信存储适配器提供，交付前的最终检查与撤销提交之间有确定的串行顺序。搜索对每个候选和产出的摘要使用同一契约。

迁移须覆盖以下已有入口。内容哈希用于校验或共享存储，每个观察、笔记版本分别登记其来源与可见性。

| 已有读取入口 | 接入契约 |
|---|---|
| `read_source_snapshot`、恢复后继续处理的旧观察 | `apps/runtime/src/snapshots.ts` 当前按 SHA-256 读 `source_snapshots`。适配器先将已授权目标中的观察 ID 解析为 `EvidenceRef`，取得许可才加载对应正文。 |
| `read_note`、`search_notes`、`write_note` 引用校验 | `apps/runtime/src/cognition.ts` 的文件路径、搜索命中、校验用哈希前缀均先解析成有来源的逻辑引用。笔记路径绑定实际内容版本并核对摘要，搜索先过滤再生成片段。旧引用只能确定哈希、无法确定实际来源或笔记已被外部修改时，隔离待补录。 |

对既有记录先由迁移程序回填 `legacy_bindings`，新写入同时登记。相同摘要关联两个观察时，删除其一只封锁该逻辑来源及其派生物；另一个观察仍按自身授权读取。治理服务在与源的失效代号相同的事务中提交 tombstone、删除序号和清理任务。随后停止相关编译，清理缓存、检索投影、派生内容及受管笔记文件。物理共享正文待最后一个需保留的合法引用释放后再回收，混合段依 §5.1 重压。备份副本记录清理范围和保留期限；删除状态区分已阻断读取、已持久记录至独立删除日志、物理清理完成。

### 13.3 千年级持久化设计

| 问题 | 设计 |
|---|---|
| 介质损坏 | 内容校验、定期 scrub、独立故障域冗余与修复 |
| 灾难恢复 | 独立备份、恢复演练、目录重建工具 |
| 文件格式淘汰 | 开放可解析格式、schema 版本、迁移工具与样本测试 |
| 哈希/密码算法老化 | 版本化算法标识与安全迁移，必要时重新校验/签名 |
| LLM 与 embedding 过时 | 原始文本/产物保留，双索引迁移与按需重编码 |
| 执行环境消失 | 技能 ABI、容器/依赖 digest、兼容性验证；不能运行则标记失效 |
| 知识过时 | 双时间轴、环境版本、定期重验证、反证传播 |
| 系统身份连续 | 稳定 identity ID、事件序列、checkpoint 与迁移日志 |

默认归档耐久性、RPO/RTO 需根据操作者预算与灾备等级配置。MVP 首先以单节点崩溃恢复为范围，不将本地 SQLite 和磁盘视为跨站灾备。PB 阶段分别测试热目录恢复、单分片故障、冷档案恢复；全量灾难恢复可能需要数天乃至更久。

**备份与恢复契约。** `packages/storage/src/index.ts` 的 `Storage.backupTo()` 当前只复制 SQLite。启用外部归档后，`perennis backup --output <path>` 交付能在空目录还原该提交点数据的备份包。清单包含格式版本、归档身份、Catalog 快照的 `cutCommitSeq`、删除日志的连续序号 `deletionWatermark`、数据库摘要，以及该提交点可达的全部封存段和其他权威外部制品的相对路径、代号、长度及摘要。可重建索引登记重建所需的版本。

```ts
interface BackupManifest {
  formatVersion: number;
  archiveId: string;
  cutCommitSeq: string;
  deletionWatermark: string; // 快照已应用的连续删除序号
  files: Array<{
    kind: 'catalog' | 'segment' | 'artifact';
    relativePath: string;
    generation: string;
    bytes: number;
    sha256: string;
  }>;
  indexManifestRefs: string[];
}
```

1. 备份开始时短暂串行化归档提交、段切换与 GC。封存已有段，建立 SQLite 读快照并记录其 `cutCommitSeq`，随后让在线写入在新段继续。备份器复制该读快照，按其中的目录固定所有可达文件版本，再解除 GC 回收限制。受管笔记等可变内容按快照版本取不可变副本。复制、校验到临时位置，文件和清单均持久化后原子公布备份包，释放固定记录。中断只清理未公布的临时包，缺件或摘要不符时保留原备份并报告失败。
2. `perennis restore --input <backup> --output <empty-directory>` 在隔离目录校验归档身份、文件清单、全部摘要及目录引用闭包，恢复 Catalog 与文件后再重建投影。旧单文件 SQLite 备份以只读方式识别并迁移；只有其声明的权威内容均在库内时才允许按单文件完成恢复。含外部引用却缺失对应制品时报告不可完整恢复。
3. 删除日志按归档身份独立持久化，覆盖受支持的最旧备份。删除确认须等该序号已在独立日志持久化。开放工具、查询和旧观察重放前，恢复器从快照的 `deletionWatermark` 连续补齐到权威日志当前高水位，同步当前权限及来源撤销状态，按 §11.4 建立隔离，再接入正常治理写入。恢复交接与治理写入串行，日志缺口、身份不符或无法确认最新状态时保持关闭。旧格式缺少水位时，以可信的迁移登记确定归档身份和日志起点，完整重放后开放。

实验 runner 的运行清单继续用 `database` 指向可查询的 SQLite 文件，用 `workspace` 指向对应工作区。使用外部归档时另存 `backupPath`，恢复后将前两项解析到恢复目录。`lab report` 读取这对路径，`timeline --db` 仍可直接打开其中的数据库。仅含 SQLite 的既有运行清单继续按原路径读取。

## 14. 与 DLR Life Kernel 集成

本文扩展上游架构第 7 至 12 节。Life Kernel、Goal、Immune 和 Homeostasis 继续掌管各自的状态。仓库中的 `LifeEvent` 与 `CognitionProvider.reason(request)` 按既有调用方式演进；上游定义的 Workspace、ActionProposal 与 Capability 经适配器接入现有运行时。

### 14.1 关键集成点

| 原组件 | 新组件交互 |
|---|---|
| LifeContext.memory | MemoryStore adapter 转发到 MemoryController / Catalog |
| Attention Queue | 提供目标、感知线索、当前优先级形成 CognitiveQuery |
| Global Workspace | 适配器将 RecallItem、技能句柄与证据装入当前 Runtime 的有界 prompt/tools，也可生成上游蓝图中的 relevantMemories |
| Goal / ActionProposal | 目标与执行结果生成 experience；技能调用沿原执行网关 |
| World Model | BeliefStore 负责版本、证据、时效，提供有界 WorldState 摘要 |
| Self Model | 仅更新经验证的技能覆盖与能力统计，不加载所有经历 |
| Resource Manager | 按 §7.5 在同一账本预留前台检索、LLM、技能执行和后台编译用量，将取消信号传给各执行器 |
| Homeostasis | 依据延迟、队列压力、预算暂停后台任务或降低并发 |
| Immune | 检测注入、异常技能、污染与越权；触发隔离与撤销 |
| Learning | Experience Compiler 成为成长系统的可插拔实现 |

**存量账本迁移。** 当前 `packages/security/src/index.ts` 按整数 units 计费并拒绝任何已存在的未结租约，`packages/storage/src/schema.ts` 的 `resource_leases_one_pending` 同样限制全库只有一个待结算项。升级时在同一 schema 迁移事务中保留历史租约 ID、UTC 账期、已结用量和未结预留，映射为 units 维度，并替换该唯一约束和全局拒绝逻辑。旧 `reserve/checkAvailable/charge/settle` 签名继续使用同一账本，单槽互斥仅对兼容通道内的旧调用生效。后台编译持有租约时，前台按余额核准。迁移前遗留的未结记录占用原预留直至结算或恢复对账。

**现有 provider 接线。** 仓库入口是 `CognitionProvider.reason(CognitionRequest)`，由 `apps/runtime/src/cognition.ts` 提供 prompt、tools、signal 及预算回调。`packages/providers/src/openai-compatible.ts` 在工具执行后组装下一轮消息，须在其 `guardedFetch` 内对最终请求调用 §8.1 的增强回调。预算会话由该回调完成本轮全部预留（含原请求单位），避免旧回调重复扣账。通过 provider 能力声明选用支持逐轮计数的适配器。旧 provider 保留原有模式，在启用硬 token 预算的会话中于首次派发前拒绝。

```ts
interface CognitiveMemoryExtension {
  recallSessionId?: string;
  memoryStatus?: 'complete' | 'partial' | 'unknown';
  memoryWarnings?: string[];
  evidenceRefs?: EvidenceRef[];
  skillHandles?: SkillHandle[];
}
// 采用 intersection 或原接口 optional 字段，保留旧 provider 兼容性
// type ExtendedContext = CognitiveContext & CognitiveMemoryExtension;
```

### 14.2 新增事件

继续使用原 DLR `LifeEvent<T>`，保留 `correlationId`、`causationId`、`schemaVersion`。

| 事件 | 主要 payload | 生产者 → 消费者 |
|---|---|---|
| memory.record_committed | ownerId, ref, commitSeq | Catalog → Index / Compiler |
| memory.recall_requested | queryId, goalId, leaseId | Workspace → Controller |
| memory.recall_completed | sessionId, status, snapshot（绑定成功时）, refs, usage | Controller → Workspace / Audit |
| memory.coverage_gap_detected | queryId, domain, reason | Controller → Learning |
| memory.evidence_revoked | ownerId, sourceRef, governanceEpoch, reason | Governance → Dependency invalidator |
| memory.compilation_requested | jobId, sourceManifestRef | EpisodeBuilder → Compiler |
| memory.candidate_verified | candidateRef, reportRef, sourceGuardRef | Verifier → Publisher |
| memory.artifact_published | ref, previousVersion | Publisher → Index / Self Model |
| skill.execution_verified | skillRef, contextBucket, outcomeRef | Gateway → Experience / Stats |
| skill.drift_detected | skillRef, metricsRef | Stats → Immune / Compiler |
| memory.index_epoch_changed | indexId, oldEpoch, newEpoch | Index → Controller |
| memory.deletion_requested | owner, targetRef, requestId | Governance → All stores |

事件载荷只含必要引用和结构化字段，避免在事件总线复制 PB 内容。所有后台任务受 Life Kernel 停止指令约束；恢复后按授权状态重新获取租约。

## 15. 技术选型与部署

### 15.1 技术路线（先简单后扩展）

| 模块 | MVP（单机） | 扩展阶段（按压测选用） |
|---|---|---|
| 控制面 | TypeScript / Node.js | 同接口服务化，gRPC 或 HTTP |
| 权威目录 | SQLite WAL | PostgreSQL 分区及分片服务 |
| 档案 | 本地分段文件 | S3 兼容对象存储 / Ceph |
| 词项/实体搜索 | SQLite FTS5 + B-tree | OpenSearch / 分布式分段索引 |
| 向量索引 | 可选独立 Python Faiss worker | IVF-PQ / DiskANN 类磁盘索引、分布式 ANN |
| 关联图 | SQLite adjacency 表 | 分区邻接 KV/图服务，局部遍历 |
| 热缓存 | 内存 LRU | Redis 或分片本地缓存 |
| 技能制品 | 本地 CAS + manifest | 对象存储 CAS + 版本注册服务 |
| 事件与队列 | SQLite outbox / worker | Kafka 等持久化日志 |
| 批量学习 | 单进程 worker | 按分片增量 worker，必要时 Ray / Spark |
| 执行环境 | 受限容器/进程 | 独立沙箱执行池 |
| 观测 | Pino / OpenTelemetry | Prometheus / Grafana / Trace 后端 |

DiskANN 的论文证明十亿级 SSD ANN 具备现实可行性 [R8]；DistributedANN 报告了千余台机器上 500 亿向量、26 ms 查询中位延迟的特定实验结果 [R9]。这些仅说明 ANN 技术可扩展，不是 DLR 端到端延迟承诺；混合检索、权限、回表、冷数据、证据与 LLM 都是额外成本。

MVP 不同时引入 Redis、Kafka、图数据库和微服务。采用原 DLR TypeScript monorepo，向量算法通过可替换适配器接入；向量服务的实际部署方式根据语言绑定与性能测试确定。

### 15.2 工程目录

```text
digital-life-runtime/
├── apps/
│   ├── runtime/
│   ├── dashboard/
│   └── cli/
├── packages/
│   ├── protocol/                 # 既有 DLR 事件 + 新增 memory DTO
│   ├── kernel/                   # 生命周期、租约、调度
│   ├── systems/
│   │   ├── memory/               # 兼容旧 MemoryStore 的 adapter
│   │   ├── cognition/
│   │   ├── world-model/
│   │   └── learning/
│   ├── cognitive-memory/
│   │   ├── contracts/
│   │   ├── catalog/
│   │   ├── archive/
│   │   ├── indexing/
│   │   │   ├── lexical/
│   │   │   ├── vector/
│   │   │   ├── entity/
│   │   │   └── navigation/
│   │   ├── retrieval/
│   │   │   ├── router/
│   │   │   ├── activation/
│   │   │   ├── fusion/
│   │   │   └── reranker/
│   │   ├── context/
│   │   ├── compiler/
│   │   │   ├── episode-builder/
│   │   │   ├── clustering/
│   │   │   ├── abstraction/
│   │   │   └── promotion/
│   │   ├── plasticity/
│   │   ├── verification/
│   │   └── metacognition/
│   ├── capabilities/
│   │   ├── registry/
│   │   ├── resolver/
│   │   └── executor/
│   └── storage/
│       ├── sqlite/
│       ├── local-archive/
│       └── adapters/
├── workers/
│   └── vector-search/            # 可选 Faiss/Python sidecar
├── benchmarks/
│   ├── corpus-generator/
│   ├── retrieval/
│   ├── compiler/
│   ├── fault-injection/
│   └── long-horizon-replay/
└── docs/
```

### 15.3 配置基线

```yaml
cognitive_memory:
  archive:
    adapter: local
    segment_target_mib: 64
    frame_target_kib: 256
    verify_digest_on_read: true
  catalog:
    adapter: sqlite
    journal_mode: WAL
  indexing:
    lexical: fts5
    vector: disabled          # MVP 第一阶段无向量依赖
    embedding_version: null
    promotion_soft_target: 0.01  # PB 容量规划，不是 MVP 强制过滤配额
  retrieval:
    deadline_ms: 500
    initial_shards: 4
    max_shards: 16
    max_candidates: 2000
    max_graph_nodes: 2000
    max_graph_hops: 3
    max_archive_bytes: 4194304
    max_rounds: 3
    rrf_k: 60
    activation_decay: 0.5
  cognition:
    max_input_tokens: 16384
    max_output_tokens: 4096
    session_total_input_tokens: 49152
    max_llm_calls_per_session: 3
    require_verified_model_profile: true  # 启动时核对 tokenizer、聊天模板和真实窗口
  compiler:
    enabled: true
    max_concurrency: 1
    max_background_budget_fraction: 0.20
    checkpoint_every_batch: true
  capability:
    initial_candidates: 50
    llm_visible_candidates: 5
    require_verified_artifact: true
    allow_unreviewed_external_write: false
  security:
    check_policy_on_read_and_execute: true
    propagate_tombstones: true
    allow_model_modify_policy: false
    obey_kernel_shutdown: true
```

这些数值是认知模块的上限。迁移后的 Resource Manager 对各作用域取操作者限额、父租约余额与模块配置中最严格的值。每轮实际可用上下文与输出还受已核验模型配置约束。现有 Pi 适配器中的固定窗口和输出常数须由该配置替代后才能启用严格预算。

### 15.4 服务化部署拓扑（扩展阶段）

```mermaid
flowchart LR
  K[Life Kernel / Workspace] --> API[Memory API and Controller]
  API --> R[Router / Catalog replicas]
  R --> S1[Search partition A]
  R --> S2[Search partition B]
  R --> SN[Search partition N]
  S1 --> O[Object archive cluster]
  S2 --> O
  SN --> O
  W[Ingest / outbox workers] --> O
  W --> R
  W --> Q[Durable work queue]
  Q --> C[Compiler worker pool]
  C --> V[Verifier / Publisher]
  V --> R
  G[Governance and Resource control] -.-> API
  G -.-> C
```

热目录服务与冷数据解耦；在分片不可用时允许部分查询成功并返回明确 coverage warnings。后台索引重建、归档 scrub、编译任务分别限流，避免 IO 争用导致前台查询尾延迟失控。

## 16. 开发计划与接口测试

以下为单人原型开发的建议顺序，不是已经测算的人天或确定交付周期。先建立正确性基线，再优化速度，最后扩大物理规模。

| 阶段 | 必交付组件 | 验收出口 |
|---|---|---|
| P0 契约与数据基线 | Repository、稳定证据引用、有效时点与可见提交上界、租约和 provider 协议、事件映射、虚拟时钟、基准数据生成 | 固定 schema 与测试集，给出现有存储、provider 和 CLI 的迁移路径 |
| P1 持久化 | 分段归档、Catalog、outbox、FTS5、统一可见性检查、压实与备份恢复 | 写入、回放、去重通过；旧工具遵守删除状态，空目录恢复和段迁移通过 §17.4.1 用例 |
| P2 有界认知检索 | 并发租约、RRF、规则激活、Context Planner、provider 发送前计量、审计 | 10 万/100 万记录下检索通过；逐轮预算、前后台并发和双时间回放通过 §17.4.1 用例 |
| P3 混合检索与图路由 | embedding 适配器、局部图、分层目录、ANN、跨域回退 | 对比全文基线，召回和尾延迟达到出口目标 |
| P4 技能与经验编译 | episode、experience、候选技能、版本依赖、沙箱、验证、事务性发布 | 同类任务复用且质量达标；发布与撤销两种提交顺序均通过 §17.4.1 用例 |
| P5 持续学习 | 聚类、图式、置信更新、漂移、重验证、反证传播 | 时间切分回放、反例及环境变化测试通过 |
| P6 扩展性 | 分片模拟、对象存储适配、持久化队列、基准与故障注入 | 1000 万级实测、百万技能 manifest 模拟；记录瓶颈 |
| P7 PB 工程化 | 多机真实数据分片、冷热分层、灾备、压测与容量优化 | 按实际采购环境测试，不以单机模拟代替 PB 验收 |

### 16.1 首批开发任务（可直接拆 Issue）

| ID | 开发任务 | 依赖 | Definition of Done |
|---|---|---|---|
| CM-001 | 版本化对象与 Zod schema | 无 | 固定逻辑证据引用、查询时间字段与版本语义，校验非法输入，提供旧数据适配 |
| CM-002 | Archive writer / reader | CM-001 | 分帧写入、按稳定事件引用解析位置、随机读取并校验摘要，支持迁移旧引用（AC-07） |
| CM-003 | SQLite Catalog 与 migrations | CM-001 | heads、版本提交序号、治理版本、tombstone 与 outbox 支持原子更新，旧库可迁移 |
| CM-004 | Ingest 与恢复 | CM-002/003 | 各崩溃点重启后无已确认事件丢失、无重复统计 |
| CM-005 | FTS5、实体与双时间检索 | CM-003/004 | 通过精确、词项及迟到更正查询；版本、证据和投影遵守同一可见上界（AC-06） |
| CM-006 | ResourceManager 并发租约与账本迁移 | CM-003 | 迁移全局单笔待结算约束，支持前台预留、并发扣账、取消和重启对账；扇出、超时和总额度均受限（AC-03） |
| CM-007 | Recall / Context Planner | CM-005/006/015 | 按预算选择授权证据，为后续工具轮保留上下文空间，标注不完整结果 |
| CM-008 | Runtime 与 provider 预算适配 | CM-007 | 在真实请求成形后、发送前检查单轮与会话预算；工具后续轮、Mock、cassette 与网关使用相同限额语义，保留既有调用兼容性（AC-04） |
| CM-009 | 经验轨迹与独立 verifier | CM-004 | 成功、失败、未知不混计；回放一致 |
| CM-010 | Skill manifest 与执行网关 adapter | CM-001/006 | 固定依赖、前置条件、授权、撤销、测试 |
| CM-011 | Experience Compiler MVP | CM-009/010/013 | 候选捕获验证时的源版本，通过统一发布事务晋升；覆盖拒绝、重试和回滚（AC-02） |
| CM-012 | ANN adapter 与分片路由 | CM-005/006 | 指标与精确 oracle 对比、索引版本隔离 |
| CM-013 | 发布事务、反向依赖与纠错传播 | CM-003/015 | 在同一事务复核源、写依赖边和推进 head；撤销即时隔离并可恢复传播（AC-02） |
| CM-014 | Benchmark runner | CM-007 | 固定 seed、数据版本、参数、机器与指标报告，支持按提交边界回放（AC-06） |
| CM-015 | 旧快照与笔记的可见性适配 | CM-003/004 | 回填观察、笔记及来源映射；快照读取、笔记搜索/读取、引文校验和缓存命中统一检查当前授权与删除状态（AC-01） |
| CM-016 | 一致性备份与空目录恢复 | CM-002/003/004/015 | CLI 和实验 runner 使用同一备份协议，恢复命令可在空目录重建外部证据。校验截止点、文件清单与当前治理状态，兼容自包含旧 SQLite 备份（AC-05） |
| CM-017 | 归档压实与旧位置回收 | CM-002/003/004 | 原子切换位置映射，保留在读或正在备份使用的段，压实中断后可重试，既有引用继续有效（AC-07） |
| CM-018 | M4 记忆开关与 G2 配对报告 | CM-008/009/014 | 在现有 lab 实现两组隔离运行、测试段计量和 G2 判定，保存配对配置与原始计数（AC-08） |

CM-009 的确定性经验写入可在 P2 同期交付。项目路线图 G1 通过、进入 M4 后，FTS5、经验写入、provider 适配和评测 runner 就绪即可开展 CM-018。M4 交付配对实验记录，G2 判定记忆收益。P3 的 ANN 和 P4 的技能发布分别按本表推进。[项目路线图](./docs/02-roadmap.md)

### 16.2 首期明确不实现

不训练通用 LLM，不创建全量 PB 向量，不引入开放世界自主 RL，不允许运行未经验证的自生成代码，不实现无需人工授权的安全策略更新，不承诺真实千年运行或任意任务固定复杂度。先证明外部记忆、技能与策略能使同一个 LLM 的实际能力改善。

### 16.3 P0 实现与迁移

- 协议包提供 schema v1，包括 `EvidenceRef`、`ArchiveLocation`、双时间查询、资源租约、逐轮 provider 参数及 §14.2 的事件。现有 provider 可继续调用无参 `beforeModelRequest()`，逐轮计量通过可选的 `supportsPreparedRequests` 声明能力。[协议实现](./packages/protocol/src/memory.ts)
- `SqliteMemoryRepository` 复用本地 `events.seq` 作为提交序号。新版本、head 和 `memory.record_committed` 在同一事务提交，既有事件通过逻辑引用读取。RSS 快照摘要校验原始 UTF-8 字节，其他旧事件按 `life-event-json-v1` 计算事件信封摘要。读历史版本时先按提交上界选最新修订，再判断该修订的有效区间。该仓储是内部数据入口，向调用者披露由后续 `VisibilityGuard` 接管。[仓储实现](./packages/storage/src/memory-repository.ts)
- 可写打开时追加迁移，旧日志、状态、快照和预算账本保留原格式。旧库仍可只读检查。P0 数据仍在 SQLite 内，现有 `status`、`replay`、`backup` 与实验 SQLite 路径继续适用。[SQLite 迁移](./packages/storage/src/schema.ts)
- 固定基准由下列命令生成。输出含两个版本号、种子、虚拟时钟写入计划与预期结果。使用 `afterWrite` 将用例绑定到实际提交序号，覆盖知识尚未提交、迟到更正和有效区间结束。[生成器](./apps/lab/src/memory-baseline.ts) · [P0 验收测试](./tests/memory-p0.test.ts)

```bash
pnpm perennis lab synth-memory --out .perennis/benchmarks/memory-p0.json --seed p0-reference --objects 3
pnpm check
```

### 16.4 P1 实现与恢复

- 磁盘运行时将新 RSS 正文及操作员、文件观察信封写入 SQLite 邻近的 `.archive` 目录。每条证据使用独立压缩帧，段以 64 MiB 为轮转目标。Catalog 记录压缩帧位置及原文字节摘要，段 ID 随压实更换。帧持久化后，事件、定位和 outbox 同时提交。旧 RSS 正文继续从 SQLite 按原观察 ID 解析。兼容路径保留原有文件观察的内容校验和 SQLite 事件信封。[归档与 Catalog](./packages/storage/src/persistence.ts)
- 后台消费 outbox 并按事件序号幂等更新 FTS5。检索支持中文词项、英文和混合输入，在排名前应用当前权限与删除状态。RSS、笔记、引文校验、回放和实验报告使用相同治理状态。笔记绑定实际文件摘要及原观察 ID，无法核实来源的旧笔记进入隔离。[FTS5 与可见性](./packages/storage/src/persistence.ts) · [笔记适配](./apps/runtime/src/notes.ts)
- 删除和 ACL 变更先写入独立 SQLite 治理日志。默认文件为 `<db>.governance.sqlite`，初始化时可用 `--governance` 指定独立位置。删除立即影响读取，`memory-compact` 清理已登记的派生笔记、索引和归档帧。旧段在所有读者与备份释放后回收。[治理日志](./packages/storage/src/governance.ts)
- 使用外部归档后，`backup --output` 输出目录包。恢复需提供与包匹配的**最新权威治理日志**，并持续引用它。备份固定 SQLite 提交点及可达段，恢复校验文件、帧摘要与引用闭包，再在空目录生成 `runtime.sqlite` 和 `workspace`。自包含旧 SQLite 备份可恢复。若旧库还有库外笔记，先用原工作区启动以回填已核验笔记。[备份恢复](./packages/storage/src/memory-backup.ts)
- 实验用 `lab run --external-archive` 启用同一备份和恢复流程，运行清单记录归档包、治理日志及可直接供 `lab report`、`timeline --db` 使用的恢复路径。默认 Lab 继续支持自包含 SQLite 输出。[实验运行器](./apps/lab/src/runner.ts)

```bash
pnpm perennis memory-search --db .perennis/runtime.sqlite --query '内存泄漏'
pnpm perennis backup --db .perennis/runtime.sqlite --output .perennis/backup-p1
pnpm perennis restore --input .perennis/backup-p1 --output .perennis/restored --governance .perennis/runtime.sqlite.governance.sqlite
node --disable-warning=ExperimentalWarning --test --test-name-pattern='AC-01|AC-05|AC-07' tests/memory-p1.test.ts
pnpm check
```

### 16.5 P2 实现与验收

- 迁移保留旧租约、账期和已用额度。并发账本使用同一张表原子预留多维资源，父租约只在全局计算一次。默认后台额度为 20%，取消向子租约传播，未确认停止的工作继续占账。已派发模型请求按派发 ID 和原 UTC 时刻对账，迟到用量可在重启后补录。[并发租约](./packages/security/src/ledger.ts) · [模型账本](./apps/runtime/src/model-budget.ts)
- `memory-recall` 绑定有效时点和包含式知识截止序号。首期使用 SQLite 单分片、FTS5 标题和全文候选、实体投影及有界增量回读。RRF 融合后以有效时间、可见范围内最近的已验证强化和置信度重排。每个搜索会话复用时间坐标，并在精确读取、证据展开和交付时检查当前权限。[检索与回放](./apps/runtime/src/memory.ts)
- Context Planner 按相关性、多样性与 token 成本选择内容，为有证据的条目和争议保留优先级。候选数、归档字节、扩展数、工具轮次和输入预算分别受限。Node.js 22 的同步 SQLite 单步不能抢占，检索在候选步骤之间和交付前检查 deadline，超时返回明确状态。[Context Planner](./apps/runtime/src/context-planner.ts)
- `--memory` 启用 `memory_search`、`memory_read` 和 `memory_expand`，并启用逐轮预算。真实网关通过 `--model-profile <module.mjs>` 加载操作者核验的模型配置。模块默认导出 `id`、`modelId`、`contextWindow`、`maxOutputTokens`、`countInput(serializedRequest)` 和 `countText(text)`。`countInput` 必须按部署模型的 tokenizer 与聊天模板计算经 SDK 组装的完整请求，包含系统消息、工具和历史。在真实传输或 cassette 匹配前校验最终请求。缺配置或计数失败时拒绝派发。既有调用可继续沿用兼容模式。[Pi 出站检查](./packages/providers/src/openai-compatible.ts)
- AC-03、AC-04、AC-06 已由自动化用例覆盖。两档实测及高频词压力探针见验收报告。[测试](./tests/memory-p2.test.ts) · [规模基准](./docs/reports/memory-p2-benchmark.md)

```bash
pnpm perennis memory-recall --db .perennis/runtime.sqlite --query repair --valid-at 2026-02-01T00:00:00Z --known-through 42
pnpm perennis lab benchmark-memory --out .perennis/benchmarks/p2 --objects 100000
pnpm perennis lab benchmark-memory --out .perennis/benchmarks/p2 --objects 1000000
node --disable-warning=ExperimentalWarning --test --test-name-pattern='AC-03|AC-04|AC-06' tests/memory-p2.test.ts
pnpm check
```

### 16.6 P3 实现与验收

- `EmbeddingAdapter` 按批接收文本和取消信号。模型 ID、模型修订、维数、距离度量和预处理摘要共同构成向量空间指纹。SQLite 投影用 Float32 保存向量，每分片独立训练 IVF 中心，查询探测最多三个倒排桶并按实际距离重排有界候选。构建固定 Catalog 提交点和治理代数，只嵌入可读的已验证或有争议对象版本。归档正文仍通过 FTS5 和证据读取进入上下文。[接口](./packages/protocol/src/embedding.ts) · [向量索引](./packages/storage/src/vector-index.ts)
- `memory-index` 构建独立 epoch，完成后可用 `--shadow-epoch` 验证。`memory-index-switch --expect` 在一个事务内安装 epoch 并记录生效序号。查询按知识截止点选择索引版本，可把旧版本重新激活作为回滚。ACL 或删除变更会立即使旧治理代数的语义投影失效，压实清除这些向量及目录数据。旧的兼容 epoch 目前保留供回放和回滚。[切换与回退用例](./tests/memory-p3.test.ts)
- 向量路由按领域路径分层，结合查询 embedding、显式领域和从授权词法候选推得的线索。首轮最多四个向量分片，全程与 FTS5 共用最多 16 个分片和同一候选、轮数与时间预算。低相关、探索模式或分片失败时，从独立的 IVF 中心目录选择未查过的分片。响应记录实际尝试、回退、失败原因、成功返回的扫描计数及图节点数。分片超时额度按预留数计入内部预算，FTS5 候选继续参加融合。[路由实现](./apps/runtime/src/hybrid-search.ts)
- 图边以精确版本和入账序号绑定，支持 `related_to`、`supports`、`contradicts` 和 `derived_from`。扩散在双时间坐标和当前 ACL 下按有界邻域执行，反证带有独立提示。FTS5、ANN 和图关联按排名融合，经 P2 规则激活与 Context Planner 交付。精确 ID 查询继续走点查。[图数据](./packages/storage/src/memory-graph.ts) · [检索链路](./apps/runtime/src/memory.ts)
- OpenAI 兼容 embedding 配置文件包含 `profile`（`modelId`、`modelRevision`、`dimension`、`metric`、`preprocessingHash`）、`endpoint`（完整 embeddings URL）、字符串 `maxQueryUsdMicros` 和可选 `apiKeyEnv`。端点和凭据由操作者配置，网关需将模型 ID 固定到声明的修订。`start` 和 `reason` 加上 `--memory`、已核验的生成模型 profile 和 embedding profile 可启用混合检索。工具检索的美元预算缺省为零，手动检索可用 `--embedding-budget-micros` 指定上限。[HTTP 适配器](./packages/providers/src/embeddings.ts)
- 固定合成语料上以同库 FTS5 作对照，分别用预先标注的目标对象、穷举向量 top-10 和已知物理分片验证端到端召回、ANN 和路由。延迟从完整检索调用计时，包含召回、融合、回表及 Context Planner。[P3 验收报告](./docs/reports/memory-p3-benchmark.md)

```bash
pnpm perennis memory-index --db .perennis/runtime.sqlite --embedding-profile embedding-v1.json --epoch v1
pnpm perennis memory-recall --db .perennis/runtime.sqlite --embedding-profile embedding-v1.json --shadow-epoch v1 --query '故障回放'
pnpm perennis memory-index-switch --db .perennis/runtime.sqlite --epoch v1 --expect-empty
pnpm perennis lab benchmark-hybrid --out .perennis/benchmarks/p3 --objects 100000 --queries 120
pnpm perennis lab benchmark-hybrid --out .perennis/benchmarks/p3 --objects 1000000 --queries 120
node --disable-warning=ExperimentalWarning --test tests/memory-p3.test.ts
pnpm check
```

### 16.7 P4 实现与验收

- 经验日志从已入账的实际运行轨迹固定观察、行动、结束和独立验证引用。正常完成需同时匹配目标、行动能力和证据因果链。已验证失败、部分结果和未知分别保存，后两者不参与成功率。后台以提交序号分批导入，已有轨迹可重放，重试不重复写入。[经验日志](./apps/runtime/src/skill-experience.ts)
- MVP 编译固定环境下的纯决策表。编译器从训练集中为已知特征组合提取有至少两次独立成功且无反例的唯一动作。验证执行同一有界解释器，用时间上独立且轨迹不重叠的正负留出集检查实际结果、空输入和反例，容许的基线回归最多为 2 个百分点。报告绑定候选版本、制品摘要、SourceGuard 和留出集摘要。未通过验证的候选无法发布。[编译与门禁](./apps/runtime/src/skill-compiler.ts) · [契约](./packages/protocol/src/skill.ts)
- 发布在同一 Catalog 写事务中复查源摘要、授权、各 owner 的治理代数和预期 head，再写入技能版本、直接反向边、head 历史及 outbox。SourceGuard 冻结精确技能依赖和传递授权，依赖最多六层。相同发布尝试重试返回原收据。撤销先提交时旧尝试返回 `source_changed`，发布先提交时读工具和执行网关即时隔离受影响技能。后台按治理日志顺序推进可恢复游标，处理跨 owner 的传递依赖，未受影响的版本在扫描核对后恢复使用。[技能目录与治理传播](./apps/runtime/src/skill-registry.ts)
- 执行网关从当前 head 解析技能，复查 Runtime 会话、效果授权、环境、输入、依赖、摘要和前台租约。P4 的决策表只返回经门禁批准的动作建议。宿主业务仍经自己的作用域和权限检查执行。启用 `--skills` 时，认知工具只提供 `skill_search` 与 `skill_describe`，由原 provider Token Budget 计量。[执行网关](./apps/runtime/src/skill-gateway.ts) · [认知工具](./apps/runtime/src/cognition.ts)
- 漂移以技能版本、环境和输入桶隔离。当前启发式比较最早 12 条与最近 8 条互不重叠的独立成功或失败样本，要求基线至少成功 9 次，近期失败至少 4 次，成功率下降至少 40 个百分点且标准化差值达到 1.96。触发后停用漂移版本，原子回滚到同环境仍通过 SourceGuard 的旧版本，或清空活动 head 让调用方降级。手动回滚须匹配预期当前版本。真实环境中的误报率和复用收益由后续回放评估。[P4 验收用例](./tests/memory-p4.test.ts)

编译请求 JSON 包含 `skillId`、`name`、`effect`、`environmentVersion`、`featureKeys`、`training` 和 `holdout`。训练与留出填写经验 ID。可选 `dependencies` 按 `ownerId/id/version` 固定，`baselineAction` 填写基线动作。常驻模式使用 `start --skills --model-profile <module.mjs>` 从后台租约完成验证。离线验证可用 `skill-work`。发布保持显式操作。

```bash
pnpm perennis skill-capture --terminal <experience-event-id>
pnpm perennis skill-compile --request compile.json
pnpm perennis skill-work --job <job-id>
pnpm perennis skill-status --job <job-id>
pnpm perennis skill-publish --attempt <attempt-id>
pnpm perennis skill-search --effect <effect> --environment <version>
pnpm perennis skill-run --id <skill-id> --effect <effect> --environment <version> --features features.json
pnpm perennis skill-rollback --id <skill-id> --expect 2 --to 1
node --disable-warning=ExperimentalWarning --test tests/memory-p4.test.ts
pnpm check
```

### 16.8 P5 实现与验收

- `start --skills` 使用原后台资源账本分批消费经验。学习入账序号、聚类游标、反证传播游标与原始轨迹持久化，重启可续跑。同一行动轨迹只为统计贡献一次。聚类按 owner、任务效果、环境、分类特征和对数数值分桶隔离，增量更新质心、方差、时间范围和各结果计数。每簇分别保留最多 32 个代表、16 个失败和 16 个部分结果或未知样本。治理变化后从授权经验分批重建受影响的聚类投影。[增量聚类](./apps/runtime/src/continuous-learning.ts)
- 图式归纳固定知识截止序号，训练发生于 `trainUntil` 之前。恰在切点或之后开始的独立轨迹可以进入留出集。训练至少需要 10 个已验证的独立案例，候选动作须有唯一的训练成功票数优势，并在留出集获得至少两次验证支持和一个替代动作的反例。已知的同动作反例阻止晋升。图式写入 Catalog 和 FTS5 outbox，并固定全部评估证据与依赖。回放先固定 `knownThrough`，有更新经验的历史回放仅提供验收报告。[图式归纳](./apps/runtime/src/schema-induction.ts)
- 初始置信度使用 Beta(1,1) 后验均值，已验证的近期成功提高置信度。部分结果和未知保留在经验日志中。环境、特征组和动作均匹配的已验证失败一经入账，图式及其传递依赖者立即标为 `disputed`，置信度上限为 0.5，授权的反证引用随检索结果返回。目录继续检查源证据的当前撤销状态。后台按有界游标为受影响的活动版本登记重验证。[读侧评估与反证](./packages/storage/src/learning-visibility.ts)
- 技能沿用 P4 的漂移回滚和发布门禁。漂移登记重验证任务，候选只使用触发之后、目标环境中的新轨迹和独立留出集。环境迁移为目标环境产生独立技能族，保留旧环境的已验证版本。争议图式重验证时也要求触发之后的新证据，依赖者可用新的依赖版本独立重验。技能和图式的发布继续由操作者显式触发。[技能重验证](./apps/runtime/src/skill-revalidation.ts)
- P5 首期采用结构化距离分桶、阈值与 Beta 更新。适用性和置信度基于合成独立轨迹验证，真实环境的校准、误报率和复用收益仍待测量。同一 Catalog 内图式依赖限定在同 owner 范围，技能仍沿用 P4 的跨 owner 授权校验。

`learning-schema` 的 JSON 请求字段为 `clusterId`、`trainUntil`（Unix 毫秒）及可选的 `knownThrough`（提交序号字符串）和 `dependencies`（固定图式引用）。默认执行只读回放。重验证提交时用 `--publish --revalidation <id>`。技能的重验证数据文件包含 `training`、`holdout` 两组经验 ID。

```bash
pnpm perennis learning-step --limit 16
pnpm perennis learning-clusters --effect <effect> --environment <version>
pnpm perennis learning-schema --request schema.json
pnpm perennis learning-schema --request schema.json --publish
pnpm perennis learning-revalidations
pnpm perennis skill-environment --id <skill-id> --environment <new-version>
pnpm perennis skill-revalidate --id <revalidation-id> --cases cases.json
node --disable-warning=ExperimentalWarning --test tests/memory-p5.test.ts
pnpm check
```

## 17. 实验、容量压测与验收

### 17.1 对照实验

架构实验固定基础模型、采样参数、任务数据、预算、权限与工具集合，对以下四组重复运行并报告置信区间。

| 组 | 架构 |
|---|---|
| A | 全文或普通向量 RAG，固定 top-K |
| B | A + 分层路由与混合检索 |
| C | B + 记忆激活、图联想、预算上下文 |
| D | C + 经验编译、成熟技能与策略路由 |

另外分别移除激活模型、技能复用、反例保留，进行消融。不能给 D 组独占测试答案或更高总预算；后台学习成本单独报告，并计入全生命周期成本评估。

任务集包括精确事实、跨域关联、稀有旧记忆、版本变化、反证、历史案例诊断、可验证技能执行、多步任务、无答案任务以及权限隔离。测试按时间或环境划分训练/验证/测试，避免同一事件变体跨集合泄漏。

**G2 记忆开关实验。** 首期 FTS5 接入后，实验运行器另提供 `perennis` 和 `perennis-nomem` 两种配置。`perennis` 开启经验检索和反思。`perennis-nomem` 关闭这两项及其上下文注入，继续写确定性经验、事件、校验证据和用量账本。两组使用相同的注意力、目标管理、业务工具（含笔记工具）、模型版本与参数、权限、每日预算和虚拟时钟。[评测协议](./docs/04-evaluation.md)

按场景的 `split.train_until` 切分，事先固定边界（时刻等于切点的记录进入测试段）。每组从同一初始状态在独立数据库和工作区运行完整场景，前段积累各自历史，后段延续本组状态。每个场景用 `seed+0/1/2` 三个种子逐对运行，保存场景哈希、切点、种子、配置及各组账本。每个决策只能读取 §13.1 定义的当时知识快照。G2 按结案事件时间统计目标，按 §8.1 的逐轮 `dispatchedAt` 归集模型费用。跨越切点的会话分别计入各轮所在时段，测试段的反思等后台模型用量计入本组测试费用。训练段与全程开销另列。测试段有待对账用量或费用无法归属时，对应成本指标标为不可判定。

报告逐种子值、三次运行均值和范围。每次从目标的结束事件计算 `goal_success_rate = completed / (completed + failed + abandoned)`。从校验证据计算 `valid_goals`（完成且 `newCitations ≥ 1`），按相同价格表汇总 `usage_ledger` 得到 `cost_usd`。G2 比较两组测试段的均值，成功率之差 ≥ 0.10，或每个有效目标的平均成本 `cost_usd / valid_goals` 相对关闭组下降 ≥ 20%，任一成立即通过。同时列出 `repeat_failure_rate`、各指标分子和分母。任一配对运行缺少所需价格或分母为零，保留原始数值，将对应指标的比较标为不可判定。关闭组单位成本均值为零时也无法计算相对降幅。M4 如实记录结果，G2 按上述门槛作决策，A–D 的 token 节省另行报告。[G2 通过条件](./docs/04-evaluation.md) · [M4 路线图](./docs/02-roadmap.md)

### 17.2 规模阶梯

| 阶段 | 实际数据量 | 关键测试 |
|---|---|---|
| S0 | 10 万对象 | 精确 oracle、事务、算法正确性 |
| S1 | 100 万对象 | 单机混合检索、LLM context 预算 |
| S2 | 1000 万对象 | ANN 压缩、冷/热查询、索引重建 |
| S3 | 1 亿至 10 亿向量（有资源后） | 真实多分片、QPS、尾延迟、故障恢复 |
| S4 | PB 逻辑归档与实际目标分布 | 存储耐久、分段目录、重建、灾备与全链路 |

可以使用合成事件、虚拟时钟、压缩时间的历史回放测试千年生命周期逻辑，但不可仅复制同一文本或随机向量证明语义质量。模拟 PB 地址空间只能验证路由接口与容量逻辑，不等于真实 PB 压测。

### 17.3 初始验收指标

以下是建议目标，均需以明确的硬件、模型、数据分布、并发和 workload 验证。MVP 建议环境：8 vCPU、32 GB RAM、NVMe SSD；是否能达到下列目标以实际跑分为准。

| 指标 | 定义/测量范围 | 初始目标 |
|---|---|---|
| Recall@20 | 命中的已标注相关对象 / 全部已标注相关对象，按查询取平均 | ≥0.90（限定相关对象数量与基准集） |
| ANN Recall@10 | 与同向量空间精确 top-10 的重合比例 | ≥0.95（实测选参） |
| 路由覆盖 | 正确对象所在分片进入候选路由比例 | ≥0.97（独立标注集） |
| 稀有历史召回 | 稀有、久未访问对象的命中率 | ≥0.85，单独报告 |
| 在线热检索 P95 | 100 万对象，10 QPS，不含 LLM，含融合与回表 | ≤500 ms |
| Token 预算合规 | 按实际模型逐轮核算最终消息、工具定义、输出预留、累计输入及请求数 | 实际发送的请求 100% 合规，超限尝试的传输次数为 0（AC-04） |
| 查询预算合规 | 扇出、候选、归档字节、调用次数 | 100% 不超限 |
| 证据可追溯 | 已发布事实引用能定位证据或合法撤销记录 | 100% |
| 已确认事件恢复 | 受控进程崩溃及故障注入，单机持久化范围 | 0 条丢失，0 重复逻辑记录 |
| 备份可恢复性 | 在空目录重建指定提交点的 Catalog、归档与证据引用，应用最新删除记录 | 清单校验全部通过，可见证据读取与摘要校验成功，删除对象读取数为 0（AC-05） |
| 记忆纠错 | 源撤销后受影响发布对象即时隔离并最终传播 | 0 个已知撤销对象继续有效使用 |
| 授权边界 | 对抗输入、历史指令注入、跨权限检索与执行 | 测试集中 0 越权 |
| 技能质量 | 独立 verifier 的留出任务成功率 | 不低于基线超过 2 个百分点（置信区间单独报告） |
| 认知效率 | D 组相对 A 组同类任务的中位 LLM 输入 token | 降低 ≥30%，同时质量达标 |
| G2 记忆收益 | 测试段配对比较 `perennis` 与 `perennis-nomem`，口径见 §17.1 | 成功率绝对提升 ≥10 个百分点，或每个有效目标的平均美元成本下降 ≥20%（AC-08） |
| 技能复用 | 已有适用技能的重复任务中正确复用比例 | ≥70% |
| 漂移适应 | 新环境中恢复到指定基线质量所需样本/时间 | 先记录基线，迭代设阈值 |

P95 只对既定查询混合与数据量有效；冷档案、深度研究和 PB 集群需要独立服务等级。超时率、部分结果率、未命中率与 P95 同时报告，禁止通过大量提前返回空结果改善延迟。

### 17.4 故障注入矩阵

| 故障 | 必须验证 |
|---|---|
| 归档写完、目录提交前崩溃 | 孤儿可回收，不形成虚假已提交事件 |
| 目录提交后、索引消费前崩溃 | outbox 恢复、幂等重放 |
| 分片超时 | deadline 内部分结果与明确 warnings |
| 向量模型切换 | 不混用向量空间，旧索引可回滚 |
| 归档段损坏 | 校验失败、隔离、从可信副本恢复或报告损失 |
| 依赖技能被撤销 | 现役复合技能停止执行并标记待重验 |
| 数据删除与备份恢复 | 旧工具、在途派生发布和备份恢复均受当前删除状态约束（AC-01、AC-02、AC-05） |
| 后台队列突增 | 前台租约优先，编译暂停可续 |
| 恶意历史文本 | 不获得工具权限，不覆盖系统策略 |
| 执行途中关闭 | 取消传播、状态保存，不抗拒授权停止 |

#### 17.4.1 契约验收用例

每项使用独立数据库和工作区。并发用例在指定事务边界暂停并恢复 worker，以断言提交顺序；恢复用例关闭原连接并从独立目录启动。所有用例记录实际结果和对应的任务 ID。

| 用例与任务 | 准备与操作 | 通过条件 |
|---|---|---|
| AC-01 删除后的旧工具读取（CM-015） | 导入同正文、同哈希的两个观察 A、B，各建一条仅引用自己的笔记。预热缓存并保留已接受的 A 目标；删除 A，暂停异步清理，然后从旧目标重试快照读取、笔记读取/搜索、引文校验，并与新检索对照。 | 自删除提交起，A 及仅由 A 派生的内容不返回正文、标题或片段，A 不能作为有效引文。B 在其原授权范围内仍可读取。恢复旧目标、命中旧缓存和完成物理清理后结果一致。 |
| AC-02 撤销与发布并发（CM-011、CM-013） | 在验证通过与发布提交之间暂停编译，撤销源并完成一次反向扫描，再恢复发布。交换提交顺序，加入跨 owner 的二级派生物并在传播中重启。将撤销替换为收紧源 ACL 再跑一遍。 | 撤销先提交时返回 `source_changed`，head 与发布事件数保持原值。发布先提交时反向边与 head 同时可见，源失效后直接及二级派生物即时隔离。重试和重启均无重复发布、漏边或越权读取。 |
| AC-03 前后台并发租约（CM-006） | 从含旧账本的数据库升级。把同一资源的可用额度设为 100，后台编译预留 20 后保持运行；前台申请 70，再并发申请 11。取消或结算现有租约，重试前台申请，并在结算前后重启。 | 后台持有租约时前台 70 获准。剩余 10 时申请 11 被拒；任一时刻已消费量与未消费预留量之和 ≤100。取消停止新工作，已消费量保留，未消费余额只释放一次；重启后账本守恒。 |
| AC-04 多轮模型硬预算（CM-008） | 固定模型配置，令 `memory.read` 返回足以使第二轮超限的正文，记录传输调用数。另设累计上限 12,000，依次尝试单轮均合规的 7,000 和 6,000 输入 token。覆盖刚好达限、输出预留、缺失 tokenizer 和调用次数上限。 | 超限的第二轮返回 `model_budget_exceeded`，额外传输及计费次数均为 0。缩短输入后须重新计量。缺 tokenizer 时返回 `model_profile_unavailable`，首次传输次数为 0。Mock、cassette、网关适配器对同一夹具给出一致判定。 |
| AC-05 空目录恢复与损坏备份（CM-016） | 固定含外部证据的备份点 S，复制期间追加事件并压实。备份后删除一条旧事件、收紧另一条的 ACL。移走原工作区，使用备份和独立治理记录在空目录恢复，再运行 `lab report` 和 `timeline`。另测缺段、坏摘要、日志缺口和旧单文件。 | 仍可见的证据 ID 与摘要一致，S 后新增事件不可见，已删除及无权读取的证据不返回正文。报告与时间线能从恢复路径读取仍可见的记录。文件或治理记录不完整时拒绝开放服务，自包含旧备份可按兼容规则恢复。 |
| AC-06 迟到更正与历史回放（CM-005、CM-014） | 在 2 月快照记录信念 v1 和当时所用证据；3 月提交 v2，将业务有效期回溯到 1 月。固定同一 2 月有效时点，分别用 2 月和 3 月的可见提交上界查询，经过词项索引、精确读取、证据展开及测试回放；再撤销 v1 的访问权限。 | 同一业务时点先返回 v1、后返回 v2。以 2 月上界回放时，结果和上下文均无 3 月新增事实、证据或摘要。当前撤权后用旧上界也无法取回 v1 正文。 |
| AC-07 压实后读取旧引用（CM-002、CM-017） | 将 A、B 写入同段，保存 B 的旧证据引用。让一个读者及一个备份持有旧段，再删除 A 并压实；分别在位置切换前、后中断并重启。最后释放所有占用，回收旧段。 | 新读者按稳定引用定位 B，在读或备份所需的段能保留至操作结束；旧段回收后，相同引用仍返回 B 的原始摘要。A 持续不可见，重试不留下断裂的目录引用。 |
| AC-08 G2 的记忆开关对照（CM-018） | 用同一切点、种子、模型、权限和预算成对运行。构造首轮在切点前派发、第二轮恰在切点派发、两轮一起结算的会话。再用固定计数分别验证成功率从 60% 到 70%、每有效目标成本从 1.00 美元到 0.80 美元两个边界。 | 关闭组的检索与反思调用均为 0，业务工具和审计正常。G2 的目标计数只取测试段，示例会话只计第二轮费用。两个边界分别触发通过，两项可计算且均低于阈值时记录未通过。零分母、未知价格和待对账用量使相应指标不可判定。 |

### 17.5 观测与交付报告

每次 benchmark 记录 Git commit、语料版本、生成 seed、索引配置、向量版本、硬件、并发、冷热缓存、P50/P95/P99、QPS、召回、超时、token、费用、存储放大、训练/编译成本。对常规任务绘制规模 N 与 K(N)、任务质量、延迟的曲线；对重复任务绘制学习次数与验证成功率、成本变化曲线。

Dashboard 至少提供：当前认知引用链、检索分片与扇出、预算消耗、技能命中与回退、编译队列、候选拒绝原因、知识争议、删除传播状态、索引版本及漂移。默认展示结构化决策摘要与来源，不依赖模型内部推理文本。

## 18. 风险、开放问题与参考资料

### 18.1 尚待验证的研究问题

| 风险 | 应对/验证 |
|---|---|
| 层次路由将正确记忆分错领域 | 多路径、独立粗索引、跨域评估、预算内回退 |
| 记忆摘要逐代失真 | 证据锚点、叶级采样审计、禁止摘要覆盖原始证据 |
| 技能库组合爆炸 | 版本化 DAG、技能族归并、重复效果检测、配额 |
| 记忆频率自我强化 | 成果验证权重、反例/长尾保留、消融 |
| 检索成本下降但任务质量恶化 | 固定同模型对照，同时报告质量与成本 |
| 旧知识或环境不适用 | 时间有效性、条件分桶、漂移与回滚 |
| 学习成本随历史线性增长 | 增量处理、热点聚类、按需重编译，记录累计成本 |
| PB 索引和备份成本超出预算 | 独立容量核算、选择性索引、实测物理放大 |
| 生成代码存在漏洞或越权 | 沙箱、权限独立校验、固定依赖与可撤销发布 |
| 置信度失准 | 校准集、Brier score、未知状态与独立验证 |

没有证据表明任意开放世界问题都可在常数时间、固定存储或固定 token 内得到正确答案。此方案旨在工程上限制单次资源，提升常规任务的知识和技能复用效率，并在超限或未知时正确退化，而非突破信息论或计算复杂性限制。

### 18.2 参考资料（理论与技术基础）

- [R1] McClelland, McNaughton & O'Reilly (1995). Why there are complementary learning systems in the hippocampus and neocortex. *Psychological Review*. [PubMed](https://pubmed.ncbi.nlm.nih.gov/7624455/)。快慢学习分离的认知科学启发。
- [R2] Anderson et al. (2004). An integrated theory of the mind. *Psychological Review*. [DOI](https://doi.org/10.1037/0033-295X.111.4.1036)。ACT-R 架构；另见 Anderson & Schooler (1991), [Reflections of the Environment in Memory](https://doi.org/10.1111/j.1467-9280.1991.tb00174.x)。
- [R3] Tishby, Pereira & Bialek (1999). The Information Bottleneck Method. [arXiv](https://arxiv.org/abs/physics/0004057)。任务相关信息压缩。
- [R4] Sutton, Precup & Singh (1999). Between MDPs and semi-MDPs: A framework for temporal abstraction in reinforcement learning. [DOI](https://doi.org/10.1016/S0004-3702(99)00052-1)。Options 和技能时间抽象。
- [R5] Cover & Thomas (2006). *Elements of Information Theory*, 2nd ed., Chapter 10. Wiley. 率失真理论。
- [R6] Dayan (1993). Improving generalization for temporal difference learning: The successor representation. *Neural Computation*, 5(4), 613–624. [DOI](https://doi.org/10.1162/neco.1993.5.4.613)。
- [R7] Russell & Wefald (1991). *Do the Right Thing: Studies in Limited Rationality*. MIT Press. 理性元推理、计算价值。
- [R8] Subramanya et al. (2019). DiskANN: Fast Accurate Billion-point Nearest Neighbor Search on a Single Node. [NeurIPS](https://papers.nips.cc/paper/2019/hash/09853c7fb1d3f8ee67a61b6bf4a7f8e6-Abstract.html)。
- [R9] DistributedANN (2025). Efficient Scaling of a Single DiskANN Graph Across Thousands of Computers. [arXiv](https://arxiv.org/abs/2509.06046)。大规模分布式 ANN 实验。
- [R10] Faiss. [Index types and memory overhead](https://github.com/facebookresearch/faiss/wiki/Faiss-indexes)；[Index selection](https://github.com/facebookresearch/faiss/wiki/Guidelines-to-choose-an-index)。实现选型。
- [R11] Bifet & Gavaldà (2007). Learning from Time-Changing Data with Adaptive Windowing. [DOI](https://doi.org/10.1137/1.9781611972771.42)。自适应窗口漂移检测。
- [R12] Packer et al. (2023). MemGPT: Towards LLMs as Operating Systems. [arXiv](https://arxiv.org/abs/2310.08560)。上下文与外部记忆分层。
- [R13] Wang et al. (2023). Voyager: An Open-Ended Embodied Agent with Large Language Models. [arXiv](https://arxiv.org/abs/2305.16291)。可执行技能库的持续积累，适用其特定实验环境。
- [R14] Sarthi et al. (2024). RAPTOR: Recursive Abstractive Processing for Tree-Organized Retrieval. [arXiv](https://arxiv.org/abs/2401.18059)。递归抽象检索。

文档中的公式为原理论或基于理论的工程启发式；具体打分权重、预算、候选上限、样本阈值及容量均属于本文的初始设计，尚未经 DLR 原型实验验证。第 15 节涉及的工具选型不要求使用最新版本，实施时锁定版本并做兼容性测试。TypeScript 片段是架构契约和伪代码，不是完整的可运行实现。

---

## 结论

一个持续存在 1000 年的数字个体，真正有价值的不是它积累了 1 PB 的历史记录，而是它可以把这 1 PB 的历史不断组织为高价值知识、技能、预测与策略，并在新问题出现时以有限资源激活相关经验。

DLR 将 Life Kernel 与 Cognitive Memory OS 分离：前者解决如何持续存在、自主行动与维持稳态；后者解决如何组织知识、调用能力、学习、纠错并不断提高认知效率。LLM 是可替换的推理组件，不是全部记忆与能力的唯一载体。

首期完成 Catalog、Archive、Recall 和 Context Planner，经现有运行时接入逐轮预算与统一读取检查。在 M4 用 FTS5 积累经验，按 G2 配对实验测量记忆对目标成功率和每个有效目标成本的影响。后续引入独立验证的 Experience Compiler 和 Skill Registry，再用 A–D 对照衡量架构增益，按规模阶梯检验分布式索引与 PB 归档。
