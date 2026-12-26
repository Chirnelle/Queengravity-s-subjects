# REQ-010 实施方案：Gemini-Advisor × Subject Harness（BOSS 模式零信任指令桥接）

> 基于本仓 `REQ-010` 现状、同级仓 `Gemini-Advisor` 源码核实，以及 **Neon High 深度评审结论**（2026-12-22 已在线咨询并核实源码）整合编写。
> 当前仅完成方案设计，尚未修改任何业务代码；已纳入「Gemini 主导」第三协作模式（详见 §3.1）。待用户确认 §7 决策（原 5 项 + 新增 3 项）后按 Phase 1A → 1B → 2 → 3 实施。

## 1. 现状盘点（源码事实）

### 1.1 Hub 侧（`Queengravity's Subjects`）
- **已有安全桥 MVP**：`src/hub/bridges/advisorDirectiveBridge.ts`（584 行）
  - `AdvisorDirectiveBridge`、`discoverAdvisorRuntime`、`isForbiddenDirectivePath`、`wrapUntrustedDirectivePrompt`、`validateDirective`、`pollOnce`、`sendReport`。
  - 6 道防线：强制 `status === 'RELEASED'`、`confirmedByUser === true`、`snapshotHash` 漂移检测、`expiresAt`、Kill Switch `403 WRITE_PAUSED` 触发 `AbortController` 急停、`allowShell === false`、`acceptEdits` 仅允许沙箱 `api_agent`（`CLI_WRITE_FORBIDDEN` 禁 CLI 子进程）、硬路径黑名单、`hopCount <= maxHops <= 5`、256 条/24h 重放拦截、连续 3 次失败熔断、`<= 10,000` 字符脱敏回报。
  - 单测：`src/__tests__/advisor-directive-bridge.test.ts`（4 项通过）。
- **BOSS 架构策略已落地**：
  - `src/hub/contractV1.ts` `resolveArchitecturePolicy('boss')` → `dispatchOnly: true`、`canImplement: false`、`requiresPacket: true`、`verificationRequired: true`、`blindMainAgent: true`。
  - `src/hub/stateStore.ts`：BOSS 模式禁止 `direct-implement`（`BOSS_IMPLEMENTATION_FORBIDDEN`, 409），并自动切 `operatingMode: 'packet_only'`。
  - `src/hub/httpRoutes.ts`：`/_hub/offload|delegate` 在 packet-only/BOSS 下强制要求 Contract v1 `TaskPacket`（缺失 `BOSS_PACKET_REQUIRED`），返回 compact return 与 `bossVerification`。
- **可复用的执行/编排面**：
  - `src/hub/drivers/apiAgent.ts`：`runApiAgentTask` 支持 `signal?: AbortSignal`、`maxTurns`、工具循环。
  - `src/hub/drivers/apiAgentTools.ts`：`list_dir`/`read_file`/`edit_file`/`write_file`（词法 `cwd` 沙箱）、`run_command`（仅 `bypassPermissions/auto/dontAsk` 授权）。
  - `src/hub/taskManager.ts`（`runOffload`/`runDelegate`）、`src/hub/orchestrator/adapters.ts`（`OrchestratorService`、DAG、worker slots、checkpoints）、`scripts/hub-mcp-server.mjs`（`legacy|orchestrator|all` profile）、`src/customIpc.ts`（30 个 `hub:*` 通道，按 REQ-029 禁新增通道）。
- **现有缺口（Hub 侧）**：
  1. `AdvisorDirectiveBridge` 尚未挂载到 `HubRuntime`（`src/hub/index.ts`）、HTTP 路由、MCP 或 HUD。
  2. 尚无 `getCurrentSnapshotHash` 提供者、`executeDirective` 执行器、`BossFacts` 生成模块。
  3. HUD 架构条已有 `BOSS` 按钮，但无 Advisor Bridge 状态/启停/拉取/急停/事实包 UI。

