# REQ-036 设计方案：AI 批量管理供应商分组与免费额度并发压榨引擎

> **状态**：待用户过目审批（**未获批准前不写任何业务代码**）  
> **设计原则**：零重轮子（直接复用 `src/hub/freeProviderCatalog.ts`、`src/hub/orchestrator/workerPool.ts`、`src/hub/routingPlan.ts`、`src/hub/taskManager.ts`），严守账号安全、单源并发上限与 REQ-007 零空闲唤醒红线。

---

## 1. 核心目标

解决“几十个免费供应商人工维护成本过高”的问题：
1. **可视化分组**：用户可在 Subject Harness 中勾选多个供应商加入一个命名组（如 `free-pool`、`fast-research`、`backup-coding`）。
2. **AI 自主巡检与重连**：由受控 Agent / 调度引擎按需（非空闲空转）批量探测组内供应商连通性、识别 401/429/网络超时，对可恢复故障自动退避重连，对失效凭据标红提醒。
3. **按余额/配额最优并发压榨**：将适合的简单/可并行任务（只读扫描、摘要、测试生成、文档整理、单文件小改）按剩余额度与冷却态自动并发分发给组内空闲供应商，榨干各家免费额度，同时保护单源不触发风控封号。

---

## 2. 数据模型与状态持久化（增量扩展 `HubState`）

在 `src/hub/types.ts` 与 `src/hub/stateStore.ts` 新增可选字段 `providerGroups`（完全向后兼容）：

```ts
export interface ProviderGroupConfig {
  id: string;                        // 如 'free-pool'
  name: string;                      // 展示名
  providerIds: string[];             // 组成员（仅存 ID，绝不存明文 Key）
  enabled: boolean;
  /** 仅允许承接哪类任务，防止把高风险核心架构写任务派给弱免费模型 */
  taskScope: 'simple_only' | 'readonly_and_simple' | 'all_non_critical';
  /** 单供应商并发上限（默认 1~2，防触发免费 API 风控封号） */
  maxConcurrencyPerProvider: number;
  /** 组级总并发上限（默认 4） */
  maxGroupConcurrency: number;
  /** 是否允许 Agent 自动跳过冷却源并按剩余额度加权轮询 */
  autoBalance: boolean;
  /** 自动重连退避（秒）：默认 [30, 120, 600]，连续失败 >=3 次移入 paused 等人工介入 */
  reconnectBackoffSec: number[];
  updatedAt: number;
}
```

---

## 3. 架构复用与防冲突边界（不造第二套调度器）

1. **复用 `freeProviderCatalog.ts`**：负责组内元数据、安全摘要（脱敏，绝不向 Agent 暴露明文 Key）与批量启停。
2. **复用 `orchestrator/workerPool.ts` + `taskManager.ts`**：
   - 组内每个健康且未冷却的供应商映射为一个 `WorkerSlot`；
   - 遇到 `429` 自动进入 `COOLDOWN_429`（按 `Retry-After` 或指数退避），遇到 `402/quota_exhausted` 当日移出候选池，次日自动恢复；
   - 同一 `cwd` 写任务仍严格过 `WorkspaceLock`（只读任务真并发，写任务按路径/工作区串行防撞写）。
3. **简单任务分流规则（0-Token 确定性判定）**：
   - `offload_fast_task`、只读扫描/摘要/翻译、或 `delegate_heavy_subagent` 中单文件/低风险任务 → 优先路由至已启用的 `free-pool` 组；
   - 复杂多文件架构重构、高风险核心状态机或连续失败 1 次的任务 → 自动升档回主力供应商（Qoder / Trae / WorkBuddy / Gemini Pro），不让弱免费模型反复空转。
4. **防风控与 REQ-007 降耗红线**：
   - 严禁后台高频死循环心跳；仅在**用户点击“一键检查连接”**、**任务派发前**或**冷却到期被再次选中时**按需探测；
   - 单供应商默认 `maxConcurrencyPerProvider = 1`（用户可调，硬上限 3），避免并发过高导致免费 API 封号。

---

## 4. 控制面接口（HTTP / IPC / MCP / HUD）

- **HUD 交互**：
  - 供应商列表支持勾选多个供应商 → 点击 **“加入分组”** 创建/归入分组；
  - 分组卡片显示：组内健康数（如 `7/11 OK`）、冷却数、今日已省估算费用、一键 **“巡检并重连”** 与 **“启用 AI 代管”** 开关。
- **Agent 代管 MCP 工具（受控，零明文密钥）**：
  - `hub_group_status(groupId)`：查看组内各源健康度、冷却倒计时、剩余配额估算；
  - `hub_group_probe(groupId)`：触发受控测活与可恢复源重连；
  - `hub_group_dispatch_batch(groupId, tasks[])`：按组内并发上限并行执行一批简单只读/低风险子任务并聚合紧凑摘要。

---

## 5. 分期落地计划（待你批准后执行）

- **Phase A（状态层 + 路由接入）**：`ProviderGroupConfig` 持久化、分组 CRUD、与 `workerPool.ts` / `routingPlan.ts` 对接，补齐单测。
- **Phase B（按需巡检/重连 + MCP 代管）**：实现受控测活/退避重连与 3 个只读/有界代管接口。
- **Phase C（HUD 分组多选 UI）**：在 Subject Harness 供应商列表接入多选分组管理与组状态条。

---

### 请确认的 3 个决策点
1. 单免费源默认并发上限设为 **`1`**（最稳防封号）还是 **`2`**？
2. 组内“简单工作”默认范围选 **`readonly_and_simple`（只读 + 低风险小改）** 还是 **`simple_only`（仅只读/摘要/分类）**？
3. 是否同意按 **Phase A → B → C** 实施，并优先派给 `qoder`/`trae` 实测完成？
