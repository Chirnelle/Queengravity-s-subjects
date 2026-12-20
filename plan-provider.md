# Provider 管理增强方案（Neon high 定稿）

> 本文件由主 Agent 记录 Neon high 方案，**用户确认前尚未开始任何实施、未改动任何业务代码**；前序 Plan A（`plan.md`）仍保持待确认状态。

- 日期：2026-12-19
- 来源：Neon high（gemini-advisor），task `task_5415ce01c0e944f3bbc3`，generation `25`，snapshot `3a874a949ef4b45e54316ebb9a393955d8e25664673b819c778f05f20594fdaf`
- 裁决：`WARN`；user_confirmed: `True`；review_state: `READY`
- 摘要（summary_one_line）：Provider管理增强分4阶段落地：共享模型发现+DOM右键删除+分层费率目录，规避SSRF与脏改动
- 约定：本文件所载方案为主 Agent 与 Neon high 后续实施、验收与汇报的唯一基线，双方均不得偏离。

## 一、Neon 总体裁决与建议（advice_for_ag 原文）

```text
verdict: WARN（已核验 NEON_CONSULT_PROVIDER.md 与 modelManagement.ts / config.ts / stateStore.ts / iconResolver.ts / chatContext.ts / overviewPanel.ts / costRouter.ts；方案可行，但涉及 providers.json 与 custom_models.json 双来源边界、SSRF/凭据安全、normalizeProviderEntry 字段裁剪及 159 项脏改动与 telemetry.ts 编译错，须先由用户拍板 6 项决策并按 4 阶段隔离落地）

## 核心架构结论
1. **双来源显式建模**：在 `VisibleProviderSummary` 增加 `source: 'builtin' | 'custom_config' | 'custom_models'` 与 `deletable: boolean`。仅 `custom_config`（用户在 `providers.json` 自建）允许硬删；内置 Provider 默认保护（右键仅禁用/重置）；`custom_models` 伪 Provider 默认仅支持在 Hub 禁用或提升为自建，避免误删 Antigravity 主界面自定义模型。
2. **共享模型发现引擎**：抽取无状态 `src/shared/modelDiscovery.ts` 供 Hub 与 `src/modelManagement.ts` 复用，系统性修复 8 大抓取失败根因（Hub 写死 openai、URL 推断缺回退、缺 Ollama `/api/tags`、缺 Anthropic/Google 分页、2MB 响应截断、301/302 未跟同源跳转、解析未提 pricing、无凭据隔离），同时向后兼容 `antigravity-add-model` 现有测试。
3. **DOM 自定义右键菜单**：在 HUD 内实现独立层 `.agy-hub-context-menu`（不用 Electron 原生 Menu），兼容 jsdom 测试与 live-delta DOM morph，配内联二次确认与运行中任务检查。
4. **分层费率抓取（反脆弱/合规）**：`手动覆盖 > Provider API 自带 pricing（如 OpenRouter） > models.dev 公共目录（24h 磁盘缓存、无凭据） > 受控官网 Allowlist（可选二期）`。`ProviderModelSpec` 保持 `price_per_1m_in/out` 为规范 USD/1M，并同步更新 `normalizeProviderEntry` 防落盘丢失。

## 4 阶段低风险路线（详见 issues 18 条，可整理写入 plan-provider.md）
- **Phase 1**：纯新增 `src/shared/modelDiscovery.ts` + `src/hub/pricingCatalog.ts` + 单测（零改旧文件，100% 避开脏改动与 `telemetry.ts`）。
- **Phase 2**：扩展 `config.ts`/`stateStore.ts`/`types.ts` + `modelManagement.ts` 复用共享引擎 + 生命周期单测。
- **Phase 3**：接入 `customIpc.ts`/`httpRoutes.ts`（删除/发现/刷费率）与鉴权安全测试（不向 MCP 暴露删除）。
- **Phase 4**：先确保 `telemetry.ts` 编译通过，再落 HUD 右键菜单/Add+Card Fetch UI/费率展示与 `deploy.mjs` 白名单。
```

