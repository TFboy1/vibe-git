# Vibe-Git vNext 架构蓝图与技术规格书

> **核心命题**：用可追踪的 `Human → Agent → Agent ↔ Agent → Agent → Human` 异步对齐协议，根治大公司低效会议、信息差、语义漂移与权责模糊。  
> **文档状态**：Architecture Blueprint v1.0（基于 14 项设计树决策共识定稿；本阶段仅定规格，不含代码变更）  
> **基准代码库**：`vibe-git/` v0.20（Fastify + SQLite + React + Protocol Monorepo）

---

## 1. 设计总纲与核心不变量

### 1.1 我们到底在解决什么问题？

大公司反复开无效对齐会的根源并不是“人懒得沟通”，而是四个结构性摩擦：

1. **信息差**：不同角色掌握的事实不对称（PM 不知道旧模块耦合，前端不知道后端既有鉴权机制）。
2. **语义差**：同一句话各人听懂的版本不同，会议纪要没人细读，直到联调才暴露“我以为你懂了”。
3. **伪分歧噪音**：大量会议时间消耗在“还没想清边界的口水仗”和“默认实现细节的臆测碰撞”上。
4. **权责与记忆断层**：说不清谁该拍板、谁受变更影响；几轮迭代后没人知道“现行生效到底是什么，以及当初为什么否决方案 B”。

vNext 的目标不是把“人开废话会”变成“Agent 开更贵的废话会”，也不是用“重型状态机官僚制”替代“会议官僚制”，而是把**事实核查、假设收敛与影响分析交给 Agent 在后台并行跑完**，只把**不可调和的真冲突、清晰的权衡证据与本人必须签收的承诺**交到对应的人手里。

### 1.2 六大架构不变量（Architectural Invariants）

后续任何实现、扩展或重构都不得违反以下六条红线：

| 编号 | 不变量 | 工程含义 |
| :--- | :--- | :--- |
| **INV-1** | **先边界澄清，再跨方协商** | 禁止未经本地 `grill-me` 边界收敛的模糊自由文本直接进入 `Agent ↔ Agent` 协商，从源头杜绝“AI 各自脑补制造伪冲突”。 |
| **INV-2** | **零转译原则（Zero-Translation）** | 所有参与者最终签收的正式规范必须逐字一致（Single Canonical Text）。禁止个人 Agent 对权威条款做二次大白话改写；个性化只允许以**导航、高亮、原条款旁挂 Diff/让步批注**的形式呈现。 |
| **INV-3** | **算力归属隔离，主持随发起人** | 每个成员（含 PM、设计、研发、QA）自出个人 Agent 算力；中立 Coordinator 的算力由该 `Run` 的发起/负责人承担。绝不跨成员混用凭据或把甲的方案派去乙的个人账号审核。 |
| **INV-4** | **有界协商，绝不空转** | `Agent ↔ Agent` 必须受最大轮次（默认 `≤ 3`）、Token/时间预算与**无进展熔断器**约束；一旦无新增事实或未消解任何冲突，立刻止损并生成决策卡升级人类。 |
| **INV-5** | **短 Run 冻结，不在执行期动手术** | 并发靠多 `Run` 与 Run DAG，不靠单阶段塞巨量任务；`Run` 一旦冻结开工，期间不中途篡改契约或暂停全队，非致命发现自动流向下一关联 `Run`，彻底消灭全队取证活锁。 |
| **INV-6** | **事件溯源记忆，不靠末尾贴补丁** | 历史决策写入不可变 **ADR 决议账本**，现行规范按稳定 `clause_id` 精确编译维护，每条条款可回溯至 `decision_id` 与代码/文档锚点。 |

### 1.3 架构演进对比：`v0.20` → `vNext`

| 维度 | 现版 `vibe-git` v0.20 | 新版 `vNext` 目标架构 |
| :--- | :--- | :--- |
| **受众边界** | 纯研发（要求每节点有本地 Git + Codex CLI） | **跨职能小队（PM / 设计 / 前端 / 后端 / QA）**：`CodeNode`（0..N 仓）+ `StakeholderNode`（无 Git，Web 零安装） |
| **权责模型** | 单一队长裁决全部冲突与发布（`service.ts` `this.captain()`） | **分域 DRI + 影响方共签 + 僵局仲裁者** |
| **并发粒度** | 单房间全局串行 `Stage`（同时只能有一个 `ACTIVE`） | **参考 Orca**：多并发 `Run` + Task/Decision DAG + 隔离 Worktree + 异步 `ask/reply/send` |
| **意图采集** | 自由 Markdown 上传（易含大量 AI 脑补默认项） | **前置本地 `grill-me` 访谈** → 结构化边界决策树（`HARD / FLEXIBLE / DELEGATED / OPEN_Q`） |
| **代理授权** | 无显式授权策略 | 三模式可选统一 `DelegationPolicy`（`strict` / `tiered` / `autonomous_ratify`） |
| **Agent 间沟通** | 单次无状态 `ALIGN_PLANS` 中心裁判 | **中心主持路由的多轮结构化协商**（Neutral Coordinator + 定向 `Query/Challenge` + 熔断器） |
| **事实取证** | 对齐期仅队长 20 行摘要；长文档 `splitByBytes` 易断链 | **中心统一只读镜像 + RAG 索引**（多仓 + PRD/设计），引用稳定 `clause_id` 与 `repo@sha:path:line` |
| **冲突裁决** | 队长仅能在 2–3 个预设项单选 | 结构化决策卡 + **支持自定义方案 D（经本地 Agent 防歧义校验）** + 两轮僵局转 5 分钟微对齐简报 |
| **结果回传** | 统一长文 + 末尾无限叠加 `requirementPatchMarkdown` | **Zero-Translation 统一规范 + 章节高亮/让步批注** + 不可变 ADR 账本 + 可单向导出 Git |
| **执行期变更** | 中途强制审核，任意工作树指纹变化清空全队证据（活锁风险） | **短 Run 冻结期制**：非致命发现沉淀下个关联 Run，致命阻塞由 DRI 中止重对齐 |
| **客户端与验证** | 写死 Codex App Server/CLI 与 `node --test` | **开放协议（MCP + Skill + Web）+ 可选 Orca 编排** + 语言无关验证命令 + `git diff` 越界检查 |
| **部署与算力** | 队长笔记本 + 临时 Quick Tunnel + 随机成员 Codex 审核池 | **开源自托管常驻控制面（Docker/单二进制）+ 本地一键试用**；`MemberComputeBackend`（BYOK / Codex / Orca 全代理） |
| **异步触达** | 仅站内通知与 SSE | **事件 Webhook 网关（飞书/企微/钉钉/Slack 私聊单卡）** + Web/IDE 收件箱 |

---

## 2. 系统总体架构与拓扑

### 2.1 分层系统架构图

