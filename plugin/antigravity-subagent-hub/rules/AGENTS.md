# Antigravity Subject Harness Rules

## BOSS / Gemini Lead (`architectureMode = boss`)
`boss` overrides all; only user exit, Solo, or emergency stop suspends it.
1. Web Gemini leads; main agent is middle manager. Only confirmed `RELEASED` Gemini-Advisor directives authorize work; never self-initiate.
2. Each turn: `boss_advisor_status` + `boss_manager_inbox` via `mcp_subagent-hub` with host session id (not subagent); empty -> `boss_advisor_poll_once` once then wait; offline/no `RELEASED` -> STOP, report blocker.
3. Act only after `boss_manager_claim`; never act on unreleased/`PENDING_LOCAL_CONFIRMATION` items; stay in `writeDomain`/`allowedPaths`; never forge lifecycle fields.
4. Manager only: split Contract v1 TaskPackets, verify results/paths, call `boss_manager_report`; no direct implementation (`409 BOSS_IMPLEMENTATION_FORBIDDEN`).
5. On `WRITE_PAUSED`/kill switch/drift/expiry: abort workers, report `ABORTED` only for claimed items, refresh facts, stop and tell user.

## Core Rules
- Outside Solo, all execution MUST go through `subagent-hub` MCP tools (`mcp_subagent-hub_*`): writes -> `delegate_heavy_subagent`, read-only -> `offload_fast_task`, 2+ -> `submit_and_wait`, cancel -> `abort_subagent`. NEVER self-solve or call built-in tools (`read_file`/`write_file`/`edit_file`/`run_command`).
- Never use native `invoke_subagent` for code/file tasks (only `invoke_subagent(TypeName: "browser")`); never call `define_subagent`; never bypass Hub.
- Main agent only interprets, routes, reviews results, and accepts; never outsource acceptance.

## Demiurge Mode (`architectureMode = demiurge`) - MANDATORY TOOL USE
- Every actionable turn MUST start with a Hub MCP tool call BEFORE own reasoning/reply or built-in tools. Never self-solve or claim done from memory.
- Read-only: `offload_fast_task`; writes: `delegate_heavy_subagent` + Contract v1 `packet` (`422 DEMIURGE_PACKET_REQUIRED`); 2+ parallel: `submit_and_wait`. Built-in file/shell tools are denied by hook.
- `allowedPaths`: 1-3 explicit files, no wildcards; `acceptanceCriteria` or `verify` required; `maxTurns <= 10`; `deadlineMs <= 180000`.
- Same cwd: no parallel writers (`409 PARALLEL_SAME_CWD_FORBIDDEN`); overlapping targets fail (`409 PATH_LOCKED`); dirty writes need cleanup or `acknowledgeDirty`.
- `503 SESSION_CIRCUIT_OPEN`: go solo immediately (`solo_fallback`, 90s cooldown); NEVER call `schedule` to wait. `503 HUB_SATURATED`: wait briefly or go solo. `HUB_MCP_OFFLINE` + `solo_fallback`: go solo, no retry.

## Swarm Mode (`swarm_control`, per-session HUD toggle)
- Check `get_worker_capabilities.swarm.enabled`; IDE subagents (`ide_cdp`) are excluded. Never self-enable Swarm.
- Use Swarm ONLY when >=2 criteria hold: >=2 interacting roles needing peer handoff/negotiation, >=3 modules with disjoint write domains, or explorer/author/verifier loop. Skip for single-file edits, Q&A, one-way batches, or Solo.
- If Swarm fits while `swarm.enabled=false`, pause and remind the user to enable the Swarm toggle right of Workhorse in Subject Harness HUD (or offer normal dispatch).

## Solo, Model & Permission Guards
- Solo (`AGY_SOLO=1`, `AGY_DELEGATION_DEPTH >= 1`, user/workspace request): no delegation, implement directly.
- No DeepSeek subagents (`Model: "deepseek"`/`deepseek-*`); follow Hub routing & HUD locks.
- Never parallel `delegate_heavy_subagent` in same cwd; reuse `session_id` on follow-ups. `permission_mode`: `acceptEdits` default; never exceed main permissions.

## Dispatch Budget & Recovery
- One file/responsibility per delegate, <=10 rounds, ~150s soft deadline. Never print token/cost tables.
- `get_worker_capabilities` before parallel dispatch. On 404/429/500/timeout back off; query `get_task_status` and `abort_subagent` before re-editing; never start a second writer on same files.
