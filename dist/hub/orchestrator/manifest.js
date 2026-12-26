"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAX_DIGEST_TOKENS = exports.MAX_WAIT_RESULT_CHARS = exports.MAX_FAILURE_MESSAGE_CHARS = exports.MAX_MANIFEST_BYTES = exports.MAX_MANIFEST_CHANGED_PATHS = exports.MAX_MANIFEST_SUMMARY_CHARS = void 0;
exports.isDagTaskStatus = isDagTaskStatus;
exports.charLength = charLength;
exports.truncateManifestChars = truncateManifestChars;
exports.jsonByteLength = jsonByteLength;
exports.enforceManifestQuantities = enforceManifestQuantities;
exports.normalizeTaskManifest = normalizeTaskManifest;
exports.assertManifestValid = assertManifestValid;
exports.checkManifestAgainstTask = checkManifestAgainstTask;
exports.packManifestDigest = packManifestDigest;
exports.buildRunWaitResult = buildRunWaitResult;
/**
 * Plan A Step 1 — TaskManifest validation, redaction, truncation and
 * main-agent summary packing (<=10,000 chars RunWaitResult, <=2500 token digest).
 */
const types_1 = require("./types");
const contractV1_1 = require("../contractV1");
const contextCompactor_1 = require("../contextCompactor");
exports.MAX_MANIFEST_SUMMARY_CHARS = 300;
exports.MAX_MANIFEST_CHANGED_PATHS = 20;
exports.MAX_MANIFEST_BYTES = 1024;
exports.MAX_FAILURE_MESSAGE_CHARS = 200;
exports.MAX_WAIT_RESULT_CHARS = 10000;
exports.MAX_DIGEST_TOKENS = 2500;
const VALID_STATUSES = [
    'PENDING',
    'READY',
    'RUNNING',
    'DONE',
    'FAILED_LOGIC',
    'ESCALATED',
    'CANCELED',
    'SKIPPED',
];
function isDagTaskStatus(value) {
    return typeof value === 'string' && VALID_STATUSES.includes(value);
}
function charLength(text) {
    return Array.from(text).length;
}
function truncateManifestChars(text, maxChars) {
    if (typeof text !== 'string')
        return '';
    const limit = Math.max(0, Math.floor(maxChars));
    if (limit === 0)
        return '';
    const chars = Array.from(text);
    if (chars.length <= limit)
        return text;
    if (limit === 1)
        return '…';
    return `${chars.slice(0, limit - 1).join('')}…`;
}
function jsonByteLength(value) {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
}
function sanitizeSummary(raw, maxChars = exports.MAX_MANIFEST_SUMMARY_CHARS) {
    const text = typeof raw === 'string' ? raw : '';
    const clean = (0, contractV1_1.sanitizeContractText)(text).trim();
    return truncateManifestChars(clean, maxChars);
}
function sanitizeFailure(raw, status) {
    if (!raw || typeof raw !== 'object') {
        if (status !== 'DONE') {
            return { code: status || 'FAILED', class: 'task_fault', message: '' };
        }
        return undefined;
    }
    const obj = raw;
    const rawClass = obj.class ?? obj.faultClass;
    const cls = rawClass === 'worker_fault' ? 'worker_fault' : 'task_fault';
    const codeRaw = typeof obj.code === 'string' && obj.code.trim() ? obj.code.trim() : status !== 'DONE' ? status : 'FAILED';
    const code = (0, contractV1_1.sanitizeContractText)(codeRaw).slice(0, 64) || 'FAILED';
    const message = truncateManifestChars((0, contractV1_1.sanitizeContractText)(typeof obj.message === 'string' ? obj.message : '').trim(), exports.MAX_FAILURE_MESSAGE_CHARS);
    return { code, class: cls, message };
}
function sanitizeChangedPaths(raw) {
    if (!Array.isArray(raw))
        return [];
    const out = [];
    const seen = new Set();
    for (const entry of raw) {
        if (typeof entry !== 'string')
            continue;
        const cleaned = (0, contractV1_1.normalizeRelativePath)(entry.trim().replace(/\\/g, '/')).slice(0, 400);
        if (!cleaned || seen.has(cleaned))
            continue;
        seen.add(cleaned);
        out.push(cleaned);
        if (out.length >= exports.MAX_MANIFEST_CHANGED_PATHS)
            break;
    }
    return out;
}
function nonNegativeNumber(value, fallback = 0) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0)
        return value;
    return fallback;
}
function positiveInteger(value, fallback = 1) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 1)
        return Math.floor(value);
    return fallback;
}
/** Shrink summary / failure / paths until serialized manifest fits 1024 bytes. */
function enforceManifestQuantities(manifest) {
    const next = {
        taskId: manifest.taskId,
        status: manifest.status,
        ...(manifest.outputUri ? { outputUri: manifest.outputUri } : {}),
        ...(manifest.diffHash ? { diffHash: manifest.diffHash } : {}),
        summary: truncateManifestChars(manifest.summary ?? '', exports.MAX_MANIFEST_SUMMARY_CHARS),
        changedPaths: sanitizeChangedPaths(manifest.changedPaths).slice(0, exports.MAX_MANIFEST_CHANGED_PATHS),
        metrics: {
            tokensUsed: nonNegativeNumber(manifest.metrics?.tokensUsed, 0),
            workerId: String(manifest.metrics?.workerId ?? '').slice(0, 120),
            durationMs: Math.round(nonNegativeNumber(manifest.metrics?.durationMs, 0)),
            attempts: positiveInteger(manifest.metrics?.attempts, 1),
        },
        ...(manifest.failure
            ? {
                failure: {
                    code: (0, contractV1_1.sanitizeContractText)(String(manifest.failure.code ?? 'FAILED')).slice(0, 64) || 'FAILED',
                    class: manifest.failure.class === 'worker_fault' ? 'worker_fault' : 'task_fault',
                    message: truncateManifestChars((0, contractV1_1.sanitizeContractText)(String(manifest.failure.message ?? '')).trim(), exports.MAX_FAILURE_MESSAGE_CHARS),
                },
            }
            : {}),
    };
    // Shrink fields iteratively; never drop required identity/status/metrics.
    for (let i = 0; i < 32 && jsonByteLength(next) > exports.MAX_MANIFEST_BYTES; i += 1) {
        if (next.failure && next.failure.message.length > 0) {
            next.failure.message = truncateManifestChars(next.failure.message, Math.floor(charLength(next.failure.message) / 2));
            continue;
        }
        if (next.summary.length > 0) {
            next.summary = truncateManifestChars(next.summary, Math.floor(charLength(next.summary) / 2));
            continue;
        }
        if (next.changedPaths.length > 1) {
            next.changedPaths = next.changedPaths.slice(0, Math.ceil(next.changedPaths.length / 2));
            continue;
        }
        if (next.outputUri && next.outputUri.length > 24) {
            next.outputUri = next.outputUri.slice(0, Math.floor(next.outputUri.length / 2));
            continue;
        }
        if (next.diffHash && next.diffHash.length > 16) {
            next.diffHash = next.diffHash.slice(0, 16);
            continue;
        }
        if (next.outputUri) {
            delete next.outputUri;
            continue;
        }
        if (next.diffHash) {
            delete next.diffHash;
            continue;
        }
        if (next.changedPaths.length > 0) {
            next.changedPaths = [];
            continue;
        }
        if (next.failure) {
            delete next.failure;
            continue;
        }
        break;
    }
    return next;
}
/**
 * Lenient normalization of a manifest returned by an executor, with redaction
 * and hard 1024-byte / 300-char summary / 20-path limits enforced.
 */