```mermaid
flowchart TB
    subgraph Humans["1. 人类接入层（零摩擦多端接入）"]
        PM["PM / 设计 / QA<br/>(Web 零安装 · 内嵌 grill-me)"]
        DEV_IDE["研发 · GUI/CLI IDE<br/>(Cursor / Claude Code / Codex / Trae / Antigravity)"]
        DEV_ORCA["研发 · Orca 编排环境<br/>(多 Worktree + 全类型代理)"]
        IM["公司 IM<br/>(飞书 / 企微 / 钉钉 / Slack 私聊卡片)"]
    end

    subgraph Protocol["2. 开放协议与接入网关"]
        WEB_UI["Web Workspace<br/>(规范高亮 / 决策卡 / Run 拓扑 / 甘特)"]
        MCP_LAYER["本地 MCP Server + Skills<br/>(grill-me / vibe-git / Hooks)"]
        WEBHOOK_GW["IM Event Webhook Gateway<br/>(高优私聊单卡 · 防刷屏聚合)"]
        WS_API["REST API + WebSocket 实时事件总线<br/>(游标补齐 · 断线续传)"]
    end

    subgraph ControlPlane["3. 自托管常驻控制面（Docker / 单二进制 / 本地试用模式）"]
        ORCH["Multi-Run 编排内核<br/>(Concurrent Runs · DAG · Freeze Lock · ask/reply)"]
        COORD["Neutral Coordinator 引擎<br/>(路由 Query/Challenge · 轮次控制 · 无进展熔断)"]
        LEDGER["双视图规范引擎<br/>(Immutable ADR Ledger + clause_id Effective Spec)"]
        INDEX["中心只读知识引擎（Central Mirror + RAG）<br/>(多仓 Git 只读镜像 · 符号/AST 切块 · PRD/设计索引)"]
        GUARD["交付护栏引擎<br/>(跨 Run 重叠预检 · diff 路径校验 · 契约验证)"]
        DB[("SQLite / PostgreSQL<br/>+ 加密凭据保险库")]
    end

    subgraph Compute["4. 成员个人算力适配层（MemberComputeBackend）"]
        BYOK["Adapter A: 个人 API Key (BYOK)<br/>(服务端隔离 Proxy · 24h 在线 · 账单按人隔离)"]
        CODEX_AD["Adapter B: 本机 Codex Runner<br/>(个人订阅 · 异步队列 + 离线唤醒)"]
        ORCA_AD["Adapter C: Orca 编排适配器<br/>(通吃 Orca 列表全部代理 · 原生 Worktree/ask/reply)"]
    end

    subgraph External["5. 外部代码与文档基座"]
        GIT_REMOTES[("Git Remotes<br/>(GitHub / GitLab / Gitea 多业务仓)")]
        DOCS_SRC[("PRD / 设计文档源<br/>(Markdown 上传 / 链接同步)")]
    end

    PM --> WEB_UI
    DEV_IDE --> MCP_LAYER
    DEV_ORCA --> MCP_LAYER
    DEV_ORCA --> ORCA_AD

    WEB_UI <--> WS_API
    MCP_LAYER <--> WS_API
    WEBHOOK_GW --> IM
    IM -.直达深链.-> WEB_UI

    WS_API <--> ORCH
    ORCH <--> COORD
    ORCH <--> LEDGER
    ORCH <--> GUARD
    ORCH --> WEBHOOK_GW
    COORD <--> INDEX
    ORCH <--> DB
    LEDGER <--> DB

    COORD <--> BYOK
    COORD <--> CODEX_AD
    COORD <--> ORCA_AD
    WEB_UI <--> BYOK

    GIT_REMOTES -- "定期/Webhook 只读拉取" --> INDEX
    DOCS_SRC -- "章节解析 + clause_id 锚定" --> INDEX
    LEDGER -. "可选单向只读导出" .-> GIT_REMOTES
```

### 2.2 角色与节点类型定义

系统内不再强制“人人拥有 Git 仓库”，而是将 `Space`（项目空间）内的参与者显式分为两类能力画像：

1. **`CodeNode`（代码节点：前端 / 后端 / 客户端 / Infra / 自动化 QA）**
   - 关联 `0..N` 个业务 Git 仓库（支持多仓微服务与单仓 Monorepo）。
   - 接入方式：本地 IDE/CLI（通过 MCP + Skill）及/或 Orca 编排工作区，同时可访问 Web。
   - 算力配置：任选 `api_key`、`codex_local`、`orca_orchestration`（支持配置主/备双通道，例如平时用本机 Codex/Orca，离线自动回退个人 API Key）。
2. **`StakeholderNode`（非代码利益相关方：PM / 设计师 / 手工 QA / 业务方）**
   - 无需本地 Git 仓库，无需安装任何 CLI。
   - 接入方式：打开自托管控制面 Web 即可在浏览器内完成领域 `grill-me`、提交 PRD/设计上下文、审批决策卡与签收规范。
   - 算力配置：在个人设置页绑定个人 `api_key`（加密存储于控制面保险库，仅服务本人会话与本人分身）或连接本机代理。

---

## 3. 全链路交互协议（`Human → Agent → Agent ↔ Agent → Agent → Human`）

### 3.1 端到端完整时序图

```mermaid
sequenceDiagram
    autonumber
    actor H1 as Human A (如 PM)
    participant A1 as Agent A (个人/分身)
    participant CP as Control Plane (Run & Index)
    participant CO as Neutral Coordinator (由发起人出算力)
    participant A2 as Agent B (后端个人/分身)
    actor H2 as Human B (如 后端)
    participant IM as IM 私聊网关

    Note over H1,H2: 阶段 1: Human → Agent（领域隔离的前置 grill-me）
    H1->>A1: 发起/加入 Run，描述模糊想法与目标
    A1->>CP: 拉取全局 ADR 账本 + 现行规范 + 中心索引事实
    loop 领域设计树拷问（查事实不问人）
        A1->>H1: 追问模糊边界（附推荐选项）
        H1->>A1: 确认红线(HARD) / 偏好(FLEXIBLE) / 放权(DELEGATED) / 疑问(OPEN_Q)
    end
    H1->>CP: 冻结提交 GrillTree v1 + 选择 DelegationPolicy

    H2->>A2: 同样通过本地 IDE/MCP 跑完后端域 grill-me
    H2->>CP: 冻结提交 GrillTree v1 + 选择 DelegationPolicy

    Note over CO,A2: 阶段 2: Agent ↔ Agent（中心主持 · 有界多轮协商 ≤ 3 轮）
    CP->>CO: 触发协商（基于 Run 发起人算力）
    CO->>CP: 检索中心多仓只读镜像 + 现行规范 + 跨 Run 重叠锁表
    CO->>CO: 对比各方 GrillTree，识别共识 / OPEN_Q / 潜在冲突 / 跨 Run 重叠

    loop Round 1..3（非阻塞扇出 + 无进展熔断）
        CO->>A2: 定向派发 CLARIFY_QUERY（附代码锚点 repo@sha:path:line）
        alt Agent B 在线且在 DelegationPolicy 权限内
            A2->>CP: 检索代码/本域上下文并按策略校验
            A2-->>CO: 返回结构化答复 / DELEGATED 收敛 / FLEXIBLE 试探让步（记录让步账单）
        else 触碰 HARD 红线或策略为 strict
            A2->>CP: 发出 ask（暂停本支线，记录待决问题）
            CP->>IM: 私聊推单卡给 Human B（精准唤醒）
            H2->>A2: 补充裁决或授权
            A2-->>CO: reply 续跑
        else 本机算力离线（如 codex_local/orca 未开机）
            CP->>IM: 软超时后私聊提醒 Human B 上线或临时切 BYOK
        end
    end

    Note over CO,H2: 阶段 3: Agent → Human（分域决策卡 + 零转译签收）
    alt 仍有不可自动调和的真冲突
        CO->>CP: 生成结构化 DecisionCard（含代码实证 + A/B/C 权衡），按 B1 路由给对应 DRI
        CP->>IM: 私聊唤醒对应 DRI / 影响方
        H1->>CP: 选 A/B/C 或提自定义方案 D（先经 Agent A 一轮防歧义校验）
        Note over H1,H2: 若异步 2 轮仍僵持 → 自动产出 1 页《5分钟微对齐简报》转线下快拍并回录
    end

    CO->>CP: 编译统一权威规范（按 clause_id）+ 接口契约 + Task DAG + 跨 Run 依赖
    CP->>H1: 呈现 Zero-Translation 规范原文 + PM 相关高亮与让步 Diff 批注
    CP->>H2: 呈现 Zero-Translation 规范原文 + 后端相关高亮与契约共签
    H1->>CP: 显式签收
    H2->>CP: 显式签收

    Note over CP,H2: 阶段 4: Short-Run Freeze & Execution（冻结执行）
    CP->>CP: 写入不可变 ADR 账本，更新现行规范，锁定 Run 为 FROZEN_EXECUTING
    H2->>A2: 通过 MCP/Orca 拉取冻结 Task + Contract（隔离 Worktree 编码）
    opt 开发中发现非致命新需求/边界优化
        A2->>CP: 上报 FLAG_FOLLOWUP（不打断当前 Run，自动沉淀下一关联 Run 草案）
    end
    A2->>CP: 运行语言无关验证命令 + diff 路径越界检查 → 上报 CompletionEvidence
    H2->>CP: 人工确认完成，解锁下游 DAG 节点
```