### 1.2 Gemini-Advisor 侧（同级仓）
- **双端口隔离**：`127.0.0.1:28799`（本机 `/api/*` + `/mcp` + 管理台/overlay，Host 校验 + Bearer `local_token`）；`127.0.0.1:28800/mcp`（Remote Streamable HTTP MCP，OAuth 2.1 + PIN，14 个远程工具）。
- **已验证运行态**：Daemon 在线（`GET http://127.0.0.1:28799/healthz` → `{"ok":true,"protocol_version":1}`）；`~/.ag-advisor/runtime.json` 键名包含 `local_base_url`、`local_token`、`local_port`、`pid`、`boot_id`；已绑定 `Queengravity's Subjects` 工作区。
- **已有能力**：评审包/裁决、`request_more_data`、fork 快照、`project_memory`、`docs/planning/*`、`search_workspace`、`get_project_context`、Deep Loop（`loop_orchestrator.py` / `loop_executor.py`：roadmap 审批、`release_arm`、`stage_order`、`confirm_order`、Mode A savepoint 回滚 + L1/L2/L3、Mode B runner 白名单、diff gate、fact gate、decision points）、Kill Switch（`paused_writes` → `403 WRITE_PAUSED`）。
- **现有缺口（Daemon 侧）**：
  1. 无 `AdvisorDirectiveBridge` 期待的 `/api/v1/directives/next`、`/claim`、`/report` 端点。
  2. 无独立指令队列表与"Gemini Web 提案 → 本机用户确认 → `RELEASED`"状态机。
  3. `docs/GEMINI_GEM_PROMPT.md` 未包含 BOSS 指令提案与 `BossFacts` 读取规范。
  4. `collab_mode` 仅支持 `daily|deep`（`daemon/db.py`、`loop_orchestrator.py` 校验），overlay 为二态单开关；无第三态「Gemini 主导」及其与 Hub BOSS 的自动联动。

---

## 2. Neon High 评审结论（已逐条核实并采纳）

Neon 对现有 MVP 源码做了一次实证审计，指出 5 处**必须先修的阻断级缺口**：

1. **`apiAgentTools.ts` 沙箱不足（高危）**
   - 当前 `LocalToolContext` 仅有 `{ cwd, allowShell, modifiedFiles }`；`getToolSpecs(allowShell)` 无条件暴露 `edit_file/write_file`，`plan` 只读模式也会把写工具交给模型。
   - `resolveSafeWorkspacePath()` 仅做词法 `path.relative`，缺 `fs.realpathSync` 符号链接逃逸校验；也缺 `writeDomain`/`allowedPaths` 写域白名单与读取路径黑名单（`read_file` 可直接读 `.env`/密钥）。
   - **修复**：扩展 `LocalToolContext`：`readOnly`、`writeDomain`、`allowedWritePaths`、`denyPath(rel, abs, 'read' | 'write')`；`getToolSpecs` 按 `readOnly` 裁剪写工具；读写前均做 `realpathSync` 子路径校验，命中黑名单/越界即拒。
2. **`pollOnce()` 并发与异常状态机漏洞**
   - 无单飞互斥（未拦截 `state === 'running' || activeDirectiveId !== null`），并发触发会双跑。
   - `executeDirective` 抛异常（含 `AbortError`）缺少 `catch`：`finally` 只清 active 指针，`state` 会卡在 `running`，且不回报 `ABORTED`/`FAILED`。
   - **修复**：增加单飞检查；`try/catch/finally` 全包，异常必更新熔断计数并 `sendReport`，确保状态可恢复。
3. **未认领误杀指令**
   - `validateDirective` 遇到本地暂不可执行（`BOSS_MODE_REQUIRED`、`SOLO_MODE_ACTIVE`、`CIRCUIT_OPEN` 等）时直接 `sendReport(FAILED)`，会误杀尚未 `claim` 的合法排队指令。
   - **修复**：对"当前本地不可执行"类拒绝仅记录本地 `DEFERRED`/NOOP，不向 Daemon 写终态；只有经过 `claim` 后的执行错误才回报 `FAILED/ABORTED`。
4. **`snapshotHash` 空值绕过与去重易失**
   - 当前 `if (currentHash && directive.snapshotHash && currentHash !== directive.snapshotHash)` 在任一为空时会静默跳过校验。
   - `processed` 去重表仅存内存，Hub 重启会丢失（虽有 Daemon 终态兜底）。
   - **修复**：`acceptEdits` 对空 `snapshotHash` fail-closed（`DIRECTIVE_DRIFTED`）；增加 `<hubDir>/advisor-bridge-processed.json` 原子写持久化（256 条/24h），与 Daemon 终态构成双保险。
5. **Runtime 键名与旁路防线**
   - `discoverAdvisorRuntime()` 目前只读 `base_url/host/port`，未优先兼容 Daemon 实际的 `local_base_url`（当前靠默认 `127.0.0.1:28799` 侥幸可用）。
   - **修复**：优先读 `local_base_url` 并校验回环/非 symlink；执行器选路前强制 `assertDispatchAllowed`（Solo 高于 BOSS，禁 DeepSeek subagent）、写前申请 `WorkspaceLock`、严格限定 `api_agent`（不碰 `WorkbuddyProfileLock`、禁 CLI 写入）；禁止网页指令调用任何 Hub 控制面接口。