## 二、完整方案细则（Neon issues 原文，共 18 条）

### 1.1 总体边界：providers.json 与 custom_models.json 双来源统一建模

核实 `src/hub/config.ts:826-924`，`getVisibleProviders` 合并了两类来源，删除/编辑前必须在投影层显式区分，禁止靠猜：
1) 在 `VisibleProviderSummary` 新增 `source: 'builtin' | 'custom_config' | 'custom_models'` 与 `deletable: boolean`（`custom_config` 为 `true`，其余默认 `false`）。
2) `providers.json` 内建项集合 `BUILTIN_PROVIDER_IDS`（workbuddy-cn/intl、deepseek、openrouter_free、google_gemini、zhipu、dashscope、minimax）受保护；用户通过 `+ Add Provider` 新增项记 `userAdded: true`（并兼容旧已添加的非内建 ID）。
3) `custom_models.json` 聚合出的伪 Provider 保持 `source: 'custom_models'`，在 Hub 中默认只读（可禁用或一键“导入/提升为 Hub 自建 Provider”以配置 api_format 与费率），不静默删除 Antigravity 主界面里的自定义模型。

### 1.2 共享发现模块：统一修复 Hub 与 antigravity-add-model 抓取

核实 `src/modelManagement.ts` 已有 `checkedUrl/requestJson/modelListUrl/parseModels/discoverModels`，但强耦合了 `ModelStore`/`googleAccounts` 且 Hub 无法复用。
推荐方案：
1) 新建纯无状态模块 `src/shared/modelDiscovery.ts`（仅依赖 Node 内置 `http/https/dns/url`，零 Electron/Store 依赖）。
2) `src/hub/` 直接调用它实现 `discoverProviderModels`；`src/modelManagement.ts` 保留全部对外签名作薄包装，将非 `google-cloudcode` 的 URL 规范化、分页、解析委托给共享模块。
3) 收益：一次修复“很多时候抓不到模型”的共性缺陷，Hub 与 `antigravity-add-model` 双端同步受益，且不改动 `customPreload.ts` UI 结构、保持现有 `model-management.test.ts` 全绿。

### 2.1 右键删除 UI：DOM 自定义右键菜单（兼容 jsdom 与 live-delta）

**结论：使用 HUD 内置 DOM 自定义右键菜单（`.agy-hub-context-menu`），不使用 Electron 原生 `Menu.popup()`。**
理由：1) 无需新增 preload/主进程弹窗 IPC；2) 100% 兼容 `jsdom` 单测；3) 与 HUD 暗色玻璃样式及键盘可达性（`Escape`/点外部/滚轮关闭）一致。
防 DOM morph 冲突设计：
- 在 `overviewPanel.ts` 的 `.agy-hub-prov-row` 上增加 `data-agy-hub-provider-id`、`data-agy-hub-source`、`data-agy-hub-deletable`。
- 在 `floatingHub.ts` 根容器绑定委托监听 `contextmenu`（`e.preventDefault()`），菜单挂载在独立节点 `.agy-hub-menu-layer`（置于 `.agy-hub-prov-list` 外部，被 live-delta patch 与 `patchMountedDock` 显式跳过），按视口边界 clamp 定位（复用 REQ-016 `hudClamp`），确保实时刷新不冲掉已打开的菜单。

### 2.2 右键菜单分源能力、内置保护与二次确认交互

按 `source` 动态渲染菜单项：
- `custom_config`（自建）：`Fetch Models`、`Refresh Pricing`、`Disable/Enable`、分隔线、`Delete Provider...`（红色危险态）。
- `builtin`（内置）：API 型显示 `Fetch Models`、`Refresh Pricing`、`Disable/Enable`、`Reset to Default`；CLI 型（WorkBuddy）仅显示 `Disable/Enable`，**严禁硬删**（避免 `tiers.json` 默认槽位悬空）。
- `custom_models`（伪 Provider）：`Disable in Hub`、`Promote to Hub Provider`（将其复制到 `providers.json` 以便抓模型和费率），提示可在 Models & Usage 管理原模型。
二次确认：禁止调用阻塞型 `window.confirm`（Electron 无边框浮层与 jsdom 不稳）；在菜单或面板顶部内联展开确认条，显示 Provider 名称/ID、若存在运行中任务则提示警告，提供 `Confirm Delete` / `Cancel`。