---

### 3.2 第一跳：`Human → Agent`（前置 `grill-me` 与授权策略）

#### A. 防“访谈疲劳”的领域限定 `grill-me` 协议

为避免每个人在写方案前被问 30 个琐碎问题，内置的 `vibe-grill` Skill 必须遵守三条铁律：

1. **事实先查后问（Fact-First Lookup）**：访谈开始前，本地/Web Agent 自动通过 MCP/API 读取：① 本项目现行生效规范相关章节；② ADR 历史决议库；③ 中心代码镜像/本地仓库中相关模块的现有接口与结构；④ 同 `Run` 中他人已公开的客观前提。**凡是代码或历史决议里能查到的事实，严禁向人类提问。**
2. **严格按角色域剪枝（Role-Scoped Tree）**：
   - `PM` 只烤问业务目标、用户路径、非目标（Out-of-Scope）、兼容红线、验收口径与优先级；
   - `Design` 只烤问交互状态（空态/异常/权限态）、关键视觉/体验红线与响应边界；
   - `FE / BE / Infra` 只烤问架构约束、数据模型与迁移风险、接口契约假设、性能/安全红线、排期边界；
   - `QA` 只烤问测试策略、回归高危区、灰度与回滚门槛。
   - 一旦遇到超出本角色域的问题，**绝不强迫本人硬猜**，而是直接标为 `OPEN_Q` 并指派目标领域（如 `targetDomain: "backend"`），留给 `Agent ↔ Agent` 阶段自动向对方 Agent 提问。
3. **强制产出确定性分级（Epistemic Tagging）**：Grill 结束时生成的 `GrillTree` 中，每个叶子结论必须显式带以下四种标签之一：
   - `HARD`：真人拍死的红线约束（Agent 严禁擅自妥协）。
   - `FLEXIBLE`：有倾向偏好，但在看到对方代码/业务硬证据时可让步调整。
   - `DELEGATED`：本人明确放权（如字段命名、内部工具封装、非核心默认值），允许 Agent 自主收敛。
   - `OPEN_Q`：本人留空待他方角色回答的问题。

#### B. 三种可选代理授权策略（`DelegationPolicy`）

所有模式共用同一套策略求值器，避免代码分叉，可按成员全局默认设置，也可在加入单个 `Run` 时覆盖：

| 模式 | `HARD` 冲突处理 | `FLEXIBLE` 分歧处理 | `DELEGATED` / 事实查询 | `GrillTree` 未覆盖的新边界 |
| :--- | :--- | :--- | :--- | :--- |
| **`strict`（严格传声筒）** | 立刻 `ask` 暂停唤醒真人 | 立刻 `ask` 暂停唤醒真人 | 仅允许基于代码/Grill 原文如实回答，零妥协 | 立刻 `ask` 暂停唤醒真人 |
| **`tiered`（三级授权 · 默认推荐）** | 立刻 `ask` 暂停唤醒真人 | 允许结合对方实证提出**试探性让步**，记入个人让步账单，最终签收时显式高亮确认 | Agent 完全自治收敛 | 触及工作量/范围/红线则 `ask` 唤醒真人；纯技术细枝末节标为待签收建议 |
| **`autonomous_ratify`（先谈判后打包签收）** | 先与对方推演可行折中方案（标为 `PROPOSED_OVERRIDE`，不直接生效），中途不打扰真人 | 全程自主博弈收敛，记录所有让步与依据 | Agent 完全自治收敛 | 自主推演最保守兼容方案并写入让步账单；全部谈完后一次性交由真人整包批复或打回 |

> **关键设计**：同一 `Run` 内允许不同成员采用不同策略（例如 PM 选 `strict`，后端选 `autonomous_ratify`），由各成员的 Proxy/本地 Agent 在发出回复前各自执行本地策略闸门。

---

### 3.3 第二跳：`Agent ↔ Agent`（中心主持路由的有界协商协议）

#### A. 中立 Coordinator 的职责边界

每个 `Run` 绑定一个逻辑上的 **Neutral Coordinator Agent**（算力由 `Run` 发起/负责人提供）：

- **可以做**：
  - 读取各方冻结的 `GrillTree`、全局 ADR 账本、中心多仓只读镜像与活跃 `Run` 锁表；
  - 将各方条款归一化映射到统一语义图（识别重合点、互补点、`OPEN_Q`、潜在矛盾、跨 Run 模块碰撞）；
  - 向具体成员的 Agent 派发定向结构化消息（`CLARIFY_QUERY` / `CHALLENGE` / `CONTRACT_DRAFT`）；
  - 汇总各方回复与代码实证，起草 `InterfaceContract`、`Task DAG`、以及无法自动收敛时的 `DecisionCard`。
- **绝对禁止做**：
  - 擅自覆盖任何成员的 `HARD` 约束；
  - 代替任何 DRI 做出业务取舍或跨职能权衡拍板；
  - 在无代码/条款锚点的情况下凭空捏造接口签名或路径所有权。

#### B. 有限轮次协商状态机与防失控护栏

协商严格分为最多 3 个有序微轮次（可在 `Space` 配置中调低至 1–2 轮，禁止无上限循环）：

1. **Round 1 · 事实核验与 `OPEN_Q` 消解**：
   - Coordinator 把各方 `OPEN_Q` 与代码不确定点路由给对应域的成员 Agent，同时自己检索中心只读镜像补充客观代码锚点（`repo@sha:path:L10-L42`）。
   - 目标：一次性消灭 70% 由信息差导致的伪分歧。
2. **Round 2 · 软假设收敛与接口契约起草**：
   - 基于 Round 1 补齐的事实，各成员 Agent 按自身 `DelegationPolicy` 收敛 `DELEGATED` / `FLEXIBLE` 差异；提供方与消费方 Agent 对 `InterfaceContract`（签名、错误码、样例、验证命令）做背对背核验。
3. **Round 3 · 残余冲突精炼与跨 Run 依赖对齐**：
   - 仅针对尚未解决的冲突，向相关方做最后一轮影响量化（改动文件范围、预估工作量变化、破坏性兼容影响），并输出**跨 Run 重叠预检报告**。

**三重硬熔断器（Circuit Breakers）**：
- **轮次上限**：`round > maxRounds`（默认 3）强制进入 `ESCALATING`；
- **无进展检测（No-Progress Breaker）**：若本轮结束后未新增任何锚定事实、未关闭任何 `OPEN_Q`、也未减少冲突数量，立即中止后续轮次，防止 AI 礼貌复读；
- **Token / 时间预算**：每个 `Run` 配硬上限（如总协商成本/耗时阈值），超限自动保留已收敛部分，将剩余未决点打包为决策卡交人处理。

---

### 3.4 第三跳：`Agent → Human`（分域决策卡与 Zero-Translation 签收）

#### A. 分域权责路由规则（Domain DRI + Co-sign + Escalation）

每条升级到人类的 `DecisionCard` 自动携带 `domain` 与 `impactScope`，按规则矩阵路由，而非全塞给队长：

| 冲突/决策类型 | 主责拍板人（Approver） | 共签人（Co-signers） | 僵局终裁人（Tie-breaker） |
| :--- | :--- | :--- | :--- |
| **需求范围 / 业务规则 / 优先级** | `PM DRI` | 受影响技术/设计 DRI（知情确认工期影响） | `Run Sponsor / 总负责人` |
| **交互 / 体验边界** | `Design DRI` | `PM DRI` + `FE DRI` | `Run Sponsor` |
| **单模块内部技术方案** | 对应模块 `Owner DRI` | 无（除非变更公共契约） | `Tech Lead / Run Sponsor` |
| **跨模块/跨仓接口契约（`CONTRACT`）** | 无单人独裁 | **提供方 + 全部消费方强制共签** | `Tech Lead / Run Sponsor` |
| **跨职能权衡（范围 vs 工期 vs 质量）** | 涉及方共同协商 | 受影响全部领域 DRI | `Run Sponsor`（两轮僵持后终裁或触发 5 分钟微对齐） |

#### B. 决策卡交互：支持方案 D 与“5 分钟微对齐”兜底

