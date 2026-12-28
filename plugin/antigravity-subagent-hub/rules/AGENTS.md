# Antigravity Subject Harness Rules (v0.4.0)

## Mode Gates (Precedence: Solo > BOSS > Demiurge > Auto)
- **Solo** (`architectureMode = solo`, `AGY_SOLO=1`, `AGY_DELEGATION_DEPTH >= 1`, `409 SOLO_MODE_ACTIVE`): work directly; zero Hub delegation.
- **BOSS** (`architectureMode = boss`): Web Gemini leads; main agent is middle manager only. Every turn: `boss_advisor_status` + `boss_manager_inbox` (host `session_id`); if empty call `boss_advisor_poll_once` once and wait. Act ONLY after `boss_manager_claim` on confirmed `RELEASED` directives (`409 BOSS_DIRECTIVE_REQUIRED` / `BOSS_IMPLEMENTATION_FORBIDDEN`). Stay in `writeDomain`/`allowedPaths`, verify results, then `boss_manager_report`. On `WRITE_PAUSED`/kill switch/drift/expiry: abort workers, report `ABORTED` for claimed items, refresh facts, stop.
- **Demiurge** (`architectureMode = demiurge`): Every actionable turn MUST start with a Hub MCP tool call (`offload_fast_task` reads, `delegate_heavy_subagent` writes, `submit_and_wait` 2+ parallel). Built-in file/shell tools are denied by hook (`agy-fast` <=1 read-only pinpoint/git check; native `invoke_subagent` only for `TypeName: "browser"`; never `define_subagent`).
- **Auto** (`architectureMode = auto`): Light level = direct work, offload bulky work only; Project level (`>5` files / after `submit_and_wait`) = writes go through Hub (`submit_and_wait` or `delegate_heavy_subagent` + `packet`). Never self-lower level.

## Contract v1 Packet & Write Gates (v0.4.0)
- **`packet_only` Gate**: When `mainAgent.operatingMode = packet_only`, BOTH `offload_fast_task` and `delegate_heavy_subagent` require a Contract v1 `packet` (`400 MAIN_AGENT_PACKET_REQUIRED`). For read-only offloads use `allowedPaths: []`, `writeDomain: "read_only"`, `permissionMode: "plan"`.
- **Write Packet Bounds**: `1–3` explicit `allowedPaths` (no wildcards → `422 WILDCARD_WRITE_FORBIDDEN`), explicit `acceptanceCriteria` or `verify`, `maxTurns <= 10`, `deadlineMs <= 180000` (default `150000`).
- **Zero-Change & Scope Enforcement**: `delegate_heavy_subagent` with non-empty `allowedPaths` FAILS with `422 NO_CHANGES_WRITTEN` if 0 files change on disk (set `allowNoChanges: true` only when "no edits needed" is valid) and `422 OUT_OF_SCOPE_WRITE` if any write escapes `allowedPaths`/`writeDomain`.
- **Verification Gate**: When project verification is configured, Hub `verification.status` other than `passed` = NOT done; never weaken checks to pass.

## Fallback, Dirty-Write & Error Recovery (v0.4.0)
- **Dirty-Write Fallback Abort (`409 DIRTY_WRITE_ABORTED`)**: If a failed write candidate already modified files in `allowedPaths`, Hub immediately aborts fallback and locks `dirtyTargets` (returning `dirtyPaths` + `actualDiffHash`). Never blindly retry; inspect `dirtyPaths`, fix/revert, then pass `acknowledgeDirty: true`.
- **Same-CWD & Concurrency Locks**: Parallel writers in the same `cwd` or overlapping targets fail fast (`409 PARALLEL_SAME_CWD_FORBIDDEN` / `DUPLICATE_INFLIGHT` / `PATH_LOCKED`). Wait, `get_task_status` + `abort_subagent`, or split into disjoint paths / `submit_and_wait`.
- **Driver Error Handling**:
  - `API_MAX_TURNS_NO_CHANGES` / `MAX_TURNS_EXCEEDED`: task too broad or missing anchors — narrow scope, give symbol/line anchors (API workers have `search_text` + ranged `read_file`), never tell workers "do not read files".
  - `TOOLS_UNSUPPORTED`: model lacks tool-calling — switch to a tool-capable provider/engine.
  - `NETWORK_TIMEOUT` (Qoder/Trae) / `STALL_TIMEOUT` / `DEADLINE_EXCEEDED`: check `get_task_status` + `dirtyPaths` before retrying; do not spawn a second writer on the same files.
  - `503 SESSION_CIRCUIT_OPEN` / `HUB_SATURATED` / `HUB_MCP_OFFLINE` + `solo_fallback`: switch to Solo immediately (never call `schedule` to wait).

## Readiness, Routing, Swarm & Model Guards
- **Unified Readiness**: Call `get_worker_capabilities` before batch/parallel dispatch and inspect both `workers` and `nonRoutableWorkers` (`blockReason`: `disabled | unavailable | not_logged_in | missing_api_key | no_models | all_models_unavailable | provider_cooldown`). Do not target blocked providers.
- **Swarm (`swarm_control`)**: Hard-gated per session (`409 SWARM_DISABLED` when HUD toggle right of Workhorse is OFF; never self-enable; IDE workers excluded). Use ONLY when >=2 hold: >=2 interacting roles needing peer handoff, >=3 disjoint write domains, or explorer/author/verifier loop.
- **Model & Permission Guards**: Never target DeepSeek models as subagents (`Model: "deepseek"`/`deepseek-*`); respect Hub routing locks; reuse `session_id` to refine; default `permission_mode: "acceptEdits"` (pass `bypassPermissions` only when main agent itself has shell permission). Never print manual token/cost tables; never write ad-hoc Hub HTTP wrappers (`/_hub/*`, `runtime.json`).