### 2.3 删除后端 API：config / stateStore / IPC / HTTP 与 MCP 边界

1) `src/hub/config.ts` 新增 `deleteProviderFromConfigFile(hubDir, providerId, opts?)`：校验 `providerId` 合法且非空；归一化 workbuddy 别名并拒绝删除内置项（抛 `HubConfigError('builtin_provider_protected', ..., 403)`）；不存在抛 `404 provider_not_found`；过滤后经 `writeJsonAtomic` 原子写回 `providers.json`。
2) `src/hub/stateStore.ts` 新增 `deleteProvider(providerId)`：调用文件删除 → 执行完整 state 清理 → `this.reloadConfigs()` → 发射 `schema_dirty` 与快照更新。
3) `src/customIpc.ts` & `src/hud/types.ts` 新增 `hub:delete-provider`；`src/hub/httpRoutes.ts` 新增 `POST /_hub/provider/delete`（沿用本地 token 鉴权与 `/add`、`/config` 一致）。
4) **MCP 安全边界**：`scripts/hub-mcp-server.mjs` **不暴露** `delete_provider` 工具，防止 LLM 子代理误删配置；仅靠现有 SSE `schema_dirty` 自动同步路由状态。

### 2.4 删除后的完整 State 清理清单与运行时边界处理

在 `HubStateStore.commit` 内原子清理所有引用 `providerId` 的脏状态：
1) `delete state.providerSettings[id]`、`delete state.quotas[id]`；
2) `state.cooldowns`：删除键 `id` 及所有 `${id}:*` 复合模型键；
3) `state.ui.pinnedSlots`、`state.disabledProviders`、`state.providerPriority.order`：过滤掉 `id`；
4) `state.subagentOverrides` / `state.subagentDefaults`：若目标指向 `id` 或 `${id}:*`，重置为 `inherit` 并在返回体附 `clearedOverrides[]` 提示；
5) `state.routing.lockedTarget`：若匹配 `id` 或 `${id}:*`，自动解锁（`lockedTarget = null`、`allowAgentPickEngine = true`）。
运行时边界：删除前检查 `taskManager` 是否有该 provider 的运行中任务，若有且 `!force` 返回 `409 provider_has_running_tasks`；`force: true` 时先标记中止或允许在途任务用快照收尾同时禁止新派发。HUD 若当前选中被删项，立刻切回 `overview`；后续可再次用同名/同 ID `+ Add`。

### 3.1 “很多时候抓不到模型”的 8 大根因核实清单

对照 `src/modelManagement.ts:66-273,480-610` 与 `src/hub/config.ts:1098` 核实根因如下：
1) Hub `addProviderToConfigFile` 写死 `api_format: 'openai'`，Anthropic/Google/Ollama 自建项全错。
2) `modelListUrl` 仅靠正则判 `/v\d+/`，对带自定义前缀/无 `/v1` 网关易拼错且无候选路径回退。
3) 未支持 Ollama 原生 `/api/tags` 及响应结构 `{ models: [{ name, model }] }`（`parseModels` 只认 `item.id`）。
4) `discoverModels` 漏了 Anthropic（`has_more`+`after_id`）与 Google（`nextPageToken`）分页。
5) `requestJson` 响应硬限 `2 MB`，大型聚合站（OpenRouter/One-API）模型表易超限直接报错。
6) 301/302/308 规范化跳转（如补斜杠）未做同源跟随，直接报错失败。
7) 响应包装形态不足（缺 `data.data`/`items`）且无 key 本地服务误发空 Bearer 头。
8) Hub 根本无 `fetch-models` 接口，且丢弃了响应自带的 `pricing` 字段。

