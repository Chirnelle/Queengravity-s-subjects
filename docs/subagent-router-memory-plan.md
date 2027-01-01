# Subject Harness 运行数据采集、记忆沉淀、综合权重路由与防爆上下文技术方案

> **文档状态**：Architecture Design & Review Plan（本轮仅方案设计，不改动任何业务代码）
> **适用仓库**：`Subjects-of-Queengravity`（`v0.4.3`，Node `>=22.12.0`，Electron + Hub Daemon）
> **核心目标**：以无侵入 Middleware/拦截器模式，为现有 Subject Harness 补齐 **“运行数据采集（Telemetry） → 双层记忆沉淀（SQLite） → 综合权重动态分工（含真实付费与延迟调节） → 派发前预检 + 执行期防爆硬防线”** 的完整闭环，在主 Agent 上下文几乎零膨胀（≤200 tokens 定长路由卡片）的前提下，显著降低 subagent 爆上下文率与任务报错率。

---

## 1. 现有路由器架构盘点

经全量检索与源码审计，当前 Subject Harness 已具备较为完整的多供应商调度、DAG 编排、上下文压缩与基础熔断骨架，但各能力彼此割裂、缺乏历史任务级闭环记忆与防滚雪球预检。

### 1.1 现有核心模块与调用链路

```mermaid
flowchart TD
    Main["主 Agent (Antigravity)"] -->|PreInvocation Hook <5ms| Hook["plugin/.../subagent-reminder-hook.mjs"]
    Main -->|MCP 工具调用| MCP["scripts/hub-mcp-server.mjs"]
    MCP -->|offload_fast_task / delegate_heavy_subagent| Dispatch["src/hub/routes/dispatchRoutes.ts"]
    MCP -->|submit_and_wait / get_worker_capabilities| OrchRoute["src/hub/routes/orchestratorRoutes.ts"]
    OrchRoute --> OrchSvc["src/hub/orchestrator/adapters.ts (OrchestratorService)"]
    OrchSvc --> Dispatcher["src/hub/orchestrator/dispatcher.ts"]
    Dispatcher --> WorkerPool["src/hub/orchestrator/workerPool.ts (WorkerPool)"]
    Dispatcher -->|OrchestratorTaskBridge| TM["src/hub/taskManager.ts (TaskManager.run)"]
    Dispatch --> TM

    TM --> Plan["src/hub/routingPlan.ts (resolveRoutingPlan)"]
    Plan --> Classifier["src/hub/routing/taskClassifier.ts (classifyTaskProfile)"]
    Plan --> CostScorer["src/hub/costRouter.ts + routing/costScorer.ts"]
    Plan --> CB["src/hub/state/circuitBreaker.ts (sharedNodeCircuitBreaker)"]
    Plan --> Cooldown["src/hub/state/cooldownState.ts"]

    TM --> Loop["src/hub/execution/fallbackGuard.ts (executeCandidateLoop)"]
    Loop --> ApiExec["src/hub/execution/apiExecutor.ts (runApiCandidate)"]
    Loop --> WbExec["src/hub/execution/workbuddyExecutor.ts"]
    Loop --> QtExec["src/hub/execution/qoderTraeExecutor.ts"]
    Loop --> IdeExec["src/hub/execution/ideExecutor.ts"]

    ApiExec --> ApiAgent["src/hub/drivers/apiAgent.ts (runApiAgentTask)"]
    ApiAgent --> Tools["src/hub/drivers/apiAgentTools.ts (executeLocalToolCall)"]
    ApiAgent --> Compactor["src/hub/contextCompactor.ts (compactMessagesIfNeeded)"]

    Loop --> Finalize["fallbackGuard.ts (finalizeRunSuccess / finalizeRunFailure)"]
    Finalize --> Tel["src/hub/telemetry.ts (SubagentTelemetry)"]
    Finalize --> Ana["src/hub/analytics.ts (HubAnalyticsStore)"]
    Finalize --> Store["src/hub/stateStore.ts (hub-state.json)"]
```

| 层级 | 真实文件路径 | 核心类 / 函数 | 当前职责 |
| :--- | :--- | :--- | :--- |
| **MCP 入口 & Hook** | `scripts/hub-mcp-server.mjs`<br>`plugin/antigravity-subagent-hub/scripts/subagent-reminder-hook.mjs`<br>`plugin/antigravity-subagent-hub/hooks.template.json` | `handleOrchestratorTool` (`L955`)<br>`evaluatePreInvocation` (`L91`) | MCP 透传 `/_hub/offload`、`/delegate`、`/orchestrator/*`；`PreInvocation` hook 每轮本地读 JSON（<5ms）向主 Agent 注入一行可用 Worker 提示 |
| **统一派发漏斗** | `src/hub/routes/dispatchRoutes.ts`<br>`src/hub/taskManager.ts` | `TaskManager.run()` (`L521-1053`)<br>`runOffload` / `runDelegate` | **所有单次及 DAG 子任务的唯一收口**：解析策略、路径锁、watchdogs（deadline/stall）、调用 `resolveRoutingPlan` 与 `executeCandidateLoop` |
| **候选排序与路由** | `src/hub/routingPlan.ts`<br>`src/hub/routing/taskClassifier.ts`<br>`src/hub/routing/costScorer.ts`<br>`src/hub/costRouter.ts` | `resolveRoutingPlan` (`L2740`)<br>`gateNode` (`L2273`)<br>`rankCandidatesWithBreakdown` (`L535`)<br>`computeContextBudget` (`L424`)<br>`classifyTaskProfile` (`L241`)<br>`isModelFree` / `blendedModelCost` (`L730-742`) | 静态规则分类 `TaskType`；按 `WeightProfile`（`free_first` / `cheap_workhorse` / `single_target` 等）线性打分；按 `estimatedTokens <= window*maxPct - reserved` 过滤 |
| **DAG 编排与容错** | `src/hub/orchestrator/adapters.ts`<br>`src/hub/orchestrator/dispatcher.ts`<br>`src/hub/orchestrator/workerPool.ts`<br>`src/hub/orchestrator/faultClassifier.ts` | `OrchestratorService.getCapabilities` (`L2266`)<br>`WorkerPool.selectWorker` (`L157`)<br>`classifyOrchestratorFault` (`L113`) | 维护 Tiered Worker 槽位、执行 DAG 依赖、做 `worker_fault` vs `task_fault` 区分与验证（`src/hub/verify.ts` `ProjectVerifier`） |
| **API 执行与工具循环** | `src/hub/execution/apiExecutor.ts`<br>`src/hub/drivers/apiAgent.ts`<br>`src/hub/drivers/apiAgentTools.ts`<br>`src/hub/contextCompactor.ts` | `runApiCandidate` (`L166`)<br>`runApiAgentTask` (`L729`)<br>`executeLocalToolCall`<br>`compactMessagesIfNeeded` / `foldToolOutput` | 多轮 tool-calling 循环（默认 `maxTurns = 12`，上限 30）；本地文件读写/grep/cmd；多 API Key 槽位轮换；失败后走 `fallbackGuard.ts` |
| **熔断与持久化** | `src/hub/state/circuitBreaker.ts`<br>`src/hub/state/cooldownState.ts`<br>`src/hub/stateStore.ts`<br>`src/hub/analytics.ts`<br>`src/hub/telemetry.ts`<br>`src/hub/loopDeadlockDetector.ts` | `NodeCircuitBreakerRegistry`<br>`HubStateStore` (`hub-state.json`)<br>`HubAnalyticsStore` (`analytics.json`)<br>`FileBlackboardStore` (`runs/<id>/`)<br>`LoopDeadlockDetector` | 内存态节点 3 态熔断器（重启丢失）；JSON 原子写存配置与最近少量任务快照；时间分桶存汇总消耗；`loopDeadlockDetector` 仅用于 `Agy Official` 死循环升级检测 |
| **供应商配置与 HUD** | `src/hub/types.ts`<br>`src/hub/config.ts`<br>`src/hud/providerCards.ts`<br>`src/hub/routes/providerAuthRoutes.ts` | `ProviderConfig` (`L88`)<br>`ProviderModelSpec` (`L39`)<br>`UpdateProviderConfigInput` (`L108`) | 管理 `providers.json`、Multi-API Key 池、价格字段 `is_free` / `price_per_1m_in/out` 与 HUD 卡片保存 |

### 1.2 实测发现的 8 大核心缺口（基于源码证据）

1. **缺失“峰值上下文”与“上下文膨胀率”采集**：`apiAgent.ts` (`L881-888`) 的 `mergeUsage` 仅对所有轮次做 `totalUsage.input += u.input` 累加，丢弃了第 0 轮 `initial_input_tokens` 与单轮最高水位 `peak_context_tokens = max(turn.input)`，无法衡量多轮工具调用的滚雪球风险。
2. **派发前上下文预算盲区**：`routingPlan.ts` `computeContextBudget()` (`L424`) 仅校验静态 `estimatedTokens <= window * maxPct - reserved`，完全未乘以历史膨胀率 `expansion_ratio`；初始仅 4k tokens 的任务在检索 10 轮后冲破 128k 窗口，往往只能事后报错重试。
3. **循环内缺少主动压缩与动态工具截断**：`apiAgent.ts` (`L750, L773`) 仅在 `turn = 0` 进入循环前调用一次 `compactMessagesIfNeeded()`，进入 `for (let turn = 0; turn < maxToolTurns; ...)` 后，直到上游返回 HTTP 上下文溢出错误才被动触发一次 `shrinkPayloadForContextOverflow()` (`L975`)；且 `apiAgentTools.ts` (`L92-99`) 的输出上限是硬编码常量（`MAX_READ_BYTES = 32KB`、`MAX_CMD_OUTPUT_CHARS = 8000`、`MAX_SEARCH_OUTPUT_BYTES = 16KB`），未随剩余上下文余量动态收缩。
4. **工具报错与死循环信号被丢弃**：`apiAgent.ts` (`L892, L1158`) 内部记录了 `executedToolCalls: Array<{ name, ok }>` 和参数 JSON 校验失败，但返回体 (`L1245`) 只暴露了总数 `executedToolCallsCount`，抛弃了 `tool_error_count`、`tool_schema_error_count`、空搜索次数与连续同参死循环次数。
5. **错误分类颗粒度不足，环境故障污染能力评估**：
   - `faultClassifier.ts` (`L177-196`) 将 `CLI_NOT_CONFIGURED`、`NO_CANDIDATES`、`AUTH` 等非任务逻辑故障误归类为 `task_fault`（耗尽任务逻辑重试额度）；
   - `routingPlan.ts` `computeRecentModelHealthPenalty()` (`L508-529`) 仅扫描内存中最近 10 条 `state.tasks` 的粗糙失败率，把 429 限流/网络超时与上下文溢出/代码失败混为一谈；
   - `sharedNodeCircuitBreaker` (`circuitBreaker.ts`) 纯内存存储，Hub 重启清零，且未区分“底层传输退避”与“专项任务能力熔断”。
6. **“免费 vs 付费”依赖静态目录与正则猜测，不反映用户真实付费**：
   - `costRouter.ts` `isModelFree()` (`L730`) 仅凭 `model.is_free === true` 或标价为 0 判定；
   - `subagent-reminder-hook.mjs` (`L269`) 甚至用正则 `/free|gemini|google_ai_studio|groq|cloudflare|qoder|trae|workbuddy/i` 猜测免费池。
   - **现实冲突**：用户可能为 Gemini API / Groq / OpenRouter / Qoder / Trae / WorkBuddy 购买了真实付费订阅或充值额度，也可能在某个看似付费的供应商下使用白嫖赠金或本地部署；系统目前**没有用户可打标的“真实付费状态”字段**。
