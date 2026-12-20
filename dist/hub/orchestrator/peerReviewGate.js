"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.peerReviewTierRank = exports.PeerReviewGate = exports.MAX_REVIEW_SUMMARY_CHARS = exports.MAX_REVIEW_BLOCKERS = exports.DEFAULT_SHARED_FIX_BUDGET = void 0;
exports.parsePeerReviewerVerdict = parsePeerReviewerVerdict;
exports.mapExhaustedOutcome = mapExhaustedOutcome;
exports.selectReviewerWorker = selectReviewerWorker;
exports.createPeerReviewGate = createPeerReviewGate;
/**
 * REQ-023 — Deterministic bounded Subagent Peer Review Gate.
 *
 * Guarantees (no unbounded review loops):
 *  - Solo/disabled -> inactive.
 *  - Reviewer must be a different workerId; strategy prefers a different
 *    provider/account or higher tier; no distinct reviewer -> SKIPPED_NO_REVIEWER
 *    immediately (never waits).
 *  - Hard round cap `maxRounds` (1..2, default 1).
 *  - PASS ends review; repair with unchanged diffHash (when stopOnPassOrNoDiff)
 *    ends review; cumulative cost > maxReviewCostUsd ends review;
 *    logicFailures + reviewRejects > sharedFixBudget (default 2) ends review.
 *  - Exhaustion maps to policy.onExhausted (default `escalate`).
 *  - Reviewer output is strict JSON `{ verdict, blockers<=3, summary<=200 }`.
 */
const types_1 = require("../types");
const types_2 = require("./types");
exports.DEFAULT_SHARED_FIX_BUDGET = 2;
exports.MAX_REVIEW_BLOCKERS = 3;
exports.MAX_REVIEW_SUMMARY_CHARS = 200;
function parsePeerReviewerVerdict(raw) {
    let value = raw;
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed)
            return { ok: false, error: 'Reviewer verdict is empty' };
        try {
            value = JSON.parse(trimmed);
        }
        catch {
            return { ok: false, error: 'Reviewer verdict is not valid JSON' };
        }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { ok: false, error: 'Reviewer verdict must be a JSON object' };
    }
    const obj = value;
    const verdictRaw = typeof obj.verdict === 'string' ? obj.verdict.trim().toUpperCase() : '';
    if (verdictRaw !== 'PASS' && verdictRaw !== 'REJECT') {
        return { ok: false, error: 'Reviewer verdict must be PASS or REJECT' };
    }
    const blockers = [];
    if (Array.isArray(obj.blockers)) {
        for (const b of obj.blockers) {
            if (typeof b !== 'string')
                continue;
            const clean = b.trim();
            if (!clean)
                continue;
            blockers.push(clean.length > 160 ? clean.slice(0, 160) : clean);
            if (blockers.length >= exports.MAX_REVIEW_BLOCKERS)
                break;
        }
    }
    else if (typeof obj.blockers === 'string' && obj.blockers.trim()) {
        blockers.push(obj.blockers.trim().slice(0, 160));
    }
    const summaryRaw = typeof obj.summary === 'string' ? obj.summary.trim() : '';
    const summary = summaryRaw.length > exports.MAX_REVIEW_SUMMARY_CHARS
        ? summaryRaw.slice(0, exports.MAX_REVIEW_SUMMARY_CHARS)
        : summaryRaw;
    const costNum = typeof obj.costUsd === 'number' && Number.isFinite(obj.costUsd) ? obj.costUsd : 0;
    return {
        ok: true,
        verdict: verdictRaw,
        blockers,
        summary,
        costUsd: Math.max(0, costNum),
    };
}
function mapExhaustedOutcome(onExhausted) {
    switch (onExhausted) {
        case 'accept_with_warn':
            return 'EXHAUSTED_ACCEPT_WARN';
        case 'fail':
            return 'EXHAUSTED_FAIL';
        case 'escalate':
        default:
            return 'EXHAUSTED_ESCALATE';
    }
}
function isDifferentSource(worker, executor) {
    if (worker.providerId && executor.providerId && worker.providerId !== executor.providerId)
        return true;
    if (worker.accountKey && executor.accountKey && worker.accountKey !== executor.accountKey)
        return true;
    return false;
}
/**
 * Pick a reviewer strictly different from executor.workerId. Strategy controls
 * preference ordering only; any distinct worker is acceptable when preferred
 * pools are empty. Returns null when no distinct worker exists.
 */