### 3.2 共享发现引擎接口与多协议/回退探测设计

新建 `src/shared/modelDiscovery.ts`，核心契约：
- 入参 `DiscoverModelsInput`: `{ baseUrl, apiFormat: 'openai'|'anthropic'|'google'|'ollama'|'auto', apiKey?, providerHint?, kind?: 'api'|'local', customHeaders?, timeoutMs?: 12000, maxBytes?: 8*1024*1024 }`（将 2MB 上限提至 8MB，页数/时间预算维持 50 页/30s）。
- 返回 `DiscoverModelsResult`: `{ ok, models: DiscoveredModelSpec[], resolvedFormat, resolvedUrl, hasPricing, warnings, error?: { code, message, status? } }`。
- 候选 URL 有界回退（最多 3 次；遇 `401/403` 立刻中止不刷接口）：
  - `openai`：`stripSuffix(base)+'/models'`（若已有版本段）→ `base+'/v1/models'` → `base+'/models'`；
  - `ollama`：`origin+'/api/tags'` → `origin+'/v1/models'`；
  - `anthropic`：`base+'/v1/models'`（带 `anthropic-version: 2023-06-01` + `x-api-key`，支持 `after_id`）；
  - `google`：`base+'/v1beta/models'`（`x-goog-api-key`，支持 `nextPageToken`）；
  - `auto`：按端口/域名启发式猜测并在 404 时回退。
- 解析增强：兼容 `item.id || item.name || item.model`，自动提取 OpenRouter/One-API 的 `pricing`。

### 3.3 Fetch Models 安全策略：SSRF、重定向、本地网络与脱敏

1) **分类型网络护栏**：
   - `kind === 'api'`：默认仅放行 `https:`（仅 loopback 代理允许 `http:`）；复用 `src/hub/iconResolver.ts:isSafePublicHost` 并做 DNS 解析后 IP 校验，坚决拦截 `169.254.169.254`（云元数据）、`127.0.0.0/8`、`::1`、私网 IP 重绑定。
   - `kind === 'local'`：默认允许 loopback（`127.0.0.1`/`localhost`/`::1`）`http:`；若用户填局域网私网 IP（如 `192.168.x.x`），需受显式开关控制且禁止访问 `169.254.169.254`。
2) **安全重定向**：最多跟随 2 次 **同源（same-origin）** `301/302/307/308`；跨源重定向一律拒绝且绝不转发 `Authorization`/`x-api-key`/`x-goog-api-key`。
3) **凭据零回传**：对已保存 Provider 执行 Fetch Models 时前端只传 `providerId`（不传明文 key），主进程内部经 `resolveProviderApiKey` 解密 `apiKeyEnc`；所有错误文本经 secret 脱敏后才返回渲染进程。

### 3.4 Fetch Models UI 入口与写回 ProviderConfig.models API

1) **Add Provider 表单（`overviewPanel.ts`）**：
   - 增加 `API Format` 下拉（`Auto / OpenAI / Anthropic / Google / Ollama`）；
   - 在 `Default Model` 旁加 `Fetch Models` 按钮与状态区；抓取成功后展示可搜索的多选模型列表（勾选要写入的模型并高亮首项作默认，附带 context 与价格标签）；404/405 或抓不到时保留手动输入兜底不阻断添加。
   - 扩展 `AddProviderInput` 支持 `apiFormat?` 与 `models?: ProviderModelSpec[]`（非空时覆盖单默认模型）。
2) **已有 Provider 卡片（`providerCards.ts`）**：
   - 在 `renderProviderHeader`（及右键菜单）提供 `Fetch Models` 按钮；
   - 扩展 `UpdateProviderConfigInput` 与 `updateProviderConfigInFile` 支持 `apiFormat?`、`models?`、`mergeMode?: 'replace' | 'merge_preserve_manual'`；默认采用 `merge_preserve_manual`，保留已有模型的手动费率覆盖与当前 `selectedModel`。
