# 会话交接文档（Handoff）

更新时间：2026-12-18 23:58 CST（UTC+8）
工作区：`C:\Users\Chirnelle\.gemini\antigravity\scratch\Queengravity's Subjects`
Git：分支 `main`，HEAD `3164060`（2026-12-18 15:21 +0800，`Subjects of Queengravity v0.2.0`）；工作区有大量**未提交**改动：140 项（53 个非 `dist/` + 87 个 `dist/`）。**未经用户批准禁止** commit / push / `checkout --` / `reset --hard` / `clean -fd` / 部署。

- `REQUIREMENTS.md` 通过 `.git/info/exclude` 忽略，禁止提交或打包。`handoff.md`、`1.md`、`2.md`、`NEON_CONSULT_P1.md`、`NEON_CONSULT_P2.md`、`NEON_P1_FOLLOWUP.md`、`.agy_hud_lock_followup.md` 为未跟踪本地草稿，同样禁止纳入提交/发布包；`data/`、`*.log`、`*.zip` 已在 `.gitignore`。历史教训：曾误将本地需求清单和运行数据打包进发布包。
- 本会话按用户此前“不可用就 solo”的指示以 Solo 模式直接执行；交接时环境变量 `AGY_SOLO` / `AGY_DELEGATION_DEPTH` 未设置，新会话以当时生效规则为准。

## 1. 需求状态总览（详见 `REQUIREMENTS.md`）

### 已解决
- **REQ-004（WorkBuddy 签到状态修复）**：按参考库补齐 CN/INTL 隔离端点、请求头与三态归一（`checked_in_now` / `already_checked_in` / `auth_required` / `retryable` / `fatal` / `unsupported`）；新增 `src/hub/workbuddyCheckin.ts` 与 `WorkbuddyCheckinScheduler`（启动 20s + 15m 巡检、单飞锁、跨日重置、5m/15m/45m/2h 退避每日上限 4 次、UTC+8/UTC 业务日、脱敏 `checkin-state.json`、resume 10s 补签）；HTTP `/_hub/workbuddy/checkin/status` 与 `claim`、IPC `checkin-claim` 统一走 scheduler；HUD 手动签到防连点。限制：token 过期/401 归 `auth_required`，单飞 refresh 未覆盖。
- **REQ-012（Subagent 路由锁定修复）**：RCA 为 HUD auto 只置 `allowAgentPickEngine` 不清 `lockedTarget`、stateStore/httpRoutes 忽略/拒绝 null/`''`、set-active-subagent 无条件写锁、overview 在 allow=true 时仍显示 stale lock、policyGuard 丢弃 rejectedCode、别名不一致。修复：统一 `normalizeRoutingTarget` / `validateRoutingTargetInput`；`setLockedTarget` / `setRouting` 支持 null/`''`/`auto` 显式解锁并校验非法 target（结构化 error+hint 不改状态）；启动迁移自愈无效锁；HTTP/IPC 400 带 hint；policyGuard 解锁豁免 + `LOCKED_TARGET_COOLDOWN`（hint/suggestedAction=unlock_auto，agent explicit 保持 NO_CANDIDATES）；HUD 隐藏 stale lock 并提供 Unlock；MCP status 过滤 `auto`/`unlock`/`none`；新增 `hub-req012-routing-unlock.test.ts` 并更新相关测试。
- **REQ-013（Trae（Trae Work）/Qoder 额度与签到接入）**：完成 P2/P3 Provider 框架：`src/hub/providers/types.ts`（ProviderId/Registry/CredentialAdapter/QuotaCheckinDriver）、`trae.ts`（CN/Global 只读 `storage.json` tc 解密、签到 status→claim→回读、额度汇总、跨区 fail-closed）、`qoder.ts`（CN/Global 桌面 DPAPI/Local State 或 CLI 只读凭证、campaign 活动/legacy 签到、额度解析、仅完整官方本机身份附带 native 头）、`workbuddy.ts`（适配器/驱动封装）、`providerCheckinScheduler.ts`（单飞串行、启动/15m/唤醒补签、5m/15m/45m/2h±20% 退避、每日 4 次上限、`auth_required`/`fatal` 分类、脱敏 `provider-checkin-state.json`）；HTTP `GET /_hub/providers/checkin/status`、`POST /_hub/providers/checkin/{claim,trigger}`、`POST /_hub/providers/quota/refresh`；IPC `hub:provider-checkin-action`；HUD `providerCheckinCards.ts` 卡片与手动签到/刷新。限制：无已验证官方无头 CLI，Trae/Qoder `routable:false` 不进入 subagent 路由候选池；Qoder 桌面 DPAPI 仅 Windows；未用真实账号在线签到（仅合成夹具/mock）；WorkBuddy refresh 仍由原有认证服务负责。
- **REQ-002（WorkBuddy 多会话并发互斥）**（2026-12-18，Neon high gen6 WARN 后实施）：`src/hub/workspaceLock.ts` 新增 `WorkbuddyProfileLock`/`workbuddyProfileLockKey`；`src/hub/taskManager.ts` 在 WorkBuddy CLI 分支按 edition+effectiveProfileDir 获取 profile 级租约并在 `finally` 释放，同 profile 并发立即抛 `WORKBUDDY_PROFILE_BUSY`（HTTP 409，details 含 holderTaskId/retryAfterMs/hint/edition/sourceId），不触发 cooldown/fallback；不同 edition/profile 可并行；保留 cwd WorkspaceLock 语义。新增 `src/__tests__/workbuddy-profile-concurrency.test.ts`（6 项）。限制：仅覆盖同一 Hub 进程内任务，外部 CLI 进程不互斥；未做真实多会话 CLI 联调；未改 dist/未部署。
- **REQ-003（WorkBuddy 模型列表抓取与降级）**（2026-12-18，Neon high gen6 WARN 后实施）：`src/hub/drivers/cliSubagent.ts` 新增只读 `--help` 解析与 `probeWorkbuddyCliModels`（临时隔离 env、CN/INTL 区分、超时/kill、失败 null）；`src/hub/workbuddyModels.ts` refresh 优先级 probe → local_cache → observed → preset，合并缺失 preset、保留 overrides/selected、失败保留旧快照并置 `stale:true`，新增 `recordObservedModel` 与 `accountKey` hash 隔离文件；`index.ts` 注入 probe 默认真实 CLI、`taskManager.ts` 记录 observed；`httpRoutes.ts` refresh 响应补 top-level `source/lastSyncedAt/stale/models`；`hud/types.ts`/`providerCards.ts` 暴露 stale/source。新增 `src/__tests__/workbuddy-models-probe.test.ts`（15 项）。限制：CLI v2.191.1 无 `models` 子命令（解析 `--help`）；测试用 mock/fake spawn，未做真实多账号 CLI 刷新联调；未改 dist/未部署。