**Neon 还给出以下关键推荐，均已纳入本文方案：**
- Daemon 侧用**独立轻表**（`advisor_directives`、`advisor_directive_reports`、`advisor_boss_facts`），不复用 `loop_orchestrator` 表，避免污染 Deep Loop 审计。
- 触发策略采用 **Daemon 确认后一次性 `POST /_hub/advisor/wake`（2s 短超时，只传 `{directiveId, workspacePath}`，不传指令正文）+ HUD/MCP 手动拉取兜底**，彻底零轮询，否决所有定时轮询（含 BOSS 活跃期短轮询）。
- 首期只开放 `kind: 'task_packet'`，`order_release` 延至二期；默认 `allowWriteEdits = false`，先跑通 plan 只读闭环，再灰度开启写域编辑。
- `snapshotHash` 口径（与 Ask-Neon `daemon/snapshot_manager.py` 一致的内容哈希）：取 `git status --porcelain=v1 -z` 条目（未跟踪目录展开为文件），按路径排序，每条为 `path|status|暂存 blob sha|工作区 sha256`（普通文件为内容哈希，符号链接为 `symlink:<target>`，子模块为 `gitlink:<HEAD>`，已删除为空），整体为这些行以 `\n` 连接后的 sha256。不包含 HEAD 与 mtime，不排除 `docs/planning/`、`.orchestrator/`。非 Git 仓库根目录返回 null，写指令据此 fail closed。

---

## 3. 总体架构与数据流

```mermaid
flowchart TD
    User["用户"] -->|"点击「Gemini 主导」"| Overlay["Gemini-Advisor Overlay / 管理台"]
    Overlay -->|"set_collab_mode(gemini_lead)"| Daemon["Gemini-Advisor Daemon (28799, SQLite 单写者)"]
    Daemon -->|"POST /_hub/advisor/lead/enter|exit (回环 + Hub token)"| Hub["Antigravity Subject Harness (当前会话 BOSS 模式 + Bridge)"]
    Hub -->|"BossFactsV1 (≤8/16KB 脱敏)"| Daemon
    User --> GeminiWeb["Gemini Web (PWA + /ag-advisor Skill)"]
    GeminiWeb -->|"get_boss_facts / propose_ag_directive"| RemoteMCP["Gemini-Advisor Remote MCP (28800)"]
    RemoteMCP --> Daemon
    Daemon -->|"PENDING_LOCAL_CONFIRMATION"| LocalConfirm["本机用户确认 (Overlay)"]
    LocalConfirm -->|"确认 + Kill Switch 检查 → RELEASED + wake"| Hub
    Hub -->|"单次 pollOnce / 零信任校验 / CAS claim"| Queue["advisor_directives 队列"]
    Hub -->|"中层管理工单 (不直接实现)"| Middle["Antigravity 主 Agent（中层管理者：拆 TaskPacket / 调度 / 验收 / 回报）"]
    Middle -->|"Contract v1 TaskPacket"| Sub["Hub Subagents / Orchestrator（沙箱 api_agent）"]
    Sub -->|"compact manifest"| Middle
    Middle -->|"校正验收 + 脱敏 report ≤10k chars"| Daemon
```

核心原则：
1. **Hub 不触碰 Gemini 网页**：不爬取、不读 Cookie、不自动化浏览器；唯一控制面是 Gemini-Advisor Daemon。
2. **BOSS 专属硬门禁**：仅 `effectiveState.architecture?.mode === 'boss'` 且非 Solo 可执行，否则 `BOSS_MODE_REQUIRED` / `SOLO_MODE_ACTIVE`。
3. **默认关闭 + 零空闲轮询（REQ-007）**：`enabled: false`；不建 `setInterval`/后台定时器；仅事件唤醒（Daemon confirm → `/_hub/advisor/wake`）、HUD `Poll Now`、MCP `boss_advisor_poll_once`。
4. **执行层写指令只走沙箱 `api_agent`**：禁止 shell、禁止 CLI 子进程写；写域严格白名单；BOSS / Gemini 主导下主 Agent 不得直接实现，只能经 Contract v1 TaskPacket 派发 subagents。
5. **本机确认不可绕过**：Gemini Web 只能提出 `PENDING_LOCAL_CONFIRMATION`；`confirmedByUser:true` 只能由本机管理台/悬浮球显式确认写入。
6. **「Gemini 主导」为三态协作模式之一**：`collab_mode='gemini_lead'`；点击后由 Daemon 原子调用 Hub，把当前 `ag_session_id` 作用域切到 `boss` 并启用 Bridge，记录进入前架构以便退出恢复。Gemini 起顶层主 Agent 作用；Antigravity 主 Agent 成为中层管理者，只能拆 TaskPacket、调度 subagents、验收与回报，禁止直接实现。Hub 离线或 Solo 激活时拒绝且不残留半激活状态。
7. **中层管理者默认必须由主 Agent 接单**：`ManagerWorkItem` 交付主 Agent（MCP/HUD 待办）后拆包派发；无人值守代执行默认关闭，需显式 `allowUnattendedExecutor=true` 才允许 Hub 执行器代行。