function normalizeTaskManifest(raw, defaults = {}) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new types_1.OrchestratorValidationError(types_1.ORCH_MANIFEST_INVALID, 'Task manifest must be an object');
    }
    const obj = raw;
    const rawTaskId = typeof obj.taskId === 'string' && obj.taskId.trim() !== '' ? obj.taskId.trim() : undefined;
    if (defaults.taskId && rawTaskId && rawTaskId !== defaults.taskId) {
        throw new types_1.OrchestratorValidationError(types_1.ORCH_MANIFEST_INVALID, `Manifest taskId mismatch: expected ${defaults.taskId}, got ${rawTaskId}`, { expected: defaults.taskId, got: rawTaskId });
    }
    const taskId = rawTaskId ?? defaults.taskId;
    if (!taskId) {
        throw new types_1.OrchestratorValidationError(types_1.ORCH_MANIFEST_INVALID, 'Manifest taskId is required');
    }
    const rawStatus = obj.status === undefined ? 'DONE' : obj.status;
    if (!isDagTaskStatus(rawStatus)) {
        throw new types_1.OrchestratorValidationError(types_1.ORCH_MANIFEST_INVALID, `Manifest status is invalid: ${String(rawStatus)}`, { taskId });
    }
    const status = rawStatus;
    const rawMetrics = obj.metrics && typeof obj.metrics === 'object' && !Array.isArray(obj.metrics)
        ? obj.metrics
        : {};
    const metrics = {
        tokensUsed: nonNegativeNumber(rawMetrics.tokensUsed, nonNegativeNumber(obj.tokensUsed, 0)),
        workerId: typeof rawMetrics.workerId === 'string' && rawMetrics.workerId
            ? rawMetrics.workerId
            : defaults.workerId ?? '',
        durationMs: nonNegativeNumber(rawMetrics.durationMs, defaults.durationMs ?? 0),
        attempts: positiveInteger(rawMetrics.attempts, defaults.attempts ?? 1),
    };
    const outputUri = typeof obj.outputUri === 'string' && obj.outputUri.trim() !== ''
        ? (0, contractV1_1.sanitizeContractText)(obj.outputUri.trim()).slice(0, 500)
        : undefined;
    const diffHash = typeof obj.diffHash === 'string' && obj.diffHash.trim() !== ''
        ? (0, contractV1_1.sanitizeContractText)(obj.diffHash.trim()).slice(0, 128)
        : undefined;
    const manifest = {
        taskId,
        status,
        ...(outputUri ? { outputUri } : {}),
        ...(diffHash ? { diffHash } : {}),
        summary: sanitizeSummary(obj.summary),
        changedPaths: sanitizeChangedPaths(obj.changedPaths),
        metrics,
        ...(sanitizeFailure(obj.failure, status)
            ? { failure: sanitizeFailure(obj.failure, status) }
            : {}),
    };
    return enforceManifestQuantities(manifest);
}
/** Strict validation for persisted/external manifests; throws ORCH_MANIFEST_INVALID. */
function assertManifestValid(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new types_1.OrchestratorValidationError(types_1.ORCH_MANIFEST_INVALID, 'Task manifest must be an object');
    }
    const m = raw;
    if (typeof m.taskId !== 'string' || !m.taskId) {
        throw new types_1.OrchestratorValidationError(types_1.ORCH_MANIFEST_INVALID, 'Manifest taskId is required');
    }
    if (!isDagTaskStatus(m.status)) {
        throw new types_1.OrchestratorValidationError(types_1.ORCH_MANIFEST_INVALID, `Invalid manifest status: ${String(m.status)}`);
    }
    if (typeof m.summary !== 'string' || charLength(m.summary) > exports.MAX_MANIFEST_SUMMARY_CHARS) {
        throw new types_1.OrchestratorValidationError(types_1.ORCH_MANIFEST_INVALID, `Manifest summary exceeds ${exports.MAX_MANIFEST_SUMMARY_CHARS} chars`);
    }
    if (!Array.isArray(m.changedPaths) || m.changedPaths.length > exports.MAX_MANIFEST_CHANGED_PATHS || m.changedPaths.some((p) => typeof p !== 'string')) {
        throw new types_1.OrchestratorValidationError(types_1.ORCH_MANIFEST_INVALID, `Manifest changedPaths exceeds ${exports.MAX_MANIFEST_CHANGED_PATHS} entries`);
    }
    const metrics = m.metrics;
    if (!metrics ||
        typeof metrics !== 'object' ||
        typeof metrics.tokensUsed !== 'number' ||
        typeof metrics.workerId !== 'string' ||
        typeof metrics.durationMs !== 'number' ||
        typeof metrics.attempts !== 'number') {
        throw new types_1.OrchestratorValidationError(types_1.ORCH_MANIFEST_INVALID, 'Manifest metrics are invalid');
    }
    if (jsonByteLength(raw) > exports.MAX_MANIFEST_BYTES) {
        throw new types_1.OrchestratorValidationError(types_1.ORCH_MANIFEST_INVALID, `Manifest exceeds ${exports.MAX_MANIFEST_BYTES} bytes`);
    }
}
/**
 * Validate changedPaths against task writeDomain / allowedPaths. Returns a
 * violation when the executor claims changes outside its write scope.
 */
