# Neon high 咨询：Provider 管理增强（删除 Provider / Fetch Models / 费率抓取）

- 日期：2026-12-19
- 工作区：`C:\Users\Chirnelle\.gemini\antigravity\scratch\Queengravity's Subjects`
- 当前阶段：**仅方案咨询**，用户尚未授权改动业务代码；前序 Plan A 已存 `plan.md`（待用户确认，未开始），本次为独立新需求。
- 工作区约束：存在约 159 项未提交脏改动；以下目标文件已有改动：`src/customIpc.ts`、`src/hub/httpRoutes.ts`、`src/hub/stateStore.ts`、`src/hub/telemetry.ts`、`src/hub/types.ts`、`src/hud/floatingHub.ts`、`src/hud/overviewPanel.ts`、`src/hud/providerCards.ts`、`src/hud/types.ts`、`scripts/hub-mcp-server.mjs`、`scripts/hub-mcp-schema.mjs`。其中 `src/hub/telemetry.ts` 存在已知 `prevTotal` 编译错误，修好前全仓 `npm run build`/`tsc` 会失败。请分阶段隔离、尽量不破坏既有脏改动。

## 用户原话

> 这个先记下来，我发现一件事，已经添加的provider不能删除，应该可以在列表里右键删除。另外很多时候不能正确抓取模型，自己添加的provider应该有fetch models的选项，最好可以在对应网站抓取费率。问neon怎么实现

## 已核实的项目代码事实

### 1. HUD 悬浮窗 Provider 列表与添加/编辑 UI
- 悬浮窗入口 `src/hud/floatingHub.ts`（`createFloatingHub`）。面板组合在 `src/hud/providerCards.ts:1938-1952` `renderHubPanel`：`selected === 'overview'` 时调用 `renderOverviewPanel`（`src/hud/overviewPanel.ts:674-694`），`deepseek` 单独卡片，其他 provider 走 `renderCapabilityCard`。
- Provider 列表 `renderProviderRows`（`src/hud/overviewPanel.ts:485-552`）：每行 `.agy-hub-prov-row` 内是 `button[data-agy-hub-control="select-provider"]` + `button[data-agy-hub-control="pin"]`；**无删除按钮，也无右键菜单**。`src/hud/providerCards.ts:1862-1931` 另有一份导出 `renderProviderList`（供测试/复用）。
- “+ Add Provider” 表单 `renderAddProviderForm`（`src/hud/overviewPanel.ts:447-483`）：仅 Kind(api/local)、Name、Base URL、API Key、Default Model（单文本输入）、Add/Cancel；**无 api_format 选择、无 Fetch Models 按钮、无多模型/价格输入**。
- `floatingHub.ts` 事件委托：`change` 3091-3105、`click` 3107-3118，均查找 `[data-agy-hub-control]`；**全仓 grep 无 `contextmenu`/`oncontextmenu` 实现**。
- `floatingHub.ts:3786-3829` `add-provider-submit` 读输入 -> invoke `hub:add-provider`（IPC 通道映射见 `src/hud/types.ts:1513` hubIpcChannel）；`toggle-provider-disabled` 4257-4260；provider 配置更新走 `hub:update-provider-config`（`floatingHub.ts:3823`，测试 `src/__tests__/hud-v33-stage3.test.ts:579-631`）。
- live-delta 局部刷新缓存 `.agy-hub-prov-row` 叶子并 patch 文本/class（`floatingHub.ts:2093-2149`），`patchMountedDock`/DOM morph 在 4905-5269；新增右键/菜单/按钮要兼容 `tests/hud-live-refresh.test.ts`、`hud-bundle.test.ts`、`hub-slice-b-integration.test.ts` 等 jsdom 测试与 `scripts/bundle-hud.mjs` 打包。
- 单 provider 头部 `renderProviderHeader`（`providerCards.ts:681-763`）目前只有 Disable/Enable、Set Active、Pin、Login(CLI)；模型下拉 `renderModelSelect`（765-782）仅显示 `model.id + (free)`，不显示单价/费率。样式在 `src/hud/styles.ts`（如 `.agy-hub-prov-row` 88-98 行）。