### 3.1 新增「Gemini 主导」模式（三态协作 + BOSS 中层管理）

> 需求：在深度合作模式以外再加一个「Gemini 主导」选项；点击后 Gemini 像 REQ-010 一样起到类似主 Agent 的作用，Antigravity 主 Agent 变成中层管理者。

**三态与角色**

| 模式 | `collab_mode` | Gemini 角色 | Antigravity 主 Agent 角色 |
| --- | --- | --- | --- |
| 日常咨询 | `daily` | 按需顾问 / 评审 | 现有职责 |
| 深度合作 | `deep` | Deep Loop 计划、门控、裁决（现有） | Deep Loop 执行与验收（现有） |
| **Gemini 主导** | `gemini_lead` | 顶层决策者（类主 Agent）：读 `BossFacts`、规划、提出 directive 与验收标准、复核回报 | **中层管理者**：受 Hub BOSS 硬约束 `canImplement=false`；把已确认 directive 拆成 Contract v1 `TaskPacket`，派发 subagents / Orchestrator，验收并脱敏回报；不直接改文件 |

**UI 与状态模型**
- Overlay 协作条由二态开关升级为三态互斥选择器：**日常咨询 / 深度合作 / Gemini 主导**（`data-collab-mode="daily|deep|gemini_lead"`），保留现有 `data-r32-*` 测试钩子与布局逻辑；`effectiveCollabMode` 保留三态，不再把非 `deep` 折叠为 `daily`。状态区显示 Hub BOSS / 连接 / 待确认指令 / Kill Switch / 最近回报。
- `collab_mode` 允许值扩展为 `daily|deep|gemini_lead`（`daemon/db.py` 校验、`loop_orchestrator.set_session_mode` / `handle_write_op`、`agent_control.py`、Remote MCP 只读字段、overlay 事件）。Deep Loop 写操作仍仅允许 `deep`；已有活跃 Loop 在切入 `gemini_lead` 时保留后台运行但不允许继续 loop 写/审批，切回 `deep` 恢复；进入 `gemini_lead` 不依赖 `deep_loop_enabled`。
- 新增轻表 `advisor_lead_sessions`（或 session 扩展字段，不动 `loop_*` 表）记录：`advisor_session_id`、`workspace_path`、`ag_session_id`、`hub_session_id`、`prev_architecture_mode`（含 session 覆盖/全局快照）、`entered_at`、`exit_pending`。

**点击激活（原子编排，失败回滚）**
1. Overlay 发 `set_collab_mode {mode:"gemini_lead"}`（复用既有 overlay command 通道）。
2. Daemon 校验：已绑定会话/工作区存在；Hub runtime 可发现（对称 `lstat` 拒 symlink、仅回环）；拒绝 `AGY_SOLO` / Hub `solo` 激活。Kill Switch 激活时允许进入但标记只读/停写（指令一律 `403 WRITE_PAUSED`）。
3. Daemon 调用 Hub 新增原子接口 `POST /_hub/advisor/lead/enter`（Bearer Hub runtime token，仅本机回环）：Hub 校验非 Solo、记录当前有效架构（优先该 `sessionId` 覆盖，否则全局），仅将该 `sessionId` 的架构设为 `boss`（`mainAgent.operatingMode='packet_only'`），启用 `AdvisorDirectiveBridge`，立即推送一份 `BossFactsV1` 并返回 `{ok, architectureMode:'boss', bridgeEnabled:true, factsHash}`；Solo 返回 `409 SOLO_MODE_ACTIVE`，Hub 离线/401/500 均拒绝。
4. 成功后才落库 `collab_mode='gemini_lead'` 并广播 `collab_mode_changed`（含 `gemini_lead_state`：active / boss / bridge / pending / error）；失败保持原模式并 toast，不残留半激活状态。
5. 指令确认仍走本机确认卡（`PENDING_LOCAL_CONFIRMATION → RELEASED`），确认后 wake Hub（同 §5）；Daemon `/next`、`/claim` 对非 `gemini_lead` 会话直接 204/403，防止退出后仍被下发。