function checkManifestAgainstTask(manifest, task) {
    if (!manifest.changedPaths || manifest.changedPaths.length === 0)
        return null;
    for (const changed of manifest.changedPaths) {
        if (!(0, contractV1_1.isPathWithinWriteDomain)(changed, task.writeDomain)) {
            return {
                code: 'CONTRACT_VIOLATION',
                message: `changed path escapes writeDomain: ${changed}`,
            };
        }
        if (task.allowedPaths.length > 0 && !(0, contractV1_1.isChangedPathAllowed)(changed, task.writeDomain, task.allowedPaths)) {
            return {
                code: 'CONTRACT_VIOLATION',
                message: `changed path is outside allowedPaths: ${changed}`,
            };
        }
        if (task.allowedPaths.length === 0) {
            return {
                code: 'CONTRACT_VIOLATION',
                message: `read-only task reported workspace changes: ${changed}`,
            };
        }
    }
    return null;
}
/** Build a <=maxTokens compact digest of manifests for the main agent. */
function packManifestDigest(manifests, maxTokens = exports.MAX_DIGEST_TOKENS) {
    const budget = Math.max(32, Math.floor(maxTokens));
    const lines = manifests.map((m) => `[${m.status}] ${m.taskId}: ${m.summary}${m.changedPaths.length ? ` (paths: ${m.changedPaths.join(', ')})` : ''}`);
    let text = lines.join('\n');
    if ((0, contextCompactor_1.estimateTokens)(text) <= budget)
        return text;
    // Shrink summaries proportionally until within token budget.
    const working = manifests.map((m) => ({
        taskId: m.taskId,
        status: m.status,
        summary: m.summary,
        changedPaths: [...m.changedPaths],
    }));
    for (let round = 0; round < 40 && (0, contextCompactor_1.estimateTokens)(text) > budget; round += 1) {
        let changed = false;
        for (const item of working) {
            if (item.summary.length > 0) {
                item.summary = truncateManifestChars(item.summary, Math.floor(charLength(item.summary) / 2));
                changed = true;
            }
            else if (item.changedPaths.length > 1) {
                item.changedPaths = item.changedPaths.slice(0, Math.ceil(item.changedPaths.length / 2));
                changed = true;
            }
        }
        if (!changed)
            break;
        text = working
            .map((item) => `[${item.status}] ${item.taskId}: ${item.summary}${item.changedPaths.length ? ` (paths: ${item.changedPaths.join(', ')})` : ''}`)
            .join('\n');
    }
    if ((0, contextCompactor_1.estimateTokens)(text) > budget) {
        // Final hard truncation by chars (token estimate is bytes/3.2).
        let lo = 0;
        let hi = text.length;
        while (lo < hi) {
            const mid = Math.floor((lo + hi + 1) / 2);
            if ((0, contextCompactor_1.estimateTokens)(text.slice(0, mid) + '…') <= budget)
                lo = mid;
            else
                hi = mid - 1;
        }
        text = text.slice(0, lo) + '…';
    }
    return text;
}
/** The end of a failed verification's output, where test runners summarise. */
const MAX_WAIT_VERIFY_OUTPUT_CHARS = 1500;
function compactManifestForBudget(m, summaryLimit, pathsLimit) {
    const compact = {
        taskId: m.taskId,
        status: m.status,
        ...(m.outputUri ? { outputUri: m.outputUri } : {}),
        ...(m.diffHash ? { diffHash: m.diffHash } : {}),
        summary: truncateManifestChars(m.summary, summaryLimit),
        changedPaths: m.changedPaths.slice(0, pathsLimit),
        metrics: {
            tokensUsed: m.metrics.tokensUsed,
            workerId: m.metrics.workerId,
            durationMs: m.metrics.durationMs,
            attempts: m.metrics.attempts,
        },
        ...(m.failure
            ? {
                failure: {
                    code: m.failure.code,
                    class: m.failure.class,
                    message: truncateManifestChars(m.failure.message, Math.min(80, summaryLimit)),
                },
            }
            : {}),
    };
    return compact;
}
/**
 * Build a RunWaitResult whose JSON serialization stays within `maxChars`
 * (default 10,000). If even compacted manifests cannot fit, oldest tail entries
 * are dropped and `overflowUri` is populated via `overflowWriter` when present.
 */