7. **`TaskProfile` 与历史能力脱节**：`routingPlan.ts` (`L556`) 已调用 `classifyTaskProfile()` 得到 `taskType`，但 `rankCandidatesWithBreakdown()` 未将 `(subagent_id, task_type)` 的历史 EMA 质量、稳定性与膨胀率接入打分。
8. **主 Agent 缺少“低开销实时能力视图”**：`subagent-reminder-hook.mjs` 目前只输出可用供应商名称列表，`get_worker_capabilities` 返回数千字节的原始槽位 JSON，主 Agent 无法一眼判断“哪个 subagent 擅长 coding、哪个检索容易膨胀、谁最近连续报错”。

### 1.3 最佳无侵入切入点（Middleware 挂载位）

无需重写路由器，仅需在 **5 个精确边界** 以 Middleware/插件接口无侵入挂载：

1. **派发拦截与闭环写回边界**：`TaskManager.run()` (`src/hub/taskManager.ts` L640 预检闸门 + L994/L1012 `finalizeRunSuccess`/`finalizeRunFailure` 遥测与记忆回写)。
2. **执行期采集与截断边界**：`runApiAgentTask()` (`src/hub/drivers/apiAgent.ts` 每轮 `usage` 水位追踪 + 轮内触发 `compactMessagesIfNeeded`) 与 `executeLocalToolCall()` (`apiAgentTools.ts` 接收动态 `maxToolOutputChars` 预算)；CLI/IDE 执行器同步汇报 `CliStreamMetrics`。
3. **动态权重融合边界**：`rankCandidatesWithBreakdown()` (`src/hub/routingPlan.ts` L535) 作为可选 feature provider 注入 `RankingBreakdown`，以及 `WorkerPool.selectWorker()` (`src/hub/orchestrator/workerPool.ts` L157) 消费排序权重。
4. **主 Agent 路由卡片注入边界**：`subagent-reminder-hook.mjs` (`PreInvocation` 零网络读取本地快照文件 `routing-card-cache.json`) + `OrchestratorService.getCapabilities()` (`adapters.ts` L2266 附加紧凑 `routingCard` 字段)。
5. **用户真实付费标签配置边界**：`ProviderConfig` (`src/hub/types.ts` L88) + `updateProviderConfig()` (`src/hub/config.ts`) + `providerCards.ts` HUD 卡片下拉/标签控件。

---

## 2. 社区方案对标与架构取舍

| 参考体系 | 借鉴的核心设计思路 | 本项目轻量落地方式 | 放弃引入重型组件的理由 | 预留扩展接口 |
| :--- | :--- | :--- | :--- | :--- |
| **OpenTelemetry / Langfuse**（可观测与追踪） | 1. 嵌套 Span 结构（`run_id` → `attempt_id` → `turn/tool_span`）<br>2. 将异步 Eval Score（如单测结果、主 Agent 是否返工）通过 `run_id` 外键后置挂载 | 纯本地 SQLite（`node:sqlite` WAL）存结构化 `subagent_runs` + 异步 `quality_signals` 字段；表结构对齐 OTel GenAI Semantic Conventions（`gen_ai.usage.*`, `trace_id`, `span_id`） | Langfuse 需 Docker + Postgres + ClickHouse + Redis；OTel SDK 全家桶会显著增加 Electron `app.asar` 体积与冷启动开销 | `TelemetryExporter` 接口：未来可无痛实现 `OtlpJsonlExporter` / `LangfuseHttpExporter` 定时异步导出 |
| **TensorZero / Agentify Gateway**（反馈驱动数据飞轮） | “推理记录 → 客观反馈入库 → 分桶/滑动聚合 → 路由变体权重更新”的闭环飞轮；决策快照留痕以便离线回放 | 在 `TaskManager.run()` 外层挂 `RouterMemoryMiddleware`，每次调用自动写入 `subagent_runs` & `routing_decisions`，增量更新 `subagent_profiles`（EMA 矩阵），驱动 `routingPlan.ts` 动态排序 | TensorZero 为独立 Rust 网关服务 + ClickHouse，与本项目本地单机 Electron + Hub Daemon 进程模型重叠 | `WeightPolicy` 策略接口，保留 `routing_decisions` 决策日志（记录 `propensity_score` 供未来离线反事实评估与 Bandit 训练） |
| **LiteLLM**（底层容灾边界划分） | 清晰划分 **L1 传输/供应商容灾**（429/5xx/超时/Key 轮换/瞬时冷却）与 **L2 业务能力路由**（哪类任务选哪个模型），避免网络抖动污染业务路由 | **复用现有** `sharedNodeCircuitBreaker` + `cooldownState.ts` + `apiExecutor.ts` Multi-Key 轮换负责 L1 容灾；**新增** `RouterMemoryEngine` 负责 L2 `(subagent_id, task_type)` 能力评分与熔断；通过严格错误分类表隔离两层 | LiteLLM 为 Python 代理进程，引入额外运行时与 IPC 跳数；本项目已有成熟的 `fallbackGuard.ts` 与 `apiCompat.ts` | `FaultTaxonomy` 统一错误分类器，供 `fallbackGuard.ts`、`faultClassifier.ts`、`loopDeadlockDetector.ts` 共享 |
| **Letta (MemGPT)**（定长共享核心记忆块） | Core Memory Block 固定 token 预算、原地刷新（in-place update），绝不将原始日志塞入主 Agent 上下文 | 生成 ≤180 tokens 的定长 `RoutingCard`，落盘为轻量 JSON 缓存 `hub/routing-card-cache.json`，由 `PreInvocation` Hook 在 <5ms 内原地注入（每轮或变化时刷新，绝不历史堆叠） | Letta 整套 Agent 运行时与内存分页器过于侵入，与 Antigravity 主 Agent 运行时冲突 | `RoutingCardRenderer` 支持按模式（`compact` / `detailed`）和 token 上限动态裁剪 |
| **LangMem**（程序性 / 情景避坑记忆） | 从反复失败的 Episode 中提取可复用的行为约束规则（Procedural Memory），附带触发频次、有效期与自动淘汰机制 | Phase 1-2 采用**确定性规则模板引擎**（0 LLM token 消耗，同类失败 ≥2 次触发，≤20 汉字短句）；Phase 3 可选挂载 `tier_fast` 免费小模型异步提炼与去重合并 | LangMem 依赖 LangGraph Store + 向量数据库 + 每次调用 LLM 反思，成本与延迟过高 | `PitfallExtractor` 接口，支持 `RuleTemplateExtractor`（默认）与 `AsyncSmallLlmExtractor`（Phase 3 可选） |
| **EMA → Contextual Bandits**（算法演进） | 前期样本少用无参 EMA + UCB 探索快速收敛且对模型升级自适应；样本充足后平滑演进到 Contextual Bandit（LinUCB / Thompson Sampling） | Phase 2 落地 `EmaUcbPolicy`（`α = 0.25` + UCB 探索项 + 时间衰减）；Phase 3 在积累 ≥200 条带上下文特征的 `routing_decisions` 后支持切换 `LinUcbPolicy` / `ThompsonPolicy` | 冷启动期直接上神经网络或高维 Bandit 方差大、不可解释、难以调试 | 统一 `WeightPolicy.score(ctx, profile)` 与 `WeightPolicy.update(run)` 抽象，策略可经配置热切换 |
| **Context Engineering**（`Isolate / Compress / Truncate`） | 1. **Isolate**：subagent 内部过程与主 Agent 隔离，仅返回高信噪比摘要<br>2. **Compress**：轮内达水位自动折叠/压缩<br>3. **Truncate**：工具输出按剩余预算硬截断 | 1. 派发前 `ContextBudgetGuard` 基于历史膨胀率拦截高危任务并返回结构化拆分建议<br>2. 复用 `contextCompactor.ts`，将 `compactMessagesIfNeeded` 下沉到 `apiAgent.ts` 多轮循环内部<br>3. 给 `apiAgentTools.ts` 注入动态 `maxToolOutputChars` 与动态 `maxTurns` | 无需额外第三方记忆框架，直接放大现有 `contextCompactor.ts` 与 `contractV1.ts` 的价值 | `ContextGuardPolicy` 支持按模型窗口、任务类型自定义安全水位与截断曲线 |

---

## 3. 总体架构与闭环数据流

### 3.1 六大模块协作架构

```mermaid
flowchart LR
    subgraph Ingress["1. 入口与预检层 (Pre-Dispatch)"]
        MainAgent["主 Agent"] -->|MCP / HTTP| MW["RouterMemoryMiddleware"]
        MW --> Guard["ContextBudgetGuard\n(膨胀率预检闸门)"]
        Guard -->|超 75% 安全线| Reject["结构化拒绝 + 拆分/压缩建议"]
        Reject --> MainAgent
    end

    subgraph Routing["2. 综合权重路由层"]
        Guard -->|放行 + 动态预算| Plan["routingPlan.ts + WorkerPool"]
        Weight["WeightEngine\n(Q/R/H/C/L + Explore + Circuit)"] -->|融合评分| Plan
        Billing["UserBillingResolver\n(真实付费标签)"] --> Weight
    end

    subgraph Execution["3. 执行期采集与防爆层"]
        Plan --> Exec["apiAgent / CLI / IDE Executor"]
        Exec --> Tracker["RunTelemetryCollector\n(峰值水位/膨胀率/工具错误/死循环)"]
        Exec --> InLoop["轮内 Compactor + 动态 Tool Truncator"]
    end

    subgraph Storage["4. 纯本地 SQLite 存储层 (WAL)"]
        Tracker -->|事务写入| DB[("hub/router-memory.sqlite")]
        Scorer["AutoQualityScorer\n(客观 Proxy Signals)"] -->|同步/后置信号| DB
        Fault["FaultTaxonomy\n(L1 传输 vs L2 能力剥离)"] --> DB
    end

    subgraph Memory["5. 双层记忆与熔断层"]
        DB --> EMA["NumericProfileUpdater\n(EMA 画像 + 模型变更检测)"]
        DB --> Pitfall["PitfallExtractor\n(>=2 次同类失败提炼避坑短句)"]
        DB --> L2CB["CapabilityCircuitBreaker\n(L2 专项熔断与半开恢复)"]
        EMA --> DB
        Pitfall --> DB
        L2CB --> DB
    end

    subgraph Injection["6. 极简路由卡片注入层"]
        DB --> CardGen["RoutingCardRenderer\n(<=180 tokens 定长)"]
        CardGen -->|原子写缓存| Cache["hub/routing-card-cache.json"]
        Cache -->|PreInvocation <5ms| MainAgent
        CardGen -->|get_worker_capabilities| MainAgent
    end

    DB --> Weight
```

### 3.2 单次调用全生命周期闭环时序

1. **派发前（Pre-Dispatch）**：
   - 主 Agent 发起 `offload_fast_task` / `delegate_heavy_subagent` / `submit_and_wait`；`TaskManager.run()` 先调用 `classifyTaskProfile()` 确定规范化 `task_type`（并支持 caller 显式传 `taskType` 覆盖）。
   - `WeightEngine` 从 SQLite 内存读缓存（LRU/热表）拉取所有候选 `(subagent_id, task_type)` 的 EMA 画像、真实付费标签（`userBillingTag`）、能力熔断状态与延迟均值，向 `rankCandidatesWithBreakdown()` 提供动态加权特征，同时遵守 HUD 锁定策略（`allowAgentPickEngine === false` 时仅记录观测、不越权改目标）与 `agy_official` 隔离红线。
   - 选定首选候选后，`ContextBudgetGuard` 基于 `est_input_tokens * expansion_ema` 评估预测峰值：
     - 若所有候选均超过窗口安全线（默认 `75%`）→ 提前返回 `422 REJECTED_CONTEXT_BUDGET` 及结构化拆分/先检索压缩建议（零 token 浪费）。
     - 若通过 → 计算动态执行约束 `effectiveMaxTurns` 与 `maxToolOutputChars` 下发给执行器。
