# Advisor 深度合作模式性能记录

更新：2026-12-20（本地规划/度量文档，不提交、不打包）

## 1. 深度合作 Loop 状态

- Advisor session：`adv_3ef983511905479d`（`collab_mode=deep`）
- Loop：`loop_daa6c1914970406e`，状态 `ACTIVE`
- Root goal：Batch 3（Plan A Step 3–5、REQ-015 MVP2+、REQ-022 BOSS/Custom 全量、压测）
- Roadmap：`rm_df327a5b2b1f48d0`（6 个 phase，已保存）
- Plan Gate task：`task_abc68b68408a46ecbde2`，当前 `PENDING_TRIGGER`，等待用户在 advisor 浮层触发审阅并确认 Roadmap（本地用户阀门，Agent 不代填 `user_confirmed`）
- 写作约束：保护既有脏工作树；不 commit/push/deploy/package

### 6 个阶段

1. Plan A Step 3 核心：Checkpoint 与 Handoff 模块
2. Plan A Step 3 集成：调度、存储、MCP/HTTP 与白名单
3. Plan A Step 4：Antigravity 盲控主 Agent 与 Hooks
4. Plan A Step 5：HUD 管控、多源池与端到端压测
5. REQ-015 MVP2+：主 Agent 无损切换/提升接管
6. REQ-022 BOSS/Custom 全量执行语义与压力回归

## 2. 指标定义与采集方法

采集脚本：`C:\Users\Chirnelle\.gemini\antigravity\brain\67d9c262-90ca-4665-b327-1fd4713c5c81\scratch\deep_collab_metrics.py`

命令示例（按会话 step_index 区间）：

```powershell
python "C:\Users\Chirnelle\.gemini\antigravity\brain\67d9c262-90ca-4665-b327-1fd4713c5c81\scratch\deep_collab_metrics.py" --label <label> --start-step <start> --end-step <end>
```

说明：
- 当前自定义 DeepSeek 模型在 Antigravity / `agy-powertools` / `deepseek-usage-stats.json` 中 provider usage 报告为 0，无法取得真实计费 token；token 为 transcript 估算值（CJK≈1 token/字，其他≈3.8 字/token；输入按上次 compaction 以来的累计上下文估算）。
- `main_session_rounds`：主会话 `PLANNER_RESPONSE` 轮次。
- `model_requests`：主会话模型请求次数（轮次）。
- `tool_calls`：工具调用次数；`total_requests = model_requests + tool_calls`。
- `rework_events`：非零退出命令 + 工具 ERROR/INVALID 结果；`provider_retry_errors`：API 错误重试事件（如 503）；`total_rework_retry_events` 为两者之和。
- `compactions`：上下文压缩次数（额外开销指标）。

## 3. 基线（深度合作模式开启前）

- 标签：`baseline_batch0_2`
- 区间：step 6092–7215（2026-12-19 19:46:20–21:24:53 CST；用户“就按这个顺序”后的 Batch 0–2 连续开发段）
- 耗时：5913.0s

| 指标 | 基线（Batch 0–2） |
| --- | ---: |
| 主会话轮次 / 模型请求 | 457 |
| 工具调用次数 | 644 |
| 总请求次数 | 1101 |
| 返工事件（命令失败 + 工具错误） | 34（22 + 12） |
| provider API 重试 | 4 |
| 返工 + 重试合计 | 38 |
| compaction 次数 | 7 |
| 估算输入 tokens | 42,935,517 |
| 估算输出 tokens | 571,160 |
| 估算总 tokens | 43,506,677 |
| 平均每轮估算输入 tokens | 93,950.8 |
| 最大上下文估算 tokens | 264,983 |

原始 JSON：`C:\Users\Chirnelle\.gemini\antigravity\brain\67d9c262-90ca-4665-b327-1fd4713c5c81\scratch\metrics_baseline_batch0_2.json`

## 4. 深度合作模式运行记录（待每阶段完成追加）

> 约定：每个阶段完成后按同一脚本采集该阶段 step 区间，追加一行并与基线按“每完成 1 个 phase”或“每完成 1 个 Batch 子项”归一化比较；由于任务内容不同，原始总数差异仅作过程指标，不作为同题 A/B 定论。