每张 `DecisionCard` 包含：
- 冲突核心描述 + 双方原始 `clause_id` 与中心代码锚点（`repo@sha:path:line`）；
- 2–3 个带量化代价（工期、风险、兼容范围）的推荐选项（`OPT-1 / OPT-2 / OPT-3`）；
- **自定义方案 D（Custom Counter-Proposal）入口**：
  - 人类可直接输入自己的折中思路与理由；
  - **防歧义校验闸门**：方案 D 不会直接粗暴入库，而是先由当前用户的个人 Agent 做 **1 轮极速防歧义检查**（检测是否留有未闭环的边界，如“你说兼容老版本，是指兼容 30 天还是永久？”），确认无歧义后再回写 `Run` 并自动通知受影响方复核；
- **僵局 5 分钟微对齐兜底**：若同一张决策卡经历 **2 轮异步反提/驳回仍未达成一致**，系统自动将卡片置为 `MICRO_SYNC_RECOMMENDED`，一键生成 1 页《5 分钟微对齐简报》（只列 1 个待决问题、双方底线与已查明的代码事实），私聊发给涉及的 2–3 人建议立刻口头/语音拍板；拍板后任意一方把结论录入并由其余参与人一键确认即可关闭卡片。

#### C. Zero-Translation 规范展示与签收机制

所有冲突解决后，Control Plane 编译出本 `Run` 对应的**权威规范变更集（Canonical Spec Delta）**与**完整生效规范视图**：

- **严格逐字一致**：所有成员看到的条款正文 100% 相同，杜绝个人 Agent 改写造成“甲乙理解不一致”。
- **结构化个性导航层（叠加在原文之上的只读元数据）**：
  - **与我相关高亮（Relevance Filter）**：自动高亮与当前用户 `ownedModules` / `tasks` / `contracts` 绑定的条款；
  - **原条款旁挂 Diff 批注**：若某条款修改了你原 `GrillTree` 中的某条边界，或由你的 Agent 在 `tiered` / `autonomous_ratify` 模式下做了让步，直接在原条款侧边挂出结构化徽章：
    `[Agent 让步 · FLEXIBLE]` → `原边界(你的 Grill#3.2): "..."` → `依据: repo-auth@a1b2c3:src/jwt.ts:L42`；
  - **Give / Get 契约清单**：页侧固定列出“本 Run 你承诺交付的契约 + 你依赖别人交付的契约”。
- **显式签收门**：存在个人让步项、契约变更或被指派任务的成员，必须对相关条目点击显式签收后，该 `Run` 才允许冻结发布。

---

### 3.5 第四跳：短 Run 冻结与执行交付（Execution & Guardrails）

#### A. 跨 Run 并发与重叠预检（借鉴 Orca 多 Run + DAG）

一个 `Space` 同时允许存在多个处于不同生命周期的 `Run`（例如 `RUN-101 登录改造` 正在执行，`RUN-102 埋点重构` 正在对齐，`RUN-103 紧急修复` 正在 Grill）：

- 在任意 `Run` 进入**冻结前（Pre-Freeze Gate）**，Guard 引擎扫描所有处于 `FROZEN_EXECUTING` 的其他 `Run`，比对 `ownedPaths`、`touchedModules` 与 `contractIds`：
  - **无重叠**：直接冻结开工，零等待；
  - **存在路径/契约重叠**：自动弹出 `CrossRunOverlapWarning`，要求 DRI 在冻结前二选一：① 声明 Run 间依赖（`dependsOnRunIds: ["RUN-101"]`，等上游完成后自动解锁）；② 调整切片边界消除重叠后重新冻结。
- 同仓库内的并行任务，通过 **Orca / Git Worktree 隔离**（每任务独立分支与工作树）彻底避免本地文件踩踏。

#### B. 短 Run 冻结纪律（消除 v0.20 审核活锁）

一旦 `Run` 状态流转为 `FROZEN_EXECUTING`：
- 本 `Run` 的权威条款、接口契约与任务边界**不可原位修改**，绝不因其他人的提交或离线触发全队暂停或重新取证；
- **执行中轻量信号（非破坏性）**：
  - `FLAG_FOLLOWUP`：开发或测试过程中发现新需求、边缘优化或非阻断型契约改进建议 → 写入当前 Run 日志，并**自动聚合为关联的下个草稿 Run（`parentRunId`）的初始上下文**；
  - `FATAL_BLOCKER`：发现致命架构假设错误导致本 Run 无法按契约交付 → 标红告警给对应 DRI 与 Run Sponsor，由人类显式决定是否 `ABORT_AND_REALIGN`（中止当前 Run 并带着已查明的新事实立即派生替代 Run）。

#### C. 语言无关验收护栏

彻底废弃现版 [mock.ts](../vibe-git/apps/cli/src/mock.ts) 中硬编码的 `node --test` 与单仓 `git merge-base` 假设：

1. **契约验证命令声明化**：每个 `InterfaceContract` 与 `WorkstreamTask` 显式声明适用于自身语言栈的 `verificationCommands`（如 `pytest tests/contract/`、`go test ./internal/auth/...`、`cargo test`、`npm test`），客户端执行后上报退出码、命令哈希与摘要日志作为 `CompletionEvidence`。
2. **自动化路径所有权越界检查**：研发通过 MCP/CLI 提交 `task_done` 前，客户端自动执行 `git diff --name-only <baseSha>...HEAD`，对照任务的 `ownedPaths` 与 `excludedPaths`：
   - 触碰 `excludedPaths` 或超出 `ownedPaths` 未经声明的共享文件 → 阻止静默完成，要求要么回退无关改动，要么发起一次轻量越界说明让受影响模块 Owner 确认。

---

## 4. 核心领域数据模型与事件溯源规范

### 4.1 实体关系图（ER Diagram）

```mermaid
erDiagram
    SPACE ||--o{ MEMBER : contains
    SPACE ||--o{ REPOSITORY_MIRROR : indexes
    SPACE ||--o{ RUN : orchestrates
    SPACE ||--o{ DECISION_LEDGER_ENTRY : appends
    SPACE ||--o{ CANONICAL_CLAUSE : maintains
    MEMBER ||--o| COMPUTE_BACKEND : configures
    RUN ||--o{ GRILL_TREE : collects
    RUN ||--o{ NEGOTIATION_ROUND : runs
    RUN ||--o{ DECISION_CARD : escalates
    RUN ||--o{ INTERFACE_CONTRACT : freezes
    RUN ||--o{ WORKSTREAM_TASK : spawns
    RUN ||--o{ RUN_DEPENDENCY : depends_on
    DECISION_CARD ||--o| DECISION_LEDGER_ENTRY : commits
    DECISION_LEDGER_ENTRY ||--o{ CANONICAL_CLAUSE : updates_or_supersedes
    WORKSTREAM_TASK ||--o{ TASK_SIGNAL : emits
    WORKSTREAM_TASK ||--o{ COMPLETION_EVIDENCE : verifies
```

### 4.2 核心 TypeScript 协议接口（vNext Schema 草案）

