# NEON_CONSULT_P3 — 请 Neon high 结合本项目给出 Plan A 分布式方案（仅规划，暂不实施）

- 日期：2026-12-19
- 工作区：当前仓库（Subjects of Queengravity，v0.2.0）；Git 分支 `main`，HEAD `3164060`；工作区有 159 项未提交改动，**未提交、未推送、禁止未经用户批准 commit/push/deploy/回滚**。
- 本次用户指令：用户提供 `plan A.md` 并要求：**先向 Neon 要求方案，等用户确定以后再开始**。因此本轮只做方案咨询与记录，不改动业务代码、不开始第一步实施。
- 本轮最终交付：Neon high 给出的完整方案记录到 `plan.md`，此后 Neon 与主 Agent 均不得偏离；首先给出**第一步的详尽实现说明**；用户确认后，主 Agent 按步骤实施，并在每一步结束后向 Neon high 汇报成果、请求下一步任务。

## 一、用户提供的 Plan A 原文（需求与实现思路，必须完整纳入）

# 需求：

让主agent不需要思考任务本身，只是在不同subagents之间调度任务，给某个空闲的subagent安排任务，或者即时用有余额的subagent继续额度耗尽或者出问题用不了的subagent的任务，最后总结和报告，总共只用几万token。

# 实现思路


传统多 Agent 框架之所以动辄烧掉几十万甚至上百万 token，根源只有两个：**一是把“正文数据”塞进了主 Agent 的上下文，二是让 LLM 去干“轮询状态、判断空闲、处理报错重发”这种确定性代码就能干的事**（每次循环都会把历史对话滚雪球一样重新输入一遍，成本呈 $O(N^2)$ 增长）。

要把主 Agent 彻底降维成“只管大盘、不碰细节、极低 token”的指挥官，核心是建立 **“主 Agent（稀疏决策） + 确定性调度引擎（0 Token 路由与容灾） + 共享黑板（数据隔离）”** 的三层架构。

## 1. 把“机械调度”剥离给纯代码层（0 Token）

你提到的两件事——“找空闲 subagent 派活”和“额度耗尽/报错时立刻切给有余额的 subagent 续跑”——本质上都是**确定性的状态机逻辑**，完全不需要语言模型“思考”。如果把这些做成 tool 交给主 Agent 轮询调用，哪怕每轮只吐 50 个字，跑 40 轮也会吃掉十几万 token。

正确的切分边界是：

- **纯代码调度层（Dispatcher）负责**：维护任务队列（DAG 依赖）、监控每个 Worker 的并发槽位和健康状态（`IDLE` / `BUSY` / `COOLDOWN_429` / `EXHAUSTED` / `ERROR`）、捕获 HTTP 429/402/5xx 或超时、自动执行熔断与任务重入队。这一层**消耗 0 Token**，毫秒级响应。
    
- **主 Agent（LLM）只负责三件需要语义理解的事**：
    
    1. **开局拆解（Plan）**：接收用户原始需求，输出一份结构化的子任务清单（JSON/DAG，包含输入文件路径、验收标准、所需能力等级），然后直接休眠。
        
    2. **异常升级仲裁（Escalation）**：普通限流、余额不足、网络断开全部由代码层静默切换，**不唤醒主 Agent**；只有当某个任务连续换了 N 个可用 subagent 依然逻辑报错（说明是任务本身有歧义或方案不可行）时，才唤醒主 Agent 修改计划。
        
    3. **终局汇总（Reduce & Report）**：所有子任务状态变为 `DONE` 后，唤醒主 Agent，只把各子任务的极简摘要喂给它，生成最终报告。
        

## 2. 强制隔离数据面与控制面（只传指针，不传正文）

主 Agent 之所以“不需要思考任务本身”，物理前提是**它根本看不到任务正文**。这在系统设计里叫 **Blackboard（黑板）模式** 或 **Pass-by-Reference（按引用传递）**：

- **所有重负载数据落盘**：待处理的文档、代码仓、中间草稿、测试日志全放在共享文件系统或 SQLite 里。
    
- **强约束 Subagent 回执协议**：Subagent 完成后把正文直接写进指定输出路径，只向调度层返回一个**严格限长的 JSON Manifest**（控制在 80～150 token 以内）：
    