3) 新增通道：`hub:discover-provider-models` / `POST /_hub/provider/discover-models`。

### 4.1 费率抓取分层架构：官方 API + models.dev + 受控 Allowlist + 手动

针对“最好可以在对应网站抓取费率”，采用 4 层优先级且反脆弱的合规方案（高优先级覆盖低优先级）：
- **L0 手动覆盖 (`price_source: 'manual'`)**：用户在 HUD 手填单价，最高优先，自动刷新绝不覆盖，可一键清除恢复自动。
- **L1 Provider 结构化 API (`price_source: 'provider_api'`)**：Fetch Models 时顺带解析响应自带价格（如 OpenRouter `/api/v1/models` 的 `pricing.prompt/completion/input_cache_read` 字符串 × `1e6` 换算 USD/1M，及兼容网关），零额外请求、最准。
- **L2 公共结构化目录 `models.dev/api.json` (`price_source: 'models_dev'`)**：复用并升级 `src/chatContext.ts` 已有机制（固定公网 URL、无凭据），按 `providerHint + normalizedModelId` 匹配 `cost.input/output/cache_read` 与 `limit.context`，覆盖 OpenAI/Anthropic/Google/DeepSeek/Qwen/GLM/MiniMax 等绝大多数厂商。
- **L3 受控官网 Allowlist（二期可选 `official_web`）**：仅对硬编码 HTTPS 域名白名单提供结构化解析器，绝不爬取任意用户输入 URL。

### 4.2 费率 Schema 扩展、币种换算与 normalizeProviderEntry 同步

1) **向后兼容 Schema（`src/hub/types.ts` & `src/hud/types.ts`）**：
   - 保持 `price_per_1m_in?: number`、`price_per_1m_out?: number`、`is_free?: boolean` 始终表示**规范化 USD / 1M tokens**，确保既有 `costRouter.ts` 与 `localLedger.ts` 零破坏。
   - 新增可选元字段：`price_per_1m_cache_read?: number`、`price_currency?: 'USD' | 'CNY'`、`price_raw_in?: number`、`price_raw_out?: number`、`price_source?: 'manual' | 'provider_api' | 'models_dev' | 'official_web' | 'builtin'`、`price_source_url?: string`、`price_updated_at?: string`。
2) **必改归一化（`src/hub/config.ts:343-364`）**：`normalizeProviderEntry` 当前会静默丢弃未知字段，必须同步放行并校验上述字段（非负有限数、合法枚举、仅 http/https URL）。
3) **币种换算**：抽公共常量 `DEFAULT_USD_TO_CNY = 7.2`（与 `analytics.ts` 共用），CNY 价格入库时同步算出规范 USD 供路由比价，保留 `price_currency + price_raw_*` 供 UI 准确展示。

### 4.3 费率消费链衔接（costRouter / localLedger / analytics）与 HUD 展示

1) **消费链衔接**：
   - `src/hub/costRouter.ts`：直接消费规范化 `price_per_1m_in/out`（USD）与 `is_free`，自建 Provider 自动获得真实成本排序而非缺省 `1/3` 估算。
   - `src/hub/quota/localLedger.ts`：`estimateCostUsd` 直接读 `ProviderModelSpec.price_per_1m_in/out`，自建 Provider 用量记账立即可用。
   - `src/hub/analytics.ts`：优先读模型自身 `price_per_1m_*`（含 `price_per_1m_cache_read`），仅在缺失时回退静态 DeepSeek 兜底价，消除硬编码漂移。
2) **HUD 展示与刷新（`providerCards.ts`）**：
   - 模型下拉 `renderModelSelect` 紧凑追加费率标签，如 `gpt-4.1 ($2/$8)` / `(free)` / `(no price)`；
   - 卡片信息区展示当前模型输入/输出/缓存单价、来源徽标（`API`/`models.dev`/`Manual`）与更新时间，提供 `Refresh Pricing` 与内联 `Edit Price` 手动覆盖入口。