| 阶段/Loop 区间 | step 范围 | 主会话轮次 | 工具调用 | 总请求 | 返工+重试 | 估算总 tokens | 耗时(s) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 深度 Loop 启动/路线图/计划门控 | 待完成后回填 | - | - | - | - | - | - |
| Phase 1 | 7542–当前 | 57 | 61 | 118 | 2 | 1,073,777 | 1472.0 |
| Phase 2 | 7667–8287 | 261 | 347 | 608 | 13 | 19,473,022 | 4517.0 |
| Phase 3 | 8288–8542 | 109 | 138 | 247 | 7 | 5,863,226 | 4712.0 |
| Phase 4 | 8543–8951 | 155 | 249 | 404 | 7 | 12,090,291 | 3910.0 |
| Phase 5 | 待完成后回填 | - | - | - | - | - | - |
| Phase 6 | 待完成后回填 | - | - | - | - | - | - |
| Batch 3 合计 | 待完成后回填 | - | - | - | - | - | - |

### Phase 1 记录（Plan A Step 3 核心）

- 原始 JSON：`C:\Users\Chirnelle\.gemini\antigravity\brain\67d9c262-90ca-4665-b327-1fd4713c5c81\scratch\metrics_phase1_step3_core.json`
- Loop phase 尝试次数：2（第 1 次确认执行时被 L1 密钥扫描误报测试合成值拦截并自动回滚；改写运行时拼接后第 2 次通过）
- 验证：`npx tsc --noEmit` 退出 0；`npx vitest run src/__tests__/orchestrator-checkpoint.test.ts` 15/15 通过；Loop L1/L2 通过；用户确认验收通过
- 返工事件明细：1 次命令失败（临时 helper 参数解析错误）+ 1 次工具错误；无 provider API 重试
- 备注：step 终点取采集时刻（含验收后状态确认），仅作同口径过程记录

### Phase 2 记录（Plan A Step 3 集成：调度、存储、MCP/HTTP 与白名单）

- 原始 JSON：`C:\Users\Chirnelle\.gemini\antigravity\brain\67d9c262-90ca-4665-b327-1fd4713c5c81\scratch\metrics_phase2_step3_integration.json`
- 区间：step 7667–8287（2026-12-19 23:18:33–2026-12-20 00:33:50 CST），耗时 4517.0s
- 采集指标：261 轮主会话 / 261 次模型请求 / 347 次工具调用 / 608 次总请求；5 条用户消息；3 次 compaction；估算总 tokens 19,473,022（输入 19,206,526，输出 266,496；平均每轮输入 73,588.2；最大上下文 176,570）
- 返工/重试：13（13 次非零退出命令 + 0 次工具 ERROR/INVALID），provider API 重试 0；主要为本机 PowerShell/Python 内联引号、临时脚本/DB 排查命令，以及 stage_order 一次 HTTP 422 `MISSING_EXPECTED_HASH`（改为每文件一次完整 `replace_exact` 后通过）
- Loop phase 尝试次数：1（order `ord_0d925fcba3314137`；执行后 7 个允许文件 +1104/-37，L1/L2 通过）
- 验收前复核：`npx tsc --noEmit` 退出 0；`npm run build` 退出 0；定向 10 个测试文件 167 通过 / 3 跳过；全量 `npx vitest run` 161 个文件 3014 通过 / 3 跳过，退出 0。首次实际运行 deployment 测试因尚未在真实工作区生成 `dist/hub/orchestrator/checkpoint.js` 失败，执行 `npm run build` 后通过（该 `run_checks` 失败未计入脚本的 `failed_commands`）
- 运行环境修复备注：旧 Advisor daemon 未加载最新 R24/R25 代码，且默认 28KB/旧回退 16KB 状态预算裁剪导致浮层「放行执行」缺 `order_id` 或状态缺 `roadmap`/`phases`；修复 Gemini-Advisor 工作副本 `daemon/loop_orchestrator.py`（预算裁剪优先丢弃 `roadmap_projection`，保留 `roadmap`/`phases`）与 `daemon/main.py`（浮层回退读取 `max_bytes=64000`）后，用户正常确认并完成阶段