```typescript
export type MemberKind = "code" | "stakeholder";
export type DomainRole = "pm" | "design" | "frontend" | "backend" | "mobile" | "infra" | "qa" | "lead";
export type DelegationMode = "strict" | "tiered" | "autonomous_ratify";
export type EpistemicTier = "HARD" | "FLEXIBLE" | "DELEGATED" | "OPEN_Q";

export interface Member {
  id: string;
  spaceId: string;
  displayName: string;
  kind: MemberKind;
  roles: DomainRole[];
  ownedModuleIds: string[];
  defaultDelegationMode: DelegationMode;
  imHandles?: { feishu?: string; wecom?: string; dingtalk?: string; slack?: string };
  computeBackend: MemberComputeBackendConfig;
}

export type ComputeProviderKind = "api_key" | "codex_local" | "orca_orchestration";

export interface MemberComputeBackendConfig {
  primary: ComputeBackendSpec;
  fallback?: ComputeBackendSpec | null; // 例：本机 Codex/Orca 离线时可选回退个人 BYOK
}

export interface ComputeBackendSpec {
  kind: ComputeProviderKind;
  // api_key: 仅存控制面加密保险库引用 ID，绝不返回明文
  credentialVaultRef?: string;
  provider?: "openai" | "anthropic" | "google" | "openai_compatible";
  model?: string;
  baseUrl?: string;
  // orca_orchestration: 支持 Orca 列表全部代理（claude / codex / gemini / ...）
  orcaAgentId?: string;
  orcaEnvironment?: string;
  // 本机 runner 绑定标识
  localRunnerNodeId?: string;
}

/** 稳定事实锚点：彻底取代易碎的原文精确子串校验 */
export type FactAnchor =
  | { kind: "clause"; clauseId: string; revision: number }
  | { kind: "grill"; grillTreeId: string; nodeId: string }
  | { kind: "code"; repoId: string; commitSha: string; path: string; startLine: number; endLine: number }
  | { kind: "doc"; docId: string; revision: number; sectionId: string };

/** 阶段 1 产物：每人跑完本地 grill-me 后冻结的边界决策树 */
export interface GrillTree {
  id: string;
  runId: string;
  ownerMemberId: string;
  revision: number;
  delegationMode: DelegationMode;
  nodes: BoundaryNode[];
  attachedDocIds: string[];
  frozenAt: string;
  sha256: string;
}

export interface BoundaryNode {
  id: string;               // 稳定节点 ID，如 "G-PM-01"
  parentId: string | null;
  domain: DomainRole;
  statement: string;        // 经 grill-me 消除歧义后的清晰边界陈述
  tier: EpistemicTier;
  targetDomain?: DomainRole;// 当 tier === "OPEN_Q" 时指向待回答领域
  rationale?: string;
  supportingAnchors: FactAnchor[];
}

/** 阶段 2 产物：Agent ↔ Agent 结构化协商消息 */
export type NegotiationMessageKind =
  | "CLARIFY_QUERY"
  | "QUERY_RESPONSE"
  | "CHALLENGE"
  | "CONCESSION_PROPOSAL"
  | "CONTRACT_DRAFT"
  | "ASK_HUMAN"
  | "HUMAN_REPLY";

export interface NegotiationMessage {
  id: string;
  runId: string;
  round: number;
  kind: NegotiationMessageKind;
  fromActor: { type: "coordinator" | "member_agent" | "human"; memberId?: string };
  toActors: Array<{ type: "coordinator" | "member_agent" | "human"; memberId?: string }>;
  subject: string;
  body: string;
  anchors: FactAnchor[];
  concessionRecord?: {
    originalGrillNodeId: string;
    originalTier: EpistemicTier;
    proposedChange: string;
    requiresExplicitSignoff: boolean;
  };
  inReplyToId?: string;
  createdAt: string;
}

/** 阶段 3 产物：分域升级决策卡 */
export type DecisionCardStatus =
  | "OPEN"
  | "VALIDATING_CUSTOM_OPTION" // 方案 D 正在经本地 Agent 做防歧义检查
  | "AWAITING_COSIGN"
  | "MICRO_SYNC_RECOMMENDED"   // 异步 2 轮僵持，已生成 5 分钟微对齐简报
  | "RESOLVED"
  | "DISMISSED";

export interface DecisionCard {
  id: string;
  runId: string;
  domain: DomainRole;
  title: string;
  summary: string;
  evidenceAnchors: FactAnchor[];
  approverMemberIds: string[];    // 领域 DRI
  cosignerMemberIds: string[];    // 影响方共签人
  tieBreakerMemberId: string;     // 僵局仲裁者（Run Sponsor）
  options: Array<{ id: string; label: string; tradeOffs: string; effortDelta?: string }>;
  recommendedOptionId: string;
  customOptionD?: {
    authorMemberId: string;
    statement: string;
    rationale: string;
    ambiguityCheckPassed: boolean;
    ambiguityNotes?: string;
  };
  asyncBounceCount: number;       // >= 2 自动触发 MICRO_SYNC_RECOMMENDED
  microSyncBriefMarkdown?: string;
  selectedOutcome?: {
    choice: "preset" | "custom_d" | "micro_sync";
    optionId?: string;
    finalStatement: string;
    rationale: string;
    decidedByMemberIds: string[];
    decidedAt: string;
  };
  status: DecisionCardStatus;
}

/** 阶段 3/4 持久化核心：双视图事件溯源规范（E3） */
export interface DecisionLedgerEntry {
  id: string;                     // 不可变 ADR ID，如 "ADR-0042"
  spaceId: string;
  runId: string;
  sourceCardId?: string;
  domain: DomainRole;
  title: string;
  context: string;
  decision: string;
  rejectedAlternatives: Array<{ option: string; reason: string }>;
  rationale: string;
  decidedByMemberIds: string[];
  supersedesDecisionIds: string[];
  affectedClauseIds: string[];
  evidenceAnchors: FactAnchor[];
  revisitCondition?: string;      // 什么前提变化时需要重审该决策
  createdAt: string;
}

export interface CanonicalClause {
  clauseId: string;               // 稳定逻辑路径，如 "AUTH.LOGIN.SESSION_TTL"
  spaceId: string;
  moduleId: string;
  title: string;
  canonicalText: string;          // 唯一权威正文（Zero-Translation）
  status: "ACTIVE" | "DEPRECATED" | "SUPERSEDED";
  revision: number;
  lastDecisionId: string;         // 指向最新修改它的 ADR
  historyDecisionIds: string[];
  ownerMemberIds: string[];
  updatedAt: string;
}

/** 并发 Run 与冻结执行（B2 + F1 + F2） */
export type RunStatus =
  | "GRILLING"
  | "NEGOTIATING"
  | "AWAITING_DECISIONS"
  | "AWAITING_SIGNOFF"
  | "OVERLAP_BLOCKED"
  | "FROZEN_EXECUTING"
  | "COMPLETED"
  | "ABORTED";

export interface Run {
  id: string;
  spaceId: string;
  title: string;
  objective: string;
  sponsorMemberId: string;        // 议题负责人（兼僵局终裁与 Coordinator 算力承担者）
  participantMemberIds: string[];
  parentRunId?: string | null;    // 由上一 Run 的 FLAG_FOLLOWUP 派生
  dependsOnRunIds: string[];      // 跨 Run DAG 依赖
  status: RunStatus;
  negotiationConfig: { maxRounds: number; softOfflineTimeoutSec: number; tokenBudget: number };
  currentRound: number;
  specSnapshotRevision: number;
  createdAt: string;
  frozenAt?: string | null;
  completedAt?: string | null;
}

export interface WorkstreamTask {
  id: string;
  runId: string;
  assigneeMemberId: string;
  repoId?: string | null;         // Stakeholder 任务可无 repoId
  worktreeBranch?: string | null;
  title: string;
  clauseIds: string[];            // 挂载权威规范条款，不重复抄写防漂移
  contractIds: string[];
  dependencies: Array<{ upstreamTaskId: string; mode: "HARD" | "CONTRACT"; contractId?: string }>;
  ownedPaths: string[];
  excludedPaths: string[];
  verificationCommands: string[]; // 语言无关自定义验证命令
  status: "PENDING" | "READY" | "IN_PROGRESS" | "BLOCKED" | "AWAITING_VERIFY" | "DONE";
  followUpFlags: Array<{ id: string; summary: string; anchors: FactAnchor[]; createdAt: string }>;
  completionEvidence?: {
    baseSha: string;
    headSha: string;
    changedPaths: string[];
    ownershipViolations: string[];
    commandResults: Array<{ command: string; exitCode: number; summary: string }>;
    verifiedAt: string;
  };
}
```

### 4.3 现行规范单向导出到 Git（可选同步机制）

Control Plane 为唯一写入权威（彻底避免多 Run 并发改 Markdown 产生 Git 合并冲突），但可配置自动化单向导出器，在每次 `Run` 冻结写入 `DecisionLedgerEntry` 后，自动向指定分支（如 `docs/vibe-git-spec`）提交只读快照：
- `docs/spec/<moduleId>.md`：由 `CanonicalClause` 树确定性渲染，每节头部附 `<!-- clause: AUTH.LOGIN.SESSION_TTL | rev: 3 | adr: ADR-0042 -->`；
- `docs/decisions/ADR-0042.md`：对应不可变决议记录。

