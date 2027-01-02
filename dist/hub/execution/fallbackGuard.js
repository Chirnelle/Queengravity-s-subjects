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
exports.DISPATCH_GUARD_CODES = exports.MIN_FALLBACK_REMAINING_MS = exports.MAX_FALLBACK_FAILURES_PER_TASK = exports.FAILURE_STREAK_DECAY_MS = exports.UPSTREAM_ERROR_HINT = exports.MAX_RELAY_CANDIDATES = exports.DEFAULT_FALLBACK_ON = exports.CLI_NOT_CONFIGURED = exports.TaskManagerError = void 0;
exports.iso = iso;
exports.fingerprintAllowedPath = fingerprintAllowedPath;
exports.captureAllowedPathsBaseline = captureAllowedPathsBaseline;
exports.computeDirtyPathDiff = computeDirtyPathDiff;
exports.tryRollbackDirtyAllowedPaths = tryRollbackDirtyAllowedPaths;
exports.captureCandidateBaseline = captureCandidateBaseline;
exports.guardDirtyWriteBeforeFallback = guardDirtyWriteBeforeFallback;
exports.pickThinking = pickThinking;
exports.metaFooter = metaFooter;
exports.formatSpent = formatSpent;
exports.errorStatus = errorStatus;
exports.isFatalError = isFatalError;
exports.classifyFallbackError = classifyFallbackError;
exports.upstreamStatusOf = upstreamStatusOf;
exports.isUpstreamProviderError = isUpstreamProviderError;
exports.classifyTerminalTaskError = classifyTerminalTaskError;
exports.canonicalFallbackToken = canonicalFallbackToken;
exports.shouldFallback = shouldFallback;
exports.defaultCooldownSec = defaultCooldownSec;
exports.computeExponentialCooldownSec = computeExponentialCooldownSec;
exports.collectAvailableProviders = collectAvailableProviders;
exports.dedupeAndInterleaveCandidates = dedupeAndInterleaveCandidates;
exports.applyFailureCooldown = applyFailureCooldown;
exports.throwPinnedNoFailover = throwPinnedNoFailover;
exports.throwPlanRejected = throwPlanRejected;
exports.finalizeRunFailure = finalizeRunFailure;
exports.executeCandidateLoop = executeCandidateLoop;
exports.finalizeRunSuccess = finalizeRunSuccess;
exports.resolveResumeTargetForTask = resolveResumeTargetForTask;
exports.collectTaskChangedFiles = collectTaskChangedFiles;
exports.buildTaskDetailView = buildTaskDetailView;
exports.sendTaskMessageImpl = sendTaskMessageImpl;
exports.resolveSourceIdForProvider = resolveSourceIdForProvider;
exports.findDecisionProvider = findDecisionProvider;
exports.augmentVisibleProviderIdsWithManagedCliAccounts = augmentVisibleProviderIdsWithManagedCliAccounts;
exports.buildMultiAccountCliPlanState = buildMultiAccountCliPlanState;
/**
 * Fallback guard & shared execution helpers (Strangler-Fig split from taskManager.ts).
 *
 * - Dirty-write snapshot guard: before a failed write candidate is allowed to fall
 *   back to `candidates[index + 1]`, compare the current on-disk snapshot of the
 *   task's `allowedPaths` against the snapshot captured right before the attempt.
 *   Any real change aborts the fallback with `DIRTY_WRITE_ABORTED` and locks
 *   `dirtyTargets` so a second provider never blindly overwrites partial work —
 *   unless the caller opts into `autoRollback`, which first restores the captured
 *   baseline snapshot and then continues the fallback on a clean workspace.
 * - Error classification, cooldown, candidate-list and failure-finalization helpers
 *   shared by TaskManager and the four execution driver modules.
 */
