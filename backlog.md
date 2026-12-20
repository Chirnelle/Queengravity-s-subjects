# 待办记录（本地草稿，不提交、不打包）

## 1. Plan A：低 token 多代理调度器（待用户确认，未开始）
- 方案已通过 Neon high 咨询生成，完整记录见 `plan.md`（verdict: WARN）。
- 状态：用户要求先记下来；Step 1 尚未启动，6 项决策待确认（见 `plan.md` §7.1–7.2）。
- 原则：未获用户明确批准前，不改动任何业务代码。

## 2. Provider 管理增强（REQ-017，2026-12-19 用户已确认，待实施）
用户原话：
> 这个先记下来，我发现一件事，已经添加的provider不能删除，应该可以在列表里右键删除。另外很多时候不能正确抓取模型，自己添加的provider应该有fetch models的选项，最好可以在对应网站抓取费率。问neon怎么实现

用户确认（2026-12-19）：
1. 内置非 CLI Provider 禁硬删，仅禁用/重置；WorkBuddy CLI 绝对禁删。
2. `custom_models.json` 伪 Provider 不删源，仅 Hub 禁用或转为 Hub 自建。
3. 费率首期：手动覆盖 + Provider API pricing + `models.dev`；受控官网 allowlist 二期按需。
4. `kind='local'` 抓取模型允许局域网私网 IP（如 192.168.x.x）。
5. HUD 价格按对应官网默认币种展示；内部路由/成本统一 USD per 1M。
6. Provider 增强排在 Plan A（`plan.md`）之前；Phase 4 前先修 `src/hub/telemetry.ts` 编译错。

当前状态：Neon high 方案已取得并保存到 `plan-provider.md`（verdict: WARN，18 条方案细则，6 项决策已确认并补记）；`REQUIREMENTS.md` 登记 REQ-017（进行中）。Plan A 保持待办。

## 3. Trae / Qoder 作为 Providers（REQ-018，2026-12-19 用户新增）
用户原话：
> 还有一件事·，我看到你把Trae / Qoder坐进了subagent hub界面，但我本意是把他们和workbuddy一样作为providers，这个计入requirements

要求：Trae / Qoder 应与 WorkBuddy 一样作为 providers 接入/展示（列表、卡片、管理入口），不应作为 subagent hub 界面条目；已计入 `REQUIREMENTS.md` REQ-018，待与 REQ-017 Phase 4 一并实施。

## 4. WorkBuddy 稳定性排查（REQ-019，2026-12-19 用户新增）
用户原话：
> 再试试。可见workbuddy依然经常断开非常不可靠，需要排查，这个计入requirements。

观测：2026-12-19 16:19 通过 subagent-hub 重试 Phase 1 派发仍为 HTTP 500 `CLI_FAILED`（8 个 WorkBuddy CN/INTL 候选全失败）；上次重试为 HTTP 422 `NO_CANDIDATES`（全部 cooldown）。初查日志（`hub/profiles/wb-cn|wb-intl/.codebuddy/logs/2026-12-19`）：真实错误均为 HTTP 429 额度用尽（CN 额度已用尽 / INTL Credits exhausted），CLI 退出码 0 且错误帧未带入具体消息，Hub 泛化为 `CLI reported an error` 并把全部候选逐个 cooldown。待排查真正断连症状、429 分类提示、冷却/回退与多 provider 受控回退；已计入 REQ-019（进行中）。补充免费额度排查（16:22）：有 `free_first` 自动免费链及 CN `hy4flash-free` 实际可用（16:21 任务跑 12 轮 cost=0，后因 Max turns 失败被误泛化/冷却）；但当前路由为 `cheap_workhorse`，未优先真正免费模型；Deepseek-V4.1-Flash 标 free_now 实际 429、INTL Hy4 flash 映射 hy3 付费 429；`freeQuota` 状态 unavailable。

## 5. 胶囊默认展示数据可在 Subagent Hub 切换（REQ-020，2026-12-19 用户新增）
用户原话：
> 另外胶囊中默认展示的数据应该可以在subagenthub中切换，这个也计入requirements

要求：在 Subagent Hub 中提供胶囊默认展示指标的选择/切换入口并持久化；已计入 REQ-020（待处理）。

## 6. Agent Auto 不应禁止免费模型（REQ-021，2026-12-19 用户新增）
用户原话：
> 立即切freefirst。并且agent auto模式不应该禁止用免费，而是agent自己选择或者优先用免费的和排序更高的，这个也计入requirements

要求：Agent Auto 应由 agent 自行选择，或优先使用免费的与排序更高的模型/引擎，不禁止免费模型；已计入 REQ-021（待处理）。Hub 路由已按用户要求锁定为 Free First（`allowAgentPickEngine:false, lockedTarget:"free_first"`）；验证 `workbuddy-cn:Hy4 flash` 走 CLI `hy4flash-free` 可用（0 credits），但单次 CLI 调用有 `Max turns (12)` 上限，大任务需要拆小或续接 session。REQ-017 Phase 1 已完成（`src/shared/modelDiscovery.ts`、`src/hub/pricingCatalog.ts` + 77 项测试通过）。Phase 2 核心代码已完成：`types.ts`/`config.ts`（ProviderSource/PriceSource、内置保护、`deleteProviderFromConfigFile`、models/pricing）、`stateStore.ts`（`cleanupProviderState`/`deleteProvider`）、`modelManagement.ts`（复用共享发现引擎，95/95 通过）；`tsc` 仅剩既有 `telemetry.ts` 错误。
