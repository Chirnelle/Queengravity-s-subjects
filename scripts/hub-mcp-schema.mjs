#!/usr/bin/env node
/**
 * Contract v1 §6 — static, self-describing tool schema for the unified subagent hub.
 *
 * Pure functions only: no I/O, no network, no secrets. The schema is intentionally
 * static: routing args (engine / tier / workbuddy_model) are always advertised so
 * cached host schemas never reject a valid call after the user changes a lock.
 * The live routing scope is reported on every tool response via
 * `[Hub Routing: ...]` (see formatHubRoutingStatus).
 */

export const HUB_TOOL_NAMES = ['offload_fast_task', 'delegate_heavy_subagent', 'abort_subagent'];
export const HUB_ORCHESTRATOR_TOOL_NAMES = ['submit_and_wait', 'get_worker_capabilities', 'read_manifest'];

const THINKING_LEVELS = ['off', 'low', 'medium', 'high'];
const WORKBUDDY_PERMISSION_MODES = ['acceptEdits', 'bypassPermissions', 'default', 'plan', 'dontAsk', 'auto'];

const OFFLOAD_DESCRIPTION =
  'Run one short, cheap, read-mostly task on the hub fast path (tier free_first / cheap_workhorse). ' +
  'Use it for summarising, extracting, translating, formatting or drafting text. ' +
  'It cannot edit files in your workspace and cannot use your tools. ' +
  'Pass the returned session_id to a later call to refine the same subagent session.';

const DELEGATE_DESCRIPTION =
  'Delegate one large, multi-step task to a heavy subagent (tier workbuddy_cli or WorkBuddy sources workbuddy-cn / workbuddy-intl when configured). ' +
  'Use it for long reasoning, code review or multi-file analysis that would otherwise fill the main context. ' +
  'Never run two delegations that write the same cwd in parallel. ' +
  'Pass the returned session_id to refine the same session instead of restating the whole task.';

const ABORT_DESCRIPTION =
  'Abort one running subagent task by its task_id. Use the task_id from the [subagent_meta: ...] footer of a previous call.';

function stringProperty(description, extra = {}) {
  return { type: 'string', description, ...extra };
}

function baseProperties() {
  return {
    prompt: stringProperty('Self-contained task description for the subagent.', { minLength: 1, maxLength: 65536 }),
    context: stringProperty('Optional explicit text context to send with the task.', { maxLength: 65536 }),
    packet: {
      type: 'object',
      description: 'Optional REQ-015 Contract v1 TaskPacket (req-015-contract-v1). When provided the hub validates writeDomain/allowedPaths/permissionMode, enforces Solo/DeepSeek guards, derives prompt/files/cwd and returns a structured SubagentReport.',
    },
    files: {
      type: 'array',
      description: 'Optional absolute file paths the subagent may read.',
      items: { type: 'string', minLength: 1 },
      maxItems: 64,
    },
    thinking_level: {
      type: 'string',
      description: 'Optional thinking level override.',
      enum: [...THINKING_LEVELS],
    },
    permission_mode: {
      type: 'string',
      description:
        'Optional WorkBuddy CLI permission authorization for this task; main agent may pass bypassPermissions (or dontAsk/auto) only when it itself already has permission for shell/file operations; default acceptEdits allows file edits only and blocks Bash/PowerShell in non-interactive mode; never grant more than the main agent has.',
      enum: [...WORKBUDDY_PERMISSION_MODES],
    },
    cwd: stringProperty('Optional workspace directory. Never run parallel writes against the same cwd.'),
  };
}

/** Shared static routing properties advertised on both entry tools. */
function addRoutingProperties(properties) {
  properties.engine = stringProperty(
    'Optional routing engine target (for example workbuddy-cn, workbuddy-intl, workbuddy, workbuddy_cli or a tier id). The hub applies it only in Agent Auto mode and ignores it while user routing is locked.',
  );
  properties.tier = stringProperty(
    'Optional tier hint, for example free_first or cheap_workhorse; legacy workbuddy aliases are accepted. Ignored while user routing is locked.',
  );
  properties.workbuddy_model = stringProperty(
    'Optional WorkBuddy model (workbuddy-cn / workbuddy-intl sources). The hub ignores it when automatic model switching is off or routing is locked.',
  );
  properties.session_id = stringProperty('Session id from a previous call to refine the same subagent session.');
  return properties;
}

function offloadTool() {
  const properties = addRoutingProperties(baseProperties());
  return {
    name: 'offload_fast_task',
    description: OFFLOAD_DESCRIPTION,
    inputSchema: { type: 'object', properties, anyOf: [{ required: ['prompt'] }, { required: ['packet'] }], additionalProperties: false },
  };
}