### 2. Provider 持久化、状态、API（当前无删除、无模型/费率更新）
- 模型/Provider Schema：`src/hub/types.ts:29-63` `ProviderModelSpec { id, context_window, is_free?, price_per_1m_in?, price_per_1m_out? }`，`ProviderConfig` 含 `driver/quota_driver/api_format/base_url/api_key_ref/apiKey/apiKeyEnc/thinking_mapping/dynamic_models/category/models`；归一化 `normalizeProviderEntry`（`src/hub/config.ts:343-364`）**只保留 id/context_window/is_free/price_per_1m_in/out**，新增 schema 字段必须同步修改否则读回丢失。
- 默认内置 providers：`createDefaultProvidersConfig`（`config.ts:173-283`）包含 WorkBuddy CN/INTL、deepseek、openrouter_free(`dynamic_models:true`)、google_gemini、zhipu、dashscope、minimax，均带静态模型与部分单价；`providers.json` 的加载/写回都在 `config.ts`。
- 新增：`addProviderToConfigFile`（`config.ts:1047-1115`）入参 `AddProviderInput { id?, label, kind:'api'|'local', baseUrl, apiKey?, defaultModel? }`；写死 `driver:'api_agent'`、`api_format:'openai'`、`category: local ? 'local' : 'relay'`、`models:[{ id, context_window: 32768 }]`（无价格）；DPAPI 加密 key（`encryptApiKey`），原子写 `providers.json`。
- 更新：`updateProviderConfigInFile`（`config.ts:983-1045`）仅支持 `apiKey`/`baseUrl` patch；**无更新模型/价格函数、无删除 provider 函数**。
- 状态：`HubStateStore`（`stateStore.ts:950-974`）有 `addProvider`、`updateProviderConfig`、`setProviderDisabled`；state 中引用 providerId 的字段：`providerSettings`、`cooldowns`、`quotas`、`ui.pinnedSlots`、`subagentOverrides`、`disabledProviders`、`providerPriority.order`、`workbuddySources`/`workbuddy`/`deepseek` 等（`createDefaultState` 108-131）。`reloadConfigs` 1148-1160，文件监听 `watchHubConfigs`（`config.ts:1119-1161` 监听 providers.json/tiers.json/compaction.json）。
- IPC（`src/customIpc.ts:600-653`）：`hub:set-provider-disabled`、`hub:update-provider-config`、`hub:add-provider`（另 `hub:reload-config` 485）。HTTP（`src/hub/httpRoutes.ts:1429-1484`）：`POST /_hub/provider/config`、`POST /_hub/provider/add`、`POST /_hub/provider/disabled`（token 鉴权）。`scripts/hub-mcp-server.mjs` 目前未见 provider 管理工具。
- **双来源合并（必须处理）**：`getVisibleProviders`（`config.ts:826-924`）除 `providers.json` 外，还通过 `deps.loadCustomModels()` 读取 antigravity-add-model 的 `custom_models.json`（`desktop.ts:115` 注入 `proxy.ts` 的 `loadCustomModels`）。启用中的 custom models 会按 `entry.provider`（小写）或 apiUrl 域名首段聚合成伪 Provider：`id=label=providerId`、`configured=true`、`category=local|relay`、`endpoint=apiUrl`、`models=[{id: entry.name, context_window: 32768}]`（`config.ts:803-824, 870-921`）；非 local 且 `coveredIds.has(providerId)` 时跳过 custom 分组。因此 HUD 列表可能同时出现 `providers.json` 自建项与 `custom_models.json` 伪 Provider。删除时必须明确两类来源如何处理（例如只删 providers.json 自建项，或连同 custom_models.json 中该 provider 的模型条目一起删/仅隐藏；内置 provider 是否保护、删后是否可再次 +Add）。

### 3. 模型抓取现状与“很多时候不能正确抓取模型”的排查线索
- Hub 自建 provider 当前**没有任何抓取模型逻辑**，只写死单个 `defaultModel`。
- 另一个系统 antigravity-add-model（`src/customPreload.ts` 注入 Antigravity “Models & Usage”界面；`src/modelActions.ts` / `src/modelManagement.ts` / `src/modelStore.ts` / `src/proxy.ts`）已有模型发现：
  - `src/modelManagement.ts`：`checkedUrl`（58-64，仅 http/https、无内嵌凭据）；`requestJson`（66-121，GET JSON、10s 超时、2MB 上限、不跨重定向带凭据）；`modelListUrl`（138-178，规范化 `/chat/completions`、`/models` 后拼 `/v1/models` 或 `/v1beta/models`，特判 workers-ai/dashscope/fireworks/opencode/siliconflow）；`parseModels`（180-273，读 `data`/`models`/`result`/`output.models`，过滤非文本模型，解析 id/displayName/contextWindow/maxOutputTokens/supportsVision/supportsThinking）；`discoverModels`（480-610，处理 google-cloudcode、anthropic(headers `anthropic-version`+`x-api-key`)、google(`x-goog-api-key`)、OpenAI Bearer、自定义 headers 校验、分页/游标、30s/50 页预算）。
  - `src/providers.ts`：20+ 预设 provider（id/label/defaultUrl/apiFormat/keyRequired）+ `resolveApiFormat`；`src/chatContext.ts:142-184` 已请求 `https://models.dev/api.json`（5s、32MB、缓存 5min）但只用于 context window，未解析价格，也未接入 Hub。
  - `src/customPreload.ts:1997-2033` 已有 `Fetch provider models` 按钮调用 `storage:discover-models`；`customPreload.ts:210-214` 等测试见 `src/__tests__/model-management.test.ts`、`custom-model-ui.test.ts`。
