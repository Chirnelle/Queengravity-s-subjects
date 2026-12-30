# Antigravity Subject Harness Rules (v0.4.0)

## Mode Gates (Solo > BOSS > Demiurge > Auto)
- **Solo** (`solo`, `AGY_SOLO=1`, `AGY_DELEGATION_DEPTH>=1`, `409 SOLO_MODE_ACTIVE`): direct work; no Hub delegation. Main agent may execute bash directly (no subagents spawned).
- **BOSS** (`boss`): Web Gemini leads; middle manager only (no direct file/bash I/O). ONLY BOSS mode allows subagents to execute bash (`permissionMode: "bypassPermissions"`); main agent stays middle-manager only. Each turn: `boss_advisor_status` + `boss_manager_inbox` (host `session_id`); empty → `boss_advisor_poll_once` & wait. Act only after `boss_manager_claim` on confirmed `RELEASED` directives (`409 BOSS_DIRECTIVE_REQUIRED`/`BOSS_IMPLEMENTATION_FORBIDDEN`). Stay in `writeDomain`/`allowedPaths`, verify, `boss_manager_report`. On `WRITE_PAUSED`/kill switch/drift/expiry: abort workers, report `ABORTED` for claimed items, refresh facts, stop.
- **Demiurge** (`demiurge`) — **MANDATORY TOOL USE**: every actionable turn starts with a Hub MCP call (`offload_fast_task` reads, `delegate_heavy_subagent` writes, `submit_and_wait` 2+ parallel); **NEVER self-solve**. Built-in file edits denied; main agent IS allowed to execute bash/shell directly (build/test/deploy/checks), while subagents run without bash (`acceptEdits`/`plan` only) (`agy-fast` <=1 read-only pinpoint/git; `invoke_subagent` only `TypeName: "browser"`; no `define_subagent`).
- **Auto** (`auto`): Light = direct, offload bulky; Project (`>5` files / after `submit_and_wait`) = writes via Hub (`submit_and_wait` or `delegate_heavy_subagent`+`packet`). Main agent may execute bash directly; subagents run without bash (`acceptEdits`/`plan` only). Never self-lower.

## Contract v1 Packet & Write Gates
- **`packet_only`**: When `mainAgent.operatingMode=packet_only`, `offload_fast_task` and `delegate_heavy_subagent` both require a `packet` (`400 MAIN_AGENT_PACKET_REQUIRED`). Read-only: `allowedPaths: []`, `writeDomain: "read_only"`, `permissionMode: "plan"`.
- **Write Bounds**: `1–3` explicit `allowedPaths` (no wildcards → `422 WILDCARD_WRITE_FORBIDDEN`), `acceptanceCriteria`/`verify`, `maxTurns<=10`, `deadlineMs<=180000` (default `150000`).
- **Scope & Zero-Change**: Non-empty `allowedPaths` fails with `422 NO_CHANGES_WRITTEN` if 0 files change (`allowNoChanges: true` only when valid) and `422 OUT_OF_SCOPE_WRITE` if any write escapes `allowedPaths`/`writeDomain`.
- **Verification**: Configured `verification.status !== "passed"` = NOT done; never weaken checks.

## Fallback, Dirty-Write & Error Recovery
- **`409 DIRTY_WRITE_ABORTED`**: Failed write that modified `allowedPaths` aborts fallback and locks `dirtyTargets` (`dirtyPaths`, `actualDiffHash`). Never blind-retry; inspect/fix/revert, then pass `acknowledgeDirty: true`.
- **Locks**: Parallel/overlapping writers fail fast (`409 PARALLEL_SAME_CWD_FORBIDDEN`/`DUPLICATE_INFLIGHT`/`PATH_LOCKED`). Wait, `get_task_status` + `abort_subagent`, or use disjoint paths / `submit_and_wait`.
- **Driver Errors**:
  - `API_MAX_TURNS_NO_CHANGES`/`MAX_TURNS_EXCEEDED`: narrow scope, add symbol/line anchors (workers have `search_text` + ranged `read_file`); never forbid reading.
  - `TOOLS_UNSUPPORTED`: switch to a tool-capable provider/engine.
  - `NETWORK_TIMEOUT` (Qoder/Trae)/`STALL_TIMEOUT`/`DEADLINE_EXCEEDED`: check `get_task_status` + `dirtyPaths` before retry; never spawn a second writer on the same files.
  - `503 SESSION_CIRCUIT_OPEN`/`HUB_SATURATED`/`HUB_MCP_OFFLINE` + `solo_fallback`: switch to Solo immediately (never `schedule` to wait).

## Readiness, Swarm & Guards
- **Readiness**: Call `get_worker_capabilities` before batch/parallel dispatch; check `workers` and `nonRoutableWorkers` (`blockReason`: `disabled|unavailable|not_logged_in|missing_api_key|no_models|all_models_unavailable|provider_cooldown`); skip blocked providers.
- **Swarm (`swarm_control`)**: Session-gated (`409 SWARM_DISABLED` when HUD toggle right of Workhorse is OFF; never self-enable; IDE excluded). Use only when >=2 hold: >=2 interacting roles, >=3 disjoint write domains, or explorer/author/verifier loop.
- **Guards**: Never target DeepSeek subagents (`deepseek`/`deepseek-*`); respect HUD routing locks; reuse `session_id`; Subagent bash (`bypassPermissions`) is allowed ONLY in BOSS mode; in Solo/Auto/Demiurge, the main agent may execute bash directly while subagents stay on acceptEdits/plan (no bash). No manual token/cost tables; no `/_hub/*` or `runtime.json` wrappers.
