# Neon 咨询材料：需求清单与当前已实现方案（WorkBuddy P1）

- 生成时间：2026-12-18
- 仓库：`C:\Users\Chirnelle\.gemini\antigravity\scratch\Queengravity's Subjects`
- 分支 / 基线：`feat/deepseek-usage-hud` / `06a2d51`
- 契约依据：`contract_workbuddy_p1_v1.md`
- 当前状态：P1 代码与单元测试已完成并通过；**尚未 build、部署、重启应用或 git commit**。

## 一、请 Neon 重点审阅的问题

1. **P1 方案完整性**：B1/B2/A1/A2/C 的实现是否覆盖 Contract v1，是否存在鉴权、配额账本、路由、HUD 或生命周期上的遗漏/风险？
2. **推进顺序**：P1 是否应先完成构建与桌面冒烟验证，再推进 `REQ-001`–`REQ-011`？
3. **部署门禁异常**：目前执行 `node scripts/deploy.mjs --check` 返回退出码 1：
   `UNSUPPORTED_RUNTIME: dist/main.js: already patched; use the verified original archive for this version. No application files changed.`
   现场已处于既有已打补丁状态；应如何确认/恢复可用的原始备份基线，再安排构建部署？
4. **需求状态口径**：P1 属于底层鉴权/额度基础能力；`REQ-001`–`REQ-011` 当前均未标记「已解决」。P1 桌面冒烟后是否应更新其中相关条目，还是仅记录 P1 基线？
5. **后续优先级**：`REQ-001`–`REQ-011` 应优先拆分/实施哪些（含最新 `REQ-011` 本地模型空闲自动关闭）？特别是 `REQ-003`（模型列表抓取）、`REQ-004`（签到状态读取）与 P1 的关系。

## 二、需求清单（`REQUIREMENTS.md` 当前内容）

> 更新规则：后续新增需求统一记录到本文件；每次提交方案或修复后，在对应条目补充解决方案与提交信息，并将状态改为「已解决」。
> 状态口径：`待处理` / `进行中` / `已解决` / `暂缓`
> 最后更新：2026-12-17

### 基线说明

- P0 鉴权/额度/路由/签到改造已在 2026-12-17 完成部署与桌面冒烟验证（`hash_check` 74/74 MATCH）。本文件记录此后提出的需求。
- 已完成基线检查点：P0 baseline（Step 2）。

### 需求列表

| ID | 需求 | 状态 | 方案 / 提交记录 |
| --- | --- | --- | --- |
| REQ-001 | Subagent Hub 的 Dock 按钮动画优化：外圈灯效改为与胶囊一致的形式 | 待处理 | |
| REQ-002 | WorkBuddy 多会话并发：排查多会话不能同时调用同一版本 WorkBuddy 的原因；能否解决并发，或在被占用时直接阻止其他 agent 的尝试 | 待处理 | |
| REQ-003 | WorkBuddy 模型列表抓取完善 | 待处理 | |
| REQ-004 | 签到状态读取修复：国际版实际已在客户端签到，界面仍显示未签到 | 待处理 | |
| REQ-005 | Subagent Hub 界面最上方新增 Solo 按钮：启用后由主 agent 独自完成任务 | 待处理 | |
| REQ-006 | 优化效率：节约主 agent 与 subagents 的交流成本 | 待处理 | |
| REQ-007 | 降低性能占用 | 待处理 | |
| REQ-008 | 接入全新的带免费额度的 CLI / API，并能与当前各 subagents 一样正常使用 | 待处理 | |
| REQ-009 | 按 Google 官方 AI 团队方案整合进本项目：让主 agent 按最优方式调用其他 Gemini 模型 | 待处理 | |
| REQ-010 | 与本地 Google 助理项目结合：让 subagents 直接从 Gemini 网页版获取指令并执行 | 待处理 | |
| REQ-011 | 本地模型（如 Qwen4）打开后，若长时间未使用则自动关闭 | 待处理 | |

### 更新日志