```json
{
  "task_id": "t_04",
  "status": "DONE",
  "output_uri": "workspace/out/t_04_result.md",
  "metrics": { "tokens_used": 18400, "worker": "deepseek_key_2" },
  "summary": "已完成第4章校对与术语统一，修正3处专有名词不一致，无遗留报错。"
}
```

哪怕 20 个 subagent 在底层总共读写了 500 万字，最后汇到主 Agent 手里的也只是 20 条上述 JSON，总计不过 **2,000～3,000 token**。

## 3. 额度耗尽/中途崩掉的“即时接力”（Checkpoint & Handoff）

这是整个设计里最容易踩坑的地方：Subagent A 干到一半触发限额或余额归零，怎么让 Subagent B **接着干**而不是从头重来，且不惊动主 Agent？这要按任务类型分两种机制处理：

### 场景 A：可切分的批处理 / 流水线任务（最稳）

在任务拆解阶段就按**最小幂等单元**切分（比如按章节、按模块、按文件），每个子任务对应一条数据库记录。Subagent A 做到一半挂掉，调度层直接把它标记为 `COOLDOWN` 或 `EXHAUSTED`，把未 `COMMIT` 的当前子任务放回队头，立刻分配给下一个 `IDLE` 的 Subagent B。

### 场景 B：长程多轮工具调用任务（如写代码、多轮检索跑到第 12 步断了）

如果你需要的是**断点续跑**，前提是**对话状态不能锁死在某一家模型/客户端内部**，必须由你的调度层接管外层的 Tool-Use 循环，并做两件事：

1. **外置工作区 + 强制进度文件**：要求 subagent 每完成一个子步骤就把产出写入磁盘，并在 `workspace/tasks/{task_id}/handoff.md` 更新三行状态（已完成项、当前卡点、下一步动作）。
    
2. **协议中立的检查点（Provider-Agnostic Checkpoint）**：调度层每轮把标准化的 `messages`（只保留 `role / content / tool_call / tool_result`，**剥离各家模型私有的 `reasoning_content` / `thought_signature` 字段**）落盘。
    
    - **同模型换 Key / 换渠道接力**：直接把落盘的完整 `messages` 原样喂给 B，B 几乎零损耗无缝继续下一步。
        
    - **跨模型接力（例如 Claude 切 Gemini / DeepSeek）**：不要硬塞几十轮冗长的原始工具日志（容易引发异构模型的指令漂移），而是由调度层把 `原始任务描述 + handoff.md + 最近 3 轮 tool_result + 当前磁盘文件树` 拼成一个干净的新上下文交给 B。如果 A 死得太突然没来得及写 `handoff.md`，可用一个极便宜的小模型/本地模型花几百 token 对 A 的残缺日志做一次机械压缩，再交给 B。
        

## 4. 主 Agent 自身无状态化（彻底杜绝历史滚雪球）

如果主 Agent 必须保持在一个长对话里来回交互，哪怕每次只聊两句，系统提示词 + 历史累积也会迅速突破 5 万 token。

最省的做法是让主 Agent **无状态按需唤醒（Stateless Invocation）**：

- 每次唤醒（Plan / Escalation / Final Report），都是一个**全新的单轮请求**，不携带之前所有的调度聊天记录。
    
- 每次只给它注入两样东西：极简的 System Prompt（500 token 以内） + 调度层实时生成的 **全局状态看板快照（State Snapshot）**。
    

按这套架构，即使底层跑了一个包含 30 个子任务、触发 5 次配额切换的复杂工程，主 Agent 的实际 Token 账本也清晰可控：

|**唤醒阶段**|**触发次数**|**主 Agent 输入内容**|**单次预估消耗**|**合计**|
|---|---|---|---|---|
|**1. 任务拆解 (Plan)**|1 次|用户目标 + 可用 Worker 能力表 + 目录结构|~2,000 – 4,000|~3,000|
|**2. 调度与配额容灾**|0 次（纯代码）|队列、429 熔断、Checkpoint 切换全在代码层|0|**0**|
|**3. 异常仲裁 (Escalation)**|0～2 次|失败任务的错误摘要 + `handoff.md`|~2,000 – 3,000|~4,000|
|**4. 终局汇总 (Report)**|1 次|30 个子任务的 JSON Manifest 摘要清单|~5,000 – 12,000|~8,000|
|**主 Agent 总计**|**2～4 次**|**全程不接触正文**|—|**~1.5 万 Token**|

