"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.OrchestratorService = void 0;
exports.createTaskManagerWorkerExecutor = createTaskManagerWorkerExecutor;
exports.buildOrchestratorWorkerSlots = buildOrchestratorWorkerSlots;
exports.createOrchestratorService = createOrchestratorService;
/**
 * Plan A Step 2 — Hub integration adapters.
 *
 * Bridges the pure orchestrator kernel (`./dispatcher.ts`) to the live hub:
 *  - TaskManager for worker execution + isolated peer review
 *  - routingPlan for free_first / provider-priority ordered worker slots
 *  - Contract v1 sanitization + write-domain safety
 *  - WorkbuddyProfileLock capacity awareness
 *  - persistent blackboard store (atomic JSON/JSONL) or in-memory fallback
 *
 * Also provides `OrchestratorService`, the asynchronous run registry used by
 * `/_hub/orchestrator/*` HTTP routes and the long-poll MCP gateway.
 */
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const contractV1_1 = require("../contractV1");
const routingPlan_1 = require("../routingPlan");
const costRouter_1 = require("../costRouter");
const qoderTraeCli_1 = require("../drivers/qoderTraeCli");
const workbuddyProfiles_1 = require("../workbuddyProfiles");
const workspaceLock_1 = require("../workspaceLock");
const contextCompactor_1 = require("../contextCompactor");
const peerReviewGate_1 = require("./peerReviewGate");
const dispatcher_1 = require("./dispatcher");
const dag_1 = require("./dag");
const manifest_1 = require("./manifest");
const checkpoint_1 = require("./checkpoint");
const store_1 = require("./store");
const types_1 = require("./types");
function abortError() {
    const error = new Error('ABORTED');
    error.name = 'AbortError';
    return error;
}
function extractJsonObject(text) {
    const trimmed = (text || '').trim();
    if (!trimmed)
        return null;
    const candidates = [];
    candidates.push(trimmed);
    const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    if (fence?.[1])
        candidates.push(fence[1].trim());
    const first = trimmed.indexOf('{');
    const last = trimmed.lastIndexOf('}');
    if (first >= 0 && last > first)
        candidates.push(trimmed.slice(first, last + 1));
    for (const candidate of candidates) {
        try {
            const parsed = JSON.parse(candidate);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return parsed;
            }
        }
        catch {
            /* try next candidate */
        }
    }
    return null;
}
function extractChangedPathsFromText(text, task) {
    const parsed = extractJsonObject(text);
    if (!parsed || !Array.isArray(parsed.changedPaths))
        return [];
    const out = [];
    for (const raw of parsed.changedPaths) {
        if (typeof raw !== 'string' || !raw.trim())
            continue;
        const normalized = (0, contractV1_1.normalizeRelativePath)(raw.trim());
        if (!normalized)
            continue;
        if (task.allowedPaths.length > 0) {
            if (!(0, contractV1_1.isChangedPathAllowed)(normalized, task.writeDomain, task.allowedPaths))
                continue;
        }
        if (!out.includes(normalized))
            out.push(normalized);
        if (out.length >= 20)
            break;
    }
    return out;
}
function buildWorkerPrompt(task, ctx) {
    const lines = [
        'You are an isolated orchestrator worker executing one DAG task.',
        `Run ID: ${ctx.runId}`,
        `Task ID: ${task.taskId}`,
        `Title: ${task.title}`,
        `Execution mode: ${task.mode}`,
        '',
        'Objective:',
        task.objective,
        '',
        `Write domain: ${task.writeDomain}`,
    ];
    if (task.allowedPaths.length > 0) {
        lines.push(`Allowed paths: ${task.allowedPaths.join(', ')}`);
        lines.push('Modify files only inside the allowed paths. Do not touch paths outside the write domain.');
    }
    else {
        lines.push('Read-only task: do not modify workspace files.');
    }
    if (task.inputUris.length > 0) {
        lines.push('', 'Input artifacts:', ...task.inputUris.map((uri) => `- ${uri}`));
    }
    if (task.acceptanceCriteria.length > 0) {
        lines.push('', 'Acceptance criteria:', ...task.acceptanceCriteria.map((item) => `- ${item}`));
    }
    if (ctx.reviewFeedback) {
        lines.push('', 'Repair feedback from peer reviewer:');
        for (const blocker of ctx.reviewFeedback.blockers.slice(0, 3)) {
            lines.push(`- ${blocker}`);
        }
        if (ctx.reviewFeedback.summary)
            lines.push(ctx.reviewFeedback.summary);
    }
    const checkpointResume = ctx
        .checkpointResume;
    if (checkpointResume && typeof checkpointResume.prompt === 'string' && checkpointResume.prompt.trim()) {
        lines.push('', 'Checkpoint resume context:', checkpointResume.prompt.trim());
    }
    lines.push('', 'Finish with a concise summary of work completed and verification performed.');
    return (0, contractV1_1.sanitizeContractText)(lines.join('\n')).slice(0, 50000);
}
function buildReviewPrompt(input) {
    const lines = [
        'You are an independent peer reviewer. Do not modify files or run write operations.',
        'Review the executor output using ONLY the isolated blackboard data below.',
        '',
        `Task ID: ${input.task.taskId}`,
        `Title: ${input.task.title}`,
        `Objective:\n${input.task.objective}`,
        `Executor worker: ${input.executorWorkerId}`,
        `Review round: ${input.round}`,
        `Output URI: ${input.outputUri}`,
        `Diff hash: ${input.diffHash ?? '(none)'}`,
        `Changed paths: ${input.changedPaths.length ? input.changedPaths.join(', ') : '(none reported)'}`,
        '',
        'Acceptance criteria:',
        ...(input.acceptanceCriteria.length
            ? input.acceptanceCriteria.map((item) => `- ${item}`)
            : ['- Task objective completed and reported.']),
        '',
        'Executor summary:',
        input.summary,
        '',
        'Return STRICT JSON only (no markdown):',
        '{"verdict":"PASS"|"REJECT","blockers":["max 3 concise blockers"],"summary":"max 200 chars","costUsd":0.0}',
    ];
    return (0, contractV1_1.sanitizeContractText)(lines.join('\n')).slice(0, 50000);
}
function parseReviewerCostUsd(result, parsed) {
    if (parsed && typeof parsed.costUsd === 'number' && Number.isFinite(parsed.costUsd) && parsed.costUsd >= 0) {
        return parsed.costUsd;
    }
    const spent = typeof result.spent === 'string' ? result.spent : '';
    const match = /([0-9]+(?:\.[0-9]+)?)/.exec(spent);
    if (match) {
        const value = Number(match[1]);
        if (Number.isFinite(value) && value >= 0)
            return value;
    }
    return 0.001;
}
function createTaskManagerWorkerExecutor(options) {
    const tasks = options.tasks;
    const execute = async (task, worker, ctx) => {
        if (ctx.signal?.aborted)
            throw abortError();
        const prompt = buildWorkerPrompt(task, ctx);
        const engine = taskManagerEngineForWorker(worker);
        const isWrite = task.allowedPaths.length > 0;
        const resolveExistingDir = (candidate) => {
            if (!candidate || typeof candidate !== 'string')
                return undefined;
            const trimmed = candidate.trim();
            if (!trimmed || /^[a-z]+:\/\//i.test(trimmed))
                return undefined;
            try {
                const resolved = path.resolve(trimmed);
                if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory())
                    return resolved;
            }
            catch {
                /* ignore invalid path */
            }
            return undefined;
        };
        const localInputFiles = task.inputUris.filter((uri) => {
            if (typeof uri !== 'string' || !uri.trim() || /^[a-z]+:\/\//i.test(uri))
                return false;
            try {
                return path.isAbsolute(uri) && fs.existsSync(uri) && fs.statSync(uri).isFile();
            }
            catch {
                return false;
            }
        });
        const effectiveCwd = resolveExistingDir(options.cwd) ??
            resolveExistingDir(task.writeDomain) ??
            (localInputFiles.length > 0 ? resolveExistingDir(path.dirname(localInputFiles[0])) : undefined);
        const baseRequest = {
            prompt,
            signal: ctx.signal,
            ...(engine ? { engine } : {}),
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
            ...(localInputFiles.length > 0 ? { files: localInputFiles } : {}),
            ...(task.writeDomain && task.writeDomain.trim() ? { writeDomain: task.writeDomain.trim() } : {}),
            ...(isWrite ? { allowedPaths: [...task.allowedPaths], permissionMode: 'acceptEdits' } : { readOnly: true }),
        };
        const fn = task.tier === 'tier_fast' ? tasks.runOffload : tasks.runDelegate;
        if (typeof fn !== 'function') {
            throw new Error('TaskManager worker bridge is unavailable');
        }
        const result = await fn.call(tasks, baseRequest);
        if (ctx.signal?.aborted)
            throw abortError();
        const raw = typeof result?.text === 'string' ? result.text : '';
        const clean = (0, contractV1_1.sanitizeContractText)(raw).trim();
        const summary = clean || `Task ${task.taskId} completed`;
        const extractedPaths = extractChangedPathsFromText(clean, task);
        const resultModified = Array.isArray(result?.modifiedFiles)
            ? (result.modifiedFiles ?? []).filter((p) => typeof p === 'string' && p.trim().length > 0)
            : [];
        const changedPaths = [...new Set([...extractedPaths, ...resultModified])];
        const diffHash = isWrite
            ? (0, contractV1_1.computeDiffHash)(clean || `${task.taskId}:${result?.sessionId ?? ''}`)
            : undefined;
        const tokensUsed = Math.max(0, Number(result?.tokens?.input ?? 0) || 0) +
            Math.max(0, Number(result?.tokens?.output ?? 0) || 0);
        const manifest = (0, manifest_1.normalizeTaskManifest)({
            taskId: task.taskId,
            status: 'DONE',
            outputUri: task.outputUri || `orchestrator://runs/${ctx.runId}/tasks/${task.taskId}`,
            ...(diffHash ? { diffHash } : {}),
            summary,
            changedPaths,
            metrics: {
                tokensUsed,
                workerId: worker.workerId,
                durationMs: 0,
                attempts: Math.max(1, ctx.attempt),
            },
        }, { taskId: task.taskId, workerId: worker.workerId, attempts: Math.max(1, ctx.attempt) });
        try {
            options.onRawOutput?.(ctx.runId, task.taskId, clean, manifest.summary);
        }
        catch {
            /* telemetry hook must not break execution */
        }
        return manifest;
    };
    return {
        run: execute,
        async review(input, worker, ctx) {
            if (ctx.signal?.aborted)
                throw abortError();
            const prompt = buildReviewPrompt(input);
            const fn = tasks.runDelegate;
            if (typeof fn !== 'function')
                throw new Error('TaskManager reviewer bridge is unavailable');
            const engine = taskManagerEngineForWorker(worker);
            const result = await fn.call(tasks, {
                prompt,
                signal: ctx.signal,
                ...(engine ? { engine } : {}),
            });
            if (ctx.signal?.aborted)
                throw abortError();
            const text = typeof result?.text === 'string' ? result.text : '';
            const parsed = extractJsonObject(text);
            const costUsd = parseReviewerCostUsd(result, parsed);
            if (parsed) {
                const verdictRaw = typeof parsed.verdict === 'string' ? parsed.verdict.trim().toUpperCase() : '';
                const blockers = Array.isArray(parsed.blockers)
                    ? parsed.blockers
                        .filter((item) => typeof item === 'string' && item.trim() !== '')
                        .slice(0, 3)
                        .map((item) => (0, contractV1_1.sanitizeContractText)(item).slice(0, 200))
                    : [];
                const summary = typeof parsed.summary === 'string'
                    ? (0, contractV1_1.sanitizeContractText)(parsed.summary).slice(0, 200)
                    : '';
                return {
                    verdict: verdictRaw || 'INVALID_VERDICT',
                    blockers,
                    summary,
                    costUsd,
                };
            }
            // Try the gate's own parser for non-JSON/string-shaped verdicts.
            const parsedVerdict = (0, peerReviewGate_1.parsePeerReviewerVerdict)(text);
            if (parsedVerdict.ok) {
                return {
                    verdict: parsedVerdict.verdict,
                    blockers: parsedVerdict.blockers,
                    summary: parsedVerdict.summary,
                    costUsd: parsedVerdict.costUsd > 0 ? parsedVerdict.costUsd : costUsd,
                };
            }
            return {
                verdict: 'INVALID_VERDICT',
                blockers: [],
                summary: (0, contractV1_1.sanitizeContractText)(text).slice(0, 200),
                costUsd,
            };
        },
    };
}
function providerCooldownFor(state, providerIds, now) {
    const cooldowns = state.cooldowns ?? {};
    for (const [key, entry] of Object.entries(cooldowns)) {
        if (!entry || typeof entry.until !== 'string')
            continue;
        const matched = providerIds.some((pid) => pid && (key === pid || key.startsWith(`${pid}:`)));
        if (!matched)
            continue;
        const until = Date.parse(entry.until);
        if (!Number.isFinite(until) || until <= now)
            continue;
        const reason = String(entry.reason ?? '');
        const exhausted = /\b402\b|quota|insufficient|balance|credit/i.test(reason);
        return {
            state: exhausted ? 'EXHAUSTED' : 'COOLDOWN_429',
            until,
            code: exhausted ? 'QUOTA_EXHAUSTED' : reason || 'COOLDOWN',
        };
    }
    return null;
}
function isDeepseekProvider(provider) {
    const id = String(provider.id ?? '').trim().toLowerCase();
    const label = String(provider.label ?? '').trim().toLowerCase();
    return (id === 'deepseek' ||
        id.startsWith('deepseek-') ||
        id.startsWith('deepseek_') ||
        label === 'deepseek');
}
function isLocalProvider(provider) {
    if (provider.category === 'local')
        return true;
    const id = String(provider.id ?? '').trim().toLowerCase();
    if (id === 'ollama' || id.includes('ollama') || id === 'localai' || id.includes('localai')) {
        return true;
    }
    if (String(provider.api_format ?? '').trim().toLowerCase() === 'ollama')
        return true;
    const url = String(provider.base_url ?? '').trim().toLowerCase();
    return /(?:^|\/\/)(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|$)/.test(url);
}
function sanitizeAccountKey(raw, fallback) {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text)
        return fallback;
    const safe = text.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 48);
    return safe || fallback;
}
function accountKeysForProvider(provider, sourceId, options) {
    if (isLocalProvider(provider))
        return ['default'];
    const sourceKey = sourceId ?? '';
    const configuredOption = options.accountKeysByProvider?.[provider.id] ??
        (sourceKey ? options.accountKeysByProvider?.[sourceKey] : undefined);
    const fromAccounts = [];
    const accounts = options.providerAccounts;
    if (accounts && typeof accounts.listAccounts === 'function') {
        try {
            for (const account of accounts.listAccounts()) {
                if (!account || typeof account.providerId !== 'string' || typeof account.accountKey !== 'string') {
                    continue;
                }
                if (account.providerId === provider.id || (sourceKey && account.providerId === sourceKey)) {
                    fromAccounts.push(account.accountKey);
                }
            }
        }
        catch {
            /* provider account metadata is best-effort */
        }
    }
    const runtimeProvider = provider;
    let candidates = [];
    if (Array.isArray(configuredOption) && configuredOption.length > 0) {
        candidates = configuredOption;
    }
    else if (fromAccounts.length > 0) {
        candidates = fromAccounts;
    }
    else if (Array.isArray(runtimeProvider.accountKeys) && runtimeProvider.accountKeys.length > 0) {
        candidates = runtimeProvider.accountKeys;
    }
    else if (Array.isArray(runtimeProvider.apiKeys) && runtimeProvider.apiKeys.length > 0) {
        // Never copy raw key values into slot metadata; use stable index labels.
        candidates = runtimeProvider.apiKeys.map((_key, index) => `key-${index + 1}`);
    }
    const keys = [];
    const seen = new Set();
    for (const item of candidates) {
        const raw = typeof item === 'string' && item.trim()
            ? item
            : typeof item === 'number' && Number.isFinite(item)
                ? `key-${item + 1}`
                : '';
        const key = sanitizeAccountKey(raw, 'default');
        if (seen.has(key))
            continue;
        seen.add(key);
        keys.push(key);
    }
    return keys.length > 0 ? keys : ['default'];
}
function mappedWorkbuddySlotProviderId(sourceId, accountKey) {
    const prefix = sourceId === 'workbuddy-intl' ? 'wb-intl' : 'wb-cn';
    return `${prefix}:${accountKey}`;
}
function taskManagerEngineForWorker(worker) {
    const providerId = worker.providerId;
    if (!providerId)
        return undefined;
    if (providerId.startsWith('wb-cn:'))
        return 'workbuddy-cn';
    if (providerId.startsWith('wb-intl:'))
        return 'workbuddy-intl';
    return providerId;
}
/**
 * Derive tiered worker slots from the live routing plan, preserving free_first
 * ordering and user provider priority. Configured Trae/Qoder CLI providers
 * are routable and enter the pool; unconfigured ones are filtered out.
 *
 * Plan A Step 5 multi-source extensions:
 *  - WorkBuddy CN/INTL map to `wb-cn:<account>` / `wb-intl:<account>` slots
 *    with per-profile concurrency 1.
 *  - API providers with multiple keys/accounts expand to independent slots.
 *  - Local Ollama/LocalAI slots always cap at maxConcurrency=1 (VRAM safety).
 *  - DeepSeek is opt-in only (default forbidden as a subagent provider).
 */