2. **执行中（In-Flight）**：
   - `RunTelemetryCollector` 挂载到 `runApiAgentTask()`（及 CLI/IDE 执行器回调）：逐轮记录 `turn_input_tokens`、`peak_context_tokens`、`tool_calls`、`tool_error_count`、`tool_schema_error_count`、`empty_search_count`、`repeated_tool_call_count`、`compaction_count`。
   - `apiAgent.ts` 每轮工具结果写回前执行动态截断（不超过剩余预算的 15% 且受 `maxToolOutputChars` 限制），并在轮间 `estimated_messages_tokens > 0.65 * context_limit` 时主动触发 `compactMessagesIfNeeded()`。
3. **完成后（Post-Run & Delayed Signals）**：
   - `finalizeRunSuccess()` / `finalizeRunFailure()` 触发 `RouterMemoryMiddleware.onComplete()`：
     1. 经 `FaultTaxonomy` 精确归类错误为 `infra_transient`（L1）或 `capability_failure`（L2）。
     2. 计算即时客观 `quality_score`（无人工、0 LLM 成本）；对于需要延后判定的信号（如 `ProjectVerifier` 单测结果、主 Agent 5 分钟内是否对同路径发起返工重试、主 Agent 下一轮是否引用检索返回的符号/路径），通过 `run_id` 异步 `UPDATE` 回填并修正 EMA。
     3. 单事务写入 `subagent_runs`、增量更新 `subagent_profiles`（仅 L2 结果与成功结果参与 `Q/R` EMA；L1 瞬时网络/429 仅记流水与触发 L1 退避，**绝不污染 `Q/R` 长期能力分**）、评估是否触发 L2 熔断或生成/强化 `subagent_pitfalls`。
     4. 若画像或熔断状态有实质变化（防抖 2s），异步刷新 `hub/routing-card-cache.json`，供下一次 `PreInvocation` hook 与 `get_worker_capabilities` 零延迟读取。

---

## 4. 数据结构与存储设计

### 4.1 纯本地 SQLite 运行时选型与共存策略

- **驱动选型**：项目 `package.json` 要求 `"engines": { "node": ">=22.12.0" }`（实测环境为 Node `v26.15.1`），**首选 Node 内置 `node:sqlite`（`DatabaseSync`）**——零 C++ 原生编译、零 `node-gyp`、零 `app.asar` 跨平台 ABI 冲突。
- **双宿主兼容设计**（`src/hub/memory/sqliteAdapter.ts`）：
  - Hub 可运行于 `hub-daemon.mjs`（系统 Node ≥ 22.12，原生自带 `node:sqlite`）或 Electron 主进程（Electron 35+ 内置 Node 22.14+ 同样支持 `node:sqlite`）。
  - 统一通过延迟特征检测 `loadNodeSqlite()` 加载；若极旧 Electron 宿主暂缺 `node:sqlite`，启动时自动将 DB 写入代理到 `hub-daemon` 或降级为明确告警（`SQLITE_UNAVAILABLE`）并 fail-open 放行路由，不阻塞主功能。
- **文件位置与并发参数**：
  - 路径：`<dataDir>/hub/router-memory.sqlite`（文件权限 `0o600`，跟随现有 `hub-state.json` / `providers.json` 同目录，支持符号链接 `realpathSync` 数据根解析）。
  - 必配 PRAGMA：
    ```sql
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    PRAGMA temp_store = MEMORY;
    ```
- **与现有 JSON 文件的职责边界**：
  - `providers.json` / `tiers.json` / `hub-state.json` 继续作为低频配置与实时 UI 态的单一事实源（不破坏既有 HUD / CLI / 测试）。
  - `router-memory.sqlite` 专注承载高频运行流水、EMA 能力矩阵、避坑规则记忆、L2 熔断持久态与路由决策审计。
  - `routing-card-cache.json` 为 SQLite 派生的只读物化视图（≤2KB），专供 `subagent-reminder-hook.mjs` 在 <5ms 内无需打开 SQLite 连接即可读取。

### 4.2 SQLite 完整 DDL Schema（Schema Version 1）

```sql
-- 元数据与平滑迁移版本表
CREATE TABLE IF NOT EXISTS schema_migrations (
  version       INTEGER PRIMARY KEY,
  applied_at_ms INTEGER NOT NULL,
  description   TEXT NOT NULL
);

-- 1. 全链路运行流水表 (Telemetry Facts, 对齐 OTel GenAI 语义以便未来导出)
CREATE TABLE IF NOT EXISTS subagent_runs (
  run_id                   TEXT PRIMARY KEY,
  trace_id                 TEXT,                    -- 关联 orchestrator runId 或主会话 sessionId
  session_id               TEXT NOT NULL,
  subagent_id              TEXT NOT NULL,           -- 规范节点键: "<providerId>:<modelId>"
  provider_id              TEXT NOT NULL,
  model_id                 TEXT NOT NULL,
  driver                   TEXT NOT NULL,           -- api_agent | cli_subagent | ide | agy_official_native
  tool_name                TEXT NOT NULL,           -- offload_fast_task | delegate_heavy_subagent | submit_and_wait
  task_type                TEXT NOT NULL,           -- coding | retrieval | refactoring | analysis | reasoning | web_research | general
  complexity               TEXT NOT NULL,           -- light | medium | heavy
  prompt_fingerprint       TEXT,                    -- 规范化目标路径+意图哈希，用于检测主 Agent 返工重试
  billing_tag_snapshot     TEXT NOT NULL,           -- free_verified | paid_subscription | paid_payg | unknown

  -- 上下文与 Token 指标
  input_tokens             INTEGER NOT NULL DEFAULT 0, -- Turn 0 初始输入 token（估算或真实）
  peak_context_tokens      INTEGER NOT NULL DEFAULT 0, -- 内部多轮 tool call 达到的单轮最高输入水位
  total_input_tokens       INTEGER NOT NULL DEFAULT 0, -- 多轮累计输入 token（用于精确成本计算）
  total_output_tokens      INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens      INTEGER NOT NULL DEFAULT 0,
  context_limit            INTEGER NOT NULL DEFAULT 0,
  expansion_ratio          REAL NOT NULL DEFAULT 1.0,  -- max(1.0, peak_context_tokens / max(1, input_tokens))
  peak_utilization         REAL NOT NULL DEFAULT 0.0,  -- peak_context_tokens / max(1, context_limit)

  -- 工具与执行期防爆指标
  turns_used               INTEGER NOT NULL DEFAULT 1,
  max_turns_budget         INTEGER,
  tool_calls               INTEGER NOT NULL DEFAULT 0,
  tool_error_count         INTEGER NOT NULL DEFAULT 0,
  tool_schema_error_count  INTEGER NOT NULL DEFAULT 0,
  empty_search_count       INTEGER NOT NULL DEFAULT 0,
  repeated_call_count      INTEGER NOT NULL DEFAULT 0, -- 连续相同工具+相同参数哈希次数
  compaction_count         INTEGER NOT NULL DEFAULT 0,
  tool_truncation_count    INTEGER NOT NULL DEFAULT 0,

  -- 结果与精细错误分类
  outcome                  TEXT NOT NULL,           -- success | partial | failed | overflow | aborted | rejected_budget
  fault_layer              TEXT,                    -- NULL | infra_transient | capability_failure | policy_guard
  error_type               TEXT,                    -- NULL | rate_limit_429 | network_timeout | provider_5xx | auth_config
                                                    --      | context_overflow | tool_schema | tool_loop | max_turns_exhausted
                                                    --      | logic_fail | verify_failed | empty_output | contract_violation
  error_fingerprint        TEXT,                    -- 用于避坑记忆聚类的归一化错误指纹
  error_message_redacted   TEXT,                    -- 脱敏截断 <=300 chars

  -- 客观自动打分与成本延迟
  quality_score            REAL,                    -- 0.0 ~ 1.0 (NULL 表示 infra_transient 不参与能力打分)
  quality_signals_json     TEXT,                    -- JSON: 各代理信号明细与后置回填状态
  rework_detected          INTEGER NOT NULL DEFAULT 0, -- 0/1: 后续被主 Agent 对同目标返工重试
  retrieval_cited          INTEGER,                 -- NULL/0/1: 检索结果是否被主 Agent 后续引用
  verify_status            TEXT,                    -- NULL | passed | failed | skipped
  estimated_cost_usd       REAL NOT NULL DEFAULT 0.0,
  latency_ms               INTEGER NOT NULL DEFAULT 0,
  created_at_ms            INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_runs_subagent_task_time
  ON subagent_runs (subagent_id, task_type, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_runs_session_prompt_time
  ON subagent_runs (session_id, prompt_fingerprint, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_runs_error_cluster
  ON subagent_runs (subagent_id, error_type, error_fingerprint, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_runs_created_at
  ON subagent_runs (created_at_ms);

-- 2. 数值能力画像表 (Layer 1 Numeric Memory: 按 subagent_id x task_type 维护 EMA)
CREATE TABLE IF NOT EXISTS subagent_profiles (
  subagent_id              TEXT NOT NULL,
  task_type                TEXT NOT NULL,
  provider_id              TEXT NOT NULL,
  model_id                 TEXT NOT NULL,
  config_fingerprint       TEXT NOT NULL,           -- 模型/Prompt 版本哈希，变更时触发软重置加速洗白

  sample_count             INTEGER NOT NULL DEFAULT 0, -- 仅统计有效能力样本（不含 infra_transient）
  success_count            INTEGER NOT NULL DEFAULT 0,
  cap_failure_count        INTEGER NOT NULL DEFAULT 0,
  overflow_count           INTEGER NOT NULL DEFAULT 0,

  quality_ema              REAL NOT NULL DEFAULT 0.75, -- 冷启动中性偏高先验 0.75
  cap_error_rate_ema       REAL NOT NULL DEFAULT 0.10, -- 仅 L2 能力报错 EMA
  expansion_ema            REAL NOT NULL DEFAULT 6.0,  -- 历史上下文膨胀率 EMA
  expansion_p90_est        REAL NOT NULL DEFAULT 8.0,  -- P2/双侧非对称 EMA 估算高位膨胀，防偶发尖峰
  latency_ms_ema           REAL NOT NULL DEFAULT 15000.0,
  cost_usd_ema             REAL NOT NULL DEFAULT 0.0,
  tool_error_rate_ema      REAL NOT NULL DEFAULT 0.05,

  last_run_at_ms           INTEGER NOT NULL DEFAULT 0,
  updated_at_ms            INTEGER NOT NULL,
  PRIMARY KEY (subagent_id, task_type)
);

-- 3. 规则/避坑记忆表 (Layer 2 Procedural / Episodic Memory)
CREATE TABLE IF NOT EXISTS subagent_pitfalls (
  pitfall_id               TEXT PRIMARY KEY,
  subagent_id              TEXT NOT NULL,
  task_type                TEXT NOT NULL,           -- 可为具体 task_type 或 '*'
  error_type               TEXT NOT NULL,           -- context_overflow | tool_schema | tool_loop | max_turns_exhausted | logic_fail
  pattern_key              TEXT NOT NULL,           -- 归一化模式键，如 "overflow:files>=5" 或 "retrieval:broad_glob"
  rule_text                TEXT NOT NULL,           -- 极简避坑短句 (<=20 汉字 / <=60 ASCII chars)
  evidence_count           INTEGER NOT NULL DEFAULT 2,
  confidence               REAL NOT NULL DEFAULT 0.70,
  source                   TEXT NOT NULL DEFAULT 'rule_template', -- rule_template | small_llm | manual
  status                   TEXT NOT NULL DEFAULT 'active',        -- active | decayed | resolved
  last_triggered_at_ms     INTEGER NOT NULL,
  created_at_ms            INTEGER NOT NULL,
  updated_at_ms            INTEGER NOT NULL,
  UNIQUE (subagent_id, task_type, pattern_key)
);

CREATE INDEX IF NOT EXISTS idx_pitfalls_active
  ON subagent_pitfalls (status, subagent_id, confidence DESC);

-- 4. L2 专项能力熔断状态持久化表 (重启不丢失；与 L1 传输熔断严格解耦)
CREATE TABLE IF NOT EXISTS circuit_states (
  circuit_key              TEXT PRIMARY KEY,        -- "<subagent_id>|<task_type>" 或 "<subagent_id>|*"
  state                    TEXT NOT NULL,           -- CLOSED | OPEN | HALF_OPEN
  consecutive_cap_failures INTEGER NOT NULL DEFAULT 0,
  opened_at_ms             INTEGER NOT NULL DEFAULT 0,
  cooldown_ms              INTEGER NOT NULL DEFAULT 600000, -- 默认 10 分钟
  half_open_probing        INTEGER NOT NULL DEFAULT 0,
  last_error_type          TEXT,
  updated_at_ms            INTEGER NOT NULL
);

-- 5. 路由决策与探索留痕表 (为 Phase 3 Contextual Bandit / 离线回放预留)
CREATE TABLE IF NOT EXISTS routing_decisions (
  decision_id              TEXT PRIMARY KEY,
  run_id                   TEXT,                    -- 关联 subagent_runs.run_id
  session_id               TEXT NOT NULL,
  task_type                TEXT NOT NULL,
  est_input_tokens         INTEGER NOT NULL,
  policy_name              TEXT NOT NULL,           -- ema_ucb_v1 | linucb_v1 | thompson_v1
  selected_subagent_id     TEXT NOT NULL,
  selected_weight          REAL NOT NULL,
  propensity_score         REAL NOT NULL DEFAULT 1.0, -- 选中概率估计，用于 IPS/DR 离线评估
  candidates_snapshot_json TEXT NOT NULL,           -- Top-5 候选及分项权重 JSON（截断<=2KB）
  budget_guard_action      TEXT NOT NULL,           -- allow | allow_clamped | reject_budget
  created_at_ms            INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_decisions_time ON routing_decisions (created_at_ms);
```