const node_child_process_1 = require("node:child_process");
const node_crypto_1 = require("node:crypto");
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const apiAgent_1 = require("../drivers/apiAgent");
const cliSubagent_1 = require("../drivers/cliSubagent");
const qoderTraeCli_1 = require("../drivers/qoderTraeCli");
const types_1 = require("../ide/types");
const fallbackRouter_1 = require("../fallbackRouter");
const costRouter_1 = require("../costRouter");
const types_2 = require("../types");
const workbuddyProfiles_1 = require("../workbuddyProfiles");
const taskMetadata_1 = require("../taskMetadata");
// ───────────────────────────── Errors ─────────────────────────────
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
exports.CLI_NOT_CONFIGURED = 'CLI_NOT_CONFIGURED: WorkBuddy CLI is not available. Install the `workbuddy` CLI or pick an API provider.';
function iso(ms) {
    return new Date(ms).toISOString();
}
// ───────────────────────────── Dirty-write snapshot guard ─────────────────────────────
const DIRTY_FINGERPRINT_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
function fingerprintAllowedPath(cwd, rawPath, options = {}) {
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
        if (!options.captureContent) {
            return { exists: true, size: stat.size, sha256 };
        }
        return { exists: true, size: stat.size, sha256, contentSnapshot: buf };
    }
    catch {
        return { exists: false, size: 0, sha256: '' };
    }
}
function captureAllowedPathsBaseline(cwd, allowedPaths) {
    const baseline = new Map();
    for (const p of allowedPaths) {
        baseline.set(p, fingerprintAllowedPath(cwd, p, { captureContent: true }));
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
/** Write `content` via a sibling temp file + rename so readers never see a partial file. */
function atomicWriteFileSync(absPath, content) {
    const dir = path.dirname(absPath);
    fs.mkdirSync(dir, { recursive: true });
    let mode;
    try {
        mode = fs.statSync(absPath).mode;
    }
    catch {
        mode = undefined;
    }
    const tmpPath = path.join(dir, `.${path.basename(absPath)}.rollback-${process.pid}-${Date.now().toString(36)}-${Math.random()
        .toString(36)
        .slice(2, 8)}.tmp`);
    try {
        fs.writeFileSync(tmpPath, content, mode === undefined ? undefined : { mode });
        fs.renameSync(tmpPath, absPath);
    }
    finally {
        try {
            if (fs.existsSync(tmpPath))
                fs.unlinkSync(tmpPath);
        }
        catch {
            /* temp cleanup is best-effort */
        }
    }
}
/**
 * Restore every dirty allowed path to its pre-attempt baseline.
 *
 * - Baseline files with a `contentSnapshot` are rewritten atomically.
 * - Paths that did not exist before the attempt (created by the failed candidate) are deleted.
 * - Nothing is touched unless *all* dirty paths are restorable, so a failed rollback never
 *   leaves a mixed half-restored workspace (the caller keeps the 409 protection instead).
 * - After writing, each path is re-fingerprinted and compared with the baseline SHA-256.
 */
function tryRollbackDirtyAllowedPaths(cwd, allowedPaths, baseline) {
    const { actualChangedPaths } = computeDirtyPathDiff(cwd, allowedPaths, baseline);
    if (actualChangedPaths.length === 0) {
        return { ok: true, rolledBackPaths: [], unrestorablePaths: [] };
    }
    const plan = [];
    const unrestorablePaths = [];
    for (const rawPath of actualChangedPaths) {
        const before = baseline.get(rawPath);
        const absPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
        if (!before) {
            unrestorablePaths.push(rawPath);
            continue;
        }
        if (before.exists) {
            if (!before.contentSnapshot) {
                // Oversize or non-regular file: no restorable snapshot was captured.
                unrestorablePaths.push(rawPath);
                continue;
            }
        }
        else {
            let isDirectory = false;
            try {
                isDirectory = fs.statSync(absPath).isDirectory();
            }
            catch {
                isDirectory = false;
            }
            if (isDirectory) {
                unrestorablePaths.push(rawPath);
                continue;
            }
        }
        plan.push({ rawPath, absPath, baseline: before });
    }
    if (unrestorablePaths.length > 0) {
        return { ok: false, rolledBackPaths: [], unrestorablePaths, reason: 'snapshot_unavailable' };
    }
    const rolledBackPaths = [];
    for (const item of plan) {
        try {
            if (item.baseline.exists) {
                atomicWriteFileSync(item.absPath, item.baseline.contentSnapshot);
            }
            else if (fs.existsSync(item.absPath)) {
                fs.unlinkSync(item.absPath);
            }
        }
        catch {
            return {
                ok: false,
                rolledBackPaths,
                unrestorablePaths: [item.rawPath],
                reason: 'write_failed',
            };
        }
        rolledBackPaths.push(item.rawPath);
    }
    const mismatchedPaths = [];
    for (const item of plan) {
        const after = fingerprintAllowedPath(cwd, item.rawPath);
        if (after.exists !== item.baseline.exists || after.sha256 !== item.baseline.sha256) {
            mismatchedPaths.push(item.rawPath);
        }
    }
    if (mismatchedPaths.length > 0) {
        return { ok: false, rolledBackPaths, unrestorablePaths: mismatchedPaths, reason: 'sha256_mismatch' };
    }
    return { ok: true, rolledBackPaths, unrestorablePaths: [] };
}
/** Capture the pre-attempt target-file snapshot for a candidate attempt. */
function captureCandidateBaseline(isWriteTask, cwd, allowedPaths) {
    if (!isWriteTask || !cwd || allowedPaths.length === 0)
        return undefined;
    return captureAllowedPathsBaseline(cwd, allowedPaths);
}
/**
 * Intercept fallback after a failed write candidate.
 *
 * - 0 changed files: returns silently so the caller can cool down and fall back.
 * - `autoRollback` enabled and every dirty path restorable: restores the baseline
 *   (deleting files the candidate created) and returns `{ rolledBackPaths }` so the
 *   next candidate starts from a clean workspace — no `DIRTY_WRITE_ABORTED`.
 * - Otherwise throws `DIRTY_WRITE_ABORTED` (status 409) and locks `dirtyTargets`.
 */
function guardDirtyWriteBeforeFallback(params) {
    const { isWriteTask, cwd, allowedPaths, baseline, inflightKey, taskId, nodeKey, dirtyTargets, autoRollback, log, now, } = params;
    if (!isWriteTask || !cwd || !baseline || allowedPaths.length === 0)
        return undefined;
    const { actualChangedPaths, actualDiffHash } = computeDirtyPathDiff(cwd, allowedPaths, baseline);
    const dirtyPaths = actualChangedPaths;
    if (dirtyPaths.length === 0)
        return undefined;
    let rollbackFailure;
    if (autoRollback) {
        const rollback = tryRollbackDirtyAllowedPaths(cwd, allowedPaths, baseline);
        if (rollback.ok) {
            log(`rolled_back_dirty_writes: candidate_safe_failover (${rollback.rolledBackPaths.join(', ') || 'none'})`);
            return { rolledBackPaths: [...rollback.rolledBackPaths] };
        }
        rollbackFailure = rollback;
        log(`rollback_failed_keep_409: ${rollback.reason ?? 'unknown'} (${rollback.unrestorablePaths.join(', ') || 'none'})`);
    }
    if (inflightKey) {
        dirtyTargets.set(inflightKey, { taskId, dirtyPaths: [...dirtyPaths], at: now() });
    }
    log(`aborted_fallback: dirty_writes_detected (${dirtyPaths.join(', ')})`);
    throw new TaskManagerError('DIRTY_WRITE_ABORTED', `Candidate ${nodeKey} modified allowed paths before failing (${dirtyPaths.join(', ')}); fallback to the next provider was aborted to avoid blind writes.`, {
        status: 409,
        details: {
            dirtyPaths,
            actualChangedPaths: dirtyPaths,
            actualDiffHash,
            partialWriteState: 'dirty_modified',
            failed_candidate: nodeKey,
            ...(rollbackFailure
                ? {
                    autoRollbackAttempted: true,
                    rollbackFailureReason: rollbackFailure.reason ?? 'unknown',
                    unrestorablePaths: rollbackFailure.unrestorablePaths,
                }
                : {}),
        },
    });
}
// ───────────────────────────── Error / fallback helpers ─────────────────────────────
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
function metaFooter(result) {
    return `\n[subagent_meta: task_id="${result.taskId}" | session_id="${result.sessionId}" | provider="${result.provider}" | model="${result.model}" | spent="${result.spent}" | pass session_id to refine]`;
}
function formatSpent(provider, model, input, output) {
    const inRate = model.price_per_1m_in;
    const outRate = model.price_per_1m_out;
    if (inRate === undefined && outRate === undefined)
        return model.is_free ? 'free' : 'n/a';
    const usd = ((inRate ?? 0) * input + (outRate ?? 0) * output) / 1000000;
    return `$${usd.toFixed(4)}`;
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
exports.DEFAULT_FALLBACK_ON = ['rate_limit', 'quota', 'error', 'timeout', 'context'];
exports.MAX_RELAY_CANDIDATES = 12;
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
exports.UPSTREAM_ERROR_HINT = 'Upstream provider error (not a Hub route error); do not retry immediately; check provider cooldown/model or switch provider.';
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
exports.FAILURE_STREAK_DECAY_MS = 30 * 60 * 1000;
exports.MAX_FALLBACK_FAILURES_PER_TASK = 4;
exports.MIN_FALLBACK_REMAINING_MS = 15000;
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
exports.DISPATCH_GUARD_CODES = new Set([
    'PATH_LOCKED',
    'DUPLICATE_INFLIGHT',
    'DIRTY_PATHS_UNVERIFIED',
    'HUB_SATURATED',
    'SESSION_CIRCUIT_OPEN',
]);
// ───────────────────────────── Run-orchestration helpers ─────────────────────────────
function collectAvailableProviders(params) {
    const { store, cliReady, resolveSourceIdForProvider } = params;
    try {
        const state = store.getState();
        const configs = store.getConfigs();
        let visible;
        try {
            visible = store.getVisibleProviders();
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
            const sourceId = resolveSourceIdForProvider(provider, provider.id);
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
                if (!cliReady)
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
}
function dedupeAndInterleaveCandidates(selected, resolveSourceIdForProvider) {
    const seenCandidates = new Set();
    const deduped = [];
    for (const candidate of selected) {
        if (!candidate || !candidate.provider || !candidate.model)
            continue;
        const sourceId = (candidate.workbuddySource ? (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(candidate.workbuddySource) : undefined) ??
            resolveSourceIdForProvider(candidate.provider, candidate.provider.id);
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
    for (let round = 0; round < MAX_PER_PROVIDER_PRIMARY && candidates.length < exports.MAX_RELAY_CANDIDATES; round += 1) {
        for (const pid of providerOrder) {
            if (candidates.length >= exports.MAX_RELAY_CANDIDATES)
                break;
            const queue = perProviderQueues.get(pid);
            const next = queue?.shift();
            if (next)
                candidates.push(next);
        }
    }
    while (candidates.length < exports.MAX_RELAY_CANDIDATES) {
        let progressed = false;
        for (const pid of providerOrder) {
            if (candidates.length >= exports.MAX_RELAY_CANDIDATES)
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
    return candidates;
}
function applyFailureCooldown(params) {
    const { store, failureStreaks, now, taskId, getLastError, key, kind, overrideRetryAfterSec, providerScopeId, } = params;
    const nowMs = now();
    const prev = failureStreaks.get(key);
    const count = prev && nowMs - prev.lastFailedAt <= exports.FAILURE_STREAK_DECAY_MS ? prev.count + 1 : 1;
    failureStreaks.set(key, { count, lastFailedAt: nowMs });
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
    store.setCooldown(key, payload);
    if (providerScopeId) {
        store.setCooldown(`${providerScopeId}:*`, payload);
    }
    const availProviderId = providerScopeId || key.split(':')[0];
    const failedModelId = key.includes(':') ? key.slice(key.indexOf(':') + 1) : undefined;
    if (availProviderId) {
        store.recordProviderFailure(availProviderId, getLastError() ?? kind, {
            fallbackKind: kind,
            retryAfterSec: overrideRetryAfterSec,
            taskId,
            ...(failedModelId ? { modelId: failedModelId } : {}),
        });
    }
    return { cooldownSec, consecutiveFailures: count, until };
}
function throwPinnedNoFailover(params) {
    const { store, log, telemetry, taskId, activityId, now, buildErrorDetails, error, nodeKey, kind, overrideRetryAfterSec, overrideCode, extraDetails, } = params;
    const retryAfterSec = typeof overrideRetryAfterSec === 'number' && Number.isFinite(overrideRetryAfterSec) && overrideRetryAfterSec > 0
        ? overrideRetryAfterSec
        : defaultCooldownSec(kind);
    const until = iso(now() + retryAfterSec * 1000);
    store.setCooldown(nodeKey, { until, reason: kind, retryAfterSec });
    const failedProviderId = nodeKey.split(':')[0];
    const failedModelId = nodeKey.includes(':') ? nodeKey.slice(nodeKey.indexOf(':') + 1) : undefined;
    if (failedProviderId) {
        store.recordProviderFailure(failedProviderId, error, {
            fallbackKind: kind,
            retryAfterSec,
            taskId,
            ...(failedModelId ? { modelId: failedModelId } : {}),
        });
    }
    log(taskId, `cooldown: ${nodeKey} (${kind})`);
    telemetry?.updateActivity(activityId, { retryIncrement: 1 });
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
}
function throwPlanRejected(params) {
    const { decision, buildErrorDetails } = params;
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
        throw new TaskManagerError('CLI_NOT_CONFIGURED', exports.CLI_NOT_CONFIGURED, {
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
/** Map a run failure into its final TaskManagerError and persist task failure state. */
function finalizeRunFailure(params) {
    const { error, store, telemetry, task, patchTask, log, now, aborted, watchdogReason, effectiveDeadlineMs, effectiveStallTimeoutMs, allowedPathsBaseline, trackedAllowedPaths, requestCwd, pathLockLease, inflightKey, dirtyTargets, activityStarted, activityId, lastUsage, chosenContextWindow, lastFailedKey, demiurgeMode, sessionKey, recordDemiurgeFailure, recordDemiurgeMetric, buildErrorDetails, } = params;
    const message = error instanceof Error ? error.message : String(error);
    const errSessionId = error instanceof cliSubagent_1.CliSubagentError ? error.sessionId : undefined;
    // Lazy import to avoid a runtime cycle with taskMetadata helpers.
    const failedContextUsage = buildFailureContextUsage(lastUsage, chosenContextWindow);
    patchTask(task.taskId, {
        status: aborted ? 'aborted' : 'failed',
        error: message,
        ...(errSessionId ? { sessionId: errSessionId } : {}),
        ...(failedContextUsage ? { contextUsage: failedContextUsage } : {}),
        thinkingUnavailableReason: taskMetadata_1.THINKING_UNAVAILABLE_REASON,
        endedAt: iso(now()),
    });
    log(task.taskId, `${aborted ? 'aborted' : 'failed'}: ${message}`);
    if (activityStarted) {
        const usage = lastUsage;
        telemetry?.endActivity(activityId, {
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
        if (allowedPathsBaseline && requestCwd && trackedAllowedPaths.length > 0) {
            const { actualChangedPaths, actualDiffHash } = computeDirtyPathDiff(requestCwd, trackedAllowedPaths, allowedPathsBaseline);
            const hasActualChanges = actualChangedPaths.length > 0;
            const dirtyPaths = hasActualChanges ? actualChangedPaths : [];
            if (markDirty && inflightKey && hasActualChanges) {
                dirtyTargets.set(inflightKey, {
                    taskId: task.taskId,
                    dirtyPaths,
                    at: now(),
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
            !(typeof errorCode === 'string' && exports.DISPATCH_GUARD_CODES.has(errorCode));
        if (countsForCircuit)
            recordDemiurgeFailure(sessionKey);
        const shouldMarkDirty = Boolean(pathLockLease && inflightKey && (aborted || watchdogReason));
        const failurePathDetails = computeFailureDirtyDetails(shouldMarkDirty);
        if (watchdogReason) {
            const wdCode = watchdogReason;
            const wdMessage = wdCode === 'STALL_TIMEOUT'
                ? `Task stalled: no progress for ${effectiveStallTimeoutMs ?? 0}ms; aborted (STALL_TIMEOUT).`
                : `Task exceeded deadline ${effectiveDeadlineMs ?? 0}ms; aborted (DEADLINE_EXCEEDED).`;
            if (wdCode === 'STALL_TIMEOUT')
                recordDemiurgeMetric('stallAborts');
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
        !(typeof rawCodeForCircuit === 'string' && exports.DISPATCH_GUARD_CODES.has(rawCodeForCircuit))) {
        recordDemiurgeFailure(sessionKey);
    }
    const shouldMarkGenericDirty = Boolean(pathLockLease && inflightKey && (aborted || watchdogReason));
    const genericPathDetails = computeFailureDirtyDetails(shouldMarkGenericDirty);
    if (watchdogReason) {
        const wdCode = watchdogReason;
        const wdMessage = wdCode === 'STALL_TIMEOUT'
            ? `Task stalled: no progress for ${effectiveStallTimeoutMs ?? 0}ms; aborted (STALL_TIMEOUT).`
            : `Task exceeded deadline ${effectiveDeadlineMs ?? 0}ms; aborted (DEADLINE_EXCEEDED).`;
        if (wdCode === 'STALL_TIMEOUT')
            recordDemiurgeMetric('stallAborts');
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
        const isApiWriteConvergence = normalizedCode === 'API_MAX_TURNS_NO_CHANGES' || normalizedCode === 'TOOLS_UNSUPPORTED';
        throw new TaskManagerError(normalizedCode, message, {
            status: isApiWriteConvergence ? 422 : retryable ? 503 : 502,
            details: {
                ...baseDetails,
                ...extraDetails,
                ...genericPathDetails,
                ...(failedCandidate ? { failed_candidate: failedCandidate } : {}),
                tried_candidates: triedCandidatesForError,
                available_providers: availableProviders,
                failure_kind: isApiWriteConvergence ? 'api_write_convergence' : 'api/network',
                ...(upstreamStatus !== undefined ? { upstream_status: upstreamStatus } : {}),
                ...(isApiWriteConvergence
                    ? { hint: 'The API worker made zero verified file changes or lacks tool-calling support; no fallback candidate remained.' }
                    : { hint: exports.UPSTREAM_ERROR_HINT }),
            },
        });
    }
    throw new TaskManagerError(code, message, {
        ...(status !== undefined ? { status } : {}),
        details: { ...buildErrorDetails(), ...extraDetails, ...genericPathDetails },
    });
}
// Re-exported here to keep fallbackGuard free of taskMetadata runtime cycles.
function buildFailureContextUsage(usage, contextWindow) {
    return (0, taskMetadata_1.buildTaskContextUsage)(usage, contextWindow);
}
/**
 * Shared candidate loop: pre-filters candidates, dispatches each attempt to the
 * matching driver executor, and handles exhaustion/context failures. Each driver
 * executor owns its own error/fallback/dirty-guard logic.
 */
async function executeCandidateLoop(deps) {
    const { shared, candidates, target, effectiveDeadlineMs, initialNow, findDecisionProvider, getRoutingModels, getDriver, runWorkbuddyCli, runQoderTrae, runIde, runApi, } = deps;
    const { task, controller, loop, explicitSingleTarget, buildErrorDetails, contextTooLargeError, cliReady } = shared;
    const candidateWindow = shared.candidateWindow;
    // Proactive busy-channel visibility: record busy WorkBuddy CLI profiles up front
    // so multi-candidate routing logs why a busy source is avoided even when an idle
    // provider earlier in the ranked list succeeds first.
    if (!explicitSingleTarget && cliReady) {
        try {
            const busyChannels = shared.profileLock.listBusy(shared.now());
            if (busyChannels.length > 0) {
                const busyByProvider = new Map();
                for (const channel of busyChannels) {
                    if (channel.providerId)
                        busyByProvider.set(channel.providerId, channel);
                }
                for (const candidate of candidates) {
                    if ((0, qoderTraeCli_1.isQoderTraeProviderId)(candidate.provider.id))
                        continue;
                    const sourceId = shared.resolveSourceIdForProvider(candidate.provider, candidate.provider.id) ??
                        (candidate.workbuddySource
                            ? (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(candidate.workbuddySource)
                            : undefined);
                    if (!sourceId)
                        continue;
                    const busy = busyByProvider.get(sourceId) ?? busyByProvider.get(candidate.provider.id);
                    if (!busy)
                        continue;
                    const reason = `skipped: ${sourceId}:${candidate.model.id} (profile_busy_avoided, holder=${busy.holderTaskId})`;
                    shared.log(task.taskId, reason);
                    loop.skippedReasons.push(reason);
                }
            }
        }
        catch {
            /* proactive busy scan is best-effort */
        }
    }
    for (let index = 0; index < candidates.length; index += 1) {
        if (controller.signal.aborted) {
            if (loop.lastError !== undefined)
                throw loop.lastError;
            throw new cliSubagent_1.CliSubagentError('ABORTED', 'Task aborted.');
        }
        if (loop.fallbackFailuresInTask > 0 && !explicitSingleTarget) {
            if (loop.fallbackFailuresInTask >= exports.MAX_FALLBACK_FAILURES_PER_TASK) {
                shared.log(task.taskId, `fallback stopped: reached max fallback attempts (${loop.fallbackFailuresInTask})`);
                break;
            }
            if (effectiveDeadlineMs !== undefined) {
                const remainingMs = effectiveDeadlineMs - (shared.now() - initialNow);
                if (remainingMs < exports.MIN_FALLBACK_REMAINING_MS) {
                    shared.log(task.taskId, `fallback stopped: insufficient deadline budget (${Math.max(0, Math.round(remainingMs))}ms remaining)`);
                    break;
                }
            }
        }
        const candidate = candidates[index];
        if (loop.failedProvidersInTask.has(candidate.provider.id)) {
            loop.skippedReasons.push(`skipped: ${candidate.nodeKey} (provider_cooldown)`);
            continue;
        }
        const freshState = shared.store.getState();
        const freshConfigs = shared.store.getConfigs();
        const freshProvider = freshConfigs.providers.providers.find((p) => p.id === candidate.provider.id) ??
            findDecisionProvider(freshConfigs.providers.providers, candidate.provider.id) ??
            candidate.provider;
        const isQoderTraeCli = (0, qoderTraeCli_1.isQoderTraeProviderId)(freshProvider.id);
        const resolvedSourceId = isQoderTraeCli
            ? undefined
            : shared.resolveSourceIdForProvider(freshProvider, freshProvider.id) ??
                (candidate.workbuddySource ? (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(candidate.workbuddySource) : undefined) ??
                shared.resolveSourceIdForProvider(candidate.provider, candidate.provider.id);
        const candidateIsCli = !isQoderTraeCli &&
            (Boolean(resolvedSourceId) ||
                freshProvider.driver === 'cli_subagent' ||
                (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(freshProvider.id) !== null);
        const effectiveSourceId = candidateIsCli
            ? (resolvedSourceId ?? types_2.WORKBUDDY_SOURCE_CN)
            : undefined;
        const nodeKey = `${freshProvider.id}:${candidate.model.id}`;
        const modelWindow = candidateWindow(candidate);
        if (loop.contextWindowFloor !== undefined && modelWindow <= loop.contextWindowFloor) {
            const reason = `skipped: ${nodeKey} (context_window_too_small)`;
            shared.log(task.taskId, reason);
            loop.skippedReasons.push(reason);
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
            shared.log(task.taskId, reason);
            loop.skippedReasons.push(reason);
            continue;
        }
        if (!explicitSingleTarget) {
            if (candidateIsCli) {
                if (!cliReady) {
                    const reason = `skipped: ${effectiveSourceId}:${candidate.model.id} (cli_not_configured)`;
                    shared.log(task.taskId, reason);
                    loop.skippedReasons.push(reason);
                    continue;
                }
                if (effectiveSourceId && (0, costRouter_1.isWorkbuddySourceUnavailable)(freshState, effectiveSourceId)) {
                    const reason = `skipped: ${effectiveSourceId}:${candidate.model.id} (source_unavailable)`;
                    shared.log(task.taskId, reason);
                    loop.skippedReasons.push(reason);
                    continue;
                }
                const checkNow = shared.now();
                const routeModels = getRoutingModels(checkNow);
                const routeMeta = effectiveSourceId
                    ? (0, costRouter_1.findWorkbuddyRoutingModel)(candidate.model.id, routeModels, effectiveSourceId)
                    : undefined;
                if (effectiveSourceId && (0, costRouter_1.isWorkbuddyFreeQuotaExhausted)(routeMeta, checkNow)) {
                    const reason = `skipped: ${effectiveSourceId}:${candidate.model.id} (free_quota_exhausted)`;
                    shared.log(task.taskId, reason);
                    loop.skippedReasons.push(reason);
                    continue;
                }
                const checkDriver = effectiveSourceId ? getDriver(effectiveSourceId) : undefined;
                const driverCooling = checkDriver &&
                    typeof checkDriver
                        .isModelCoolingDown === 'function' &&
                    checkDriver.isModelCoolingDown(candidate.model.id, checkNow);
                if (driverCooling ||
                    (0, costRouter_1.isWorkbuddyNodeCoolingDown)(freshState, freshProvider.id, effectiveSourceId, nodeKey, checkNow)) {
                    const reason = `skipped: ${effectiveSourceId}:${candidate.model.id} (cooldown)`;
                    shared.log(task.taskId, reason);
                    loop.skippedReasons.push(reason);
                    continue;
                }
            }
        }
        const attemptCtx = {
            ...shared,
            candidates,
            candidate,
            index,
            freshProvider,
            freshState,
            nodeKey,
            ...(effectiveSourceId ? { effectiveSourceId } : {}),
        };
        let outcome;
        const lastErrorBefore = loop.lastError;
        if (candidateIsCli && effectiveSourceId && cliReady) {
            outcome = await runWorkbuddyCli(attemptCtx);
        }
        else if (isQoderTraeCli) {
            outcome = await runQoderTrae(attemptCtx);
        }
        else if (freshProvider.driver === 'ide') {
            outcome = await runIde(attemptCtx);
        }
        else {
            outcome = await runApi(attemptCtx);
        }
        if (outcome.type === 'result')
            return outcome.result;
        if (outcome.type === 'continue' &&
            index + 1 < candidates.length &&
            loop.lastError !== undefined &&
            loop.lastError !== lastErrorBefore) {
            const rawErr = loop.lastError;
            const rawCode = typeof rawErr?.code === 'string' ? rawErr.code : '';
            if (rawCode !== 'WORKBUDDY_PROFILE_BUSY' && rawCode !== 'ABORTED') {
                const rawMessage = typeof rawErr?.message === 'string' ? rawErr.message : String(loop.lastError ?? '');
                const cleaned = rawMessage.replace(/\s+/g, ' ').trim().slice(0, 300);
                const failureKind = (typeof rawErr?.errorCategory === 'string' && rawErr.errorCategory) ||
                    rawCode ||
                    'error';
                const attempt = {
                    provider: effectiveSourceId ?? freshProvider.id,
                    model: candidate.model.id,
                    ...(cleaned ? { error: cleaned } : {}),
                    failureKind,
                    at: iso(shared.now()),
                };
                const nextFailedAttempts = [...(loop.failedAttempts ?? []), attempt].slice(-20);
                loop.failedAttempts = nextFailedAttempts;
                shared.patchTask(task.taskId, { failedAttempts: nextFailedAttempts });
            }
        }
    }
    if (loop.lastError !== undefined) {
        if (loop.contextFailure && classifyFallbackError(loop.lastError).kind === 'context') {
            throw contextTooLargeError(loop.contextFailure);
        }
        throw loop.lastError;
    }
    const detail = loop.skippedReasons.length ? ` (${loop.skippedReasons.join('; ')})` : '';
    throw new TaskManagerError('NO_CANDIDATES', `No eligible provider for target "${target}".${detail}`, { status: 422, details: buildErrorDetails({ target }) });
}
function finalizeRunSuccess(params) {
    const { result, store, telemetry, analytics, onDeepseekUsage, failureStreaks, patchTask, now, task, loop, activityId, } = params;
    const usage = loop.lastUsage ?? { input: 0, output: 0 };
    const currentTask = store.getState().tasks.find((t) => t.taskId === task.taskId);
    const contextUsage = (0, taskMetadata_1.buildTaskContextUsage)(usage, loop.chosenContextWindow);
    const thinkingBounded = loop.lastThinking
        ? (0, taskMetadata_1.redactAndBoundTaskText)(loop.lastThinking, taskMetadata_1.TASK_THINKING_MAX_CHARS).text
        : '';
    patchTask(task.taskId, {
        messages: (0, taskMetadata_1.appendTaskMessage)(currentTask?.messages, 'assistant', result.text, iso(now())),
        ...(thinkingBounded
            ? { thinking: thinkingBounded, thinkingUnavailableReason: undefined }
            : { thinkingUnavailableReason: taskMetadata_1.THINKING_UNAVAILABLE_REASON }),
        ...(contextUsage ? { contextUsage } : {}),
    });
    const cacheHit = typeof usage.cached === 'number' ? usage.cached : undefined;
    const cacheMiss = cacheHit !== undefined ? Math.max(0, usage.input - cacheHit) : undefined;
    const totalTokens = usage.input + usage.output;
    const endedAt = now();
    const startedAt = Date.parse(task.startedAt);
    const elapsedSec = Number.isFinite(startedAt) ? (endedAt - startedAt) / 1000 : 0;
    const tokensPerSec = elapsedSec > 0 && usage.output > 0 ? usage.output / elapsedSec : undefined;
    telemetry?.endActivity(activityId, {
        status: 'completed',
        inputTokens: usage.input,
        outputTokens: usage.output,
        ...(cacheHit !== undefined ? { cacheHitTokens: cacheHit } : {}),
        ...(cacheMiss !== undefined ? { cacheMissTokens: cacheMiss } : {}),
        totalTokens,
    });
    if (loop.chosenProviderId) {
        if (loop.chosenModelId) {
            failureStreaks.delete(`${loop.chosenProviderId}:${loop.chosenModelId}`);
        }
        failureStreaks.delete(`${loop.chosenProviderId}:*`);
        store.markProviderAvailable(loop.chosenProviderId);
        analytics?.record({
            providerId: loop.chosenProviderId,
            timestamp: endedAt,
            ...(cacheHit !== undefined ? { inputCacheHit: cacheHit } : {}),
            ...(cacheMiss !== undefined ? { inputCacheMiss: cacheMiss } : {}),
            inputTokens: usage.input,
            outputTokens: usage.output,
            requests: 1,
            ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
            ...(loop.lastCostUsd !== undefined ? { costUsd: loop.lastCostUsd } : {}),
            ...(loop.lastCostCny !== undefined ? { costCny: loop.lastCostCny } : {}),
            ...(loop.lastCreditsSpent !== undefined ? { creditsSpent: loop.lastCreditsSpent } : {}),
        });
        if (loop.chosenProviderId === 'deepseek') {
            try {
                onDeepseekUsage?.({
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
}
// ───────────────────────────── Task query / messaging helpers ─────────────────────────────
function resolveResumeTargetForTask(store, task) {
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
        const configs = store.getConfigs();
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
const CHANGED_FILE_LIMIT = 16;
const CHANGED_DIFF_CHAR_BUDGET = 48000;
const CHANGED_DIFF_SLICE = 12000;
/** Pull `changedPaths` out of the `<subagent_report>` trailer of the last assistant message. */
function extractReportChangedPaths(task) {
    const messages = Array.isArray(task.messages) ? task.messages : [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        const entry = messages[i];
        if (!entry || entry.role !== 'assistant')
            continue;
        const text = typeof entry.content === 'string'
            ? entry.content
            : typeof entry.text === 'string'
                ? entry.text
                : '';
        if (!text)
            continue;
        const open = text.lastIndexOf('<subagent_report>');
        const close = open >= 0 ? text.indexOf('</subagent_report>', open) : -1;
        if (open < 0 || close < 0)
            return [];
        try {
            const parsed = JSON.parse(text.slice(open + '<subagent_report>'.length, close).trim());
            if (!Array.isArray(parsed.changedPaths))
                return [];
            return parsed.changedPaths
                .filter((p) => typeof p === 'string' && p.trim().length > 0)
                .map((p) => p.trim());
        }
        catch {
            return [];
        }
    }
    return [];
}
/**
 * Bounded per-file change summary for a task's git worktree.
 *
 * Best-effort only: returns an already-populated `task.changedFiles`, or `[]`
 * whenever the task is not a cwd-scoped `delegate_heavy_subagent` run or git
 * cannot be invoked. Numeric stats come from `git diff --numstat` (narrowed to
 * the report's `changedPaths` when the worker reported any), and each file gets
 * a capped diff snippet while a shared character budget lasts.
 */
function collectTaskChangedFiles(task) {
    if (Array.isArray(task.changedFiles) && task.changedFiles.length > 0) {
        return task.changedFiles;
    }
    const cwd = task.cwd;
    if (!cwd || task.tool !== 'delegate_heavy_subagent')
        return [];
    const reportPaths = extractReportChangedPaths(task);
    let numstat = '';
    try {
        numstat = (0, node_child_process_1.execFileSync)('git', ['diff', '--numstat', ...(reportPaths.length ? ['--', ...reportPaths] : [])], { cwd, timeout: 1200, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    }
    catch {
        return [];
    }
    const files = [];
    let totalDiffChars = 0;
    for (const line of String(numstat).split('\n')) {
        if (files.length >= CHANGED_FILE_LIMIT)
            break;
        const parts = line.trim().split('\t');
        if (parts.length < 3)
            continue;
        const filePath = parts.slice(2).join('\t').trim();
        if (!filePath)
            continue;
        const entry = {
            path: filePath,
            insertions: Number.parseInt(parts[0], 10) || 0,
            deletions: Number.parseInt(parts[1], 10) || 0,
        };
        if (totalDiffChars < CHANGED_DIFF_CHAR_BUDGET) {
            try {
                const diff = (0, node_child_process_1.execFileSync)('git', ['diff', '--', filePath], {
                    cwd,
                    timeout: 800,
                    encoding: 'utf8',
                    stdio: ['ignore', 'pipe', 'ignore'],
                });
                const sliced = String(diff).slice(0, CHANGED_DIFF_SLICE);
                if (sliced) {
                    entry.diff = sliced;
                    totalDiffChars += sliced.length;
                }
            }
            catch {
                /* per-file diff is best-effort */
            }
        }
        files.push(entry);
    }
    return files;
}
function buildTaskDetailView(params) {
    const { store, taskId, now, isActive } = params;
    const raw = store.getState().tasks.find((t) => t.taskId === taskId);
    if (!raw)
        return undefined;
    const task = (0, taskMetadata_1.sanitizeTaskForStorage)(raw, { nowIso: iso(now()) });
    const active = task.status === 'queued' || task.status === 'running' || isActive(task.taskId);
    const resume = resolveResumeTargetForTask(store, task);
    const canMessage = !active && resume.ok;
    const changedFiles = collectTaskChangedFiles(task);
    if (changedFiles.length > 0)
        task.changedFiles = changedFiles;
    const thinkingReason = task.thinking
        ? ''
        : task.thinkingUnavailableReason || taskMetadata_1.THINKING_UNAVAILABLE_REASON;
    return {
        task,
        ...(changedFiles.length > 0 ? { changedFiles } : {}),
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
async function sendTaskMessageImpl(params) {
    const { store, taskId, rawMessage, options = {}, now, isActive, patchTask, runTask, getDetail } = params;
    const task = store.getState().tasks.find((t) => t.taskId === taskId);
    if (!task) {
        return { ok: false, httpStatus: 404, taskId, code: 'task_not_found', error: 'Task not found.' };
    }
    const message = typeof rawMessage === 'string' ? rawMessage.trim() : '';
    if (!message) {
        return { ok: false, httpStatus: 400, taskId, code: 'task_message_empty', error: 'Message content cannot be empty.' };
    }
    if (isActive(taskId) || task.status === 'queued' || task.status === 'running') {
        return {
            ok: false,
            httpStatus: 409,
            taskId,
            code: 'task_busy',
            error: 'Task is running and this provider does not support live intervention. Stop the task first.',
        };
    }
    const resume = resolveResumeTargetForTask(store, task);
    if (!resume.ok) {
        return {
            ok: false,
            httpStatus: 422,
            taskId,
            code: 'task_message_unsupported',
            error: 'reason' in resume ? resume.reason : 'This task does not support follow-up messages.',
        };
    }
    const nowIso = iso(now());
    const { endedAt: _endedAt, error: _error, thinking: _thinking, ...rest } = task;
    const reserved = {
        ...rest,
        status: 'queued',
        updatedAt: nowIso,
        title: (0, taskMetadata_1.deriveTaskTitle)({ explicitTitle: task.title, prompt: task.prompt, isFollowUp: true }),
        messages: (0, taskMetadata_1.appendTaskMessage)(task.messages, 'user', message, nowIso),
        thinkingUnavailableReason: taskMetadata_1.THINKING_UNAVAILABLE_REASON,
    };
    store.upsertTask(reserved);
    const runPromise = runTask(task.tool, {
        prompt: message,
        session_id: resume.sessionId,
        ...(task.provider ? { engine: task.provider } : {}),
        ...(task.model ? { workbuddy_model: task.model } : {}),
        ...(task.cwd ? { cwd: task.cwd } : {}),
        ...(task.tier ? { tier: task.tier } : {}),
        resumeTaskId: taskId,
    });
    runPromise.catch((error) => {
        const latest = store.getState().tasks.find((t) => t.taskId === taskId);
        if (latest && (latest.status === 'queued' || latest.status === 'running') && !isActive(taskId)) {
            const err = error instanceof Error ? error.message : String(error);
            patchTask(taskId, {
                status: 'failed',
                error: err,
                thinkingUnavailableReason: taskMetadata_1.THINKING_UNAVAILABLE_REASON,
                endedAt: iso(now()),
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
    const detail = getDetail(taskId);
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
// ───────────────────────────── Provider resolution helpers ─────────────────────────────
function resolveSourceIdForProvider(provider, providerId) {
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
function findDecisionProvider(providers, providerId) {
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
// ───────────────────────────── Managed CLI routing helpers ─────────────────────────────
/**
 * Managed CLI accounts (Qoder/Trae) live in ProviderAccountStore, which the state
 * store may not know about yet. Treat providers with configured accounts as visible
 * when the CLI bridge is ready so explicit locks and account-isolated concurrency
 * can route to them.
 */
function augmentVisibleProviderIdsWithManagedCliAccounts(params) {
    const { visibleProviderIds, providers, providerAccounts, cliReady } = params;
    if (!cliReady || !providerAccounts)
        return visibleProviderIds;
    try {
        const managedAccounts = providerAccounts.listAccounts();
        for (const provider of providers) {
            if (!(0, qoderTraeCli_1.isQoderTraeProviderId)(provider.id))
                continue;
            if (visibleProviderIds.has(provider.id))
                continue;
            const pid = provider.id;
            const hasRealLogin = managedAccounts.some((account) => {
                if (account.providerId !== provider.id)
                    return false;
                try {
                    return providerAccounts.resolveAccountCliEnv(pid, account.accountKey).hasProfileAuth === true;
                }
                catch {
                    return false;
                }
            });
            if (hasRealLogin) {
                visibleProviderIds.add(provider.id);
            }
        }
    }
    catch {
        /* account store is best-effort for visibility */
    }
    return visibleProviderIds;
}
/**
 * Multi-account Qoder/Trae providers isolate concurrent sessions per CLI account
 * (enforced by acquireIdleCliAccountSlot). Do not let a running task on one account
 * make the whole provider look busy to the routing plan.
 */
function buildMultiAccountCliPlanState(initialState, providers, providerAccounts) {
    if (!providerAccounts)
        return initialState;
    const multiAccountCliProviders = new Set();
    try {
        const managedAccounts = providerAccounts.listAccounts();
        for (const provider of providers) {
            if (!(0, qoderTraeCli_1.isQoderTraeProviderId)(provider.id))
                continue;
            const pid = provider.id;
            let authAccounts = 0;
            for (const account of managedAccounts) {
                if (account.providerId !== provider.id)
                    continue;
                try {
                    if (providerAccounts.resolveAccountCliEnv(pid, account.accountKey).hasProfileAuth) {
                        authAccounts += 1;
                    }
                }
                catch {
                    /* ignore individual account resolution errors */
                }
            }
            if (authAccounts >= 2)
                multiAccountCliProviders.add(provider.id);
        }
    }
    catch {
        /* best-effort multi-account detection */
    }
    if (multiAccountCliProviders.size === 0 || !Array.isArray(initialState.tasks)) {
        return initialState;
    }
    return {
        ...initialState,
        tasks: initialState.tasks.filter((t) => !(t &&
            (t.status === 'running' || t.status === 'queued') &&
            multiAccountCliProviders.has(t.provider || ''))),
    };
}
//# sourceMappingURL=fallbackGuard.js.map