function delegateTool() {
  const properties = addRoutingProperties(baseProperties());
  return {
    name: 'delegate_heavy_subagent',
    description: DELEGATE_DESCRIPTION,
    inputSchema: { type: 'object', properties, anyOf: [{ required: ['prompt'] }, { required: ['packet'] }], additionalProperties: false },
  };
}

function abortTool() {
  return {
    name: 'abort_subagent',
    description: ABORT_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: { task_id: stringProperty('Exact task_id returned by a previous hub call.', { minLength: 1, maxLength: 256 }) },
      required: ['task_id'],
      additionalProperties: false,
    },
  };
}

function collectWorkbuddySourceStates(snapshot) {
  const state = snapshot?.state;
  const map = state?.workbuddySources;
  const entries = [];
  if (map && typeof map === 'object' && !Array.isArray(map)) {
    for (const [key, value] of Object.entries(map)) {
      if (value && typeof value === 'object') entries.push(value);
      void key;
    }
    if (!Object.prototype.hasOwnProperty.call(map, 'workbuddy-cn') && state?.workbuddy && typeof state.workbuddy === 'object') {
      entries.unshift(state.workbuddy);
    }
  }
  if (entries.length === 0 && state?.workbuddy && typeof state.workbuddy === 'object') {
    entries.push(state.workbuddy);
  }
  return entries;
}

/**
 * One-line live routing status appended to hub tool responses (and embedded in
 * structured error payloads). Derived from the live snapshot fetched for the call.
 */
export function formatHubRoutingStatus(snapshot, result = null) {
  const routing = snapshot?.state?.routing;
  const locked = Boolean(routing && routing.allowAgentPickEngine === false);
  const lockedTargetRaw = typeof routing?.lockedTarget === 'string' ? routing.lockedTarget.trim() : '';
  const lockedTarget =
    lockedTargetRaw && !['auto', 'unlock', 'none'].includes(lockedTargetRaw.toLowerCase())
      ? lockedTargetRaw
      : '';
  const provider = typeof result?.provider === 'string' ? result.provider.trim() : '';
  const model = typeof result?.model === 'string' ? result.model.trim() : '';
  const workbuddySources = collectWorkbuddySourceStates(snapshot);
  const modelLocked =
    workbuddySources.length > 0 &&
    workbuddySources.every((workbuddy) => workbuddy && workbuddy.allowAutoModelSwitch === false);

  if (locked) {
    const destination =
      provider && lockedTarget && provider !== lockedTarget
        ? `${lockedTarget} -> ${provider}${model ? `/${model}` : ''}`
        : `${provider || lockedTarget || 'locked'}${model ? `/${model}` : ''}`;
    return `[Hub Routing: Locked -> ${destination} | Agent args ignored${modelLocked ? ' | WorkBuddy model locked' : ''}]`;
  }

  const scope = lockedTarget ? `Agent Auto (${lockedTarget})` : 'Agent Auto';
  const actual = provider ? ` -> ${provider}${model ? `/${model}` : ''}` : '';
  return `[Hub Routing: ${scope}${actual}${modelLocked ? ' | WorkBuddy model locked' : ''}]`;
}

/** Fresh, unshared static tool descriptors (snapshot intentionally ignored). */
export function buildHubTools(_snapshot) {
  return [offloadTool(), delegateTool(), abortTool()];
}

function submitAndWaitTool() {
  return {
    name: 'submit_and_wait',
    description:
      'Submit a DAG of isolated worker tasks to the orchestrator hub and long-poll (25s chunks with MCP progress heartbeats) until completion, escalation, abort, or timeout. ' +
      'Returns a bounded <=10,000-char JSON wait result with manifests, escalations and REQ-006 stats (mainWakeups, rpcRounds, bytesReturnedToMain, savedTokensEst).',
    inputSchema: {
      type: 'object',
      properties: {
        dag: {
          type: 'object',
          description: 'Orchestrator DagSpec object: { goal, tasks: DagTaskNode[], maxParallel?, maxWaitMs?, runId? }.',
        },
        goal: stringProperty('Short goal when building the DAG from tasks instead of passing dag.', { maxLength: 4000 }),
        tasks: {
          type: 'array',
          description: 'DAG task nodes (taskId, title, objective, dependsOn, tier, mode, writeDomain, allowedPaths, inputUris, outputUri, acceptanceCriteria).',
          items: { type: 'object' },
        },
        maxParallel: { type: 'integer', description: 'Maximum concurrently running tasks.', minimum: 1, maximum: 64 },
        maxWaitMs: { type: 'integer', description: 'Optional server-side run wait budget in milliseconds.', minimum: 0 },
        timeout_ms: {
          type: 'integer',
          description: 'Client-side overall long-poll budget in milliseconds (default 600000, max 600000).',
          minimum: 0,
          maximum: 600000,
        },
      },
      anyOf: [{ required: ['dag'] }, { required: ['goal', 'tasks'] }],
      additionalProperties: false,
    },
  };
}

