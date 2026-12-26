# File Index — 关键本地文件与基本作用清单

| 准确相对路径 | 基本作用 | 核心导出符号 / 接口 | 所属模块 |
| --- | --- | --- | --- |
| `src/contextUsagePreload.ts` | 宿主预加载脚本，已实现从 React Fiber/DOM 提取 Antigravity `conversationId` | `conversationIdentity`（内部） | Host Preload |
| `src/chatContext.ts` | 按标题反查本地会话 ID 与上下文用量估算 | `findConversationIdByTitle`, `findContextModel` | Host Context |
| `src/customIpc.ts` | Electron 主进程 IPC 注册中心（29-C/D 保持零新增通道） | `hub:get-state`, `hub:set-architecture`, `hub:set-routing` | IPC Bridge |
| `src/googleNativeClient.ts` | 本机 Google Native / Cloud Code 客户端解析 | `resolveGoogleNativeClient` | Google Pool |
| `src/googlePoolPolicy.ts` | Google 多账号池限流与冷却分类策略 | `classifyGoogleRateLimit` | Google Pool |
| `src/hud/sessionBinding.ts` | REQ-029 29-D：HUD 只读宿主 `sessionId` 绑定器（DOM/Fiber/URL + 隐藏暂停） | `resolveRendererSessionId`, `createSessionBinder`, `normalizeHudSessionId` | HUD |
| `src/hud/floatingHub.ts` | HUD 悬浮窗主控、IPC 状态拉取、架构/路由/会话作用域派发与生命周期 | `mountFloatingHub` | HUD |
| `src/hud/overviewPanel.ts` | Subject Harness Overview 视图渲染（含架构栏与会话作用域切换） | `renderArchitectureBar`, `ProviderCardDeps` | HUD |
| `src/hub/types.ts` | Hub 核心类型、`sessionSettings`、有效状态解析与路由归一化 | `resolveEffectiveStateForSession`, `normalizeSessionId`, `ProviderConfig` | Hub Core |
| `src/hub/stateStore.ts` | Hub 状态原子持久化、会话覆盖 CRUD、日志有界裁剪（REQ-007） | `HubStateStore` | Hub Core |
| `src/hub/routingPlan.ts` | 统一路由计划、候选排序、`free_then_cheap` 与忙态避让 | `resolveRoutingPlan`, `buildPlanCandidates`, `rankCandidates` | Hub Routing |
| `src/hub/nativeSubagentRouter.ts` | 原生 `invoke_subagent` 到 Hub 策略/模型名的桥接（含 `gemini_team`） | `resolveNativeSubagentToCustomModel` | Hub Routing |
| `src/hub/geminiTeamPolicy.ts` | REQ-009：Google AI Team Gemini 三档分类、逻辑失败升档与候选解析 | `classifyGeminiTaskProfile`, `resolveGeminiTeamCandidate`, `mapWorkerTierToGeminiTier` | Hub Routing |
| `src/hub/localModelLifecycle.ts` | REQ-011：本地模型空闲自动卸载与托管进程优雅停止 | `LocalModelLifecycleManager` | Hub Lifecycle |
| `src/hub/drivers/apiAgent.ts` | API 供应商统一调用驱动（OpenAI/Anthropic/Google + 工具循环 + 400 降级） | `runApiAgentTask`, `applyThinkingLevel` | Hub Drivers |
| `src/hub/drivers/apiAgentTools.ts` | REQ-030：API 供应商进程内 `cwd` 沙箱本地文件/受控命令工具集 | `executeLocalToolCall`, `getGoogleToolSchemas` | Hub Drivers |
| `src/hub/bridges/advisorDirectiveBridge.ts` | REQ-010：与本地 `Gemini-Advisor` Daemon 的零信任可选指令执行桥接 | `AdvisorDirectiveBridge`, `discoverAdvisorRuntime`, `isForbiddenDirectivePath` | Hub Bridges |
| `src/hub/contractV1.ts` | Contract v1 任务包/报告校验、写域检查、密钥脱敏与熔断器 | `sanitizeContractText`, `validateTaskPacket` | Hub Contract |
| `scripts/deploy.mjs` | 发布构建产物白名单校验与部署脚本（当前 `REQUIRED_BUILD_FILES` 共 106 项） | `REQUIRED_BUILD_FILES` | Build / Deploy |
| `scripts/hub-mcp-server.mjs` | Hub Stdio MCP 网关（支持 `--session-id` / `AGY_SESSION_ID` 自动透传） | MCP Tools | MCP Gateway |
