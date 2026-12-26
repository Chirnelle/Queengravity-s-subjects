# Project Brief — Queengravity's Subjects (Antigravity Subject Harness)

> 本文件为常驻项目事实基座，供 Gemini Web 端与本地 Agent 随时只读查阅，避免重复造轮子与接口幻觉。

## 1. 项目定位与总体架构

- **核心定位**：为 Antigravity Desktop 提供统一多供应商 Subject Harness（路由、额度、签到、架构控制面、HUD 悬浮窗、MCP 网关与 DAG 编排器）。
- **核心分层**：
  1. **状态与策略层（`src/hub/`）**：`stateStore.ts`（原子持久化 + `sessionSettings[sessionId]` 会话隔离）、`routingPlan.ts`、`policyGuard.ts`、`costRouter.ts`、`fallbackRouter.ts`、`geminiTeamPolicy.ts`（REQ-009）、`localModelLifecycle.ts`（REQ-011）。
  2. **执行驱动层（`src/hub/drivers/`）**：`apiAgent.ts` + `apiAgentTools.ts`（有界 Tool-Calling + `cwd` 沙箱）、`cliSubagent.ts`（WorkBuddy CLI）、`qoderTraeCli.ts`（Qoder/Trae CLI）。
  3. **编排与桥接层**：`src/hub/orchestrator/*`（DAG + Contract v1 + 有界互审）、`src/hub/nativeSubagentRouter.ts`（原生 `invoke_subagent` 路由桥接）、`src/hub/bridges/advisorDirectiveBridge.ts`（REQ-010 零信任网页指令桥）。
  4. **接口与 UI 层**：`src/hub/httpRoutes.ts`、`src/customIpc.ts`、`scripts/hub-mcp-server.mjs`、`src/hud/*`（由 `scripts/bundle-hud.mjs` 打包为 `dist/deepseekHudPreload.js`）。

## 2. 执行通道硬边界（禁止混淆）

- **`nativeSubagentRouter.ts`（原生 `invoke_subagent`）**：**只能**决定返回哪个 `modelName`（或 passthrough），无法向原生通道注入 `thinkingBudget`、`responseSchema` 或 `cachedContentName`。
- **`apiAgent.ts` + `apiAgentTools.ts`（API 供应商）**：在进程内工具层强制执行 `cwd` 沙箱与路径逃逸拦截；支持 Google `thinkingConfig`、`responseSchema`、`cachedContent` 与 400 自动降级。
- **CLI 子代理（WorkBuddy / Qoder / Trae）**：独立本机子进程，无 OS 级路径沙箱（`allowedPaths` 仅能事后 diff 检查）；严禁用于执行来自网页的写指令。

## 3. 全局不变量红线

1. **零新增破坏性 IPC 通道（REQ-029 29-C/D）**：`hub:get-state`、`hub:set-architecture`、`hub:set-routing` 通过 payload 字段（`sessionId`、`clearSessionOverride`）扩展，不新增未授权 IPC 通道名。
2. **零空闲唤醒（REQ-007）**：HUD 失焦/隐藏暂停轮询与 `MutationObserver`；`advisorDirectiveBridge` 默认 `enabled: false`、零后台轮询；任务日志有条数（200）与字符总量（32,000）硬上限。
3. **免费优先与 Solo 守卫（REQ-005 / REQ-021）**：Agent Auto 默认 `free_then_cheap` 不禁止免费；Solo 模式下所有派生/路由/桥接一律 fail-closed（409）。
4. **发布白名单与防泄密**：新增编译产物必须同步登记 `scripts/deploy.mjs` `REQUIRED_BUILD_FILES` 及对应计数单测；严禁将 `REQUIREMENTS.md`、`backlog.md`、`docs/planning/`、本地绝对路径或凭据打入发布包。

## 4. 需求现状摘要（2026-12-21）

- **已解决**：REQ-001 ~ REQ-009、REQ-011 ~ REQ-013、REQ-016 ~ REQ-021、REQ-023 ~ REQ-030。
- **进行中**：
  - `REQ-010`：Hub 侧零信任 `advisorDirectiveBridge.ts` 与安全单测已落地；待与同级 `Gemini-Advisor` Daemon 侧端点联调。
  - `REQ-014` / `REQ-015` / `REQ-022`：核心代码与单测均已落地，剩余实机多账号/接管联调与 Orchestrator 持续迭代。