**退出与故障恢复**
- 从 `gemini_lead` 切回 `daily` 或 `deep`：先本地退出并广播；再调用 Hub `POST /_hub/advisor/lead/exit` `{workspacePath, sessionId, restoreArchitecture:true}` → 立即中止当前认领的 directive（`AbortController`）、停用 Bridge、拒收/过期未认领指令；仅当 Hub 当前架构仍是本次激活的 BOSS 时恢复进入前架构（用户期间手动改过 Hub 架构则不覆盖）。Hub 离线时记 `exit_pending=true`，Daemon 侧立即停发，下次 Hub 唤醒/恢复时补发退出。
- Hub 重启默认 `enabled:false`，不自动恢复 Gemini 主导；Daemon 以本地 `collab_mode` 为准校验 Hub 状态，不一致时在 Overlay 告警并允许重新激活。
- Solo 永远优先：`AGY_SOLO=1` 或 Hub 架构 `solo` 时禁止/中止 Gemini 主导（409/告警），不自动覆盖 Solo。

**中层管理者执行闭环**
- Bridge `claim` 后生成 `ManagerWorkItem`（含 directive、BossFacts 摘要、写域/任务包要求），交付 Antigravity 主 Agent（Hub BOSS 队列 + MCP `boss_manager_inbox` + HUD 待办卡；主 Agent 下一轮响应时领单，零定时轮询）。主 Agent 拆解为 1..N 个 Contract v1 `TaskPacket` → 调用 Hub `offload/delegate` 或 Orchestrator 派发 subagents → 汇总 compact manifest → 校验验收标准/写域 → `POST /api/v1/directives/{id}/report` 并刷新 `BossFactsV1`；直接实现由 Hub 返回 409 `BOSS_IMPLEMENTATION_FORBIDDEN`。
- 无人值守/主 Agent 未参与时默认 `managerMode:"main_agent_required"`（工单保持待领，不自动执行，HUD/Overlay 提示）；仅当用户显式设置 `allowUnattendedExecutor=true` 时，Hub BOSS 执行器才可代行中层管理（仍只走 Contract v1 TaskPacket + 沙箱 `api_agent` 派发 + 验证，不绕过写域/确认/Kill Switch）。

---

## 4. "充分信息掌握方案"（BossFactsV1）

### 4.1 最小充分字段（Compact 默认 ≤8KB，硬顶 16KB）
| 分区 | 字段 | 来源 |
| --- | --- | --- |
| `meta` | `version:1`、`factsId`、`factsSha256`、`generatedAt`、`ttlSec`（默认 60）、`age_sec`、`stale` | Daemon 缓存 |
| `runtime` | `workspaceId`（哈希/短名）、`sessionId`、`architectureMode`、`soloActive`、`dispatchOnly`、`hubInstance` | `HubStateStore` / `HubRuntime` |
| `bridge` | `enabled`、`state`、`allowWriteEdits`、`activeDirectiveId`、`consecutiveFailures`、`maxHops`、`lastError` | `AdvisorDirectiveBridge.getStatus()` |
| `routingAndPool` | `routingMode`、`lockedTarget`、`providerPriority`、`disabledProviders`、`eligibleApiProviders[]`（仅脱敏 `id/apiFormat/status/freeModelsCount/selectedModel`） | `getPublicSnapshot()` 脱敏投影 |
| `workspaceEvidence` | `snapshotHash`、`gitBranch`、`gitHeadShort`、`dirtySummary`（计数 + 最多 20 条相对路径）、`planningDigest`（`00_PROJECT_BRIEF.md`/`01_CURRENT_PHASE.md` 各 ≤800 字符） | 只读采集 |
| `recentExecutions` | 最多 5 条脱敏摘要（`id/status/changedPaths/diffHash/failureCode/summary≤240`） | Bridge 环形缓冲 |
| `guardrails` | 写域白名单、`allowShell:false`、`CLI_WRITE_FORBIDDEN`、`maxHops<=5`、预算上限声明 | 常量/策略 |