- 2026-12-17：创建本文件，登记 REQ-001 至 REQ-010，初始状态均为「待处理」。
- 2026-12-17：新增 REQ-011（本地模型空闲自动关闭），状态「待处理」。

## 三、当前已实现的方案（WorkBuddy P1）

P1 目标是补齐 WorkBuddy 鉴权服务、ACP 探活、JSONL 账本、任务级账本结算、HTTP/IPC 路由与 HUD 控制/额度展示。遵循 Contract v1，保持增量修改与既有公共 API/测试兼容。

### 3.1 Workstream B1 — JSONL Ledger + Credits State

- 新增 `src/hub/quota/workbuddyJsonlLedger.ts`：
  - 定位 session JSONL（`profileDir/.codebuddy/projects`，限制深度、sessionId 安全字符校验、取最新 mtime）。
  - 解析 `function_call` / `message` / `credit-usage` 行，支持 `providerData.rawUsage` 与多级回退。
  - 按规范 dedupe key（`providerData.conversationRequestId` / `messageId` / `stepSeq` / `stageId` / `uuid` / `id`）文件内去重。
  - 整数分（cents）计算 actual/original/freeSaved，避免浮点误差；跳过截断/非法行并计数。
  - `rawUsage.quota.percent` 为已消耗百分比，转换为 `remainingPercent = clamp(100 - percent, 0, 100)`，`reset_at` Unix 秒转 ISO。
- 更新 `src/hub/quota/oauthCredits.ts`：
  - 增加 `creditSource`、`spentTodayOriginalCredits`、每日 actual/original cents、`ledgerDayKey`、`ledgerSeen`（7 天保留、最多 5000 条、加载清洗）。
  - `applyJsonlLedger(summary)` 幂等结算：旧键跳过；按新记录累计并更新状态/额度；actual 扣减剩余额度与 package；写入 free quota server extraction（percent）；`jsonl_missing` 时不改余额。
  - `getQuadState()` 输出 `todayActualCredits`、`todayOriginalCredits`、`todayFreeSavedCredits`、`creditSource`、`reconciledAt`。
- 更新 `src/hub/quota/index.ts`：新增 `recordWorkbuddyJsonlUsage(profileDir, sessionId, explicitSource)`，解析源与驱动后读取、应用并刷新 snapshot/store。
- 测试：`src/__tests__/workbuddy-p1-jsonl-ledger.test.ts`（15 项，覆盖真实样例、去重、截断行、幂等、跨日、额度扣减等）。

### 3.2 Workstream B2 — TaskManager JSONL Integration

- 更新 `src/hub/taskManager.ts`、`src/hub/types.ts`：
  - 提前从 `system/init` / stream 帧捕获 `sessionId`，经 `onProgress`、成功结果与 `CliSubagentError` 传播，保证中止/超时前也能拿到 session id。
  - WorkBuddy CLI 成功及错误/中止/超时路径均按 attempt 调用一次 `recordWorkbuddyJsonlUsage`。
  - JSONL 有 records/freeQuotas 时以 ledger 为权威：避免 stream-json credits 双计，`lastCreditsSpent` 取 `summary.totals.actualCredits`，任务记录 `creditSource: 'jsonl_ledger'`；仍记录 token 统计（estimated credits 置 0）及既有 freeQuota/health 逻辑。
  - JSONL 缺失时保留 stream-json token/credits 回退，标记 `creditSource: 'jsonl_missing'`，不伪造余额。
- 测试：`src/__tests__/workbuddy-p1-task-ledger.test.ts`（4 项：成功、重试不双计、缺失回退、ABORTED 仍结算）。

### 3.3 Workstream A1 — `workbuddyAuthService`

