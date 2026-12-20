/**
 * Plan A Step 1 — Tiered worker pool with health state machine & cooldowns.
 *
 * Rules:
 *  - Same-tier switching preferred; higher-tier upgrade only when
 *    `task.allowUpgrade === true`; NEVER downgrade a higher-tier task to a
 *    lower-tier worker.
 *  - 429 -> COOLDOWN_429 (retryAfterSec or 5s/15s/45s backoff)
 *  - 402 / quota exhaustion -> EXHAUSTED (terminal until manual recovery)
 *  - other worker faults (5xx/timeout/network/profile_busy) -> ERROR (30s)
 *  - COOLDOWN_429 / ERROR recover to IDLE once the cooldown expires.
 */
import { type DagTaskNode, type FaultClassification, type WorkerSlot, type WorkerTier } from './types';
export interface WorkerPoolOptions {
    backoff429Sec?: number[];
    errorCooldownMs?: number;
    defaultMaxConcurrency?: number;
}
export interface SelectWorkerOptions {
    now: number;
    /** Prefer (but do not hard-exclude) workers not in this list, e.g. retry after logic failure. */
    preferDifferentWorkerIds?: string[];
    preferDifferentProviderFrom?: {
        providerId: string;
        accountKey?: string;
    };
    preferHigherTierThan?: WorkerTier;
}
export interface PoolAvailability {
    available: boolean;
    eligibleTotal: number;
    anyBusy: boolean;
    fastFailExhausted: boolean;
    waitMs?: number;
}
export declare function isWorkerEligibleForTask(worker: WorkerSlot, task: DagTaskNode): boolean;
export declare class WorkerPool {
    private readonly slots;
    private readonly order;
    private readonly consecutive429;
    private readonly backoff429Sec;
    private readonly errorCooldownMs;
    constructor(workers: WorkerSlot[], options?: WorkerPoolOptions);
    /** Refresh time-based transitions and normalize defensively. */
    refresh(now: number): void;
    private isSelectableNow;
    private eligibleWorkers;
    /**
     * Select the best selectable worker for `task`.
     * Ordering: exact tier before upgrade, preferred (not avoided / diverse
     * provider / higher tier) before fallback, least loaded, deterministic id.
     */
    selectWorker(task: DagTaskNode, opts: SelectWorkerOptions): WorkerSlot | null;
    /**
     * Evaluate whether any task needs to wait (busy/cooldown) or whether all
     * eligible workers are terminally EXHAUSTED/ERROR -> fast-fail.
     */
    evaluateAvailability(task: DagTaskNode, now: number): PoolAvailability;
    acquire(workerId: string): WorkerSlot;
    release(workerId: string): void;
    markSuccess(workerId: string): void;
    markWorkerFault(workerId: string, classification: FaultClassification, now: number): WorkerSlot;
    /** Clear cooldowns / exhaustions (manual recovery, e.g. credentials fixed). */
    resetWorker(workerId: string): void;
    resetAll(): void;
    /**
     * Called on crash resume: clear in-flight markers left by the dead process;
     * preserve terminal EXHAUSTED and future cooldown deadlines.
     */
    prepareForResume(now: number): void;
    get(workerId: string): WorkerSlot | undefined;
    snapshot(): WorkerSlot[];
    all(): WorkerSlot[];
    hasWorker(workerId: string): boolean;
}
export declare function createWorkerPool(workers: WorkerSlot[], options?: WorkerPoolOptions): WorkerPool;
export declare function isPoolExhausted(availability: PoolAvailability): boolean;
//# sourceMappingURL=workerPool.d.ts.map