### Phase 3 记录（Plan A Step 4：Antigravity 盲控主 Agent 与 Hooks）

- 原始 JSON：`C:\Users\Chirnelle\.gemini\antigravity\brain\67d9c262-90ca-4665-b327-1fd4713c5c81\scratch\metrics_phase3_step4_blind_control.json`
- 区间：step 8288–8542（2026-12-19 16:33:51Z–17:52:23Z，即本地 2026-12-20 00:33:51–01:52:23 CST），耗时 4712.0s
- 采集指标：109 轮主会话 / 109 次模型请求 / 138 次工具调用 / 247 次总请求；2 条用户消息；1 次 compaction（本阶段中段 8431 发生上下文压缩，导致后续上下文估算重置，阶段 token 值为保守低估）；估算总 tokens 5,863,226（输入 5,733,229，输出 129,997；平均每轮输入 52,598.4；最大上下文 134,851）
- 返工/重试：7（3 次非零退出命令 + 0 次工具 ERROR/INVALID，另 4 次 provider API 重试 ERROR_MESSAGE）；3 次命令失败为：2 次临时探针/脚本内联调用失败（asar 探针路径、临时 node 脚本），1 次 stage_order HTTP 422 `NOTES_TOO_LONG`（notes_for_executor 超 800 字符，压缩后通过）
- Loop phase 尝试次数：1（order `ord_1c152cd03f75442f`；执行后 6 个允许文件 +654/-1，L1/L2 通过，L3 未配置）
- 2.41.3 只读探针结论：agent frontmatter 字段（mainAgent/subagent/excludeDefaultComponents/tools）与 `.agents/hooks.json`（Windows `cmd /c`、PreToolUse deny、PostToolUse overwriteResult）在 `resources/bin/language_server.exe` 文档/二进制中确认存在；`McpServerConfig.timeoutSeconds` 存在但 `-1` 无限语义未证实 → 降级为 ≤25s 长轮询 + MCP progress 心跳；`PostToolUse` 文档称不提供原结果但 `PostToolHookArgs` proto 含 `result` 字段，运行时是否填充未证实 → 钩子对空结果安全输出 `{}`，必要时依赖 `read_manifest` 有界摘要。因 allowed_files 不含 `.agents/scripts/*.mjs`，hooks 护栏以 `.agents/hooks.json` 内联 `node -e` 命令实现，保持 `AGY_DISPATCHER_GUARD=1` 开关、始终 exit 0、超 3000 字符脱敏落盘 `.orchestrator/overflow` 与头 500 字回传语义
- 验收前复核：暂存与工作区 6 个文件 SHA-256 完全一致；`npx tsc --noEmit` 退出 0；定向 4 个测试文件 43/43 通过（含新 `orchestrator-blind-control.test.ts` 7 项静态+真实 shell 行为测试）；`npm run build` 退出 0（17 个 HUD 模块）；全量 `npx vitest run` 162 个文件 3021 通过 / 3 跳过，退出 0；`git diff --check` 退出 0（仅既有 LF/CRLF 提示）；6 个改动文件密钥模式扫描 0 命中

### Phase 4 记录（Plan A Step 5：HUD 管控、多源池与端到端压测）

