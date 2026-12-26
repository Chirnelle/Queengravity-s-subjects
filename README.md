# Subjects of Queengravity

[English](#english) | [中文](#中文)

---

## English

A **Subject Harness** and floating HUD addon for Antigravity Desktop (>=2.41, layout-family verified). If a DeepSeek model is already configured, its usage data is shown in both the capsule and floating HUD. It routes subagent workloads across DeepSeek, WorkBuddy CLI, OpenRouter, Ollama, or custom OpenAI-compatible APIs with live token/cost telemetry, DPAPI-encrypted API key storage, priority ordering, and automatic context compaction.

### Requirements & Dependencies

- **OS**: Windows 10/11 (primary target; macOS/Linux scripts included for core patch)
- **Antigravity Desktop**: >=2.41 (capability/AST verified; run `npm run adapt:live` on updates)
- **Node.js**: >= 20
- **Optional (WorkBuddy CLI)**: `@tencent-ai/codebuddy-code` (`npm i -g @tencent-ai/codebuddy-code`)

Runtime npm dependencies are declared in `package.json` (`@electron/asar`, `electron-to-chromium`, etc. — installed automatically via `npm install`).

### Quick Start

```bash
npm install
npm run build
npx vitest run
```

Close Antigravity, then install the patch and verify:

```bash
node scripts/deploy.mjs
node scripts/hash_check.mjs   # expects first line: MATCH
```

Reopen Antigravity. Click the floating capsule in the bottom-left corner to open **Subject Harness**, configure your provider API keys (stored via OS-encrypted `safeStorage`, never plaintext) or sign in to WorkBuddy CLI via **Connection → Login ↗**.

### Project verification (recommended for larger projects)

Give the Hub a command that proves the project still works. Work done by subagents then counts as finished only when that command passes.

```bash
node scripts/hub-verify.mjs set "C:\path\to\project" "npm run build && npm test" --timeout 600
node scripts/hub-verify.mjs run "C:\path\to\project"
node scripts/hub-verify.mjs list
node scripts/hub-verify.mjs remove "C:\path\to\project"
```

- **Multi-task runs (`submit_and_wait`)**: the command runs once after the last write task, because tasks share one folder and the state in between may not compile. If it fails, the tasks whose files appear in the output are sent back for repair (at most twice), then the run ends as `ESCALATION` with `VERIFY_FAILED`, `VERIFY_TIMEOUT` or `VERIFY_ERROR`. Resuming the run verifies it again.
- **Single writes (`delegate_heavy_subagent`)**: the command runs after each task that changed files.
- **No command set**: results say `not_configured`; completion then rests on the subagent's report and changed files only.
- The setting is stored in `<dataDir>/hub/verify.json`, not in the project, so a cloned repository cannot choose what the Hub executes. It applies without a restart. The command runs with your user permissions.
- It does not cover edits the main agent makes itself (Auto light level, Solo), and it is only as good as the tests it runs. `changedChecks` lists tests or build settings that the subagents changed: review those yourself.

### Required Global Rules (Antigravity)

For the main agent to route subagent work through this Hub instead of draining parent model quota, add the following to your Antigravity Global Rules (the bundled plugin `plugin/antigravity-subagent-hub/rules/AGENTS.md` is also synced automatically on deploy):

```markdown
# Subject Harness Routing Rules
- The main Agent is the core reasoning and decision-making authority: requirement interpretation, architecture/approach design, task decomposition, risk judgment, result review, acceptance, and final decisions MUST be done by the main Agent itself. Never outsource primary reasoning or core decisions to subagents; subagents are execution arms only for well-bounded concrete tasks and return results for the main Agent to review and decide.
- The main Agent MUST use this project's `antigravity-subagent-hub` to control ALL subagents. All subagent dispatch/control MUST go through `subagent-hub` MCP tools (`mcp_subagent-hub_*`: `offload_fast_task` / `delegate_heavy_subagent` / `abort_subagent`), never bypassing this project.
- Outside Solo Mode (`AGY_SOLO=1` or explicit user request) and the light level of Auto mode, ALL delegated/execution tasks (coding, editing, debugging, testing, research, file handling) MUST be dispatched through `subagent-hub` MCP tools (`mcp_subagent-hub_*`): heavy multi-step or multi-file write work → `delegate_heavy_subagent`; short read-only text work → `offload_fast_task`.
- Never use native `invoke_subagent` for execution/coding/file tasks: it cannot route WorkBuddy `cli_subagent` candidates, and `inherit` / `pro` / `flash` / `flash_lite` consume the parent model's quota. The only exception is `invoke_subagent(TypeName: "browser")` for browser UI tasks.
- In **Auto** mode (default for new installs) every conversation starts at light level: work directly and dispatch only bulky reading or a large separable piece. The Hub moves the conversation to project level when the user asks for it (for example "use project mode"), more than 5 files were changed directly, tests or build failed twice in a row, or `submit_and_wait` gets 2+ write tasks; from then on write tasks go through the Hub. Never lower the level yourself.
- In **Demiurge** mode, tool use is mandatory: every actionable turn MUST start with a Hub MCP tool call (`offload_fast_task` for read-only/recon/tests, `delegate_heavy_subagent` with a Contract v1 packet for writes, `submit_and_wait` for 2+ parallel tasks) before self-reasoning or any built-in tool. Never self-solve or answer from memory as a substitute for a tool result, and never call built-in `read_file`/`edit_file`/`write_file`/`run_command`/`run_workflow` for task work; the workspace hook blocks direct I/O while Hub is active in Demiurge mode.
- Never call `define_subagent`. Never use DeepSeek as a subagent (`Model: "deepseek"`, any `deepseek-*` provider, or saved DeepSeek custom models); WorkBuddy routing through the Hub MCP follows normal rules.
- Respect HUD Routing Lock and model/thinking settings; reuse `session_id` on follow-ups; never run parallel delegations writing the same `cwd`.
- When the main Agent itself has user-granted permission and needs a Hub MCP subagent to run shell/write operations, it MUST pass `permission_mode` (e.g. `"bypassPermissions"`) in the Hub MCP call; never grant more than the main Agent's own permissions; default `acceptEdits` only allows file edits.
- Always prefix subagent `Role`/labels with their provider/route (e.g. `[WorkBuddy] Auth Fixer`, `[WorkBuddy] Code Reviewer`).
```

### License

Apache License 2.0 — see [LICENSE](./LICENSE).

---

## 中文

Antigravity Desktop（>=2.41，按结构族与能力探测兼容）**Subject Harness** 与悬浮 HUD 附加层。如已配置 DeepSeek 模型，其用量会同时显示在胶囊和悬浮窗。可将子智能体任务统一路由到 DeepSeek、WorkBuddy CLI、OpenRouter、Ollama 或自定义 OpenAI 兼容接口，并提供悬浮胶囊/面板、供应商优先顺序调度、实时速率与消耗统计、系统级 DPAPI 密钥加密存储及四层自动上下文压缩。

### 运行环境与依赖

- **系统**：Windows 10/11（主力支持；核心补丁含 macOS/Linux 脚本）
- **Antigravity Desktop**：>=2.41（AST/能力自检，升级后可运行 `npm run adapt:live`）
- **Node.js**：>= 20
- **可选（WorkBuddy CLI）**：`@tencent-ai/codebuddy-code`（`npm i -g @tencent-ai/codebuddy-code`）

其余 Node 依赖均定义在 `package.json` 中，执行 `npm install` 自动安装。

### 安装与部署

```bash
npm install
npm run build
npx vitest run
```

关闭 Antigravity 后执行部署并校验：

```bash
node scripts/deploy.mjs
node scripts/hash_check.mjs   # 首行输出 MATCH 即部署一致
```

重新打开 Antigravity，点击左下角悬浮胶囊即可打开 **Subject Harness**。在各供应商卡片底部的 **Connection** 中填写 API Key（经系统 `safeStorage` 加密保存，不落明文）或点击 **Login ↗** 完成 WorkBuddy CLI 无头登录。

### 项目自动验收（较大的项目建议设置）

给 Hub 指定一条能证明项目正常的命令。设置后，子代理的工作要通过这条命令才算完成。

```bash
node scripts/hub-verify.mjs set "C:\项目路径" "npm run build && npm test" --timeout 600
node scripts/hub-verify.mjs run "C:\项目路径"
node scripts/hub-verify.mjs list
node scripts/hub-verify.mjs remove "C:\项目路径"
```

- **多任务（`submit_and_wait`）**：全部写任务完成后运行一次，因为各任务共用一个目录，中途可能本来就编译不过。失败时，把输出里提到的文件所属的任务退回去修（最多 2 次）；仍不通过则以 `ESCALATION` 结束，代码为 `VERIFY_FAILED`、`VERIFY_TIMEOUT` 或 `VERIFY_ERROR`。续跑时会重新验收。
- **单个写任务（`delegate_heavy_subagent`）**：每次改动了文件就运行一次。
- **没有设置命令**：结果里会写明 `not_configured`，此时是否完成只看子代理的报告和文件改动。
- 设置保存在 `<dataDir>/hub/verify.json`，不在项目里，所以下载来的仓库无法决定 Hub 执行什么。修改后无需重启。命令以你的用户权限运行。
- 主 Agent 自己直接改的内容（Auto 轻量档、Solo）不在验收范围内；验收的可靠程度取决于测试本身。`changedChecks` 会列出子代理改过的测试或构建配置，请自行检查。

### 正常运行所需的全局规则

为避免主智能体绕过本 Hub 直接消耗主模型额度，请在 Antigravity 全局规则中加入以下约束（部署时也会自动同步内置插件规则 `plugin/antigravity-subagent-hub/rules/AGENTS.md`）：

```markdown
# Subject Harness 路由规则
- 主 Agent 是核心思考与决策主体：需求理解、架构/方案设计、任务拆解、风险判断、结果审阅、验收与最终决策必须由主 Agent 亲自完成，不得把主要思考或核心决策外包给 subagent；subagent 只作为执行臂完成边界清晰的具体任务，并返回结果由主 Agent 审阅决策。
- 主 Agent 必须使用本项目 `antigravity-subagent-hub` 控制所有 subagents：所有子智能体派发/控制必须走 `subagent-hub` MCP 工具（`mcp_subagent-hub_*`：`offload_fast_task` / `delegate_heavy_subagent` / `abort_subagent`），禁止绕过本项目。
- 除单人模式（`AGY_SOLO=1` 或用户明确要求自己写）和自动模式的轻量档外，所有委派/执行任务（编码、改文件、调试、测试、调研、文件处理）必须通过 `subagent-hub` MCP 工具（`mcp_subagent-hub_*`）派发：重任务/多步写文件用 `delegate_heavy_subagent`，短小只读文本用 `offload_fast_task`。
- 禁止用原生 `invoke_subagent` 派发执行/编码/文件任务：它无法路由 WorkBuddy `cli_subagent` 候选，且 `inherit` / `pro` / `flash` / `flash_lite` 会消耗父模型额度；唯一保留例外：`invoke_subagent(TypeName: "browser")` 用于浏览器 UI 任务。
- 在 **Auto（自动）** 模式（新安装默认）下，每个对话从轻量档开始：主 Agent 直接动手，只派发大量阅读或可独立拆出的大块工作。用户要求（例如“按大工程做”）、直接改动超过 5 个文件、测试或构建连续失败 2 次、或 `submit_and_wait` 收到 2 个以上写任务时，Hub 会把该对话升为工程档，此后写任务必须走 Hub；不得自行降档。
- 在 **Demiurge** 模式下强制使用工具：每个可执行回合必须先调用 Hub MCP 工具（只读/调研/测试用 `offload_fast_task`，写任务用带 Contract v1 packet 的 `delegate_heavy_subagent`，2 个以上并行任务用 `submit_and_wait`），再处理结果；不得凭记忆自答或先自行推理替代工具结果，也不得用内置 `read_file`/`edit_file`/`write_file`/`run_command`/`run_workflow` 做任务；工作区 Hook 会在 Hub 处于 Demiurge 模式时拦截直接 I/O。
- 禁止 `define_subagent`；禁止直接指定 `Model: "deepseek"`、`deepseek-*` provider 或已保存的 DeepSeek 自定义模型（Hub MCP 的 WorkBuddy 路由按正常规则使用）。
- 遵守 HUD 路由锁与模型/思考档位设置；追问时沿用 `session_id` 续用；同一 `cwd` 不并行执行会写文件的委派。
- 当主 Agent 本身已获得用户授予的权限、且需要 Hub MCP 子智能体执行 shell/写文件操作时，必须在 Hub MCP 调用中传入 `permission_mode`（如 `"bypassPermissions"`）；不得授予超过主 Agent 自身的权限；默认 `acceptEdits` 仅允许文件编辑。
- 所有子智能体 `Role`/标签统一带供应商/路由前缀（如 `[WorkBuddy] Auth Fixer`、`[WorkBuddy] Code Reviewer`），便于一眼区分。
```

### 开源协议

本项目采用 **Apache License 2.0** 协议，详见 [LICENSE](./LICENSE)。