### 4.3 核心 TypeScript 接口定义

#### (1) 用户真实付费标签（扩展 `src/hub/types.ts`）

```ts
/**
 * 用户声明的真实付费状态——优先级严格高于模型目录 `is_free` 与供应商 ID 正则猜测。
 * - free_verified:     用户确认零真实货币支出（真免费额度/本地模型/未充值的免费试用）
 * - paid_subscription: 用户付费购买了订阅套餐（如 Pro/Team 包月），边际货币成本摊薄但需保护套餐配额
 * - paid_payg:         用户真实按量充值付费（Pay-As-You-Go），直接按预估单次美元成本参与权重调节
 * - unknown:           未显式标注（兼容旧配置，降级参考模型价格，并在 HUD 提示用户打标）
 */
export type UserBillingTag = 'free_verified' | 'paid_subscription' | 'paid_payg' | 'unknown';

export interface ProviderBillingProfile {
  /** 用户真实付费标签 */
  userBillingTag: UserBillingTag;
  /** 可选：订阅制月费（USD），用于计算摊薄权重参考 */
  monthlySubscriptionUsd?: number;
  /** 可选：用户自定义成本敏感度覆盖（0=不敏感，1=默认，2=极度省钱） */
  costSensitivity?: number;
  /** 可选：用户备注（如 "公司报销" / "自费余额"） */
  note?: string;
  updatedAt?: string;
}

// 挂载到 ProviderConfig（完全向后兼容，均为 optional）：
// billing?: ProviderBillingProfile;
// 同时允许在 ProviderModelSpec 上按单模型覆盖：
// user_billing_tag?: UserBillingTag;
```

#### (2) 统一 Telemetry 与错误精细分类接口（新建 `src/hub/memory/types.ts`）

```ts
export type RouterTaskType =
  | 'coding'
  | 'retrieval'
  | 'refactoring'
  | 'analysis'
  | 'reasoning'
  | 'web_research'
  | 'general';

export type FaultLayer = 'infra_transient' | 'capability_failure' | 'policy_guard';

export type ClassifiedErrorType =
  // L1: infra_transient — 只触发短暂退避/换 Key/换节点，绝不扣减长期能力分 Q/R
  | 'rate_limit_429'
  | 'network_timeout'
  | 'provider_5xx'
  | 'quota_exhausted_402'
  | 'auth_config'
  | 'cli_unavailable'
  | 'provider_busy'
  // L2: capability_failure — 计入专项能力分 Q、能力报错率 R 与 L2 熔断
  | 'context_overflow'
  | 'tool_schema'
  | 'tool_loop'
  | 'max_turns_exhausted'
  | 'logic_fail'
  | 'verify_failed'
  | 'empty_output'
  | 'contract_violation'
  // Policy / User abort — 中性，不扣分
  | 'precheck_rejected_budget'
  | 'user_aborted';

export interface RunTelemetryRecord {
  runId: string;
  traceId?: string;
  sessionId: string;
  subagentId: string;              // "<providerId>:<modelId>"
  providerId: string;
  modelId: string;
  driver: string;
  toolName: string;
  taskType: RouterTaskType;
  complexity: 'light' | 'medium' | 'heavy';
  promptFingerprint?: string;
  billingTagSnapshot: UserBillingTag;
  inputTokens: number;
  peakContextTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  cachedInputTokens: number;
  contextLimit: number;
  expansionRatio: number;
  peakUtilization: number;
  turnsUsed: number;
  maxTurnsBudget?: number;
  toolCalls: number;
  toolErrorCount: number;
  toolSchemaErrorCount: number;
  emptySearchCount: number;
  repeatedCallCount: number;
  compactionCount: number;
  toolTruncationCount: number;
  outcome: 'success' | 'partial' | 'failed' | 'overflow' | 'aborted' | 'rejected_budget';
  faultLayer: FaultLayer | null;
  errorType: ClassifiedErrorType | null;
  errorFingerprint?: string;
  errorMessageRedacted?: string;
  qualityScore: number | null;
  qualitySignals?: Record<string, number | boolean | string>;
  verifyStatus?: 'passed' | 'failed' | 'skipped' | null;
  estimatedCostUsd: number;
  latencyMs: number;
  createdAtMs: number;
}
```

### 4.4 错误精细分类隔离矩阵（剥离瞬时故障与能力失败）

| 报错来源 / 特征 | 归属层级 (`fault_layer`) | `error_type` | 触发动作 | 是否污染 `Q/R` 长期分？ |
| :--- | :--- | :--- | :--- | :--- |
| HTTP 429、`rate_limit`、配额队列满 | `infra_transient` | `rate_limit_429` | 走现有 `cooldownState` + `sharedAdaptiveRateLimiter` + 换 Key 槽位 | **否** |
| HTTP 5xx、ECONNRESET、ETIMEDOUT、STALL_TIMEOUT | `infra_transient` | `network_timeout` / `provider_5xx` | 走现有 `sharedNodeCircuitBreaker`（L1 传输熔断，30s 起指数退避） | **否** |
| HTTP 402、余额/日免费额耗尽 | `infra_transient` | `quota_exhausted_402` | 标记额度耗尽并切换其他供应商 | **否** |
| 缺少 API Key、`CLI_NOT_CONFIGURED`、`NO_CANDIDATES` | `infra_transient` | `auth_config` / `cli_unavailable` | **同步修复 `faultClassifier.ts`**，归类为 `worker_fault`，不消耗任务逻辑重试次数 | **否** |
| HTTP 400/413 context length、`CONTEXT_TOO_LARGE` | `capability_failure` | `context_overflow` | 计入 `overflow_count`、`expansion_ema` 拉高至 `≥1.25 × limit/input`、触发避坑规则 | **是（重罚）** |
| 工具 JSON 参数解析失败、schema 校验失败、`TOOLS_UNSUPPORTED` | `capability_failure` | `tool_schema` | 计入 `tool_error_rate_ema` 与 L2 熔断计数 | **是** |
| 连续 ≥3 次调用同一工具且参数哈希相同 | `capability_failure` | `tool_loop` | 执行期提前中止循环，计入 L2 熔断与避坑规则 | **是** |
| `API_MAX_TURNS_NO_CHANGES` / 耗尽轮次未交付 | `capability_failure` | `max_turns_exhausted` | 计入 L2 失败与 `partial/failed` | **是** |
| `ProjectVerifier` 编译/单测失败、`NO_CHANGES_WRITTEN`、空回复、`OUT_OF_SCOPE_WRITE` | `capability_failure` | `verify_failed` / `logic_fail` / `empty_output` / `contract_violation` | 计入 `Q` 低分与 L2 熔断 | **是** |
| 派发前预算拦截、用户手动 Abort | `policy_guard` | `precheck_rejected_budget` / `user_aborted` | 仅留痕观测 | **否** |

### 4.5 免人工自动量化打分算法（Objective Proxy Signals）

所有代理信号均来自现有链路免费产出的结构化事实，**零 LLM 打分调用**。每条非 `infra_transient` 运行按基础分组合计算 $Q_{\text{current}} \in [0, 1]$：

1. **通用上下文控制分 $S_{\text{ctx}} \in [0, 1]$**：
   - 令 $u = \text{peak\_context\_tokens} / \text{context\_limit}$。
   - 若发生 `context_overflow`：$S_{\text{ctx}} = 0.0$。
   - 否则：$S_{\text{ctx}} = \text{clamp}\!\big(1 - \max(0, u - 0.65)/0.35,\; 0.2,\; 1.0\big) - 0.08 \cdot \mathbb{I}[\text{compaction\_count} > 0] - 0.05 \cdot \min(2, \text{tool\_truncation\_count})$。
2. **通用工具稳定性分 $S_{\text{tool}} \in [0, 1]$**：
   - 若 `tool_calls == 0`：$S_{\text{tool}} = 1.0$。
   - 否则：$S_{\text{tool}} = \text{clamp}\!\left(1 - \frac{\text{tool\_error\_count} + 1.5 \cdot \text{tool\_schema\_error\_count}}{\max(1, \text{tool\_calls})} - 0.35 \cdot \mathbb{I}[\text{repeated\_call\_count} \ge 2],\; 0,\; 1\right)$。
3. **Coding / Refactoring 专项代理分 $S_{\text{code}} \in [0, 1]$**（复用 `src/hub/verify.ts` + `src/hub/orchestrator/evidence.ts` + `contractV1.ts`）：
   - `verify_status === 'passed'` → 基础分 `1.0`；`verify_status === 'failed'` → 基础分 `0.20`；未配置验证命令且成功产出有效 diff（且所有改动路径均在 `allowedPaths` 内）→ 基础分 `0.82`。
   - 精准度修正：若改动全部命中 `allowedPaths` 且无 `OUT_OF_SCOPE_WRITE` → `+0.08`（封顶 `1.0`）；若触发 `NO_CHANGES_WRITTEN`（非 `allowNoChanges`）或 `maxTurnsReached` → 降至 `0.15`。
   - **后置返工惩罚（Delayed Signal）**：若同一 `session_id` 在 5 分钟内对相同 `allowedPaths` / `prompt_fingerprint` 再次派发写任务，自动回调将上一条记录标记 `rework_detected = 1`，扣减 $\Delta Q = -0.25$ 并对 `subagent_profiles.quality_ema` 做一次增量校正。
   - 合成：$Q_{\text{coding}} = 0.60 \cdot S_{\text{code}} + 0.20 \cdot S_{\text{ctx}} + 0.20 \cdot S_{\text{tool}}$。
4. **Retrieval / Analysis 专项代理分 $S_{\text{ret}} \in [0, 1]$**：
   - **空搜比例**：$r_{\text{empty}} = \text{empty\_search\_count} / \max(1, \text{search\_tool\_calls})$，得分 $S_{\text{hit}} = 1 - 0.7 \cdot r_{\text{empty}}$。
   - **返回信噪比（SNR）**：检测返回文本中结构化锚点密度（文件路径、行号引用、代码符号/配置键数量 / 输出千字符数，归一化到 `[0.3, 1.0]`）；空回复或仅报错文本直接记 `0.0`。
   - **后置引用检测（Delayed Signal，0 LLM 成本）**：从本轮检索返回中提取 Top-10 唯一文件路径/符号名存进内存环形表（TTL 10 分钟）；若主 Agent 后续任意工具调用（如 `delegate_heavy_subagent` 的 `allowedPaths`/`prompt`、`read_file`、`apply_edits`）命中其中任一路径或符号，标记 `retrieval_cited = 1` 并追补 `+0.15`（封顶 `1.0`）。
   - 合成：$Q_{\text{retrieval}} = 0.45 \cdot S_{\text{snr}} + 0.20 \cdot S_{\text{hit}} + 0.20 \cdot S_{\text{ctx}} + 0.15 \cdot S_{\text{tool}}$。