- 可能导致抓取失败的原因（请审查并给出系统性修复方案）：`modelListUrl` 对带前缀/无 `/v1`/非标准路径 Base URL 推断不准确；未显式选择 apiFormat（Hub 把 api_format 写死 openai）或自动探测失败；Anthropic/Google `/models` 协议/响应格式差异；认证头与本地无 key provider（Ollama 等）；响应包装形态超出已知字段、分页 cursor/next 链接；`parseModels` 过滤过严或无上下文/价格字段；Electron 主进程侧抓取 vs 渲染进程 CORS；Hub 与 `custom_models.json` 模型列表不同步；现有 `custom_models.json` 伪 Provider 无法在 HUD 配置 api_format/prices。

### 4. 费率（价格）现状与可用来源
- `ProviderModelSpec` 已有 `price_per_1m_in / price_per_1m_out / is_free`；内置默认静态写入（`config.ts:205-278`，疑似 USD/1M tokens）；自建 provider 无单价。
- 消费链：`src/hub/costRouter.ts:716-743`（`modelPricing` 兼容 `price_per_1m_*` 与 `input_cost_per_1m`/`output_cost_per_1m`；`isModelFree`；`blendedModelCost = input + 3*output`，缺省 1/3）；`taskManager.ts:185-186, 1521-1523`；`src/hub/quota/localLedger.ts:60-62` `estimateCostUsd`；`src/hub/analytics.ts:66-118` 硬编码 DeepSeek CNY 0.2/2/3 和 `USD_TO_CNY=7.2`。`hud/types.ts:157-159` 有价格字段但 UI 未展示。
- 可抓取来源：OpenRouter API `GET https://openrouter.ai/api/v1/models` 返回模型列表+context+pricing（字符串 per-token，可换算 per 1M）；`models.dev/api.json` 公共目录（项目已在 `chatContext.ts` 使用，结构含 providers->models->limit/cost 等信息，需兼容版本变化）；其他厂商官方价格页多为 HTML（DeepSeek/智谱/DashScope/MiniMax 等），直接爬取易碎且需考虑 ToS/频率/SSRF/防凭据泄漏；`src/hub/iconResolver.ts:220+` 有现成公网 SSRF 防护（`isSafePublicHost`、HTTPS allowlist）可借鉴。
- 需求原话“最好可以在对应网站抓取费率”：请给出务实、合规、可维护的方案（官方 API/公共目录优先，受控 allowlist 抓取或手动覆盖兜底），而非无约束爬任意 URL。

## 请 Neon high 输出的方案要求

1. **总体判断与架构边界**：确认需求范围与目标模块；如何统一/兼容 Hub 自建 Provider（`providers.json`）与 `antigravity-add-model` 的 `custom_models.json` 伪 Provider；是否共享/重构 `modelManagement.ts` 的发现逻辑；是否需要同时修复 antigravity-add-model 的抓取问题。
2. **右键删除 Provider 方案**：DOM 自定义右键菜单 vs Electron native Menu（需兼容 jsdom 单测与 live patch/DOM morph）；可删对象与内置 Provider 保护策略、二次确认；后端函数/IPC/HTTP 端点（原子写+热重载+安全校验）；state 清理清单（`providerSettings`/`quota`/`cooldowns`/priority/pinnedSlots/subagentOverrides/disabledProviders` 等）；删除当前选中 Provider / 运行中任务 / `custom_models.json` 来源的处理；是否同步更新 `scripts/hub-mcp-server.mjs` / 文档。
3. **Fetch Models 方案**：共享发现模块（URL/格式规范化、OpenAI/Anthropic/Google/Ollama/自定义网关、认证头、响应解析、分页、超时/大小限制、SSRF、本地网络策略、错误提示脱敏）；对“很多时候抓不到”的根因清单与修复；Add Provider 表单和已有 Provider 的 Fetch 入口（多选模型、手动输入兜底、是否保留已有价格覆盖）；新增的 Provider 更新接口/schema；`ProviderConfig.models` 写回与 `api_format` 选择。
4. **费率抓取方案**：来源优先级与支持范围（OpenRouter API / models.dev 目录 / 受控官方页解析 / 手动录入）；数据 schema（币种、per-1M 单位、缓存价?、来源 URL、更新时间、手动覆盖优先）；`normalizeProviderEntry` 兼容；HUD 展示位置与刷新交互；与 `costRouter`/`localLedger`/`analytics` 的衔接；合规/安全/失效降级策略。
5. **分阶段落地与验收**：按低风险顺序拆分（先纯后端+共享模块+单测，再 IPC/HTTP，再接 UI，再做费率源/展示）；每阶段文件清单、Vitest/tsc 验收命令、无需碰 `telemetry.ts` 的隔离策略或最小修复建议、回滚方案与明确不做事项；如何协调当前脏工作区。
6. **需用户拍板的决策点**（如有：内置 provider 是否可删、费率抓取来源与合规边界、是否同时改动 antigravity-add-model UI 等）。

输出格式提醒：verdict + advice_for_ag + issues；请确保每条 `message <= 200` 字符、`suggestion <= 850` 字符、总 issue 数 <= 48（避免校验失败）；可将完整方案写入工作区 `plan-provider.md`。
