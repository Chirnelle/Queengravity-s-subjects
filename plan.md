# Plan A：低 Token 分布式调度架构方案（Neon high 定稿）

> 本文件由主 Agent 记录 Neon high 方案，**用户确认前尚未开始任何实施、未改动业务代码**。

- 日期：2026-12-19
- 来源：Neon high（gemini-advisor），task `task_48b4ed267a504f2b93c5`，generation `23`，snapshot `7ad31d704d5f609266083f9a5941c6a97ae596d9e21c2d118e46fdfc87943c73`
- 裁决：`WARN`；user_confirmed: `True`；review_state: `READY`
- 摘要（summary_one_line）：Plan A分5步隔离落地：Step 1先建纯代码DAG/黑板/分层池内核并单测闭环，不碰脏文件
- 约定：本文件所载方案为主 Agent 与 Neon high 后续实施、验收与汇报的唯一基线，双方均不得偏离。

## 一、Neon 总体裁决与建议（advice_for_ag 原文）

```text
verdict: WARN（Plan A 总体可行且高度契合本项目 Hub/ContractV1 基础，但工作区存在 159 项未提交改动及 src/hub/telemetry.ts 编译报错，且 Antigravity 2.41.x 自定义主 Agent/hooks 特性需实测核验；须先由用户确认关键决策并严格按 5 步增量隔离推进）

## 核心结论与 Step 1 落点
- **三层架构落地在本仓 Node/TS**：在 `src/hub/orchestrator/` 新增 0-token 确定性 DAG 调度引擎与黑板存储，直接复用 `ContractV1`、`WorkspaceLock`、`TaskManager`、`routingPlan`、`ProviderRegistry` 与 `atomicJson`，不引入重型框架、不另起 Python 进程。
- **存储选型**：首期采用 `OrchestratorStore` 接口 + 原子 JSON(`run.json`) + 追加日志(`events.jsonl`) + 指针目录(`.orchestrator/runs/<runId>/`)，规避 Electron 原生 SQLite ABI 编译坑，后续可无痛切 `node:sqlite`。
- **为何 Step 1 优先落在纯代码调度内核**：1) 若先致盲主 Agent/上 hooks 会导致主 Agent 丧失实施能力；2) `src/hub/orchestrator/` + `src/__tests__/orchestrator-*.test.ts` 与现有 159 项脏改动及 `telemetry.ts` 报错 100% 物理隔离；3) 先用 Mock Worker 在 <1s 单测中验证最难不变量（DAG/写域互斥/分级池防降级/429·402 静默切池/逻辑失败升级/80-150 token Manifest 预算）。

## 5 步路线图（详见 issues 逐章落入 plan.md）
- **Step 1（内核与黑板）**：纯代码 `src/hub/orchestrator/*` + Mock Worker 单测闭环（零侵入旧文件、不改配置/不部署）。
- **Step 2（接通 Hub & 长阻塞 MCP）**：接入 `TaskManager`/真实驱动与 `httpRoutes`，扩展 `hub-mcp-server.mjs` 新增 `submit_and_wait`（提交+25s 长轮询+progress 心跳）/`get_worker_capabilities`/`read_manifest`，兼容 133 测试与 legacy 工具。
- **Step 3（断点接力 Checkpoint & Handoff）**：落地幂等单元重派、`handoff.md` 3 行协议与剥离私有字段的 provider-agnostic messages 检查点（同模型直喂 / 跨模型精简重建）。
- **Step 4（Antigravity 盲控主 Agent + Hooks 护栏）**：实测验证 `.agents/agents/dispatcher.md`、`timeoutSeconds:-1`、Windows `node` 版 `.agents/hooks.json`（PreToolUse deny + PostToolUse `overwriteResult` 截断）及 5 大漏口防护。
- **Step 5（HUD 管控 + 额度池收口 + 压测）**：HUD 只读展示与中止控制，接通合规 API Key/CLI 池，完成 20-30 任务端到端压测。

## 纪律与门禁
本方案及 `issues` 全部细则写入 `plan.md` 后，双方不得偏离；未经用户批准禁止 commit/push/deploy/reset 或修改第三方 OAuth 账号；每步结束后须按第 6 节模板向 Neon high 汇报证据并请求下一步。
```

## 二、完整方案细则（Neon issues 原文，共 24 条）

### 1.1 总体分布式架构与三层职责边界

采用“稀疏决策主 Agent + 0-Token 确定性调度引擎 + 磁盘共享黑板”三层架构，增量长在本仓库 `src/hub/` 内：
1) 控制面（Main Agent，无状态按需唤醒）：仅负责 Plan（产出结构化 DAG JSON）、Escalation（同任务连续逻辑失败 N 次后修订）与 Final Reduce（仅读极简 Manifest 汇总），物理上不碰业务正文。
2) 确定性调度面（`src/hub/orchestrator/`，0 Token）：维护 DAG 队列、Worker 槽位与健康态机、Tier 分层池、429/402/5xx/Timeout 静默切池与冷却熔断、写域互斥与 Checkpoint 接力，全程不唤醒主 Agent。
3) 数据面（共享黑板 `.orchestrator/runs/<runId>/`）：输入/产出、大日志、overflow 与检查点全落盘，控制面只传 URI 指针与 SHA256。
4) 与现有模块关系：复用 `contractV1.ts`、`workspaceLock.ts`、`telemetry.ts`（只读事件上报，不强耦合当前半成品）及 HUD（只读快照）。

### 1.2 DAG 任务模型、幂等单元与状态机

每个 Run 对应一个有向无环图 `DagSpec`：
- 节点状态机：`PENDING`（依赖未满足）→ `READY`（所有 `dependsOn` 为 `DONE`）→ `RUNNING`（持槽位与写域锁）→ 终态 `DONE` / `FAILED_LOGIC` / `ESCALATED` / `CANCELED` / `SKIPPED`（上游失败自动级联跳过）。
- 幂等单元约束：Plan 按最小可独立验收单元拆分（单文件/单模块/单章节），声明 `taskId`、`dependsOn[]`、`tier`、`writeDomain`、`allowedPaths[]`、`inputUris[]`、`outputUri`、`acceptanceCriteria[]`、`mode('batch_idempotent'|'long_tool')`。
- 静态校验：入队前用 Kahn 拓扑排序检测环、孤立依赖、重名 `taskId` 与越界 `writeDomain`，违规直接 400 拒绝，不烧任何额度。
- 写域互斥：同 `writeDomain`（含父子路径重叠）写任务在调度层串行，只读任务并发，与 `WorkspaceLock` 双重兜底。

### 1.3 故障分类与 Tier 分层能力池防降级

严格隔离“Worker 基础设施故障”与“任务逻辑故障”，防盲切烧光余额：
- Worker 故障（`worker_fault`，不计 `logicFailureCount`）：HTTP `429`（`COOLDOWN_429`）、`402` 或余额/额度耗尽（`EXHAUSTED`）、`500-599`/`408`/断网/超时（`ERROR` + 退避冷却）、`WORKBUDDY_PROFILE_BUSY`（`BUSY` 重排队）。注意现有 `fallbackRouter.ts` 未显式判 `status===402`，新分类器须补齐 `402` → `EXHAUSTED`。触发后静默切换至同 Tier 下一个 `IDLE` Worker。
- 任务逻辑故障（`task_fault`，`logicFailureCount += 1`）：单测失败、验收未过、Manifest 校验失败、空输出、越权写路径。达 `maxLogicFailures`（默认 2，对齐 ContractV1）后标 `ESCALATED` 唤醒主 Agent 仲裁。
- Tier 分层池：`tier_reasoning` / `tier_standard` / `tier_fast`。仅允许同 Tier 切换或显式开关允许时向上升级；**严禁高 Tier 任务静默降级给弱模型**。

### 1.4 共享黑板、Manifest 指针协议与主 Agent Token 预算

- 黑板目录：`<workspace>/.orchestrator/runs/<runId>/` 存放 `run.json`（运行快照）、`events.jsonl`（状态审计日志）、`manifests/<taskId>.json`、`tasks/<taskId>/{handoff.md,checkpoint.messages.jsonl,output.log}`、`overflow/<callId>.txt`。全路径防穿越与拒 symlink。
- 严格 `TaskManifest`（目标 80–150 token，硬上限 `summary <= 300 chars`、`changedPaths <= 20`）：`{ taskId, status, outputUri, diffHash, metrics: { tokensUsed, workerId, durationMs, attempts }, summary, failure? }`。Worker 吐出超长正文时强制落盘 `outputUri` 再生成压缩 Manifest。
- `submit_and_wait` 回传封顶：20 任务汇总硬控 `<= 10,000 chars`（~2,500 token），仅返回 `runId`、`outcome`、精简 Manifests 与待仲裁摘要。
- 主 Agent 无状态三阶段预算：Plan(~3k) + 调度容灾(0) + Escalation 0-2次(~4k) + Report(~8k) ≈ 1.5万–3万 token。

### 1.5 断点接力：Checkpoint 与 Provider-Agnostic Handoff

按任务类型分两套接力，统一走 `run(taskSpec, handoffCtx) -> TaskManifest` 适配器：
1) 场景 A（`batch_idempotent` 批处理/流水线）：未提交有效 `outputUri` + `manifest` 前若 Worker 故障，清理 `.tmp` 文件并放回队头，由同 Tier 下一个 `IDLE` Worker 重跑。
2) 场景 B（`long_tool` 长程多轮工具任务）：
   - 进度文件：`tasks/<taskId>/handoff.md` 强制 3 行（`DONE:` / `BLOCKER:` / `NEXT:`），每子步骤写盘更新。
   - 协议中立检查点：`tasks/<taskId>/checkpoint.messages.jsonl`，仅保留 `{ role, content, tool_calls, tool_call_id, name }`，**剥离 `reasoning_content`、`thought_signature` 等私有字段**。
   - 接力路由：同模型家族换 Key/渠道 → 原样回放中立 `messages`；跨模型家族 → 拼接 `原始任务 + handoff.md + 最近 3 条 tool_result + 当前磁盘文件树`；无 `handoff.md` 时用便宜/本地模型机械压缩残缺日志补生后再接力。

### 1.6 权限隔离、脱敏、守卫与合规红线

- 复用 `contractV1.ts` 守卫：入队与派发前均调 `assertDispatchAllowed`（保留 `AGY_SOLO=1` / `AGY_DELEGATION_DEPTH>=1` 禁派发；默认禁止 DeepSeek 作 subagent，除非用户显式放开）。
- 写域与路径安全：复用 `isPathWithinWriteDomain` 与拒 symlink；禁写 `.git/`、`.env`、凭证文件及 `REQUIREMENTS.md`/`handoff.md` 本地草稿。
- 脱敏落盘：所有写入 `events.jsonl`、`manifests/*.json`、`handoff.md`、`checkpoint.messages.jsonl`、`overflow/*.txt` 的内容经 `sanitizeContractText` + secret key 过滤，绝不落盘或输出任何 API Key、Bearer Token、cookie 或 `runtime.json` 的 `local_token`。
- 合规红线：严禁包装/轮换多个个人 Google Antigravity OAuth 账号或非官方中转；仅用合法 API Key、官方 CLI（隔离 profile）与本地模型，不改第三方 IDE/CLI 全局状态或机器码。

### 2.1 架构选型：Node/TS 原生集成与复用矩阵

**结论：在本仓用 TypeScript + Node >=22.12 实现 `src/hub/orchestrator/`，不另起 Python 进程，不引入重型框架。**
- 复用模块：
  1) `contractV1.ts`（TaskPacket/SubagentReport/脱敏/守卫）
  2) `taskManager.ts` + `drivers/{cliSubagent,apiAgent}.ts`（CLI/API 执行与回收）
  3) `workspaceLock.ts`（`WorkspaceLock` / `WorkbuddyProfileLock`）
  4) `routingPlan.ts` / `fallbackRouter.ts` / `stateStore.ts` / `providers/*`（配额/冷却/禁用/账号槽）
  5) `atomicJson.ts`（原子写盘）
  6) `scripts/hub-mcp-server.mjs` + `hub-mcp-schema.mjs`（统一 MCP 入口）
- 新增模块：`src/hub/orchestrator/{types,store,dag,faultClassifier,workerPool,manifest,dispatcher,checkpoint,adapters,index}.ts`；待 Step 2 接入构建后再登记至 `scripts/deploy.mjs` 的 `REQUIRED_BUILD_FILES`。

### 2.2 存储选型：原子 JSON + JSONL（预留 OrchestratorStore 接口）

**结论：首期采用“原子 JSON 快照 + 追加写 JSONL 事件流”，封装在 `OrchestratorStore` 接口后，暂不引入 `better-sqlite3`。**
原因：
1) 查 `package.json`，当前零原生 C++ 依赖；引入 `better-sqlite3` 在 Electron 注入补丁场景会引入 ABI 重编译与分发风险。
2) Node 22.12+ 的 `node:sqlite` 仍为实验特性，与 Electron 内置 Node 行为可能不一致。
3) 单 Run 规模在数十至数百子任务，`atomicWriteJsonWithBackup` 写 `run.json` + 追加 `events.jsonl` + 独立写 `manifests/<taskId>.json`，即可满足原子持久、崩溃恢复与零依赖，在 Electron/Node/Vitest 下完全一致。
4) 通过 `OrchestratorStore` 抽象，未来如需 SQLite 可平滑新增 `SqliteOrchestratorStore` 而不改动调度器。

### 2.3 MCP 长阻塞改造、Legacy 兼容与 HUD 可见可控

- **扩展 `scripts/hub-mcp-server.mjs`（纯增量，保留全部 legacy 工具与 133 测试零破坏）**：新增 `submit_and_wait`、`get_worker_capabilities`、`read_manifest`，并支持 `--profile orchestrator` 仅暴露这 3 工具以压低主控基础 schema token。
- **突破 3 分钟超时与 HTTP 空闲断链**：`submit_and_wait` 在 MCP 进程内先 `POST /_hub/orchestrator/runs` 获取 `runId`，再以 0-token 循环长轮询 `GET /_hub/orchestrator/runs/:id/wait?sinceSeq=...&timeoutMs=25000`，同时向宿主发 MCP progress 心跳保活，直到 `ALL_DONE`/`ESCALATION`/`ABORTED` 或客户端 abort 才单次返回有界 JSON。
- **HUD 集成**：在 `HubPublicSnapshot` 增量附可选 `orchestratorSummary`（活跃 Run 进度、各 Tier Worker 状态与冷却倒计时），HUD 仅做只读展示与一键 Abort，不把大日志推给渲染进程。

### 3.1 Antigravity 自定义主 Agent 与长阻塞 MCP 配置

- **工作区级 `.agents/agents/dispatcher.md`**（不污染全局 `~/.gemini/config/`）：
  ```yaml
  ---
  description: 无状态低Token调度主控：拆解DAG、调用submit_and_wait、仲裁Escalation并汇总Manifest。
  mainAgent: true
  subagent: false
  excludeDefaultComponents: true
  tools:
    - call_mcp_tool
    - mcp__orchestrator__submit_and_wait
    - mcp__orchestrator__get_worker_capabilities
    - mcp__orchestrator__read_manifest
  ---
  ```
  System Prompt 压在 <400 token，限定仅走 Plan → Escalation → Final Reduce 三阶段。
- **独立 MCP 配置**：在 `mcp_config.json` 注册 `orchestrator`（命令 `node scripts/hub-mcp-server.mjs --profile orchestrator`，`timeoutSeconds: -1`），与现有 `subagent-hub` 并存互不干扰。
- **2.41.x 实证门禁**：Step 4 实施前须在本地实测上述 frontmatter 字段是否被当前版本解析；若不支持，自动降级为精简指令 + `.agents/hooks.json` 强拦截。

### 3.2 Windows Hooks 护栏、5 大隐性漏口与并存策略

- **`.agents/hooks.json`（Windows 必须用 `node`，禁用 `.sh`）**：
  1) `PreToolUse`（matcher: `read_file|edit_file|write_file|run_command`）：跑 `node .agents/scripts/deny_direct_io.mjs`。通过环境/标记位 `AGY_DISPATCHER_GUARD=1` 开关，不误伤普通开发会话；内部 `try/catch` 确保始终 **exit 0 并输出 `{"decision":"deny","reason":"..."}`**，规避用户级 Hook 崩溃 fail-open。
  2) `PostToolUse`（matcher: `call_mcp_tool|mcp__.*|run_command`）：跑 `node .agents/scripts/truncate_result.mjs`。超 3000 字符脱敏写 `.orchestrator/overflow/<id>.txt`，输出 `{"overwriteResult":"[已落盘，禁直读，头500字: ...]"}`。
- **5 大漏口防护**：1) `/context` 查 Rules/MCP 占比，调度会话只挂 3 工具；2) 禁在 `PreInvocation` 用 `injectSteps` 塞状态表；3) 临时查细节用 `/btw`；4) 批次结束用 `/compact` 或 `/clear`；5) 调度主控思考档位固定 `low`/`medium`。不改动现有代理/HUD。

### 4.1 Worker 池映射：WorkBuddy 与 API/本地模型

将现有额度源统一映射为 `WorkerSlot`（`workerId, providerId, accountKey, driver, tier, maxConcurrency, state, cooldownUntilMs, routable`）：
- **WorkBuddy CN / INTL CLI（主力）**：映射为 `wb-cn:<account>`、`wb-intl:<account>`，复用 `WorkbuddyProfileLock` 保证同 profile `maxConcurrency=1`、跨 profile 真并发；免费额度耗尽或 429 时联动 `workbuddyFreeQuota` 标 `COOLDOWN_429`/`EXHAUSTED` 并切至另一区域或同 Tier 槽位。
- **API / Custom Models（OpenRouter / Qwen / Ollama / LocalAI）**：复用 `apiAgent.ts` 与 `stateStore` 禁用表；多 API Key 拆成独立 `WorkerSlot` 各自独立冷却/耗尽；本地 Ollama/LocalAI 默认 `maxConcurrency=1` 防显存 OOM，预留与 REQ-011 空闲卸载联动。

### 4.2 Worker 池映射：DeepSeek/Trae/Qoder 边界与 Tier 防降级

- **DeepSeek 约束**：严格遵守项目备忘录“默认禁止 DeepSeek 作为 subagent”；仅在用户显式确认放开并配置独立 API Key 槽时才允许加入指定 Tier。
- **Trae / Qoder**：维持 `routable: false`，仅在 `get_worker_capabilities` 中展示不可调度元信息；复用 REQ-014 多账号隔离 profile 结构，待未来无头 CLI 实证通过后可直接置 `routable: true` 接入。
- **Tier 分层防降级**：
  - `tier_reasoning`：复杂架构/高难调试（如 WorkBuddy 高级模型、高配 API）。
  - `tier_standard`：常规编码/单测（WorkBuddy 常规模型、Qwen、中档 API）。
  - `tier_fast`：文档清洗/摘要/翻译/残缺日志压缩（免费额度、本地模型）。
  - 规则：同 Tier 优先切换，仅显式 `allowUpgrade: true` 允许向上升级，**绝不把高 Tier 任务静默降级给低 Tier**。

### 5.0 为什么 Step 1 必须优先落在纯代码调度内核

对本项目而言，Step 1 必须优先落在 **`src/hub/orchestrator/` 纯代码调度内核与黑板存储**，原因有四：
1) **避免自锁**：先致盲主 Agent / 上 `PreToolUse` 拦截但还没建好 `submit_and_wait`，主 Agent 会失去施工能力。
2) **100% 避让 159 项脏改动**：当前 `src/hub/telemetry.ts` 存在 `prevTotal` 编译错，`providerCards.ts`/`deepseekMonitor.ts` 为半成品。Step 1 仅在全新目录 `src/hub/orchestrator/` 与 `src/__tests__/orchestrator-*.test.ts` 新增代码，零碰脏文件，Vitest 可直接隔离验收。
3) **低成本锁定核心不变量**：用 Mock Worker 在 <1s 内穷举 DAG 环检测、写域互斥、402/429 静默切池、逻辑失败 2 轮升级、防降级、有界 Manifest 与崩溃恢复。
4) **先定冻结契约**：为 Step 2 接入 `TaskManager`/MCP 确立零返工接口。

### 5.1 分阶段路线图（Step 1 ~ Step 5）与验收门槛

- **Step 1（纯代码调度内核 + 黑板）**：新增 `src/hub/orchestrator/*` + Mock 单测。验收：定向 Vitest 100% 绿（30 任务 + 5 次 429/402 切换 + 升级 + 崩溃恢复），零修改旧文件。
- **Step 2（接通 Hub + 长阻塞 MCP）**：前置先修 `telemetry.ts` 编译错；新增 `adapters.ts` 接 `TaskManager`/`ContractV1`/`WorkbuddyProfileLock`，在 `httpRoutes.ts` 加 `/_hub/orchestrator/*`，在 `hub-mcp-server.mjs` 加 `submit_and_wait`（长轮询+progress 心跳）/`get_worker_capabilities`/`read_manifest` 及 `--profile orchestrator`。验收：133 既有测试 + 新集成测试 + `npm run build` 全绿。
- **Step 3（Checkpoint & Handoff 接力）**：新增 `checkpoint.ts`，落地 3 行 `handoff.md` + 剥离私有字段的 `messages` 检查点 + 同/跨模型续跑。
- **Step 4（Antigravity 盲控主 Agent + Hooks）**：先实测 2.41.x 特性，再落 `dispatcher.md` + Windows `hooks.json` + 防漏口清单。
- **Step 5（HUD 管控 + 多源池 + 压测）**：HUD 只读展示/Abort + 20-30 任务端到端验证主 Agent <=30k token。

### 5.2 Step 1 详尽实现：逐文件清单与模块边界（纯新增）

Step 1 仅新增以下文件，零改动任何现有源码、`dist/`、`deploy.mjs` 或全局配置：
1) `src/hub/orchestrator/types.ts`：全部契约类型、状态枚举与错误码（`ORCH_DAG_CYCLE`、`ORCH_UNKNOWN_DEP`、`ORCH_DUPLICATE_TASK`、`ORCH_WRITE_DOMAIN_INVALID`、`ORCH_TIER_POOL_EXHAUSTED`、`ORCH_MANIFEST_INVALID`）。
2) `src/hub/orchestrator/faultClassifier.ts`：纯函数分类器，区分 `worker_fault`（429/402/5xx/408/timeout/network/quota_exhausted/profile_busy）与 `task_fault`。
3) `src/hub/orchestrator/dag.ts`：Kahn 拓扑校验、就绪计算、写域重叠冲突检测与级联 `SKIPPED`。
4) `src/hub/orchestrator/workerPool.ts`：Tier 分层池、健康态机、冷却恢复、禁向下降级。
5) `src/hub/orchestrator/manifest.ts`：`TaskManifest` 校验、脱敏（复用 `sanitizeContractText`）、截断与 `<=2500 token` 汇总打包。
6) `src/hub/orchestrator/store.ts`：`OrchestratorStore` 接口与 `FileBlackboardStore`（复用 `atomicJson.ts`）。
7) `src/hub/orchestrator/dispatcher.ts` & `index.ts`：确定性异步调度器与统一导出。
8) 测试：`src/__tests__/orchestrator-dag-pool.test.ts`、`src/__tests__/orchestrator-dispatcher.test.ts`。

### 5.3a Step 1 详尽实现：DAG 与状态枚举接口

`src/hub/orchestrator/types.ts` 任务与状态契约：
- `type WorkerTier = 'tier_reasoning' | 'tier_standard' | 'tier_fast';`
- `type WorkerState = 'IDLE' | 'BUSY' | 'COOLDOWN_429' | 'EXHAUSTED' | 'ERROR';`
- `type DagTaskStatus = 'PENDING' | 'READY' | 'RUNNING' | 'DONE' | 'FAILED_LOGIC' | 'ESCALATED' | 'CANCELED' | 'SKIPPED';`
- `interface DagSpec`: `{ runId?: string; goal: string; tasks: DagTaskNode[]; maxParallel?: number; maxWaitMs?: number; }`
- `interface DagTaskNode`: `{ taskId: string; title: string; objective: string; dependsOn: string[]; tier: WorkerTier; allowUpgrade?: boolean; mode: 'batch_idempotent' | 'long_tool'; writeDomain: string; allowedPaths: string[]; inputUris: string[]; outputUri: string; acceptanceCriteria: string[]; maxLogicFailures?: number; }`

### 5.3b Step 1 详尽实现：WorkerSlot 与 Executor 适配器接口

`src/hub/orchestrator/types.ts` 槽位与执行器契约：
- `interface WorkerSlot`: `{ workerId: string; providerId: string; accountKey: string; tier: WorkerTier; maxConcurrency: number; inFlight: number; state: WorkerState; cooldownUntilMs?: number; lastErrorCode?: string; routable: boolean; }`
- `interface FaultClassification`: `{ faultClass: 'worker_fault' | 'task_fault'; code: string; nextWorkerState?: 'COOLDOWN_429' | 'EXHAUSTED' | 'ERROR'; retryAfterSec?: number; }`
- `interface WorkerExecutor`: `{ run(task: DagTaskNode, worker: WorkerSlot, ctx: { runId: string; attempt: number; signal: AbortSignal }): Promise<TaskManifest>; }`
- `interface OrchestratorStore`: `{ initRun(state: RunRecord): void; saveRun(state: RunRecord): void; appendEvent(runId: string, ev: RunEvent): void; saveManifest(runId: string, m: TaskManifest): void; loadRun(runId: string): RunRecord | null; }`

### 5.4 Step 1 详尽实现：Manifest 与黑板存储 Schema

- `TaskManifest`（硬上限 `summary<=300 chars`、`changedPaths<=20`、序列化 `<=1024 bytes`）：
  `{ taskId, status, outputUri?, diffHash?, summary, changedPaths, metrics: { tokensUsed, workerId, durationMs, attempts }, failure?: { code, class, message } }`
- `RunWaitResult`（`submit_and_wait` 汇总硬控 `<=10,000 chars`）：
  `{ runId, outcome: 'ALL_DONE'|'ESCALATION'|'ABORTED', stats: { total, done, escalated, skipped, workerSwitches }, manifests: TaskManifest[], escalations: EscalationItem[], overflowUri? }`
- 磁盘黑板（`<baseDir>/runs/<runId>/`）：`run.json`（version=1, runId, status, seq, dag, taskStates, workerSnapshots, escalations，原子写盘）、`events.jsonl`（每行 `{ seq, ts, type, taskId?, workerId?, detail }`）、`manifests/<taskId>.json`。

### 5.5 Step 1 详尽实现：调度算法、边界条件与容灾细节

`OrchestratorDispatcher.run(dag, opts)` 核心边界：
1) **入队校验**：无环、无缺失依赖、无重名 `taskId`、`outputUri`/`allowedPaths` 均落在 `writeDomain` 内且无 `..` 穿越或 symlink，否则抛 `OrchestratorValidationError`。
2) **并发与写域冲突**：扫描 `READY` 任务；写任务（`allowedPaths.length>0`）与 `RUNNING` 写任务做规范化路径父子重叠判断，冲突延后派发，只读任务并发。
3) **故障分支**：`worker_fault` 置槽位 `COOLDOWN_429`（按 `retryAfterSec` 或 5s/15s/45s 退避）/`EXHAUSTED`/`ERROR`（30s），任务回队头 `READY`，`workerSwitches+=1`，**不增 `logicFailureCount`**；`task_fault` 增 `logicFailureCount`，未达上限（默认 2）优先换同 Tier 不同 Worker，达上限标 `ESCALATED` 且下游级联 `SKIPPED`。
4) **防死锁与恢复**：无 `RUNNING` 且同 Tier 全 `EXHAUSTED`/`ERROR` 时立即以 `TIER_POOL_EXHAUSTED` 升级退出；全冷却则按最早 `cooldownUntilMs` 等待；`resume()` 将残留 `RUNNING` 复位 `READY`。

### 5.6 Step 1 测试矩阵、验收命令、回滚与明确不做事项

- **单测（纯注入时钟 + 临时目录，100% hermetic）**：
  1) `orchestrator-dag-pool.test.ts`：环/孤立依赖/重名/路径穿越拒绝；同写域串行 vs 异写域与只读并发；高 Tier 禁降级；402/429/503/timeout/profile_busy 归 `worker_fault`，单测/空输出/非法 JSON 归 `task_fault`；冷却恢复与 `TIER_POOL_EXHAUSTED` 快败；Manifest 截断与脱敏。
  2) `orchestrator-dispatcher.test.ts`：30 任务 DAG + 5 次 429/402 切换全绿（`logicFailureCount===0`、汇总 <=10k chars）；2 轮逻辑失败触发 `ESCALATED` + 下游 `SKIPPED`；`AbortSignal` 即刻中止；模拟崩溃后 `resume()` 续跑完成。
- **验收命令**：`npx vitest run src/__tests__/orchestrator-dag-pool.test.ts src/__tests__/orchestrator-dispatcher.test.ts`（100% 通过，<3s），并确认 `git diff` 未修改任何既有文件。
- **回滚**：删 `src/hub/orchestrator/` 与 2 个测试文件即 100% 无痕回滚。
- **Step 1 明确不做**：不改 `telemetry.ts`/`httpRoutes.ts`/`taskManager.ts`/`hub-mcp-server.mjs`/`deploy.mjs`；不上 SQLite；不建 `.agents/`；不调真实 API/CLI；不 build/deploy/commit。

### 6. 协作协议、防偏离纪律与每步汇报格式

- **单点真相与防偏离**：本审阅的 `advice_for_ag` 与全部 `issues` 原样整理写入 `plan.md`（本地规划文档，不纳入发布包，未获批准不提交）。后续 Neon high 与主 Agent 均以 `plan.md` 为约束，禁止擅自跳步、合并步骤或范围蔓延。
- **每步完成后向 Neon high 汇报的固定模板**：
  1) **步骤编号与目标**（如 `Step 1 — 纯代码调度内核与黑板存储`）。
  2) **实际改动文件清单**：`git status --short` 增量部分，证明未误改既有脏文件。
  3) **实测命令与原始退出码**：vitest / tsc / 探针命令、通过/失败计数与 exit code（脱敏，禁含 token）。
  4) **契约核对**：逐项勾选本步验收标准并说明偏差（无则写“无偏差”）。
  5) **风险/未覆盖项与下一步请求**：请求 Neon 审阅验收并下发下一步细则。
- **强制重询 Neon 触发条件**：需变更跨步骤公共接口；Antigravity 2.41.x 实测与 Step 4 假设不符；出现阻塞或连续 2 轮修复失败。

### 7.1 待用户确认的关键决策（前 3 项：存储、DeepSeek、配置范围）

请用户确认以下决策后再启动 Step 1：
1) **存储选型**：同意 Step 1–2 采用零依赖“原子 JSON + JSONL + `OrchestratorStore` 接口”（规避 Electron SQLite ABI 风险，后续可切 SQLite），还是强要求首期直接上 `node:sqlite`？
2) **DeepSeek 子代理策略**：项目备忘录现禁 DeepSeek 作 subagent；在 Plan A 多余额池中，是继续维持禁令（只用 WorkBuddy/Qwen/OpenRouter/Ollama 等），还是允许用独立合法 DeepSeek API Key 作为 `tier_standard`/`tier_fast` 槽位？
3) **Antigravity 配置作用域**：Step 4 的 `.agents/agents/dispatcher.md` 与 `.agents/hooks.json` 是仅放本仓库工作区级，还是同步到 `~/.gemini/config/` 全局级？是否同意通过 `hub-mcp-server.mjs --profile orchestrator` 挂独立精简 MCP 入口？

### 7.2 待用户确认的关键决策与风险假设（后 3 项：脏文件、2.41.x 探针、额度池）

4) **未收尾脏文件处理时机**：Step 1 完全隔离，可避开当前 `src/hub/telemetry.ts`（`prevTotal` 未定义编译错）等半成品；但 Step 2 接 `httpRoutes.ts` 并跑全仓 `npm run build` 前必须先修完 `telemetry.ts`。请确认：是先跑完全隔离的 Step 1、到 Step 2 前再收尾 `telemetry.ts`，还是先收尾它再开始 Step 1？
5) **Antigravity 2.41.x 特性风险假设**：`mainAgent`、`excludeDefaultComponents`、`timeoutSeconds:-1` 与 `PostToolUse.overwriteResult` 须在 Step 4 前做一次只读实证探针；若某项在 2.41.x 不生效，则按降级方案运行（精简提示词 + hooks 拦截截断 + 长轮询），是否接受？
6) **外部合规额度池优先级**：除现有 WorkBuddy CN/INTL 外，首期优先接入哪些合法 API Key / 本地模型源（OpenRouter / Qwen / 本地 Ollama / 其他）？

---

## 三、协作与执行约定

- 本方案已按用户 `plan A.md` 要求写入 `plan.md`；在用户明确确认前，不启动 Step 1、不修改业务代码、不部署。
- 用户确认后，主 Agent 按 Step 1 开始实施；每完成一步，向 Neon high 汇报成果（改动文件、测试命令与退出码、风险/未覆盖项、下一步建议）并请求下一步任务。
- 若后续需要调整方案，必须重新向 Neon high 咨询并更新本文件（记录新的 task_id / snapshot_hash）。

---

## 四、用户批准与执行顺序（2026-12-19）

用户回复“就按这个顺序”，批准按 Neon high 给出的 6 批路线执行（来源：`neon_verdict.md`）：

1. **Batch 0（立刻）**：REQ-014 收尾验收 + REQ-001（Dock 外圈灯效对齐胶囊）+ 全量验证/基线记录。未经用户明确批准不执行 `git commit` / `push` / 部署。
2. **Batch 1**：REQ-005 + REQ-022 统一架构状态/IPC/HTTP/HUD 骨架 + REQ-023 开关位预留（Solo 与 Demiurge 生效）。
3. **Batch 2**：Plan A Step 1–2 + REQ-023 有界互审引擎 + REQ-006 通信遥测（点亮 Orchestrator 与互审开关）。
4. **Batch 3**：Plan A Step 3–5 + REQ-015 MVP2+ 无损接管 + REQ-022 BOSS/Custom 全量 + 压测。
5. **Batch 4**：REQ-007 + REQ-011（可与 Batch 3 并行）。
6. **Batch 5**：REQ-008 → REQ-009 → REQ-010（合规评审后）。

### 暂定默认参数（用户尚未逐项答复，先按 Neon 推荐默认推进；用户可随时否决调整）

- 首期存储：零依赖原子 JSON + JSONL（预留 `OrchestratorStore` 接口）；DeepSeek 继续禁止作 subagent。
- REQ-022 默认模式：`demiurge`；Custom 做结构化 JSON 规则（支持可选 `customPromptSnippet`）。
- REQ-023 默认关闭；开启后 `maxRounds=1`（硬上限 2）、`maxReviewCostUsd=$0.10`、耗尽策略 `escalate`。
- REQ-011 首期仅 Ollama + 托管本地进程（空闲 10 分钟卸载）；REQ-008/010 合规红线不爬页、不中继个人 OAuth。