## 落地时的关键防坑点

- **给不同能力梯队的 Worker 分组（Tiered Pools）**：不要把所有有余额的 subagent 混在一个池子里。至少按能力分成 `Tier-1`（复杂推理/核心架构）和 `Tier-2`（常规执行/清洗/翻译）。代码层只在同 Tier 内自动切换，或者允许低优先任务降级，防止高难任务因为主力额度耗尽被静默切给一个弱模型导致产出返工。
    
- **区分“配额故障”和“任务故障”**：HTTP `429 / 402 / 503 / Timeout` 属于 **Worker 故障**，直接切人重跑，不计入任务失败次数；而单测不通过、JSON 校验失败、输出空结果属于 **任务故障**，连续触发 2～3 次就必须停止盲目切换，升级给主 Agent 仲裁，否则代码层会把所有池子的余额都烧空在同一个死胡同里。
    
- **实现选型不必用重型框架**：不需要引入动辄封装十几层黑盒的多 Agent 框架。一个轻量级的 **Python `asyncio` / Node 调度进程 + SQLite（存任务表、Worker 状态、Checkpoint） + 统一适配器层**（把不同 API、CLI Agent 或 MCP Server 统一封装成 `run(task_spec, handoff_ctx) -> manifest` 接口）就能把整套控制面稳稳跑起来，而且每个字节的 token 流向都完全透明。

## 如果要在antigravity中运行这种架构，应该怎么实现？怎么避免主agent一直看上下文？

在 Antigravity 里，**光靠 Prompt 写“你不要读文件、不要思考细节”是一定会失效的**——因为 Antigravity 的默认 Agent 循环天生就会先搜代码库、读文件、拉诊断，再一步步规划执行。

要把主 Agent 真正按死在“只调度、不看正文、几万 token 封顶”的位置，必须用 Antigravity 的三个原生机制做**物理隔离**：**自定义主 Agent（从 Schema 剥夺读文件权）+ 长阻塞 MCP 调度器（消灭轮询与跨额度容灾）+ `hooks.json`（拦截与截断回传输出）**。

## 为什么不直接用 Antigravity 原生 Subagents / Swarm？

先明确边界。Antigravity 自带 `invoke_subagent`、`/swarm`、`/teamwork` 和动态工作流 `/run-workflow`：

- 如果你的子任务都在 **同一个 Antigravity 账号额度内** 跑并行，直接用 `/run-workflow`（由脚本拉起并行子 Agent 并收集结构化结果）或 `/swarm` 就够了，子 Agent 天生上下文隔离。
    
- 但你要求的是“跨额度池调度、某个 subagent 额度耗尽/报错时零延迟切给另一个有余额的 subagent 续跑”——原生子 Agent 无法跨越外部异构模型池（如多组 API Key、DeepSeek、OpenRouter、本地 Ollama 等）自动做 429/余额熔断切换。
    

因此，最佳落地结构是：**Antigravity 只当主控制面（大脑）+ 把上一轮说的“0 Token 确定性调度引擎”做成一个本地 MCP Server**。

## 具体实现：三步把主 Agent 改造成“盲人指挥官”

### 第一步：用 Custom Main Agent 从物理上“致盲”主 Agent

Antigravity 支持在 `.agents/agents/<name>.md`（工作区级）或 `~/.gemini/config/agents/<name>.md`（全局级）定义自定义 Agent，并允许通过 YAML frontmatter 将其设为可选的主 Agent（`mainAgent: true`）、指定**工具白名单**（`tools`），以及关闭 Antigravity 默认注入的冗长编程系统提示词（`excludeDefaultComponents: true`）。

新建 `.agents/agents/dispatcher.md`：

Markdown