5. **通用 / Reasoning / Web Research 降级打分**：
   - 完成且满足契约返回非空内容记基础分 `0.85`（`partial` 记 `0.50`，`failed` 记 `0.0`），与 $S_{\text{ctx}}$、$S_{\text{tool}}$ 按 `0.60 / 0.20 / 0.20` 合成。

---

## 5. 权重公式、记忆机制与防爆策略细节

### 5.1 综合动态权重公式（含真实付费成本与响应延迟调节因子）

针对候选节点 $a$（`subagent_id = <providerId>:<modelId>`）、目标任务类型 $t$（`RouterTaskType`）与本次任务输入上下文 $x$（预估输入 token 数 $\widehat{I}(x)$、复杂度与策略模式），综合调度权重定义为：

$$W(a, t, x) = \Big( w_Q \cdot Q_{a,t} + w_R \cdot R_{a,t} + w_H \cdot H_{a,t}(x) + w_C \cdot C_a(x) + w_L \cdot L_{a,t} + B_{\text{explore}}(a, t) \Big) \times P_{\text{circuit}}(a, t) \times P_{\text{infra}}(a)$$

#### 各因子定义与默认超参数

| 因子 | 公式 / 计算逻辑 | 默认值 / 超参数 | 设计语义 |
| :--- | :--- | :--- | :--- |
| **专项能力分** $Q_{a,t}$ | SQLite `subagent_profiles.quality_ema`（EMA 更新：$\alpha = 0.25$） | 冷启动先验 $Q_0 = 0.75$；默认权重 $w_Q = 0.38$ | 衡量该 subagent 在任务类型 $t$ 上的近期客观交付质量 |
| **稳定性/低报错分** $R_{a,t}$ | $R_{a,t} = 1 - E^{\text{cap}}_{a,t}$（`cap_error_rate_ema`，仅统计 L2 `capability_failure`） | 冷启动先验 $E_0 = 0.10 \Rightarrow R_0 = 0.90$；默认权重 $w_R = 0.28$ | 剥离网络/429 后真实反映逻辑、schema、溢出与死循环稳定性 |
| **上下文安全余量** $H_{a,t}(x)$ | $H_{a,t}(x) = \max\!\left(0,\; 1 - \dfrac{\widehat{I}(x) \cdot \overline{\text{Exp}}_{a,t}}{\text{ContextLimit}_a}\right)$<br>其中 $\overline{\text{Exp}}_{a,t} = 0.7 \cdot \text{expansion\_ema} + 0.3 \cdot \text{expansion\_p90\_est}$ | 冷启动默认膨胀率：coding/refactoring `6.0`，retrieval/analysis `8.0`，general `4.0`；默认权重 $w_H = 0.16$ | 结合均值与高位尖峰估计；预测逼近窗口时自然将大任务导向大窗口/低膨胀节点 |
| **真实付费成本调节因子** $C_a(x)$ | 由 **用户声明的真实付费标签** `userBillingTag` 决定（见 §5.2），取值 $[0, 1]$ | 默认权重 $w_C = 0.10$（`free_first` 模式下可升至 `0.18` 并保持 free 强优先层级） | 仅对用户真实花钱的节点施加货币/配额成本压权；真免费节点 $C_a = 1.0$ |
| **响应延迟调节因子** $L_{a,t}$ | $L_{a,t} = \dfrac{1}{1 + \left(\text{latency\_ms\_ema}_{a,t} / \tau_{\text{ref}}(t)\right)^{1.2}}$ | 参考延迟 $\tau_{\text{ref}}$：`retrieval/analysis = 12000ms`，`coding/refactoring = 30000ms`，`reasoning = 45000ms`；冷启动中性值 `0.60`；默认权重 $w_L = 0.08$ | 抑制极慢/易卡死模型在交互式检索任务中的权重，又不误伤深度推理模型 |
| **冷启动与时间衰减探索项** $B_{\text{explore}}(a, t)$ | $B_{\text{explore}} = \min\!\left(0.12,\; \beta \sqrt{\dfrac{\ln(N_t + 2)}{n_{a,t} + 1}} + 0.05 \cdot \mathbb{I}[\Delta T_{\text{idle}} > 24\text{h}]\right)$ | $\beta = 0.05$；$N_t$ 为任务类型 $t$ 全库样本数，$n_{a,t}$ 为节点 $a$ 样本数 | 1. 保证新接入节点获得试探机会<br>2. 某节点久未被选（>24h）后给轻微回流探索，防止永久雪藏 |
| **L2 专项能力熔断系数** $P_{\text{circuit}}(a, t)$ | 见 §5.4 三态状态机：CLOSED=`1.0`，降权态/OPEN=`0.10`（或冷却 10 分钟跳过），HALF_OPEN 探活=`0.65` | 连续 L2 失败阈值 `3` 次；基础冷却 `10 min`（指数退避封顶 `60 min`） | 防止主 Agent 对当前任务反复派发给必报错节点 |
| **L1 传输层可用性系数** $P_{\text{infra}}(a)$ | 复用 `sharedNodeCircuitBreaker` + `cooldownState` + `evaluateQuotaPreflight` | OPEN/冷却期=`0`（直接由 `gateNode` 过滤），`warn`=`0.85`，健康=`1.0` | 与 L2 能力路由严格解耦 |

> **策略预设权重矩阵**（所有基础权重归一化满足 $w_Q + w_R + w_H + w_C + w_L = 1.00$）：
>
> | 路由策略 | $w_Q$ (能力) | $w_R$ (稳定) | $w_H$ (上下文余量) | $w_C$ (成本) | $w_L$ (延迟) |
> | :--- | :---: | :---: | :---: | :---: | :---: |
> | `balanced`（默认） | `0.38` | `0.28` | `0.16` | `0.10` | `0.08` |
> | `free_first` | `0.32` | `0.26` | `0.16` | `0.18` | `0.08` |
> | `quality_first`（高难重构/推理） | `0.48` | `0.26` | `0.16` | `0.04` | `0.06` |
> | `low_latency`（高频快速检索） | `0.30` | `0.25` | `0.17` | `0.08` | `0.20` |

#### 与现有 `routingPlan.ts` 的无侵入融合方式

- `routingPlan.ts` 的 `rankCandidatesWithBreakdown()` (`L535`) 采用特征加权和 `totalScore` 与 `RankingBreakdown`。
- 保持既有硬约束绝对优先：
  1. `single_target` / `allowAgentPickEngine === false`（HUD 手动锁定）：**完全尊重用户锁定**，仅执行遥测采集与预检提示，不改变锁定目标。
  2. `agy_official`（`escalation_only: true`）：继续在 `gateNode()` Step 0 绝对隔离，永不进入自动路由池。
  3. 其余自动策略下，将 $W(a, t, x) \in [0, 1.12]$ 映射为归一化路由特征 `routerMemoryScore = W(a, t, x) * 100`（并拆分为 `memQuality` / `memReliability` / `memHeadroom` / `memCost` / `memLatency` / `memExplore` 写入 `RankingBreakdown.features`），替代现有粗糙的 `computeRecentModelHealthPenalty()`（仅扫描最近 10 条内存任务）。
  4. `providerPriority` 保留为同分区间（分差 `< 5` 分）与同档位 tie-breaker，保证用户拖拽排序依然生效。

---

### 5.2 用户真实付费标签（`userBillingTag`）解析与成本因子计算

**核心原则**：免费与否**不再由供应商 ID 正则或上游目录 `is_free` 独断**，而是建立 **3 级权威优先级**：

1. **最高优先级**：单模型覆盖 `ProviderModelSpec.user_billing_tag`（若用户为某供应商下个别模型单独打标）。
2. **次高优先级**：供应商级标签 `ProviderConfig.billing.userBillingTag`（用户在 HUD 供应商卡片上明确勾选“真免费 / 订阅制已付费 / 按量充值已付费”）。
3. **兜底（`unknown`）**：仅当用户从未标注时，降级参考现有 `costRouter.ts` `isModelFree()`（本地 `category === 'local'` 或零单价）并视作 `unknown`（默认按偏保守的轻量成本系数处理，避免把实际付费账户当成免费白嫖池狂刷）。

**成本效用 $C_a(x) \in [0, 1]$ 计算规则**：

- **`free_verified`（用户确认真实免费）**：
  $$C_a(x) = 1.0$$
  同时在 `routingPlan.ts` 中归入 `bucket = 0`（零真实支出池），`subagent-reminder-hook.mjs` 仅将 `free_verified`（或未标记但确认为本地/明确免费）的供应商纳入 “Free Workers” 计数。
- **`paid_subscription`（用户真实付费订阅，如 Pro/Team 包月）**：
  边际现金支出为 0，但消耗用户花真钱买的套餐额度，采用摊薄+配额消耗压力模型：
  $$C_a(x) = 0.78 \cdot \big(1 - 0.5 \cdot \text{quotaBurnPressure}_a\big) \in [0.39, 0.78]$$
  其中 $\text{quotaBurnPressure}_a \in [0, 1]$ 来自 `state.quotas[providerId]` 的窗口已用比例（无配额数据时取 `0.2`）。
- **`paid_payg`（用户真实按量充值付费）**：
  结合本次预估峰值与缓存命中率计算单次真实美元成本（复用 `src/hub/routing/costScorer.ts` `computeEffectiveBlendedCost`）：
  $$\widehat{\text{CostUsd}}_a(x) = \frac{\widehat{I}(x) \cdot \overline{\text{Exp}}_{a,t} \cdot P_{\text{in,eff}} + \widehat{O}(t) \cdot P_{\text{out}}}{10^6}$$
  $$C_a(x) = \frac{1}{1 + \lambda_u \cdot \ln\!\big(1 + \widehat{\text{CostUsd}}_a(x) / c_{\text{ref}}\big)}$$
  默认 $c_{\text{ref}} = \$0.01$ / 次，$\lambda_u = \text{billing.costSensitivity} ?? 1.0$。即使某模型的上游目录误标了 `is_free: true`，只要用户将供应商标为 `paid_payg`，也会强制退出 `bucket = 0` 并按真实单价参与竞争。
- **`unknown`（未打标遗留供应商）**：
  若 `isModelFree()` 为真且为本地模型 → 按 `free_verified` 处理；若为云端免费目录且未打标 → $C_a(x) = 0.85$（略低于用户显式认证的 `free_verified = 1.0`）；否则按目录价格套用 `paid_payg` 公式。

---

### 5.3 双层记忆更新、模型升级自适应与避坑规则提炼

#### Layer 1：数值能力画像（EMA + 非对称峰值跟踪 + 模型升级快速洗白）

每次非 `infra_transient` 运行结束后，更新 `(subagent_id, task_type)` 对应 `subagent_profiles`：

1. **配置指纹变化检测（模型升级 / Prompt 改动快速洗白）**：
   - 计算 `config_fingerprint = sha256(providerId | modelId | thinkingLevel | baseUrl | promptTemplateVersion).slice(0, 12)`。
   - 若检测到 `config_fingerprint` 变更：不清空历史，而是执行 **软重置（Soft Decay Reset）**：将历史等效权重折半（`sample_count = Math.min(sample_count, 2)`），且接下来 5 次运行将学习率临时提升至 $\alpha_{\text{fast}} = 0.45$（之后回落至默认 $\alpha = 0.25$），确保模型升级或修复 Prompt 后 3–5 次成功即可快速洗白历史差评。
