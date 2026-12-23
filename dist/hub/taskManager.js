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
exports.TaskManager = exports.TaskManagerError = void 0;
/**
 * Task orchestration (Contract v1 §3-§4): policy -> workspace lock -> context
 * packing -> candidate selection -> fallback execution -> quota accounting.
 * Contract v2 §3-§5: telemetry + analytics wiring.
 * Node stdlib only; no Electron imports.
 */
const node_crypto_1 = require("node:crypto");
const os = __importStar(require("node:os"));
const path = __importStar(require("node:path"));
const apiAgent_1 = require("./drivers/apiAgent");
const qoderTraeCli_1 = require("./drivers/qoderTraeCli");
const cliSubagent_1 = require("./drivers/cliSubagent");
const config_1 = require("./config");
const fallbackRouter_1 = require("./fallbackRouter");
const routingPlan_1 = require("./routingPlan");
const contractV1_1 = require("./contractV1");
const costRouter_1 = require("./costRouter");
const types_1 = require("./types");
const workbuddyProfiles_1 = require("./workbuddyProfiles");
const timezone_1 = require("./timezone");
const workbuddyFreeQuota_1 = require("./workbuddyFreeQuota");
const analytics_1 = require("./analytics");
const taskMetadata_1 = require("./taskMetadata");
const workspaceLock_1 = require("./workspaceLock");
const contextCompactor_1 = require("./contextCompactor");
function pickThinking(source) {
    if (!source || typeof source !== 'object')
        return undefined;
    const record = source;
    for (const key of ['thinking', 'thinkingText', 'reasoning_content', 'reasoningContent']) {
        const value = record[key];
        if (typeof value === 'string' && value.trim())
            return value;
    }
    return undefined;
}
class TaskManagerError extends Error {
    constructor(code, message, options = {}) {
        super(message);
        this.name = 'TaskManagerError';
        this.code = code;
        if (options.status !== undefined)
            this.status = options.status;
        if (options.details !== undefined)
            this.details = options.details;
    }
}
exports.TaskManagerError = TaskManagerError;
const CLI_NOT_CONFIGURED = 'CLI_NOT_CONFIGURED: WorkBuddy CLI is not available. Install the `workbuddy` CLI or pick an API provider.';
function iso(ms) {
    return new Date(ms).toISOString();
}
function formatSpent(provider, model, input, output) {
    const inRate = model.price_per_1m_in;
    const outRate = model.price_per_1m_out;
    if (inRate === undefined && outRate === undefined)
        return model.is_free ? 'free' : 'n/a';
    const usd = ((inRate ?? 0) * input + (outRate ?? 0) * output) / 1000000;
    return `$${usd.toFixed(4)}`;
}
function metaFooter(result) {
    return `\n[subagent_meta: task_id="${result.taskId}" | session_id="${result.sessionId}" | provider="${result.provider}" | model="${result.model}" | spent="${result.spent}" | pass session_id to refine]`;
}
function errorStatus(error) {
    if (!error || typeof error !== 'object')
        return undefined;
    const candidate = error;
    if (typeof candidate.status === 'number')
        return candidate.status;
    if (typeof candidate.statusCode === 'number')
        return candidate.statusCode;
    if (typeof candidate.code === 'string' && /^\d{3}$/.test(candidate.code))
        return Number(candidate.code);
    return undefined;
}
function isFatalError(error) {
    if (!error || typeof error !== 'object')
        return false;
    const candidate = error;
    return candidate.fatal === true || candidate.circuitBroken === true;
}
const DEFAULT_FALLBACK_ON = ['rate_limit', 'quota', 'error', 'timeout', 'context'];
const MAX_RELAY_CANDIDATES = 12;
function classifyFallbackError(error) {
    const e = (error ?? {});
    const status = typeof e.status === 'number'
        ? e.status
        : typeof e.statusCode === 'number'
            ? e.statusCode
            : undefined;
    const code = typeof e.code === 'string' ? e.code : '';
    const message = typeof e.message === 'string' ? e.message : '';
    const retryAfterSec = typeof e.retryAfterSec === 'number' ? e.retryAfterSec : undefined;
    if (error instanceof cliSubagent_1.CliSubagentError) {
        if (e.errorCategory === 'quota_exhausted' || code === 'QUOTA_EXHAUSTED') {
            return { kind: 'quota_exhausted', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
        }
        if (code === 'TIMEOUT' || /timed? ?out/i.test(message)) {
            return { kind: 'timeout', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
        }
        if (e.errorCategory === 'model_rate_limited' ||
            /rate[_ ]?limit|too many requests|\b429\b/i.test(message)) {
            return { kind: '429', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
        }
        if (e.errorCategory === 'context_overflow' || /context (window|length)|too many tokens/i.test(message)) {
            return { kind: 'context', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
        }
        if (e.errorCategory === 'network_error') {
            return { kind: 'network', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
        }
        if (/quota[_ ]?exhausted|credits?\s+exhausted|quota[_\s-]?balance[_\s-]?exhausted|insufficient[_ ]?(balance|quota|credits)|额度(?:已)?用尽|余额不足/i.test(message)) {
            return { kind: 'quota_exhausted', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
        }
        return { kind: 'error', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
    }
    if (code === 'quota_exhausted' || /quota[_ ]?exhausted|credits?\s+exhausted|quota[_\s-]?balance[_\s-]?exhausted|insufficient[_ ]?(balance|quota|credits)|额度(?:已)?用尽|余额不足/i.test(message)) {
        return { kind: 'quota_exhausted', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
    }
    if (status === 429 || code === 'rate_limit' || /rate[_ ]?limit|too many requests/i.test(message)) {
        return { kind: '429', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
    }
    if (status === 503 || code === 'unavailable' || /service unavailable|overloaded/i.test(message)) {
        return { kind: '503', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
    }
    if (status === 408 || code === 'timeout' || e.name === 'AbortError' || /timed? ?out/i.test(message)) {
        return { kind: 'timeout', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
    }
    if (code === 'context' || /context (window|length)|too many tokens/i.test(message)) {
        return { kind: 'context', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
    }
    if (/econnreset|econnrefused|etimedout|enotfound|eai_again|socket\s+hang\s+up|network\s+error|fetch\s+failed|connection\s+(?:reset|closed|refused)/i.test(message)) {
        return { kind: 'network', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
    }
    if (status !== undefined && status >= 500) {
        return { kind: '503', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
    }
    return { kind: 'error', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
}
function classifyTerminalTaskError(error) {
    const e = (error ?? {});
    const code = typeof e.code === 'string' ? e.code : '';
    const category = typeof e.errorCategory === 'string' ? e.errorCategory : '';
    const message = typeof e.message === 'string' ? e.message : String(error ?? '');
    if (code === 'MAX_TURNS_EXCEEDED' || category === 'max_turns' || (0, cliSubagent_1.isMaxTurnsErrorText)(message)) {
        return {
            code: 'MAX_TURNS_EXCEEDED',
            kind: 'max_turns',
            message: /max\s*[_-]?turns?/i.test(message)
                ? message
                : message
                    ? `Max turns exceeded: ${message}`
                    : 'Max turns exceeded.',
        };
    }
    if (code === 'APPROVAL_REQUIRED' ||
        category === 'permission_required' ||
        (0, cliSubagent_1.isNonInteractivePermissionErrorText)(message)) {
        return {
            code: 'APPROVAL_REQUIRED',
            kind: 'permission_required',
            message: message || 'Non-interactive approval or permission required.',
        };
    }
    return null;
}
function canonicalFallbackToken(token) {
    const t = token.trim().toLowerCase();
    switch (t) {
        case '429':
        case 'rate_limit':
        case 'rate-limit':
        case 'ratelimit':
            return '429';
        case 'quota_exhausted':
        case 'quota':
        case 'quota-exhausted':
            return 'quota_exhausted';
        case 'network':
        case 'network_error':
        case 'network-error':
            return '503';
        case '503':
        case 'server_error':
        case 'server-error':
        case 'error':
            return '503';
        case 'timeout':
        case 'timed_out':
        case 'timed-out':
            return 'timeout';
        default:
            return t;
    }
}
function shouldFallback(kind, fallbackOn) {
    const canonicalKind = canonicalFallbackToken(kind);
    const normalized = fallbackOn.map(canonicalFallbackToken);
    if (normalized.includes(canonicalKind))
        return true;
    if (canonicalKind === 'quota_exhausted' && normalized.includes('429'))
        return true;
    return false;
}
function defaultCooldownSec(kind) {
    switch (canonicalFallbackToken(kind)) {
        case 'quota_exhausted': return 600;
        case '429': return 120;
        case 'timeout': return 30;
        case '503': return kind === 'network' ? 30 : 60;
        default: return 60;
    }
}
class TaskManager {
    constructor(options) {
        this.controllers = new Map();
        this.store = options.store;
        this.quota = options.quota;
        this.workbuddyModels = options.workbuddyModels;
        this.workbuddyModelsBySource = options.workbuddyModelsBySource;
        this.hubDir = options.hubDir;
        this.lock = options.lock ?? new workspaceLock_1.WorkspaceLock();
        this.profileLock = options.profileLock ?? new workspaceLock_1.WorkbuddyProfileLock();
        this.providerAccounts = options.providerAccounts;
        this.resolveDeps = options.resolveDeps ?? {};
        this.cliReady = options.cliReady === true;
        this.cliBinary = options.cliBinary;
        this.runCliTask = options.runCliTask ?? cliSubagent_1.runCliSubagentTask;
        this.runQoderTraeTask = options.runQoderTraeTask ?? qoderTraeCli_1.runQoderTraeCliTask;
        this.fetchImpl = options.fetch;
        this.now = options.now ?? Date.now;
        this.telemetry = options.telemetry;
        this.analytics = options.analytics;
        this.onDeepseekUsage = options.onDeepseekUsage;
        this.onLocalModelActivity = options.onLocalModelActivity;
    }
    /** Contract UI v3.6 §2 — update CLI readiness after a fresh login/re-probe. */
    setCliReady(ready) {
        this.cliReady = Boolean(ready);
    }
    /** Contract UI v3.6 §2 — update the resolved CLI binary after a fresh re-probe. */
    setCliBinary(binary) {
        this.cliBinary = binary;
    }
    /** REQ-028: Read-only snapshot of busy non-concurrent CLI channels (zero secrets). */
    getBusyChannels(nowMs) {
        return this.profileLock.listBusy(nowMs ?? this.now());
    }
    /**
     * REQ-028: Pick the first idle isolated CLI account slot for a Qoder/Trae provider.
     * Distinct accounts with isolated `--config-dir` / `TRAE_HOME` can safely run in parallel;
     * two sessions targeting the same account profile are serialized/avoided.
     */
    acquireIdleCliAccountSlot(providerId, taskId) {
        const slots = [];
        if (this.providerAccounts) {
            const pid = providerId;
            const active = this.providerAccounts.getActiveAccount(pid);
            const all = this.providerAccounts.listAccounts().filter((a) => a.providerId === pid);
            const ordered = active ? [active, ...all.filter((a) => a.accountKey !== active.accountKey)] : all;
            for (const acc of ordered) {
                const env = this.providerAccounts.resolveAccountCliEnv(pid, acc.accountKey);
                if (env.hasProfileAuth) {
                    slots.push({
                        lockKey: (0, workspaceLock_1.cliAccountLockKey)({ providerId, accountKey: acc.accountKey }),
                        accountKey: acc.accountKey,
                        ...(env.configDir ? { configDir: env.configDir } : {}),
                        ...(env.traeHome ? { traeHome: env.traeHome } : {}),
                    });
                }
            }
        }
        if (slots.length === 0) {
            slots.push({ lockKey: (0, workspaceLock_1.cliAccountLockKey)({ providerId }) });
        }
        let lastHolder = 'unknown';
        let lastRetryAfter = 30000;
        for (const slot of slots) {
            const res = this.profileLock.tryAcquire(slot.lockKey, taskId, {
                retryAfterMs: 30000,
                providerId,
                ...(slot.accountKey ? { accountKey: slot.accountKey } : {}),
            });
            if (res.ok) {
                return {
                    ok: true,
                    lease: res,
                    ...(slot.accountKey ? { accountKey: slot.accountKey } : {}),
                    ...(slot.configDir ? { configDir: slot.configDir } : {}),
                    ...(slot.traeHome ? { traeHome: slot.traeHome } : {}),
                };
            }
            const busyRes = res;
            lastHolder = busyRes.holderTaskId;
            lastRetryAfter = busyRes.retryAfterMs ?? 30000;
        }
        return { ok: false, holderTaskId: lastHolder, retryAfterMs: lastRetryAfter };
    }
    getEffectiveCompaction(override) {
        const storeGetter = this.store
            .getCompactionConfig;
        const stored = typeof storeGetter === 'function' ? storeGetter.call(this.store) : undefined;
        return (0, contextCompactor_1.normalizeCompactionConfig)({
            ...(stored ?? (0, contextCompactor_1.createDefaultCompactionConfig)()),
            ...(this.compaction ?? {}),
            ...(override ?? {}),
        });
    }
    createTask(tool, request) {
        const now = iso(this.now());
        const promptInfo = request.prompt
            ? (0, taskMetadata_1.redactAndBoundTaskText)(request.prompt, taskMetadata_1.TASK_PROMPT_MAX_CHARS)
            : undefined;
        const messages = promptInfo?.text
            ? (0, taskMetadata_1.appendTaskMessage)(undefined, 'user', promptInfo.text, now)
            : undefined;
        const task = {
            taskId: (0, node_crypto_1.randomUUID)(),
            title: (0, taskMetadata_1.deriveTaskTitle)({ prompt: request.prompt }),
            tool,
            status: 'queued',
            startedAt: now,
            updatedAt: now,
            logs: [],
            ...(promptInfo?.text ? { prompt: promptInfo.text } : {}),
            ...(messages ? { messages } : {}),
            thinkingUnavailableReason: taskMetadata_1.THINKING_UNAVAILABLE_REASON,
            ...(request.tier ? { tier: request.tier } : {}),
            ...(request.cwd ? { cwd: request.cwd } : {}),
            ...(request.session_id ? { sessionId: request.session_id } : {}),
        };
        this.store.upsertTask(task);
        return task;
    }
    patchTask(taskId, patch) {
        const current = this.store.getState().tasks.find((t) => t.taskId === taskId);
        if (!current)
            return;
        this.store.upsertTask({ ...current, ...patch, updatedAt: iso(this.now()) });
    }
    log(taskId, line) {
        this.store.appendTaskLog(taskId, line);
    }
    /**
     * Contract P0 v1 §R2.3 — persist the failing source's auth state. The store
     * commit derives `loggedIn:false` and notifies state listeners (hub broadcast).
     */
    recordWorkbuddyAuthFailure(sourceId, auth) {
        try {
            this.store.setWorkbuddyConfig({ auth, loggedIn: false }, sourceId);
        }
        catch {
            /* best-effort persistence */
        }
    }
    /** Synchronously mark a task aborted in the store (before aborting its controller). */
    markAborted(taskId) {
        const current = this.store.getState().tasks.find((t) => t.taskId === taskId);
        if (!current)
            return;
        if (current.status === 'completed' || current.status === 'failed' || current.status === 'aborted')
            return;
        const now = iso(this.now());
        this.store.upsertTask({ ...current, status: 'aborted', endedAt: now, updatedAt: now });
        this.store.appendTaskLog(taskId, 'aborted: user requested');
    }
    isCliTarget(target, tier) {
        const normalized = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(target);
        if (normalized ||
            target === 'workbuddy_cli' ||
            target.startsWith('workbuddy:') ||
            target.startsWith('wb-cn:') ||
            target.startsWith('wb-intl:') ||
            target.startsWith('cn:') ||
            target.startsWith('intl:')) {
            return true;
        }
        if (!tier)
            return false;
        const tiers = this.store.getConfigs().tiers.tiers;
        const tierConfig = tiers[tier] ?? tiers[(0, types_1.normalizeLockedTarget)(tier)];
        return (tierConfig?.chain.some((entry) => entry === 'workbuddy_cli' ||
            entry.startsWith('workbuddy:') ||
            entry.startsWith('wb-cn:') ||
            entry.startsWith('wb-intl:') ||
            (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(entry.split(':')[0]) !== null) === true);
    }
    getWorkbuddyDriver(sourceId) {
        const quota = this.quota;
        const fromMap = quota.oauthCreditsBySource?.[sourceId];
        if (fromMap)
            return fromMap;
        if (typeof quota.getOAuthCredits === 'function') {
            try {
                const driver = quota.getOAuthCredits(sourceId);
                if (driver)
                    return driver;
            }
            catch {
                /* fall back to legacy CN driver */
            }
        }
        return this.quota.oauthCredits;
    }
    getWorkbuddyModelsManager(sourceId) {
        const map = this.workbuddyModelsBySource;
        if (map) {
            if (typeof map.get === 'function') {
                const found = map.get(sourceId);
                if (found)
                    return found;
            }
            else {
                const found = map[sourceId];
                if (found)
                    return found;
            }
        }
        if (sourceId === types_1.WORKBUDDY_SOURCE_CN && this.workbuddyModels)
            return this.workbuddyModels;
        return undefined;
    }
    getWorkbuddyRoutingModels(nowMs) {
        const bySource = {};
        let hasAny = false;
        for (const sourceId of types_1.WORKBUDDY_SOURCE_IDS) {
            const manager = this.getWorkbuddyModelsManager(sourceId);
            if (!manager)
                continue;
            try {
                const snapshot = manager.getSnapshot(nowMs);
                if (snapshot?.models?.length) {
                    bySource[sourceId] = snapshot.models;
                    hasAny = true;
                }
            }
            catch {
                /* best-effort snapshot lookup */
            }
        }
        return hasAny ? bySource : undefined;
    }
    resolveSourceIdForProvider(provider, providerId) {
        const fromProvider = (0, costRouter_1.workbuddySourceForProvider)(provider);
        if (fromProvider)
            return fromProvider;
        const fromProviderId = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(providerId);
        if (fromProviderId)
            return fromProviderId;
        const fromProviderConfigId = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(provider?.id);
        if (fromProviderConfigId)
            return fromProviderConfigId;
        const fromField = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(provider?.workbuddySource);
        return fromField ?? undefined;
    }
    findDecisionProvider(providers, providerId) {
        const exact = providers.find((p) => p.id === providerId);
        if (exact)
            return exact;
        const bySource = (0, costRouter_1.resolveWorkbuddyProviderForSource)(providers, providerId);
        if (bySource)
            return bySource;
        const source = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(providerId);
        if (!source)
            return undefined;
        return providers.find((p) => (0, costRouter_1.workbuddySourceForProvider)(p) === source ||
            (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(p.id) === source);
    }
    resolveResetTimezone(sourceId, state, provider, manager) {
        const fallback = sourceId === types_1.WORKBUDDY_SOURCE_INTL
            ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL
            : timezone_1.DEFAULT_RESET_TIMEZONE_CN;
        const sourceState = (0, costRouter_1.resolveWorkbuddySourceState)(state, sourceId);
        const candidate = sourceState?.resetTimezone ??
            provider?.resetTimezone ??
            (typeof manager?.getResetTimezone === 'function' ? manager.getResetTimezone() : undefined);
        return (0, timezone_1.normalizeResetTimezone)(candidate, fallback);
    }
    async run(tool, request) {
        const initialState = this.store.getState();
        const routingSessionId = request.routing_session_id ?? request.session_id;
        const effectiveInitialState = (0, types_1.resolveEffectiveStateForSession)(initialState, routingSessionId);
        const architecturePolicy = (0, contractV1_1.resolveArchitecturePolicy)(effectiveInitialState.architecture);
        const architectureSnippetSuffix = architecturePolicy.customPromptSnippet
            ? (0, contractV1_1.architecturePromptSuffix)(architecturePolicy.customPromptSnippet)
            : '';
        const effectivePrompt = !request.architecturePromptApplied &&
            architectureSnippetSuffix &&
            !request.prompt.includes(architectureSnippetSuffix)
            ? `${request.prompt}${architectureSnippetSuffix}`
            : request.prompt;
        const requestedMaxTurns = typeof request.maxTurns === 'number' && Number.isFinite(request.maxTurns) && request.maxTurns >= 1
            ? Math.floor(request.maxTurns)
            : undefined;
        const maxTurnCandidates = [requestedMaxTurns, architecturePolicy.maxSubagentTurns].filter((value) => typeof value === 'number' && Number.isFinite(value) && value >= 1);
        const effectiveMaxTurns = maxTurnCandidates.length > 0 ? Math.min(...maxTurnCandidates) : undefined;
        const initialConfigs = this.store.getConfigs();
        const initialNow = this.now();
        const triedCandidates = [];
        const skippedReasons = [];
        let contextWindowFloor;
        let contextFailure;
        const candidateWindow = (candidate) => {
            const raw = Number(candidate.model?.context_window);
            return Number.isFinite(raw) ? raw : 0;
        };
        const collectAvailableProviders = () => {
            try {
                const state = this.store.getState();
                const configs = this.store.getConfigs();
                let visible;
                try {
                    visible = this.store.getVisibleProviders();
                }
                catch {
                    visible = undefined;
                }
                const visibleConfigured = new Map();
                if (Array.isArray(visible)) {
                    for (const item of visible) {
                        if (item && typeof item.id === 'string') {
                            visibleConfigured.set(item.id, item.configured !== false);
                        }
                    }
                }
                const out = [];
                const seen = new Set();
                const add = (id) => {
                    if (!id || seen.has(id))
                        return;
                    seen.add(id);
                    out.push(id);
                };
                for (const provider of configs.providers.providers) {
                    if ((0, types_1.isProviderDisabled)(state, provider.id))
                        continue;
                    const sourceId = this.resolveSourceIdForProvider(provider, provider.id);
                    const providerIsCli = Boolean(sourceId) ||
                        provider.driver === 'cli_subagent' ||
                        (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(provider.id) !== null;
                    if (providerIsCli) {
                        if ((0, qoderTraeCli_1.isQoderTraeProviderId)(provider.id)) {
                            if (visibleConfigured.size > 0 && visibleConfigured.get(provider.id) === false)
                                continue;
                            add(provider.id);
                            continue;
                        }
                        if (!this.cliReady)
                            continue;
                        const canonical = sourceId ?? (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(provider.id) ?? types_1.WORKBUDDY_SOURCE_CN;
                        const wb = (0, costRouter_1.resolveWorkbuddySourceState)(state, canonical) ??
                            (canonical === types_1.WORKBUDDY_SOURCE_CN ? state.workbuddy : undefined);
                        if (wb && wb.enabled === false)
                            continue;
                        if ((0, costRouter_1.isWorkbuddySourceDisabled)(state, canonical, provider.id))
                            continue;
                        if ((0, costRouter_1.isWorkbuddySourceUnavailable)(state, canonical))
                            continue;
                        add(canonical);
                    }
                    else {
                        if (visibleConfigured.size > 0 && visibleConfigured.get(provider.id) === false)
                            continue;
                        add(provider.id);
                    }
                }
                return out;
            }
            catch {
                return [];
            }
        };
        const buildErrorDetails = (extra = {}) => {
            const state = (0, types_1.resolveEffectiveStateForSession)(this.store.getState(), routingSessionId);
            const disabled = Array.isArray(state.disabledProviders) ? [...state.disabledProviders] : [];
            return {
                tried_candidates: [...new Set(triedCandidates)],
                available_providers: collectAvailableProviders(),
                routing: {
                    locked: !state.routing.allowAgentPickEngine,
                    locked_target: state.routing.lockedTarget,
                },
                ...(disabled.length ? { disabled_providers: disabled } : {}),
                ...(skippedReasons.length ? { skipped_candidates: [...new Set(skippedReasons)] } : {}),
                ...extra,
            };
        };
        const contextTooLargeError = (failure) => new TaskManagerError('CONTEXT_TOO_LARGE', `Request exceeds the context window of ${failure.nodeKey} (${failure.contextWindow} tokens) and no larger-window candidate is available.`, {
            status: 422,
            details: buildErrorDetails({
                failed_candidate: failure.nodeKey,
                context_window: failure.contextWindow,
                failure_kind: 'context_too_large',
            }),
        });
        const initialRoutingModels = this.getWorkbuddyRoutingModels(initialNow);
        const packed = request.files?.length ? (0, apiAgent_1.packContextFiles)(request.files, { cwd: request.cwd }) : '';
        const context = [request.context, packed].filter(Boolean).join('\n\n') || undefined;
        const estimatedTokens = (0, fallbackRouter_1.estimateRequestTokens)(effectivePrompt, context);
        let visibleProviderIds;
        try {
            visibleProviderIds = new Set(this.store
                .getVisibleProviders()
                .filter((p) => p.configured ||
                (p.driver === 'cli_subagent' && !(0, qoderTraeCli_1.isQoderTraeProviderId)(p.id)))
                .map((p) => p.id));
        }
        catch {
            visibleProviderIds = new Set(initialConfigs.providers.providers.map((p) => p.id));
        }
        const plan = (0, routingPlan_1.resolveRoutingPlan)({
            channel: 'hub_mcp',
            tool,
            ...(request.engine ? { engine: request.engine } : {}),
            ...(request.tier ? { tier: request.tier } : {}),
            ...(request.workbuddy_model ? { workbuddyModel: request.workbuddy_model } : {}),
            estimatedTokens,
            visibleProviderIds,
            cliReady: this.cliReady,
            ...(initialRoutingModels ? { workbuddyModels: initialRoutingModels } : {}),
            now: initialNow,
            ...(routingSessionId ? { sessionId: routingSessionId } : {}),
        }, initialState, initialConfigs);
        const decision = plan.decisionMeta;
        for (const entry of plan.decisionMeta.skipped) {
            skippedReasons.push(`skipped: ${entry.nodeKey} (${entry.reason})`);
        }
        if (!plan.allowed) {
            const baseDetails = buildErrorDetails({
                target: decision.target,
                ...(decision.providerId ? { provider: decision.providerId } : {}),
                ...(decision.modelId ? { model: decision.modelId } : {}),
            });
            if (decision.rejectedCode === 'SOLO_MODE_ACTIVE') {
                throw new TaskManagerError('SOLO_MODE_ACTIVE', decision.reason || 'Solo mode is active; subagent dispatch is forbidden.', {
                    status: 409,
                    details: {
                        ...baseDetails,
                        hint: decision.hint ?? 'Switch the Subagent Hub architecture away from Solo to dispatch subagents.',
                    },
                });
            }
            if (decision.rejectedCode === 'ARCHITECTURE_MODE_BLOCKED') {
                throw new TaskManagerError('ARCHITECTURE_MODE_BLOCKED', decision.reason || 'Architecture mode blocks subagent dispatch.', {
                    status: 409,
                    details: {
                        ...baseDetails,
                        hint: decision.hint ??
                            'Enable subagent dispatch in the Custom architecture rule, or switch architecture mode.',
                    },
                });
            }
            if (decision.rejectedCode === 'ARCHITECTURE_TIER_NOT_ALLOWED') {
                throw new TaskManagerError('ARCHITECTURE_TIER_NOT_ALLOWED', decision.reason || 'Requested tier is not allowed by the Custom architecture rule.', {
                    status: 422,
                    details: {
                        ...baseDetails,
                        hint: decision.hint ?? 'Use one of the tiers allowed by the Custom architecture rule.',
                    },
                });
            }
            if (decision.rejectedCode === 'CLI_NOT_CONFIGURED') {
                throw new TaskManagerError('CLI_NOT_CONFIGURED', CLI_NOT_CONFIGURED, {
                    status: 409,
                    details: baseDetails,
                });
            }
            if (decision.rejectedCode === 'CONTEXT_TOO_LARGE') {
                throw new TaskManagerError('CONTEXT_TOO_LARGE', decision.reason || 'Request exceeds the context window of all available candidates', {
                    status: 422,
                    details: buildErrorDetails({
                        target: decision.target,
                        failure_kind: 'context_too_large',
                    }),
                });
            }
            throw new TaskManagerError('NO_CANDIDATES', decision.reason || `No eligible provider for target "${decision.target}".`, { status: 422, details: baseDetails });
        }
        const target = decision.target;
        const explicitSingleTarget = plan.scope.isExplicitSingleTarget;
        const explicitLock = plan.scope.isExplicitLock;
        const cliSingleLock = plan.scope.isCliSingleLock;
        let task;
        if (request.resumeTaskId) {
            const existing = this.store.getState().tasks.find((t) => t.taskId === request.resumeTaskId);
            if (!existing) {
                throw new TaskManagerError('TASK_NOT_FOUND', `Task ${request.resumeTaskId} was not found.`, { status: 404 });
            }
            if (this.controllers.has(existing.taskId)) {
                throw new TaskManagerError('TASK_BUSY', 'Task is already running.', { status: 409 });
            }
            const resumeNow = iso(this.now());
            const { endedAt: _endedAt, error: _error, thinking: _thinking, ...rest } = existing;
            task = {
                ...rest,
                status: 'queued',
                updatedAt: resumeNow,
                title: (0, taskMetadata_1.deriveTaskTitle)({ explicitTitle: existing.title, prompt: existing.prompt, isFollowUp: true }),
                thinkingUnavailableReason: taskMetadata_1.THINKING_UNAVAILABLE_REASON,
            };
            this.store.upsertTask(task);
        }
        else {
            task = this.createTask(tool, {
                prompt: effectivePrompt,
                ...(request.tier ? { tier: request.tier } : {}),
                ...(request.cwd ? { cwd: request.cwd } : {}),
                ...(request.session_id ? { sessionId: request.session_id } : {}),
            });
        }
        const controller = new AbortController();
        const externalSignal = request.signal;
        const onExternalAbort = () => controller.abort();
        if (externalSignal) {
            if (externalSignal.aborted)
                controller.abort();
            else
                externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
        this.controllers.set(task.taskId, controller);
        this.patchTask(task.taskId, {
            status: 'running',
            ...(decision.providerId ? { provider: decision.providerId } : {}),
            ...(decision.modelId ? { model: decision.modelId } : {}),
        });
        this.log(task.taskId, `policy: ${decision.reason} (${decision.displayBadge})`);
        // Telemetry activity id mirrors the task id so abort/recover can be routed.
        const activityId = task.taskId;
        let activityStarted = false;
        let chosenProviderId;
        let chosenModelId;
        let chosenContextWindow;
        let lastThinking;
        let lastUsage;
        let lastCostUsd;
        let lastCostCny;
        let lastCreditsSpent;
        const beginTelemetry = (providerId, modelId) => {
            if (!this.telemetry || activityStarted)
                return;
            const checkpoint = {
                providerId,
                modelId,
                ...(request.thinking_level ? { thinkingLevel: request.thinking_level } : {}),
                ...(request.session_id ? { sessionId: request.session_id } : {}),
                prompt: effectivePrompt,
                ...(request.cwd ? { cwd: request.cwd } : {}),
                savedAt: this.now(),
            };
            this.telemetry.beginActivity({
                id: activityId,
                source: 'hub_mcp',
                providerId,
                modelId,
                checkpoint,
            });
            activityStarted = true;
        };
        const runBody = async () => {
            const effectiveTierId = request.tier ?? decision.tier;
            const tierConfig = (effectiveTierId ? initialConfigs.tiers.tiers[effectiveTierId] : undefined) ??
                (effectiveTierId
                    ? initialConfigs.tiers.tiers[(0, types_1.normalizeLockedTarget)(effectiveTierId)]
                    : undefined);
            const fallbackOn = tierConfig?.fallback_on ?? DEFAULT_FALLBACK_ON;
            const timeoutMs = tierConfig?.timeout_ms;
            const selected = plan.candidates.map((c) => ({
                nodeKey: c.nodeKey,
                provider: c.provider,
                model: c.model,
                ...(c.warning ? { warning: c.warning } : {}),
                ...(c.workbuddySource ? { workbuddySource: c.workbuddySource } : {}),
            }));
            const seenCandidates = new Set();
            const candidates = [];
            for (const candidate of selected) {
                if (!candidate || !candidate.provider || !candidate.model)
                    continue;
                const sourceId = (candidate.workbuddySource ? (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(candidate.workbuddySource) : undefined) ??
                    this.resolveSourceIdForProvider(candidate.provider, candidate.provider.id);
                const key = sourceId ? `${sourceId}:${candidate.model.id}` : candidate.nodeKey;
                if (seenCandidates.has(key))
                    continue;
                seenCandidates.add(key);
                candidates.push(candidate);
                if (candidates.length >= MAX_RELAY_CANDIDATES)
                    break;
            }
            if (!candidates.length) {
                throw new TaskManagerError('NO_CANDIDATES', `No eligible provider for target "${target}".`, {
                    status: 422,
                    details: buildErrorDetails({ target }),
                });
            }
            let lastError;
            for (let index = 0; index < candidates.length; index += 1) {
                if (controller.signal.aborted) {
                    if (lastError !== undefined)
                        throw lastError;
                    throw new cliSubagent_1.CliSubagentError('ABORTED', 'Task aborted.');
                }
                const candidate = candidates[index];
                const freshState = this.store.getState();
                const freshConfigs = this.store.getConfigs();
                const freshProvider = freshConfigs.providers.providers.find((p) => p.id === candidate.provider.id) ??
                    this.findDecisionProvider(freshConfigs.providers.providers, candidate.provider.id) ??
                    candidate.provider;
                const isQoderTraeCli = (0, qoderTraeCli_1.isQoderTraeProviderId)(freshProvider.id);
                const resolvedSourceId = isQoderTraeCli
                    ? undefined
                    : this.resolveSourceIdForProvider(freshProvider, freshProvider.id) ??
                        (candidate.workbuddySource ? (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(candidate.workbuddySource) : undefined) ??
                        this.resolveSourceIdForProvider(candidate.provider, candidate.provider.id);
                const candidateIsCli = !isQoderTraeCli &&
                    (Boolean(resolvedSourceId) ||
                        freshProvider.driver === 'cli_subagent' ||
                        (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(freshProvider.id) !== null);
                const effectiveSourceId = candidateIsCli
                    ? (resolvedSourceId ?? types_1.WORKBUDDY_SOURCE_CN)
                    : undefined;
                const nodeKey = `${freshProvider.id}:${candidate.model.id}`;
                const modelWindow = candidateWindow(candidate);
                if (contextWindowFloor !== undefined && modelWindow <= contextWindowFloor) {
                    const reason = `skipped: ${nodeKey} (context_window_too_small)`;
                    this.log(task.taskId, reason);
                    skippedReasons.push(reason);
                    continue;
                }
                const disabled = (0, types_1.isProviderDisabled)(freshState, freshProvider.id) ||
                    (effectiveSourceId
                        ? (0, costRouter_1.isWorkbuddySourceDisabled)(freshState, effectiveSourceId, freshProvider.id)
                        : false);
                if (disabled) {
                    if (explicitSingleTarget) {
                        throw new TaskManagerError('NO_CANDIDATES', `Provider ${freshProvider.id} is disabled by user`, {
                            status: 422,
                            details: buildErrorDetails({
                                failed_candidate: nodeKey,
                                failure_kind: 'provider_disabled',
                            }),
                        });
                    }
                    const reason = `skipped: ${nodeKey} (provider_disabled)`;
                    this.log(task.taskId, reason);
                    skippedReasons.push(reason);
                    continue;
                }
                if (!explicitSingleTarget) {
                    if (candidateIsCli) {
                        if (!this.cliReady) {
                            const reason = `skipped: ${effectiveSourceId}:${candidate.model.id} (cli_not_configured)`;
                            this.log(task.taskId, reason);
                            skippedReasons.push(reason);
                            continue;
                        }
                        if (effectiveSourceId && (0, costRouter_1.isWorkbuddySourceUnavailable)(freshState, effectiveSourceId)) {
                            const reason = `skipped: ${effectiveSourceId}:${candidate.model.id} (source_unavailable)`;
                            this.log(task.taskId, reason);
                            skippedReasons.push(reason);
                            continue;
                        }
                        const checkNow = this.now();
                        const routeModels = this.getWorkbuddyRoutingModels(checkNow);
                        const routeMeta = effectiveSourceId
                            ? (0, costRouter_1.findWorkbuddyRoutingModel)(candidate.model.id, routeModels, effectiveSourceId)
                            : undefined;
                        if (effectiveSourceId && (0, costRouter_1.isWorkbuddyFreeQuotaExhausted)(routeMeta, checkNow)) {
                            const reason = `skipped: ${effectiveSourceId}:${candidate.model.id} (free_quota_exhausted)`;
                            this.log(task.taskId, reason);
                            skippedReasons.push(reason);
                            continue;
                        }
                        const checkDriver = effectiveSourceId ? this.getWorkbuddyDriver(effectiveSourceId) : undefined;
                        const driverCooling = checkDriver &&
                            typeof checkDriver
                                .isModelCoolingDown === 'function' &&
                            checkDriver.isModelCoolingDown(candidate.model.id, checkNow);
                        if (driverCooling ||
                            (0, costRouter_1.isWorkbuddyNodeCoolingDown)(freshState, freshProvider.id, effectiveSourceId, nodeKey, checkNow)) {
                            const reason = `skipped: ${effectiveSourceId}:${candidate.model.id} (cooldown)`;
                            this.log(task.taskId, reason);
                            skippedReasons.push(reason);
                            continue;
                        }
                    }
                }
                if (candidateIsCli && effectiveSourceId && this.cliReady) {
                    const sourceId = effectiveSourceId;
                    const wb = (0, costRouter_1.resolveWorkbuddySourceState)(freshState, sourceId) ?? freshState.workbuddy;
                    const driver = this.getWorkbuddyDriver(sourceId);
                    const manager = this.getWorkbuddyModelsManager(sourceId);
                    const edition = (0, workbuddyProfiles_1.editionForSourceId)(sourceId);
                    const resetTimezone = this.resolveResetTimezone(sourceId, freshState, freshProvider, manager);
                    const profileDir = this.hubDir ? (0, workbuddyProfiles_1.getWorkbuddyProfileDir)(this.hubDir, sourceId) : undefined;
                    const cliModel = candidate.model.id || decision.modelId || request.workbuddy_model || wb.selectedModel || 'workbuddy-default';
                    const permissionMode = (0, cliSubagent_1.normalizeWorkbuddyPermissionMode)(request.permission_mode) ??
                        (0, cliSubagent_1.normalizeWorkbuddyPermissionMode)(wb.permissionMode) ??
                        'acceptEdits';
                    const attemptNow = this.now();
                    const attemptRoutingModels = this.getWorkbuddyRoutingModels(attemptNow);
                    const wbModelMeta = (0, costRouter_1.findWorkbuddyRoutingModel)(cliModel, attemptRoutingModels, sourceId);
                    const isFreeModel = wbModelMeta
                        ? wbModelMeta.multiplier === 0 ||
                            wbModelMeta.badge === 'free_now' ||
                            Boolean(wbModelMeta?.freeQuota) ||
                            wbModelMeta.freeQuotaMode !== undefined
                        : sourceId === types_1.WORKBUDDY_SOURCE_CN
                            ? cliModel === 'Hy4 flash' || cliModel === 'hy4flash-free'
                            : false;
                    const explicitWorkbuddyLock = !freshState.routing.allowAgentPickEngine ||
                        explicitLock ||
                        explicitSingleTarget ||
                        cliSingleLock ||
                        Boolean(request.workbuddy_model) ||
                        Boolean(request.engine && this.isCliTarget(request.engine));
                    const modelExhaustedNow = wbModelMeta?.exhaustedToday === true &&
                        (!wbModelMeta.resetAt ||
                            !Number.isFinite(Date.parse(wbModelMeta.resetAt)) ||
                            attemptNow < Date.parse(wbModelMeta.resetAt));
                    const lockWarning = explicitSingleTarget
                        ? decision.warning ??
                            candidate.warning ??
                            (modelExhaustedNow && explicitWorkbuddyLock ? 'free_quota_exhausted_override' : undefined)
                        : candidate.warning ??
                            (modelExhaustedNow && explicitWorkbuddyLock ? 'free_quota_exhausted_override' : undefined);
                    if (lockWarning) {
                        this.log(task.taskId, `warning: ${lockWarning} ${sourceId}:${cliModel}`);
                        this.store.emitFlash({
                            kind: 'warning',
                            text: `WorkBuddy explicit lock warning (${lockWarning}) for ${sourceId}:${cliModel}`,
                            provider: 'workbuddy',
                            providerId: sourceId,
                            sourceId,
                            edition,
                            model: cliModel,
                        });
                    }
                    const effectiveProfileDir = profileDir ??
                        path.join(os.homedir(), '.workbuddy-hub', 'profiles', edition === 'intl' ? 'wb-intl' : 'wb-cn');
                    const profileLockKey = (0, workspaceLock_1.workbuddyProfileLockKey)({
                        edition,
                        profileDir: effectiveProfileDir,
                    });
                    const preLease = this.profileLock.tryAcquire(profileLockKey, task.taskId, {
                        retryAfterMs: 30000,
                        providerId: sourceId,
                    });
                    if (!preLease.ok) {
                        const busy = preLease;
                        const busyError = new TaskManagerError('WORKBUDDY_PROFILE_BUSY', `WorkBuddy profile is busy (held by task ${busy.holderTaskId}); wait, switch edition/account, or run directly.`, {
                            status: 409,
                            details: buildErrorDetails({
                                holderTaskId: busy.holderTaskId,
                                retryAfterMs: busy.retryAfterMs ?? 30000,
                                hint: 'Wait for the active WorkBuddy task to finish, or switch WorkBuddy edition/account.',
                                edition,
                                sourceId,
                                busyChannels: this.profileLock.listBusy(this.now()),
                            }),
                        });
                        if (!explicitSingleTarget) {
                            const reason = `skipped: ${sourceId}:${cliModel} (profile_busy_avoided, holder=${busy.holderTaskId})`;
                            this.log(task.taskId, reason);
                            skippedReasons.push(reason);
                            lastError = busyError;
                            continue;
                        }
                        this.log(task.taskId, `blocked: WORKBUDDY_PROFILE_BUSY (${sourceId}, holder=${busy.holderTaskId})`);
                        throw busyError;
                    }
                    chosenProviderId = sourceId;
                    chosenModelId = cliModel;
                    chosenContextWindow = candidateWindow(candidate) || undefined;
                    this.patchTask(task.taskId, { provider: sourceId, ...(cliModel ? { model: cliModel } : {}) });
                    beginTelemetry(sourceId, cliModel);
                    triedCandidates.push(nodeKey);
                    this.log(task.taskId, `attempt: ${sourceId}:${cliModel} (cli)`);
                    const compactionConfig = this.getEffectiveCompaction(request.compaction);
                    let attemptSessionId = request.session_id;
                    let profileLease = preLease;
                    try {
                        let progressPrev = { input: 0, output: 0, cached: 0 };
                        const wbMaxTurns = typeof wb.maxTurns === 'number' && Number.isFinite(wb.maxTurns) && wb.maxTurns > 0
                            ? Math.floor(wb.maxTurns)
                            : undefined;
                        const cliTurnCandidates = [effectiveMaxTurns, wbMaxTurns].filter((value) => typeof value === 'number' && value >= 1);
                        const cliMaxTurns = cliTurnCandidates.length > 0 ? Math.min(...cliTurnCandidates) : undefined;
                        const cliResult = await this.runCliTask({
                            prompt: effectivePrompt,
                            ...(context ? { context } : {}),
                            ...(request.cwd ? { cwd: request.cwd } : {}),
                            ...(cliModel ? { model: cliModel } : {}),
                            permissionMode,
                            ...(cliMaxTurns !== undefined ? { maxTurns: cliMaxTurns } : {}),
                            ...(request.session_id ? { resumeSessionId: request.session_id } : {}),
                            ...(wb.creditFuseLimit > 0 ? { creditFuseLimit: wb.creditFuseLimit } : {}),
                            ...(timeoutMs ? { timeoutMs } : {}),
                            compaction: compactionConfig,
                            signal: controller.signal,
                            ...(this.cliBinary ? { binary: this.cliBinary } : {}),
                            sourceId,
                            edition,
                            resetTimezone,
                            ...(profileDir ? { profileDir } : {}),
                            ...(this.hubDir ? { hubDir: this.hubDir } : {}),
                            onProgress: (info) => {
                                const t = info.totals;
                                const cur = {
                                    input: Math.max(0, t.input),
                                    output: Math.max(0, t.output),
                                    cached: Math.max(0, t.cached),
                                };
                                const reset = cur.input < progressPrev.input ||
                                    cur.output < progressPrev.output ||
                                    cur.cached < progressPrev.cached;
                                const base = reset ? { input: 0, output: 0, cached: 0 } : progressPrev;
                                const dInput = Math.max(0, cur.input - base.input);
                                const dOutput = Math.max(0, cur.output - base.output);
                                const dCached = Math.max(0, cur.cached - base.cached);
                                const dMiss = Math.max(0, Math.max(0, cur.input - cur.cached) - Math.max(0, base.input - base.cached));
                                progressPrev = cur;
                                this.telemetry?.updateActivity(activityId, {
                                    ...(dInput > 0 ? { inputTokens: dInput } : {}),
                                    ...(dOutput > 0 ? { outputTokens: dOutput } : {}),
                                    ...(dCached > 0 ? { cacheHitTokens: dCached } : {}),
                                    ...(dMiss > 0 ? { cacheMissTokens: dMiss } : {}),
                                    ...(dInput + dOutput > 0 ? { totalTokens: dInput + dOutput } : {}),
                                });
                                if (info.sessionId) {
                                    attemptSessionId = info.sessionId;
                                    this.patchTask(task.taskId, { sessionId: info.sessionId });
                                }
                            },
                        });
                        const usage = {
                            input: cliResult.usage.input,
                            output: cliResult.usage.output,
                            ...(cliResult.usage.cached > 0 ? { cached: cliResult.usage.cached } : {}),
                            ...(cliResult.usage.reasoning > 0 ? { reasoning: cliResult.usage.reasoning } : {}),
                        };
                        lastUsage = usage;
                        lastThinking = pickThinking(cliResult);
                        const creditsUsed = cliResult.usage.creditsUsed;
                        const quotaWithLedger = this.quota;
                        const ledgerSessionId = cliResult.sessionId || attemptSessionId || request.session_id;
                        if (ledgerSessionId)
                            attemptSessionId = ledgerSessionId;
                        const ledgerOutcome = profileDir && typeof quotaWithLedger.recordWorkbuddyJsonlUsage === 'function'
                            ? quotaWithLedger.recordWorkbuddyJsonlUsage(profileDir, ledgerSessionId, sourceId)
                            : undefined;
                        const ledgerUsed = ledgerOutcome?.result.creditSource === 'jsonl_ledger';
                        const effectiveCreditsUsed = ledgerUsed
                            ? (ledgerOutcome?.summary.totals.actualCredits ?? 0)
                            : creditsUsed;
                        if (effectiveCreditsUsed > 0) {
                            lastCreditsSpent = effectiveCreditsUsed;
                        }
                        else if (cliResult.usage.costUsd > 0) {
                            lastCostUsd = cliResult.usage.costUsd;
                        }
                        const resolvedModel = cliModel || cliResult.model;
                        try {
                            const observedModel = cliResult.model || cliModel;
                            if (observedModel) {
                                this.getWorkbuddyModelsManager(sourceId)?.recordObservedModel(observedModel);
                            }
                        }
                        catch {
                            /* model observation is best-effort */
                        }
                        if (!ledgerUsed) {
                            this.quota.recordWorkbuddyCredits(creditsUsed, cliResult.freeQuota
                                ? {
                                    freeQuota: {
                                        remainingPercent: cliResult.freeQuota.remainingPercent,
                                        ...(cliResult.freeQuota.used !== undefined
                                            ? { used: cliResult.freeQuota.used }
                                            : {}),
                                        ...(cliResult.freeQuota.limit !== undefined
                                            ? { limit: cliResult.freeQuota.limit }
                                            : {}),
                                    },
                                }
                                : undefined, sourceId);
                            if (creditsUsed > 0) {
                                driver.deductPackageCredits(creditsUsed);
                            }
                        }
                        driver.recordDailyUsage({
                            inputTokens: cliResult.usage.input,
                            cacheReadTokens: cliResult.usage.cached,
                            cacheWriteTokens: cliResult.usage.cacheWrite ?? 0,
                            outputTokens: cliResult.usage.output,
                            estimatedCreditsSpent: ledgerUsed ? 0 : creditsUsed,
                        });
                        driver.healCredentialHealth();
                        // Contract UI v3.4 §1 — dual-signal decoupled free-quota accounting.
                        if (cliResult.freeQuotaFieldEntries?.length) {
                            driver.recordFreeQuotaFieldEntries('stream_json', cliResult.freeQuotaFieldEntries);
                        }
                        const freeQuotaRun = driver.recordFreeQuotaRun(resolvedModel, {
                            creditsUsed,
                            requests: 1,
                            inputTokens: cliResult.usage.input,
                            cacheReadTokens: cliResult.usage.cached,
                            outputTokens: cliResult.usage.output,
                            isFreeModel,
                        }, this.now());
                        if (cliResult.serverFreeQuota) {
                            driver.applyFreeQuotaServerExtraction(resolvedModel, cliResult.serverFreeQuota, this.now());
                        }
                        const spent = effectiveCreditsUsed > 0
                            ? `${Number.isInteger(effectiveCreditsUsed) ? effectiveCreditsUsed : effectiveCreditsUsed.toFixed(2)} credits`
                            : cliResult.usage.costUsd > 0
                                ? `$${cliResult.usage.costUsd.toFixed(4)}`
                                : '0 credits';
                        const sessionId = cliResult.sessionId || attemptSessionId || request.session_id || (0, node_crypto_1.randomUUID)();
                        const compactionCount = Math.max(0, Math.floor(cliResult.compactionCount ?? 0));
                        const savedTokensEst = Math.max(0, Math.floor(cliResult.savedTokensEst ?? 0));
                        if (compactionCount > 0) {
                            this.log(task.taskId, `compaction: count=${compactionCount} saved~${savedTokensEst} tokens`);
                        }
                        if (freeQuotaRun?.signal === 'credit_fallback_detected') {
                            // Temporary daily fallback: kick out of today's free_first, never strip free_now.
                            this.log(task.taskId, `free-quota: credit_fallback_detected (${resolvedModel})`);
                            this.store.emitFlash({
                                kind: 'fallback',
                                text: `free_quota_exhausted_fallback (${resolvedModel})`,
                                provider: 'workbuddy',
                                providerId: sourceId,
                                sourceId,
                                edition,
                                model: resolvedModel,
                            });
                        }
                        else if (freeQuotaRun?.signal === 'multiplier_drift') {
                            const drift = manager?.verifyMultiplierDrift(resolvedModel, creditsUsed);
                            if (drift?.drifted) {
                                this.store.emitFlash({
                                    kind: 'warning',
                                    text: drift.reason ?? `Multiplier drift detected for ${resolvedModel}`,
                                    provider: 'workbuddy',
                                    providerId: sourceId,
                                    sourceId,
                                    edition,
                                    model: resolvedModel,
                                });
                            }
                        }
                        const final = {
                            taskId: task.taskId,
                            text: cliResult.text,
                            metaLine: '',
                            provider: sourceId,
                            model: resolvedModel,
                            spent,
                            tokens: usage,
                            sessionId,
                            ...(lockWarning ? { warning: lockWarning } : {}),
                            compactionCount,
                            savedTokensEst,
                        };
                        final.metaLine = metaFooter(final);
                        this.patchTask(task.taskId, {
                            status: 'completed',
                            provider: sourceId,
                            model: resolvedModel,
                            spent,
                            spentCredits: effectiveCreditsUsed,
                            creditSource: ledgerUsed ? 'jsonl_ledger' : 'jsonl_missing',
                            tokens: usage,
                            sessionId,
                            compactionCount,
                            savedTokensEst,
                            endedAt: iso(this.now()),
                        });
                        this.log(task.taskId, `completed: ${sourceId}:${resolvedModel} spent=${spent}`);
                        return final;
                    }
                    catch (error) {
                        if (error instanceof TaskManagerError && error.code === 'WORKBUDDY_PROFILE_BUSY')
                            throw error;
                        if (error instanceof cliSubagent_1.CliSubagentError) {
                            const quotaWithLedger = this.quota;
                            const errSessionId = error.sessionId || attemptSessionId || request.session_id;
                            if (errSessionId)
                                attemptSessionId = errSessionId;
                            const ledgerOutcomeErr = profileDir && typeof quotaWithLedger.recordWorkbuddyJsonlUsage === 'function'
                                ? quotaWithLedger.recordWorkbuddyJsonlUsage(profileDir, errSessionId, sourceId)
                                : undefined;
                            const ledgerUsedErr = ledgerOutcomeErr?.result.creditSource === 'jsonl_ledger';
                            if (!ledgerUsedErr && error.usage && error.usage.creditsUsed > 0) {
                                this.quota.recordWorkbuddyCredits(error.usage.creditsUsed, undefined, sourceId);
                            }
                            if (ledgerUsedErr) {
                                const ledgerErrCredits = ledgerOutcomeErr?.summary.totals.actualCredits ?? 0;
                                if (ledgerErrCredits > 0)
                                    lastCreditsSpent = ledgerErrCredits;
                                this.patchTask(task.taskId, {
                                    ...(errSessionId ? { sessionId: errSessionId } : {}),
                                    creditSource: 'jsonl_ledger',
                                    spentCredits: ledgerErrCredits,
                                    spent: `${Number.isInteger(ledgerErrCredits) ? ledgerErrCredits : ledgerErrCredits.toFixed(2)} credits`,
                                });
                            }
                            else {
                                this.patchTask(task.taskId, {
                                    ...(errSessionId ? { sessionId: errSessionId } : {}),
                                    creditSource: 'jsonl_missing',
                                });
                            }
                            const errNow = this.now();
                            const errExtraction = error.freeQuotaExtraction ??
                                (0, workbuddyFreeQuota_1.extractServerFreeQuotaFromText)(error.message || '', {
                                    source: 'error_text',
                                    modelId: cliModel,
                                    nowMs: errNow,
                                    resetTimezone,
                                });
                            if (error.freeQuotaFieldEntries?.length) {
                                driver.recordFreeQuotaFieldEntries('error_text', error.freeQuotaFieldEntries);
                            }
                            if (errExtraction) {
                                const hardLimitRun = driver.recordFreeQuotaHardLimit(cliModel, errExtraction, {
                                    nowMs: errNow,
                                    isFreeModel,
                                    ...(error.usage
                                        ? {
                                            usage: {
                                                requests: 1,
                                                inputTokens: error.usage.input,
                                                cacheReadTokens: error.usage.cached,
                                                outputTokens: error.usage.output,
                                            },
                                        }
                                        : {}),
                                });
                                if (hardLimitRun?.signal === 'hard_limit_error') {
                                    this.log(task.taskId, `free-quota: hard_limit_error (${cliModel})`);
                                    this.store.emitFlash({
                                        kind: 'warning',
                                        text: `free-quota hard_limit_error (${cliModel})`,
                                        provider: 'workbuddy',
                                        providerId: sourceId,
                                        sourceId,
                                        edition,
                                        model: cliModel,
                                    });
                                }
                            }
                            if (error.usage) {
                                lastUsage = {
                                    input: error.usage.input,
                                    output: error.usage.output,
                                    ...(error.usage.cached > 0 ? { cached: error.usage.cached } : {}),
                                    ...(error.usage.reasoning > 0 ? { reasoning: error.usage.reasoning } : {}),
                                };
                            }
                            if (error.code === 'CREDIT_FUSE_TRIPPED') {
                                this.store.emitFlash({
                                    kind: 'fuse',
                                    text: error.message,
                                    provider: 'workbuddy',
                                    providerId: sourceId,
                                    sourceId,
                                    edition,
                                    model: cliModel,
                                });
                            }
                            if (error.errorCategory === 'auth_expired' || error.code === 'AUTH_ERROR') {
                                this.recordWorkbuddyAuthFailure(sourceId, {
                                    state: 'auth_expired',
                                    verifiedAt: null,
                                    lastAuthError: error.message,
                                    lastErrorCode: error.code,
                                });
                                driver.pauseCredentialHealth(error.message, error.code);
                            }
                            else if (error.errorCategory === 'account_restricted' ||
                                error.code === 'ACCOUNT_RESTRICTED') {
                                const restrictedCode = /\b11140\b/.test(error.message ?? '') || String(error.code) === '11140'
                                    ? 11140
                                    : error.code;
                                this.recordWorkbuddyAuthFailure(sourceId, {
                                    state: 'account_restricted',
                                    verifiedAt: null,
                                    lastAuthError: error.message,
                                    lastErrorCode: restrictedCode,
                                });
                                driver.pauseCredentialHealth(error.message, restrictedCode);
                            }
                            else if (error.errorCategory === 'pro_required') {
                                driver.setModelCooldown(cliModel, 24 * 3600000, 'pro_required');
                            }
                            else if (error.errorCategory === 'model_rate_limited') {
                                driver.setModelCooldown(cliModel, 10 * 60000, 'model_rate_limited');
                            }
                            else if (error.errorCategory === 'quota_exhausted' ||
                                error.code === 'QUOTA_EXHAUSTED') {
                                driver.setModelCooldown(cliModel, 10 * 60000, 'quota_exhausted');
                            }
                        }
                        if (!controller.signal.aborted) {
                            const status = errorStatus(error);
                            this.telemetry?.recordProviderError(activityId, {
                                ...(status !== undefined ? { status } : {}),
                                message: error instanceof Error ? error.message : String(error),
                                ...(isFatalError(error) ? { fatal: true } : {}),
                            });
                        }
                        if (controller.signal.aborted ||
                            (error instanceof cliSubagent_1.CliSubagentError &&
                                (error.code === 'ABORTED' || error.code === 'CREDIT_FUSE_TRIPPED'))) {
                            throw error;
                        }
                        const terminal = classifyTerminalTaskError(error);
                        if (terminal) {
                            this.log(task.taskId, `fail-fast: ${terminal.kind} (${nodeKey})`);
                            throw new TaskManagerError(terminal.code, terminal.message, {
                                status: 422,
                                details: buildErrorDetails({
                                    failed_candidate: nodeKey,
                                    failure_kind: terminal.kind,
                                }),
                            });
                        }
                        const { kind, retryAfterSec } = classifyFallbackError(error);
                        if (kind === 'context') {
                            const failedWindow = candidateWindow(candidate);
                            contextWindowFloor = Math.max(contextWindowFloor ?? 0, failedWindow);
                            contextFailure = { nodeKey, contextWindow: failedWindow };
                            lastError = error;
                            const hasLarger = candidates
                                .slice(index + 1)
                                .some((next) => candidateWindow(next) > contextWindowFloor);
                            if (!hasLarger) {
                                this.log(task.taskId, `fail-fast: context_too_large (${nodeKey}, window=${failedWindow})`);
                                throw contextTooLargeError(contextFailure);
                            }
                            this.log(task.taskId, `context escalation: ${nodeKey} (window=${failedWindow}) -> larger window only`);
                            this.telemetry?.updateActivity(activityId, { retryIncrement: 1 });
                            continue;
                        }
                        if (explicitSingleTarget || !shouldFallback(kind, fallbackOn))
                            throw error;
                        lastError = error;
                        const cooldownKey = nodeKey;
                        const until = iso(this.now() + (retryAfterSec ?? defaultCooldownSec(kind)) * 1000);
                        this.store.setCooldown(cooldownKey, {
                            until,
                            reason: kind,
                            ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
                        });
                        this.store.emitFlash({
                            kind: 'fallback',
                            text: `Cooling down ${cooldownKey} (${kind})`,
                            provider: cooldownKey.split(':')[0],
                            providerId: sourceId,
                            sourceId,
                            edition,
                        });
                        this.log(task.taskId, `cooldown: ${cooldownKey} (${kind})`);
                        this.telemetry?.updateActivity(activityId, { retryIncrement: 1 });
                        const next = candidates[index + 1];
                        if (next && !controller.signal.aborted) {
                            const nextSource = (next.workbuddySource ? (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(next.workbuddySource) : undefined) ??
                                this.resolveSourceIdForProvider(next.provider, next.provider.id);
                            this.store.emitFlash({
                                kind: 'fallback',
                                text: `Fallback ${cooldownKey} -> ${next.nodeKey} (${kind})`,
                                provider: nextSource ?? next.provider.id,
                                ...(nextSource
                                    ? {
                                        providerId: nextSource,
                                        sourceId: nextSource,
                                        edition: (0, workbuddyProfiles_1.editionForSourceId)(nextSource),
                                    }
                                    : {}),
                                model: next.model.id,
                            });
                            this.log(task.taskId, `fallback: ${cooldownKey} -> ${next.nodeKey} (${kind})`);
                            this.telemetry?.updateActivity(activityId, { retryIncrement: 1 });
                            continue;
                        }
                        throw error;
                    }
                    finally {
                        profileLease?.release();
                    }
                }
                if (isQoderTraeCli) {
                    const family = (0, qoderTraeCli_1.qoderTraeFamilyOf)(freshProvider.id);
                    if (!explicitSingleTarget && family && !(0, qoderTraeCli_1.resolveQoderTraeCliBinary)(family).available) {
                        const reason = `skipped: ${nodeKey} (cli_not_configured)`;
                        this.log(task.taskId, reason);
                        skippedReasons.push(reason);
                        continue;
                    }
                    const slotAcquire = this.acquireIdleCliAccountSlot(freshProvider.id, task.taskId);
                    if (!slotAcquire.ok) {
                        const busySlot = slotAcquire;
                        const busyErr = new TaskManagerError('CLI_PROFILE_BUSY', `${freshProvider.id} CLI account profile is busy (held by task ${busySlot.holderTaskId}); wait, add an isolated account, or route to another idle provider.`, {
                            status: 409,
                            details: buildErrorDetails({
                                holderTaskId: busySlot.holderTaskId,
                                retryAfterMs: busySlot.retryAfterMs,
                                providerId: freshProvider.id,
                                busyChannels: this.profileLock.listBusy(this.now()),
                            }),
                        });
                        if (!explicitSingleTarget) {
                            const reason = `skipped: ${nodeKey} (profile_busy_avoided, holder=${busySlot.holderTaskId})`;
                            this.log(task.taskId, reason);
                            skippedReasons.push(reason);
                            lastError = busyErr;
                            continue;
                        }
                        this.log(task.taskId, `blocked: CLI_PROFILE_BUSY (${freshProvider.id}, holder=${busySlot.holderTaskId})`);
                        throw busyErr;
                    }
                    const acquiredSlot = slotAcquire;
                    const qtProfileLease = acquiredSlot.lease;
                    triedCandidates.push(nodeKey);
                    this.log(task.taskId, `attempt: ${nodeKey} (${family} cli${acquiredSlot.accountKey ? `, account=${acquiredSlot.accountKey}` : ''})`);
                    chosenProviderId = freshProvider.id;
                    chosenModelId = candidate.model.id;
                    chosenContextWindow = candidateWindow(candidate) || undefined;
                    this.patchTask(task.taskId, { provider: freshProvider.id, model: candidate.model.id });
                    beginTelemetry(freshProvider.id, candidate.model.id);
                    const qtPermissionMode = (request.permission_mode === 'bypassPermissions' ||
                        request.permission_mode === 'default' ||
                        request.permission_mode === 'plan' ||
                        request.permission_mode === 'dontAsk' ||
                        request.permission_mode === 'auto'
                        ? request.permission_mode
                        : 'acceptEdits');
                    try {
                        const qtResult = await this.runQoderTraeTask({
                            providerId: freshProvider.id,
                            prompt: effectivePrompt,
                            ...(candidate.model.id ? { model: candidate.model.id } : {}),
                            ...(request.cwd ? { cwd: request.cwd } : {}),
                            ...(request.session_id ? { sessionId: request.session_id } : {}),
                            ...(acquiredSlot.configDir ? { configDir: acquiredSlot.configDir } : {}),
                            ...(acquiredSlot.traeHome ? { traeHome: acquiredSlot.traeHome } : {}),
                            mode: tool === 'offload_fast_task' ? 'offload' : 'delegate',
                            permissionMode: qtPermissionMode,
                            ...(timeoutMs ? { timeoutMs } : {}),
                            signal: controller.signal,
                        });
                        const resolvedModel = qtResult.model || candidate.model.id;
                        const usage = {
                            input: qtResult.tokens?.input ?? 0,
                            output: qtResult.tokens?.output ?? 0,
                        };
                        lastUsage = usage;
                        lastThinking = pickThinking(qtResult);
                        const spent = '0';
                        const sessionId = qtResult.sessionId || request.session_id || (0, node_crypto_1.randomUUID)();
                        this.telemetry?.updateActivity(activityId, {
                            inputTokens: usage.input,
                            outputTokens: usage.output,
                        });
                        const final = {
                            taskId: task.taskId,
                            text: qtResult.text,
                            metaLine: '',
                            provider: freshProvider.id,
                            model: resolvedModel,
                            spent,
                            tokens: usage,
                            sessionId,
                            compactionCount: 0,
                            savedTokensEst: 0,
                        };
                        final.metaLine = metaFooter(final);
                        this.patchTask(task.taskId, {
                            status: 'completed',
                            provider: freshProvider.id,
                            model: resolvedModel,
                            spent,
                            tokens: usage,
                            sessionId,
                            endedAt: iso(this.now()),
                        });
                        this.log(task.taskId, `completed: ${nodeKey} (${family} cli)`);
                        return final;
                    }
                    catch (error) {
                        const qtErr = error instanceof qoderTraeCli_1.QoderTraeCliError ? error : null;
                        const kind = qtErr?.code === 'RATE_LIMITED'
                            ? 'rate_limit'
                            : qtErr?.code === 'QUOTA_EXHAUSTED'
                                ? 'quota_exhausted'
                                : qtErr?.code === 'AUTH_REQUIRED'
                                    ? 'auth_error'
                                    : qtErr?.code === 'CLI_TIMEOUT'
                                        ? 'timeout'
                                        : 'provider_error';
                        if (explicitSingleTarget || !shouldFallback(kind, fallbackOn))
                            throw error;
                        lastError = error;
                        const until = iso(this.now() + defaultCooldownSec(kind) * 1000);
                        this.store.setCooldown(nodeKey, { until, reason: kind });
                        this.log(task.taskId, `cooldown: ${nodeKey} (${kind})`);
                        this.telemetry?.updateActivity(activityId, { retryIncrement: 1 });
                        if (candidates[index + 1] && !controller.signal.aborted)
                            continue;
                        throw error;
                    }
                    finally {
                        qtProfileLease.release();
                    }
                }
                // ---- API provider candidate branch ----
                triedCandidates.push(nodeKey);
                this.log(task.taskId, `attempt: ${nodeKey}`);
                chosenProviderId = freshProvider.id;
                chosenModelId = candidate.model.id;
                chosenContextWindow = candidateWindow(candidate) || undefined;
                this.patchTask(task.taskId, { provider: freshProvider.id, model: candidate.model.id });
                if (candidate.warning) {
                    this.log(task.taskId, `warning: ${candidate.warning} ${nodeKey}`);
                    this.store.emitFlash({
                        kind: 'warning',
                        text: `WorkBuddy explicit lock warning (${candidate.warning}) for ${nodeKey}`,
                        provider: freshProvider.id,
                        model: candidate.model.id,
                    });
                }
                beginTelemetry(freshProvider.id, candidate.model.id);
                const compactionConfig = this.getEffectiveCompaction(request.compaction);
                const localActivityKey = `task:${task.taskId}:${index}:${freshProvider.id}`;
                const notifyLocalModelActivity = (phase) => {
                    try {
                        this.onLocalModelActivity?.({
                            phase,
                            key: localActivityKey,
                            providerId: freshProvider.id,
                            ...(candidate.model.id ? { modelId: candidate.model.id } : {}),
                            ...(freshProvider.base_url ? { endpoint: freshProvider.base_url } : {}),
                        });
                    }
                    catch {
                        /* local lifecycle notifications must not break task dispatch */
                    }
                };
                notifyLocalModelActivity('start');
                try {
                    const apiKey = (0, config_1.resolveProviderApiKey)(freshProvider, this.resolveDeps);
                    if (!apiKey)
                        throw new apiAgent_1.ApiAgentError('config', `Provider ${freshProvider.id} has no API key.`);
                    const apiResult = await (0, apiAgent_1.runApiAgentTask)({
                        provider: freshProvider,
                        model: candidate.model,
                        apiKey,
                        prompt: effectivePrompt,
                        ...(context ? { context } : {}),
                        ...(request.messages ? { messages: request.messages } : {}),
                        compaction: compactionConfig,
                        ...(this.summarize ? { summarize: this.summarize } : {}),
                        injectReturnDirective: true,
                        ...(request.thinking_level ? { thinkingLevel: request.thinking_level } : {}),
                        ...(tool === 'delegate_heavy_subagent' && request.cwd
                            ? {
                                enableLocalTools: true,
                                cwd: request.cwd,
                                permissionMode: request.permission_mode ?? 'acceptEdits',
                                ...(effectiveMaxTurns !== undefined ? { maxTurns: effectiveMaxTurns } : {}),
                            }
                            : {}),
                        signal: controller.signal,
                        ...(timeoutMs ? { timeoutMs } : {}),
                        ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
                    });
                    if (apiResult.modifiedFiles?.length) {
                        this.log(task.taskId, `modified_files: ${apiResult.modifiedFiles.join(', ')}`);
                    }
                    const usage = apiResult.usage ?? { input: 0, output: 0 };
                    lastUsage = usage;
                    lastThinking = pickThinking(apiResult);
                    const spent = formatSpent(freshProvider.id, candidate.model, usage.input, usage.output);
                    const rawCostUsd = ((candidate.model.price_per_1m_in ?? 0) * usage.input +
                        (candidate.model.price_per_1m_out ?? 0) * usage.output) /
                        1000000;
                    if (Number.isFinite(rawCostUsd) && rawCostUsd > 0 && candidate.model.is_free !== true) {
                        const quotaCurrency = this.store
                            .getState()
                            .quotas[freshProvider.id]?.currency?.toUpperCase();
                        const providerIdLower = freshProvider.id.toLowerCase();
                        const isCny = quotaCurrency === 'CNY' || quotaCurrency === 'RMB'
                            ? true
                            : quotaCurrency === 'USD'
                                ? false
                                : providerIdLower === 'deepseek' || providerIdLower.startsWith('deepseek');
                        if (isCny)
                            lastCostCny = rawCostUsd * analytics_1.USD_TO_CNY;
                        else
                            lastCostUsd = rawCostUsd;
                    }
                    this.quota.recordUsage(freshProvider.id, candidate.model, usage.input, usage.output);
                    const cacheHit = typeof usage.cached === 'number' ? usage.cached : undefined;
                    const cacheMiss = cacheHit !== undefined ? Math.max(0, usage.input - cacheHit) : undefined;
                    this.telemetry?.updateActivity(activityId, {
                        inputTokens: usage.input,
                        outputTokens: usage.output,
                        ...(cacheHit !== undefined ? { cacheHitTokens: cacheHit } : {}),
                        ...(cacheMiss !== undefined ? { cacheMissTokens: cacheMiss } : {}),
                    });
                    const sessionId = request.session_id ?? (0, node_crypto_1.randomUUID)();
                    const compactionCount = Math.max(0, Math.floor(apiResult.compactionCount ?? 0));
                    const savedTokensEst = Math.max(0, Math.floor(apiResult.savedTokensEst ?? 0));
                    if (compactionCount > 0) {
                        this.log(task.taskId, `compaction: count=${compactionCount} saved~${savedTokensEst} tokens`);
                    }
                    const final = {
                        taskId: task.taskId,
                        text: apiResult.text,
                        metaLine: '',
                        provider: freshProvider.id,
                        model: apiResult.model,
                        spent,
                        tokens: usage,
                        sessionId,
                        compactionCount,
                        savedTokensEst,
                    };
                    final.metaLine = metaFooter(final);
                    this.patchTask(task.taskId, {
                        status: 'completed',
                        provider: freshProvider.id,
                        model: apiResult.model,
                        spent,
                        tokens: usage,
                        sessionId,
                        compactionCount,
                        savedTokensEst,
                        endedAt: iso(this.now()),
                    });
                    this.log(task.taskId, `completed: ${nodeKey} spent=${spent}`);
                    return final;
                }
                catch (error) {
                    const status = errorStatus(error);
                    this.telemetry?.recordProviderError(activityId, {
                        ...(status !== undefined ? { status } : {}),
                        message: error instanceof Error ? error.message : String(error),
                        ...(isFatalError(error) ? { fatal: true } : {}),
                    });
                    if (controller.signal.aborted)
                        throw error;
                    const terminal = classifyTerminalTaskError(error);
                    if (terminal) {
                        this.log(task.taskId, `fail-fast: ${terminal.kind} (${nodeKey})`);
                        throw new TaskManagerError(terminal.code, terminal.message, {
                            status: 422,
                            details: buildErrorDetails({
                                failed_candidate: nodeKey,
                                failure_kind: terminal.kind,
                            }),
                        });
                    }
                    const { kind, retryAfterSec } = classifyFallbackError(error);
                    if (kind === 'context') {
                        const failedWindow = candidateWindow(candidate);
                        contextWindowFloor = Math.max(contextWindowFloor ?? 0, failedWindow);
                        contextFailure = { nodeKey, contextWindow: failedWindow };
                        lastError = error;
                        const hasLarger = candidates
                            .slice(index + 1)
                            .some((next) => candidateWindow(next) > contextWindowFloor);
                        if (!hasLarger) {
                            this.log(task.taskId, `fail-fast: context_too_large (${nodeKey}, window=${failedWindow})`);
                            throw contextTooLargeError(contextFailure);
                        }
                        this.log(task.taskId, `context escalation: ${nodeKey} (window=${failedWindow}) -> larger window only`);
                        this.telemetry?.updateActivity(activityId, { retryIncrement: 1 });
                        continue;
                    }
                    if (!shouldFallback(kind, fallbackOn))
                        throw error;
                    lastError = error;
                    const cooldownKey = nodeKey;
                    const until = iso(this.now() + (retryAfterSec ?? 60) * 1000);
                    this.store.setCooldown(cooldownKey, {
                        until,
                        reason: kind,
                        ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
                    });
                    this.store.emitFlash({
                        kind: 'fallback',
                        text: `Cooling down ${cooldownKey} (${kind})`,
                        provider: cooldownKey.split(':')[0],
                    });
                    this.log(task.taskId, `cooldown: ${cooldownKey} (${kind})`);
                    this.telemetry?.updateActivity(activityId, { retryIncrement: 1 });
                    const next = candidates[index + 1];
                    if (next && !controller.signal.aborted) {
                        this.store.emitFlash({
                            kind: 'fallback',
                            text: `Fallback ${cooldownKey} -> ${next.nodeKey} (${kind})`,
                            provider: next.provider.id,
                            model: next.model.id,
                        });
                        this.log(task.taskId, `fallback: ${cooldownKey} -> ${next.nodeKey} (${kind})`);
                        this.telemetry?.updateActivity(activityId, { retryIncrement: 1 });
                        continue;
                    }
                    throw error;
                }
                finally {
                    notifyLocalModelActivity('end');
                }
            }
            if (lastError !== undefined) {
                if (contextFailure && classifyFallbackError(lastError).kind === 'context') {
                    throw contextTooLargeError(contextFailure);
                }
                throw lastError;
            }
            const detail = skippedReasons.length ? ` (${skippedReasons.join('; ')})` : '';
            throw new TaskManagerError('NO_CANDIDATES', `No eligible provider for target "${target}".${detail}`, { status: 422, details: buildErrorDetails({ target }) });
        };
        try {
            const result = request.cwd ? await this.lock.withLock(request.cwd, runBody, { signal: controller.signal }) : await runBody();
            const usage = lastUsage ?? { input: 0, output: 0 };
            const currentTask = this.store.getState().tasks.find((t) => t.taskId === task.taskId);
            const contextUsage = (0, taskMetadata_1.buildTaskContextUsage)(usage, chosenContextWindow);
            const thinkingBounded = lastThinking
                ? (0, taskMetadata_1.redactAndBoundTaskText)(lastThinking, taskMetadata_1.TASK_THINKING_MAX_CHARS).text
                : '';
            this.patchTask(task.taskId, {
                messages: (0, taskMetadata_1.appendTaskMessage)(currentTask?.messages, 'assistant', result.text, iso(this.now())),
                ...(thinkingBounded
                    ? { thinking: thinkingBounded, thinkingUnavailableReason: undefined }
                    : { thinkingUnavailableReason: taskMetadata_1.THINKING_UNAVAILABLE_REASON }),
                ...(contextUsage ? { contextUsage } : {}),
            });
            const cacheHit = typeof usage.cached === 'number' ? usage.cached : undefined;
            const cacheMiss = cacheHit !== undefined ? Math.max(0, usage.input - cacheHit) : undefined;
            const totalTokens = usage.input + usage.output;
            const endedAt = this.now();
            const startedAt = Date.parse(task.startedAt);
            const elapsedSec = Number.isFinite(startedAt) ? (endedAt - startedAt) / 1000 : 0;
            const tokensPerSec = elapsedSec > 0 && usage.output > 0 ? usage.output / elapsedSec : undefined;
            this.telemetry?.endActivity(activityId, {
                status: 'completed',
                inputTokens: usage.input,
                outputTokens: usage.output,
                ...(cacheHit !== undefined ? { cacheHitTokens: cacheHit } : {}),
                ...(cacheMiss !== undefined ? { cacheMissTokens: cacheMiss } : {}),
                totalTokens,
            });
            if (chosenProviderId) {
                this.analytics?.record({
                    providerId: chosenProviderId,
                    timestamp: endedAt,
                    ...(cacheHit !== undefined ? { inputCacheHit: cacheHit } : {}),
                    ...(cacheMiss !== undefined ? { inputCacheMiss: cacheMiss } : {}),
                    inputTokens: usage.input,
                    outputTokens: usage.output,
                    requests: 1,
                    ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
                    ...(lastCostUsd !== undefined ? { costUsd: lastCostUsd } : {}),
                    ...(lastCostCny !== undefined ? { costCny: lastCostCny } : {}),
                    ...(lastCreditsSpent !== undefined ? { creditsSpent: lastCreditsSpent } : {}),
                });
                if (chosenProviderId === 'deepseek') {
                    try {
                        this.onDeepseekUsage?.({
                            model: result.model,
                            inputTokens: usage.input,
                            outputTokens: usage.output,
                            ...(cacheHit !== undefined ? { cacheHitTokens: cacheHit } : {}),
                            ...(cacheMiss !== undefined ? { cacheMissTokens: cacheMiss } : {}),
                            ...(typeof usage.reasoning === 'number' ? { reasoningTokens: usage.reasoning } : {}),
                        });
                    }
                    catch {
                        /* usage callback must not break task completion */
                    }
                }
            }
            return result;
        }
        catch (error) {
            const aborted = controller.signal.aborted;
            const message = error instanceof Error ? error.message : String(error);
            const errSessionId = error instanceof cliSubagent_1.CliSubagentError ? error.sessionId : undefined;
            const failedContextUsage = (0, taskMetadata_1.buildTaskContextUsage)(lastUsage, chosenContextWindow);
            this.patchTask(task.taskId, {
                status: aborted ? 'aborted' : 'failed',
                error: message,
                ...(errSessionId ? { sessionId: errSessionId } : {}),
                ...(failedContextUsage ? { contextUsage: failedContextUsage } : {}),
                thinkingUnavailableReason: taskMetadata_1.THINKING_UNAVAILABLE_REASON,
                endedAt: iso(this.now()),
            });
            this.log(task.taskId, `${aborted ? 'aborted' : 'failed'}: ${message}`);
            if (activityStarted) {
                const usage = lastUsage;
                this.telemetry?.endActivity(activityId, {
                    status: aborted ? 'aborted' : 'failed',
                    ...(usage ? { inputTokens: usage.input, outputTokens: usage.output } : {}),
                    ...(usage && typeof usage.cached === 'number' ? { cacheHitTokens: usage.cached } : {}),
                    ...(usage && typeof usage.cached === 'number'
                        ? { cacheMissTokens: Math.max(0, usage.input - usage.cached) }
                        : {}),
                    errorMessage: message,
                });
            }
            if (error instanceof TaskManagerError) {
                if (!error.details) {
                    throw new TaskManagerError(error.code, error.message, {
                        ...(error.status !== undefined ? { status: error.status } : {}),
                        details: buildErrorDetails(),
                    });
                }
                throw error;
            }
            const rawDetails = error?.details;
            const extraDetails = rawDetails && typeof rawDetails === 'object' && !Array.isArray(rawDetails)
                ? rawDetails
                : {};
            const rawCode = error?.code;
            const code = typeof rawCode === 'string' && rawCode.trim()
                ? rawCode
                : error instanceof Error && error.name
                    ? error.name
                    : 'TASK_FAILED';
            const status = errorStatus(error);
            throw new TaskManagerError(code, message, {
                ...(status !== undefined ? { status } : {}),
                details: { ...buildErrorDetails(), ...extraDetails },
            });
        }
        finally {
            externalSignal?.removeEventListener('abort', onExternalAbort);
            this.controllers.delete(task.taskId);
        }
    }
    runOffload(request) {
        return this.run('offload_fast_task', request);
    }
    runDelegate(request) {
        return this.run('delegate_heavy_subagent', request);
    }
    resolveResumeTarget(task) {
        if (!task.sessionId) {
            return { ok: false, reason: '该任务没有可恢复的会话（sessionId），无法发送后续消息。' };
        }
        const providerId = task.provider;
        if (!providerId) {
            return { ok: false, reason: '该任务缺少供应商信息，无法恢复会话。' };
        }
        if ((0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(providerId) || providerId === 'workbuddy') {
            return { ok: true, sessionId: task.sessionId };
        }
        if ((0, qoderTraeCli_1.isQoderTraeProviderId)(providerId)) {
            return { ok: true, sessionId: task.sessionId };
        }
        let driver;
        try {
            const configs = this.store.getConfigs();
            driver = configs.providers.providers.find((p) => p.id === providerId)?.driver;
        }
        catch {
            driver = undefined;
        }
        if (driver === 'cli_subagent') {
            return { ok: true, sessionId: task.sessionId };
        }
        return { ok: false, reason: '该供应商不支持会话恢复（resume），无法发送后续消息。' };
    }
    getTaskDetail(taskId) {
        const raw = this.store.getState().tasks.find((t) => t.taskId === taskId);
        if (!raw)
            return undefined;
        const task = (0, taskMetadata_1.sanitizeTaskForStorage)(raw, { nowIso: iso(this.now()) });
        const active = task.status === 'queued' || task.status === 'running' || this.controllers.has(task.taskId);
        const resume = this.resolveResumeTarget(task);
        const canMessage = !active && resume.ok;
        const thinkingReason = task.thinking
            ? ''
            : task.thinkingUnavailableReason || taskMetadata_1.THINKING_UNAVAILABLE_REASON;
        return {
            task,
            canMessage,
            ...(canMessage
                ? {}
                : {
                    messageUnsupportedReason: active
                        ? '任务正在运行，当前供应商不支持实时干预；请先强制停止任务。'
                        : ('reason' in resume ? resume.reason : '该任务不支持发送后续消息。'),
                }),
            thinkingUnavailableReason: thinkingReason,
        };
    }
    async sendTaskMessage(taskId, rawMessage, options = {}) {
        const task = this.store.getState().tasks.find((t) => t.taskId === taskId);
        if (!task) {
            return { ok: false, httpStatus: 404, taskId, code: 'task_not_found', error: '任务不存在。' };
        }
        const message = typeof rawMessage === 'string' ? rawMessage.trim() : '';
        if (!message) {
            return { ok: false, httpStatus: 400, taskId, code: 'task_message_empty', error: '消息内容不能为空。' };
        }
        if (this.controllers.has(taskId) || task.status === 'queued' || task.status === 'running') {
            return {
                ok: false,
                httpStatus: 409,
                taskId,
                code: 'task_busy',
                error: '任务正在运行，当前供应商不支持实时干预；请先强制停止任务。',
            };
        }
        const resume = this.resolveResumeTarget(task);
        if (!resume.ok) {
            return {
                ok: false,
                httpStatus: 422,
                taskId,
                code: 'task_message_unsupported',
                error: 'reason' in resume ? resume.reason : '该任务不支持发送后续消息。',
            };
        }
        const nowIso = iso(this.now());
        const { endedAt: _endedAt, error: _error, thinking: _thinking, ...rest } = task;
        const reserved = {
            ...rest,
            status: 'queued',
            updatedAt: nowIso,
            title: (0, taskMetadata_1.deriveTaskTitle)({ explicitTitle: task.title, prompt: task.prompt, isFollowUp: true }),
            messages: (0, taskMetadata_1.appendTaskMessage)(task.messages, 'user', message, nowIso),
            thinkingUnavailableReason: taskMetadata_1.THINKING_UNAVAILABLE_REASON,
        };
        this.store.upsertTask(reserved);
        const runPromise = this.run(task.tool, {
            prompt: message,
            session_id: resume.sessionId,
            ...(task.provider ? { engine: task.provider } : {}),
            ...(task.model ? { workbuddy_model: task.model } : {}),
            ...(task.cwd ? { cwd: task.cwd } : {}),
            ...(task.tier ? { tier: task.tier } : {}),
            resumeTaskId: taskId,
        });
        runPromise.catch((error) => {
            const latest = this.store.getState().tasks.find((t) => t.taskId === taskId);
            if (latest && (latest.status === 'queued' || latest.status === 'running') && !this.controllers.has(taskId)) {
                const err = error instanceof Error ? error.message : String(error);
                this.patchTask(taskId, {
                    status: 'failed',
                    error: err,
                    thinkingUnavailableReason: taskMetadata_1.THINKING_UNAVAILABLE_REASON,
                    endedAt: iso(this.now()),
                });
            }
        });
        if (options.wait) {
            try {
                await runPromise;
            }
            catch {
                /* failure is recorded on the task snapshot */
            }
        }
        const detail = this.getTaskDetail(taskId);
        return {
            ok: true,
            httpStatus: 200,
            accepted: true,
            taskId,
            ...(detail
                ? {
                    task: detail.task,
                    canMessage: detail.canMessage,
                    ...(detail.messageUnsupportedReason
                        ? { messageUnsupportedReason: detail.messageUnsupportedReason }
                        : {}),
                }
                : {}),
        };
    }
    abortTask(taskId) {
        const controller = this.controllers.get(taskId);
        const task = this.store.getState().tasks.find((t) => t.taskId === taskId);
        if (!task)
            return { ok: false, taskId, status: 'unknown' };
        if (controller) {
            // Update the snapshot synchronously first so immediate reads never see 'running'.
            this.markAborted(taskId);
            controller.abort();
            return { ok: true, taskId, status: 'aborted' };
        }
        return { ok: false, taskId, status: task.status };
    }
    abortAll() {
        for (const [taskId, controller] of this.controllers) {
            this.markAborted(taskId);
            controller.abort();
        }
        this.controllers.clear();
    }
}
exports.TaskManager = TaskManager;
//# sourceMappingURL=taskManager.js.map