function selectReviewerWorker(candidates, executor, strategy = 'different_provider') {
    const distinct = (candidates ?? []).filter((c) => c && c.workerId && c.workerId !== executor.workerId);
    if (distinct.length === 0)
        return null;
    const executorRank = executor.tier ? (0, types_2.workerTierRank)(executor.tier) : 0;
    const scored = distinct.map((worker) => {
        const differentSource = isDifferentSource(worker, executor) ? 0 : 1;
        const hasProviderInfo = Boolean(worker.providerId && executor.providerId);
        const differentProvider = hasProviderInfo
            ? worker.providerId !== executor.providerId
                ? 0
                : 1
            : differentSource;
        const wRank = worker.tier ? (0, types_2.workerTierRank)(worker.tier) : 0;
        let p1 = 0;
        let p2 = 0;
        if (strategy === 'different_provider') {
            p1 = differentProvider;
            p2 = -wRank;
        }
        else if (strategy === 'higher_tier') {
            p1 = -wRank;
            p2 = differentProvider;
        }
        else {
            p1 = 0;
            p2 = 0;
        }
        return { worker, p1, p2, id: worker.workerId };
    });
    scored.sort((a, b) => a.p1 - b.p1 || a.p2 - b.p2 || a.id.localeCompare(b.id));
    return scored[0].worker;
}
class PeerReviewGate {
    constructor(policyInput, options = {}) {
        this.rounds = 0;
        this.rejects = 0;
        this.costUsd = 0;
        this.blockers = [];
        this.passed = false;
        this.reviewersTried = [];
        this.policy = (0, types_1.normalizePeerReviewPolicy)(policyInput ?? (0, types_1.createDefaultPeerReviewPolicy)());
        this.architectureMode =
            typeof options.architectureMode === 'string' ? options.architectureMode.trim().toLowerCase() : null;
        this.sharedFixBudget = Math.max(0, Math.floor(typeof options.sharedFixBudget === 'number' && Number.isFinite(options.sharedFixBudget)
            ? options.sharedFixBudget
            : exports.DEFAULT_SHARED_FIX_BUDGET));
        const init = options.initial;
        if (init) {
            this.rounds = Math.max(0, Math.floor(init.rounds ?? 0));
            this.rejects = Math.max(0, Math.floor(init.rejects ?? 0));
            this.costUsd = Math.max(0, Number(init.costUsd ?? 0) || 0);
            if (typeof init.lastRejectedDiffHash === 'string')
                this.lastRejectedDiffHash = init.lastRejectedDiffHash;
            if (init.lastVerdict === 'PASS' || init.lastVerdict === 'REJECT')
                this.lastVerdict = init.lastVerdict;
            this.blockers = Array.isArray(init.blockers) ? [...init.blockers].slice(0, exports.MAX_REVIEW_BLOCKERS) : [];
            if (typeof init.summary === 'string')
                this.summary = init.summary;
            this.passed = Boolean(init.passed);
            this.reviewersTried = Array.isArray(init.reviewersTried) ? [...init.reviewersTried] : [];
        }
    }
    /** Returns why the gate is inactive, or null when active. */
    disabledReason() {
        if (this.architectureMode === 'solo')
            return 'SOLO_DISABLED';
        if (!this.policy.enabled)
            return 'DISABLED';
        return null;
    }
    isActive() {
        return this.disabledReason() === null;
    }
    skipDecision(reason) {
        if (reason === 'SOLO_DISABLED') {
            return { action: 'skip', outcome: 'SKIPPED_SOLO', reason };
        }
        if (reason === 'SKIPPED_NO_REVIEWER') {
            return { action: 'skip', outcome: 'SKIPPED_NO_REVIEWER', reason };
        }
        return { action: 'skip', outcome: 'SKIPPED_DISABLED', reason };
    }
    exhaustedDecision(reason, message) {
        return {
            action: 'stop',
            outcome: mapExhaustedOutcome(this.policy.onExhausted),
            reason,
            ...(message ? { message } : {}),
        };
    }
    /**
     * Decide whether to launch another review round BEFORE calling the reviewer.
     * Enforces maxRounds, cost cap, shared fix budget, no-diff spin guard and PASS.
     */
    beginReviewCycle(input) {
        const disabled = this.disabledReason();
        if (disabled)
            return this.skipDecision(disabled);
        if (this.lastVerdict === 'PASS' || this.passed) {
            return { action: 'stop', outcome: 'PASS', reason: 'PASS' };
        }
        if (input.logicFailures + this.rejects > this.sharedFixBudget) {
            return this.exhaustedDecision('SHARED_FIX_BUDGET', `Shared fix budget exceeded (logicFailures=${input.logicFailures}, reviewRejects=${this.rejects})`);
        }
        if (this.rounds >= this.policy.maxRounds) {
            return this.exhaustedDecision('MAX_ROUNDS', `Review round cap reached (${this.rounds}/${this.policy.maxRounds})`);
        }
        if (this.costUsd > this.policy.maxReviewCostUsd) {
            return this.exhaustedDecision('COST_BUDGET', `Review cost $${this.costUsd.toFixed(4)} exceeds cap $${this.policy.maxReviewCostUsd.toFixed(4)}`);
        }
        if (this.policy.stopOnPassOrNoDiff &&
            this.lastVerdict === 'REJECT' &&
            this.lastRejectedDiffHash &&
            input.diffHash &&
            input.diffHash === this.lastRejectedDiffHash) {
            return this.exhaustedDecision('NO_DIFF', 'Repair produced an unchanged diffHash; stopping to prevent review spin');
        }
        return { action: 'review', outcome: 'REVIEW', reason: 'NONE' };
    }
    /** Decide what to do when no distinct reviewer worker is available. */
    noReviewerDecision() {
        const disabled = this.disabledReason();
        if (disabled)
            return this.skipDecision(disabled);
        return { action: 'skip', outcome: 'SKIPPED_NO_REVIEWER', reason: 'SKIPPED_NO_REVIEWER' };
    }
    /**
     * Parse + record a completed review verdict. Enforces strict output contract
     * (invalid verdict never passes; fails closed into exhaustion) and all stop
     * conditions. Returns `repair` only while another bounded round remains.
     */
    completeReview(input) {
        const parsed = parsePeerReviewerVerdict(input.rawVerdict);
        if (parsed.ok !== true) {
            const parseError = parsed.error;
            this.rounds += 1;
            this.lastVerdict = 'REJECT';
            this.rejects += 1;
            this.blockers = [parseError];
            this.summary = parseError;
            const exhausted = this.exhaustedDecision('INVALID_VERDICT', parseError);
            return {
                action: 'exhausted',
                outcome: exhausted.outcome,
                reason: 'INVALID_VERDICT',
                blockers: [...this.blockers],
                summary: parseError,
                costUsd: this.costUsd,
                rounds: this.rounds,
                rejects: this.rejects,
                error: parseError,
            };
        }
        const parsedVerdict = parsed;
        const addedCost = typeof input.costUsd === 'number' && Number.isFinite(input.costUsd) && input.costUsd >= 0
            ? input.costUsd
            : parsedVerdict.costUsd;
        this.costUsd += addedCost;
        this.rounds += 1;
        this.lastVerdict = parsedVerdict.verdict;
        this.blockers = parsedVerdict.blockers;
        this.summary = parsedVerdict.summary;
        if (parsedVerdict.verdict === 'PASS') {
            this.passed = true;
            return {
                action: 'pass',
                outcome: 'PASS',
                reason: 'PASS',
                blockers: [],
                summary: parsedVerdict.summary,
                costUsd: this.costUsd,
                rounds: this.rounds,
                rejects: this.rejects,
                verdict: 'PASS',
            };
        }
        // REJECT
        this.rejects += 1;
        this.passed = false;
        this.lastRejectedDiffHash = input.diffHash;
        const exhaustedReason = (() => {
            if (this.rounds >= this.policy.maxRounds)
                return 'MAX_ROUNDS';
            if (input.logicFailures + this.rejects > this.sharedFixBudget)
                return 'SHARED_FIX_BUDGET';
            if (this.costUsd > this.policy.maxReviewCostUsd)
                return 'COST_BUDGET';
            return null;
        })();
        if (exhaustedReason) {
            const exhausted = this.exhaustedDecision(exhaustedReason);
            return {
                action: 'exhausted',
                outcome: exhausted.outcome,
                reason: exhaustedReason,
                blockers: [...this.blockers],
                summary: parsedVerdict.summary,
                costUsd: this.costUsd,
                rounds: this.rounds,
                rejects: this.rejects,
                verdict: 'REJECT',
            };
        }
        return {
            action: 'repair',
            outcome: 'REJECT_CONTINUE',
            reason: 'NONE',
            blockers: [...this.blockers],
            summary: parsedVerdict.summary,
            costUsd: this.costUsd,
            rounds: this.rounds,
            rejects: this.rejects,
            verdict: 'REJECT',
        };
    }
    /** Fail closed when the reviewer invocation itself errors before a verdict. */
    failClosed(reason = 'REVIEWER_ERROR', message = 'Reviewer invocation failed') {
        this.rounds += 1;
        this.lastVerdict = 'REJECT';
        this.blockers = [message];
        this.summary = message;
        const exhausted = this.exhaustedDecision(reason, message);
        return {
            action: 'exhausted',
            outcome: mapExhaustedOutcome(this.policy.onExhausted),
            reason,
            blockers: [message],
            summary: message,
            costUsd: this.costUsd,
            rounds: this.rounds,
            rejects: this.rejects,
            error: message,
        };
    }
    recordReviewerAttempt(workerId) {
        if (!this.reviewersTried.includes(workerId))
            this.reviewersTried.push(workerId);
    }
    /** Build the isolated payload a reviewer is allowed to read. */
    buildReviewPayload(input) {
        const payload = {
            taskId: input.taskId,
            outputUri: input.outputUri ?? '',
            diffHash: input.diffHash ?? '',
            changedPaths: [...(input.changedPaths ?? [])],
            summary: input.summary ?? '',
            acceptanceCriteria: [...(input.acceptanceCriteria ?? [])],
            instructions: 'Return strict JSON {"verdict":"PASS"|"REJECT","blockers":[<=3 short strings],"summary":"<=200 chars"} only.',
        };
        if (input.title)
            payload.title = input.title;
        return payload;
    }
    snapshot() {
        return {
            rounds: this.rounds,
            rejects: this.rejects,
            costUsd: this.costUsd,
            ...(this.lastRejectedDiffHash ? { lastRejectedDiffHash: this.lastRejectedDiffHash } : {}),
            ...(this.lastVerdict ? { lastVerdict: this.lastVerdict } : {}),
            blockers: [...this.blockers],
            ...(this.summary ? { summary: this.summary } : {}),
            passed: this.passed,
            reviewersTried: [...this.reviewersTried],
        };
    }
}
exports.PeerReviewGate = PeerReviewGate;
function createPeerReviewGate(policy, options = {}) {
    return new PeerReviewGate(policy, options);
}
// Keep a single authoritative tier ranking implementation across modules.
const peerReviewTierRank = (tier) => (tier ? (0, types_2.workerTierRank)(tier) : 0);
exports.peerReviewTierRank = peerReviewTierRank;
//# sourceMappingURL=peerReviewGate.js.map