### 4.4 费率抓取合规、缓存、SSRF 与失效降级边界

1) **零凭据泄漏**：请求 `models.dev/api.json` 或受控官网白名单时严禁附带任何用户 `apiKey`、`customHeaders` 或 Electron cookies；仅发最小化 `Accept` + `If-None-Match`（ETag）。
2) **SSRF 与体量上限**：仅允许 `https:` + `isSafePublicHost` + `redirect: 'manual'`；`models.dev` 设 8s 超时 + 16MB 流式上限（对齐 `chatContext.ts` 保护）；可选官网页设 1MB 上限与单域名 24h 冷却，防止触发高频风控/违反 ToS。
3) **磁盘缓存与原子写**：新增 `src/hub/pricingCatalog.ts`，内存缓存 5min + 磁盘缓存 `<hubDir>/pricing-cache.json`（TTL 24h，复用 `writeJsonAtomic`），离线时直接命中本地缓存。
4) **降级无阻塞**：任何费率抓取失败（断网/超时/结构变更）绝不阻断 `Add Provider`、`Fetch Models` 或任务派发，保留旧价或回退默认估算，仅在 UI 展示非阻塞 `pricing stale` 提示。

### 5.1 分阶段实施计划：Phase 1–2（纯模块 + 配置/状态，零碰脏文件）

按最低风险顺序拆 4 阶段，先彻底避开当前 159 项脏改动与 `src/hub/telemetry.ts` 编译错：
- **Phase 1（纯共享引擎与单测，纯新增零改旧文件）**：
  - 新增：`src/shared/modelDiscovery.ts`、`src/hub/pricingCatalog.ts`、`src/__tests__/model-discovery-shared.test.ts`、`src/__tests__/pricing-catalog.test.ts`。
  - 验收：`npx vitest run src/__tests__/model-discovery-shared.test.ts src/__tests__/pricing-catalog.test.ts` 100% 绿（覆盖 OpenAI/Anthropic/Google/Ollama/OpenRouter 价格/分页/SSRF/8MB 限流/models.dev 缓存与脱敏）。
- **Phase 2（Config/StateStore/ModelManagement 集成）**：
  - 修改：`src/hub/types.ts`、`src/hub/config.ts`（`deleteProviderFromConfigFile`、`normalizeProviderEntry`、扩展 `add/update`、`getVisibleProviders` 标 `source/deletable`）、`src/hub/stateStore.ts`（`deleteProvider` 清理清单）、`src/modelManagement.ts`（薄包装复用共享引擎）。
  - 验收：新增 `src/__tests__/hub-provider-lifecycle.test.ts`，连同 `model-management.test.ts`、`hub-v33-stage1.test.ts` 全绿。

### 5.2 分阶段实施计划：Phase 3–4（IPC/HTTP → HUD UI/费率展示）与编译协调

- **Phase 3（IPC / HTTP 端点与安全单测）**：
  - 修改：`src/customIpc.ts`、`src/hub/httpRoutes.ts`、`src/hud/types.ts`（新增 `hub:delete-provider`、`hub:discover-provider-models`、`hub:refresh-provider-pricing` 及对应 `/_hub/provider/*` 路由）。
  - 验收：新增 `src/__tests__/provider-manage-http-ipc.test.ts` + 回归 `ipc-compatibility.test.ts`（覆盖内置保护 403、运行中任务 409、SSRF 拦截、脱敏）。
- **Phase 4（HUD 右键菜单 + Fetch UI + 费率展示 + 构建白名单）**：
  - **前置门禁**：先单独修复 `src/hub/telemetry.ts` 的 `prevTotal` 编译错（或等用户收尾），严禁覆盖 `providerCards.ts`/`deepseekMonitor.ts` 中未提交的 DeepSeek effort 改动。
  - 修改：`src/hud/overviewPanel.ts`、`src/hud/providerCards.ts`、`src/hud/floatingHub.ts`、`src/hud/styles.ts`、`src/hub/analytics.ts`、`scripts/deploy.mjs`（登记 `shared/modelDiscovery.js`、`hub/pricingCatalog.js`）。
  - 验收：新增 `src/__tests__/hud-provider-management.test.ts` + 回归 `hud-live-refresh`/`hud-bundle`/`hud-v33-stage3` + `npm run build` 全绿。