2. **标准 EMA 更新（$\alpha = 0.25$）**：
   - $Q_{\text{new}} = \alpha \cdot Q_{\text{current}} + (1 - \alpha) \cdot Q_{\text{old}}$
   - $E^{\text{cap}}_{\text{new}} = \alpha \cdot \mathbb{I}[\text{fault\_layer} = \text{capability\_failure}] + (1 - \alpha) \cdot E^{\text{cap}}_{\text{old}}$
   - 膨胀率双轨更新（防止一次偶发正常拉低防爆防线）：
     - 均值轨：$\text{exp\_ema}_{\text{new}} = \alpha \cdot \text{actual\_exp} + (1 - \alpha) \cdot \text{exp\_ema}_{\text{old}}$
     - 高位轨（非对称学习率）：若 $\text{actual\_exp} > \text{exp\_p90}$ 则用 $\alpha_{\uparrow} = 0.35$ 快速抬高；否则用 $\alpha_{\downarrow} = 0.10$ 缓慢回落。
     - 若发生 `context_overflow`，以等效膨胀率 $\max(\text{actual\_exp},\; 1.25 \cdot \text{context\_limit} / \max(1, \text{input\_tokens}))$ 更新，确保下次立刻收紧预检。
   - 延迟与成本轨：仅在成功或有效执行（`latency_ms > 0`）时按 $\alpha = 0.25$ 更新 `latency_ms_ema` 与 `cost_usd_ema`。

#### Layer 2：规则/避坑记忆（Procedural / Episodic Memory）

- **触发条件**：按 `(subagent_id, task_type, error_type, pattern_key)` 聚合最近 14 天内的 `subagent_runs`，**仅当同类模式累计出现 ≥ 2 次** 时才提炼或强化一条 `subagent_pitfalls` 记录。
- **Phase 1–2 默认确定性规则模板（0 LLM token 消耗，≤20 汉字）**：
  - `overflow:files>=N` → `单次超{N}个文件易爆上下文，请按模块拆分`
  - `overflow:high_expansion` → `检索膨胀率均值{X}x，派发前请限定目录`
  - `tool_schema:repeated` → `复杂多参数工具易报JSON错，宜派发单文件任务`
  - `tool_loop:repeated` → `大范围排查易陷入重复读盘，请附精确行号锚点`
  - `max_turns_exhausted` → `超过{K}轮仍未改盘，需缩小任务边界后再派发`
- **淘汰与自愈机制**：
  - 若某条避坑规则对应模式连续 **10 次同类成功运行未再触发** 或超过 **30 天未复发**，置信度 `confidence` 衰减至 `< 0.35` 后自动置为 `status = 'decayed'`，退出主 Agent 路由卡片注入，避免陈旧避坑信息长期占据 token 预算。
- **Phase 3 可选增强**：挂载 `AsyncSmallLlmExtractor`（调用 `tier_fast` 免费模型，严格限制输入 ≤500 tokens、输出 ≤40 tokens），仅在规则模板无法匹配的非结构化 `logic_fail` 连续出现 ≥3 次时异步总结避坑短句。

---

### 5.4 L2 能力熔断器与恢复机制

与现有 `src/hub/state/circuitBreaker.ts`（L1 传输/网络熔断）保持完全独立，持久化在 SQLite `circuit_states` 表中，键为 `<subagent_id>|<task_type>`：

```mermaid
stateDiagram-v2
    [*] --> CLOSED
    CLOSED --> OPEN : 连续 3 次 L2 capability_failure
    OPEN --> HALF_OPEN : 冷却 10 分钟到期 (指数退避上限 60 分钟)
    HALF_OPEN --> CLOSED : 单次探活成功 (清空计数)
    HALF_OPEN --> OPEN : 探活再次 L2 失败 (cooldown × 2)
    CLOSED --> CLOSED : 任意 L1 infra_transient (不累加 L2 计数)
```

- **降权 vs 硬跳过双模式**：
  - 若当前任务类型仍有 ≥2 个健康候选节点：`OPEN` 状态直接降权乘以 `0.10`（实际上排在所有健康候选之后，避免无意义派发）。
  - 若所有候选均已 `OPEN`：自动选冷却剩余时间最短的节点进入 `HALF_OPEN` 探活，避免全军覆没导致的“全部不可用死锁”。

---

### 5.5 从 EMA 平滑演进到 Contextual Bandit 的接口抽象

为避免 Phase 3 重写路由核心，在 `src/hub/memory/weightPolicy.ts` 定义统一策略接口：

```ts
export interface RoutingFeatureContext {
  taskType: RouterTaskType;
  complexity: 'light' | 'medium' | 'heavy';
  estInputTokens: number;
  fileCount: number;
  isWriteTask: boolean;
  requiresWeb: boolean;
  strategy: 'balanced' | 'free_first' | 'quality_first' | 'low_latency';
}

export interface PolicyScoreResult {
  weight: number;                // 综合权重 [0, 1.12]
  propensity: number;            // 选中概率估计（Bandit / IPS 离线回放用）
  components: {
    quality: number;
    reliability: number;
    headroom: number;
    cost: number;
    latency: number;
    explore: number;
    circuitMultiplier: number;
  };
}

export interface WeightPolicy {
  readonly name: string; // 'ema_ucb_v1' | 'linucb_v1' | 'thompson_v1'
  score(
    ctx: RoutingFeatureContext,
    profile: SubagentProfileRecord,
    billing: ResolvedBillingInfo,
    circuit: CapabilityCircuitState,
    poolStats: { totalTaskSamples: number; nowMs: number },
  ): PolicyScoreResult;
  onOutcome?(
    ctx: RoutingFeatureContext,
    run: RunTelemetryRecord,
  ): void;
}
```

- **Phase 2 默认实现 `EmaUcbPolicy`**：完全无矩阵求逆、零外部数学库、纯 TypeScript O(1) 计算，确定性可解释。
- **Phase 3 可插拔实现 `LinUcbPolicy` / `ThompsonSamplingPolicy`**：
  - 特征向量 $d = 8$ 维：`[1, log1p(estInputTokens/1000), min(1, fileCount/10), isWriteTask, complexityNum, peakUtilPrior, costNorm, latencyNorm]`。
  - 利用 Phase 2 已落库的 `routing_decisions`（含 `propensity_score`）与 `subagent_runs`（含 `quality_score`）做离线回放验证（IPS/DR 估计）确认胜过 `EmaUcbPolicy` 后，再经配置项 `routerMemory.policy = 'linucb_v1'` 热切换，并始终受 `ContextBudgetGuard` 与 `P_circuit` 硬底线兜底。

---

### 5.6 防爆上下文与防报错硬防线（派发前 + 执行期）

#### 防线一：派发前上下文预算预检闸门（`ContextBudgetGuard`）

挂载于 `TaskManager.run()` 中 `resolveRoutingPlan()` 之后、`executeCandidateLoop()` 之前（同时在 `routingPlan.ts` 的候选排序阶段参与筛选）：

1. **预测峰值计算**：
   $$\widehat{\text{Peak}}(a, t, x) = \widehat{I}(x) \times \overline{\text{Exp}}_{a,t} + R_{\text{output}}(a)$$
   其中 $R_{\text{output}}(a) = \min(\text{driver === 'api\_agent' ? 4096 : 12000},\; 0.25 \cdot \text{ContextLimit}_a)$，复用 `computeContextBudget()` 的预留输出逻辑。
2. **三档水位阈值**：
   - **安全放行**（$\widehat{\text{Peak}} \le 0.60 \cdot \text{Limit}$）：正常下发，赋予标准 `maxTurns` 与工具输出上限。
   - **警戒放行 + 动态收紧**（$0.60 \cdot \text{Limit} < \widehat{\text{Peak}} \le 0.75 \cdot \text{Limit}$）：自动下调执行期 `maxTurns` 与 `maxToolOutputChars`（见防线二），并在 `routing_decisions` 记录 `allow_clamped`。
   - **硬拦截**（$\widehat{\text{Peak}} > 0.75 \cdot \text{Limit}$）：
     - 若候选池中存在其他窗口更大或膨胀率更低且满足 $\le 0.75 \cdot \text{Limit}$ 的候选（且非用户硬锁单目标），**自动无缝切换至该安全候选**，不打扰主 Agent；
     - 若**所有可用候选**（或用户显式锁定的单目标）均突破 `75%` 安全线，**拒绝执行**（HTTP `422`，不消耗上游模型调用与重试配额），向主 Agent 返回标准结构化协议：

```json
{
  "ok": false,
  "status": "rejected_budget",
  "code": "PRECHECK_CONTEXT_OVERFLOW_RISK",
  "target_subagent": "groq_free:llama-3.3-70b-versatile",
  "task_type": "retrieval",
  "metrics": {
    "estimated_input_tokens": 11800,
    "historical_expansion_ratio": 8.4,
    "predicted_peak_tokens": 99120,
    "context_limit": 128000,
    "safe_threshold_tokens": 96000,
    "recommended_max_input_tokens": 10500
  },
  "suggested_actions": [
    {
      "action": "split_task",
      "detail": "当前输入预计在多轮工具调用后膨胀至 ~99k（超 128k 的 75% 安全线），建议按目录/模块拆分为 2 个并发子任务。"
    },
    {
      "action": "compress_first",
      "detail": "先调用大窗口只读 subagent（如 google_gemini:gemini-2.5-flash，安全输入上限 ~90k）提炼文件清单与行号锚点，再派发编辑。"
    }
  ]
}
```

#### 防线二：执行期隔离、动态工具截断与轮内主动压缩

1. **动态 `maxTurns` 计算**（传入 `runApiAgentTask` 与 CLI 执行器）：
   $$\text{effectiveMaxTurns} = \min\!\Big(\text{policyCap},\; \max\!\big(3,\; \lfloor \frac{0.75 \cdot \text{Limit} - \widehat{I}(x)}{\max(1500,\; \text{avgTurnGrowth}_{a,t})} \rfloor\big)\Big)$$
   例如：高余量 coding 任务允许 10–12 轮；处于 65% 水位的警戒任务自动收敛到 5–6 轮，且保留倒数第 2 轮的“尽快收敛交付”提示（复用 `apiAgent.ts` L1177 已有机制）。
2. **动态 `maxToolOutputChars` 计算**（传入 `apiAgentTools.ts` `LocalToolContext`）：
   - 取代目前静态写死的 `MAX_READ_BYTES = 32KB` / `MAX_CMD_OUTPUT_CHARS = 8000` / `MAX_SEARCH_OUTPUT_BYTES = 16KB`。
   - 每轮调用工具前，根据当前剩余安全预算 $B_{\text{rem}} = \max(0,\; 0.72 \cdot \text{Limit} - \text{currentContextTokens})$ 动态计算单次工具返回上限：
     $$\text{maxToolOutputChars} = \text{clamp}\!\big(\lfloor B_{\text{rem}} \times 0.15 \times 3.2 \rfloor,\; 2400,\; 24000\big)$$
   - 超限工具输出统一调用现有 `foldToolOutput()` (`src/hub/contextCompactor.ts`) 执行“头 30 行 + 尾 50 行 + 省略行数提示”，并递增 `tool_truncation_count`。
3. **轮内主动压缩（补齐 `apiAgent.ts` 缺口）**：
   - 在 `apiAgent.ts` `for (let turn = 0; turn < maxToolTurns; turn += 1)` 每轮发起 fetch **之前**，估算当前 `body.messages` token 数；若超过 `0.65 * contextLimit`（或 `compactionConfig.highWaterTokens`），主动触发现有 `compactMessagesIfNeeded()`（Phase A 确定性折叠中间历史工具结果，0 LLM 成本；仍超水位再触发 Phase B 摘要），而非等到上游报 HTTP 400/413 才事后抢救。
4. **执行期死循环早停（Dead-Loop Breaker）**：
   - 在 `apiAgent.ts` 维护最近 6 次工具调用的 `sha256(toolName + normalizedArgs)` 窗口；连续 2 次相同调用向模型注入一次纠偏提示；连续 3 次相同调用直接提前终止并返回 `tool_loop` 故障，避免白烧轮次和上下文。