### 进行中
- **REQ-014（Trae CLI CN/Global + Qoder CLI 无缝多账号切换）**：
  - 已完成 Wave 2 P1–P3：`src/hub/providers/accounts.ts`（`ProviderAccountStore`、`provider-accounts.json`、4 槽默认、`<hubDir>/profiles/<providerId>/<accountId>` 隔离、`getLaunchDescriptor`）；Qoder/Trae adapter 按 profileDir fail-closed 隔离；`providerCheckinScheduler` 按 accountKey 调度并透传 profile；HTTP `GET/POST /_hub/providers/accounts`（含 `action:'launch-info'`）、IPC `hub:provider-checkin-action`、HUD 卡片账号切换接线；`scripts/deploy.mjs` 登记 `hub/providers/accounts.js`（84 项）。
  - 验证：`tsc --noEmit` 通过；provider-account*/provider-checkin*/context/hud 定向 10 文件 122 测试通过（Wave 2 当时；后续 REQ-015 后白名单为 85 项）。
  - 剩余：阶段收尾执行 `npm run build` 后复跑 `deployment.test.ts`/全量并部署（当前未改 dist/未部署）；Trae/Qoder 实机隔离登录留待人工验证（未自动登录/未导出凭证）；红线：禁止原地改全局凭证/机器码伪造/并发扫签/明文导出。