### 5.3 回滚策略与明确不做清单（防范围蔓延）

- **回滚策略**：
  - Phase 1 纯新增文件，删除即 100% 无痕回滚；
  - Phase 2–4 所有新增字段均为可选（`source?`、`apiFormat?`、`price_source?`），既有 `providers.json` 与 `hub:add-provider` / `hub:update-provider-config` 旧调用参数 100% 向前兼容，任一阶段可独立撤回而不损坏已有用户配置。
- **明确不做事项**：
  1) 不实现任意用户 URL 的通用 HTML 网页爬虫（防 SSRF/反爬/脆弱维护）；
  2) 不向 `scripts/hub-mcp-server.mjs` 暴露删除/修改 Provider 的 MCP 工具；
  3) 不重写 `antigravity-add-model`（`customPreload.ts`）的前端 UI（仅底层共享修复其抓取引擎）；
  4) 未经用户明确批准，不执行 `git commit`、`push`、`deploy`、`reset`，不动 `plan.md` 与其他脏改动。

### 6. 需用户拍板的 6 项关键决策点

实施前请用户确认以下 6 项：
1) **内置非 CLI Provider（deepseek/zhipu/dashscope/minimax/google_gemini/openrouter_free）是否允许右键硬删**？推荐：仅允许右键禁用/重置，保护内置 ID 不被误删（WorkBuddy CLI 绝对禁删）。
2) **`custom_models.json` 聚合的伪 Provider 右键行为**：推荐仅提供「在 Hub 禁用」或「转为 Hub 自建」，不直接删 `custom_models.json`（防误删 Antigravity 主界面模型），是否同意？
3) **费率抓取首期范围**：推荐首期落「手动覆盖 + Provider API 自带 pricing（如 OpenRouter）+ `models.dev` 公共目录」，受控官网 HTML 解析按需二期加，是否同意？
4) **本地 Provider 局域网 IP**：`kind='local'` 抓取模型是否允许局域网私网 IP（如 `192.168.x.x` 上的 Ollama/vLLM），还是默认仅放行 loopback？
5) **HUD 价格币种展示**：路由统一按 USD 折算；HUD 默认按原币种（USD/CNY）展示，还是统一换算单一币种？
6) **排期优先级**：与 Plan A（`plan.md`）及 `telemetry.ts` 编译修复的先后顺序？

### 用户确认决策（2026-12-19）

用户已逐项确认上述 6 项决策，作为实施约束：
1) **同意**：内置非 CLI Provider（deepseek/zhipu/dashscope/minimax/google_gemini/openrouter_free）不允许硬删，仅允许禁用/重置；保护内置 ID 不被误删，WorkBuddy CLI 绝对禁删。
2) **同意**：`custom_models.json` 聚合伪 Provider 不直接删除 `custom_models.json`；仅提供「在 Hub 禁用」或「转为 Hub 自建」（promote/import）。
3) **同意**：费率抓取首期落「手动覆盖 + Provider API 自带 pricing（如 OpenRouter）+ `models.dev` 公共目录」；受控官网 allowlist HTML 解析按需二期实现。
4) **允许**：`kind='local'` 抓取模型允许访问局域网私网 IP（如 `192.168.x.x` 上的 Ollama/vLLM）；其余公网请求仍保持 SSRF 防护。
5) **按对应官网默认币种**：HUD/费率展示使用对应官网默认币种；内部路由与成本换算统一 USD per 1M。
6) **排在它之前**：Provider 管理增强排在 Plan A（`plan.md`）/ `telemetry.ts` 修复之前；其中 Phase 4 开始前先修复 `src/hub/telemetry.ts` 的 `prevTotal` 编译错，再做 HUD 工作。Plan A 保持待办。