---

## 5. 核心状态机定义

### 5.1 Run 生命周期状态机

```mermaid
stateDiagram-v2
    [*] --> GRILLING : 负责人创建 Run + 邀请参与者
    GRILLING --> NEGOTIATING : 必需参与者提交冻结 GrillTree
    NEGOTIATING --> NEGOTIATING : Round k -> k+1 (仍有可收敛项且未触熔断)
    NEGOTIATING --> AWAITING_DECISIONS : 存在 HARD 冲突 / 轮次上限 / 无进展熔断
    NEGOTIATING --> AWAITING_SIGNOFF : 零冲突收敛，生成权威规范与契约草案
    AWAITING_DECISIONS --> NEGOTIATING : 决策卡解决或方案 D 通过校验，触发最终编译校验
    AWAITING_DECISIONS --> AWAITING_SIGNOFF : 全部决策卡已解决且无需再协商
    AWAITING_SIGNOFF --> AWAITING_DECISIONS : 成员拒绝签收（针对某让步/条款提出异议）
    AWAITING_SIGNOFF --> OVERLAP_BLOCKED : 全员签收通过，但跨 Run 预检发现路径/契约重叠
    AWAITING_SIGNOFF --> FROZEN_EXECUTING : 全员签收通过且无重叠（写 ADR 账本 + 锁定）
    OVERLAP_BLOCKED --> FROZEN_EXECUTING : 声明 Run DAG 依赖并等待上游释放 / 调整边界通过
    FROZEN_EXECUTING --> COMPLETED : 全部 Task 通过护栏验收并人工确认完成
    FROZEN_EXECUTING --> ABORTED : 出现 FATAL_BLOCKER，DRI 显式中止并派生新 Run
    GRILLING --> ABORTED : 负责人取消 Run
    NEGOTIATING --> ABORTED : 负责人取消 Run
    COMPLETED --> [*]
    ABORTED --> [*]
```

### 5.2 混合算力异步调度状态机（解决 BYOK 与本机离线混跑）

当 Coordinator 在某一轮向 N 个成员 Agent 扇出 `Query / Challenge` 时，每个子作业（`NegotiationDispatchJob`）独立运转，互不阻塞：

```mermaid
stateDiagram-v2
    [*] --> DISPATCHING : Coordinator 派发定向 Query
    DISPATCHING --> RUNNING_SERVER_PROXY : 成员主算力为 api_key (BYOK)
    DISPATCHING --> RUNNING_LOCAL_RUNNER : 成员为 codex_local / orca 且 Runner 在线
    DISPATCHING --> QUEUED_OFFLINE : 成员为本地算力且当前离线
    QUEUED_OFFLINE --> RUNNING_SERVER_PROXY : 成员配置了 BYOK Fallback 自动降级
    QUEUED_OFFLINE --> WAITING_WAKEUP : 超过软超时(如 15 分钟) → IM 私聊推提醒卡
    WAITING_WAKEUP --> RUNNING_LOCAL_RUNNER : 成员开机连上 Runner
    WAITING_WAKEUP --> RUNNING_SERVER_PROXY : 成员在 Web 临时切 BYOK 接管
    RUNNING_SERVER_PROXY --> PAUSED_ASK_HUMAN : 触发 DelegationPolicy 拦截，发 ask
    RUNNING_LOCAL_RUNNER --> PAUSED_ASK_HUMAN : 触发 DelegationPolicy 拦截，发 ask
    PAUSED_ASK_HUMAN --> RUNNING_SERVER_PROXY : 真人回复 reply
    PAUSED_ASK_HUMAN --> RUNNING_LOCAL_RUNNER : 真人回复 reply
    RUNNING_SERVER_PROXY --> COMPLETED : 返回结构化答复与锚点
    RUNNING_LOCAL_RUNNER --> COMPLETED : 返回结构化答复与锚点
    WAITING_WAKEUP --> TIMED_OUT_ESCALATED : 超过硬超时 → 标为缺失方，交由负责人决定等待或剥离
```

---

## 6. 算力适配层与客户端协议（`MemberComputeBackend` + MCP + Orca）

### 6.1 统一算力适配器接口

所有个人 Agent 回合与 Coordinator 回合都通过同一套抽象调用，彻底解除对 Codex 单一工具的强绑定：

```typescript
export interface ComputeTurnRequest {
  turnId: string;
  actorRole: "coordinator" | "member_proxy" | "local_grill" | "ambiguity_checker";
  systemPrompt: string;
  inputPayload: unknown;
  outputSchema: Record<string, unknown>; // 强 JSON Schema 约束
  readOnlyTools: Array<"query_central_index" | "get_clause" | "get_adr" | "get_grill_node">;
  maxTokens: number;
  timeoutMs: number;
}

export interface ComputeTurnResult {
  status: "completed" | "ask_human" | "failed" | "timeout";
  structuredOutput?: unknown;
  humanAsk?: { question: string; contextAnchors: FactAnchor[]; suggestedOptions?: string[] };
  tokenUsage?: { input: number; output: number; provider: string; model: string };
  error?: string;
}

export interface MemberComputeAdapter {
  readonly kind: ComputeProviderKind;
  checkAvailability(memberId: string): Promise<{ online: boolean; detail: string }>;
  executeTurn(memberId: string, req: ComputeTurnRequest): Promise<ComputeTurnResult>;
  cancelTurn(turnId: string): Promise<void>;
}
```

#### 三种内置适配器的落地方式

1. **`api_key`（个人 BYOK 服务端代理）**
   - 凭据使用信封加密（Envelope Encryption：空间主密钥 KEK 从环境变量/KMS 注入，每个成员独立 DEK 加密其 Key 存入数据库），仅在内存中解密执行对应成员的回合；
   - 原生支持 OpenAI / Anthropic / Gemini / 任意 OpenAI-Compatible 端点（涵盖 DeepSeek、Qwen、公司自建 vLLM/LiteLLM）；
   - PM、设计、QA 在 Web 端跑 `grill-me`、方案 D 校验与 24h 异步协商全部走此通道。
2. **`codex_local`（本机 Codex CLI / App Server 适配器）**
   - 复用现有 [codex.ts](../vibe-git/apps/cli/src/codex.ts) 的只读沙盒执行能力（`--sandbox read-only --output-schema`），通过长连接 WebSocket 接入自托管控制面；
   - **严格隔离**：本机 Runner 只接取 `targetMemberId === self` 的个人协商任务（及当自己是某 Run 负责人时该 Run 的 Coordinator 任务），绝不再承接陌生队友的审核作业。
3. **`orca_orchestration`（Orca 编排适配器）**
   - 桥接本地或配对服务器上的 `orca orchestration` 能力（`run-create` / `worker-start --agent <agent>` / `ask` / `reply` / `send` / `worker-read`）；
   - 通过 `--agent <agent>` 直接解锁 **Orca 列表中的全部代理类型**（Claude Code、Codex、Gemini/Antigravity 等）；
   - 执行期天然复用 Orca 的 `--worktree new-child` 隔离能力与事件唤醒机制，免去重复造进程管理轮子。

### 6.2 研发侧开放 MCP 工具集（兼容 Cursor / Claude Code / Codex / Trae / Antigravity）

研发侧无需被强制托管运行，安装轻量本地 MCP Server + `vibe-git` / `vibe-grill` Skill 后即可在自己日常 IDE 内完成全流程：

