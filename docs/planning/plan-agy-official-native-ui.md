# Queengravity Subject Harness：原生 Subagent UI（方案 1）与 `Agy Official` 官方模型受控顾问（方案 3）分步实现方案

> **适用仓库**：`Queengravitys_Subjects`（`src/hub/`、`src/proxy/`、`src/hud/`、`plugin/antigravity-subagent-hub/`）  
> **核心策略**：
> 1. **方案 1（Proxy 单轮终结）**：第三方 API 与免费 CLI Worker（WorkBuddy、Qoder、DeepSeek、OpenRouter 等）借用 `invoke_subagent` 官方原生 UI 卡片，但在本地 Proxy 第 1 轮短接到 Subject Harness 高速内核，**保留零审校延迟、4 层压缩、多 Key 熔断与高并发吞吐**。
> 2. **方案 3（仅限 Antigravity 官方模型）**：新增默认禁用的 **`Agy Official`** 供应商标签，仅走官方合规路径管理官方模型；通过**动态模型发现**（绝不写死 `carbon` 等具体模型名）+ **双条件严格解锁**（主 Agent 与廉价子代理忠实执行后依然陷入循环 / 用户口头授权）+ **极简报告驱动只读顾问模式**，杜绝额度暴涨与封号风险。

---

## 一、总体双轨架构

```mermaid
flowchart TD
    Main["主 Agent (Antigravity IDE)"]

    subgraph TrackA["轨道 A：第三方 API & 免费 CLI（方案 1：Proxy 单轮终结）"]
        InvA["invoke_subagent(Model: hub:auto / hub:free_first / ...)"]
        CardA["官方原生 Subagent UI 卡片<br/>实时 Thinking 流 + send_message 续聊"]
        ProxyA["本地 Proxy (customRequest.ts + harnessSingleTurnBridge.ts)<br/>丢弃臃肿工具 Schema，单轮短接，0 functionCall"]
        Harness["Subject Harness 高速内核<br/>apiAgent / apiExecutor / CLI Worker / 4层压缩 / 多Key熔断 / Contract v1"]
        InvA --> CardA --> ProxyA --> Harness
        Harness -- "实时事件 → Gemini SSE thought:true<br/>最终摘要 → text + STOP" --> ProxyA
    end

    subgraph TrackB["轨道 B：Agy Official 官方模型（默认禁用 + 方案 3 极简只读顾问）"]
        Gate["双条件解锁门控 (nativeEscalationPolicy.ts)<br/>① 主Agent+廉价子代理忠实执行仍陷入循环<br/>② 用户口头显式授权"]
        Catalog["动态模型发现 (agyOfficialCatalog.ts)<br/>按需发现可用官方模型，动态解析高阶槽位（无硬编码）"]
        Brief["极简报告守卫 (agyOfficialBrief.ts)<br/>EscalationBriefV1 ≤ 3,000 tokens<br/>仅传主力整理报告，禁塞全量上下文"]
        InvB["官方原生 invoke_subagent<br/>Role: agy-official-advisor (只读/0写工具)"]
        Sol["输出结构化方案 AdvisorSolutionV1<br/>交回主 Agent → 派发轨道 A 廉价 Worker 落地与 verify"]
        Gate --> Catalog --> Brief --> InvB --> Sol
    end

    Main -- "日常读/改/批量任务" --> InvA
    Main -- "卡死循环或获用户授权" --> Gate
    Sol -. "方案回传主 Agent" .-> Main
```

---

## 二、风控与合规硬红线（`Agy Official` 防封准则）

在全部代码路径中必须作为**不可绕过的硬约束**落实：

1. **禁止抽取/复用私有登录态**：`Agy Official` 严禁提取或转发 Antigravity 内部 OAuth Token，严禁直接代理请求 Google 私有云端端点（如 `cloudcode-pa` / `daily-cloudcode-pa`）。
2. **禁止接入多号池自动轮询**：`Agy Official` 永久排除出 `src/proxy/googlePoolFailover.ts` 及任何多账号自动切号 Failover 池。
3. **默认彻底禁用**：初始化与配置迁移后 `agy_official` 默认 `enabled: false`，且**永久排除在 `auto` / `free_first` / `cheap_workhorse` 等默认自动路由链之外**。
4. **零后台轮询**：官方模型发现仅在用户点击 HUD 刷新按钮或触发合法升级检查时按需执行（带 TTL 缓存），禁止后台 `setInterval` 定时探测。
5. **严控并发与熔断**：硬性锁定 `maxConcurrency = 1`、`maxPerCommand = 1`；遇到 429/403 立即熔断冷却，禁止自动重试风暴。
6. **不篡改官方请求完整性**：方案 3 应用于 Antigravity 官方模型时，**不修改官方认证头、客户端签名或会话状态机**，而是通过**只读顾问角色权限裁剪（`define_subagent`）+ 严格输入报告预算（`EscalationBriefV1`）**完成减负。