### 4.2 防泄密、截断与刷新策略
- **禁漏红线**：严禁外传含本机用户名的绝对路径（统一相对路径/`<workspace>`）、API Key、`local_token`/Hub token、Cookie、邮箱、自建中转 baseUrl/私网 IP；统一经 `sanitizeContractText` + 密钥正则二次脱敏。
- **超限裁剪顺序**：超过 8KB 时按 `planningDigest` → `recentExecutions` → `dirtySummary` 顺序裁剪；硬顶 16KB。
- **刷新时机**：切入 BOSS、每条指令 `report` 后、手动 `Push Facts` 时主动 `POST /api/v1/directives/facts`。
- **防过期误判**：`get_boss_facts` 返回 `age_sec` 与 `stale`（`age_sec > ttlSec`）；过期要求先刷新再提写单；所有指令强绑定 `snapshotHash`。

---

## 5. 指令协议、确认阀与执行管线

### 5.1 `AdvisorDirectiveV1`（保持 Bridge 现有契约）
`version:1`、`directiveId`、`chainId`、`hopCount`、`maxHops`、`status`、`workspacePath`、`sessionId?`、`snapshotHash`、`confirmedByUser`、`confirmedAt`、`expiresAt`、`kind: 'task_packet' | 'order_release'`、`writeDomain`、`allowedPaths`、`permissionMode: 'plan' | 'acceptEdits'`、`allowShell:boolean`、`objective`、`acceptanceCriteria`、`targetDriver?`、`budget?`。

### 5.2 状态机与 CAS 语义（Daemon 侧）
`PENDING_LOCAL_CONFIRMATION → RELEASED → CLAIMED → COMPLETED | FAILED | ABORTED | EXPIRED | REJECTED`
- **Remote MCP 提案**：`propose_ag_directive` 写死 `PENDING_LOCAL_CONFIRMATION`、`confirmed_by_user=0`、`allow_shell=0`；传入 `confirmedByUser:true`/`status:'RELEASED'` 直接拒绝。
- **本机确认**：`POST /api/v1/directives/{id}/confirm` 与 `/reject` 仅限本机管理台/Overlay，拒绝来自 Remote MCP（28800）的任何调用；确认时校验 Kill Switch 关闭。
- **原子 CAS `/claim`**：
  `UPDATE advisor_directives SET status='CLAIMED', claimed_by=?, claimed_at=?, lease_expires_at=? WHERE directive_id=? AND status='RELEASED' AND confirmed_by_user=1 AND expires_at > ?`；`rowcount != 1` 返回 409。
- **惰性回收**：`/next` 时回收过期 `RELEASED`（→`EXPIRED`）与超出 `maxWallTimeMs + 60s` 租约的 `CLAIMED`（→`ABORTED`）。
- **`/report` 约束**：仅允许 `status='CLAIMED'` 且 `claimed_by` 匹配的指令回报；`summary` 脱敏 ≤10,000 字符。

### 5.3 执行管线（Hub 侧，首期只开 `task_packet`）
1. **唤醒/拉取**：Daemon 确认释放后向 Hub 发一次 `POST /_hub/advisor/wake`（仅 `{directiveId, workspacePath}`，2s 超时）；Hub 验权且 `enabled && mode==='boss'` 后异步单飞 `pollOnce()`。HUD `Poll Now` 与 MCP `boss_advisor_poll_once` 作兜底。
2. **校验与认领**：`getCurrentSnapshotHash` 提供者注入；全套零信任校验通过后才 `claim`；`snapshotHash` 空值 fail-closed；临时不可执行（Solo/非 BOSS/熔断）仅本地 DEFERRED，不写 Daemon 终态。
3. **模型与锁**：经 `resolveRoutingPlan` 选出非 DeepSeek `api_agent` 模型 → 获取 `WorkspaceLock` → 直接调用加固版 `runApiAgentTask`（强制 `allowShell:false`、`maxTurns<=8`、`maxWallTimeMs<=300s`、透传 `AbortSignal` 与 `toolPolicy`）。
4. **只读/写域**：
   - `plan`：只暴露 `list_dir`/`read_file`，不暴露写工具；
   - `acceptEdits`：需 `allowWriteEdits === true`，仅允许写域内 `edit_file`/`write_file`（realpathSync 校验 + 黑名单/`denyPath`）；禁 `run_command`、禁 CLI/WorkBuddy 子进程、不碰 `WorkbuddyProfileLock`。
5. **事后校验与回报**：校验 `modifiedPaths ⊆ allowedPaths`、写入遥测摘要，脱敏 `POST /report`；连续 3 次失败熔断；`AbortController` 支持 Kill Switch 急停。
6. **灰度与延期项**：默认 `allowWriteEdits = false`；`order_release` 延至二期，仅作已确认 `loop_run_id/order_id` 只读映射，不让网页指令直接放飞 `OrchestratorService`。

