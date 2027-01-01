"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.sharedLoopDeadlockDetector = exports.LoopDeadlockDetector = void 0;
exports.isNonFaithfulEnvFailure = isNonFaithfulEnvFailure;
exports.computeErrorFingerprint = computeErrorFingerprint;
/**
 * Loop deadlock & faithful-cheap-execution detector for `Agy Official` escalation.
 *
 * Ensures high-end official models are NEVER triggered by transient worker/env
 * failures (429, network timeout, missing API key, out-of-scope write). Only
 * repeated failures after cheap subagents faithfully executed the main agent's
 * instructions count as a genuine loop deadlock.
 */
const node_crypto_1 = require("node:crypto");
const NON_FAITHFUL_ENV_ERROR_RE = /\b(429|502|503|504|rate[_ -]?limit|quota[_ -]?exhausted|network[_ -]?timeout|stall[_ -]?timeout|deadline[_ -]?exceeded|missing[_ -]?api[_ -]?key|auth[_ -]?error|unauthorized|provider[_ -]?cooldown|out[_ -]?of[_ -]?scope[_ -]?write|no[_ -]?changes[_ -]?written|tools[_ -]?unsupported|config[_ -]?error|econnrefused|etimedout)\b/i;
function isNonFaithfulEnvFailure(codeOrReason) {
    if (!codeOrReason)
        return false;
    return NON_FAITHFUL_ENV_ERROR_RE.test(String(codeOrReason));
}
function computeErrorFingerprint(errorText) {
    const normalized = String(errorText || '')
        .toLowerCase()
        .replace(/\b[0-9a-f]{7,64}\b/g, '<hex>')
        .replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?\b/g, '<ts>')
        .replace(/:\d+:\d+/g, ':<line>:<col>')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 1000);
    if (!normalized)
        return '';
    return (0, node_crypto_1.createHash)('sha256').update(normalized).digest('hex').slice(0, 16);
}
class LoopDeadlockDetector {
    constructor(options = {}) {
        this.recordsBySession = new Map();
        this.maxPerSession = options.maxPerSession ?? 50;
    }
    recordAttempt(input) {
        const envFailure = isNonFaithfulEnvFailure(input.errorCodeOrReason);
        const deliveredFaithfully = Boolean(input.deliveredFaithfully) && !envFailure;
        const failureClass = envFailure
            ? 'env_or_rate_limit'
            : input.verifyErrorText
                ? 'verify_failed'
                : deliveredFaithfully
                    ? 'logic_unresolved'
                    : 'env_or_rate_limit';
        const errorFingerprint = input.verifyErrorText
            ? computeErrorFingerprint(input.verifyErrorText)
            : undefined;
        const record = {
            attemptId: input.attemptId,
            sessionId: input.sessionId,
            ...(input.taskId ? { taskId: input.taskId } : {}),
            worker: input.worker,
            deliveredFaithfully,
            failureClass,
            ...(errorFingerprint ? { errorFingerprint } : {}),
            ...(input.diffHash ? { diffHash: input.diffHash } : {}),
            ...(input.summary ? { summary: input.summary.slice(0, 300) } : {}),
            timestamp: input.timestamp ?? Date.now(),
        };
        const list = this.recordsBySession.get(input.sessionId) ?? [];
        list.push(record);
        if (list.length > this.maxPerSession) {
            list.splice(0, list.length - this.maxPerSession);
        }
        this.recordsBySession.set(input.sessionId, list);
        return record;
    }
    getRecords(sessionId) {
        return [...(this.recordsBySession.get(sessionId) ?? [])];
    }
    clearSession(sessionId) {
        this.recordsBySession.delete(sessionId);
    }
    evaluate(sessionId, options = {}) {
        const minRepeated = Math.max(2, options.minRepeatedFailures ?? 2);
        const all = this.recordsBySession.get(sessionId) ?? [];
        let faithful = all.filter((r) => r.deliveredFaithfully && r.failureClass !== 'env_or_rate_limit');
        if (options.requiredAttemptIds && options.requiredAttemptIds.length > 0) {
            const wanted = new Set(options.requiredAttemptIds);
            faithful = faithful.filter((r) => wanted.has(r.attemptId));
        }
        if (faithful.length < minRepeated) {
            return {
                stuck: false,
                reasonCode: 'INSUFFICIENT_FAITHFUL_EVIDENCE',
                faithfulAttemptsCount: faithful.length,
                evidenceAttemptIds: faithful.map((r) => r.attemptId),
                detail: `Need at least ${minRepeated} faithful cheap-subagent attempts before escalating (found ${faithful.length}).`,
            };
        }
        const byFingerprint = new Map();
        for (const rec of faithful) {
            if (!rec.errorFingerprint)
                continue;
            const bucket = byFingerprint.get(rec.errorFingerprint) ?? [];
            bucket.push(rec);
            byFingerprint.set(rec.errorFingerprint, bucket);
        }
        for (const [fp, bucket] of byFingerprint.entries()) {
            if (bucket.length >= minRepeated) {
                return {
                    stuck: true,
                    reasonCode: 'LOOP_REPEATED_ERROR',
                    faithfulAttemptsCount: faithful.length,
                    repeatedErrorFingerprint: fp,
                    evidenceAttemptIds: bucket.map((r) => r.attemptId),
                    detail: `Same error fingerprint (${fp}) persisted across ${bucket.length} faithful cheap-subagent attempts.`,
                };
            }
        }
        const withDiff = faithful.filter((r) => typeof r.diffHash === 'string' && r.diffHash.length > 0);
        if (withDiff.length >= 3) {
            for (let i = 2; i < withDiff.length; i += 1) {
                const prev2 = withDiff[i - 2];
                const prev1 = withDiff[i - 1];
                const curr = withDiff[i];
                if (curr.diffHash === prev2.diffHash && curr.diffHash !== prev1.diffHash) {
                    return {
                        stuck: true,
                        reasonCode: 'LOOP_OSCILLATING_DIFF',
                        faithfulAttemptsCount: faithful.length,
                        oscillatingDiffHash: curr.diffHash,
                        evidenceAttemptIds: [prev2.attemptId, prev1.attemptId, curr.attemptId],
                        detail: `Workspace diff oscillated (A -> B -> A, hash ${curr.diffHash}) across faithful attempts.`,
                    };
                }
            }
        }
        return {
            stuck: false,
            reasonCode: 'NO_LOOP_DETECTED',
            faithfulAttemptsCount: faithful.length,
            evidenceAttemptIds: faithful.map((r) => r.attemptId),
            detail: 'Faithful attempts did not repeat the same error fingerprint or oscillate.',
        };
    }
}
exports.LoopDeadlockDetector = LoopDeadlockDetector;
exports.sharedLoopDeadlockDetector = new LoopDeadlockDetector();
//# sourceMappingURL=loopDeadlockDetector.js.map