function buildRunWaitResult(run, manifests, options = {}) {
    const maxChars = Math.max(256, Math.floor(options.maxChars ?? exports.MAX_WAIT_RESULT_CHARS));
    const stats = { ...(0, types_1.createEmptyRunStats)(run.stats?.total ?? 0), ...(run.stats ?? {}) };
    const escalations = Array.isArray(run.escalations) ? [...run.escalations] : [];
    const outcome = run.status === 'RUNNING' ? 'ALL_DONE' : run.status;
    let outputChars = MAX_WAIT_VERIFY_OUTPUT_CHARS;
    const verification = () => {
        if (!run.verification || !('output' in run.verification))
            return run.verification;
        const { output = '', ...rest } = run.verification;
        return outputChars > 0 ? { ...rest, output: output.slice(-outputChars) } : rest;
    };
    const make = (items, overflowUri) => ({
        runId: run.runId,
        outcome,
        stats,
        manifests: items,
        escalations,
        ...(run.verification ? { verification: verification() } : {}),
        ...(overflowUri ? { overflowUri } : {}),
    });
    const fits = (candidate) => {
        const probe = {
            ...candidate,
            stats: { ...candidate.stats, bytesReturnedToMain: 99999999 },
        };
        return Buffer.byteLength(JSON.stringify(probe), 'utf8') <= maxChars;
    };
    const finalize = (candidate) => {
        candidate.stats.bytesReturnedToMain = 0;
        let bytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8');
        for (let i = 0; i < 8; i += 1) {
            candidate.stats.bytesReturnedToMain = bytes;
            const next = Buffer.byteLength(JSON.stringify(candidate), 'utf8');
            if (next === bytes)
                break;
            bytes = next;
        }
        return candidate;
    };
    let items = manifests.map((m) => ({ ...m }));
    let result = make(items);
    if (fits(result))
        return finalize(result);
    // Phase 1: progressively shrink summaries/changedPaths while keeping all entries.
    let summaryLimit = 300;
    let pathsLimit = exports.MAX_MANIFEST_CHANGED_PATHS;
    for (let i = 0; i < 30 && !fits(result); i += 1) {
        summaryLimit = Math.max(0, Math.floor(summaryLimit * 0.65));
        if (summaryLimit < 16 && pathsLimit > 0)
            pathsLimit = Math.max(0, Math.floor(pathsLimit / 2));
        else if (summaryLimit < 2)
            pathsLimit = 0;
        items = manifests.map((m) => compactManifestForBudget(m, summaryLimit, pathsLimit));
        result = make(items);
    }
    // Phase 2: trim escalation messages if needed.
    if (!fits(result) && result.escalations.length > 8) {
        result = make(items);
        result.escalations = result.escalations.slice(0, Math.max(8, Math.floor(result.escalations.length / 2)));
    }
    if (!fits(result)) {
        outputChars = 0;
        const { escalations: kept } = result;
        result = { ...make(items), escalations: kept };
    }
    // Phase 3: drop tail entries and write full data to overflow if possible.
    if (!fits(result)) {
        let fullOverflowUri;
        if (options.overflowWriter) {
            const fullResult = make(manifests.map((m) => ({ ...m })));
            try {
                fullOverflowUri = options.overflowWriter(fullResult);
            }
            catch {
                fullOverflowUri = undefined;
            }
        }
        while (items.length > 0 && !fits(make(items, fullOverflowUri ?? 'overflow://truncated'))) {
            items = items.slice(0, Math.max(0, items.length - 1));
        }
        result = make(items, fullOverflowUri ?? (manifests.length > items.length ? 'overflow://truncated' : undefined));
    }
    // Final guard: still-oversized escalation lists are trimmed until the cap holds.
    while (!fits(result) && result.escalations.length > 1) {
        result = {
            ...result,
            escalations: result.escalations.slice(0, Math.max(1, Math.floor(result.escalations.length / 2))),
        };
    }
    return finalize(result);
}
//# sourceMappingURL=manifest.js.map