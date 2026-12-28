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
exports.TaskManager = exports.DemiurgeAdmissionTracker = exports.TaskManagerError = void 0;
exports.computeExponentialCooldownSec = computeExponentialCooldownSec;
/**
 * Task orchestration (Contract v1 §3-§4): policy -> workspace lock -> context
 * packing -> candidate selection -> fallback execution -> quota accounting.
 * Contract v2 §3-§5: telemetry + analytics wiring.
 * Node stdlib only; no Electron imports.
 */
const node_crypto_1 = require("node:crypto");
const fs = __importStar(require("node:fs"));
const os = __importStar(require("node:os"));
const path = __importStar(require("node:path"));
const apiAgent_1 = require("./drivers/apiAgent");
const qoderTraeCli_1 = require("./drivers/qoderTraeCli");
const cliSubagent_1 = require("./drivers/cliSubagent");
const types_1 = require("./ide/types");
const config_1 = require("./config");
const cdpBrowser_1 = require("./browser/cdpBrowser");
const authBrowserManager_1 = require("./browser/authBrowserManager");
const webTools_1 = require("./webTools");
const fallbackRouter_1 = require("./fallbackRouter");
const routingPlan_1 = require("./routingPlan");
const contractV1_1 = require("./contractV1");
const costRouter_1 = require("./costRouter");
const types_2 = require("./types");
const workbuddyProfiles_1 = require("./workbuddyProfiles");
const timezone_1 = require("./timezone");
const workbuddyFreeQuota_1 = require("./workbuddyFreeQuota");
const analytics_1 = require("./analytics");
const taskMetadata_1 = require("./taskMetadata");
const workspaceLock_1 = require("./workspaceLock");
const contextCompactor_1 = require("./contextCompactor");
const DIRTY_FINGERPRINT_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
function fingerprintAllowedPath(cwd, rawPath) {
    try {
        const absPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
        if (!fs.existsSync(absPath)) {
            return { exists: false, size: 0, sha256: '' };
        }
        const stat = fs.statSync(absPath);
        if (!stat.isFile()) {
            return { exists: true, size: stat.size, sha256: `nonfile:${stat.mtimeMs}` };
        }
        if (stat.size > DIRTY_FINGERPRINT_MAX_BYTES) {
            return { exists: true, size: stat.size, sha256: `oversize:${stat.size}:${stat.mtimeMs}` };
        }
        const buf = fs.readFileSync(absPath);
        const sha256 = (0, node_crypto_1.createHash)('sha256').update(buf).digest('hex');
        return { exists: true, size: stat.size, sha256 };
    }
    catch {
        return { exists: false, size: 0, sha256: '' };
    }
}
function captureAllowedPathsBaseline(cwd, allowedPaths) {
    const baseline = new Map();
    for (const p of allowedPaths) {
        baseline.set(p, fingerprintAllowedPath(cwd, p));
    }
    return baseline;
}
function computeDirtyPathDiff(cwd, allowedPaths, baseline) {
    const changedEntries = [];
    for (const p of allowedPaths) {
        const before = baseline.get(p) ?? { exists: false, size: 0, sha256: '' };
        const after = fingerprintAllowedPath(cwd, p);
        const changed = before.exists !== after.exists ||
            before.size !== after.size ||
            before.sha256 !== after.sha256;
        if (changed) {
            changedEntries.push({
                path: p,
                sha256: after.exists ? after.sha256 : 'deleted',
            });
        }
    }
    if (changedEntries.length === 0) {
        return { actualChangedPaths: [], actualDiffHash: '' };
    }
    changedEntries.sort((a, b) => a.path.localeCompare(b.path));
    const actualChangedPaths = changedEntries.map((e) => e.path);
    const hashInput = changedEntries.map((e) => `${e.path}:${e.sha256}`).join('\n');
    const actualDiffHash = (0, node_crypto_1.createHash)('sha256').update(hashInput, 'utf8').digest('hex');
    return { actualChangedPaths, actualDiffHash };
}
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
    if (error instanceof types_1.TraeWorkerError) {
        switch (code) {
            case 'QUOTA_EXHAUSTED':
            case 'RATE_LIMITED':
            case 'COOLDOWN':
                return {
                    kind: code === 'QUOTA_EXHAUSTED' ? 'quota_exhausted' : '429',
                    ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
                };
            case 'TIMEOUT':
                return { kind: 'timeout', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
            case 'BRIDGE_UNAVAILABLE':
            case 'CDP_UNAVAILABLE':
            case 'TARGET_NOT_FOUND':
            case 'DISPATCH_FAILED':
            case 'LAUNCH_FAILED':
                return { kind: '503', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
            default:
                return { kind: 'error', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
        }
    }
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
    // A2b: API/generic provider errors reuse fallbackRouter's canonical classifier so
    // ECONNREFUSED/fetch failed/404/tool-unsupported 400 get the 6h model quarantine,
    // while timeouts and generic 400 context errors stay non-quarantined.
    if ((0, fallbackRouter_1.isModelUnavailableError)(error)) {
        return { kind: '503', retryAfterSec: fallbackRouter_1.MODEL_QUARANTINE_COOLDOWN_SEC };
    }
    const routed = (0, fallbackRouter_1.classifyError)(error);
    if (routed.kind !== 'error') {
        const effectiveRetryAfterSec = routed.retryAfterSec !== undefined ? routed.retryAfterSec : retryAfterSec;
        return {
            kind: routed.kind,
            ...(effectiveRetryAfterSec !== undefined ? { retryAfterSec: effectiveRetryAfterSec } : {}),
        };
    }
    if (/econnreset|etimedout|enotfound|eai_again|socket\s+hang\s+up|network\s+error|connection\s+(?:reset|closed)/i.test(message)) {
        return { kind: 'network', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
    }
    return { kind: 'error', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
}
const UPSTREAM_ERROR_HINT = 'Upstream provider error (not a Hub route error); do not retry immediately; check provider cooldown/model or switch provider.';
function upstreamStatusOf(error, details) {
    const candidate = (error ?? {});
    for (const value of [candidate.status, candidate.statusCode, details.upstream_status]) {
        if (typeof value === 'number' && Number.isFinite(value))
            return value;
    }
    return undefined;
}
function isUpstreamProviderError(error, details, rawCode) {
    if (error instanceof apiAgent_1.ApiAgentError || error instanceof cliSubagent_1.CliSubagentError)
        return true;
    if (typeof details.upstream_status === 'number')
        return true;
    return rawCode === 'http' || rawCode === 'CLI_FAILED';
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
        case '503': return 60;
        default: return 60;
    }
}
const FAILURE_STREAK_DECAY_MS = 30 * 60 * 1000;
const MAX_FALLBACK_FAILURES_PER_TASK = 4;
const MIN_FALLBACK_REMAINING_MS = 15000;
function computeExponentialCooldownSec(kind, consecutiveFailures) {
    const base = defaultCooldownSec(kind);
    const token = canonicalFallbackToken(kind);
    if (consecutiveFailures <= 1)
        return base;
    if (token === 'quota_exhausted') {
        return consecutiveFailures === 2 ? 1200 : 1800;
    }
    if (token === '429') {
        return consecutiveFailures === 2 ? 300 : 900;
    }
    if (consecutiveFailures === 2) {
        return Math.min(900, Math.max(300, base * 5));
    }
    return 900;
}
const DISPATCH_GUARD_CODES = new Set([
    'PATH_LOCKED',
    'DUPLICATE_INFLIGHT',
    'DIRTY_PATHS_UNVERIFIED',
    'HUB_SATURATED',
    'SESSION_CIRCUIT_OPEN',
]);
/**
 * Demiurge fairness admission + per-session circuit breaker. Pure in-memory
 * bookkeeping with injectable clock for deterministic tests.
 */
class DemiurgeAdmissionTracker {
    constructor(options = {}) {
        this.active = new Map();
        this.outcomes = new Map();
        this.maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? 4));
        this.maxPerSession = Math.max(1, Math.floor(options.maxPerSession ?? 2));
        this.circuitOpenMs = Math.max(1000, Math.floor(options.circuitOpenMs ?? 90000));
        this.failureWindowMs = Math.max(1000, Math.floor(options.failureWindowMs ?? 900000));
        this.now = options.now ?? (() => Date.now());
    }
    prune(state, now) {
        state.entries = state.entries.filter((entry) => now - entry.at <= this.failureWindowMs);
        if (state.openUntil !== undefined && state.openUntil <= now) {
            state.openUntil = undefined;
            state.consecutive = 0;
        }
    }
    evictStaleOutcomes(now) {
        for (const [sid, st] of this.outcomes) {
            this.prune(st, now);
            if (st.entries.length === 0 && st.openUntil === undefined && !this.active.has(sid)) {
                this.outcomes.delete(sid);
            }
        }
        while (this.outcomes.size > 128) {
            const oldest = this.outcomes.keys().next().value;
            if (typeof oldest !== 'string')
                break;
            this.outcomes.delete(oldest);
        }
    }
    getCircuit(sessionId, nowMs = this.now()) {
        const now = nowMs;
        const state = this.outcomes.get(sessionId);
        if (!state) {
            return { open: false, consecutiveFailures: 0, failuresInWindow: 0, totalInWindow: 0, failureRate: 0 };
        }
        this.prune(state, now);
        if (state.entries.length === 0 && state.openUntil === undefined && !this.active.has(sessionId)) {
            this.outcomes.delete(sessionId);
        }
        const failures = state.entries.filter((entry) => !entry.ok).length;
        const total = state.entries.length;
        const open = Boolean(state.openUntil !== undefined && state.openUntil > now);
        return {
            open,
            ...(open && state.openUntil !== undefined
                ? { openUntil: state.openUntil, openUntilIso: new Date(state.openUntil).toISOString() }
                : {}),
            consecutiveFailures: state.consecutive,
            failuresInWindow: failures,
            totalInWindow: total,
            failureRate: total > 0 ? failures / total : 0,
        };
    }
    check(sessionId, architectureMode, nowMs = this.now(), busyChannels = []) {
        if (architectureMode !== 'demiurge')
            return { ok: true };
        const now = nowMs;
        const circuit = this.getCircuit(sessionId, now);
        if (circuit.open) {
            return {
                ok: false,
                code: 'SESSION_CIRCUIT_OPEN',
                status: 503,
                details: {
                    ...(circuit.openUntil !== undefined ? { openUntil: circuit.openUntil } : {}),
                    ...(circuit.openUntilIso ? { openUntilIso: circuit.openUntilIso } : {}),
                    consecutiveFailures: circuit.consecutiveFailures,
                    failuresInWindow: circuit.failuresInWindow,
                    suggestedAction: 'solo_fallback',
                    fallbackAction: 'solo_immediate',
                    hint: 'Fall back to Solo immediately; do NOT call schedule to wait for cooldown.',
                },
            };
        }
        let totalActive = 0;
        let activeSessions = 0;
        for (const activeSet of this.active.values()) {
            if (activeSet.size > 0) {
                activeSessions += 1;
                totalActive += activeSet.size;
            }
        }
        const sessionActive = this.active.get(sessionId)?.size ?? 0;
        const freeSlots = Math.max(0, this.maxConcurrent - totalActive);
        const fairCap = Math.max(1, Math.min(this.maxPerSession, Math.ceil(Math.max(1, freeSlots) / Math.max(1, activeSessions))));
        if (totalActive >= this.maxConcurrent || sessionActive >= fairCap) {
            return {
                ok: false,
                code: 'HUB_SATURATED',
                status: 503,
                details: {
                    retryAfterMs: 5000,
                    busyChannels,
                    activeTasks: totalActive,
                    activeSessions,
                    sessionActive,
                    sessionCap: fairCap,
                    suggestedAction: 'solo_or_wait',
                },
            };
        }
        return { ok: true };
    }
    start(sessionId, taskId) {
        let activeSet = this.active.get(sessionId);
        if (!activeSet) {
            activeSet = new Set();
            this.active.set(sessionId, activeSet);
        }
        activeSet.add(taskId);
    }
    finish(sessionId, taskId) {
        const activeSet = this.active.get(sessionId);
        if (!activeSet)
            return;
        activeSet.delete(taskId);
        if (activeSet.size === 0)
            this.active.delete(sessionId);
    }
    recordOutcome(sessionId, ok, nowMs = this.now()) {
        const now = nowMs;
        if (this.outcomes.size > 128)
            this.evictStaleOutcomes(now);
        let state = this.outcomes.get(sessionId);
        if (!state) {
            state = { consecutive: 0, entries: [] };
            this.outcomes.set(sessionId, state);
        }
        this.prune(state, now);
        state.entries.push({ at: now, ok });
        this.prune(state, now);
        if (ok) {
            state.consecutive = 0;
            return { circuitOpened: false };
        }
        state.consecutive += 1;
        const failures = state.entries.filter((entry) => !entry.ok).length;
        const total = state.entries.length;
        const shouldOpen = state.consecutive >= 3 || (total >= 4 && failures / total > 0.5);
        if (shouldOpen) {
            const alreadyOpen = state.openUntil !== undefined && state.openUntil > now;
            state.openUntil = now + this.circuitOpenMs;
            return { circuitOpened: !alreadyOpen };
        }
        return { circuitOpened: false };
    }
    reset(sessionId) {
        this.outcomes.delete(sessionId);
    }
    activeCount(sessionId) {
        if (sessionId !== undefined)
            return this.active.get(sessionId)?.size ?? 0;
        let count = 0;
        for (const activeSet of this.active.values())
            count += activeSet.size;
        return count;
    }
}
exports.DemiurgeAdmissionTracker = DemiurgeAdmissionTracker;
class TaskManager {
    constructor(options) {
        this.inflightTargets = new Map();
        this.dirtyTargets = new Map();
        this.demiurgeMetrics = {
            rejectedTooBroad: 0,
            rejectedPathLocked: 0,
            rejectedSaturated: 0,
            stallAborts: 0,
            circuitOpens: 0,
            soloFallbacks: 0,
        };
        this.controllers = new Map();
        this.failureStreaks = new Map();
        this.store = options.store;
        this.quota = options.quota;
        this.workbuddyModels = options.workbuddyModels;
        this.workbuddyModelsBySource = options.workbuddyModelsBySource;
        this.hubDir = options.hubDir;
        this.lock = options.lock ?? new workspaceLock_1.WorkspaceLock();
        this.profileLock = options.profileLock ?? new workspaceLock_1.WorkbuddyProfileLock();
        this.pathLock = options.pathLock ?? new workspaceLock_1.PathWriteLock({ now: options.now });
        this.demiurgeScheduler =
            options.demiurgeScheduler ??
                new DemiurgeAdmissionTracker({
                    ...(options.now ? { now: options.now } : {}),
                    ...(options.maxConcurrentTasks !== undefined ? { maxConcurrent: options.maxConcurrentTasks } : {}),
                    ...(options.maxConcurrentPerSession !== undefined ? { maxPerSession: options.maxConcurrentPerSession } : {}),
                });
        this.providerAccounts = options.providerAccounts;
        this.resolveDeps = options.resolveDeps ?? {};
        this.cliReady = options.cliReady === true;
        this.cliBinary = options.cliBinary;
        this.runCliTask = options.runCliTask ?? cliSubagent_1.runCliSubagentTask;
        this.runQoderTraeTask = options.runQoderTraeTask ?? qoderTraeCli_1.runQoderTraeCliTask;
        this.traeWorker = options.traeWorker;
        this.cdpBrowser = options.cdpBrowser;
        this.authBrowser = options.authBrowser;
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
    getDemiurgeMetrics() {
        return { ...this.demiurgeMetrics };
    }
    recordDemiurgeMetric(metric, delta = 1) {
        const amount = Number.isFinite(delta) ? delta : 0;
        if (amount === 0)
            return;
        const next = Math.max(0, this.demiurgeMetrics[metric] + amount);
        const applied = next - this.demiurgeMetrics[metric];
        this.demiurgeMetrics[metric] = next;
        if (applied > 0)
            this.telemetry?.recordDemiurgeMetric?.(metric, applied);
    }
    checkDemiurgeAdmission(options = {}) {
        const sessionId = options.sessionId || 'default';
        const decision = this.demiurgeScheduler.check(sessionId, options.architectureMode ?? 'demiurge', options.nowMs ?? this.now(), this.getBusyChannels());
        if (!decision.ok) {
            const denied = decision;
            if (denied.code === 'HUB_SATURATED')
                this.recordDemiurgeMetric('rejectedSaturated');
            else
                this.recordDemiurgeMetric('soloFallbacks');
            return denied;
        }
        return decision;
    }
    getSessionCircuit(sessionId, nowMs) {
        return this.demiurgeScheduler.getCircuit(sessionId || 'default', nowMs ?? this.now());
    }
    resetSessionCircuit(sessionId) {
        this.demiurgeScheduler.reset(sessionId || 'default');
        this.publishSoloFallback(sessionId || 'default');
    }
    /**
     * An open circuit tells the main agent to work solo, but `.agents/hooks.json`
     * blocks its direct I/O in Demiurge mode. Publish the open window next to
     * runtime.json so that hook lets the session through until the circuit closes.
     */
    publishSoloFallback(sessionId) {
        if (!this.hubDir)
            return;
        const file = path.join(this.hubDir, 'solo-fallback.json');
        const now = this.now();
        const { open, openUntil } = this.demiurgeScheduler.getCircuit(sessionId, now);
        try {
            const sessions = {};
            if (fs.existsSync(file)) {
                try {
                    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
                    for (const [sid, entry] of Object.entries(stored?.sessions ?? {})) {
                        if (sid !== sessionId && typeof entry?.until === 'number' && entry.until > now) {
                            sessions[sid] = { until: entry.until };
                        }
                    }
                }
                catch {
                    /* unreadable file: rewrite it below */
                }
            }
            else if (!open) {
                return;
            }
            if (open && openUntil !== undefined)
                sessions[sessionId] = { until: openUntil };
            const temporary = `${file}.${process.pid}.tmp`;
            fs.writeFileSync(temporary, `${JSON.stringify({ version: 1, sessions }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
            fs.renameSync(temporary, file);
        }
        catch {
            /* best-effort: the circuit itself keeps working without the hook signal */
        }
    }
    /** Record a failed Demiurge dispatch and open the Solo window when it trips the circuit. */
    recordDemiurgeFailure(sessionId) {
        const outcome = this.demiurgeScheduler.recordOutcome(sessionId, false);
        if (outcome.circuitOpened)
            this.recordDemiurgeMetric('circuitOpens');
        this.publishSoloFallback(sessionId);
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
    /** Record how the project's verification of a finished task is going. */
    setTaskVerification(taskId, verification) {
        this.patchTask(taskId, { verification });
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
        const tierConfig = tiers[tier] ?? tiers[(0, types_2.normalizeLockedTarget)(tier)];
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
        if (sourceId === types_2.WORKBUDDY_SOURCE_CN && this.workbuddyModels)
            return this.workbuddyModels;
        return undefined;
    }
    getWorkbuddyRoutingModels(nowMs) {
        const bySource = {};
        let hasAny = false;
        for (const sourceId of types_2.WORKBUDDY_SOURCE_IDS) {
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
        const fallback = sourceId === types_2.WORKBUDDY_SOURCE_INTL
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
        const pinnedProviderId = typeof request.pinnedProviderId === 'string' && request.pinnedProviderId.trim()
            ? request.pinnedProviderId.trim()
            : undefined;
        const pinnedMode = pinnedProviderId !== undefined;
        const noInternalFailover = pinnedMode && request.disableInternalFailover !== false;
        const routingSessionId = request.routing_session_id ?? request.session_id;
        const sessionKey = routingSessionId ?? 'default';
        const effectiveInitialState = (0, types_2.resolveEffectiveStateForSession)(initialState, routingSessionId);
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
        const maxTurnCandidates = [requestedMaxTurns, architecturePolicy.maxSubagentTurns, architecturePolicy.maxTurnsCap].filter((value) => typeof value === 'number' && Number.isFinite(value) && value >= 1);
        const effectiveMaxTurns = maxTurnCandidates.length > 0 ? Math.min(...maxTurnCandidates) : undefined;
        const demiurgeMode = architecturePolicy.mode === 'demiurge';
        const effectiveDeadlineMs = typeof request.deadlineMs === 'number' && Number.isFinite(request.deadlineMs) && request.deadlineMs > 0
            ? (demiurgeMode ? Math.min(request.deadlineMs, architecturePolicy.maxDeadlineMs ?? 180000) : request.deadlineMs)
            : (demiurgeMode ? 150000 : undefined);
        const effectiveStallTimeoutMs = typeof request.stallTimeoutMs === 'number' && Number.isFinite(request.stallTimeoutMs) && request.stallTimeoutMs > 0
            ? request.stallTimeoutMs
            : (demiurgeMode
                ? (effectiveDeadlineMs !== undefined ? Math.min(135000, effectiveDeadlineMs) : 135000)
                : undefined);
        let watchdogReason;
        let deadlineTimer;
        let stallTimer;
        let watchdogsArmed = false;
        let touchProgress = () => undefined;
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
                    if ((0, types_2.isProviderDisabled)(state, provider.id))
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
                        const canonical = sourceId ?? (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(provider.id) ?? types_2.WORKBUDDY_SOURCE_CN;
                        const wb = (0, costRouter_1.resolveWorkbuddySourceState)(state, canonical) ??
                            (canonical === types_2.WORKBUDDY_SOURCE_CN ? state.workbuddy : undefined);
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
            const state = (0, types_2.resolveEffectiveStateForSession)(this.store.getState(), routingSessionId);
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
        let webBridge;
        if (request.webAccess === true) {
            const webConfig = this.store.getWebAccessConfig();
            if (!webConfig.enabled) {
                throw new TaskManagerError('WEB_ACCESS_DISABLED', 'Web access for subagents is disabled in Subject Harness HUD.', { status: 403 });
            }
            let googleApiKey;
            try {
                const providers = this.store.getConfigs().providers.providers || [];
                for (const id of ['google_ai_studio', 'google_gemini']) {
                    const provider = providers.find((p) => p.id === id);
                    if (!provider)
                        continue;
                    try {
                        const key = (0, config_1.resolveProviderApiKey)(provider, this.resolveDeps);
                        if (key) {
                            googleApiKey = key;
                            break;
                        }
                    }
                    catch {
                        /* provider unconfigured */
                    }
                }
            }
            catch {
                googleApiKey = undefined;
            }
            const baseWebBridge = (0, webTools_1.createLocalWebBridge)({ config: webConfig, googleApiKey });
            const webMode = request.webMode ?? 'browser';
            let browserBridge;
            if (webMode === 'auth_browser' && this.authBrowser) {
                browserBridge = (0, authBrowserManager_1.createAuthBrowserBridge)(this.authBrowser, {
                    allowLocalhost: webConfig.allowLocalhost,
                });
            }
            else if (webMode !== 'fetch' && this.cdpBrowser) {
                browserBridge = (0, cdpBrowser_1.createLocalBrowserBridge)(this.cdpBrowser, {
                    allowLocalhost: webConfig.allowLocalhost,
                });
            }
            if (browserBridge) {
                const activeBridge = browserBridge;
                webBridge = {
                    ...baseWebBridge,
                    ...activeBridge,
                    browserAct: (input) => activeBridge.browserAct({
                        action: input.action,
                        ...(input.ref !== undefined ? { ref: input.ref } : {}),
                        ...(input.value !== undefined ? { value: input.value } : {}),
                    }),
                    browserExtract: (selector, maxChars, format) => activeBridge.browserExtract({
                        ...(selector ? { selector } : {}),
                        ...(maxChars !== undefined ? { maxChars } : {}),
                        ...(format !== undefined ? { format } : {}),
                    }),
                };
            }
            else {
                webBridge = baseWebBridge;
            }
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
            ...(pinnedProviderId ? { pinnedProviderId, disableInternalFailover: noInternalFailover } : {}),
            requiresLocalFiles: Boolean(request.files && request.files.length > 0),
            ...(request.webAccess === true ? { webAccess: true } : {}),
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
                        hint: decision.hint ?? 'Switch the Subject Harness architecture away from Solo to dispatch subagents.',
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
            if (decision.rejectedCode === 'DEEPSEEK_SUBAGENT_FORBIDDEN') {
                throw new TaskManagerError('DEEPSEEK_SUBAGENT_FORBIDDEN', decision.reason || 'DeepSeek providers are forbidden for subagent dispatch.', { status: 422, details: baseDetails });
            }
            throw new TaskManagerError('NO_CANDIDATES', decision.reason || `No eligible provider for target "${decision.target}".`, { status: 422, details: baseDetails });
        }
        const target = decision.target;
        const explicitSingleTarget = plan.scope.isExplicitSingleTarget || pinnedMode;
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
        const armStallTimer = () => {
            if (effectiveStallTimeoutMs === undefined)
                return;
            if (stallTimer)
                clearTimeout(stallTimer);
            stallTimer = setTimeout(() => {
                if (controller.signal.aborted)
                    return;
                watchdogReason = 'STALL_TIMEOUT';
                controller.abort();
            }, effectiveStallTimeoutMs);
            stallTimer.unref?.();
        };
        touchProgress = () => {
            if (!watchdogsArmed || controller.signal.aborted)
                return;
            armStallTimer();
        };
        const armWatchdogs = () => {
            watchdogsArmed = true;
            if (effectiveDeadlineMs !== undefined) {
                deadlineTimer = setTimeout(() => {
                    if (controller.signal.aborted)
                        return;
                    watchdogReason = 'DEADLINE_EXCEEDED';
                    controller.abort();
                }, effectiveDeadlineMs);
                deadlineTimer.unref?.();
            }
            touchProgress();
        };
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
        let lastFailedKey;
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
                    ? initialConfigs.tiers.tiers[(0, types_2.normalizeLockedTarget)(effectiveTierId)]
                    : undefined);
            const fallbackOn = tierConfig?.fallback_on ?? DEFAULT_FALLBACK_ON;
            const timeoutMs = tierConfig?.timeout_ms;
            const throwPinnedNoFailover = (error, nodeKey, kind, overrideRetryAfterSec, overrideCode, extraDetails) => {
                const retryAfterSec = typeof overrideRetryAfterSec === 'number' && Number.isFinite(overrideRetryAfterSec) && overrideRetryAfterSec > 0
                    ? overrideRetryAfterSec
                    : defaultCooldownSec(kind);
                const until = iso(this.now() + retryAfterSec * 1000);
                this.store.setCooldown(nodeKey, { until, reason: kind, retryAfterSec });
                const failedProviderId = nodeKey.split(':')[0];
                if (failedProviderId) {
                    this.store.recordProviderFailure(failedProviderId, error, {
                        fallbackKind: kind,
                        retryAfterSec,
                        taskId: task.taskId,
                    });
                }
                this.log(task.taskId, `cooldown: ${nodeKey} (${kind})`);
                this.telemetry?.updateActivity(activityId, { retryIncrement: 1 });
                const rawCode = typeof error?.code === 'string'
                    ? error.code.trim()
                    : '';
                const status = errorStatus(error);
                const genericCode = rawCode && !['http', 'error', 'ApiAgentError', 'CliSubagentError'].includes(rawCode) ? rawCode : '';
                const code = overrideCode ||
                    genericCode ||
                    (kind === '429'
                        ? 'UPSTREAM_HTTP_429'
                        : kind === 'quota_exhausted'
                            ? 'QUOTA_EXHAUSTED'
                            : rawCode || 'PINNED_PROVIDER_FAILED');
                const message = error instanceof Error ? error.message : String(error);
                throw new TaskManagerError(code, message, {
                    status: code === 'WORKBUDDY_PROFILE_BUSY' || code === 'CLI_PROFILE_BUSY'
                        ? 409
                        : kind === '429' || kind === 'quota_exhausted'
                            ? 429
                            : status && status >= 400
                                ? status
                                : 503,
                    details: {
                        ...buildErrorDetails({ failed_candidate: nodeKey }),
                        ...(extraDetails ?? {}),
                        errorCode: code,
                        retryAfterSec,
                        retryAfterMs: retryAfterSec * 1000,
                        failure_kind: kind,
                    },
                });
            };
            const selected = plan.candidates.map((c) => ({
                nodeKey: c.nodeKey,
                provider: c.provider,
                model: c.model,
                ...(c.warning ? { warning: c.warning } : {}),
                ...(c.workbuddySource ? { workbuddySource: c.workbuddySource } : {}),
            }));
            const seenCandidates = new Set();
            const deduped = [];
            for (const candidate of selected) {
                if (!candidate || !candidate.provider || !candidate.model)
                    continue;
                const sourceId = (candidate.workbuddySource ? (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(candidate.workbuddySource) : undefined) ??
                    this.resolveSourceIdForProvider(candidate.provider, candidate.provider.id);
                const key = sourceId ? `${sourceId}:${candidate.model.id}` : candidate.nodeKey;
                if (seenCandidates.has(key))
                    continue;
                seenCandidates.add(key);
                deduped.push(candidate);
            }
            // Interleave candidates across providers (round-robin, up to 2 per provider
            // on the first pass) so one provider with dozens of models cannot monopolize
            // MAX_RELAY_CANDIDATES and starve healthy fallback providers.
            const candidates = [];
            const perProviderQueues = new Map();
            const providerOrder = [];
            for (const candidate of deduped) {
                const pid = candidate.provider.id;
                let queue = perProviderQueues.get(pid);
                if (!queue) {
                    queue = [];
                    perProviderQueues.set(pid, queue);
                    providerOrder.push(pid);
                }
                queue.push(candidate);
            }
            const MAX_PER_PROVIDER_PRIMARY = 2;
            for (let round = 0; round < MAX_PER_PROVIDER_PRIMARY && candidates.length < MAX_RELAY_CANDIDATES; round += 1) {
                for (const pid of providerOrder) {
                    if (candidates.length >= MAX_RELAY_CANDIDATES)
                        break;
                    const queue = perProviderQueues.get(pid);
                    const next = queue?.shift();
                    if (next)
                        candidates.push(next);
                }
            }
            while (candidates.length < MAX_RELAY_CANDIDATES) {
                let progressed = false;
                for (const pid of providerOrder) {
                    if (candidates.length >= MAX_RELAY_CANDIDATES)
                        break;
                    const queue = perProviderQueues.get(pid);
                    const next = queue?.shift();
                    if (next) {
                        candidates.push(next);
                        progressed = true;
                    }
                }
                if (!progressed)
                    break;
            }
            if (!candidates.length) {
                throw new TaskManagerError('NO_CANDIDATES', `No eligible provider for target "${target}".`, {
                    status: 422,
                    details: buildErrorDetails({ target }),
                });
            }
            let lastError;
            const failedProvidersInTask = new Set();
            let fallbackFailuresInTask = 0;
            const recordFailureCooldown = (key, kind, overrideRetryAfterSec, providerScopeId) => {
                const nowMs = this.now();
                const prev = this.failureStreaks.get(key);
                const count = prev && nowMs - prev.lastFailedAt <= FAILURE_STREAK_DECAY_MS ? prev.count + 1 : 1;
                this.failureStreaks.set(key, { count, lastFailedAt: nowMs });
                const cooldownSec = typeof overrideRetryAfterSec === 'number' &&
                    Number.isFinite(overrideRetryAfterSec) &&
                    overrideRetryAfterSec > 0
                    ? overrideRetryAfterSec
                    : computeExponentialCooldownSec(kind, count);
                const until = iso(nowMs + cooldownSec * 1000);
                const payload = {
                    until,
                    reason: kind,
                    retryAfterSec: cooldownSec,
                    consecutiveFailures: count,
                    lastFailedAt: iso(nowMs),
                };
                this.store.setCooldown(key, payload);
                if (providerScopeId) {
                    this.store.setCooldown(`${providerScopeId}:*`, payload);
                }
                const availProviderId = providerScopeId || key.split(':')[0];
                if (availProviderId) {
                    this.store.recordProviderFailure(availProviderId, lastError ?? kind, {
                        fallbackKind: kind,
                        retryAfterSec: overrideRetryAfterSec,
                        taskId: task.taskId,
                    });
                }
                return { cooldownSec, consecutiveFailures: count, until };
            };
            for (let index = 0; index < candidates.length; index += 1) {
                if (controller.signal.aborted) {
                    if (lastError !== undefined)
                        throw lastError;
                    throw new cliSubagent_1.CliSubagentError('ABORTED', 'Task aborted.');
                }
                if (fallbackFailuresInTask > 0 && !explicitSingleTarget) {
                    if (fallbackFailuresInTask >= MAX_FALLBACK_FAILURES_PER_TASK) {
                        this.log(task.taskId, `fallback stopped: reached max fallback attempts (${fallbackFailuresInTask})`);
                        break;
                    }
                    if (effectiveDeadlineMs !== undefined) {
                        const remainingMs = effectiveDeadlineMs - (this.now() - initialNow);
                        if (remainingMs < MIN_FALLBACK_REMAINING_MS) {
                            this.log(task.taskId, `fallback stopped: insufficient deadline budget (${Math.max(0, Math.round(remainingMs))}ms remaining)`);
                            break;
                        }
                    }
                }
                const candidate = candidates[index];
                if (failedProvidersInTask.has(candidate.provider.id)) {
                    skippedReasons.push(`skipped: ${candidate.nodeKey} (provider_cooldown)`);
                    continue;
                }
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
                    ? (resolvedSourceId ?? types_2.WORKBUDDY_SOURCE_CN)
                    : undefined;
                const nodeKey = `${freshProvider.id}:${candidate.model.id}`;
                const modelWindow = candidateWindow(candidate);
                if (contextWindowFloor !== undefined && modelWindow <= contextWindowFloor) {
                    const reason = `skipped: ${nodeKey} (context_window_too_small)`;
                    this.log(task.taskId, reason);
                    skippedReasons.push(reason);
                    continue;
                }
                const disabled = (0, types_2.isProviderDisabled)(freshState, freshProvider.id) ||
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
                        : sourceId === types_2.WORKBUDDY_SOURCE_CN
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
                        if (pinnedMode && noInternalFailover) {
                            this.log(task.taskId, `blocked: WORKBUDDY_PROFILE_BUSY (${sourceId}, holder=${busy.holderTaskId})`);
                            throwPinnedNoFailover(busyError, `${sourceId}:${cliModel}`, 'profile_busy', Math.max(1, Math.ceil((busy.retryAfterMs ?? 30000) / 1000)), 'WORKBUDDY_PROFILE_BUSY', { provider: sourceId, holderTaskId: busy.holderTaskId });
                        }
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
                                touchProgress();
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
                        if (pinnedMode && noInternalFailover) {
                            throwPinnedNoFailover(error, nodeKey, kind, retryAfterSec);
                        }
                        if (explicitSingleTarget || !shouldFallback(kind, fallbackOn))
                            throw error;
                        lastError = error;
                        fallbackFailuresInTask += 1;
                        const cooldownKey = nodeKey;
                        const { cooldownSec, consecutiveFailures } = recordFailureCooldown(cooldownKey, kind, retryAfterSec);
                        this.store.emitFlash({
                            kind: 'fallback',
                            text: `Cooling down ${cooldownKey} (${kind}, ${cooldownSec}s, #${consecutiveFailures})`,
                            provider: cooldownKey.split(':')[0],
                            providerId: sourceId,
                            sourceId,
                            edition,
                        });
                        this.log(task.taskId, `cooldown: ${cooldownKey} (${kind}, ${cooldownSec}s, streak=${consecutiveFailures})`);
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
                        if (pinnedMode && noInternalFailover) {
                            this.log(task.taskId, `blocked: CLI_PROFILE_BUSY (${freshProvider.id}, holder=${busySlot.holderTaskId})`);
                            throwPinnedNoFailover(busyErr, nodeKey, 'profile_busy', Math.max(1, Math.ceil(busySlot.retryAfterMs / 1000)), 'CLI_PROFILE_BUSY', { providerId: freshProvider.id, holderTaskId: busySlot.holderTaskId });
                        }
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
                            onProgress: () => touchProgress(),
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
                        if (pinnedMode && noInternalFailover) {
                            const pinRetryRaw = error?.retryAfterSec;
                            const pinRetryAfterSec = typeof pinRetryRaw === 'number' && Number.isFinite(pinRetryRaw) && pinRetryRaw > 0
                                ? pinRetryRaw
                                : defaultCooldownSec(kind);
                            const pinCode = qtErr?.code || error?.code;
                            throwPinnedNoFailover(error, nodeKey, kind, pinRetryAfterSec, typeof pinCode === 'string' && pinCode ? pinCode : undefined);
                        }
                        const modelUnavailable = (0, fallbackRouter_1.isModelUnavailableError)(error);
                        const effectiveKind = modelUnavailable ? '503' : kind;
                        if (explicitSingleTarget || !shouldFallback(effectiveKind, fallbackOn))
                            throw error;
                        lastError = error;
                        fallbackFailuresInTask += 1;
                        lastFailedKey = nodeKey;
                        const { cooldownSec, consecutiveFailures } = recordFailureCooldown(nodeKey, effectiveKind, modelUnavailable ? fallbackRouter_1.MODEL_QUARANTINE_COOLDOWN_SEC : undefined);
                        this.log(task.taskId, `cooldown: ${nodeKey} (${effectiveKind}, ${cooldownSec}s, streak=${consecutiveFailures})`);
                        this.telemetry?.updateActivity(activityId, { retryIncrement: 1 });
                        if (candidates[index + 1] && !controller.signal.aborted)
                            continue;
                        throw error;
                    }
                    finally {
                        qtProfileLease.release();
                    }
                }
                // ---- IDE worker candidate branch (REQ-056: TRAE desktop CDP + MCP callback) ----
                if (freshProvider.driver === 'ide') {
                    if (request.swarm || request.excludeIdeProviders) {
                        const reason = `skipped: ${nodeKey} (swarm_ide_excluded)`;
                        this.log(task.taskId, reason);
                        skippedReasons.push(reason);
                        if (explicitSingleTarget) {
                            throw new TaskManagerError('SWARM_IDE_EXCLUDED', `Provider "${freshProvider.id}" is an IDE-type subagent and is excluded from Swarm mode.`, { status: 400, details: buildErrorDetails({ failed_candidate: nodeKey }) });
                        }
                        continue;
                    }
                    const ideWorker = this.traeWorker;
                    if (!ideWorker) {
                        const unavailable = new TaskManagerError('TRAE_WORKER_UNAVAILABLE', 'TRAE IDE worker manager is not available in this Hub runtime.', { status: 503 });
                        if (explicitSingleTarget)
                            throw unavailable;
                        lastError = unavailable;
                        skippedReasons.push(`skipped: ${nodeKey} (trae_worker_unavailable)`);
                        continue;
                    }
                    if (ideWorker.isCoolingDown()) {
                        const cooldownErr = new types_1.TraeWorkerError('TRAE_WORKER_COOLDOWN', 'TRAE IDE worker is cooling down; route to another provider.', { status: 429, errorCategory: 'rate_limit' });
                        if (explicitSingleTarget) {
                            throw new TaskManagerError('TRAE_WORKER_COOLDOWN', cooldownErr.message, {
                                status: 429,
                                details: buildErrorDetails({ failed_candidate: nodeKey, failure_kind: '429' }),
                            });
                        }
                        lastError = cooldownErr;
                        const reason = `skipped: ${nodeKey} (trae_cooldown)`;
                        this.log(task.taskId, reason);
                        skippedReasons.push(reason);
                        continue;
                    }
                    triedCandidates.push(nodeKey);
                    this.log(task.taskId, `attempt: ${nodeKey} (ide/trae)`);
                    chosenProviderId = freshProvider.id;
                    chosenModelId = candidate.model.id;
                    chosenContextWindow = candidateWindow(candidate) || undefined;
                    this.patchTask(task.taskId, { provider: freshProvider.id, model: candidate.model.id });
                    beginTelemetry(freshProvider.id, candidate.model.id);
                    try {
                        const ideResult = await ideWorker.runTask({
                            taskId: task.taskId,
                            providerId: freshProvider.id,
                            modelId: candidate.model.id,
                            prompt: effectivePrompt,
                            workspacePath: request.cwd ?? task.cwd ?? process.cwd(),
                            allowedFiles: request.allowedPaths ?? request.files ?? [],
                            ...(timeoutMs ? { timeoutMs } : {}),
                            signal: controller.signal,
                            onProgress: (progress) => {
                                this.log(task.taskId, `progress: ${progress.stage}${progress.note ? ` - ${progress.note}` : ''}`);
                                touchProgress();
                            },
                        });
                        const usage = {
                            input: ideResult.tokens?.input ?? 0,
                            output: ideResult.tokens?.output ?? 0,
                        };
                        lastUsage = usage;
                        const spent = '0';
                        const sessionId = request.session_id || (0, node_crypto_1.randomUUID)();
                        this.telemetry?.updateActivity(activityId, {
                            inputTokens: usage.input,
                            outputTokens: usage.output,
                        });
                        const final = {
                            taskId: task.taskId,
                            text: ideResult.text || ideResult.summary || '',
                            metaLine: '',
                            provider: freshProvider.id,
                            model: candidate.model.id,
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
                            model: candidate.model.id,
                            spent,
                            tokens: usage,
                            sessionId,
                            endedAt: iso(this.now()),
                        });
                        this.log(task.taskId, `completed: ${nodeKey} (ide/trae${ideResult.status === 'partial' ? ' partial' : ''})`);
                        return final;
                    }
                    catch (error) {
                        if (controller.signal.aborted ||
                            (error instanceof types_1.TraeWorkerError && error.code === 'ABORTED')) {
                            throw error;
                        }
                        const { kind, retryAfterSec } = classifyFallbackError(error);
                        if (pinnedMode && noInternalFailover) {
                            throwPinnedNoFailover(error, nodeKey, kind, retryAfterSec);
                        }
                        if (explicitSingleTarget || !shouldFallback(kind, fallbackOn))
                            throw error;
                        lastError = error;
                        fallbackFailuresInTask += 1;
                        lastFailedKey = nodeKey;
                        const { cooldownSec, consecutiveFailures } = recordFailureCooldown(nodeKey, kind, retryAfterSec);
                        this.log(task.taskId, `cooldown: ${nodeKey} (${kind}, ${cooldownSec}s, streak=${consecutiveFailures})`);
                        this.telemetry?.updateActivity(activityId, { retryIncrement: 1 });
                        if (candidates[index + 1] && !controller.signal.aborted)
                            continue;
                        throw error;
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
                        ...((tool === 'delegate_heavy_subagent' && request.cwd) || request.swarm
                            ? {
                                enableLocalTools: true,
                                cwd: request.cwd ?? process.cwd(),
                                permissionMode: request.permission_mode ?? 'acceptEdits',
                                ...(request.readOnly ? { readOnly: true } : {}),
                                ...(request.writeDomain ? { writeDomain: request.writeDomain } : {}),
                                ...(request.allowedPaths?.length ? { allowedWritePaths: request.allowedPaths } : {}),
                                ...(request.swarm ? { swarm: request.swarm } : {}),
                                ...(effectiveMaxTurns !== undefined ? { maxTurns: effectiveMaxTurns } : {}),
                            }
                            : {}),
                        signal: controller.signal,
                        ...(timeoutMs ? { timeoutMs } : {}),
                        ...(webBridge ? { web: webBridge, readOnly: true } : {}),
                        fetch: ((...args) => {
                            touchProgress();
                            return (this.fetchImpl ?? fetch)(...args);
                        }),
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
                        ...(apiResult.modifiedFiles?.length ? { modifiedFiles: [...apiResult.modifiedFiles] } : {}),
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
                    lastFailedKey = nodeKey;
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
                    if (pinnedMode && noInternalFailover) {
                        const pinStatus = error?.status;
                        throwPinnedNoFailover(error, nodeKey, kind, retryAfterSec, typeof pinStatus === 'number' && pinStatus >= 400 ? `UPSTREAM_HTTP_${pinStatus}` : undefined);
                    }
                    if (!shouldFallback(kind, fallbackOn))
                        throw error;
                    lastError = error;
                    fallbackFailuresInTask += 1;
                    const providerScoped = (0, fallbackRouter_1.isProviderScopedFailure)(error, kind);
                    const explicitOverrideSec = providerScoped
                        ? (retryAfterSec ?? ((0, fallbackRouter_1.isTransientInFlightBudgetError)(error) ? undefined : 900))
                        : retryAfterSec;
                    const { cooldownSec: effectiveCooldownSec, consecutiveFailures } = recordFailureCooldown(nodeKey, kind, explicitOverrideSec, providerScoped ? freshProvider.id : undefined);
                    const cooldownKey = providerScoped ? `${freshProvider.id}:*` : nodeKey;
                    if (providerScoped) {
                        failedProvidersInTask.add(freshProvider.id);
                    }
                    this.store.emitFlash({
                        kind: 'fallback',
                        text: `Cooling down ${cooldownKey} (${kind}, ${effectiveCooldownSec}s, #${consecutiveFailures})`,
                        provider: freshProvider.id,
                    });
                    this.log(task.taskId, `cooldown: ${cooldownKey} (${kind}, ${effectiveCooldownSec}s, streak=${consecutiveFailures})`);
                    this.telemetry?.updateActivity(activityId, { retryIncrement: 1 });
                    const next = candidates.slice(index + 1).find((c) => !failedProvidersInTask.has(c.provider.id));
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
        let pathLockLease;
        let inflightKey;
        let taskTracked = false;
        let allowedPathsBaseline;
        let trackedAllowedPaths = [];
        try {
            armWatchdogs();
            this.demiurgeScheduler.start(sessionKey, task.taskId);
            taskTracked = true;
            const allowedPaths = Array.isArray(request.allowedPaths)
                ? request.allowedPaths.filter((p) => typeof p === 'string' && p.trim() !== '')
                : [];
            if (allowedPaths.length > 0) {
                const lockCwd = request.cwd || '';
                inflightKey = `${sessionKey}|${lockCwd.toLowerCase()}|${[...allowedPaths].sort().join(',')}`;
                const holderTaskId = this.inflightTargets.get(inflightKey);
                if (holderTaskId && holderTaskId !== task.taskId) {
                    throw new TaskManagerError('DUPLICATE_INFLIGHT', `Same session/workspace target already has an in-flight task (${holderTaskId}).`, {
                        status: 409,
                        details: {
                            holderTaskId,
                            allowedPaths,
                            hint: 'Wait for the in-flight task or abort_subagent before re-dispatching the same target.',
                        },
                    });
                }
                const dirty = this.dirtyTargets.get(inflightKey);
                if (dirty && request.acknowledgeDirty !== true) {
                    throw new TaskManagerError('DIRTY_PATHS_UNVERIFIED', `Previous task (${dirty.taskId}) on the same paths ended with unverified dirty writes.`, {
                        status: 409,
                        details: {
                            holderTaskId: dirty.taskId,
                            dirtyPaths: dirty.dirtyPaths,
                            partialWriteState: 'dirty_unverified',
                            hint: 'Verify/clean the files or pass acknowledgeDirty=true to proceed.',
                        },
                    });
                }
                if (dirty && request.acknowledgeDirty === true)
                    this.dirtyTargets.delete(inflightKey);
                const acquired = this.pathLock.tryAcquire(lockCwd, allowedPaths, {
                    taskId: task.taskId,
                    sessionId: sessionKey,
                });
                if (!acquired.ok) {
                    const conflict = acquired;
                    this.recordDemiurgeMetric('rejectedPathLocked');
                    throw new TaskManagerError('PATH_LOCKED', `Allowed paths are locked by another task: ${conflict.conflictPath}`, {
                        status: 409,
                        details: {
                            conflictPath: conflict.conflictPath,
                            holderTaskId: conflict.holderTaskId,
                            elapsedMs: conflict.elapsedMs,
                            suggestedAction: 'wait_or_disjoint_paths',
                        },
                    });
                }
                pathLockLease = acquired.lease;
                this.inflightTargets.set(inflightKey, task.taskId);
                trackedAllowedPaths = allowedPaths;
                if (request.cwd) {
                    allowedPathsBaseline = captureAllowedPathsBaseline(request.cwd, allowedPaths);
                }
            }
            const result = request.cwd && !pathLockLease
                ? await this.lock.withLock(request.cwd, runBody, { signal: controller.signal })
                : await runBody();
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
                if (chosenModelId) {
                    this.failureStreaks.delete(`${chosenProviderId}:${chosenModelId}`);
                }
                this.failureStreaks.delete(`${chosenProviderId}:*`);
                this.store.markProviderAvailable(chosenProviderId);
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
            if (inflightKey)
                this.dirtyTargets.delete(inflightKey);
            if (demiurgeMode)
                this.demiurgeScheduler.recordOutcome(sessionKey, true);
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
            const computeFailureDirtyDetails = (markDirty) => {
                if (!markDirty && !allowedPathsBaseline)
                    return {};
                if (allowedPathsBaseline && request.cwd && trackedAllowedPaths.length > 0) {
                    const { actualChangedPaths, actualDiffHash } = computeDirtyPathDiff(request.cwd, trackedAllowedPaths, allowedPathsBaseline);
                    const hasActualChanges = actualChangedPaths.length > 0;
                    const dirtyPaths = hasActualChanges ? actualChangedPaths : [];
                    if (markDirty && inflightKey && hasActualChanges) {
                        this.dirtyTargets.set(inflightKey, {
                            taskId: task.taskId,
                            dirtyPaths,
                            at: this.now(),
                        });
                    }
                    return {
                        actualChangedPaths,
                        actualDiffHash,
                        partialWriteState: hasActualChanges ? 'dirty_modified' : 'clean',
                        dirtyPaths,
                    };
                }
                if (markDirty) {
                    // Without an allowed-paths baseline there is no verified on-disk change;
                    // do not lock dirtyTargets when a failed task changed 0 files.
                    return {
                        actualChangedPaths: [],
                        actualDiffHash: '',
                        partialWriteState: 'clean',
                        dirtyPaths: [],
                    };
                }
                return {};
            };
            if (error instanceof TaskManagerError) {
                const errorCode = error.code;
                const countsForCircuit = demiurgeMode &&
                    !(0, fallbackRouter_1.isModelUnavailableError)(error) &&
                    !(typeof errorCode === 'string' && DISPATCH_GUARD_CODES.has(errorCode));
                if (countsForCircuit)
                    this.recordDemiurgeFailure(sessionKey);
                const shouldMarkDirty = Boolean(pathLockLease && inflightKey && (aborted || watchdogReason));
                const failurePathDetails = computeFailureDirtyDetails(shouldMarkDirty);
                if (watchdogReason) {
                    const wdCode = watchdogReason;
                    const wdMessage = wdCode === 'STALL_TIMEOUT'
                        ? `Task stalled: no progress for ${effectiveStallTimeoutMs ?? 0}ms; aborted (STALL_TIMEOUT).`
                        : `Task exceeded deadline ${effectiveDeadlineMs ?? 0}ms; aborted (DEADLINE_EXCEEDED).`;
                    if (wdCode === 'STALL_TIMEOUT')
                        this.recordDemiurgeMetric('stallAborts');
                    throw new TaskManagerError(wdCode, wdMessage, {
                        status: 504,
                        details: {
                            ...buildErrorDetails(),
                            ...failurePathDetails,
                            ...(effectiveDeadlineMs !== undefined ? { deadlineMs: effectiveDeadlineMs } : {}),
                            ...(effectiveStallTimeoutMs !== undefined ? { stallTimeoutMs: effectiveStallTimeoutMs } : {}),
                            hint: 'Do not retry blindly; check task status / partial writes before resuming or fall back to solo.',
                        },
                    });
                }
                throw new TaskManagerError(error.code, error.message, {
                    ...(error.status !== undefined ? { status: error.status } : {}),
                    details: { ...(error.details ?? buildErrorDetails()), ...failurePathDetails },
                });
            }
            const rawCodeForCircuit = error?.code;
            if (demiurgeMode &&
                !(0, fallbackRouter_1.isModelUnavailableError)(error) &&
                !(typeof rawCodeForCircuit === 'string' && DISPATCH_GUARD_CODES.has(rawCodeForCircuit))) {
                this.recordDemiurgeFailure(sessionKey);
            }
            const shouldMarkGenericDirty = Boolean(pathLockLease && inflightKey && (aborted || watchdogReason));
            const genericPathDetails = computeFailureDirtyDetails(shouldMarkGenericDirty);
            if (watchdogReason) {
                const wdCode = watchdogReason;
                const wdMessage = wdCode === 'STALL_TIMEOUT'
                    ? `Task stalled: no progress for ${effectiveStallTimeoutMs ?? 0}ms; aborted (STALL_TIMEOUT).`
                    : `Task exceeded deadline ${effectiveDeadlineMs ?? 0}ms; aborted (DEADLINE_EXCEEDED).`;
                if (wdCode === 'STALL_TIMEOUT')
                    this.recordDemiurgeMetric('stallAborts');
                throw new TaskManagerError(wdCode, wdMessage, {
                    status: 504,
                    details: {
                        ...buildErrorDetails(),
                        ...genericPathDetails,
                        ...(effectiveDeadlineMs !== undefined ? { deadlineMs: effectiveDeadlineMs } : {}),
                        ...(effectiveStallTimeoutMs !== undefined ? { stallTimeoutMs: effectiveStallTimeoutMs } : {}),
                        hint: 'Do not retry blindly; check task status / partial writes before resuming or fall back to solo.',
                    },
                });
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
            if (isUpstreamProviderError(error, extraDetails, rawCode)) {
                const upstreamStatus = upstreamStatusOf(error, extraDetails);
                const normalizedCode = rawCode === 'http' && upstreamStatus !== undefined
                    ? `UPSTREAM_HTTP_${upstreamStatus}`
                    : typeof rawCode === 'string' && rawCode.trim()
                        ? rawCode.trim()
                        : 'UPSTREAM_ERROR';
                const retryable = upstreamStatus === 429 ||
                    upstreamStatus === 503 ||
                    rawCode === 'rate_limit' ||
                    rawCode === 'quota_exhausted' ||
                    rawCode === 'timeout';
                const baseDetails = buildErrorDetails();
                const extraTried = Array.isArray(extraDetails.tried_candidates)
                    ? extraDetails.tried_candidates.filter((item) => typeof item === 'string')
                    : [];
                const baseTried = Array.isArray(baseDetails.tried_candidates)
                    ? baseDetails.tried_candidates.filter((item) => typeof item === 'string')
                    : [];
                const triedFromDetails = extraTried.length ? extraTried : baseTried;
                const triedLast = triedFromDetails.length && typeof triedFromDetails[triedFromDetails.length - 1] === 'string'
                    ? triedFromDetails[triedFromDetails.length - 1]
                    : undefined;
                const failedCandidate = typeof extraDetails.failed_candidate === 'string' && extraDetails.failed_candidate
                    ? extraDetails.failed_candidate
                    : triedLast || lastFailedKey;
                const triedCandidatesForError = [
                    ...new Set([
                        ...baseTried,
                        ...extraTried,
                        ...(failedCandidate ? [failedCandidate] : []),
                    ]),
                ];
                const availableProviders = Array.isArray(extraDetails.available_providers)
                    ? extraDetails.available_providers
                    : baseDetails.available_providers;
                throw new TaskManagerError(normalizedCode, message, {
                    status: retryable ? 503 : 502,
                    details: {
                        ...baseDetails,
                        ...extraDetails,
                        ...genericPathDetails,
                        ...(failedCandidate ? { failed_candidate: failedCandidate } : {}),
                        tried_candidates: triedCandidatesForError,
                        available_providers: availableProviders,
                        failure_kind: 'api/network',
                        ...(upstreamStatus !== undefined ? { upstream_status: upstreamStatus } : {}),
                        hint: UPSTREAM_ERROR_HINT,
                    },
                });
            }
            throw new TaskManagerError(code, message, {
                ...(status !== undefined ? { status } : {}),
                details: { ...buildErrorDetails(), ...extraDetails, ...genericPathDetails },
            });
        }
        finally {
            watchdogsArmed = false;
            if (deadlineTimer)
                clearTimeout(deadlineTimer);
            if (stallTimer)
                clearTimeout(stallTimer);
            pathLockLease?.release();
            if (inflightKey && this.inflightTargets.get(inflightKey) === task.taskId) {
                this.inflightTargets.delete(inflightKey);
            }
            if (taskTracked)
                this.demiurgeScheduler.finish(sessionKey, task.taskId);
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
            return { ok: false, reason: 'This task has no resumable session (sessionId), so follow-up messages cannot be sent.' };
        }
        const providerId = task.provider;
        if (!providerId) {
            return { ok: false, reason: 'This task is missing provider info, so the session cannot be resumed.' };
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
        return { ok: false, reason: 'This provider does not support session resume, so follow-up messages cannot be sent.' };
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
                        ? 'Task is running and this provider does not support live intervention. Stop the task first.'
                        : ('reason' in resume ? resume.reason : 'This task does not support follow-up messages.'),
                }),
            thinkingUnavailableReason: thinkingReason,
        };
    }
    async sendTaskMessage(taskId, rawMessage, options = {}) {
        const task = this.store.getState().tasks.find((t) => t.taskId === taskId);
        if (!task) {
            return { ok: false, httpStatus: 404, taskId, code: 'task_not_found', error: 'Task not found.' };
        }
        const message = typeof rawMessage === 'string' ? rawMessage.trim() : '';
        if (!message) {
            return { ok: false, httpStatus: 400, taskId, code: 'task_message_empty', error: 'Message content cannot be empty.' };
        }
        if (this.controllers.has(taskId) || task.status === 'queued' || task.status === 'running') {
            return {
                ok: false,
                httpStatus: 409,
                taskId,
                code: 'task_busy',
                error: 'Task is running and this provider does not support live intervention. Stop the task first.',
            };
        }
        const resume = this.resolveResumeTarget(task);
        if (!resume.ok) {
            return {
                ok: false,
                httpStatus: 422,
                taskId,
                code: 'task_message_unsupported',
                error: 'reason' in resume ? resume.reason : 'This task does not support follow-up messages.',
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