- **REQ-015（subagents 均可无缝切换为主 Agent / 主 Agent 仅分包）**：Wave 2 MVP1（首期仅分包，契约 v1 冻结）完成：
  - Stage A：`src/hub/contractV1.ts`（TaskPacket/SubagentReport/ArtifactRef/DispatchEnvelope、Solo/DeepSeek 守卫、落盘/脱敏/diffHash/验收、失败分类与 2 轮熔断 `ContractRetryGate`）、`scripts/deploy.mjs` 登记 `hub/contractV1.js`（85 项）、`hub-contract-v1-unit.test.ts`。
  - Stage B：`scripts/hub-mcp-schema.mjs`/`hub-mcp-server.mjs` 新增 `packet` 与 `[SubagentReport]`/`[Hub Contract]` 输出；`src/hub/httpRoutes.ts` + `src/hub/index.ts` 契约派发分支（Solo 409、TOOL_ROUTE_MISMATCH 400、DeepSeek 422、artifact 落盘脱敏与失败结构化 report，legacy 保留）；`hub-contract-v1-integration.test.ts`。
  - 验证：`tsc --noEmit` 通过；定向 vitest 8 文件 198 测试通过；未改 dist/未 build/未部署。
  - 剩余：MVP2+ 主 Agent 切换/提升接管与上下文/权限/写域连续性；阶段收尾构建/部署/全量验证（需用户批准）。

### 待处理
- 其余：REQ-001 Dock 动画、REQ-005 Solo 按钮、REQ-006 降低主从交流成本、REQ-007 降低性能占用、REQ-008 新免费 CLI/API、REQ-009 Google AI 团队方案、REQ-010 Google 助理结合、REQ-011 本地模型空闲自动关闭。

## 2. 构建、测试与部署状态（重要）

- **最后构建**（2026-12-18 20:41 CST）：`npm run build`（`npx tsc && node scripts/bundle-hud.mjs`）exit 0，bundled 16 modules。
- **最后测试**（2026-12-18 20:41–20:42 CST）：`npx vitest run --reporter=dot` exit 1：`Test Files 1 failed | 132 passed (133)`；`Tests 1 failed | 2709 passed | 3 skipped (2713)`。
  - 唯一失败：`src/__tests__/qoder-quota-checkin.test.ts` → `isolates credential paths per region and fails closed on cross-region overrides`（L280–308）。原因：`globalWithCnOnly` 只覆盖了 `pathOverrides.cn`，未覆盖 `global` 默认路径；宿主机现存在真实 Qoder Global 凭证，导致 global adapter 读到宿主凭证返回非 null。**该失败输出包含真实 token 字段，禁止抄写/记录/外传**。建议修复测试夹具：为 `pathOverrides.global` 也指定临时不存在路径，使测试完全 hermetic，然后复跑全量。
  - 备注：当日较早时该测试通过（总 2710 passed / 3 skipped）；之后宿主机环境出现真实 Qoder 凭证才触发。