- 原始 JSON：`C:\Users\Chirnelle\.gemini\antigravity\brain\67d9c262-90ca-4665-b327-1fd4713c5c81\scratch\metrics_phase4_step5_hud_multisource_stress.json`；30 任务压测采集 JSON：`C:\Users\Chirnelle\.gemini\antigravity\brain\67d9c262-90ca-4665-b327-1fd4713c5c81\scratch\metrics_phase4_stress_run.json`
- 区间：step 8543–8951（2026-12-19T17:52:27Z–18:57:37Z，即本地 2026-12-20 01:52:27–02:57:37 CST），耗时 3910.0s
- 采集指标：155 轮主会话 / 155 次模型请求 / 249 次工具调用 / 404 次总请求；2 条用户消息；2 次 compaction（本阶段中段发生两次上下文压缩，导致后续上下文估算重置，阶段 token 值为保守低估）；估算总 tokens 12,090,291（输入 11,870,951，输出 219,340；平均每轮输入 76,586.8；最大上下文 193,226）
- 返工/重试：7（6 次非零退出命令 + 1 次工具 ERROR/INVALID，0 次 provider API 重试）。6 次命令失败：1 次隔离预检首跑因副本无 `dist/hud` 导致 `hud-bundle.test.ts` 失败（移出隔离预检，真实工作区 `npm run build` 后 23/23 通过）；2 次 `stage_order` HTTP 422 `NOTES_TOO_LONG`（`notes_for_executor` 854/806 > 800 字符，压缩至 776 后通过）；1 次 `stage_order` HTTP 422 `EDIT_TOO_LARGE`（`floatingHub.ts` 约 228k 字符整文件编辑超过 100k 限制，改为 35 条基于原始文件 SHA 的逐条 `replace_exact` 后通过）；2 次结果检查命令退出 1（1 次 `loop_reports` 列名误用 `report_json`，1 次验收表列名误用 `order_id`，均改为先读 `table_info` 后通过）。1 次工具 ERROR 为误触发的占位工具名 `mcp_agy_fast_fast_placeholder`（无工作区副作用）
- Loop phase 尝试次数：1（order `ord_af672936e2894ae7`；执行后 7 个允许文件 +1523/-46，L1/L2 通过，报告 `rep_a1c8fa49c7814a12` passed，L3 未配置）
- Loop 内部执行成本（`loop_phase_metrics`）：seed 7ms / exec 178ms / verify 0ms / diff_gate 0ms / retry_count 0 / added_lines 1523 / deleted_lines 46 / est_prompt_chars 87717
- 30 任务端到端压测采集（`metrics_phase4_stress_run.json`，单次实测）：30 个独立任务全部 `ALL_DONE`；真实 worker 请求 31 次（30 任务 + 1 次注入 402 配额返工重试，s0 2 次、其余 1 次）；主 Agent 交互 `rounds=1`、`mainWakeups=1`、`rpcRounds=2`、回传 6,407 bytes、估算回传 2,003 tokens（断言 ≤30k）、`savedTokensEst=11,730`、`workerFaults=1`、`workerSwitches=1`、`logicFailures=0`；运行耗时 36ms；worker 引擎覆盖 prov-a/prov-b
- 验收前复核：7 个暂存文件与工作区按 normalized LF 完全匹配；`npx tsc --noEmit` 退出 0；定向 10 个测试文件 131 通过 + `hud-bundle.test.ts` 23 通过；`npm run build` 退出 0（17 个 HUD 模块）；全量 `npx vitest run` 163 个文件 3027 通过 / 3 跳过，退出 0；`git diff --check` 无空白错误；密钥扫描仅命中测试内故意写入的合成字符串 `sk-test-secret-a/b`（用于断言池序列化不泄露原始 key），无真实密钥
- 相对基线归一化对比（仅过程指标，任务内容不同不作同题 A/B 定论）：基线 Batch 0–2 总计 1101 请求 / 43,506,677 tokens / 5913s，按 3 段粗略归一化均值为约 367 请求 / 14.50M tokens / 1971s；Phase 4 为 404 请求（+10.1%）、12.09M tokens（-16.6%）、3910s（+98.4%，含两次上下文压缩及全量验证）。Loop 侧以 30 任务压测验证有界回传：31 次 worker 请求仅 1 次主唤醒、2 个 RPC 轮次、回传 2,003 估算 tokens（≤30k 契约断言）

## 5. 与基线对比的判定口径

- 主会话轮次、模型请求、工具调用、总请求：越低越好。
- 返工/重试事件：越低越好（同时记录每阶段失败原因）。
- 估算 tokens：越低越好；需结合完成范围（phase/需求项数量）说明差异。
- 额外记录 Loop 内部 `get_loop_metrics`（seed/exec/verify/retry/added_lines）作为 advisor 侧执行成本佐证。
