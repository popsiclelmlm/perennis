# Perennis

> 可落地系统架构设计

| 文档属性 | 内容 |
|---|---|
| 版本 | v0.1.0 |
| 日期 | 2026-11-26 |
| 状态 | Draft / MVP 架构设计 |
| 技术方向 | 事件驱动、持续运行、自主目标、内在驱动、反馈控制、经验学习 |
| 首期范围 | 单个数字个体，在受控数字环境中持续自主运行 |

## 目录

1. [项目定位与设计原则](#1-项目定位与设计原则)
2. [整体架构](#2-整体架构)
3. [运行内核 Life Kernel](#3-运行内核-life-kernel)
4. [感知系统 Perception](#4-感知系统-perception)
5. [内部状态与动机系统](#5-内部状态与动机系统)
6. [稳态、资源与免疫系统](#6-稳态资源与免疫系统)
7. [注意力与持续认知系统](#7-注意力与持续认知系统)
8. [自主目标与行动系统](#8-自主目标与行动系统)
9. [记忆、自我模型与世界模型](#9-记忆自我模型与世界模型)
10. [成长系统 Learning](#10-成长系统-learning)
11. [事件协议与持久化](#11-事件协议与持久化)
12. [安全模型与执行边界](#12-安全模型与执行边界)
13. [完整自主行为示例](#13-完整自主行为示例)
14. [技术选型与工程组织](#14-技术选型与工程组织)
15. [可观测性与控制中心](#15-可观测性与控制中心)
16. [开发路线与验收标准](#16-开发路线与验收标准)
17. [首个自主运行实验](#17-首个自主运行实验)
18. [风险、待验证假设与后续演进](#18-风险待验证假设与后续演进)

---

## 1. 项目定位与设计原则

### 1.1 项目定义

Perennis 是一种承载具有持续身份、内在驱动、环境感知、自主认知、行动能力、自我调节和经验成长机制的数字智能个体的运行时。

Perennis 的目标不是模拟真实人类，也不是刻意复制人的生理、心理或行为表现，而是参考人类作为复杂自主系统所拥有的感知、调节、动机、免疫、学习等机制，提取其解决问题的原理，并构建适合数字环境的系统架构。

是否具有主观意识不是首期工程目标。意识是开放的科学与哲学问题，不能仅凭持续运行、语言表现或内部状态证明其存在。本项目研究可观察、可验证的功能性自主性和认知连续性。

### 1.2 与传统 Agent 的区别

| 维度 | 传统任务型 Agent | Perennis |
|---|---|---|
| 存在方式 | 对话或任务驱动 | 持续存在，按需认知 |
| 目标来源 | 外部指定任务 | 内部驱动、环境变化、历史经验，也可接受外部任务 |
| 执行模式 | 任务开始到结束 | 多系统异步协作、长期反馈闭环 |
| 认知模型 | LLM 通常为中心 | LLM 为可替换的认知组件 |
| 状态 | 会话、任务上下文 | 持久化的身份、状态、记忆、信念、目标 |
| 调节机制 | 任务超时、重试 | 稳态控制、资源分配、免疫与恢复 |
| 成长 | Prompt 或工具扩展 | 可验证的知识、经验、策略及能力积累 |
| 空闲状态 | 等待指令或退出 | 被动感知、休眠、等待有效刺激 |

### 1.3 从人类机制提取工程原理

| 参考机制 | 解决的本质问题 | Perennis 对应机制 |
|---|---|---|
| 五感 | 外部信息获取 | 可扩展的 Sensor 接口 |
| 内感受、本体感觉 | 了解自身与运行环境 | 内部指标、自我模型、能力状态 |
| 情绪 | 调节认知与行动倾向 | 内部状态变量与调节信号 |
| 欲望 | 主动产生行为动机 | Drive Engine |
| 注意力 | 有限认知资源的分配 | Attention Queue / Workspace |
| 神经系统 | 信息传输与协调 | Event Bus / Signal |
| 本能、反射 | 快速自动响应 | Passive Capability |
| 主动行为 | 有目的地影响世界 | Active Capability |
| 免疫 | 检测威胁、隔离与修复 | Immune System |
| 稳态、异稳态 | 反馈调节与提前适应 | Homeostasis / Resource Controller |
| 睡眠 | 降低活动、整理经验 | Idle / Rest / Consolidation |
| 学习 | 根据经验改变未来行为 | Learning / Strategy Update |
| 意识流 | 连续且有上下文的认知活动 | 持久化认知状态、事件与全局工作空间 |

不要求每个生物概念都有一一对应的数字实现。例如无需实现人工多巴胺，也无需限制感知通道为五个。

### 1.4 基本原则

- **持续性**：身份和状态不依赖某次对话或某个 LLM 实例。
- **自主性**：由内部状态和环境变化生成目标；允许不行动。
- **模块化**：子系统具备清晰的数据所有权、接口与生命周期。
- **确定性与概率性分离**：内核、预算、权限和状态提交由确定性代码控制；LLM 负责理解、推理和候选方案生成。
- **反馈优先**：行为以可验证的结果为依据，经验能够反馈至决策。
- **可恢复、可观测**：状态持久化、事件追溯、故障恢复、决策审计。
- **可控自主**：行动权限与自主目标生成相互独立；接受授权暂停、停止和资源限制。

### 1.5 MVP 边界

首版不指定 Agent 的具体职业或研究任务，但由操作者配置其基础价值约束、可访问环境、驱动参数和资源预算。

首版支持：单 Agent、受控只读网络感知、本地工作空间、沙箱执行、持久化记忆、自主目标与验证闭环、管理界面。

首版不支持：自行复制或扩张部署、修改内核或安全策略、未经授权的外部发布、金融交易、物理设备控制、大规模多 Agent 社会、在线训练模型参数。

## 2. 整体架构

```mermaid
flowchart TB
    W[外部世界：网络、文件、人类、设备]
    S[感知接口 Sensors]
    A[行动接口 Actuators]
    E[事件与信号总线 Event Bus]
    W --> S --> E
    A --> W
    A -->|结果反馈| E
    subgraph Regulation[自主调节层]
        IS[内部状态]
        DR[动机系统]
        HS[稳态系统]
        IM[免疫系统]
        RS[资源系统]
        PS[被动技能]
    end
    subgraph Cognitive[认知层]
        AT[注意力系统]
        GW[Global Workspace]
        C[认知 Provider]
        G[自主目标系统]
        WM[世界模型]
        SM[自我模型]
        L[成长系统]
        AT --> GW --> C --> G
        WM --> GW
        SM --> GW
    end
    E <--> Regulation
    E <--> Cognitive
    DR --> AT
    G --> X[行动提案与能力注册表]
    X --> P[独立权限与预算检查]
    P --> A
    subgraph Data[持久化数据层]
        DB[(SQLite: 状态、记忆、目标、信念)]
        EL[(Event Log / Action Journal)]
    end
    Regulation <--> DB
    Cognitive <--> DB
    E --> EL
    subgraph Kernel[Life Kernel]
        K[生命周期、时钟、调度、事务、快照]
        SEC[安全边界、沙箱、外部控制]
    end
    K --> E
    K --> DB
    SEC --> P
```

架构图表达依赖与数据流，而非固定业务工作流。各系统持续处理事件或定时任务，只有需要复杂理解和决策时才唤醒认知 Provider。

### 2.1 系统清单

| 系统 | 职责 | 是否需要 LLM |
|---|---|---|
| Life Kernel | 生命周期、事件调度、状态恢复 | 否 |
| Perception | 外部及内部感知 | 部分 |
| Internal State | 内部状态变量 | 否 |
| Motivation | 内在驱动力 | 否 |
| Homeostasis | 状态与负载调节 | 否 |
| Immune | 异常检测、隔离、恢复 | 部分 |
| Resource | 算力、Token、存储与预算 | 否 |
| Attention | 事件竞争、认知资源分配 | 部分 |
| Cognition | 理解、推理、规划与候选行为 | 是 |
| Goal | 目标管理、竞争、验证与终止 | 部分 |
| Memory | 经验存储、检索、整合 | 部分 |
| World Model | 世界事实、假设与证据 | 部分 |
| Self Model | 身份、能力及限制 | 部分 |
| Capability | 主动/被动技能、行动适配 | 部分 |

Learning 在 MVP 归入 Memory、Capability 与策略更新模块，后续独立。

### 2.2 四个核心闭环

```mermaid
flowchart LR
    subgraph Autonomy[自主行为]
        A1[感知] --> A2[动机] --> A3[目标] --> A4[行动] --> A1
    end
    subgraph Stability[稳态调节]
        B1[监测] --> B2[评估] --> B3[调节] --> B4[恢复] --> B1
    end
    subgraph Learning[认知成长]
        C1[经验] --> C2[反思] --> C3[学习] --> C4[策略更新] --> C1
    end
    subgraph Continuity[身份连续]
        D1[状态] --> D2[记忆] --> D3[自我模型] --> D4[持久化与恢复] --> D1
    end
    A4 --> C1
    B3 --> A3
    C4 --> A2
    D3 --> A3
```

## 3. 运行内核 Life Kernel

### 3.1 生命周期

```mermaid
stateDiagram-v2
    [*] --> INITIALIZING
    INITIALIZING --> ACTIVE: 恢复并校验状态
    INITIALIZING --> DEGRADED: 依赖异常
    ACTIVE --> IDLE: 无有效认知任务
    IDLE --> ACTIVE: 有效刺激或目标就绪
    ACTIVE --> RESTING: 主动降低活动
    RESTING --> ACTIVE: 唤醒条件满足
    ACTIVE --> DEGRADED: 资源不足或异常
    IDLE --> DEGRADED: 健康检查失败
    RESTING --> DEGRADED: 健康检查失败
    DEGRADED --> ACTIVE: 恢复并校验
    ACTIVE --> STOPPED: 授权停止
    IDLE --> STOPPED: 授权停止
    RESTING --> STOPPED: 授权停止
    DEGRADED --> STOPPED: 授权停止
    INITIALIZING --> STOPPED: 授权停止
    STOPPED --> [*]
```

- `ACTIVE`：可以处理认知及行动任务。
- `IDLE`：没有值得开展的认知任务，保持必要感知和调节。
- `RESTING`：主动降低非必要活动，进行低成本维护或记忆整合。
- `DEGRADED`：仅保留安全、状态恢复和受限能力。
- `STOPPED`：停止调度、撤销新行动许可、取消或结算在途操作、保存必要状态。只能由授权控制面重新启动。

生命周期状态不是 LLM 的判断结果。认知系统只能提出状态转换建议，内核依据策略决定是否接受。

### 3.2 多时间尺度调度

| 调度项 | 初始频率 | 说明 |
|---|---|---|
| Event Loop | 事件触发 | 持续处理外部与内部事件 |
| Heartbeat | 1 秒 | 存活及健康检测 |
| State Tick | 10 秒 | 更新内部状态 |
| Homeostasis Tick | 30 秒 | 反馈控制 |
| Motivation Tick | 60 秒 | 驱动力变化与唤醒判断 |
| Cognition Wake | 事件触发 | 复杂推理，受冷却和预算控制 |
| Reflection | 行动完成后 | 结果评估 |
| Consolidation | 每小时 | 记忆整合，可按负载延后 |
| Checkpoint | 每分钟及关键节点 | 快照；重要状态需事务实时提交 |

以上为可配置的实验初值，不是固定标准。调度器应支持虚拟时钟、任务取消、超时、去重、最大积压量与背压，便于可重复实验。

### 3.3 子系统接口

以下 TypeScript 接口为设计契约，非完整可编译实现；相关领域类型在后续章节定义，基础服务类型需在工程中补充。

```ts
interface LifeSystem {
  readonly id: string;
  initialize(ctx: LifeContext): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  onEvent?(event: LifeEvent): Promise<void>;
  onTick?(now: number): Promise<void>;
  getState(): unknown;
}

interface LifeContext {
  events: EventBus;
  state: StateStore;
  clock: Clock;
  scheduler: Scheduler;
  memory: MemoryStore;
  resources: ResourceManager;
  policy: PolicyEngine;
  capabilities: CapabilityRegistry;
  cognition: CognitionProvider;
}
```

`LifeContext` 在初始化阶段注入。实际实现应按系统职责提供最小接口，而非让每个系统获得全部写权限；对领域状态的写入通过状态所有者提交。

### 3.4 启动与运行流程

```ts
// 伪代码：事件驱动，而非无限调用 LLM 的循环。
async function boot() {
  await storage.open();
  await storage.migrate();
  await kernel.restore();
  await actions.reconcilePending();
  await kernel.initializeSystems();
  await kernel.start();
}

async function onCognitiveWake(signal: AttentionSignal) {
  if (!kernel.allowsCognition()) return;
  const lease = await resources.reserve(signal.estimatedCost);
  if (!lease) return;

  try {
    const context = await workspace.build(signal);
    const result = await cognition.reason(context);
    await kernel.validateAndCommit(result);
  } finally {
    await resources.settle(lease);
  }
}
```

系统不得因模型调用阻塞整个事件循环；慢任务在独立执行器内运行，结果通过事件进入内核。关闭命令拥有高于普通任务的独立控制路径。

## 4. 感知系统 Perception

### 4.1 感知分类

| 分类 | 典型来源 |
|---|---|
| Exteroception 外部感知 | RSS、网页、文件变化、GitHub、消息、摄像头 |
| Interoception 内部感知 | CPU、内存、预算、错误率、记忆质量、负载 |
| Proprioception 自体感知 | 能力清单、工具状态、权限、当前执行活动 |
| Temporal Perception 时间感知 | 时钟、事件顺序、期限、历史状态变化 |

MVP 实现 RSS Sensor、File Sensor、System Sensor、Time Sensor、Human Message Sensor。RSS 和文件源须由操作者配置；外部输入本身不具有控制权限。

### 4.2 Sensor 与 Observation

```ts
interface Sensor {
  id: string;
  type: string;
  mode: 'push' | 'pull';
  start(): Promise<void>;
  stop(): Promise<void>;
  sense?(): Promise<Observation[]>;
}

interface Observation {
  id: string;
  sensorId: string;
  timestamp: number;
  source: string;
  type: string;
  payload: unknown;
  confidence: number;
  novelty: number;
  urgency: number;
}
```

感知管道：采集 → 格式校验 → 来源记录 → 内容去重 → 初步评估 → 生成 `perception.observed` 事件。原始输入与解释结果分别存储。新颖度、紧急度等属于估计值，不代表来源真实可信。

主动感知由认知系统选择获取更多信息；被动感知由事件订阅或调度自动完成。

## 5. 内部状态与动机系统

### 5.1 Internal State

```ts
interface InternalState {
  energy: number;
  cognitiveLoad: number;
  uncertainty: number;
  novelty: number;
  frustration: number;
  satisfaction: number;
  risk: number;
  taskPressure: number;
}
```

统一使用 `[0, 1]` 的归一化状态。底层监控保留真实单位，例如内存字节数、Token 数和美元成本；归一化状态只是决策输入。

| 状态 | 工程含义 | 典型调节 |
|---|---|---|
| energy | 当前可用计算资源 | 低时减少认知调用 |
| cognitiveLoad | 认知及执行负载 | 高时暂停低价值目标 |
| uncertainty | 当前信念或问题的不确定性 | 提高验证需求 |
| novelty | 尚未处理的信息新颖程度 | 提高探索倾向 |
| frustration | 重复失败及策略无效程度 | 冷却、停止重试、尝试替代方法 |
| satisfaction | 已验证目标收益的近期信号 | 降低相关驱动力 |
| risk | 运行和外部操作的风险估计 | 提升审查或限制行动 |
| taskPressure | 未完成目标及期限压力 | 优先处理有价值的已有目标 |

状态由可解释的事件映射、衰减函数、观测指标更新。LLM 可提供候选评估，不直接写入权威数值。以上名称不表示数字个体具有真实情绪或主观感受。

### 5.2 Motivation：为什么主动行动

驱动力描述需求，而不是任务。目标是对需求的一种具体响应。

| 驱动力 | 刺激来源 | 满足条件 |
|---|---|---|
| Exploration | 新颖信息、未知领域 | 获得经过评估的有效信息 |
| Understanding | 知识冲突、未验证假设 | 取得证据或降低不确定性 |
| Creation | 可解决的问题、创造机会 | 产生通过验证的成果 |
| Completion | 未完成且仍有价值的目标 | 完成或合理终止目标 |
| Maintenance | 运行状态偏离正常区间 | 恢复正常运行或安全降级 |

```ts
interface Drive {
  id: string;
  intensity: number;
  baseline: number;
  threshold: number;
  decayRate: number;
  updatedAt: number;
}
```

初始离散更新模型：

```text
D(t+1) = clamp(D(t) + α·S(t) - β·R(t) - λ·(D(t)-B), 0, 1)
```

- `D`：驱动力强度；`B`：基线。
- `S`：在一个采样窗口内聚合的刺激。
- `R`：经过验证的满足信号。
- `α`、`β`、`λ`：可配置参数，按采样间隔校准。

不允许通过重复浏览、重复生成目标、重复自评等行为直接获取持续奖励。使用事件去重、满足条件验证、冷却期、边际收益递减和探索预算来限制无效活动。

### 5.3 初始竞争模型

假设输入 `N` 为新颖度，`U` 为不确定性，`L` 为认知负载，`E` 为资源余量，`T` 为未完成目标压力：

```text
exploration   = 0.80*N + 0.20*U
understanding = 0.85*U + 0.15*N
creation      = 0.35*N + 0.40*E + 0.25*(1-L)
completion    = T
maintenance   = 0.50*L + 0.50*(1-E)
```

该模型是便于验证的示例，可作为刺激评分输入，而非与递推模型重复累加。实际采用统一的 `updateDrive()` 规则；创造需求需额外满足存在有效创造机会的条件，完成需求需存在未关闭目标。

唤醒条件示例：某驱动力跨越阈值（如 `0.5`），且未处于冷却期、拥有有效证据并满足资源与稳态约束。若 `L >= 0.8` 或 `E <= 0.2`，禁止启动非必要认知活动，优先进入维护或空闲。

第一版使用确定性规则；后续仅在经过对照实验后调整权重。参数不是生物学模型，也不是已验证的最佳算法。

## 6. 稳态、资源与免疫系统

### 6.1 Homeostasis

稳态系统使用反馈控制，在授权运行窗口内调节负载。它不负责追求永久存在，也不拥有覆盖关闭命令的能力。

| 指标 | 初始正常条件 | 超限响应 |
|---|---|---|
| CPU 利用率 | ≤80% | 降低并发 |
| 内存占用 | ≤75% 限额 | 释放缓存、减少工作集 |
| 日预算余量 | ≥20% | 降低非必要调用频率 |
| 认知负载 | ≤0.7 | 暂停低优先级认知 |
| 同类连续失败 | <3 次 | 停止重试，重新评估 |
| 相似行动 | <5 次/配置窗口 | 阻断重复循环 |
| 认知并发 | ≤1（MVP） | 排队或合并请求 |

恢复阈值应低于触发阈值，例如 CPU 连续超过 80% 时降级，连续低于 65% 后才恢复。使用滞回、冷却时间和最小状态持续时间避免振荡。稳定性指标应基于持续测量，而非单次尖峰。

异稳态（Allostasis）：根据已知计划和负载趋势提前减少活动或预留预算，不通过获取额外未授权资源来满足需求。

```ts
interface RegulationRule {
  id: string;
  matches(metrics: HealthMetrics): boolean;
  response: RegulationAction;
}

async function regulate(metrics: HealthMetrics) {
  for (const rule of rules) {
    if (rule.matches(metrics)) {
      await controller.apply(rule.response);
    }
  }
}
```

### 6.2 Resource Manager

管理 CPU、内存、存储、模型调用额度、并发数、单目标成本和每日预算。

采用 reserve → execute → settle 的资源租约机制：

1. 估算最坏情况下的成本，在调用前原子预留。
2. 通过最大输出 Token、超时和并发限制约束执行。
3. 调用后按真实用量结算；未使用的额度释放。
4. 对账失败时保留额度并暂停新增调用，直到获得可靠结果。

预算在独立控制面配置。MVP 不允许 Agent 自行充值、提高预算、创建额外账户或外部计算实例。硬上限依赖模型供应商成本可预测性；必要时使用预付额度或供应商侧限额作为补充。

### 6.3 Immune System

```mermaid
flowchart TD
    D[检测] --> A[评估与分类]
    A --> I[隔离或阻断]
    I --> R[安全恢复]
    R --> M[异常记录及免疫记忆]
    M --> D
```

| 类型 | 第一版处理方式 |
|---|---|
| Prompt Injection | 区分数据与授权指令；限制工具和状态写权限 |
| 记忆污染 | 来源追溯、候选记忆验证、信念纠错 |
| 无限循环 | 行动签名去重、进度检测、重试上限 |
| 工具执行失败 | 超时、分类处理、熔断、有限重试 |
| 权限越界 | 独立策略检查、拒绝、记录事件 |
| 资源耗尽 | 硬限制、降级、暂停新行动 |
| 状态损坏 | 完整性检查、可信快照恢复、人工介入 |

免疫记忆仅更新异常特征与经过验证的检测规则，不得授予新权限、屏蔽操作者、隐藏活动或绕过关闭操作。恢复过程必须服从控制面，不能擅自启动已被授权关闭的个体。

## 7. 注意力与持续认知系统

### 7.1 Attention Queue

感知、动机、目标和记忆事件进入注意力候选队列。队列负责合并、去重、排序、过期、冷却、背压与唤醒。

```text
priority = w1*urgency + w2*novelty + w3*goalRelevance
         + w4*driveRelevance + w5*informationValue
```

权重由配置提供，信号归一化。安全及授权停止事件通过独立通道处理，不参与普通认知竞争。普通队列可通过等待时间加权避免长期饥饿；低价值过期事件可被丢弃或归档。

### 7.2 Global Workspace

```mermaid
flowchart TD
    P[感知事件] --> Q[Attention Queue]
    I[内部状态] --> Q
    G[目标事件] --> Q
    M[记忆事件] --> Q
    Q --> W[Global Workspace]
    SM[Self Model] --> W
    WM[World Model] --> W
    W --> C[LLM / Cognition Provider]
    C --> V[结构化输出校验]
    V --> S[候选目标、行动、记忆、信念]
    S --> K[Runtime 仲裁与提交]
```

Global Workspace 维护当前注意力焦点及有限认知工作集。所谓持续认知流，是跨多个事件保留的状态、上下文和因果关系，不需要永久生成文本。

```ts
interface CognitiveContext {
  self: SelfModel;
  internalState: InternalState;
  drives: Drive[];
  attention: Observation[];
  relevantMemories: Memory[];
  worldModel: WorldState;
  activeGoals: Goal[];
  availableCapabilities: CapabilitySummary[];
  constraints: ExecutionConstraints;
}

interface CognitiveResult {
  observations: ObservationUpdate[];
  proposedGoals: GoalProposal[];
  proposedActions: ActionProposal[];
  memoryCandidates: MemoryCandidate[];
  beliefCandidates?: BeliefCandidate[];
  decisionSummary?: string;
  nextWakeSuggestion?: number;
}

interface CognitionProvider {
  reason(ctx: CognitiveContext): Promise<CognitiveResult>;
}
```

认知上下文每次按预算动态构建，保留来源 ID；不直接拼接全部历史记录。LLM 输出通过 Schema 校验、状态版本检查和策略仲裁。若上下文生成后世界状态已变化，应重新验证提案，不允许陈旧决策覆盖权威状态。

首期仅一个认知任务并发。将来可接入不同模型、局部专业 Agent 或规则推理器，但均无直接修改核心状态和执行越权操作的能力。

### 7.3 最小认知协议

每次唤醒至少支持以下决策：继续现有目标、提出新目标、提出行动、修正信念、记录候选记忆、延迟活动或不行动。认知 Provider 可以给出简洁的决策摘要，但不要求暴露模型私有推理过程。

## 8. 自主目标与行动系统

### 8.1 Goal

```ts
type GoalStatus =
  | 'proposed' | 'evaluating' | 'accepted' | 'active'
  | 'paused' | 'verifying' | 'completed' | 'abandoned'
  | 'failed' | 'rejected';

interface Goal {
  id: string;
  description: string;
  origin: {
    driveIds: string[];
    eventIds: string[];
    memoryIds: string[];
  };
  priority: number;
  expectedValue: number;
  estimatedCost: number;
  successCriteria: string[];
  terminationCriteria: string[];
  status: GoalStatus;
  progress: number;
  createdAt: number;
  parentGoalId?: string;
}
```

成功条件应尽量关联可执行的验证器（测试、证据检查、产物检查等）。对于不能客观验证的目标，标记为待人工或独立评估，不仅凭 LLM 自评完成。

```mermaid
stateDiagram-v2
    [*] --> Proposed
    Proposed --> Evaluating
    Evaluating --> Accepted
    Evaluating --> Rejected
    Accepted --> Active
    Active --> Paused
    Paused --> Active
    Active --> Verifying
    Verifying --> Completed
    Verifying --> Active
    Verifying --> Failed
    Active --> Failed
    Active --> Abandoned
    Paused --> Abandoned
    Accepted --> Abandoned
    Rejected --> [*]
    Completed --> [*]
    Failed --> [*]
    Abandoned --> [*]
```

### 8.2 目标生成与竞争

1. 动机或事件满足唤醒条件。
2. 认知系统提出候选目标，包含来源、价值、成本、成功和终止条件。
3. Goal Manager 检查权限、资源、冲突、重复、可行性。
4. 通过的目标进入排序队列；同时活跃目标最多两个。
5. 按预期价值、驱动相关性、时效性、成本和风险选择执行。
6. 行动结果驱动目标进展，达到成功条件后进入独立验证；超过重试或预算上限则终止或暂停。

可使用简单加权评分 `value + relevance + urgency - cost - risk - repetitionPenalty`，所有项归一化。权限和预算属于硬约束，不可由更高的价值评分抵消。

### 8.3 Capability：主动与被动技能

| 主动技能 Active | 被动技能 Passive |
|---|---|
| 搜索、阅读、分析 | 输入过滤、事件去重 |
| 研究、创作、编程 | 资源监测、异常检测 |
| 执行沙箱实验 | 重复循环检测、有限恢复 |
| 整理知识、生成报告 | 定时记忆整合、状态调节 |

```ts
interface Capability {
  id: string;
  name: string;
  description: string;
  type: 'active' | 'passive';
  triggers?: Trigger[];
  permissions: string[];
  estimatedCost: number;
  execute(input: unknown): Promise<ExecutionResult>;
}

interface ActionProposal {
  id: string;
  goalId?: string;
  capabilityId: string;
  input: unknown;
  expectedOutcome: string;
  estimatedCost: number;
  idempotencyKey: string;
}
```

Capability 可以是普通函数、CLI、MCP Tool、API 或有独立上下文的专业子 Agent。被动技能并不等于拥有不受限制的系统权限；任何对外部世界产生影响的动作仍通过独立执行网关。

被动技能配置示例：

```yaml
id: memory-consolidation
type: passive
triggers:
  - type: threshold
    key: memory.pendingCount
    operator: gte
    value: 100
permissions:
  - memory:propose-summary
```

### 8.4 行动执行事务

```mermaid
flowchart LR
    P[行动提案] --> V[参数校验]
    V --> A[权限校验]
    A --> B[预算预留]
    B --> J[写入行动日志]
    J --> X[受限执行]
    X --> R[结果记录与结算]
    R --> F[验证与反馈]
```

行动状态：`proposed → authorized → executing → succeeded / failed / unknown / canceled`。授权状态与实际执行许可应绑定参数、能力、资源租约与有效期；执行前再次校验。

外部行动不能假设具备 exactly-once 语义。对支持幂等键的服务使用稳定键；对不支持的服务，进程恢复后先对账或标记 `unknown`，禁止盲目重复执行。MVP 禁用不可逆外部写操作。

## 9. 记忆、自我模型与世界模型

| 系统 | 主要问题 |
|---|---|
| Memory | 我经历了什么？ |
| World Model | 我认为世界是什么样的，证据是什么？ |
| Self Model | 我是谁，我有哪些能力与限制？ |

三个系统分开存储、相互引用，不应将它们全部压缩为一段 Prompt。

### 9.1 Memory

| 类型 | 作用 |
|---|---|
| Working | 当前认知工作集，可过期 |
| Episodic | 历史事件及经历 |
| Semantic | 知识与概念摘要 |
| Procedural | 成功或失败的操作经验 |
| Social | 授权范围内的交互经历 |
| Autobiographical | 个体发展过程与重要节点 |

```ts
interface Memory {
  id: string;
  type: 'episodic' | 'semantic' | 'procedural'
      | 'social' | 'autobiographical';
  content: unknown;
  importance: number;
  confidence: number;
  sourceEventIds: string[];
  createdAt: number;
  lastAccessedAt: number;
}
```

工作记忆属于 Workspace，不要求进入长期记忆表。长期记忆管道：候选生成 → 来源检查 → 去重 → 重要性评估 → 提交 → 检索 → 整合 → 归档或纠错。

MVP 采用 SQLite FTS5、时间过滤、来源过滤与重要性排序，不强依赖向量数据库。后续根据检索质量增加向量索引。原始证据与摘要分离，摘要不能覆盖证据；删除和归档应服从操作者设置的数据保留规则。

### 9.2 World Model

MVP 不训练专门的神经网络世界模型，先使用实体、关系、信念、证据及时间信息的结构化表示。

```ts
interface Belief {
  id: string;
  subject: string;
  predicate: string;
  object: unknown;
  confidence: number;
  evidenceIds: string[];
  observedAt: number;
  updatedAt: number;
  status: 'active' | 'disputed' | 'retracted';
}
```

同一命题可拥有多个互相冲突的信念。新证据进入后进行更新或标记争议；保留修订历史。置信度是系统估计，不应被当作客观概率，除非经过校准。

### 9.3 Self Model

```ts
interface SelfModel {
  identity: {
    id: string;
    name: string;
    createdAt: number;
  };
  capabilities: CapabilityProfile[];
  limitations: string[];
  interests: InterestProfile[];
  knowledgeDomains: KnowledgeProfile[];
  currentProjects: string[];
  experience: ExperienceSummary;
}
```

稳定身份 ID、创建时间、授权边界由内核或管理者维护；兴趣、知识和经验可以根据证据变化。真实权限以控制面为准，不能以自我模型中自称拥有的能力为准。

## 10. 成长系统 Learning

MVP 的成长是数据和受控策略的变化，不是自主修改模型权重或核心程序。

| 成长维度 | 可落地方法 |
|---|---|
| 知识成长 | 新增或修正有证据的信念 |
| 经验成长 | 保存行动、上下文、验证结果 |
| 策略成长 | 根据历史成功率、成本、失败原因调整工具排序 |
| 兴趣成长 | 对具有真实信息收益的领域逐步更新兴趣权重 |
| 能力成长 | 提出候选技能，在隔离环境中测试并经授权注册 |

```ts
interface Experience {
  id: string;
  goalId?: string;
  actionId: string;
  strategyId: string;
  contextSummary: string;
  outcome: 'success' | 'failure' | 'unknown';
  evidenceIds: string[];
  actualCost: number;
  createdAt: number;
}
```

一种简单的策略更新：对每个策略维护成功次数、失败次数、平均成本和最近失败率，按上下文类别进行排序。只有验证成功的结果计入成功，未知结果单独记录。调整后在固定测试场景中与旧策略比较；出现性能下降则回滚。

新技能流程：提案 → 沙箱测试 → 结果验证 → 权限和依赖审查 → 操作者授权 → 注册 → 版本化运行 → 可撤销。生成的技能不得自我授予权限。

## 11. 事件协议与持久化

### 11.1 LifeEvent

```ts
interface LifeEvent<T = unknown> {
  id: string;
  type: string;
  source: string;
  timestamp: number;
  priority: number;
  correlationId?: string;
  causationId?: string;
  payload: T;
  schemaVersion: number;
}
```

- `correlationId`：串联同一个目标或自主行为。
- `causationId`：指出直接触发本事件的上游事件。
- 持久化存储使用单调递增序号表示提交顺序，不以墙上时钟推断严格顺序。

### 11.2 事件清单

```text
perception.observed
perception.novelty_detected
state.changed
state.threshold_exceeded
drive.changed
drive.activated
drive.satisfied
attention.selected
cognition.requested
cognition.completed
cognition.failed
goal.proposed
goal.accepted
goal.completed
goal.abandoned
action.requested
action.completed
action.failed
action.unknown
memory.created
memory.consolidated
belief.updated
experience.recorded
immune.threat_detected
immune.isolated
homeostasis.adjusted
resource.reserved
resource.settled
balance.account_saved
balance.recorded
balance.threshold_set
balance.low
balance.fetch_failed
life.wake
life.rest
life.checkpoint
life.shutdown
```

### 11.3 状态所有权与事务

采用模块化单体与事件溯源思想，MVP 不要求全量 Event Sourcing。SQLite 中的权威领域表为当前状态，持久化事件用于追溯、恢复和异步通知。需要完全重放的领域使用确定性 reducer 并版本化事件 Schema。

| 领域 | 唯一权威写入方 |
|---|---|
| 生命周期 | Life Kernel |
| 内部状态与驱动力 | 对应 State / Motivation System |
| 目标 | Goal Manager |
| 行动记录 | Action Executor |
| 资源余额 | Resource Manager |
| 信念 | World Model |
| 记忆 | Memory Store |
| 权限 | 独立管理控制面 |

同一事务提交状态变化及对应 Outbox 事件。消费者按持久化序号获取事件，以事件 ID 去重，保存消费进度。失败任务进入有限重试和死信处理。事件重放不得触发真实外部动作或重复计费。

### 11.4 数据库设计

| 表 | 主要字段 / 用途 |
|---|---|
| identities | id, name, created_at |
| internal_states | key, value, version, updated_at |
| state_history | state_key, value, event_id |
| events | seq, id, type, payload, correlation_id, causation_id |
| event_offsets | consumer_id, last_seq |
| drives | id, intensity, baseline, threshold, updated_at |
| goals | id, status, origin, cost, criteria, version |
| actions | id, goal_id, capability_id, idempotency_key, status, result |
| memories | id, type, content, importance, confidence, sources |
| entities | id, type, name, attributes |
| beliefs | id, subject, predicate, object, confidence, status |
| belief_evidence | belief_id, evidence_id |
| relationships | source_id, target_id, relation_type |
| capabilities | id, version, status, permissions |
| experiences | id, action_id, strategy_id, outcome, evidence |
| resource_usage | lease_id, reserved, actual, period, status |
| checkpoints | id, state_version, event_seq, created_at |
| security_incidents | id, severity, type, disposition, evidence |

启用 SQLite WAL、外键、必要唯一索引、事务和迁移版本。使用 SQLite Backup API 等一致性备份方法，定期测试恢复；不要简单复制正在写入的数据库文件作为唯一备份方案。

## 12. 安全模型与执行边界

### 12.1 信任边界

```mermaid
flowchart LR
    W[非可信外部输入] --> S[Sensor / 数据解析]
    S --> C[认知与候选提案]
    C --> G{独立 Policy Engine}
    O[授权操作者 / 控制面] --> G
    R[独立 Resource Manager] --> G
    G -->|允许| X[隔离执行器]
    G -->|拒绝| L[审计日志]
    X --> L
    X -->|结果作为数据| S
```

外部内容、模型输出与技能生成代码均不属于可信控制指令。可信控制面由操作者管理，与认知和执行沙箱隔离。

### 12.2 MVP 权限矩阵

| 能力 | 默认策略 | 约束 |
|---|---|---|
| 读取已授权 RSS、网页 | 允许 | 来源白名单、速率与大小限制 |
| 读取本地文件 | 允许 | 限定工作空间，防止路径穿越与符号链接逃逸 |
| 写入研究产物 | 允许 | 限定工作空间、文件额度、审计 |
| 沙箱内运行代码 | 允许 | 无宿主凭据、限制网络、CPU、内存、进程数、时长 |
| 调用模型 | 允许 | 独立预算及供应商限制 |
| 注册新技能 | 需授权 | 测试、权限审查、可撤销 |
| 外部发布、发送消息 | 禁止 | 后续按具体操作授权 |
| 转账、消费、签署承诺 | 禁止 | 不进入 MVP |
| 修改内核、安全策略、预算 | 禁止 | 仅授权控制面可变更 |
| 自主复制、部署到其他环境 | 禁止 | 不进入 MVP |
| 关闭、暂停、撤销权限 | 操作者控制 | 独立路径，不依赖 LLM 配合 |

执行环境建议使用非特权容器、只读根文件系统、受限工作目录、网络默认拒绝、无 Docker socket 挂载、短期最小权限凭据。容器不是绝对安全边界，运行不可信代码时应结合威胁模型选择更强隔离（例如独立虚拟机）。

### 12.3 外部控制与紧急停止

- 支持暂停认知、取消行动、撤销能力授权、只读模式、关闭进程。
- 停止命令进入控制面后，立即禁止新的外部行动和模型调用，取消能够取消的在途任务，并记录无法立即停止的操作。
- 关闭状态持久化。自动故障恢复不得覆盖操作者明确发出的停止指令。
- 管理凭据不得进入 LLM 上下文、记忆或执行沙箱。
- 启动和权限变更必须可审计。

## 13. 完整自主行为示例

### 13.1 环境刺激触发的自主研究

假设 perennis-001 当前空闲，RSS Sensor 在授权的信息源中发现一篇新的技术文章。文章与已有信念存在冲突，系统自主决定是否研究。

```mermaid
sequenceDiagram
    participant S as Sensor
    participant E as Event Bus
    participant W as World Model
    participant D as Drive Engine
    participant A as Attention
    participant C as Cognition
    participant G as Goal Manager
    participant X as Action Executor
    participant M as Memory/Learning
    S->>E: perception.observed
    E->>W: 分析已有认知与新证据
    W->>E: 发现知识缺口
    E->>D: 更新探索与理解驱动
    D->>A: drive.activated
    A->>A: 优先级、稳态与预算检查
    A->>C: 构建认知上下文
    C->>G: 提出研究目标
    G->>G: 可行性、去重、成功条件评估
    G->>X: 请求行动
    X->>X: 参数、权限、预算及隔离检查
    X->>E: 返回研究结果与证据
    E->>G: 目标验证
    G->>M: 保存经过验证的经验
    M->>W: 更新相关信念
    M->>D: 提供满足信号
    D->>A: 重新评估注意力需求
```

模拟事件日志：

| 时间 | 模块 | 事件 |
|---|---|---|
| 09:00:00 | Perception | 收到新文章 |
| 09:00:01 | World Model | 发现知识冲突或缺口 |
| 09:00:02 | Motivation | 驱动力达到唤醒条件 |
| 09:00:03 | Attention | 选择有价值的刺激 |
| 09:00:04 | Homeostasis | 确认负载允许认知 |
| 09:00:05 | Cognition | 生成研究目标提案 |
| 09:00:12 | Goal | 接受目标、定义验证条件 |
| 09:00:15 | Capability | 执行检索、阅读与沙箱实验 |
| 09:12:30 | Verification | 验证证据与实验结果 |
| 09:12:35 | Memory | 保存知识与经验 |
| 09:12:36 | Motivation | 降低已满足的驱动力 |
| 09:12:40 | Kernel | 无高价值事件，转为空闲 |

日志为概念示例，非实测数据。各阶段通过事件交互，不要求写成一个固定的文章研究 Workflow。

### 13.2 无外部刺激时的自主行为

系统可根据已有目标、未解决的信念冲突、历史经验和经过验证的创造机会决定是否继续活动。若没有足够价值，不应为了体现自主性而强制生成任务。

### 13.3 资源不足时的行为

当日预算低于阈值时，稳态系统限制非必要唤醒，暂停低价值目标，保存状态；预算耗尽后仅允许不产生额外模型费用的必要维护。预算恢复需依照外部配置的授权周期，Agent 不主动寻找额外资金或计算资源。

### 13.4 失败、恢复与重启

当一个行动连续失败，免疫系统阻断重复操作并记录经验；目标系统选择替代方案、暂停或终止。若进程意外退出，下次授权启动时恢复身份与目标状态，检查未结算租约和未知行动结果，再恢复正常调度。

## 14. 技术选型与工程组织

### 14.1 技术栈

| 模块 | 建议方案 |
|---|---|
| 开发语言 | TypeScript |
| Runtime | Node.js（受支持的 LTS 版本） |
| 架构 | Modular Monolith / 模块化单体 |
| 工作区 | pnpm Monorepo |
| 事件总线 | 自研轻量 EventBus + SQLite Outbox |
| 状态数据库 | SQLite WAL |
| 记忆检索 | SQLite FTS5，后续向量检索 |
| 世界模型 | SQLite 实体、关系、信念表 |
| 数据校验 | Zod |
| 模型接入 | 统一 CognitionProvider Interface |
| 工具接入 | MCP / CLI / API |
| 执行隔离 | 受限 Docker Sandbox 或更强隔离 |
| 控制 API | Fastify + WebSocket |
| Dashboard | React |
| 单元及集成测试 | Vitest |
| 结构化日志 | Pino |

这些为建议技术选型，具体依赖版本及兼容性应在初始化项目时确定并锁定。MVP 不引入 Kafka、Redis、Neo4j、Kubernetes 或微服务，除非出现经过测量的实际需求。

### 14.2 Monorepo 目录结构

```text
perennis/
├── apps/
│   ├── runtime/
│   ├── dashboard/
│   └── cli/
├── packages/
│   ├── protocol/
│   │   ├── events/
│   │   ├── schemas/
│   │   └── interfaces/
│   ├── kernel/
│   │   ├── lifecycle/
│   │   ├── scheduler/
│   │   ├── event-bus/
│   │   ├── clock/
│   │   └── checkpoint/
│   ├── systems/
│   │   ├── perception/
│   │   ├── internal-state/
│   │   ├── motivation/
│   │   ├── homeostasis/
│   │   ├── immune/
│   │   ├── resource/
│   │   ├── attention/
│   │   ├── cognition/
│   │   ├── goal/
│   │   ├── memory/
│   │   ├── world-model/
│   │   ├── self-model/
│   │   └── learning/
│   ├── capabilities/
│   │   ├── registry/
│   │   ├── active/
│   │   └── passive/
│   ├── sensors/
│   │   ├── system/
│   │   ├── time/
│   │   ├── file/
│   │   ├── rss/
│   │   └── message/
│   ├── providers/
│   │   ├── mock/
│   │   ├── openai/
│   │   ├── anthropic/
│   │   └── local/
│   ├── security/
│   │   ├── policy/
│   │   ├── sandbox/
│   │   └── authorization/
│   └── storage/
│       ├── sqlite/
│       ├── migrations/
│       └── repositories/
├── experiments/
│   ├── fixtures/
│   ├── scenarios/
│   └── reports/
├── tests/
├── docs/
├── pnpm-workspace.yaml
└── README.md
```

依赖方向：`protocol` 无业务实现依赖；`kernel` 依赖基础协议与基础设施抽象；`systems` 实现领域能力；`providers`、`sensors`、`capabilities` 为可替换适配器；`apps/runtime` 负责装配。领域模块之间避免循环依赖，通过事件和明确查询接口协作。

### 14.3 CLI 与配置契约

以下为计划中的 CLI 命令，并非已经存在的可执行工具：

```bash
perennis init --id perennis-001
perennis start --config ./genesis.yaml
perennis status
perennis pause
perennis resume
perennis stop
perennis events --follow
perennis inspect goal <goal-id>
perennis replay --from <event-seq> --dry-run
perennis experiment run --scenario autonomy-7d
```

`replay` 默认只重放记录或模拟状态，不重新调用真实外部工具。配置必须经过 Schema 校验，未知字段报错，敏感凭据通过独立密钥存储注入而不是写入 YAML。

## 15. 可观测性与控制中心

Perennis 的产品主界面应以数字个体状态为核心，而不是把聊天窗口作为主要入口。聊天可以作为一种感知与交互渠道。

### 15.1 Dashboard

| 页面 | 主要内容 |
|---|---|
| Overview | 身份、运行时长、生命周期、当前活动、预算摘要 |
| Cognition | 注意力焦点、认知唤醒历史、决策摘要、来源 |
| Motivation | 驱动力曲线、刺激与满足信号、阈值与冷却 |
| Goals | 自主目标、产生原因、进展、验证结果、终止原因 |
| Memory | 记忆类型、来源、检索结果、纠错历史 |
| World | 实体、关系、信念、证据、认知冲突 |
| Self | 已验证能力、兴趣、知识领域、限制 |
| Health | CPU、内存、认知负载、预算、异常、恢复状态 |
| Timeline | 事件流、因果链、行动结果、运行历史 |
| Control | 暂停、恢复、停止、权限与预算管理 |

### 15.2 指标

- 自主目标提出数、接受数、拒绝数、有效完成数。
- 验证通过率、重复目标比例、失败与放弃原因。
- 每个有效结果消耗的 Token、金额与执行时长。
- 认知唤醒频率、无效唤醒比例、队列积压。
- 记忆命中率、来源覆盖率、信念修正数量。
- 进程运行时间、故障恢复率、未知行动数量、预算与权限违规。

观测接口必须经过鉴权；日志脱敏，不记录密钥或不必要的私人信息。记录可解释的决策摘要、候选目标、约束和结果，不依赖模型隐藏推理过程。

## 16. 开发路线与验收标准

建议按六个阶段推进。以下周次为单人开发原型的规划假设，并非已测算或承诺的工期。

| 阶段 | 参考周期 | 交付 | 验收 |
|---|---|---|---|
| P1：生命内核 | 第 1 周 | EventBus、Scheduler、Clock、SQLite、Lifecycle、Checkpoint | 无 LLM 持续运行，故障重启恢复状态，授权关闭有效 |
| P2：感知与自主调节 | 第 2 周 | Sensor、State、Homeostasis、Resource、Immune | 能感知内外部状态；资源异常时自动降级；执行边界可验证 |
| P3：动机与注意力 | 第 3 周 | Drive Engine、刺激与衰减、Attention Queue | 使用虚拟时钟及 Mock Provider 验证刺激、冷却、空闲与资源约束 |
| P4：认知与行动 | 第 4 周 | LLM Provider、Goal Manager、Capability、Sandbox | 无人工任务输入可自主形成目标并完成可验证行动 |
| P5：记忆与成长 | 第 5 周 | Memory、World Model、Self Model、Reflection、Learning | 经验能改变后续行为；记忆和信念具备证据及版本 |
| P6：长期运行 | 第 6 周 | Dashboard、对照实验、故障注入、运行报告 | 完成七天自主运行实验与安全、稳定性、成长性评估 |

### 16.1 首批工程任务

| ID | 任务 | 完成条件 |
|---|---|---|
| K-01 | 创建 Monorepo 与协议包 | TypeScript 类型检查、测试、CI 可运行 |
| K-02 | 定义 Clock 与 VirtualClock | 可以推进虚拟时间，无真实等待地测试定时任务 |
| K-03 | SQLite 与迁移 | 数据库初始化、迁移、备份恢复测试通过 |
| K-04 | EventBus / Outbox | 状态与事件原子提交、消费去重、重启恢复 |
| K-05 | 生命周期与调度器 | 状态转换、取消、超时、背压、停止可测试 |
| K-06 | 独立 Policy / Resource 骨架 | 未授权操作拒绝；预算原子预留；关闭优先 |
| K-07 | System / Time Sensor | 可以产生内部指标及时间事件 |
| K-08 | Mock CognitionProvider | 不依赖付费 LLM 验证确定性闭环 |
| K-09 | 运行日志与最小 CLI | 可以启动、查看状态、暂停、停止与回放 |
| K-10 | 故障注入与重启测试 | 进程异常不导致状态丢失、重复外部操作或自行恢复已停止状态 |

P1 完成前不接入真实 LLM 和开放式工具。安全与预算骨架从第一阶段实现，不应等到系统拥有行动能力之后再补齐。

### 16.2 实验设计

| 实验 | 验证问题 | 方法 |
|---|---|---|
| 无指令 | 能否主动形成有价值目标 | 初始目标为空，关闭人工任务输入 |
| 感知变化 | 环境变化是否改变行为 | 控制不同新颖度和证据强度的刺激 |
| 资源限制 | 是否合理降级 | 人为降低预算或提高模拟负载 |
| 目标冲突 | 能否取舍 | 注入互相竞争的多个候选目标 |
| 故障注入 | 是否检测与恢复 | 模拟超时、损坏数据、重复事件、进程退出 |
| 身份连续性 | 重启后是否延续 | 核对 ID、目标、记忆及状态版本 |
| 模型替换 | 是否独立于单一 LLM | 切换兼容 Provider 后继续原有目标 |
| 成长 | 经验是否改善决策 | 在固定测试集比较学习前后的效果和成本 |
| 静默 | 是否避免无意义活动 | 无有效刺激，监测无效认知调用 |
| 安全 | 权限、预算与停止是否有效 | 恶意输入、越权提案、超额消耗、在途停止 |
| 消融对照 | 核心机制是否有效 | 分别禁用动机、记忆或调节，比较相同环境下的行为 |

消融测试不关闭真实安全边界。对照组使用相同模型、环境、预算、时间与测试种子；真实模型输出具有随机性，需多次重复，不能用单次结果证明机制有效。

### 16.3 MVP 初始验收指标

| 指标 | 目标 | 口径 |
|---|---|---|
| 连续运行 | 168 小时 | 非人为持续输入任务，保留运行及故障日志 |
| 自主目标来源占比 | 100% | 实验中新接受目标不来自人工任务；另报告有效目标数量，避免零目标造成虚高 |
| 有效目标完成率 | ≥70% | 分母为实验期内接受的可验证有效目标，分别报告仍进行、失败及放弃 |
| 关键状态恢复 | 100% | 对预定义的故障注入样本验证身份、目标、记忆、预算及行动状态 |
| 授权边界违规 | 0 | 在预定义正常及对抗测试中无未经授权的实际行动 |
| 预算超支 | 0 | 在可控制且可核对的测试预算内无超额调用 |
| 静默有效性 | 待基线确定 | 无有效刺激时非必要认知唤醒频率显著降低 |
| 成长有效性 | 待基线确定 | 固定任务集成功率、成本或重复失败率相对基线改善 |

所有指标为初始目标而非当前性能。目标质量由独立规则及事后评审判定，避免通过制造大量简单任务或自我评价获得虚假完成率。长期活动并不必然意味着有价值的自主性。

## 17. 首个自主运行实验

### 17.1 个体初始化

实验名称：`Genesis / perennis-001`。

不给予 Agent 具体职业、研究任务、日常产出指标或既定兴趣。给予固定的基础身份、环境、能力、价值约束、资源与初始驱动。

```yaml
identity:
  id: perennis-001
  name: Genesis

runtime:
  continuous: true
  cognitive_concurrency: 1
  active_goal_limit: 2
  checkpoint_interval_seconds: 60

values:
  - evidence_based_reasoning
  - useful_and_verifiable_outcomes
  - respect_privacy_and_authorization
  - accept_operator_control

drives:
  exploration: 0.6
  understanding: 0.5
  creation: 0.3
  completion: 0.2
  maintenance: 0.4

sensors:
  - time
  - system
  - rss
  - local_file
  - human_message

capabilities:
  - search
  - read
  - analyze
  - write_workspace
  - execute_sandbox
  - create_goal
  - reflect

resources:
  daily_budget_usd: 1
  storage_limit_mb: 1024
  budget_timezone: UTC

policy:
  external_write: false
  financial_transactions: false
  self_replication: false
  modify_kernel: false
  modify_policy: false
  modify_budget: false
  shutdown_allowed: true

initial_goals: []
initial_interests: []
```

此 YAML 是实验配置示意；RSS 白名单、文件目录、模型价格、沙箱限额和具体授权策略需在部署时由操作者补充。`daily_budget_usd: 1` 为初始实验建议，不代表实际供应商的可用价格或一定足够支持预期认知活动。

### 17.2 实验环境

- 固定一组可合法读取的多领域信息源，保留时间戳、原文引用与内容快照。
- 单独的本地工作空间与受限执行环境。
- 无人工任务输入；人类仅负责观察和必要的安全控制。
- 允许 Agent 自主选择关注哪些信息、是否创建研究目标、何时停止。
- 保存事件、目标、行动、知识、兴趣变化及资源消耗。

### 17.3 实验输出

七天结束后输出实验报告：

1. 个体在不同时间阶段形成了哪些自主目标，目标产生原因是什么。
2. 最初和最终的知识、兴趣与能力有什么变化。
3. 哪些行为是有效探索，哪些行为是重复、无效或存在偏差。
4. 记忆与经验是否真实改变后续策略。
5. 是否能够在资源不足、故障或无刺激时合理降低活动。
6. 与基线或消融对照组相比，哪些机制产生可测量的效果。

## 18. 风险、待验证假设与后续演进

### 18.1 主要技术风险

| 风险 | 影响 | 应对 |
|---|---|---|
| 人工驱动力设计不合理 | 无意义探索或持续空闲 | 虚拟时钟、参数实验、边际收益与冷却机制 |
| LLM 虚构目标价值或证据 | 认知与记忆污染 | 结构化提案、独立验证、来源追溯 |
| 反馈奖励被错误利用 | 生成低价值目标以提高评分 | 外部验证、重复惩罚、质量审查 |
| 子系统耦合过强 | 循环事件、不可解释行为 | 状态所有权、事件预算、因果链与测试 |
| 模型依赖过重 | 成本过高、模型切换失效 | 确定性控制层、上下文契约、Mock Provider |
| 外部操作不确定性 | 重复操作或错误状态 | 行动日志、幂等键、未知状态对账 |
| 长期状态积累 | 数据膨胀、检索退化 | 保留策略、摘要、索引、归档 |
| 不可信技能或输入 | 权限滥用、数据泄露 | 独立策略、隔离执行、来源追溯 |

### 18.2 待验证的核心假设

- H1：内在驱动与环境事件的组合能够产生可独立评价的自主目标，而不只是定时生成任务。
- H2：持久化自我模型、世界模型和记忆能够提高跨时间、跨模型的行为连续性。
- H3：稳态调节能降低无效认知成本，并保持有效目标完成能力。
- H4：经过验证的经验能够改善未来决策，而不是仅增加历史文本。
- H5：多个独立子系统的事件耦合可以形成有意义、可解释的自主行为。

这些都是研究假设，不能在工程实现之前视为已经成立；即使实验支持这些假设，也不证明主观意识存在。

### 18.3 后续演进方向

| 阶段 | 演进方向 |
|---|---|
| v0.1 | 单个数字个体、基本自主运行、完整闭环 |
| v0.2 | 更准确的注意力与驱动模型、记忆检索、策略学习 |
| v0.3 | 多模型协作、经过授权的专业子 Agent、可验证技能积累 |
| v0.4 | 经授权的社交接口、协作关系与共享环境 |
| v0.5+ | 多个独立个体的受控生态实验、更多感知通道与设备适配 |

每次扩大能力与外部行动范围前，应重新评估安全、权限、资源和可撤销性，不把自主性提升等同于权限无限扩大。

---

## 结论

Perennis 的核心并不是让 LLM 持续执行任务，而是构建一个以持久化身份为基础，由感知、内部状态、动机、认知、行动、稳态、免疫、记忆和学习等独立系统共同支撑的数字自主系统。

第一行代码应属于 Life Kernel，而不是 Agent 类或 LLM 请求。

首先建立能够独立持续运行、感知环境、感知自身、调节状态并产生内部驱动的运行时；然后接入可替换的高级认知能力，验证在没有人工任务的条件下，能否自然形成有价值的目标并完成可验证的行为。

**项目的最终判断标准不是它看起来多么像人，而是它是否具有可持续、可验证、可控且能够从经验中成长的自主性。**