- **Wave 2 REQ-002/003 定向验证**（2026-12-18 23:55 CST）：`npx vitest run` 10 文件 173 测试通过（新增 `workbuddy-profile-concurrency.test.ts` 6 项 + `workbuddy-models-probe.test.ts` 15 项 + 既有回归）；`npx tsc --noEmit` exit 0；`git diff --check` exit 0。本次未触碰 `dist/`、`scripts/`、`package*.json`，未 build/未部署。
- **部署状态（关键，别假设已上线）**：
  - 构建后运行 `node scripts/hash_check.mjs` 输出：`MISMATCH checked=83 mismatched=19`。
  - 19 个不匹配文件：`desktop.js`, `deepseekHudPreload.js`, `customIpc.js`, `hub/types.js`, `hub/workbuddyCheckin.js`, `hub/workbuddyCheckinScheduler.js`, `hub/providers/types.js`, `hub/providers/trae.js`, `hub/providers/qoder.js`, `hub/providers/workbuddy.js`, `hub/providers/providerCheckinScheduler.js`, `hub/stateStore.js`, `hub/policyGuard.js`, `hub/nativeSubagentRouter.js`, `hub/routingPlan.js`, `hub/quota/index.js`, `hub/httpRoutes.js`, `hub/index.js`, `hub/hudVisualState.js`。
  - 即当前 `src/`+`dist/` 改动（含 REQ-004/012/013）**尚未部署**到 Antigravity 安装目录。`scripts/deploy.mjs` 已登记新增产物（`hub/workbuddyCheckin.js`、`hub/workbuddyCheckinScheduler.js`、`hub/providers/*`，约 L75–81 已验证），`REQUIRED_BUILD_FILES` 已在测试中更新。
  - 最近部署日志 `%TEMP%\agy_offline_install.log`（2026-12-17 23:00:39）显示：overlay patch `up_to_date=True`，随后 `Ensuring advisor daemon... DAEMON_HEALTH_FAILED`，`install exit_code=1`，post-check 被跳过。与 `REQUIREMENTS.md` 基线写的“2026-12-17 74/74 MATCH”不一致/已过时，下次部署前先排查。
  - 部署流程（须遵守 `antigravity-offline-installer` SKILL.md；会关闭并重启 Antigravity、终止当前会话，**只在任务结尾且经用户确认后执行**）：
    1. 预检 `python "C:\Users\Chirnelle\.gemini\config\skills\antigravity-offline-installer\scripts\offline_install.py" --check-other-tasks`（0=CLEAR / 2=BUSY_CONVERSATIONS / 3=UNKNOWN / 4=BUSY_USER_ACTIVE；非 0 需询问用户）。
    2. 注册并启动一次性计划任务 `AGY_Offline_Install_Once`：`--cwd` 指向本仓库，`--cmd "node scripts/deploy.mjs"`，`--post-check "node scripts/hash_check.mjs"`，`--log "$env:TEMP\agy_offline_install.log"`。
    3. 重启后检查日志与 `node scripts/hash_check.mjs` 输出，必须看到 `MATCH` 且 `mismatched=0`（不要只看 exit code）。若仍 `DAEMON_HEALTH_FAILED`，先排查 daemon 检查逻辑。

## 3. 运行态与外部服务

- **Hub**：runtime 文件 `%USERPROFILE%\.gemini\antigravity\hub\runtime.json`（抽查 `port=50999`, `pid=24888`，pid 会随重启变化）。`hub-state.json` 抽查（2026-12-18 20:41 CST）：
  - `routing={"allowAgentPickEngine":true,"lockedTarget":"cheap_workhorse"}`
  - `ui.pinnedSlots=ollama,workbuddy-cn,qwen,localai,openrouter,deepseek`
  - `disabledProviders=deepseek,ollama,openrouter`
  - `providerPriority.order=workbuddy-cn,workbuddy-intl,qwen,ollama,deepseek,openrouter`
  - `workbuddyActiveSource=workbuddy-cn`
  - 不要擅自覆盖用户设置；临时测试改动必须恢复。
- **WorkBuddy**：沙箱 profile 位于 `%USERPROFILE%\.gemini\antigravity\hub\profiles\{wb-cn,wb-intl}`；HUD 已统一单入口（国内/国际胶囊分段切换）。脱敏签到状态文件存于 hub 状态目录（如 `checkin-state.json`、`provider-checkin-state.json`）。上次已知：`wb-intl` 可用（6 个 advisor 工具已验证），`wb-cn` 已配置但登录曾过期，以实际检查为准。
- **Gemini-Advisor daemon**：运行中（上次 `pid=23188`，local port `28799`，runtime `C:\Users\Chirnelle\.ag-advisor\runtime.json`），Chrome Gemini PWA + 扩展已连接。配置 `scratch\Gemini-Advisor\config.json` 的 `allowed_workspaces` 已包含本项目。用户级全局 `C:\Users\Chirnelle\.gemini\config\mcp_config.json` 已注册 `workbuddy` / `subagent-hub` / `gemini-advisor`。**禁止打印/记录 runtime `local_token` 及任何凭证**。
- **其他会话直接问 Neon**：
  - 调 `advisor_push(workspace_path=当前 git 根目录, ag_session_id=当前会话ID, execution_id=唯一, event_id=唯一, stage="planning", intent=..., question=..., changed_files=[...])`；若返回 `ADVISOR_DAEMON_OFFLINE`，用完全相同参数重试（幂等，任务可能已入队）；拿到 `task_id` 后每 20–30s 调 `advisor_pull(...)` 直到 `review_state=READY`，读 `verdict` / `advice_for_ag` / `issues`。等待期间不要修改工作区，否则会 STALE。
  - 隔离 profile（如 WorkBuddy）需在其 MCP 配置（`.codebuddy/.mcp.json`）增加 `gemini-advisor` stdio server：`C:/Users/Chirnelle/AppData/Local/Programs/Python/Python313/python.exe` + `C:/Users/Chirnelle/.gemini/antigravity/scratch/Gemini-Advisor/mcp_bridge/server.py`，env 设置 `AG_ADVISOR_RUNTIME_PATH=C:\Users\Chirnelle\.ag-advisor\runtime.json`、`PYTHONPATH=C:\Users\Chirnelle\AppData\Roaming\Python\Python313\site-packages`。Qoder/Trae profile 的 MCP 配置文件位置尚未核实。
  - 常见卡点：旧会话 `auto_submit_mode=key_only` 或 diff >600 行可能进入 `NEEDS_MANUAL`（需切换模式或手动触发）；Gemini 报 `TOOLS_DISABLED_FOR_TURN` 时用 `/ag-advisor ...` 提示词以 `tool_mode: true` 重发一次可复位。