function buildOrchestratorWorkerSlots(options) {
    const state = options.store.getState();
    const configs = options.store.getConfigs();
    const now = options.now ?? Date.now();
    let visibleProviderIds;
    try {
        const visible = options.store.getVisibleProviders();
        visibleProviderIds = new Set(visible
            .filter((p) => p.configured ||
            (p.driver === 'cli_subagent' && !(0, qoderTraeCli_1.isQoderTraeProviderId)(p.id)))
            .map((p) => p.id));
    }
    catch {
        visibleProviderIds = new Set((configs.providers?.providers ?? []).map((p) => p.id));
    }
    const request = {
        channel: 'hub_mcp',
        tool: 'delegate_heavy_subagent',
        tier: 'free_then_cheap',
        estimatedTokens: 1000,
        visibleProviderIds,
        cliReady: options.cliReady,
        now,
    };
    let candidates = [];
    try {
        const built = (0, routingPlan_1.buildPlanCandidates)(request, state, configs);
        candidates = (0, routingPlan_1.rankCandidates)(built.candidates, 'free_then_cheap', state);
    }
    catch {
        candidates = [];
    }
    const maxConcurrency = Math.max(1, Math.floor(options.defaultMaxConcurrency ?? 1));
    const seen = new Set();
    const slots = [];
    let rankIndex = 0;
    for (const candidate of candidates) {
        const provider = candidate.provider;
        if (isDeepseekProvider(provider) && options.allowDeepseekWorker !== true)
            continue;
        const sourceId = candidate.workbuddySource ?? (0, costRouter_1.workbuddySourceForProvider)(provider);
        const baseProviderId = sourceId ?? provider.id;
        const groupKey = `${baseProviderId}:${provider.id}`;
        if (seen.has(groupKey))
            continue;
        seen.add(groupKey);
        const priority = String(rankIndex).padStart(3, '0');
        rankIndex += 1;
        const local = isLocalProvider(provider);
        const accountKeys = accountKeysForProvider(provider, sourceId, options);
        const perSlotConcurrency = sourceId ? 1 : local ? 1 : maxConcurrency;
        const multiAccount = accountKeys.length > 1;
        for (const accountKey of accountKeys) {
            const slotProviderId = sourceId
                ? mappedWorkbuddySlotProviderId(sourceId, accountKey)
                : provider.id;
            const cooldownKeys = sourceId
                ? [slotProviderId, sourceId, provider.id]
                : multiAccount
                    ? [`${provider.id}:${accountKey}`]
                    : [provider.id];
            const cooldown = providerCooldownFor(state, cooldownKeys, now);
            let slotState = cooldown?.state ?? 'IDLE';
            let cooldownUntilMs = cooldown?.until;
            let lastErrorCode = cooldown?.code;
            if (slotState === 'IDLE' && sourceId && options.profileLock && options.hubDir) {
                try {
                    const profileDir = (0, workbuddyProfiles_1.getWorkbuddyProfileDir)(options.hubDir, sourceId);
                    const edition = (0, workbuddyProfiles_1.editionForSourceId)(sourceId);
                    const key = (0, workspaceLock_1.workbuddyProfileLockKey)({ edition, profileDir });
                    if (options.profileLock.isLocked(key)) {
                        slotState = 'ERROR';
                        cooldownUntilMs = now + 30000;
                        lastErrorCode = 'PROFILE_BUSY';
                    }
                }
                catch {
                    /* profile path unavailable: leave slot routable */
                }
            }
            const safeProvider = String(slotProviderId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64);
            const safeAccount = accountKey.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 32);
            for (const tier of types_1.WORKER_TIERS) {
                slots.push({
                    workerId: `w${priority}-${safeProvider}-${safeAccount}-${tier}`,
                    providerId: slotProviderId,
                    accountKey,
                    tier,
                    maxConcurrency: perSlotConcurrency,
                    inFlight: 0,
                    state: slotState,
                    ...(cooldownUntilMs !== undefined ? { cooldownUntilMs } : {}),
                    ...(lastErrorCode ? { lastErrorCode } : {}),
                    routable: true,
                });
            }
        }
    }
    return slots;
}
class MemoryCheckpointBackend {
    constructor() {
        this.messages = new Map();
        this.handoffs = new Map();
    }
    key(runId, taskId) {
        return `${runId}/${taskId}`;
    }
    clone(value) {
        return JSON.parse(JSON.stringify(value));
    }
    taskDir(runId, taskId) {
        return `memory://orchestrator/${runId}/tasks/${taskId}`;
    }
    saveCheckpoint(runId, taskId, messages) {
        const key = this.key(runId, taskId);
        this.messages.set(key, this.clone((0, checkpoint_1.neutralizeCheckpointMessages)(messages)));
        return key;
    }
    appendCheckpoint(runId, taskId, messages) {
        const key = this.key(runId, taskId);
        const current = this.messages.get(key) ?? [];
        const next = [...current, ...(0, checkpoint_1.neutralizeCheckpointMessages)(messages)];
        this.messages.set(key, this.clone(next));
    }
    loadCheckpoint(runId, taskId) {
        return this.clone(this.messages.get(this.key(runId, taskId)) ?? []);
    }
    saveHandoff(runId, taskId, fields) {
        const key = this.key(runId, taskId);
        this.handoffs.set(key, (0, checkpoint_1.renderHandoff)(fields));
        return key;
    }
    loadHandoff(runId, taskId) {
        const raw = this.handoffs.get(this.key(runId, taskId));
        return raw === undefined ? null : (0, checkpoint_1.parseHandoff)(raw);
    }
}
class MemoryBlackboardStore {
    constructor() {
        this.runs = new Map();
        this.events = new Map();
        this.manifests = new Map();
        this.checkpoint = new MemoryCheckpointBackend();
        this.overflowSeq = 0;
    }
    clone(value) {
        return JSON.parse(JSON.stringify(value));
    }
    taskDir(runId, taskId) {
        return this.checkpoint.taskDir(runId, taskId);
    }
    saveCheckpoint(runId, taskId, messages) {
        return this.checkpoint.saveCheckpoint(runId, taskId, messages);
    }
    appendCheckpoint(runId, taskId, messages) {
        this.checkpoint.appendCheckpoint(runId, taskId, messages);
    }
    loadCheckpoint(runId, taskId) {
        return this.checkpoint.loadCheckpoint(runId, taskId);
    }
    saveHandoff(runId, taskId, fields) {
        return this.checkpoint.saveHandoff(runId, taskId, fields);
    }
    loadHandoff(runId, taskId) {
        return this.checkpoint.loadHandoff(runId, taskId);
    }
    initRun(state) {
        this.runs.set(state.runId, this.clone(state));
    }
    saveRun(state) {
        this.runs.set(state.runId, this.clone(state));
    }
    appendEvent(runId, ev) {
        const list = this.events.get(runId) ?? [];
        list.push({ ...ev });
        this.events.set(runId, list);
    }
    saveManifest(runId, manifest) {
        this.manifests.set(`${runId}/${manifest.taskId}`, this.clone(manifest));
    }
    loadRun(runId) {
        const record = this.runs.get(runId);
        return record ? this.clone(record) : null;
    }
    loadManifest(runId, taskId) {
        const manifest = this.manifests.get(`${runId}/${taskId}`);
        return manifest ? this.clone(manifest) : null;
    }
    loadEvents(runId) {
        return (this.events.get(runId) ?? []).map((ev) => ({ ...ev }));
    }
    saveOverflow(runId, data) {
        this.overflowSeq += 1;
        return `orchestrator://overflow/${runId}/${this.overflowSeq}`;
    }
}
class NotifyingBlackboardStore {
    constructor(backing, onChanged) {
        this.records = new Map();
        this.events = new Map();
        this.manifests = new Map();
        this.checkpointFallback = new MemoryCheckpointBackend();
        this.backing = backing;
        this.onChanged = onChanged;
    }
    clone(value) {
        return JSON.parse(JSON.stringify(value));
    }
    checkpointBackend() {
        return (0, store_1.getCheckpointStore)(this.backing) ?? this.checkpointFallback;
    }
    taskDir(runId, taskId) {
        return this.checkpointBackend().taskDir(runId, taskId);
    }
    saveCheckpoint(runId, taskId, messages) {
        return this.checkpointBackend().saveCheckpoint(runId, taskId, messages);
    }
    appendCheckpoint(runId, taskId, messages) {
        this.checkpointBackend().appendCheckpoint(runId, taskId, messages);
    }
    loadCheckpoint(runId, taskId) {
        return this.checkpointBackend().loadCheckpoint(runId, taskId);
    }
    saveHandoff(runId, taskId, fields) {
        return this.checkpointBackend().saveHandoff(runId, taskId, fields);
    }
    loadHandoff(runId, taskId) {
        return this.checkpointBackend().loadHandoff(runId, taskId);
    }
    initRun(state) {
        this.backing.initRun(state);
        this.records.set(state.runId, this.clone(state));
        this.onChanged(state.runId);
    }
    saveRun(state) {
        this.backing.saveRun(state);
        this.records.set(state.runId, this.clone(state));
        this.onChanged(state.runId);
    }
    appendEvent(runId, ev) {
        this.backing.appendEvent(runId, ev);
        const list = this.events.get(runId) ?? [];
        list.push({ ...ev });
        this.events.set(runId, list);
        this.onChanged(runId);
    }
    saveManifest(runId, manifest) {
        this.backing.saveManifest(runId, manifest);
        this.manifests.set(`${runId}/${manifest.taskId}`, this.clone(manifest));
        this.onChanged(runId);
    }
    loadRun(runId) {
        const cached = this.records.get(runId);
        if (cached)
            return this.clone(cached);
        const loaded = this.backing.loadRun(runId);
        return loaded ? this.clone(loaded) : null;
    }
    loadManifest(runId, taskId) {
        const cached = this.manifests.get(`${runId}/${taskId}`);
        if (cached)
            return this.clone(cached);
        const loaded = this.backing.loadManifest?.(runId, taskId) ?? null;
        return loaded ? this.clone(loaded) : null;
    }
    loadEvents(runId) {
        const cached = this.events.get(runId);
        if (cached)
            return cached.map((ev) => ({ ...ev }));
        return (this.backing.loadEvents?.(runId) ?? []).map((ev) => ({ ...ev }));
    }
    saveOverflow(runId, data) {
        if (this.backing.saveOverflow) {
            try {
                return this.backing.saveOverflow(runId, data);
            }
            catch {
                /* fall through to synthetic uri */
            }
        }
        return `orchestrator://overflow/${runId}/${Date.now().toString(36)}`;
    }
}
function serviceError(code, message, status = 400, details) {
    const error = new Error(message);
    error.name = 'OrchestratorServiceError';
    error.code = code;
    error.status = status;
    if (details)
        error.details = details;
    return error;
}
const SAFE_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
function isSafeRunOrTaskId(value) {
    return typeof value === 'string' && SAFE_RUN_ID.test(value) && !value.includes('..');
}
function isTerminalOutcome(status) {
    return status === 'ALL_DONE' || status === 'ESCALATION' || status === 'ABORTED';
}
function makeRunId() {
    return `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
function defaultSleepResolve(ms) {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}
function safeManifestSummary(status) {
    if (status === 'SKIPPED')
        return 'Skipped: upstream dependency did not complete';
    if (status === 'CANCELED')
        return 'Canceled before completion';
    if (status === 'PENDING')
        return 'Pending';
    if (status === 'READY')
        return 'Ready';
    if (status === 'RUNNING')
        return 'Running';
    return status || 'UNKNOWN';
}
class OrchestratorService {
    constructor(options) {
        this.runs = new Map();
        this.hubStore = options.store;
        this.tasks = options.tasks;
        this.hubDir = options.hubDir;
        this.profileLock = options.profileLock;
        this.backingStore =
            options.fileStore ??
                (options.hubDir
                    ? new store_1.FileBlackboardStore(path.join(options.hubDir, 'orchestrator'))
                    : new MemoryBlackboardStore());
        this.now = options.now ?? (() => Date.now());
        this.cliReady = options.cliReady;
        this.longPollMaxMs = Math.max(100, Math.floor(options.longPollMaxMs ?? 25000));
        this.longPollDefaultMs = Math.max(0, Math.min(this.longPollMaxMs, Math.floor(options.longPollDefaultMs ?? 25000)));
        this.maxParallel = options.maxParallel;
        this.maxWaitMs = options.maxWaitMs;
        this.workerSlotsOption = options.workerSlots;
        this.executorOption = options.executor;
        this.providerAccounts = options.providerAccounts;
        this.allowDeepseekWorker = options.allowDeepseekWorker;
        this.accountKeysByProvider = options.accountKeysByProvider;
        this.telemetry = options.telemetry;
        if (this.telemetry) {
            if (typeof this.telemetry.registerAbortHandler === 'function') {
                try {
                    this.telemetry.registerAbortHandler((runId) => this.handleControlAbort(runId));
                }
                catch {
                    /* telemetry hook must not break service construction */
                }
            }
            if (typeof this.telemetry.registerOrchestratorSummaryProvider === 'function') {
                try {
                    this.telemetry.registerOrchestratorSummaryProvider(() => this.getSummary());
                }
                catch {
                    /* summary hook must not break service construction */
                }
            }
        }
        this.store = new NotifyingBlackboardStore(this.backingStore, (runId) => {
            const active = this.runs.get(runId);
            if (active)
                this.notifyWaiters(active);
        });
    }
    notifyWaiters(active) {
        const waiters = [...active.waiters];
        active.waiters.clear();
        for (const resolve of waiters) {
            try {
                resolve();
            }
            catch {
                /* ignore waiter errors */
            }
        }
    }
    waitForChange(active, ms, signal) {
        return new Promise((resolve) => {
            let settled = false;
            let timer;
            const finish = () => {
                if (settled)
                    return;
                settled = true;
                if (timer)
                    clearTimeout(timer);
                active.waiters.delete(finish);
                signal?.removeEventListener('abort', finish);
                resolve();
            };
            if (signal?.aborted || ms <= 0) {
                finish();
                return;
            }
            active.waiters.add(finish);
            signal?.addEventListener('abort', finish, { once: true });
            timer = setTimeout(finish, Math.max(1, ms));
            timer.unref?.();
        });
    }
    assertArchitectureAllowsDispatch(sessionId) {
        const state = sessionId ? this.hubStore.getEffectiveState(sessionId) : this.hubStore.getState();
        const arch = state.architecture;
        const mode = arch?.mode ?? 'demiurge';
        if (mode === 'solo') {
            throw serviceError('SOLO_MODE_ACTIVE', 'Solo mode is active; the main agent must implement directly without dispatching subagents.', 409);
        }
        if (mode === 'custom' &&
            arch?.customRule &&
            (arch.customRule.allowSubagents === false || arch.customRule.allowDagOrchestrator === false)) {
            throw serviceError('ARCHITECTURE_MODE_BLOCKED', 'Custom architecture rule disallows DAG orchestration.', 409);
        }
        return { mode };
    }
    currentWorkerSlots() {
        if (typeof this.workerSlotsOption === 'function')
            return this.workerSlotsOption();
        if (Array.isArray(this.workerSlotsOption))
            return this.workerSlotsOption.map((w) => ({ ...w }));
        return buildOrchestratorWorkerSlots({
            store: this.hubStore,
            hubDir: this.hubDir,
            profileLock: this.profileLock,
            cliReady: this.cliReady,
            now: this.now(),
            ...(this.providerAccounts ? { providerAccounts: this.providerAccounts } : {}),
            ...(this.allowDeepseekWorker === true ? { allowDeepseekWorker: true } : {}),
            ...(this.accountKeysByProvider ? { accountKeysByProvider: this.accountKeysByProvider } : {}),
        });
    }
    checkpointStore() {
        const checkpoint = (0, store_1.getCheckpointStore)(this.store);
        if (!checkpoint) {
            throw serviceError('ORCH_CHECKPOINT_UNAVAILABLE', 'Checkpoint store is unavailable', 500);
        }
        return checkpoint;
    }
    requireRunTask(runId, taskId) {
        if (!isSafeRunOrTaskId(runId)) {
            throw serviceError(types_1.ORCH_RUN_NOT_FOUND, `Run not found: ${runId}`, 404);
        }
        if (!isSafeRunOrTaskId(taskId)) {
            throw serviceError('ORCH_TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
        }
        const record = this.store.loadRun(runId);
        if (!record)
            throw serviceError(types_1.ORCH_RUN_NOT_FOUND, `Run not found: ${runId}`, 404);
        const tasks = Array.isArray(record.dag?.tasks) ? record.dag.tasks : [];
        const task = tasks.find((item) => item.taskId === taskId);
        if (!task)
            throw serviceError('ORCH_TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
        return { record, task };
    }
    async createRun(input) {
        const arch = this.assertArchitectureAllowsDispatch();
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
            throw new types_1.OrchestratorValidationError(types_1.ORCH_TASK_SPEC_INVALID, 'Run input must be an object');
        }
        let rawDag;
        if (input.dag !== undefined) {
            if (!input.dag || typeof input.dag !== 'object' || Array.isArray(input.dag)) {
                throw new types_1.OrchestratorValidationError(types_1.ORCH_TASK_SPEC_INVALID, 'dag must be an object');
            }
            rawDag = {
                ...input.dag,
                ...(input.maxParallel !== undefined ? { maxParallel: input.maxParallel } : {}),
                ...(input.maxWaitMs !== undefined ? { maxWaitMs: input.maxWaitMs } : {}),
                ...(input.runId !== undefined ? { runId: input.runId } : {}),
            };
        }
        else {
            rawDag = {
                goal: input.goal ?? '',
                tasks: input.tasks ?? [],
                ...(input.maxParallel !== undefined ? { maxParallel: input.maxParallel } : {}),
                ...(input.maxWaitMs !== undefined ? { maxWaitMs: input.maxWaitMs } : {}),
                ...(input.runId !== undefined ? { runId: input.runId } : {}),
            };
        }
        const normalized = (0, dag_1.validateDagSpec)(rawDag);
        const candidateRunId = input.runId ?? normalized.runId ?? undefined;
        if (candidateRunId !== undefined && !isSafeRunOrTaskId(candidateRunId)) {
            throw new types_1.OrchestratorValidationError(types_1.ORCH_TASK_SPEC_INVALID, 'runId must match [A-Za-z0-9][A-Za-z0-9._-]{0,127}');
        }
        const runId = candidateRunId ?? makeRunId();
        if (this.runs.has(runId) || this.store.loadRun(runId)) {
            throw serviceError('ORCH_RUN_EXISTS', `Run already exists: ${runId}`, 409);
        }
        const dagForRun = { ...normalized, runId };
        const state = this.hubStore.getState();
        const controller = new AbortController();
        const workers = this.currentWorkerSlots();
        const active = {
            runId,
            controller,
            status: 'RUNNING',
            done: false,
            rpcRounds: 1,
            mainWakeups: 0,
            savedTokensEst: 0,
            promise: Promise.resolve({}),
            waiters: new Set(),
            telemetryRecorded: false,
        };
        this.runs.set(runId, active);
        const executor = this.executorOption ??
            createTaskManagerWorkerExecutor({
                tasks: this.tasks,
                onRawOutput: (rid, _taskId, rawText, summary) => {
                    if (rid !== runId)
                        return;
                    const saved = Math.max(0, (0, contextCompactor_1.estimateTokens)(rawText) - (0, contextCompactor_1.estimateTokens)(summary));
                    active.savedTokensEst += saved;
                },
            });
        const dispatcher = (0, dispatcher_1.createOrchestratorDispatcher)({
            executor,
            workers,
            store: this.store,
            now: this.now,
            architectureMode: arch.mode,
            peerReview: state.peerReview ?? null,
            ...(this.maxParallel !== undefined ? { maxParallel: this.maxParallel } : {}),
            ...(this.maxWaitMs !== undefined ? { maxWaitMs: this.maxWaitMs } : {}),
        });
        const promise = dispatcher
            .run(dagForRun, {
            runId,
            signal: controller.signal,
            workers,
            architectureMode: arch.mode,
            peerReview: state.peerReview ?? null,
            ...(this.maxParallel !== undefined ? { maxParallel: this.maxParallel } : {}),
            ...(this.maxWaitMs !== undefined ? { maxWaitMs: this.maxWaitMs } : {}),
        })
            .then((result) => {
            result.stats.savedTokensEst = Math.max(result.stats.savedTokensEst ?? 0, active.savedTokensEst);
            active.finalResult = result;
            active.status = result.outcome;
            active.done = true;
            this.notifyWaiters(active);
            return result;
        }, (error) => {
            active.error = error;
            active.status = controller.signal.aborted ? 'ABORTED' : 'ESCALATION';
            active.done = true;
            this.notifyWaiters(active);
            throw error;
        });
        active.promise = promise;
        void promise.catch(() => undefined);
        const record = this.store.loadRun(runId);
        return {
            ok: true,
            runId,
            status: (record?.status ?? 'RUNNING'),
            workers: workers.length,
        };
    }
    async resumeRun(runId) {
        const arch = this.assertArchitectureAllowsDispatch();
        if (!isSafeRunOrTaskId(runId)) {
            throw serviceError(types_1.ORCH_RUN_NOT_FOUND, `Run not found: ${runId}`, 404);
        }
        if (this.runs.has(runId)) {
            throw serviceError('ORCH_RUN_EXISTS', `Run already active in this hub process: ${runId}`, 409);
        }
        const existing = this.store.loadRun(runId);
        if (!existing) {
            throw serviceError(types_1.ORCH_RUN_NOT_FOUND, `Run not found: ${runId}`, 404);
        }
        (0, dag_1.validateDagSpec)(existing.dag);
        const state = this.hubStore.getState();
        const controller = new AbortController();
        const workers = this.currentWorkerSlots();
        const active = {
            runId,
            controller,
            status: 'RUNNING',
            done: false,
            rpcRounds: 1,
            mainWakeups: 0,
            savedTokensEst: 0,
            promise: Promise.resolve({}),
            waiters: new Set(),
            telemetryRecorded: false,
        };
        this.runs.set(runId, active);
        const executor = this.executorOption ??
            createTaskManagerWorkerExecutor({
                tasks: this.tasks,
                onRawOutput: (rid, _taskId, rawText, summary) => {
                    if (rid !== runId)
                        return;
                    const saved = Math.max(0, (0, contextCompactor_1.estimateTokens)(rawText) - (0, contextCompactor_1.estimateTokens)(summary));
                    active.savedTokensEst += saved;
                },
            });
        const dispatcher = (0, dispatcher_1.createOrchestratorDispatcher)({
            executor,
            workers,
            store: this.store,
            now: this.now,
            architectureMode: arch.mode,
            peerReview: state.peerReview ?? null,
            ...(this.maxParallel !== undefined ? { maxParallel: this.maxParallel } : {}),
            ...(this.maxWaitMs !== undefined ? { maxWaitMs: this.maxWaitMs } : {}),
        });
        const promise = dispatcher
            .resume(runId, {
            signal: controller.signal,
            workers,
            architectureMode: arch.mode,
            peerReview: state.peerReview ?? null,
            ...(this.maxParallel !== undefined ? { maxParallel: this.maxParallel } : {}),
            ...(this.maxWaitMs !== undefined ? { maxWaitMs: this.maxWaitMs } : {}),
        })
            .then((result) => {
            result.stats.savedTokensEst = Math.max(result.stats.savedTokensEst ?? 0, active.savedTokensEst);
            active.finalResult = result;
            active.status = result.outcome;
            active.done = true;
            this.notifyWaiters(active);
            return result;
        }, (error) => {
            active.error = error;
            active.status = controller.signal.aborted ? 'ABORTED' : 'ESCALATION';
            active.done = true;
            this.notifyWaiters(active);
            throw error;
        });
        active.promise = promise;
        void promise.catch(() => undefined);
        const record = this.store.loadRun(runId);
        return {
            ok: true,
            runId,
            status: (record?.status ?? 'RUNNING'),
            workers: workers.length,
            resumed: true,
        };
    }
    readCheckpoint(runId, taskId) {
        this.requireRunTask(runId, taskId);
        const checkpoint = this.checkpointStore();
        const messages = checkpoint.loadCheckpoint(runId, taskId);
        const handoffResult = checkpoint.loadHandoff(runId, taskId);
        const handoff = handoffResult?.ok && handoffResult.handoff ? handoffResult.handoff : null;
        return {
            ok: true,
            runId,
            taskId,
            handoff,
            handoffText: handoff ? (0, checkpoint_1.renderHandoff)(handoff) : null,
            handoffIssues: handoffResult?.issues ?? [],
            messages,
        };
    }
    saveCheckpoint(runId, taskId, input) {
        this.requireRunTask(runId, taskId);
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
            throw serviceError(types_1.ORCH_RESUME_INVALID, 'Checkpoint input must be an object', 400);
        }
        const hasMessages = input.messages !== undefined;
        const hasHandoff = input.handoff !== undefined;
        const hasHandoffText = input.handoffText !== undefined;
        if (!hasMessages && !hasHandoff && !hasHandoffText) {
            throw serviceError(types_1.ORCH_RESUME_INVALID, 'Checkpoint input requires messages, handoff, or handoffText', 400);
        }
        if (hasMessages && !Array.isArray(input.messages)) {
            throw serviceError(types_1.ORCH_RESUME_INVALID, 'messages must be an array', 400);
        }
        if (hasHandoffText && typeof input.handoffText !== 'string') {
            throw serviceError(types_1.ORCH_RESUME_INVALID, 'handoffText must be a string', 400);
        }
        let parsedHandoff = null;
        if (hasHandoffText || hasHandoff) {
            if (hasHandoffText) {
                parsedHandoff = (0, checkpoint_1.parseHandoff)(input.handoffText);
            }
            else {
                const rawHandoff = input.handoff;
                if (!rawHandoff || typeof rawHandoff !== 'object' || Array.isArray(rawHandoff)) {
                    throw serviceError(types_1.ORCH_RESUME_INVALID, 'handoff must be an object', 400);
                }
                const fields = rawHandoff;
                const complete = typeof fields.done === 'string' &&
                    fields.done.trim() !== '' &&
                    typeof fields.blocker === 'string' &&
                    fields.blocker.trim() !== '' &&
                    typeof fields.next === 'string' &&
                    fields.next.trim() !== '';
                if (!complete) {
                    throw serviceError(types_1.ORCH_RESUME_INVALID, 'handoff requires non-empty done, blocker, and next strings', 400);
                }
                parsedHandoff = (0, checkpoint_1.parseHandoff)((0, checkpoint_1.renderHandoff)(fields));
            }
            if (!parsedHandoff || !parsedHandoff.ok || !parsedHandoff.handoff) {
                const issues = parsedHandoff?.issues ?? [];
                throw serviceError(types_1.ORCH_RESUME_INVALID, `Invalid handoff: ${issues.map((issue) => issue.message).join('; ') || 'parse failed'}`, 400, { issues });
            }
        }
        const checkpoint = this.checkpointStore();
        if (hasMessages) {
            const messages = input.messages;
            if (input.append)
                checkpoint.appendCheckpoint(runId, taskId, messages);
            else
                checkpoint.saveCheckpoint(runId, taskId, messages);
        }
        if (parsedHandoff?.handoff) {
            checkpoint.saveHandoff(runId, taskId, parsedHandoff.handoff);
        }
        return this.readCheckpoint(runId, taskId);
    }
    manifestsForRecord(record) {
        const out = [];
        const tasks = Array.isArray(record.dag?.tasks) ? record.dag.tasks : [];
        for (const task of tasks) {
            const cached = this.store.loadManifest(record.runId, task.taskId);
            if (cached) {
                out.push(cached);
                continue;
            }
            const st = record.taskStates?.[task.taskId];
            if (!st)
                continue;
            const summary = st.summary ?? st.failure?.message ?? safeManifestSummary(st.status);
            out.push({
                taskId: task.taskId,
                status: st.status,
                ...(st.outputUri
                    ? { outputUri: st.outputUri }
                    : task.outputUri
                        ? { outputUri: task.outputUri }
                        : {}),
                ...(st.diffHash ? { diffHash: st.diffHash } : {}),
                summary,
                changedPaths: [...(st.changedPaths ?? [])],
                metrics: {
                    tokensUsed: st.tokensUsed ?? 0,
                    workerId: st.lastWorkerId ?? st.assignedWorkerId ?? '',
                    durationMs: st.startedAt && st.completedAt ? Math.max(0, st.completedAt - st.startedAt) : 0,
                    attempts: Math.max(1, st.attempts),
                },
                ...(st.failure
                    ? {
                        failure: {
                            code: st.failure.code,
                            class: st.failure.class,
                            message: st.failure.message,
                        },
                    }
                    : {}),
            });
        }
        return out;
    }
    buildWaitResponse(active, record, sinceSeq, timedOut) {
        const terminal = isTerminalOutcome(record.status);
        const status = record.status;
        const rawStats = record.stats ?? (0, types_1.createEmptyRunStats)(record.dag?.tasks?.length ?? 0);
        const statsBase = {
            ...(0, types_1.createEmptyRunStats)(record.dag?.tasks?.length ?? 0),
            ...rawStats,
        };
        if (active) {
            statsBase.savedTokensEst = Math.max(statsBase.savedTokensEst ?? 0, active.savedTokensEst);
            statsBase.rpcRounds = Math.max(statsBase.rpcRounds ?? 0, active.rpcRounds);
            statsBase.mainWakeups = Math.max(statsBase.mainWakeups ?? 0, terminal ? Math.max(1, active.mainWakeups) : active.mainWakeups);
            if (terminal)
                active.mainWakeups = Math.max(1, active.mainWakeups);
        }
        else if (terminal) {
            statsBase.mainWakeups = Math.max(1, statsBase.mainWakeups ?? 0);
        }
        const manifestCache = this.manifestsForRecord(record);
        const eventsAll = this.store.loadEvents(record.runId);
        let changedEvents = eventsAll
            .filter((ev) => typeof ev.seq === 'number' && ev.seq > sinceSeq)
            .slice(-40)
            .map((ev) => ({
            seq: ev.seq,
            ts: ev.ts,
            type: String(ev.type || '').slice(0, 64),
            ...(ev.taskId ? { taskId: ev.taskId } : {}),
            ...(ev.workerId ? { workerId: ev.workerId } : {}),
            ...(ev.detail !== undefined ? { detail: (0, contractV1_1.sanitizeContractText)(String(ev.detail)).slice(0, 160) } : {}),
        }));
        const recordForResult = {
            ...record,
            stats: statsBase,
        };
        const build = (maxChars, events) => {
            const base = (0, manifest_1.buildRunWaitResult)(terminal
                ? recordForResult
                : { ...recordForResult, status: 'RUNNING', stats: { ...statsBase, done: statsBase.done } }, manifestCache, {
                maxChars,
                overflowWriter: (data) => {
                    try {
                        return this.store.saveOverflow(record.runId, data);
                    }
                    catch {
                        return undefined;
                    }
                },
            });
            const response = {
                ok: true,
                runId: record.runId,
                status,
                outcome: status,
                done: terminal,
                seq: record.seq,
                nextSinceSeq: record.seq,
                sinceSeq,
                timedOut,
                events,
                stats: {
                    ...base.stats,
                    ...statsBase,
                    mainWakeups: terminal ? Math.max(1, statsBase.mainWakeups ?? 0) : statsBase.mainWakeups,
                    bytesReturnedToMain: 0,
                },
                manifests: base.manifests,
                escalations: base.escalations,
                ...(base.overflowUri ? { overflowUri: base.overflowUri } : {}),
            };
            let bytes = 0;
            for (let i = 0; i < 8; i += 1) {
                response.stats.bytesReturnedToMain = bytes;
                const next = Buffer.byteLength(JSON.stringify(response), 'utf8');
                if (next === bytes)
                    break;
                bytes = next;
            }
            return { response, bytes };
        };
        const limit = 10000;
        let maxChars = limit;
        let built = build(maxChars, changedEvents);
        for (let attempt = 0; attempt < 10 && built.bytes > limit; attempt += 1) {
            const excess = built.bytes - limit;
            maxChars = Math.max(256, maxChars - Math.max(128, excess + 64));
            if (changedEvents.length > 0 && attempt >= 1) {
                changedEvents = changedEvents.slice(-Math.max(1, Math.floor(changedEvents.length / 2)));
            }
            if (attempt >= 3 && changedEvents.length > 0)
                changedEvents = [];
            built = build(maxChars, changedEvents);
        }
        return built.response;
    }
    async waitForRun(runId, options = {}) {
        if (!isSafeRunOrTaskId(runId)) {
            throw serviceError(types_1.ORCH_RUN_NOT_FOUND, `Run not found: ${runId}`, 404);
        }
        const active = this.runs.get(runId);
        if (!active && !this.store.loadRun(runId)) {
            throw serviceError(types_1.ORCH_RUN_NOT_FOUND, `Run not found: ${runId}`, 404);
        }
        const sinceSeq = typeof options.sinceSeq === 'number' && Number.isFinite(options.sinceSeq)
            ? Math.max(0, Math.floor(options.sinceSeq))
            : 0;
        const requestedTimeout = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
            ? Math.floor(options.timeoutMs)
            : this.longPollDefaultMs;
        const timeoutMs = Math.max(0, Math.min(this.longPollMaxMs, requestedTimeout));
        const deadline = this.now() + timeoutMs;
        let timedOut = false;
        if (active)
            active.rpcRounds += 1;
        while (true) {
            if (options.signal?.aborted)
                throw abortError();
            const record = this.store.loadRun(runId);
            if (!record) {
                if (active?.done && active.error)
                    throw active.error;
                if (active) {
                    const remaining = deadline - this.now();
                    if (remaining <= 0) {
                        timedOut = true;
                        break;
                    }
                    await this.waitForChange(active, Math.min(remaining, 50), options.signal);
                    continue;
                }
                throw serviceError(types_1.ORCH_RUN_NOT_FOUND, `Run not found: ${runId}`, 404);
            }
            const terminal = isTerminalOutcome(record.status);
            if (terminal || active?.done) {
                break;
            }
            if (this.now() >= deadline) {
                timedOut = true;
                break;
            }
            if (active) {
                const remaining = Math.max(0, deadline - this.now());
                await this.waitForChange(active, Math.min(remaining, 100), options.signal);
            }
            else {
                // Persisted run without an in-process driver: poll lightly until timeout.
                await defaultSleepResolve(Math.min(50, Math.max(0, deadline - this.now())));
            }
        }
        if (options.signal?.aborted)
            throw abortError();
        const finalActive = this.runs.get(runId) ?? null;
        const record = this.store.loadRun(runId);
        if (!record) {
            if (finalActive?.error)
                throw finalActive.error;
            throw serviceError(types_1.ORCH_RUN_NOT_FOUND, `Run not found: ${runId}`, 404);
        }
        const response = this.buildWaitResponse(finalActive, record, sinceSeq, timedOut);
        if (response.done &&
            finalActive &&
            !finalActive.telemetryRecorded &&
            this.telemetry) {
            finalActive.telemetryRecorded = true;
            try {
                this.telemetry.recordOrchestratorRun({
                    mainWakeups: response.stats.mainWakeups,
                    rpcRounds: response.stats.rpcRounds,
                    bytesReturnedToMain: response.stats.bytesReturnedToMain,
                    savedTokensEst: response.stats.savedTokensEst,
                });
            }
            catch {
                /* telemetry hook must not break wait */
            }
        }
        return response;
    }
    handleControlAbort(runId) {
        if (!isSafeRunOrTaskId(runId))
            return false;
        const active = this.runs.get(runId);
        if (!active || active.done)
            return false;
        try {
            active.controller.abort();
        }
        catch {
            return false;
        }
        void this.abortRun(runId).catch(() => undefined);
        return true;
    }
    async abortRun(runId) {
        if (!isSafeRunOrTaskId(runId)) {
            throw serviceError(types_1.ORCH_RUN_NOT_FOUND, `Run not found: ${runId}`, 404);
        }
        const active = this.runs.get(runId);
        if (!active) {
            const record = this.store.loadRun(runId);
            if (!record)
                throw serviceError(types_1.ORCH_RUN_NOT_FOUND, `Run not found: ${runId}`, 404);
            if (isTerminalOutcome(record.status)) {
                return { ok: true, runId, status: record.status, outcome: record.status };
            }
            throw serviceError('ORCH_RUN_NOT_ACTIVE', `Run is not active in this hub process: ${runId}`, 409);
        }
        active.controller.abort();
        try {
            await Promise.race([active.promise.catch(() => undefined), defaultSleepResolve(5000)]);
        }
        catch {
            /* completion error is persisted on the run record */
        }
        const record = this.store.loadRun(runId);
        const status = (record?.status ?? active.status ?? 'ABORTED');
        return { ok: true, runId, status, outcome: status };
    }
    nonRoutableWorkerMetadata() {
        // Trae/Qoder now execute through the real CLI driver and are routable;
        // no canonical provider remains non-routable.
        return [];
    }
    /** Plan A Step 5 — bounded read-only summary for HUD/telemetry snapshots. */
    getSummary() {
        const now = this.now();
        const runs = [];
        for (const [runId, active] of this.runs) {
            let record;
            try {
                record = this.store.loadRun(runId) ?? undefined;
            }
            catch {
                record = undefined;
            }
            const status = String(record?.status ?? active.status ?? 'RUNNING');
            const done = Boolean(active.done) || isTerminalOutcome(status);
            const dagTasks = Array.isArray(record?.dag?.tasks) ? record.dag.tasks : [];
            const taskStates = record?.taskStates ?? {};
            const counts = {
                total: dagTasks.length,
                pending: 0,
                ready: 0,
                running: 0,
                done: 0,
                failed: 0,
                skipped: 0,
                canceled: 0,
                escalated: 0,
            };
            for (const task of dagTasks) {
                const taskStatus = taskStates[task.taskId]?.status ?? 'PENDING';
                if (taskStatus === 'PENDING')
                    counts.pending += 1;
                else if (taskStatus === 'READY')
                    counts.ready += 1;
                else if (taskStatus === 'RUNNING')
                    counts.running += 1;
                else if (taskStatus === 'DONE')
                    counts.done += 1;
                else if (taskStatus === 'FAILED_LOGIC')
                    counts.failed += 1;
                else if (taskStatus === 'SKIPPED')
                    counts.skipped += 1;
                else if (taskStatus === 'CANCELED')
                    counts.canceled += 1;
                else if (taskStatus === 'ESCALATED')
                    counts.escalated += 1;
            }
            const baseStats = record?.stats ?? (0, types_1.createEmptyRunStats)(dagTasks.length);
            const stats = {
                ...baseStats,
                savedTokensEst: Math.max(baseStats.savedTokensEst ?? 0, active.savedTokensEst ?? 0),
            };
            const workerSnapshots = Array.isArray(record?.workerSnapshots) && record.workerSnapshots.length > 0
                ? record.workerSnapshots
                : this.currentWorkerSlots();
            const workers = workerSnapshots.slice(0, 64).map((worker) => ({
                workerId: worker.workerId,
                providerId: worker.providerId,
                accountKey: worker.accountKey,
                tier: worker.tier,
                state: worker.state,
                maxConcurrency: worker.maxConcurrency,
                inFlight: worker.inFlight,
                ...(worker.cooldownUntilMs !== undefined ? { cooldownUntilMs: worker.cooldownUntilMs } : {}),
                ...(worker.lastErrorCode ? { lastErrorCode: worker.lastErrorCode } : {}),
                routable: worker.routable,
            }));
            runs.push({
                runId,
                status,
                done,
                createdAt: record?.createdAt ?? now,
                updatedAt: record?.updatedAt ?? now,
                stats,
                tasks: counts,
                workers,
            });
        }
        runs.sort((a, b) => Number(a.done) - Number(b.done) ||
            b.updatedAt - a.updatedAt ||
            a.runId.localeCompare(b.runId));
        return {
            generatedAt: now,
            totalRuns: runs.length,
            activeRuns: runs.filter((run) => !run.done && run.status === 'RUNNING').length,
            runs: runs.slice(0, 12),
        };
    }
    getCapabilities(sessionId) {
        const state = sessionId ? this.hubStore.getEffectiveState(sessionId) : this.hubStore.getState();
        const arch = state.architecture;
        const mode = arch?.mode ?? 'demiurge';
        let blocked = false;
        let reason;
        try {
            this.assertArchitectureAllowsDispatch(sessionId);
        }
        catch (error) {
            blocked = true;
            reason = error instanceof Error ? error.message : String(error);
        }
        const workers = this.currentWorkerSlots();
        const tiers = {
            tier_reasoning: 0,
            tier_standard: 0,
            tier_fast: 0,
        };
        for (const worker of workers)
            tiers[worker.tier] += 1;
        return {
            ok: true,
            architecture: { mode, blocked, ...(reason ? { reason } : {}) },
            peerReview: state.peerReview ?? null,
            routing: {
                allowAgentPickEngine: state.routing.allowAgentPickEngine,
                lockedTarget: state.routing.lockedTarget,
                ...(state.providerPriority ? { providerPriority: state.providerPriority } : {}),
            },
            workers,
            nonRoutableWorkers: this.nonRoutableWorkerMetadata(),
            tiers,
            workerCount: workers.length,
        };
    }
    readManifest(runId, taskId) {
        if (!isSafeRunOrTaskId(runId)) {
            throw serviceError(types_1.ORCH_RUN_NOT_FOUND, `Run not found: ${runId}`, 404);
        }
        if (!isSafeRunOrTaskId(taskId)) {
            throw serviceError('ORCH_TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
        }
        const record = this.store.loadRun(runId);
        if (!record)
            throw serviceError(types_1.ORCH_RUN_NOT_FOUND, `Run not found: ${runId}`, 404);
        const exists = Array.isArray(record.dag?.tasks) && record.dag.tasks.some((t) => t.taskId === taskId);
        if (!exists)
            throw serviceError('ORCH_TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
        const cached = this.store.loadManifest(runId, taskId);
        if (cached)
            return { ok: true, runId, taskId, manifest: cached };
        const manifests = this.manifestsForRecord(record);
        const manifest = manifests.find((m) => m.taskId === taskId);
        if (!manifest)
            throw serviceError('ORCH_TASK_NOT_FOUND', `Task manifest unavailable: ${taskId}`, 404);
        return { ok: true, runId, taskId, manifest };
    }
}
exports.OrchestratorService = OrchestratorService;
function createOrchestratorService(options) {
    return new OrchestratorService(options);
}
//# sourceMappingURL=adapters.js.map