---

## 三、分步实现方案（Phase 1 ～ Phase 6）

### Phase 1：Proxy 单轮终结引擎（方案 1 — 零性能损耗接入原生 Subagent UI）

**目标**：让所有 API 供应商与免费 CLI Worker（WorkBuddy、Qoder 等）都能通过 `invoke_subagent` 呈现官方原生 Subagent 卡片，同时 100% 保留 Subject Harness 的高速内核。

#### 步骤 1.1：扩展虚拟路由选择器
- **修改文件**：`src/hub/types.ts`、`src/hub/nativeSubagentRouter.ts`、`src/proxy/subagentModels.ts`
- **具体改动**：
  1. 在 `NativeSubagentResolveResult` 中新增 `harnessSingleTurn` 元数据字段：
     ```ts
     harnessSingleTurn?: {
       target: string;       // e.g. 'auto' | 'free_first' | 'workbuddy-cn' | 'deepseek'
       taskMode: 'read' | 'write' | 'batch';
       sessionKey?: string;
     };
     ```
  2. 当 `invoke_subagent` 传入的 `Model` 解析为非 `agy_official` 的 Hub 路由目标或第三方/CLI 供应商时，统一标记走 `harnessSingleTurn` 单轮终结模式。

#### 步骤 1.2：实现 Proxy 单轮短接与实时 `thought` 流桥接
- **新增文件**：`src/proxy/harnessSingleTurnBridge.ts`
- **修改文件**：`src/proxy/subagentRouting.ts`、`src/proxy/customRequest.ts`
- **核心流程**：
  1. **剥离冗余载荷**：直接丢弃 Antigravity 注入的巨型 System Prompt 与 35+ 工具 Schema，仅提取最新一轮用户 `Prompt`、结构化 Packet 信息与 `cascade_id` / `conversationId`。
  2. **极速首包（TTFT < 50ms）**：立刻返回 `200 OK` + `text/event-stream`，推送首帧 Gemini SSE `thought: true` 进度。
  3. **本地短接 Harness 执行**：直接派发至 Subject Harness 执行层（完整复用 `apiExecutor.ts`、`cliSubagent.ts`、`workbuddyExecutor.ts`、`contextCompactor.ts` 与 `contractV1.ts`）。
  4. **实时进度流 + 保活心跳**：订阅事件流映射为 `part: { text, thought: true }`；每 10s 发送保活心跳防断流。
  5. **零 `functionCall` 终结**：完成后将 Contract v1 精简摘要作为 `part: { text }` + `finishReason: "STOP"` 输出，**0 次宿主云端审校（省去 1.1–1.5s/次）**。

#### 步骤 1.3：`send_message` 续聊与批量任务聚合
- **修改文件**：`src/proxy/harnessSingleTurnBridge.ts`、`src/hub/execution/contextHandoff.ts`
- 将 `cascade_id` 映射为 `session_id = "native-card:" + cascade_id` 接续 `sharedContextHandoffStore`；支持 `hub:batch` 单卡片聚合多 Worker 并发进度。

---

### Phase 2：新增 `Agy Official` 供应商标签与动态模型发现（零硬编码）

#### 步骤 2.1：注册 `agy_official` 供应商配置与路由隔离
- **修改文件**：`src/hub/types.ts`、`src/hub/config.ts`、`src/hub/fallbackRouter.ts`
- `ProviderDriver` 新增 `'agy_official_native'`，`QuotaDriver` 新增 `'agy_official_ledger'`。
- 内置供应商 `id: 'agy_official'`、`label: 'Agy Official'`、`enabled: false`、`escalation_only: true`、`models: []`。
- 在 `fallbackRouter.ts` 硬过滤 `escalation_only === true || driver === 'agy_official_native'`，永不进入常规自动路由链。