- 新增 `src/hub/workbuddyAuthService.ts`：
  - 导出 `probeWorkbuddyAcp`、`WorkbuddyAuthService`、`createWorkbuddyAuthService`、`cancelActiveWorkbuddyAuthLogin` 及相关类型。
  - `probe(sourceId)`：使用 CLI `--acp`，发送 `initialize` + `session/new`，15s 超时并杀进程树；清理探测产生的 session JSONL；解析当前/可用模型；区分 `connected_verified`、`auth_expired`、`account_restricted`（11140 不误判为 `auth_expired`），网络/超时/CLI 不可用保持原状态并记录 `lastProbeError`。
  - `login(sourceId, opts)`：全局登录单飞锁 + 单源锁；本地合法且非 `forceReauth` 时先探活——成功返回 `already_connected`（零 authenticate 调用），`account_restricted` 直接失败，`auth_expired` 进入 staging；staging 在 `profiles/.login-staging/...` 创建全新空配置，调用 `launchWorkbuddySilentLogin`，通过 staging 探活后才执行旧 profile 尽力 ACP logout、清理旧 token/local_storage、原子替换 auth 状态并清理 staging；失败回滚，原 profile 保持字节不变。
  - `logout(sourceId)`：单源锁、尽量 ACP logout（5s）、删除主/轮换 `.info`、`*.logout-origin.json`、`.device-report`、递归清除 `local_storage` 中 token 键（原子写回、保留无关数据），设置 `disconnected` 并广播，支持幂等重复调用。
- 更新 `src/hub/workbuddyProfiles.ts`、`src/hub/types.ts`：保留/规范化 `lastProbeError`。
- 测试：`src/__tests__/workbuddy-p1-auth-service.test.ts`（10 项，全部使用 mock spawn/launch，不启动真实 CLI）。

### 3.4 Workstream A2 — Hub Routes + Custom IPC + Runtime Wiring

- 更新 `src/hub/index.ts`：`HubRuntimeOptions` 增加 `workbuddyAuth?` / `openExternal?`；`createHubRuntime` 默认实例化 `WorkbuddyAuthService` 并暴露 `runtime.workbuddyAuth`，注入 store/quota/resolveBinary/openExternal/broadcast，并传入 `handleHubRequest`。
- 更新 `src/hub/httpRoutes.ts`：新增 `POST /_hub/workbuddy/(:source/)?(login|logout|verify)`；支持 body/query 与路径 `:source` 规范化；非法 source 返回 400 `invalid_source`；服务缺失返回 503 `workbuddy_auth_unavailable`；响应包含 `{ok, sourceId, source, edition, auth, quad}` 等字段。
- 更新 `src/customIpc.ts`：`hub:open-provider-login` 虚拟源与 `hub:workbuddy-action` 的 `login`（支持 `forceReauth`）、`logout`、`verify` 优先路由到 `hub.workbuddyAuth`，去除伪造 `loggedIn=true` 硬写；无服务时保留 legacy silent login 回退以兼容既有测试；响应刷新 auth/models/quad/freeQuota。
- 更新 `src/desktop.ts`：`initHubRuntime` 注入 `openExternal`（`shell.openExternal(url).then(() => true).catch(() => false)`）。
- 测试：`src/__tests__/workbuddy-p1-auth-wiring.test.ts`（5 项：登录/forceReauth、logout 路径与 body source 优先级、verify、400、503）。

### 3.5 Workstream C — HUD Controls + Credits Display

- 更新 `src/hud/providerCards.ts`：
  - WorkBuddy quad bar Health 区新增并保留原控件：
    - `wb-verify` → `测试连接`
    - `wb-logout` → `断开登录`
    - `wb-switch-account` → `切换账号`
    - 原有 `wb-health-reset`、`wb-checkin-claim`、`wb-checkin-dismiss` 保持不变。
    - 每个新控件均带 `data-agy-hub-source-id="<sourceId>"`（复用 `sourceAttrs`）。
  - Credits 区保留有限值/null 未校准逻辑；新增 `今日实扣 X.XX pts`（优先 `todayActualCredits`，回退 `todayUsage.estimatedCreditsSpent ?? 0`）、`免费抵扣省 Y.YY pts`、`基于 MM-DD 校准`（有效 `reconciledAt`）或 `未校准`。
  - Free Quota 区：存在 `quad.freeQuotas` 模型条目时显示剩余百分比与 `重置 HH:MM`（支持 percent/serverRemaining/serverLimit、剩余百分比与 consumed percent 映射；带 `data-agy-wb-free-quota-pct`/`reset` 属性）；无模型条目时保持 legacy `freeQuota` 展示。