```markdown
---
description: 纯调度主控 Agent：只负责拆解任务 DAG、交由 MCP 调度器执行、处理升级异常并输出终局报告。
mainAgent: true
subagent: false
excludeDefaultComponents: true
tools:
  - call_mcp_tool
  - mcp__orchestrator__submit_and_wait
  - mcp__orchestrator__get_worker_capabilities
  - mcp__orchestrator__read_manifest
---

# System Prompt
你是无状态任务调度总控。你没有读写工作区文件的权限，也不应尝试思考具体实现细节。

工作协议：
1. 调用 `get_worker_capabilities` 获取当前可用能力梯队（如 tier_reasoning / tier_fast）及输入目录清单（仅文件名，无正文）。
2. 将用户目标拆解为幂等子任务 DAG（指定输入路径、输出路径、验收规则、能力梯队），调用一次 `submit_and_wait`。
3. 如果返回 `ESCALATION`（某任务在切换多个 worker 后仍逻辑失败），仅根据失败摘要修订该子任务指令并重新提交。
4. 如果返回 `ALL_DONE`，仅根据极简 Manifest 摘要生成最终交付报告。
```

**这一步省掉两大块 token：**

1. 主 Agent 压根看不到 `read_file`、`edit_file`、`run_command` 的工具定义，不仅**物理上读不了正文**，连默认工具集的 schema token 也直接省了。
    
2. `excludeDefaultComponents: true` 剥离了 Antigravity 默认附带的 IDE 编码长提示词。在 Antigravity CLI 里用 `/agents` 选中这个自定义 Agent 作为主会话即可。
    

### 第二步：把调度与配额容灾做成“长阻塞 MCP Server”

最常见的 token 杀手是让主 Agent 每隔几秒调一次 `check_status()` 轮询子任务进度——每轮询一次，上下文重算一次。

Antigravity 的 MCP 配置支持显式设置 `timeoutSeconds`：设为正整数（如 `1800`）可拉长单次工具调用超时，设为 **`-1` 可彻底关闭超时限制**。利用这个特性，把调度做成**单次阻塞调用**：

```
{
  "mcpServers": {
    "orchestrator": {
      "command": "python",
      "args": ["D:/tools/orchestrator_mcp/server.py"],
      "timeoutSeconds": -1
    }
  }
}
```

你的 `server.py` 内部用 `asyncio` + SQLite 跑纯代码状态机，暴露给主 Agent 的核心接口只有一个 **`submit_and_wait(dag_json)`**：

1. **入队派发（0 Token）**：读取 DAG，按 `IDLE` 槽位把子任务分发给底层各 subagent（各家 API Key / 本地模型 / 独立 CLI Worker）。
    
2. **故障静默续跑（0 Token）**：一旦某 Worker 返回 `429 / 402 / 5xx / Timeout`，立即将其标为 `COOLDOWN` 或 `EXHAUSTED`，从 SQLite/磁盘读取该任务的 `handoff.md` 与中立检查点，无缝切给同梯队下一个有余额的 Worker 继续跑，**全程不唤醒主 Agent**。
    
3. **只返回极简回执**：直到全部子任务完成（或某任务触发连续逻辑失败需要仲裁），`submit_and_wait` 才 `return` 一段严格限长的 JSON（比如 20 个任务合计小于 2,500 token）。
    

这样一来，不管底层跑了 30 分钟、切换了 8 次配额、吞吐了 200 万 token，**在 Antigravity 主 Agent 眼里，这只是一次普通的单轮 Tool Call**。

### 第三步：用 `.agents/hooks.json` 装上“防上下文膨胀”硬护栏

如果你在某些场景下不想建纯盲自定义 Agent（比如主 Agent 偶尔需要调内置工具或跑一次 `ls`），一定要用 Antigravity 的生命周期钩子（`.agents/hooks.json` 或 `~/.gemini/config/hooks.json`） 上两道保险：

1. **`PreToolUse` 硬拦截**：禁止主 Agent 偷看大文件。注意 Antigravity 的用户级 Hook 在脚本报错时是故障开放（fail-open）的，所以拦截脚本必须以退出码 `0` 输出 `{"decision": "deny", "reason": "..."}`。
    
2. **`PostToolUse` 强制截断（`overwriteResult`）**：Antigravity App v2.38+ / CLI v1.5.21+ 原生支持在 `PostToolUse` 返回 `overwriteResult`，能在**主 Agent 看到工具结果之前**把输出替换掉。
    