| MCP Tool 名称 | 所属阶段 | 功能与约束 |
| :--- | :--- | :--- |
| `vibe_run_context` | `Human → Agent` | 拉取当前 Run 目标、现行相关 `CanonicalClause`、关联 ADR 与中心索引摘要，供本地 `grill-me` 查事实防重问 |
| `vibe_grill_prepare` | `Human → Agent` | 本地冻结一份 `GrillTree` 草稿，返回 `submission_id`、`sha256` 与结构化预览（防重新生成漂移） |
| `vibe_grill_submit` | `Human → Agent` | 经人类确认后按 `submission_id + sha256` 幂等提交冻结 `GrillTree` 与 `DelegationPolicy` |
| `vibe_inbox_list` | `Agent → Human` | 拉取待本人处理的 `ask`、决策卡与签收单（可由 IDE `SessionStart / UserPromptSubmit` Hook 轻量提示数量） |
| `vibe_spec_read` | `Agent → Human` | 拉取 Zero-Translation 权威规范原文 + 与本人相关的高亮锚点及让步 Diff 批注 |
| `vibe_task_pull` | `Execution` | 拉取已冻结的个人任务包、权威条款引用、冻结契约、路径所有权与验证命令 |
| `vibe_task_flag_followup` | `Execution` | 执行中上报非致命发现（自动沉淀为下个关联 Run 草案，不中断当前 Run） |
| `vibe_task_report_blocker` | `Execution` | 执行中上报致命阻塞（通知 DRI 决定是否中止重对齐） |
| `vibe_task_verify_and_done` | `Execution` | 自动运行契约验证命令 + `git diff` 路径所有权检查，回传 `CompletionEvidence` 并由人确认完成 |

---

## 7. 中心统一只读索引与 RAG 引擎（Central Mirror / RAG）

为了彻底消除 v0.20 中“队长 20 行摘要盲人摸象”与“`splitByBytes` 截断导致原文子串校验必挂”的历史缺陷，控制面内置独立的只读知识子系统：

### 7.1 多仓代码只读镜像层

- **同步机制**：在控制面受限数据目录下维护各业务仓库的 `--bare` / 只读工作副本，支持 GitHub/GitLab/Gitea Webhook 增量拉取 + 定时保底同步（仅需 Read-Only Deploy Key / Access Token）。
- **三层检索工具（供 Coordinator 与各成员 Proxy Agent 只读调用）**：
  1. **结构目录与依赖图谱**：按仓库与模块返回准确目录树、接口声明文件、OpenAPI/Proto/TS 类型定义清单；
  2. **确定性符号/文本精确检索（Ripgrep / AST 索引）**：按标识符、路由、类型名精确返回 `repo@sha:path:Lstart-Lend` 与局部代码片段（单次调用受文件数与行数上限约束）；
  3. **语义向量检索（RAG）**：按函数/类/章节切块建立向量索引，用于回答“现有系统哪里处理了会话续期？”这类模糊语义查证。

### 7.2 非代码文档（PRD / 设计说明）条款化索引

- 上传或同步进控制面的 Markdown / PRD / 设计规范，在入库时按 **Markdown AST 标题层级与段落**切分（绝不按字节硬切），自动分配稳定 `doc@rev#sec2.1` 锚点；
- 所有协商冲突、决策卡证据与 ADR 账本一律引用结构化 `FactAnchor` 并在服务端校验锚点存在性，彻底根除原文精确子串匹配脆弱问题。

### 7.3 中心镜像与本地未提交代码的边界说明

- **对齐阶段**：所有 `Agent ↔ Agent` 协商严格以中心镜像的受控基线分支（如 `main` / `develop`）为准，保证所有参与者面对同一份客观基线；
- **执行阶段**：遵循短 Run 冻结原则（F1），无需在执行中途高频扫描全队本地未提交文件；仅在研发提交 `vibe_task_verify_and_done` 时，由研发本机 MCP 一次性采集该任务的 `baseSha..headSha` 与 `git diff` 证据。

---

## 8. 异步通知与防刷屏网关（IM Event Webhook）

大公司痛点之一是“建了一堆机器人群，每天 99+ 条垃圾消息，最后全员免打扰”。本系统采用**严进严出的私聊单卡策略**：

1. **绝不建“协商过程广播群”**：`Agent ↔ Agent` 的第 1–3 轮查询、查代码、软假设收敛全部静默写入 `Run` 时间线，**零 IM 推送**。
2. **仅四类高优事件触发一对一私聊卡片**（支持飞书 / 企微 / 钉钉 / Slack Webhook Adapter）：
   - `HUMAN_ASK_REQUIRED`：你的 Agent 在协商中撞上你的 `DelegationPolicy` 红线，需要你回答 1 个明确问题；
   - `DECISION_CARD_ASSIGNED`：有一张属于你负责领域的真冲突决策卡（或 5 分钟微对齐简报）待你拍板；
   - `SIGNOFF_READY`：某 Run 已收敛完成，等待你签收权威规范（卡片摘要标明“涉及你 N 处让步 / M 份契约”）；
   - `LOCAL_RUNNER_OFFLINE`：你的本地算力（Codex/Orca）已离线超 15 分钟导致一条协商查询排队，提示上线或临时切 BYOK。
3. **聚合防抖与一次性深链**：同用户在 3 分钟窗口内针对同一 Run 的多条待办合并为 1 张卡片；卡片按钮带短期一次性票据直达对应决策卡或条款高亮锚点，点击即处理，无需在菜单里翻找。

---

## 9. 安全模型、隐私边界与边界风险应对清单

### 9.1 纵深安全边界

1. **Prompt Injection 防御**：中心代码镜像里的代码注释、外部 PRD、成员提交的 `GrillTree` 文本全部视为**不可信数据（Untrusted Data）**，通过明确 XML 数据边界包裹，且协商期间所有 Agent 仅挂载**只读查询工具**，无写文件、无 Shell 执行权限。
2. **个人算力密钥与账单隔离**：控制面数据库加密存储个人 BYOK 密钥；任何 `executeTurn` 调用必须显式校验 `billingMemberId === targetActorMemberId`（Coordinator 回合校验 `billingMemberId === run.sponsorMemberId`），并记录按人、按 Run 的 Token 审计日志。
3. **自托管零外泄**：Docker/单二进制部署于公司内网或团队自有主机，代码镜像、ADR 决议库与个人密钥全部落在自有存储卷内，不经过第三方中转 SaaS。

### 9.2 关键边界用例与风险应对矩阵（Edge Cases & Failure Modes）

| # | 真实场景风险 / 边界用例 | 架构级应对方案 |
| :--- | :--- | :--- |
| **R1** | **本地 `grill-me` 访谈疲劳**（成员嫌问太多不愿用） | ① 事实先查后问，查得到绝不问；② 严格按角色域剪枝；③ 简单小需求支持“快速模式（仅 1–2 轮核心边界确认）”，并支持成员一键对非核心分支点“全部按推荐放权（DELEGATED）”。 |
| **R2** | **Agent 间陷入“客套死循环”或“迎合幻觉（Sycophancy）”** | ① Coordinator 明确禁止客套发言，强制 JSON Schema 结构化输出；② 超过 3 轮或连续 1 轮无新增事实/未消解冲突立即熔断升级人类；③ `HARD` 节点在协议层做代码级写保护，任何模型输出试图覆盖 `HARD` 会被服务端 Schema 校验直接拦截拒绝。 |
| **R3** | **人类提的“自定义方案 D”重新引入模糊歧义** | 方案 D 提交时状态先入 `VALIDATING_CUSTOM_OPTION`，强制过一轮个人 Agent 防歧义检查（确认边界、受影响方与验收标准）并回显给人确认，才允许回写 `Run` 供影响方复核。 |
| **R4** | **使用本机 Codex/Orca 的成员长期离线或请假** | 非阻塞扇出让在线分支先跑完；超软超时发 IM 提醒并支持 Web 一键临时切 BYOK 接管；若长期无响应，Run 负责人可在决策层指定代理 DRI 或将该非关键成员移出本轮必选清单（操作记入 ADR 审计）。 |
| **R5** | **多人用不同模型（如 PM 用 GPT、后端用 Claude）导致风格/格式漂移** | 所有跨 Agent 边界通信与输出均强制受严格 JSON Schema + `FactAnchor` 存在性校验约束；权威规范最终由中立 Coordinator 统一编译为单一份 `CanonicalClause` 树，天然屏蔽模型异构带来的格式漂移。 |
| **R6** | **同一模块被两个并发 Run 同时修改引发代码冲突** | 冻结前必经 `OVERLAP_BLOCKED` 跨 Run 预检（按 `ownedPaths` + `moduleIds` + `contractIds` 扫描）；发现碰撞必须声明 Run DAG 串行依赖或重新切分边界，不把冲突留到最后合代码。 |
| **R7** | **执行中发现原契约有漏字段，但当前 Run 已冻结** | 区分两类：① **非致命**（可降级兼容或下一迭代补齐）→ `FLAG_FOLLOWUP` 自动攒成关联下个 Run 草案，绝不打断全队；② **致命**（完全写不下去）→ `FATAL_BLOCKER` 告警 DRI 显式中止当前 Run，带着新事实派生新 Run（短 Run 拆小后此类返工代价极低）。 |
| **R8** | **研发代码改越界（改了别人的共享文件）或路径绕过（`../`、符号链接）** | 路径所有权检查器先对所有路径执行规范化（解析相对路径与符号链接，支持规范化 glob 匹配），对 `git diff --name-only <baseSha>...HEAD` 逐条校验；未申报越界自动阻断 `task_done`，强制补确认或回退。 |
| **R9** | **ADR 决议库随项目变大越来越庞大，检索变慢或上下文超限** | `CanonicalClause` 树只存当前 `ACTIVE` 条款（按 `moduleId` 分区），检索默认只拉取与本 Run 相关的模块条款 + 最近关联的活跃 ADR；`DEPRECATED / SUPERSEDED` 条款归档冷存，仅在显式“历史溯源查询”时按需召回。 |
| **R10** | **Run 发起人承担 Coordinator 算力时遇到超大规模 Run 爆预算** | 每个 Run 创建时必须显式设定 `tokenBudget` 软/硬上限；达到 80% 预警，达到 100% 优雅止损并将当前已收敛结果与剩余待决项转为人类决策卡，绝不出现失控账单。 |