---

## 6. 分期实施路线

### Phase 1A：安全加固（先于接线）
- 加固 `src/hub/drivers/apiAgentTools.ts` + `apiAgent.ts`：`readOnly` 裁工具、`writeDomain/allowedPaths`、`denyPath`、`realpathSync` 防 symlink、禁读 `.env`/密钥。
- 修复 `src/hub/bridges/advisorDirectiveBridge.ts` 4 处漏洞：单飞与异常 `catch`、临时不可执行不误报终态、`snapshotHash` fail-closed + 持久化 processed store、`local_base_url` 优先；补对应单测（symlink 逃逸、空 hash、并发重入、异常卡死、Runtime 键名）。

### Phase 1B：Hub 完整接线
- 新增 `src/hub/bridges/advisorSnapshot.ts`、`advisorFacts.ts`、`advisorExecutor.ts`。
- `src/hub/index.ts`：`HubRuntime` 惰性 `getAdvisorBridge()`（默认 `enabled:false`，无后台计时器）。
- `src/hub/httpRoutes.ts` 新增本机受保护路由：
  - `GET /_hub/advisor/status`
  - `GET /_hub/advisor/facts`
  - `POST /_hub/advisor/poll-once`
  - `POST /_hub/advisor/wake`
  - `POST /_hub/advisor/enable` / `disable` / `emergency-stop` / `push-facts`
  - `POST /_hub/advisor/lead/enter` / `exit`（原子切换/恢复指定 `sessionId` 的 BOSS 架构 + Bridge；仅本机回环 + Hub Bearer token）
  - `GET /_hub/advisor/manager/inbox`（主 Agent 领取中层管理工单；默认不自动执行）
- `scripts/hub-mcp-server.mjs`（`orchestrator`/`all` profile）：新增 `boss_advisor_status`、`boss_advisor_facts`、`boss_advisor_poll_once`、`boss_advisor_emergency_stop`、`boss_manager_inbox`、`boss_manager_report`（均校 BOSS 模式；主 Agent 仅经 Contract v1 TaskPacket 调度）。
- HUD（`overviewPanel.ts` / `floatingHub.ts`）：仅在 BOSS 模式显示 Advisor Bridge 卡片（状态、Enable/Disable、Poll Now、Push Facts、Emergency Stop、最近回报）与「BOSS · Gemini 主导」徽标 + 中层管理待办卡；复用 `hub:get-state` payload 扩展，**零新增 IPC 通道**；遵守 REQ-007 隐藏/失焦暂停。
- 测试：`advisor-facts`、`advisor-executor`、`boss-bridge-wiring`、`lead-enter-exit`（Solo 拒绝/会话作用域/退出恢复/离线降级）、`boss-manager-queue`、HUD BOSS 卡片；若新增编译产物同步加入 `scripts/deploy.mjs` `REQUIRED_BUILD_FILES`。

### Phase 2：Gemini-Advisor 增量（同级仓）
- 新增 `daemon/directive_store.py` 与独立 3 表（`advisor_directives`、`advisor_directive_reports`、`advisor_boss_facts`），不动 `loop_*` 表；复用 SQLite 单写者、Host+Bearer 校验、`paused_writes` Kill Switch。
- 新增本地端点（Bearer `local_token`）：
  - `GET /api/v1/directives/next`
  - `POST /api/v1/directives/{id}/claim`
  - `POST /api/v1/directives/{id}/report`
  - `POST /api/v1/directives/facts`
  - `POST /api/v1/directives/{id}/confirm` / `reject`（仅本机管理台/Overlay）
