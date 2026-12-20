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
import { type PeerReviewerStrategy, type PeerReviewOnExhausted, type PeerReviewPolicy } from '../types';
import { type WorkerTier } from './types';
export declare const DEFAULT_SHARED_FIX_BUDGET = 2;
export declare const MAX_REVIEW_BLOCKERS = 3;
export declare const MAX_REVIEW_SUMMARY_CHARS = 200;
export type PeerReviewDisabledReason = 'DISABLED' | 'SOLO_DISABLED';
export type PeerReviewStopReason = 'NONE' | 'DISABLED' | 'SOLO_DISABLED' | 'SKIPPED_NO_REVIEWER' | 'PASS' | 'MAX_ROUNDS' | 'NO_DIFF' | 'COST_BUDGET' | 'SHARED_FIX_BUDGET' | 'INVALID_VERDICT' | 'REVIEWER_ERROR';
export type PeerReviewOutcome = 'SKIPPED_DISABLED' | 'SKIPPED_SOLO' | 'SKIPPED_NO_REVIEWER' | 'PASS' | 'REJECT_CONTINUE' | 'EXHAUSTED_ESCALATE' | 'EXHAUSTED_ACCEPT_WARN' | 'EXHAUSTED_FAIL';
export interface ParsedPeerReviewVerdict {
    ok: true;
    verdict: 'PASS' | 'REJECT';
    blockers: string[];
    summary: string;
    costUsd: number;
}
export interface InvalidPeerReviewVerdict {
    ok: false;
    error: string;
}
export declare function parsePeerReviewerVerdict(raw: unknown): ParsedPeerReviewVerdict | InvalidPeerReviewVerdict;
export declare function mapExhaustedOutcome(onExhausted: PeerReviewOnExhausted): PeerReviewOutcome;
export interface ReviewerIdentity {
    workerId: string;
    providerId?: string;
    accountKey?: string;
    tier?: WorkerTier;
}
/**
 * Pick a reviewer strictly different from executor.workerId. Strategy controls
 * preference ordering only; any distinct worker is acceptable when preferred
 * pools are empty. Returns null when no distinct worker exists.
 */
export declare function selectReviewerWorker<T extends ReviewerIdentity>(candidates: T[], executor: ReviewerIdentity, strategy?: PeerReviewerStrategy): T | null;
export interface PeerReviewGateOptions {
    architectureMode?: string | null;
    sharedFixBudget?: number;
    initial?: Partial<PeerReviewGateSnapshot>;
}
export interface PeerReviewGateSnapshot {
    rounds: number;
    rejects: number;
    costUsd: number;
    lastRejectedDiffHash?: string;
    lastVerdict?: 'PASS' | 'REJECT';
    blockers: string[];
    summary?: string;
    passed: boolean;
    reviewersTried?: string[];
}
export interface BeginReviewInput {
    diffHash?: string;
    logicFailures: number;
}
export interface BeginReviewDecision {
    action: 'review' | 'skip' | 'stop';
    outcome: PeerReviewOutcome | 'REVIEW';
    reason: PeerReviewStopReason;
    message?: string;
}
export interface CompleteReviewInput {
    /** Raw JSON string or object returned by reviewer. */
    rawVerdict: unknown;
    /** Diff hash of the executor output being reviewed. */
    diffHash?: string;
    logicFailures: number;
    reviewerWorkerId?: string;
    executorWorkerId?: string;
    /** Optional explicit cost override (defaults to parsed verdict.costUsd). */
    costUsd?: number;
}
export interface CompleteReviewDecision {
    action: 'pass' | 'repair' | 'exhausted';
    outcome: PeerReviewOutcome;
    reason: PeerReviewStopReason;
    blockers: string[];
    summary: string;
    costUsd: number;
    rounds: number;
    rejects: number;
    verdict?: 'PASS' | 'REJECT';
    error?: string;
}
export declare class PeerReviewGate {
    readonly policy: PeerReviewPolicy;
    private readonly architectureMode;
    private readonly sharedFixBudget;
    rounds: number;
    rejects: number;
    costUsd: number;
    lastRejectedDiffHash?: string;
    lastVerdict?: 'PASS' | 'REJECT';
    blockers: string[];
    summary?: string;
    passed: boolean;
    reviewersTried: string[];
    constructor(policyInput: Partial<PeerReviewPolicy> | null | undefined, options?: PeerReviewGateOptions);
    /** Returns why the gate is inactive, or null when active. */
    disabledReason(): PeerReviewDisabledReason | null;
    isActive(): boolean;
    private skipDecision;
    private exhaustedDecision;
    /**
     * Decide whether to launch another review round BEFORE calling the reviewer.
     * Enforces maxRounds, cost cap, shared fix budget, no-diff spin guard and PASS.
     */
    beginReviewCycle(input: BeginReviewInput): BeginReviewDecision;
    /** Decide what to do when no distinct reviewer worker is available. */
    noReviewerDecision(): BeginReviewDecision;
    /**
     * Parse + record a completed review verdict. Enforces strict output contract
     * (invalid verdict never passes; fails closed into exhaustion) and all stop
     * conditions. Returns `repair` only while another bounded round remains.
     */
    completeReview(input: CompleteReviewInput): CompleteReviewDecision;
    /** Fail closed when the reviewer invocation itself errors before a verdict. */
    failClosed(reason?: PeerReviewStopReason, message?: string): CompleteReviewDecision;
    recordReviewerAttempt(workerId: string): void;
    /** Build the isolated payload a reviewer is allowed to read. */
    buildReviewPayload(input: {
        taskId: string;
        title?: string;
        outputUri?: string;
        diffHash?: string;
        changedPaths?: string[];
        summary?: string;
        acceptanceCriteria?: string[];
    }): Record<string, unknown>;
    snapshot(): PeerReviewGateSnapshot;
}
export declare function createPeerReviewGate(policy: Partial<PeerReviewPolicy> | null | undefined, options?: PeerReviewGateOptions): PeerReviewGate;
export declare const peerReviewTierRank: (tier?: WorkerTier) => number;
//# sourceMappingURL=peerReviewGate.d.ts.map