- **本机 CLI**（REQ-014）：Trae CLI 0.223.0 位于 `C:\Users\Chirnelle\AppData\Local\Programs\TraeCLI\bin`；Qoder CLI 1.2.1 位于 `C:\Users\Chirnelle\.qoder\bin\qodercli`；参考仓库克隆 `scratch\ref-switch`；参考实现 `scratch\Gemini-Advisor`。

## 4. 关键文件与参考

- 新增/核心模块：
  - `src/hub/workbuddyCheckin.ts`、`src/hub/workbuddyCheckinScheduler.ts`
  - `src/hub/providers/{types,trae,qoder,workbuddy,providerCheckinScheduler}.ts`
  - `src/hud/providerCheckinCards.ts`
  - 路由锁修复：`src/hub/{routingPlan,stateStore,policyGuard,httpRoutes,nativeSubagentRouter,hudVisualState,types,index}.ts`、`src/customIpc.ts`、`src/desktop.ts`、`src/hud/{floatingHub,overviewPanel,providerCards,types}.ts`、`scripts/deploy.mjs`、`scripts/hub-mcp-schema.mjs`
  - Wave 2 REQ-002/003：`src/hub/workspaceLock.ts`（WorkbuddyProfileLock）、`src/hub/drivers/cliSubagent.ts`（CLI `--help` 模型探测）、`src/hub/workbuddyModels.ts`（refresh 降级/observed/accountKey 隔离）、`src/hub/taskManager.ts`（profile 租约与 observed 记录）、`src/hub/index.ts`/`src/hub/httpRoutes.ts`（probe 接线与 refresh 响应）、`src/hud/{types,providerCards}.ts`（stale/source HUD）；新增测试 `workbuddy-profile-concurrency.test.ts`、`workbuddy-models-probe.test.ts`。