function getWorkerCapabilitiesTool() {
  return {
    name: 'get_worker_capabilities',
    description: 'Inspect orchestrator worker slots, tier counts, cooldowns, architecture mode, peer-review policy and live routing priority (free_first / provider priority).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  };
}

function readManifestTool() {
  return {
    name: 'read_manifest',
    description: 'Read one bounded task manifest (<=1024 bytes) from an orchestrator run blackboard.',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: stringProperty('Exact orchestrator run id.', { minLength: 1, maxLength: 128 }),
        task_id: stringProperty('Exact DAG task id.', { minLength: 1, maxLength: 128 }),
      },
      required: ['run_id', 'task_id'],
      additionalProperties: false,
    },
  };
}

/** Fresh orchestrator-profile descriptors (legacy three tools stay unchanged). */
export function buildOrchestratorTools(_snapshot) {
  return [submitAndWaitTool(), getWorkerCapabilitiesTool(), readManifestTool()];
}

export function normalizeToolProfile(profile) {
  const raw = typeof profile === 'string' ? profile.trim().toLowerCase() : '';
  if (raw === 'orchestrator' || raw === 'all' || raw === 'legacy') return raw;
  return 'legacy';
}

export function buildHubToolsForProfile(profile, snapshot) {
  const resolved = normalizeToolProfile(profile);
  if (resolved === 'orchestrator') return buildOrchestratorTools(snapshot);
  if (resolved === 'all') return [...buildHubTools(snapshot), ...buildOrchestratorTools(snapshot)];
  return buildHubTools(snapshot);
}

/** Concise static routing guide injected as MCP server instructions. */
export function buildHubInstructions(_snapshot, profile = 'legacy') {
  const resolved = normalizeToolProfile(profile);
  const legacy = [
    'Unified subagent hub. Two entry points:',
    '- offload_fast_task: short, cheap, read-mostly work (summarise, extract, translate, draft).',
    '- delegate_heavy_subagent: large multi-step reasoning or review that would fill the main context.',
    'Rules:',
    '- Main agent owns architecture, risk judgment, review, and final acceptance; subagents are bounded execution arms only.',
    '- Never bypass the hub via native invoke_subagent (except browser) or external worker scripts, and never target DeepSeek models as subagents.',
    '- Always pass the returned session_id to refine the same session instead of restating the task.',
    '- Never run parallel delegations that write the same cwd (enforced at runtime by the hub gateway).',
    '- Pass permission_mode (for example bypassPermissions) only when the main agent itself has user-granted permission for shell/file operations; never grant more than the main agent has; default acceptEdits allows file edits only.',
    '- Use abort_subagent with the task_id from the [subagent_meta: ...] footer to stop a running task.',
    '- Every result ends with a [subagent_meta: ...] footer carrying task_id, session_id, provider, model and spent; do not print manual token/cost tables.',
    '- Routing arguments (engine, tier, workbuddy_model) are always accepted; the hub ignores them when user routing is locked or WorkBuddy auto model switching is off, and reports the live scope in a trailing [Hub Routing: ...] line.',
    '- Solo mode / nested delegation (AGY_SOLO=1 or AGY_DELEGATION_DEPTH>=1) blocks dispatch at runtime.',
  ].join('\n');
  if (resolved === 'legacy') return legacy;
  const orchestrator = [
    'Orchestrator hub profile. Entry points:',
    '- submit_and_wait: submit a DAG of isolated worker tasks and long-poll until completion/escalation/abort/timeout (bounded <=10,000 chars).',
    '- get_worker_capabilities: inspect worker slots, tier pools, architecture/peer-review state and routing priority.',
    '- read_manifest: read a single bounded task manifest from a run blackboard.',
    'Rules:',
    '- Prefer submit_and_wait for multi-task work; worker contexts are isolated and only compact manifests return to the main agent.',
    '- Do not poll in a loop; submit_and_wait performs 25s long-polls with progress heartbeats internally.',
    '- Respect writeDomain/allowedPaths on every task and review escalations before retrying.',
    '- Solo architecture blocks all dispatch with HTTP 409 SOLO_MODE_ACTIVE.',
  ].join('\n');
  return resolved === 'all' ? `${legacy}\n\n${orchestrator}` : orchestrator;
}