5. **返回体隔离（Isolate）**：
   - 继续沿用 `apiAgent.ts` 的 `injectReturnDirective: true` 与 `contractV1.ts` 的 bounded manifest，确保写回主 Agent 的始终是高信噪比结构化摘要（≤800 tokens），绝不把中间多轮 `tool_result` 原文泄露给主 Agent。

---

## 6. 主 Agent 路由卡片与 Prompt 改造方案

### 6.1 注入渠道与原地刷新策略（零主上下文膨胀）

严禁让主 Agent 自行查询 SQLite 或读取原始流水，采用 **双渠道协同 + 严格定长（≤180 tokens）**：

1. **渠道 A（被动感知 — 极速本地 Hook）**：改造现有 `plugin/antigravity-subagent-hub/scripts/subagent-reminder-hook.mjs`（`PreInvocation` hook）。
   - 该脚本目前每轮（带节流，默认每 6 轮或新用户提问时）读取本地 JSON 注入 1 行 `[Subject Harness | ...]`，耗时 `<5ms`。
   - 升级后同步读取 `<dataDir>/hub/routing-card-cache.json`（由 Hub 在记忆更新后原子写入，≤2KB），仅在 **新用户任务首轮 / 熔断或避坑规则发生变化 / 超过节流间隔** 时原地注入精简路由卡片。
   - **Prompt Cache 保护**：仅注入在最新用户轮次附近的 `PreInvocation` 系统消息中（不修改系统级顶层 System Prompt 前缀），因此 **完全不会破坏主 Agent 长会话的前缀 KV Prompt Cache**！
2. **渠道 B（主动决策 — MCP 能力发现增强）**：改造 `OrchestratorService.getCapabilities()` (`src/hub/orchestrator/adapters.ts` L2266) 及 `get_worker_capabilities` 返回体。
   - 保留原有 `workers` / `nonRoutableWorkers` 结构向后兼容，新增一个紧凑顶级字段 `routingCard`（纯文本 ≤180 tokens）及精简 `profileSummary`（仅 Top-5 可用槽位核心数值），供主 Agent 在规划复杂 DAG 前直接决策。

### 6.2 路由卡片具体文本格式示例

```text
[Subject Harness 实时路由卡 | 模式: ORCHESTRATOR]
- google_gemini:gemini-2.5-flash [真免费] | code:0.86 ret:0.92 | 安全输入<=110k | 正常
- wb-cn:glm-4.7                  [订阅]   | code:0.90 ret:0.78 | 安全输入<=14k  | 正常
- opencode-go:qwen3-coder        [真免费] | code:0.81 ret:0.69 | 安全输入<=8k   | 避坑: 单次超4文件易漏改，按模块拆分
- groq_free:llama-3.3-70b        [真免费] | code:0.68 ret:0.74 | 安全输入<=12k  | 避坑: 宽泛搜索膨胀14x，需限定目录
- deepseek:deepseek-chat         [按量付费]| code:0.93 ret:0.82 | 安全输入<=10k  | 熔断冷却(余6m)
提示: 大检索优先高安全输入节点；超限将触发预算拦截并给拆分建议。
```

### 6.3 精确 Token 开销与防膨胀预算评估

| 组成项 | 数量上限 | 字符估算 | Token 估算（中英混合） | 硬约束护栏 |
| :--- | :--- | :--- | :--- | :--- |
| 卡片头部（模式 + 策略） | 1 行 | ~36 chars | ~14 tokens | 固定模板 |
| 候选摘要行（按综合权重 Top-K） | **最多 5 行** | 每行 ≤75 chars | 5 × ~28 = ~140 tokens | 超过 5 个活跃节点时仅展示 Top-4 + 1 个最佳检索/大窗口节点，其余归并 `+N more` |
| 单行避坑短句 | 每节点最多 1 条 | ≤20 汉字 / ≤50 ASCII | 已含在单行预算内 | 超长强制截断；仅展示 `confidence >= 0.6` 且未过期的 top-1 规则 |
| 卡片尾注 | 1 行 | ~34 chars | ~16 tokens | 固定模板 |
| **合计总开销** | **≤ 7 行** | **≤ 450 chars** | **约 140–175 tokens** | **硬上限 200 tokens**（`RoutingCardRenderer` 校验 `estimateTokens(card) <= 200`，超限自动削减展示行数） |

- **刷新频率与净增上下文**：依托现有 `subagent-reminder-hook.mjs` 的 `shouldInjectReminder()` 节流器（默认 6 轮或新用户 Prompt 时触发，外加 `cardHash` 比对——若卡片内容与上次注入完全一致且未超 6 轮，则退化为原 1 行 30-token 简短提醒），全会话平均每轮净增开销 **< 45 tokens**。

---

## 7. 分阶段实施路线图（精确到文件级改动）

遵循“**先止血再提智、先积累数据再开权重、全程 Feature Flag 一键回滚**”的工程原则，分为 3 个独立可验收阶段。

### Phase 1（MVP 止血）：纯本地 SQLite Telemetry + 上下文预检拦截 + 执行期工具截断与轮内压缩 + 用户真实付费标签

**阶段目标**：先不改变路由排序逻辑（Shadow 观察模式），第一时间把“爆上下文”和“环境错误伤逻辑重试”压下去，同时积累高质量真实运行流水并让用户在 HUD 标注真实付费状态。

| 操作 | 文件路径 | 核心函数 / 类型签名 | 改动要点 |
| :--- | :--- | :--- | :--- |
| **新增** | `src/hub/memory/types.ts` | `RouterTaskType`, `FaultLayer`, `ClassifiedErrorType`, `RunTelemetryRecord`, `SubagentProfileRecord`, `PitfallRecord`, `ContextBudgetDecision`, `RouterMemoryConfig` | 冻结 Phase 1–3 共享纯类型契约 |
| **新增** | `src/hub/memory/sqliteAdapter.ts` | `openRouterMemoryDb(hubDir: string): SqliteDbHandle \| null`<br>`runMigrations(db: SqliteDbHandle): void` | 封装 Node ≥ 22.12 内置 `node:sqlite` (`DatabaseSync`)，开启 WAL / `busy_timeout=5000` / 权限 `0o600`；缺失时优雅降级不阻断主链路 |
| **新增** | `src/hub/memory/telemetryStore.ts` | `class RouterMemoryStore`<br>`recordRun(run: RunTelemetryRecord): void`<br>`queryRecentRuns(filter): RunTelemetryRecord[]`<br>`pruneOldRuns(retentionDays = 30): number` | 同步事务写入 `subagent_runs`，带输入脱敏、定时清理过期流水（默认保留 30 天 / 上限 50,000 行） |
| **新增** | `src/hub/memory/faultTaxonomy.ts` | `classifyRunFault(err: unknown, ctx: FaultContext): { faultLayer: FaultLayer; errorType: ClassifiedErrorType; errorFingerprint: string }` | 精确剥离 L1 `infra_transient` 与 L2 `capability_failure` |
| **新增** | `src/hub/memory/contextBudgetGuard.ts` | `evaluateContextBudget(input: BudgetGuardInput): ContextBudgetDecision`<br>`computeDynamicTurnAndToolBudget(ctx: DynamicBudgetInput): { maxTurns: number; maxToolOutputChars: number }` | 派发前 75% 峰值预检拦截 + 60%–75% 警戒动态收紧 + 结构化 `PRECHECK_CONTEXT_OVERFLOW_RISK` 拒绝协议 |
| **新增** | `src/hub/memory/billingResolver.ts` | `resolveEffectiveBilling(provider: ProviderConfig, model?: ProviderModelSpec): ResolvedBillingInfo` | 落实用户 `userBillingTag` 最高优先级覆盖逻辑 |
| **修改** | `src/hub/types.ts` | 扩展 `ProviderConfig.billing?: ProviderBillingProfile`<br>扩展 `ProviderModelSpec.user_billing_tag?: UserBillingTag` | 完全可选向后兼容字段，不破坏现有 `providers.json` |
| **修改** | `src/hub/config.ts`<br>`src/hub/routes/providerAuthRoutes.ts`<br>`src/customIpc.ts`<br>`src/hud/providerCards.ts`<br>`src/hud/floatingHub.ts` | `UpdateProviderConfigInput.billing?: ProviderBillingProfile` | HUD 每个供应商卡片增加“计费状态”下拉标签：`真免费 / 订阅已付费 / 按量已付费 / 未标注`（`unknown` 提示角标），持久化进 `providers.json` |
| **修改** | `src/hub/drivers/apiAgent.ts` | 扩展 `ApiAgentResult`: `initialInputTokens`, `peakContextTokens`, `turnsUsed`, `toolErrorCount`, `toolSchemaErrorCount`, `emptySearchCount`, `repeatedCallCount`, `toolTruncationCount` | 1. 按轮记录 `peakContextTokens = max(u.input)`<br>2. 在 `for (turn)` 循环内超 65% 水位主动触发 `compactMessagesIfNeeded()`<br>3. 连续 3 次同参工具调用触发 `tool_loop` 早停 |
| **修改** | `src/hub/drivers/apiAgentTools.ts` | `LocalToolContext.maxToolOutputChars?: number` | 将静态字节/字符上限改为动态受控，超限统一走 `foldToolOutput()` |
| **修改** | `src/hub/orchestrator/faultClassifier.ts` | 修复 `classifyOrchestratorFault()` | 将 `CLI_NOT_CONFIGURED`、`NO_CANDIDATES`、`AUTH_CONFIG` 归入 `worker_fault`，止住无效消耗任务逻辑重试额度 |
| **修改** | `src/hub/taskManager.ts`<br>`src/hub/execution/fallbackGuard.ts`<br>`src/hub/index.ts` | 挂载 `routerMemory?: RouterMemoryMiddleware` | 在 `TaskManager.run()` 挂载预检闸门；在 `finalizeRunSuccess`/`finalizeRunFailure` 写入 `subagent_runs`（Shadow 记录，尚不改排序） |

**Phase 1 验证与回滚**：
- **验证**：单元测试 `src/__tests__/router-memory-sqlite.test.ts`（WAL 并发、schema 迁移、溢出估算与 75% 拦截协议、L1/L2 错误剥离、工具动态截断、`userBillingTag` 覆盖 `is_free`）；运行现有全量 `vitest run` 确认零回归；实机跑 3–7 天验证 `router-memory.sqlite` 落盘完整、爆上下文率显著下降。
- **回滚**：在 `hub-state.json` 提供开关 `routerMemory.enabled`（默认 `true`）与 `routerMemory.precheckGuardMode: 'off' | 'warn' | 'enforce'`；发现误拦截时切至 `'warn'` 或 `'off'` 即可秒级回退原行为，保留已落库数据。

---

### Phase 2（数据驱动分工）：自动打分 + EMA 权重引擎 + L2 熔断 + 主 Agent 路由卡片动态注入

**阶段目标**：基于 Phase 1 攒下的真实流水，开启免人工客观打分、EMA 能力画像矩阵、含真实付费成本与延迟因子的综合动态路由权重、L2 专项熔断，以及 ≤180 tokens 极简路由卡片注入。