```
{
  "context-guard": {
    "PreToolUse": [
      {
        "matcher": "read_file|edit_file|write_file",
        "hooks": [
          {
            "type": "command",
            "command": "node .agents/scripts/deny_direct_io.js",
            "timeout": 5
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "call_mcp_tool|mcp_.*|run_command",
        "hooks": [
          {
            "type": "command",
            "command": "node .agents/scripts/truncate_result.js",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

> **Windows 注意**：Antigravity 文档明确提示，Windows 下 `cmd.exe` 无法直接执行 `.sh` 脚本，钩子命令务必用 `node ...` 或 `python ...`。且匹配器必须写当前标准工具名（`read_file`、`write_file`、`edit_file`、`run_command`），不要用已废弃的旧名。

`truncate_result.js` 的核心逻辑不到 15 行：从 stdin 读入 JSON（包含 `result` 和 `toolCall.id`），如果 `result.length > 3000`，就把原文写入 `.orchestrator/overflow/{id}.txt`，然后往 stdout 打印：

```json
{
  "overwriteResult": "[输出超过阈值已自动落盘至 .orchestrator/overflow/call_01.txt，禁止直接读取。请派发 subagent 摘要或仅按前 500 字头信息处理：...]"
}
```

主 Agent 的上下文窗口就彻底不可能被某次意外吐出的几万行报错日志打爆。

## 堵死主 Agent“一直看上下文”的 5 个隐藏漏口

即便工具隔离做好了，Antigravity 里还有几个容易悄悄偷吃 token 的地方：

|**隐藏漏口**|**为什么会吃 Token**|**精准堵漏方式**|
|---|---|---|
|**累计加载的 Rules & 多余 MCP**|Antigravity 的全局/项目 `Rules`（含 `GEMINI.md` / `AGENTS.md`）是**累加**进每一轮 prompt 的；所有挂载的 MCP 工具 schema 也会占基础上下文。|在 CLI 运行 `/context` 查看 Token 构成占比；调度专用项目保持 `GEMINI.md` 极简，且不要把几十个无关 MCP 挂在调度器会话里。|
|**误用 `PreInvocation` 钩子注入状态**|Antigravity 的 `PreInvocation` 钩子通过 `injectSteps` 注入的消息**会永久留在对话历史里**，每轮注入会越滚越大。|千万别在 `PreInvocation` 里每轮塞“当前任务状态表”；状态只由 `submit_and_wait` 的单次返回值携带。|
|**在主线程顺手问细节**|调度过程中你突然想问“第 3 个文件里那个函数怎么写的”，直接在主框里问会把排查过程全写进主上下文。|用 Antigravity 内置的 **`/btw`** 发只读旁路提问，结果绝不污染主线程历史。|
|**多批次任务复用同一个长会话**|跑完一批大任务后继续在同一会话发新任务，上一批的 Manifest 和计划会一直跟着重算。|阶段性结束后跑 **`/compact`** 压成检查点，或者新任务直接 **`/clear`** 开干净线程（状态都在外部 SQLite 里，不依赖聊天记忆）。|
|**主 Agent 模型思考档位过高**|调度与汇总不需要极致推理深度，高档位思考（`high` / `xhigh`）本身就会消耗大量 reasoning tokens。|调度主控把思考等级设为 `low` 或 `medium`，把高思考额度留给底层真正干重活的 `Tier-1` Subagent。|

## 一条务实的避坑提醒

在给你的本地 MCP 调度器配置底层 Subagent 额度池时，建议接入标准 API Key 池（Gemini API Key、DeepSeek API、OpenRouter、本地 Ollama 等）做自动切换；不要用外部脚本去包装、轮换多个个人 Google Antigravity OAuth 账号或通过非官方中继跑并发——Antigravity 的服务条款明确禁止通过第三方工具代理或中继 OAuth 凭证来规避额度限制，近期已有不少因此触发账号封禁的案例。把 Antigravity 稳稳用作前端交互与轻量主控，把多源余额池收口到你自己的本地 MCP 调度进程里，既合规，token 账本也最干净。


# 你的任务是：

将以上这些以及目前项目已经完成的方案汇报给neon high，要求其结合本项目给出一个详尽合理的分布式方案来实现需求，方案记录在plan.md中，不论neon还是你都不能偏离。首先要求详尽说明第一步如何实现，在你按其要求实现以后，每步结束以后向neon high汇报成果，并请求给出下一步任务。

## 二、本项目目前已经完成的方案 / 架构现状（供 Neon 结合设计）

### 2.1 项目定位与运行形态
- `Subjects of Queengravity`（package `subjects-of-queengravity`，v0.2.0）是 Antigravity 2.41.x 的 Electron 附加层/Hub/HUD：TypeScript + Node >=22.12，Electron 注入式补丁（`src/desktop.ts`、`src/customIpc.ts`、`src/proxy.ts`、`src/hud/*`），本地 Hub 进程通过 `scripts/deploy.mjs` 部署到 Antigravity 安装目录；同时提供 stdio MCP 服务 `scripts/hub-mcp-server.mjs`（`npm run hub:mcp`、schema 在 `scripts/hub-mcp-schema.mjs`）供 Antigravity 调用。
- Hub 运行时（`src/hub/index.ts`、`httpRoutes.ts`、`stateStore.ts`）监听本机端口，状态目录位于 `%USERPROFILE%\.gemini\antigravity\hub\`（`hub-state.json`、`analytics.json`、`runtime.json` 等，JSON 持久化，目前无 SQLite 依赖）。HUD（`src/hud/floatingHub.ts`、`providerCards.ts`、`capsuleView.ts`、`stylesBase.ts` 等）展示胶囊、DeepSeek/各 Provider 面板、任务抽屉、遥测与配额。
- 代理层（`src/proxy.ts`、`src/proxy/customRequest.ts`、`src/proxy/deepseekMonitor.ts`）承接 Antigravity 自定义模型请求（DeepSeek 等）并上报活动给 Hub 遥测/HUD。

### 2.2 与 Plan A 直接相关的已有模块与能力
- **Subagent Hub / MCP 工具**：`scripts/hub-mcp-server.mjs` 暴露 `offload_fast_task`、`delegate_heavy_subagent`、`abort_subagent` 等工具；`src/hub/taskManager.ts` 管理任务生命周期、CLI 任务启动/重试/回调、profile 级并发互斥（`src/hub/workspaceLock.ts` 的 `WorkbuddyProfileLock`）与遥测接入；`src/hub/drivers/cliSubagent.ts` 负责 WorkBuddy CLI 子进程（CN/INTL profile 隔离、stream-json、`--help` 模型探测）；`src/hub/drivers/apiAgent.ts` 负责 API 型 agent。`src/hub/nativeSubagentRouter.ts` 当前跳过 `cli_subagent`（原生 `invoke_subagent` 不走 WorkBuddy/Trae/Qoder CLI，只有 Hub MCP 任务经 TaskManager 调用 CLI）。
- **Provider / 额度 / 路由 / 签到**：
  - `src/hub/routingPlan.ts`、`policyGuard.ts`、`stateStore.ts`、`costRouter.ts`、`fallbackRouter.ts`、`telemetry.ts`、`analytics.ts`、`contextCompactor.ts`：已完成路由归一/解锁（REQ-012）、策略守卫（锁路由/冷却/提示）、成本路由与失败回退、遥测/HUD 状态、上下文压缩等。
  - `src/hub/providers/{types,workbuddy,trae,qoder,accounts,providerCheckinScheduler}.ts`：Provider 框架与额度/签到驱动；WorkBuddy CN/INTL 签到修复（REQ-004）；Trae/Qoder 额度/签到/账号槽与隔离 profile（REQ-013、REQ-014 部分）；Trae/Qoder 目前 `routable:false`（无已验证官方无头 CLI，不进入 subagent 路由候选池）；Qoder 桌面凭证 DPAPI 仅 Windows。
  - `src/hub/workbuddyAuthService.ts`、`workbuddyModels.ts`、`workbuddyProfiles.ts`、`workbuddyCheckin*.ts`、`workbuddyFreeQuota.ts`：WorkBuddy ACP 登录/探活/模型刷新降级/签到调度/额度。
  - 实时 `hub-state.json` 观察（供参考，不应硬编码）：`routing.allowAgentPickEngine=true`、`lockedTarget=cheap_workhorse`；`providerPriority.order=workbuddy-cn,workbuddy-intl,qwen,ollama,deepseek,openrouter`；`disabledProviders=deepseek,ollama,openrouter`；`workbuddyActiveSource=workbuddy-cn`。不同 subagent 源通过 Hub Agent Auto/路由返回候选，但尚无跨额度池的纯代码 DAG 调度与断点接力。
- **Contract v1 / REQ-015 MVP1（已实现、已冻结）**：`src/hub/contractV1.ts` 提供 `TaskPacket` / `SubagentReport` / `ArtifactRef` / `DispatchEnvelope`、`parseTaskPacket`/`validateTaskPacket`、Solo/DeepSeek 守卫、`buildDispatchEnvelope`、`sanitizeContractText` 脱敏 + `writeArtifact`/`resolveArtifactPath`/`verifyArtifactRef`、`diffHash`、`parseSubagentReportTrailer`/`acceptSubagentReport`、失败分类与 `ContractRetryGate`（2 轮熔断）；`scripts/hub-mcp-server.mjs` 已支持 `packet` 参数与 `[SubagentReport]`/`[Hub Contract]` 输出；`httpRoutes.ts`/`index.ts` 有契约派发分支（Solo 409、TOOL_ROUTE_MISMATCH 400、DeepSeek 422、artifact 落盘脱敏、失败结构化 report，legacy 保留）；测试 `hub-contract-v1-unit.test.ts`、`hub-contract-v1-integration.test.ts`。**尚未实现**：MVP2 主 Agent 切换/提升接管与上下文/权限/写域连续性；尚无 DAG 调度、黑板、handoff 检查点、worker 槽位/分层池。
- **HUD / 遥测 / 发布**：Task 抽屉与 Provider 卡片（DeepSeek/WorkBuddy/OpenRouter 等）、胶囊与悬浮窗；最近完成 REQ-016（胶囊响应式锚定）与部署/deploy 白名单/构建验证流程（`scripts/deploy.mjs` 登记 REQUIRED_BUILD_FILES；当前线上已部署 REQ-016 版本）。REQ-001/005/006/007/008/009/010/011 待处理；REQ-014/015 进行中；REQ-002/003/004/012/013/016 已解决。
- **现有任务/遥测约定**：`src/hub/telemetry.ts` 跟踪活动/Token 速度/Provider 统计；`src/hub/contractV1.ts` 已定义 artifact 路径安全与脱敏；`src/hub/workspaceLock.ts` 已有进程内 Workspace/Profile 锁；`scripts/hub-mcp-server.mjs` 目前是普通 stdio MCP 工具，单次调用受 MCP 超时约束（本会话实测 Hub MCP 工具 3 分钟客户端超时），尚无 `submit_and_wait` 长阻塞模式。
- **Antigravity 侧配置现状**：当前工作区尚无 `.agents/agents/` 自定义主 Agent 与 `.agents/hooks.json`；`plan A` 提到的 Custom Main Agent / `timeoutSeconds:-1` / hooks 防上下文膨胀均为待设计方案。现有用户会话直接使用 Antigravity 默认 DeepSeek 主 Agent + 本项目 Hub MCP。
- **工作区当前未收尾事项（必须避让，不要覆盖）**：上一任务（DeepSeek 悬浮窗主 Agent effort 控件 + 胶囊 token 速度修复）留有未提交改动：`src/hud/providerCards.ts`、`src/proxy/deepseekMonitor.ts` 已完成部分；`src/hub/telemetry.ts` 处于半成品状态（`npx tsc --noEmit` 当前因 `Cannot find name 'prevTotal'` 失败）；`capsuleView.ts`/`customRequest.ts`/`taskManager.ts` 等尚未改完。该未完成修复将在用户确认后另行收尾，但 Plan A 第一步方案需假设在不破坏/不覆盖现有 159 项未提交改动的前提下增量设计与落地。

### 2.3 项目已有基础与 Plan A 的差距要点
- 已有：跨 provider 路由/回退/冷却/多账号与配额/签到、WorkBuddy/Trae/Qoder 账号隔离、Contract v1 任务包+结构化报告+脱敏+artifact+2 轮熔断、Hub MCP 入口、Hub 运行时/HUD/遥测、任务与 profile 锁。
- 尚未具备：纯代码确定性调度层（DAG 依赖/队列/Worker 槽位/Tier 能力池/故障分类与静默重派）、共享黑板/强制指针协议、按任务类型断点续跑（`handoff.md` + 协议中立检查点 `messages`）、主 Agent 无状态 Plan/Escalation/Report 三阶段唤醒、单次长阻塞 `submit_and_wait`、Antigravity 自定义盲调度主 Agent 与 hooks 护栏、完整的主 Agent 上下文/配额隔离与每步 Neon 汇报闭环。
- 约束与偏好：不引入重型框架；优先增量复用本仓库 Hub/ContractV1/Provider/TaskManager/MCP；控制主 Agent 总消耗在几万 token 内；保持现有测试/契约/权限/脱敏/合规与用户未提交改动安全；不违反 Antigravity 服务条款（不包装/轮换 OAuth 账号，余额池用合法 API Key/本地模型/官方 CLI 等）。

## 三、需要 Neon high 回答与输出的内容

1. **总体分布式方案（必须详尽、结合本项目、可执行且不偏离用户 Plan A）**：目标架构（控制面/数据面/状态机）、组件划分与职责、任务 DAG 与幂等单元模型、Worker/Tier 池抽象、配额/故障分类（429/402/5xx/timeout → worker 故障静默切换；任务逻辑失败 N 次 → Escalation）、断点续跑与 provider-agnostic checkpoint、共享黑板与 80–150 token Manifest 回执、主 Agent 无状态 Plan/Escalation/Report 三阶段唤醒及 token 预算、权限/写域/脱敏/合规/Solo 与 DeepSeek 守卫、与现有 ContractV1/WorkspaceLock/telemetry/HUD 的关系。
2. **落地架构选型与项目集成**：明确哪些复用现有模块（`src/hub/*`、`contractV1.ts`、`taskManager.ts`、providers、MCP server、HUD/telemetry），哪些新增模块/文件/存储（SQLite vs JSON/JSONL；Node/TS 还是独立 Python/Node 服务；是否扩展 `scripts/hub-mcp-server.mjs` 新增 `submit_and_wait`/manifest 工具及 `timeoutSeconds:-1` 配置）；如何增量迁移且不破坏现有 133 个测试与 legacy MCP 工具；如何在 HUD/状态中可见与可控。
3. **Antigravity 内实现细节**：自定义主 Agent（`.agents/agents/dispatcher.md` frontmatter `mainAgent:true`、`tools` 白名单、`excludeDefaultComponents:true` 等）在当前 Antigravity 版本的具体可行写法；`.agents/hooks.json` PreToolUse/PostToolUse 截断（Windows `node`/`python` 命令、fail-open 注意）与 `overwriteResult`；长阻塞 MCP 超时配置；`/btw`、`/compact`、`/clear`、模型思考档位等上下文防漏口；如何与用户现有 HUD/代理/MCP 并存。
4. **Worker 池与现有额度源结合**：如何把本项目现有 subagent 源（WorkBuddy CN/INTL CLI、API/custom models、DeepSeek/Qwen/Ollama/OpenRouter/Google 等、Trae/Qoder 当前 routable:false 与账号隔离能力）抽象为可调度 Worker；账号槽/配额查询/冷却/并发互斥如何复用；如何防止高难任务静默降级给弱模型（Tiered pools）；如何做合规边界。
5. **分阶段路线图 + 第一步详尽实现说明**：给出紧凑阶段划分与验收标准；**重点首先详尽说明 Step 1 如何实现**（涉及具体文件路径/模块/接口/数据结构/存储 schema/配置/协议/边界情况/测试与验收命令/风险与回滚/明确不做事项），确保 Step 1 小步可验证、不要求一次性建成全套系统。
6. **协作协议与防偏离**：确认“方案记录到 `plan.md`，双方不得偏离；主 Agent 完成每步后向 Neon high 汇报成果并请求下一步任务”。请定义后续每步汇报应包含的证据/格式（改动文件、测试命令与退出码、风险/未覆盖项、下一步建议），以及何时需要重新咨询 Neon。
7. **待确认点/风险假设**：列出 Neon 认为需要用户或主 Agent 确认的关键决策（如存储选型/默认启用范围/是否改全局 Antigravity 配置/是否接入外部 API Key 池等）。

请用中文输出完整方案，结构清晰，先给结论与总体架构，再给分阶段与 Step 1 的逐文件/接口级落地细节。方案将由主 Agent 原样记录到 `plan.md` 并等待用户确认后才实施。