- 更新 `src/hud/floatingHub.ts`：
  - 点击 `wb-verify`/`wb-logout`/`wb-switch-account` 分别调用 `hub:workbuddy-action` 的 `verify`/`logout`/`login`（带显式 `sourceId`，切换账号附带 `forceReauth: true`）。
  - 操作前后维护状态提示、应用/刷新 v2 snapshot 与 `pullHubState`，错误通过既有状态提示呈现且不抛出。
- 测试：`src/__tests__/workbuddy-p1-hud.test.ts`（6 项：控件/source 属性、有限 credits 与校准、回退与 null、freeQuotas 与 legacy、jsdom 点击派发 payload、错误提示）。

### 3.6 本次变更文件清单

- 修改：
  - `src/hub/quota/index.ts`
  - `src/hub/quota/oauthCredits.ts`
  - `src/hub/taskManager.ts`
  - `src/hub/types.ts`
  - `src/hub/workbuddyProfiles.ts`
  - `src/hub/index.ts`
  - `src/hub/httpRoutes.ts`
  - `src/customIpc.ts`
  - `src/desktop.ts`
  - `src/hud/providerCards.ts`
  - `src/hud/floatingHub.ts`
  - `REQUIREMENTS.md`（新增 REQ-011）
- 新增：
  - `src/hub/quota/workbuddyJsonlLedger.ts`
  - `src/hub/workbuddyAuthService.ts`
  - `src/__tests__/workbuddy-p1-jsonl-ledger.test.ts`
  - `src/__tests__/workbuddy-p1-task-ledger.test.ts`
  - `src/__tests__/workbuddy-p1-auth-service.test.ts`
  - `src/__tests__/workbuddy-p1-auth-wiring.test.ts`
  - `src/__tests__/workbuddy-p1-hud.test.ts`
- 未触碰：live `hub-state.json`、live profiles、live `app.asar`；保留既有未跟踪文档 `handoff.md`、`.agy_hud_lock_followup.md`。

### 3.7 验证结果（最终状态）

- `npx tsc --noEmit`：exit 0
- `npx vitest run`：**122 files passed / 2608 passed / 3 skipped / 0 failed**（3 skipped 为既有 deployment 测试）
- P1 新增测试：40 项（B1 15 + B2 4 + A1 10 + A2 5 + C 6）
- HUD 定向验收测试：`workbuddy-p1-hud` + `workbuddy-p0-hud` + `hud-workbuddy-multisource` + `hud-v34-stage3` → 4 files / 42 passed
- `git diff --check`：exit 0
- 变更文件密钥扫描：20 个变更/新增文件，0 命中
- `node scripts/deploy.mjs --check`：exit 1（`UNSUPPORTED_RUNTIME: dist/main.js: already patched... No application files changed.`），未执行部署/恢复
- 未执行：`npm run build`、部署、重启 Antigravity/Hub、git commit/reset/checkout/clean

### 3.8 已知限制 / 待确认事项

1. P1 目前只有单元测试与 jsdom/集成测试证据，尚未在实机 Electron/真实 CLI 上完成桌面冒烟。
2. `deploy.mjs --check` 因实机运行时既有已打补丁状态而失败；需要确认可用原始备份/部署基线后再构建部署。
3. `REQ-001`–`REQ-011` 均维持「待处理」，P1 未声称直接解决任何单条 REQ。
4. 新增 `src/desktop.ts` 的 `openExternal` 注入已通过 tsc 与全量单测，但依赖 Electron `shell` 运行时，尚未实机验证。
5. 真实 WorkBuddy CLI（`@tencent-ai/codebuddy-code`）在部署后的 ACP 登录/探活/JSONL 生成行为仍需实机确认（单元测试使用 mock/夹具）。