#### 步骤 2.2：动态官方模型发现与高阶槽位解析
- **新增文件**：`src/hub/agyOfficialCatalog.ts`
- 复用 `src/hub/drivers/agyNativeDriver.ts` 的 `discoverAgyModels()` 按需发现（6h TTL 缓存，零后台轮询）。
- `resolveHighEndOfficialModel()` 动态解析高阶模型槽位（绝不写死 `"carbon"` 等代号）：用户选中优先 → 否则按元数据特征动态挑选最高阶模型 → 发现为空时 fail-closed 返回 `AGY_OFFICIAL_MODEL_UNRESOLVED`。

#### 步骤 2.3：防封隔离断言
- **修改文件**：`src/proxy/googlePoolFailover.ts`
- 断言 `agy_official` 永不调用多账号池逻辑。

---

### Phase 3：双条件严格解锁门控（循环熔断 + 用户口头授权）

#### 步骤 3.1：循环死锁检测器与“忠实执行证据”核验
- **新增文件**：`src/hub/loopDeadlockDetector.ts`
- **扩展文件**：`src/hub/nativeEscalationPolicy.ts`、`src/hub/harnessConfig.ts`
- 记录廉价 Subagent 的 `FaithfulExecutionRecord`（`deliveredFaithfully`、`errorFingerprint`、`diffHash`），剔除 429/网络超时/配置错误等非忠实执行故障。
- 满足同错复现（≥2 轮忠实执行后同一错误指纹复现）或震荡回环（diff A→B→A）才判定为 `loop_deadlock`。

#### 步骤 3.2：用户口头显式授权通道（`VerbalAuthorizationGrant`）
- **修改文件**：`src/hub/nativeEscalationPolicy.ts`、`src/hub/httpRoutes.ts`、`scripts/hub-mcp-schema.mjs`
- `agy_official` 默认禁用时：`loop_deadlock` 返回 `AGY_OFFICIAL_DISABLED_NEED_CONFIRM` 提示请求用户确认；`user_verbal_auth` 签发单次 `single_call` 临时租约（5 分钟 TTL，用完即焚且保持全局默认禁用）。

#### 步骤 3.3：强化 `NativeQuotaLedger` 硬闸与一次性 `AgyOfficialTicket`
- **修改文件**：`src/hub/nativeQuotaLedger.ts`、`src/hub/nativeSubagentExecutor.ts`
- 锁定 `maxConcurrency = 1`、`maxPerCommand = 1`、`maxPerSession = 2`、`maxPerDay = 5`、`cooldownBaseMin = 15`。

---

### Phase 4：高端模型“极简报告驱动”只读顾问协议 + 方案 3（仅限 Antigravity 官方模型）

#### 步骤 4.1：强制输入契约 `EscalationBriefV1` 与 3K Token 硬预算门卫
- **新增文件**：`src/hub/agyOfficialBrief.ts`
- 校验 `goal`、`acceptanceCriteria`、`attempts`（≤4）、`exactError`（≤1,500 chars）、`minimalSnippets`（≤3 段，每段 ≤50 行）、`question`。
- 自动脱敏凭据，超 `3,000 tokens` 硬上限直接拒绝（`422 ESCALATION_BRIEF_TOO_LARGE`）。

#### 步骤 4.2：方案 3 只读瘦身顾问角色
- 默认 `define_subagent(Name: "agy-official-advisor", EnableWriteTools: false, EnableMCPTools: false, EnableSubagentTools: false)`，纯报告推理产出 `AdvisorSolutionV1`（≤1,200 tokens），结算 Ticket 后切回轨道 A 廉价 Worker 落地与 `verify`。

---

### Phase 5：HUD 新增 `Agy Official` 供应商标签与管控卡片

- **修改文件**：`src/hub/httpRoutes.ts`、`src/hud/providerCards.ts`、`src/hud/types.ts`、`src/hud/sourceDock.ts`
- 提供 `/api/agy-official/status`、`/toggle`、`/models/refresh`、`/config`、`/grant/revoke`。
- HUD 左侧新增 `Agy Official` 标签（默认灰态 `已禁用 · 省额度`），支持动态模型下拉刷新、预算护栏设置、调用审计与一键撤销/Emergency Stop。

---

### Phase 6：Rules / Hooks 联动与测试验证矩阵

- 更新 `plugin/antigravity-subagent-hub/rules/AGENTS.md` 与 Pre-Tool Hook（放行方案 1 虚拟目标及带有效 `ticketId` 的 `agy-official-advisor`）。
- Vitest 测试矩阵覆盖：Proxy 单轮终结、动态目录零硬编码、双条件解锁与忠实执行核验、3K Token 报告门卫、防封合规断言、HUD 卡片渲染。