- 新增/重点测试（共 133 个测试文件）：`hub-req012-routing-unlock.test.ts`、`workbuddy-checkin.test.ts`、`workbuddy-checkin-scheduler.test.ts`、`workbuddy-checkin-http.test.ts`、`trae-quota-checkin.test.ts`、`qoder-quota-checkin.test.ts`、`provider-checkin-scheduler.test.ts`、`provider-checkin-http-hud.test.ts`；另更新 8+ 既有测试（`context-compactor`、`hub-v33-stage1`、`hub-workbuddy-http-hud`、`hud-v310-workbuddy-login`、`hud-v35`、`hud-v36-fixes`、`hud-v37-auth-dpapi`、`hud-visual-state`、`hud-workbuddy-multisource`、`ipc-compatibility`、`workbuddy-free-quota`、`workbuddy-multiprofile-integration`）。
- 契约/回溯文档（artifact 目录 `C:\Users\Chirnelle\.gemini\antigravity\brain\c59e8fa7-689b-41d6-ad32-92b71057ed55\`）：`contract_workbuddy_p0_v1.md`、`contract_workbuddy_p0_step0_v1.md`、`contract_workbuddy_p1_v1.md`、`contract_workbuddy_p1_fixA_v2.md`、`contract_workbuddy_p1_smoke_fixes_v1.md`、`contract_subagent_permission_v1.md`。

## 5. 已知架构限制 & 注意事项

- `src/hub/nativeSubagentRouter.ts:452` 仍跳过 `driver === 'cli_subagent'`：原生 `invoke_subagent` 不走 WorkBuddy/Trae/Qoder CLI，只有 Hub MCP `offload_fast_task` / `delegate_heavy_subagent` 经 TaskManager 调用 CLI。REQ-015 设计与 WorkBuddy 路由排查都需注意。
- Trae/Qoder 当前 `routable:false`，不进入 subagent 路由候选池；Qoder 桌面 DPAPI 仅 Windows；WorkBuddy 401/refresh 未做单飞。
- 本会话交接前刚重建了 `dist/`，但 Hub 进程仍在跑旧构建；与新增功能相关的运行时现象先确认部署状态。
- WorkBuddy profile 互斥锁仅覆盖同一 Hub TaskManager 进程内任务；用户/其他进程直接启动的 WorkBuddy CLI 不受此锁约束（跨进程文件锁不在本次范围）。
- WorkBuddy CLI v2.191.1 无 `models` 子命令，REQ-003 目录来自只读 `--help` 解析；真实多账号/多会话 CLI 联调与部署后验证仍待人工执行。
- 不提交/推送/回滚/部署/打包，除非用户明确授权；不修改第三方 IDE/CLI 状态；不输出 token、凭证、邮箱等敏感信息。

## 6. 建议的新会话起步动作

1. 先只读 `handoff.md`、`REQUIREMENTS.md`，检查 `git status`、`node scripts/hash_check.mjs`、`%TEMP%\agy_offline_install.log`、hub runtime；不要覆盖当前未提交改动。
2. 先与用户确认优先级；推荐顺序：
   - 推进 Wave 2 后续 REQ-015 MVP2 主 Agent 切换/提升，或其余待处理需求（REQ-001、REQ-005–011）。
   - 推进 REQ-014 人工实机隔离登录验证（未自动登录/不导出凭证）。
   - 阶段收尾：需用户批准后执行全量测试/build/deployment.test.ts/部署（当前 dist 未更新）。
3. 每次修复后更新 `REQUIREMENTS.md`（方案/状态/提交记录），保持敏感信息与本地草稿隔离。

## 7. 新会话开场指令（可直接复制）

```text
继续本项目：工作区 `C:\Users\Chirnelle\.gemini\antigravity\scratch\Queengravity's Subjects`。
先只读 `handoff.md` 与 `REQUIREMENTS.md`，检查当前 git 状态、测试失败项和部署差异。
未经我批准不要 commit/push、reset/rollback、部署或打包；不要输出/记录任何 token、凭证或 runtime local_token，也不要打包 REQUIREMENTS.md / handoff.md / data / 本地草稿。
建议先处理：1) 推进 Wave 2 后续 REQ-015 MVP2 或其余待处理需求；2) 人工验证 REQ-014 隔离登录与 REQ-002/003 实机联调；3) 经批准后阶段收尾构建/部署/全量验证。
先给出你的理解与下一步计划，等我确认后再改动。
```

## REQ-016 Deploy (2026-12-19)
- REQ-016 implemented & verified: 26 test files / 317 tests passed, `npx tsc --noEmit` pass, `npm run build` pass.
- Deploy drift handled: live `app.asar` had Gemini-Advisor overlay (sha CEEACC...) while deploy `state.patched.archive` = FF495566 (backup `app.asar.2.41.3.ff495566.advisor.bak`). Wrapper snapshots live archive, aligns live to FF49, runs `node scripts/deploy.mjs`, verifies `hash_check.mjs` (MATCH 85/85), re-applies Advisor overlay via `scratch\Gemini-Advisor\scripts\patch_ag_workbench.py --apply --json`, final hash_check.
- Wrapper: `C:\Users\Chirnelle\.gemini\antigravity\brain\67d9c262-90ca-4665-b327-1fd4713c5c81\scratch\run_req016_deploy.py` (`--run` via `deploy_req016.cmd`), detail log `...\scratch\req016_deploy_detail.log`; offline log `%TEMP%\agy_offline_install.log`.
- Snapshots under `%LOCALAPPDATA%\antigravity-add-model\snapshots\req016-deploy-<timestamp>`.
- Deploy triggered via one-shot scheduled task `AGY_Offline_Install_Once` (force-close active; Antigravity relaunches automatically).