---

## 10. 基于现有 `vibe-git/` 代码库的资产盘点与分期实施路线

### 10.1 现有 v0.20 代码资产复用、改造与退役清单

本规格书并非推倒一切重来，而是精准保留 v0.20 已验证的工程基石、剥离过重或已不匹配的旧状态机：

| 处理方式 | 现有路径（相对于仓库根目录） | 说明 |
| :--- | :--- | :--- |
| **直接复用** | `vibe-git/apps/host/src/events/hub.ts`、`vibe-git/apps/host/src/v20/runtime-secrets.ts` | 事件总线骨架、密钥哈希与安全工具函数可直接延续 |
| **直接复用** | `vibe-git/apps/web/src/canvas/`（`@xyflow/react` 拓扑 + 甘特 + 右侧抽屉壳） | 现有全屏石墨色画布与抽屉交互架构非常适合承载多 `Run` 拓扑与右侧决策卡/规范高亮 |
| **改造升级** | `vibe-git/packages/protocol/src/v20.ts` | 演进为 `v30` 协议包，新增 `GrillTree`、`DelegationPolicy`、`NegotiationMessage`、`DecisionCard`、`DecisionLedgerEntry`、`CanonicalClause`、`MemberComputeBackend` |
| **改造升级** | `vibe-git/apps/cli/src/codex.ts` | 抽象为 `MemberComputeAdapter` 中的 `codex_local` 实现，并并列新增 `api_key` 与 `orca_orchestration` 适配器 |
| **改造升级** | `vibe-git/apps/cli/src/local-panel.ts`、`local-chat.ts` | 演进为研发本地 MCP Server + `vibe-grill` Skill；Web 端内嵌对话改为支持 PM/设计零安装直连控制面 |
| **彻底退役** | `vibe-git/apps/host/src/v20/service.ts` 中的单 Stage 锁、`selectAuditNode` 跨成员借额度池、`NEEDS_EVIDENCE` / `resetReviewEvidence` 中途全队重取证状态机、`splitByBytes` + 原文子串强校验 | 由多并发 `Run` + 个人算力隔离 + 中心只读索引 + 短 Run 冻结期制彻底替代 |
| **彻底退役** | `vibe-git/apps/cli/src/mock.ts` 中写死的 `node --test` 与单仓祖先链校验 | 由契约自定义验证命令 + 语言无关 `git diff` 路径越界检查替代 |
| **彻底退役** | 强制依赖 Cloudflare Quick Tunnel 作为唯一主连接模式 | 退居为“单机本地快速试用”的可选辅助工具，正式生产统一走 Docker/单二进制自托管常驻控制面 |

### 10.2 四期可拆分落地路线图（Phased Roadmap）

建议按以下 4 个里程碑渐进交付，每一期都独立可验证、可投入小队试用：

#### Phase 1：对齐协议内核与 Web 闭环（核心价值验证）
- **交付内容**：
  - 自托管控制面基础镜像（Docker + 单机本地一键启动，SQLite WAL + WebSocket 实时事件 + 加密凭据保险库）；
  - 多并发 `Run` 状态机、分域 DRI 权限路由、`GrillTree` 冻结接口与三模式 `DelegationPolicy`；
  - `api_key (BYOK)` 算力适配器 + 中立 Coordinator 有界协商引擎（≤3 轮 + 熔断器）；
  - Web 端零安装 `grill-me` 访谈工作台、结构化决策卡（含方案 D 防歧义校验 + 5 分钟微对齐简报）、**Zero-Translation 统一规范高亮与让步批注视图**；
  - 不可变 **ADR 决议账本 + `clause_id` 现行规范树**。
- **阶段验收标准**：1 名 PM + 1 名设计 + 2 名研发（零本地 CLI 安装，全员填个人 API Key）完成一个真实跨职能需求从 `grill-me` → 自动协商消解伪冲突 → 分域拍板 → Zero-Translation 签收并沉淀 ADR 的完整闭环。

#### Phase 2：中心只读多仓镜像与 RAG 事实取证
- **交付内容**：
  - 多仓 Git 只读镜像同步服务 + Ripgrep/AST 符号查询 + 向量 RAG 索引；
  - Markdown/PRD AST 章节解析器与稳定 `FactAnchor` 校验器；
  - 将中心只读查询工具正式挂载给 Coordinator 与各成员 Proxy Agent（覆盖 `grill-me` 查事实阶段与 `Agent ↔ Agent` 协商阶段）；
  - 现行规范与 ADR 单向只读导出到 Git 分支。
- **阶段验收标准**：跨前后端两个独立仓库的对齐 `Run` 中，Coordinator 与成员分身能准确引用 `repo@sha:path:line` 指出已有代码冲突并生成真实可落地的 `InterfaceContract`。

#### Phase 3：研发开放协议生态（MCP + Orca + 本地算力 + 轻护栏）
- **交付内容**：
  - 开放本地 MCP Server + `vibe-grill` / `vibe-git` Skills（适配 Cursor / Claude Code / Codex / Trae / Antigravity）；
  - `codex_local` 与 `orca_orchestration` 个人算力适配器 + 混合在线/离线非阻塞调度器；
  - 跨 `Run` 路径/契约重叠预检与 Run DAG 依赖管理；
  - 语言无关 `verificationCommands` 执行与 `git diff` 路径所有权越界护栏、`FLAG_FOLLOWUP` / `FATAL_BLOCKER` 执行期信号。
- **阶段验收标准**：研发在自己惯用的 IDE 或 Orca 多 Worktree 环境中无缝完成 `grill-me` → 拉取冻结任务与契约 → 编码验证 → 上报完成，且越界修改共享文件时被自动拦截。

#### Phase 4：企业级异步触达与团队治理增强
- **交付内容**：
  - IM Event Webhook 网关（飞书 / 企微 / 钉钉 / Slack 私聊聚合单卡 + 一次性深链）；
  - 按人/按 Run 的 Token 消耗监控面板、预算熔断与审计日志；
  - 团队空间多租户/RBAC、PostgreSQL 存储驱动切换、以及 `v0.20` 历史数据只读归档迁移工具。
- **阶段验收标准**：5–10 人跨职能小队在不拉额外对齐会的情况下，连续 2 周并行跑通 5 个以上并发 `Run`，IM 零过程刷屏、待办响应闭环率可观测。
