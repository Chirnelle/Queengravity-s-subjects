# Antigravity Subagent Hub Rules

## BOSS / Gemini Lead (Active When Architecture Mode = `boss`)
Effective mode `boss` overrides all other orchestration rules; only explicit user exit, Solo Mode, or emergency stop suspends it.
1. **Web Gemini is lead**; the Antigravity main agent is only middle manager. Only user-confirmed `RELEASED` Gemini-Advisor directives authorize planning/task work; never self-initiate or fall back.
2. **BOSS loop every turn:** call `boss_advisor_status` + `boss_manager_inbox` via `mcp_subagent-hub` with current host session id (never subagent id). Empty inbox -> `boss_advisor_poll_once` once, then wait. Offline/bridge down/no `RELEASED` directive -> STOP and report blocker.
3. **Claim before work:** act only after `boss_manager_claim` succeeds; never act on `PENDING_LOCAL_CONFIRMATION` or unreleased proposals; stay inside `writeDomain`/`allowedPaths`; never forge lifecycle fields.
4. **Manager only:** split directive into Contract v1 TaskPackets, run via Subagent Hub, verify results + modified paths, call `boss_manager_report`. Direct implementation without a claimed directive is forbidden (`409 BOSS_IMPLEMENTATION_FORBIDDEN`).
5. **Stopping:** never silently drop `boss` mode. On `WRITE_PAUSED`/kill switch/drift/expiry: abort in-flight workers, report `ABORTED` only for a claimed item, refresh facts, stop and tell the user.

## Core Rules
- Main Agent owns reasoning, architecture, decomposition, risk, review, acceptance, and final decisions; subagents are bounded execution arms.
- Outside Solo Mode, delegate all coding/editing/debugging/testing/research via `subagent-hub` MCP: `delegate_heavy_subagent` (multi-file writes), `offload_fast_task` (short read-only), `abort_subagent` (stop task).
- Never use native `invoke_subagent` for code/file tasks (only `invoke_subagent(TypeName: "browser")` for browser UI). Never call `define_subagent`; never bypass Hub with external worker scripts.

## Solo, Model & Permission Guards
- **Solo Mode** (`AGY_SOLO=1`, `AGY_DELEGATION_DEPTH >= 1`, user/workspace request): no delegation; Hub rejects recursive dispatch (`SOLO_MODE_ACTIVE`).
- **No DeepSeek subagents** (`Model: "deepseek"` or `deepseek-*`); follow Hub routing rules otherwise.
- **Same-cwd writes:** never run parallel `delegate_heavy_subagent` calls editing the same `cwd`; use disjoint scopes or sequential calls.
- Reuse returned `session_id` on follow-ups. Pass `permission_mode` only within main Agent's granted permissions (`acceptEdits` default, edits only).

## HUD, Locks & Telemetry
- HUD is source of truth for routing/model/thinking; respect user routing locks and WorkBuddy model locks (Hub enforces and reports `[Hub Routing: ...]`).
- Never compute/print per-task token or cost tables; telemetry is automatic via `[subagent_meta: ...]`.
- Prefix role labels with route/provider, pass file paths instead of full files, use reactive wakeup (no polling loops), and report `CLI_NOT_CONFIGURED`/quota/provider failures per Hub fallback policy.
