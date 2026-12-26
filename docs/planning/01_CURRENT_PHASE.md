# Current Phase — 2026-12-21 高难度需求落地（REQ-029 29-D / REQ-009 / REQ-010）

## 1. 本阶段已完成交付

1. **REQ-029 Slice 29-D（HUD 实时绑定宿主 `sessionId`）**：
   - 新增 `src/hud/sessionBinding.ts`（复用 `contextUsagePreload.ts` 经过验证的 DOM 属性 + React Fiber `memoizedProps` + URL UUID 优先级解析；严格只读、`document.hidden`/失焦暂停）。
   - 接线 `src/hud/floatingHub.ts`、`src/hud/overviewPanel.ts`（Overview 架构栏新增 `Session: <short6> ⇄ Global` 与 `Reset`）及 `src/customIpc.ts`（复用现有通道支持 `clearSessionOverride: true`，零新增 IPC 通道）。
   - 单测：`src/__tests__/hud-session-binding.test.ts`（4 项通过）。
2. **REQ-009（Google AI Team Gemini 多模型最优调用）**：
   - 新增纯策略模块 `src/hub/geminiTeamPolicy.ts`（0-token 任务画像分类、明确区分 `native_subagent` 与 `api_agent` 控制能力、仅在 `app-logic`/`test-logic` 失败且预算允许时升档、对接 Google Native Pool 与免费优先）。
   - 接线 `src/hub/nativeSubagentRouter.ts`（支持 `gemini_team` 选择器）与 `src/hub/drivers/apiAgent.ts`（Google `responseJsonSchema` + `cachedContentName` + HTTP 400 自动降级重试）。
   - 单测：`src/__tests__/gemini-team-policy.test.ts`（5 项通过）。
3. **REQ-010（Gemini-Advisor 零信任指令桥接 MVP）**：
   - 新增 `src/hub/bridges/advisorDirectiveBridge.ts`（默认 `enabled: false` 零空闲轮询、无 symlink 发现 `~/.ag-advisor/runtime.json` 仅允许回环地址、强制 `RELEASED` + `confirmedByUser` + Kill Switch 急停 + 写任务仅限 `api_agent` 沙箱禁 CLI + 硬路径黑名单 + `<untrusted_directive>` 防注入 + 跳数/重放/3 连败熔断 + 脱敏 `<=10k` 回报）。
   - 单测：`src/__tests__/advisor-directive-bridge.test.ts`（4 项通过）。

## 2. 跨仓待联调与已知基线项

- **REQ-010 跨仓联调**：需待 `Gemini-Advisor` 会话对齐 `RELEASED` 指令拉取/认领/回报端点后进行实机联调。
- **既有全量测试遗留 2 项**（与本阶段无关）：`provider-checkin-http-hud.test.ts` 与 `workbuddy-profile-concurrency.test.ts`。
