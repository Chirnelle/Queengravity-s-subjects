# NEON_CONSULT_P2 — 请 neon (high) 给方案（Carbon 级，动手前先定方案）

## 目标
1. 修好 WorkBuddy 手动/自动签到（国内版 workbuddy-cn、国际版 workbuddy-intl），参考 https://github.com/NextAgentX/qoder-trae-workbuddy-switch （Rust/Tauri，本地已克隆于 `scratch/ref-switch`，签到模块见 `crates/buddy-switch-core/src/modules/{trae,qoder}/checkin.rs`，WorkBuddy 部分需 grep workbuddy|codebuddy）。
2. 借鉴其思路，把 Trae(trae work) 与 Qoder 作为与 WorkBuddy 类似的额度来源/subagent 来源接入本项目（余额、签到、路由）。
3. REQ-012：subagent 路由经常被锁死在 workbuddy 国际版/国内版，无法切换（见 REQUIREMENTS.md）。

## 本项目现状（TypeScript，Electron 插件）
- 签到相关：`src/hub/quota/oauthCredits.ts`、`src/hub/workbuddyFreeQuota.ts`、`src/hub/workbuddyAuthService.ts`、`src/hub/httpRoutes.ts`、`src/customIpc.ts`、HUD：`src/hud/{floatingHub,providerCards}.ts`。
- 锁定相关：`routing.lockedTarget`（`src/customIpc.ts:485` 写入，`src/hub/httpRoutes.ts:1370` 接口，`src/hub/routingPlan.ts:552-870` 归一化，`src/hub/policyGuard.ts:66` 拒绝非 CLI 引擎）。
- 现象：签到手动/自动均失败；锁定到 workbuddy-intl/cn 后无法切到其他 subagent 源。

## 需要 neon 回答
1. WorkBuddy 国内/国际签到应走的端点、鉴权（token 来源与刷新）、请求头/区域头、已签判定；我们当前实现最可能的失败点。参考库的哪些实现应原样借用，哪些因合规/风控不应照搬。
2. 自动签到的调度设计（触发时机、幂等、失败退避、多账号/多 profile、与 HUD 状态同步）。
3. Trae / Qoder 接入的最小可行架构：复用现有 provider/quota/driver 抽象还是新增 source 类型；token 来源（本机客户端存储）与安全边界（DPAPI、不落盘明文）；是否需要网关/协议转换，还是仅做额度+签到展示+CLI/路由。
4. REQ-012 锁定问题的根因假设排序与最小修复（HUD 与 MCP 路由、持久化 state 回写、cn/intl 归一化、cooldown）。
5. 分期计划（P0 签到修复 → P1 解锁修复 → P2 Trae → P3 Qoder）、每期验收标准与风险。

## 约束
- 不得包含个人信息/本机运行数据；功能性标识 `antigravity-add-model`（状态目录/UA）保持不变。
- 改动需经 Hub 子代理执行，主 agent 负责验收；2 轮熔断。