| 操作 | 文件路径 | 核心函数 / 类型签名 | 改动要点 |
| :--- | :--- | :--- | :--- |
| **新增** | `src/hub/memory/qualityScorer.ts` | `scoreRunImmediately(run: RunTelemetryRecord): { score: number; signals: Record<string, unknown> }`<br>`applyDelayedReworkPenalty(store, sessionId, fingerprint): void`<br>`applyDelayedCitationBoost(store, sessionId, referencedTokens): void` | 落地 Coding / Retrieval / Context / Tool 客观代理信号打分 + 5 分钟同路径返工检测 + 10 分钟检索结果引用追踪 |
| **新增** | `src/hub/memory/profileUpdater.ts` | `updateProfileEma(db, run, configFingerprint): SubagentProfileRecord`<br>`detectConfigChangeAndSoftReset(prev, nextFingerprint): boolean` | 维护 `subagent_profiles`（$\alpha = 0.25$，高位非对称膨胀率，配置指纹变更软重置 $\alpha_{\text{fast}} = 0.45$） |
| **新增** | `src/hub/memory/capabilityCircuit.ts` | `class CapabilityCircuitBreaker`<br>`evaluate(subagentId, taskType, nowMs): CapabilityCircuitState`<br>`recordOutcome(subagentId, taskType, faultLayer, errorType, nowMs): void` | 持久化于 `circuit_states`，仅响应 L2 `capability_failure`（3 连败开路 10min，HALF_OPEN 单探针） |
| **新增** | `src/hub/memory/weightPolicy.ts` | `interface WeightPolicy`<br>`class EmaUcbPolicy implements WeightPolicy` | 实现 §5.1 完整公式 $W(a, t, x)$（含 `userBillingTag` 成本因子 $C_a$、延迟因子 $L_{a,t}$、UCB+时间衰减探索项） |
| **新增** | `src/hub/memory/routingCard.ts` | `renderRoutingCard(db, state, configs, maxTokens = 180): RoutingCardPayload`<br>`writeRoutingCardCacheAtomic(hubDir, payload): void` | 生成 ≤180 tokens 定长路由卡片，原子写 `hub/routing-card-cache.json`（2s 防抖） |
| **新增** | `src/hub/memory/middleware.ts` | `class RouterMemoryMiddleware`<br>`beforeDispatch(ctx): PreDispatchAdvice`<br>`afterAttempt(record): void`<br>`scoreCandidateForPlan(node, ctx): PolicyScoreResult` | 汇总预检、打分、记忆更新、熔断、决策记录（`routing_decisions`）与卡片刷新的单一门面 |
| **修改** | `src/hub/routingPlan.ts`<br>`src/hub/costRouter.ts` | 扩展 `RankCandidatesOptions.memoryScorer`<br>升级 `isModelFree()` 支持 `resolveEffectiveBilling()` | 1. 将 `EmaUcbPolicy` 特征接入 `rankCandidatesWithBreakdown()`，替代粗糙的 `computeRecentModelHealthPenalty()`<br>2. 用 `userBillingTag` 取代纯目录 `is_free` 判定<br>3. 严格保留 `single_target` 锁定、`agy_official` 隔离与 `providerPriority` tie-breaker |
| **修改** | `src/hub/orchestrator/workerPool.ts`<br>`src/hub/orchestrator/adapters.ts` | `WorkerPool.selectWorker()` 接入动态权重排序<br>`OrchestratorService.getCapabilities()` 附加 `routingCard` | DAG 调度消费同一套动态权重；`get_worker_capabilities` 输出紧凑路由卡 |
| **修改** | `plugin/antigravity-subagent-hub/scripts/subagent-reminder-hook.mjs` | 升级 `evaluatePreInvocation()` | 1. 移除供应商 ID 免费正则猜测，优先读取 `billing.userBillingTag`<br>2. 读取 `routing-card-cache.json`（<5ms，零网络，无 SQLite 依赖）并按 `cardHash` + 节流注入定长路由卡 |
| **修改** | `src/hub/routes/healthRoutes.ts`<br>`src/hub/httpRoutes.ts` | 新增 `GET /_hub/router-memory/snapshot`、`POST /_hub/router-memory/reset` | 暴露只读画像/熔断/卡片诊断接口及单节点手动重置接口 |

**Phase 2 验证与回滚**：
- **验证**：单元测试 `src/__tests__/router-memory-weight-and-card.test.ts`（EMA 收敛、L1 故障零污染验证、模型升级指纹软重置、L2 熔断三态转换、路由卡严格 ≤200 tokens、`paid_payg` 覆盖伪 `is_free`、HUD 锁定时绝不越权）；集成测试模拟多轮派发验证 `routing_decisions` 留痕与 `subagent-reminder-hook.mjs` <5ms 延迟基准。
- **回滚**：Feature Flag `routerMemory.routingMode: 'shadow' | 'active'`（默认先 `'shadow'` 观察 24h 比对排序差异，再切 `'active'`）；异常时切回 `'shadow'` 立即恢复既有静态 `routingPlan.ts` 排序，无需删库。

---

### Phase 3（记忆进化与算法升级，按需开启）：避坑短句自动提炼 + Contextual Bandit 探索升级

**阶段目标**：在积累充足样本（建议 ≥200 条有效运行流水）后，激活程序性避坑记忆闭环与可选 Bandit 策略升级，并提供 HUD 可视化面板。

| 操作 | 文件路径 | 核心函数 / 类型签名 | 改动要点 |
| :--- | :--- | :--- | :--- |
| **新增** | `src/hub/memory/pitfallExtractor.ts` | `interface PitfallExtractor`<br>`class RuleTemplatePitfallExtractor`<br>`class AsyncSmallLlmPitfallExtractor` (可选) | 按 `(subagent_id, task_type, error_type, pattern_key)` 聚类，≥2 次同类错误提炼 ≤20 字避坑短句写入 `subagent_pitfalls`；连续 10 次成功或 30 天未复发自动衰减淘汰 |
| **新增** | `src/hub/memory/banditPolicy.ts` | `class LinUcbPolicy implements WeightPolicy`<br>`class ThompsonSamplingPolicy implements WeightPolicy`<br>`evaluateOfflineIps(db, policy): OfflineEvalReport` | 8 维上下文线性 Bandit；上线前必须用 `routing_decisions` 做离线 IPS 回放验证胜率优于 `EmaUcbPolicy` |
| **新增** | `src/hub/memory/otelExporter.ts` (预留) | `interface TelemetryExporter`<br>`exportRunsToOtlpJsonl(db, sinceMs, outPath)` | 将 SQLite `subagent_runs` 按 OTel GenAI Span 格式导出，零侵入对接未来外部可观测平台 |
| **修改** | `src/hub/memory/routingCard.ts`<br>`src/hud/overviewPanel.ts`<br>`src/hud/providerCards.ts` | 路由卡拼接 Top-1 `active` 避坑短句；HUD 展示各供应商能力画像徽章与一键清除避坑/熔断按钮 | 让用户对“为什么选它、为什么避开它”完全透明可控 |

**Phase 3 验证与回滚**：
- **验证**：离线回放测试验证 `LinUcbPolicy` 在历史样本上的预期质量/防爆收益高于 `EmaUcbPolicy`；避坑规则单元测试验证 ≥2 次触发、≤20 字硬截断与 10 次成功自动淘汰。
- **回滚**：`routerMemory.policy: 'ema_ucb_v1' | 'linucb_v1' | 'thompson_v1'` 与 `routerMemory.pitfallsEnabled: boolean` 均可独立热切换回退。

---

## 8. 边界风险与防退化设计

| 风险场景 | 根因分析 | 防退化工程设计 |
| :--- | :--- | :--- |
| **1. SQLite 并发写入竞争（`SQLITE_BUSY`）** | `submit_and_wait` 并发跑 4–8 个 worker 同时结束，以及 Electron 主进程与 `hub-daemon.mjs` 可能同时访问数据目录 | 1. 强制开启 `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;`。<br>2. **单一写进程归属**：仅由持有 Hub HTTP 端口的活跃 Hub 实例（`runtime.json` 对应 PID）打开读写连接；`subagent-reminder-hook.mjs` **绝不直接打开 SQLite**，只读原子替换的 `routing-card-cache.json`。<br>3. 写事务短小化（单次 `recordRun + updateProfileEma` < 2ms），并加内存微队列串行化批量落盘；极端锁冲突时捕获并记录告警，绝不让遥测写入异常打断任务返回。 |
| **2. Electron 与 Node 的 `node:sqlite` 兼容性** | 系统 Node ≥ 22.12 原生内置 `node:sqlite`，但部分旧版 Electron 宿主内嵌 Node 可能未启用该模块 | `sqliteAdapter.ts` 采用特性探测加载，不引入原生 C++ `better-sqlite3`（彻底杜绝 `app.asar` ABI 崩溃）；检测到旧宿主缺模块时自动将记忆层降级为 `SQLITE_UNAVAILABLE` fail-open 告警，并优先通过 `hub-daemon.mjs`（系统 Node）提供 SQLite 服务。 |
| **3. 冷启动偏差（新模型没数据选不上，或首轮失误被一棒打死）** | 新接入供应商无历史记录，或者首轮偶然遇到冷门难题失败导致 $Q$ 骤降 | 1. **中性偏高先验**：$Q_0 = 0.75$、$R_0 = 0.90$、$L_0 = 0.60$。<br>2. **UCB 探索项**：样本数 $n_{a,t} = 0$ 时获得额外 `+0.08~0.12` 探索加分，确保新模型自动获得试跑机会。<br>3. **冷启动平滑保护**：前 3 个样本采用贝叶斯伪计数平滑（等效先验权重 $m = 2$），防止第 1 次偶然失败把 $Q$ 瞬间砸穿到 `0.0`。 |
| **4. 历史差评锁死（模型升级/修好后永不被选中）** | 某模型曾因旧版 Bug 评分跌到 0.35，升级模型或调优 Prompt 后因权重低一直拿不到流量 | 三重破冰机制：<br>1. **配置指纹变化自动软重置**：`modelId / thinkingLevel / baseUrl / promptVersion` 变化时自动缩短历史记忆并启用 $\alpha_{\text{fast}} = 0.45$ 快速洗白。<br>2. **时间衰减回流**：超过 24h 未被选中的候选自动获得 `+0.05` 探索回流。<br>3. **HUD 手动重置按钮**：支持用户一键清空指定节点历史差评与 L2 熔断。 |
| **5. 主 Agent 忽视路由卡片（仍把大任务硬塞给小窗口/熔断节点）** | 路由卡片只是软提示，长对话中主 Agent 可能忽略提示并显式指定 `engine` | **软引导 + 硬闸门双保险**：<br>1. 自动模式下路由权重大部分由 Hub 侧 `routingPlan.ts` 强制生效，不完全依赖主 Agent 记忆卡片。<br>2. 即便主 Agent 显式指定错误目标，派发前 `ContextBudgetGuard` 仍会执行 75% 硬拦截并返回带可执行建议的 `PRECHECK_CONTEXT_OVERFLOW_RISK`，且执行期动态 `maxTurns` / `maxToolOutputChars` / 轮内压缩兜底。 |
| **6. 监控层引入高延迟或反向撑爆主 Agent 上下文** | 同步统计/LLM 打分拖慢响应，或每轮注入过长统计信息造成主会话 Token 暴涨、KV Cache 失效 | 1. **零 LLM 打分**：Phase 1–2 所有打分、EMA、避坑规则均为纯 CPU 确定性计算（单次 < 2ms）。<br>2. **硬编码 200-token 预算天花板**：`RoutingCardRenderer` 实测 `estimateTokens(card) <= 200`；卡片仅作为 `PreInvocation` 尾部消息按节流+哈希变化注入，不改动 System Prompt 顶部前缀，**零 KV Cache 失效**。<br>3. **SQLite 体积控制**：`subagent_runs` 默认 30 天滚动清理 + `PRAGMA incremental_vacuum`，数据库体积常年控制在 10MB 以内。 |
| **7. 真实付费标签误标或漏标风险** | 用户忘记标注某个实际按量扣费的 API，导致被当免费池高频调度 | 1. 未标注（`unknown`）的云端供应商若价格 > 0 自动按 `paid_payg` 计费；即使标价 0 且未标注，`unknown` 成本分（`0.85`）也严格低于用户显式确认的 `free_verified`（`1.00`）。<br>2. HUD 供应商卡片对 `unknown` 供应商展示温和提醒角标（`Unverified billing`），引导用户一键确认“真免费 / 订阅付费 / 按量付费”。<br>3. `Agy Official` 始终维持 `escalation_only: true` 独立隔离红线，永不参与自动池竞争。 |