- Remote MCP（`daemon/remote_mcp.py` + `mcp_bridge/server.py`）：新增 `propose_ag_directive`、`get_boss_facts`。
- 三态协作模式：`collab_mode` 扩展为 `daily|deep|gemini_lead`（`db.py`、`loop_orchestrator.py`、`agent_control.py`、Remote MCP 状态字段、overlay 事件）；新增 `advisor_lead_sessions` 轻表记录进入前 Hub 架构快照与 `exit_pending`；Deep Loop 仍只在 `deep` 下可写，现有活跃 Loop 保留后台不中止。
- Overlay 协作条改为三态互斥选择器（日常咨询 / 深度合作 / Gemini 主导），`effectiveCollabMode` 保留三态；显示 Hub BOSS/连接/待确认指令/Kill Switch/最近回报；点击时经 Hub runtime（对称 `lstat` 拒 symlink、仅回环）调用 `lead/enter|exit`，失败回滚并 toast。
- 更新 `docs/GEMINI_GEM_PROMPT.md`、`plugins/gemini-advisor/skills/` 与悬浮确认 UI：新增「Gemini 主导」角色段（先读 `get_boss_facts`，只能提案、不能自我批准，依回报迭代）与「中层管理者」约束说明；管理台/悬浮层显示 `manager` 待办（无自动定时轮询）。
- 测试：队列 CAS/过期、Kill Switch、脱敏、伪造确认拒绝（含 28800 来源拦截）、跨工作区隔离；三态切换与失败回滚、退出恢复架构、Hub 离线待同步、Deep Loop 在 `gemini_lead` 下拒绝写操作、overlay 三态 JS 布局/交互测试。

### Phase 3：双进程联调与实机验收
- 契约测试（Mock Daemon + 真实 Hub 路由）→ 真实 `28799 ↔ Hub` 回环联调。
- 验收清单：非 BOSS `BOSS_MODE_REQUIRED`、Solo 409、未确认拒收、Kill Switch 急停、`snapshotHash` 漂移/空值、路径黑名单/越界/symlink、重放拦截、3 连败熔断、`BossFacts` 无密钥/绝对路径泄露、脱敏报告 ≤10k chars；点击「Gemini 主导」后当前会话 Hub BOSS 生效且其他会话不受影响，切换回日常/深度后恢复进入前架构；Hub 离线/Solo 激活拒绝且无半状态；主 Agent 直接实现返回 409 且只能拆 TaskPacket 派发 subagents；先跑通 plan 只读闭环，再灰度 acceptEdits 与急停。

---

## 7. 仍需您拍板的决策（原 5 项 Neon 建议 + 新增 3 项「Gemini 主导」）

运行态事实已核实（Daemon 在线、`runtime.json` 键名、工作区绑定）。可逐项拍板，或回复“原 5 项按推荐 + 新增按默认 + 允许改 Gemini-Advisor 后开工”。

### A. 原 5 项（括注为推荐值）
1. **写权限灰度**：首期 `allowWriteEdits` 是否默认 `false`（推荐：是；先验收 plan 只读闭环，再开放写域 `acceptEdits`）？
2. **触发方式**：是否同意"Daemon 本机确认后发一次性 `POST /_hub/advisor/wake`（只传 `directiveId + workspacePath`）+ HUD/MCP 手动 `Poll Now` 兜底"（推荐：同意；彻底零轮询，满足 REQ-007）？
3. **HUD 控制面**：是否同意严格复用既有 IPC payload（`hub:get-state` 扩展，**零新通道**），还是特批新增单一 `hub:advisor-action` 通道？（推荐：复用既有 payload）
4. **只读模式快照漂移**：`plan` 只读指令遇到 `snapshotHash` 漂移时，是"告警放行"还是"与写单同样强拒"？（推荐：只读告警放行、写单强拒）
5. **首期范围**：是否同意首期仅开 `task_packet`，将 `order_release` 延至二期（避免网页指令直接放飞 `OrchestratorService`）？（推荐：同意）

### B. 新增「Gemini 主导」3 项（默认方案）
6. **UI 形态**：在 Gemini-Advisor 悬浮层协作条改为三态互斥选择“日常咨询 / 深度合作 / Gemini 主导”（推荐），还是保留原二态开关 + 旁挂独立按钮？Hub HUD 是否只显示“BOSS · Gemini 主导”状态徽标（不另设入口）？
7. **点击联动**：点击“Gemini 主导”是否自动把当前会话（`ag_session_id` 作用域）Hub 架构切到 `boss`、启用 Bridge、推送 `BossFactsV1`，退出时恢复进入前架构；Hub 离线或 Solo 时拒绝并保持原模式（推荐：是）？
8. **中层管理执行**：指令 claim 后是否默认由 Antigravity 主 Agent 作为中层管理者接单（拆 TaskPacket → 派发 subagents → 验收 → 回报；未接单则在 HUD/MCP 待办等待，不自动执行）？无人值守代执行默认关闭（`allowUnattendedExecutor=false`），仅用户显式开启才允许 Hub 执行器代行（推荐：是）？

另请确认：是否允许我后续按此方案修改同级仓 `C:\Users\Chirnelle\.gemini\antigravity\scratch\Gemini-Advisor`（Phase 2）？
