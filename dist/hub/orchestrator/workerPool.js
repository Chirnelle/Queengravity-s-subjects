"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.WorkerPool = void 0;
exports.isWorkerEligibleForTask = isWorkerEligibleForTask;
exports.createWorkerPool = createWorkerPool;
exports.isPoolExhausted = isPoolExhausted;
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
const types_1 = require("./types");
const DEFAULT_BACKOFF_429_SEC = [5, 15, 45];
const DEFAULT_ERROR_COOLDOWN_MS = 30000;
function isWorkerEligibleForTask(worker, task) {
    if (!worker || worker.routable === false)
        return false;
    const rank = (0, types_1.workerTierRank)(worker.tier);
    const required = (0, types_1.workerTierRank)(task.tier);
    if (rank < required)
        return false; // never downgrade
    if (rank > required && task.allowUpgrade !== true)
        return false; // explicit upgrade only
    return true;
}
class WorkerPool {
    constructor(workers, options = {}) {
        this.slots = new Map();
        this.order = [];
        this.consecutive429 = new Map();
        this.backoff429Sec =
            Array.isArray(options.backoff429Sec) && options.backoff429Sec.length > 0
                ? options.backoff429Sec.map((n) => Math.max(0, Number(n) || 0))
                : [...DEFAULT_BACKOFF_429_SEC];
        this.errorCooldownMs =
            typeof options.errorCooldownMs === 'number' && options.errorCooldownMs >= 0
                ? options.errorCooldownMs
                : DEFAULT_ERROR_COOLDOWN_MS;
        const defaultMax = Math.max(1, Math.floor(options.defaultMaxConcurrency ?? 1));
        for (const raw of Array.isArray(workers) ? workers : []) {
            if (!raw || typeof raw.workerId !== 'string' || raw.workerId.trim() === '') {
                throw new types_1.OrchestratorValidationError(types_1.ORCH_TASK_SPEC_INVALID, 'WorkerSlot.workerId is required');
            }
            if (this.slots.has(raw.workerId)) {
                throw new types_1.OrchestratorValidationError(types_1.ORCH_TASK_SPEC_INVALID, `Duplicate workerId in worker pool: ${raw.workerId}`, { workerId: raw.workerId });
            }
            if (!(0, types_1.isWorkerTier)(raw.tier)) {
                throw new types_1.OrchestratorValidationError(types_1.ORCH_TASK_SPEC_INVALID, `Worker ${raw.workerId} has invalid tier: ${String(raw.tier)}`, { workerId: raw.workerId });
            }
            const maxConcurrency = typeof raw.maxConcurrency === 'number' && Number.isFinite(raw.maxConcurrency)
                ? Math.max(1, Math.floor(raw.maxConcurrency))
                : defaultMax;
            const inFlight = typeof raw.inFlight === 'number' && Number.isFinite(raw.inFlight)
                ? Math.max(0, Math.min(maxConcurrency, Math.floor(raw.inFlight)))
                : 0;
            const state = raw.state ?? (inFlight > 0 ? 'BUSY' : 'IDLE');
            const slot = {
                workerId: raw.workerId,
                providerId: typeof raw.providerId === 'string' ? raw.providerId : '',
                accountKey: typeof raw.accountKey === 'string' ? raw.accountKey : '',
                tier: raw.tier,
                maxConcurrency,
                inFlight,
                state,
                ...(typeof raw.cooldownUntilMs === 'number' ? { cooldownUntilMs: raw.cooldownUntilMs } : {}),
                ...(typeof raw.lastErrorCode === 'string' ? { lastErrorCode: raw.lastErrorCode } : {}),
                routable: raw.routable !== false,
            };
            this.slots.set(slot.workerId, slot);
            this.order.push(slot.workerId);
        }
    }
    /** Refresh time-based transitions and normalize defensively. */
    refresh(now) {
        for (const worker of this.slots.values()) {
            if (worker.state === 'BUSY' && worker.inFlight === 0) {
                worker.state = 'IDLE';
                worker.cooldownUntilMs = undefined;
            }
            if (worker.state === 'COOLDOWN_429' || worker.state === 'ERROR') {
                const until = worker.cooldownUntilMs;
                if (until === undefined || now >= until) {
                    worker.state = 'IDLE';
                    worker.cooldownUntilMs = undefined;
                }
            }
        }
    }
    isSelectableNow(worker) {
        if (worker.routable === false)
            return false;
        if (worker.state !== 'IDLE' && worker.state !== 'BUSY')
            return false;
        return worker.inFlight < worker.maxConcurrency;
    }
    eligibleWorkers(task) {
        const out = [];
        for (const id of this.order) {
            const w = this.slots.get(id);
            if (w && isWorkerEligibleForTask(w, task))
                out.push(w);
        }
        return out;
    }
    /**
     * Select the best selectable worker for `task`.
     * Ordering: exact tier before upgrade, preferred (not avoided / diverse
     * provider / higher tier) before fallback, least loaded, deterministic id.
     */
    selectWorker(task, opts) {
        this.refresh(opts.now);
        const eligible = this.eligibleWorkers(task).filter((w) => this.isSelectableNow(w));
        if (eligible.length === 0)
            return null;
        const requiredRank = (0, types_1.workerTierRank)(task.tier);
        const avoid = new Set(opts.preferDifferentWorkerIds ?? []);
        const scored = eligible.map((worker) => {
            const rank = (0, types_1.workerTierRank)(worker.tier);
            const exactRank = rank === requiredRank ? 0 : 1;
            const avoidPenalty = avoid.has(worker.workerId) ? 1 : 0;
            let diversityPenalty = 0;
            if (opts.preferDifferentProviderFrom) {
                const { providerId, accountKey } = opts.preferDifferentProviderFrom;
                const sameProvider = worker.providerId === providerId;
                const sameAccount = accountKey !== undefined && worker.accountKey === accountKey;
                if (sameProvider && sameAccount)
                    diversityPenalty = 2;
                else if (sameProvider)
                    diversityPenalty = 1;
            }
            let tierPreference = 0;
            if (opts.preferHigherTierThan) {
                const executorRank = (0, types_1.workerTierRank)(opts.preferHigherTierThan);
                tierPreference = rank > executorRank ? 0 : 1;
            }
            return {
                worker,
                exactRank,
                avoidPenalty,
                diversityPenalty,
                tierPreference,
                load: worker.inFlight,
                maxConcurrency: worker.maxConcurrency,
                id: worker.workerId,
            };
        });
        scored.sort((a, b) => a.exactRank - b.exactRank ||
            a.avoidPenalty - b.avoidPenalty ||
            a.tierPreference - b.tierPreference ||
            a.diversityPenalty - b.diversityPenalty ||
            a.load - b.load ||
            b.maxConcurrency - a.maxConcurrency ||
            a.id.localeCompare(b.id));
        return { ...scored[0].worker };
    }
    /**
     * Evaluate whether any task needs to wait (busy/cooldown) or whether all
     * eligible workers are terminally EXHAUSTED/ERROR -> fast-fail.
     */
    evaluateAvailability(task, now) {
        this.refresh(now);
        const eligible = this.eligibleWorkers(task);
        if (eligible.length === 0) {
            return { available: false, eligibleTotal: 0, anyBusy: false, fastFailExhausted: true };
        }
        if (eligible.some((w) => this.isSelectableNow(w))) {
            return { available: true, eligibleTotal: eligible.length, anyBusy: false, fastFailExhausted: false };
        }
        const anyBusy = eligible.some((w) => (w.state === 'IDLE' || w.state === 'BUSY') && w.inFlight >= w.maxConcurrency);
        if (anyBusy) {
            return {
                available: false,
                eligibleTotal: eligible.length,
                anyBusy: true,
                fastFailExhausted: false,
            };
        }
        const cooldownDelays = [];
        for (const w of eligible) {
            if (w.state === 'COOLDOWN_429') {
                cooldownDelays.push(Math.max(0, (w.cooldownUntilMs ?? now) - now));
            }
        }
        if (cooldownDelays.length > 0) {
            return {
                available: false,
                eligibleTotal: eligible.length,
                anyBusy: false,
                fastFailExhausted: false,
                waitMs: Math.min(...cooldownDelays),
            };
        }
        // All eligible workers are EXHAUSTED / ERROR / non-routable.
        return {
            available: false,
            eligibleTotal: eligible.length,
            anyBusy: false,
            fastFailExhausted: true,
        };
    }
    acquire(workerId) {
        const worker = this.slots.get(workerId);
        if (!worker) {
            throw new types_1.OrchestratorError('ORCH_WORKER_UNKNOWN', `Unknown workerId: ${workerId}`);
        }
        if (worker.routable === false) {
            throw new types_1.OrchestratorError('ORCH_WORKER_UNROUTABLE', `Worker is not routable: ${workerId}`);
        }
        if (worker.state !== 'IDLE' && worker.state !== 'BUSY') {
            throw new types_1.OrchestratorError('ORCH_WORKER_UNAVAILABLE', `Worker ${workerId} is unavailable (${worker.state})`);
        }
        if (worker.inFlight >= worker.maxConcurrency) {
            throw new types_1.OrchestratorError('ORCH_WORKER_SATURATED', `Worker ${workerId} is at max concurrency (${worker.maxConcurrency})`);
        }
        worker.inFlight += 1;
        worker.state = 'BUSY';
        return { ...worker };
    }
    release(workerId) {
        const worker = this.slots.get(workerId);
        if (!worker)
            return;
        worker.inFlight = Math.max(0, worker.inFlight - 1);
        if (worker.inFlight === 0 && worker.state === 'BUSY') {
            worker.state = 'IDLE';
        }
    }
    markSuccess(workerId) {
        const worker = this.slots.get(workerId);
        if (!worker)
            return;
        this.consecutive429.delete(workerId);
        if (worker.state === 'IDLE' || worker.state === 'BUSY') {
            worker.lastErrorCode = undefined;
        }
    }
    markWorkerFault(workerId, classification, now) {
        const worker = this.slots.get(workerId);
        if (!worker) {
            throw new types_1.OrchestratorError('ORCH_WORKER_UNKNOWN', `Unknown workerId: ${workerId}`);
        }
        const nextState = classification.nextWorkerState ?? 'ERROR';
        worker.lastErrorCode = classification.code;
        if (nextState === 'COOLDOWN_429') {
            const count = (this.consecutive429.get(workerId) ?? 0) + 1;
            this.consecutive429.set(workerId, count);
            const fallbackSec = this.backoff429Sec[Math.min(count - 1, this.backoff429Sec.length - 1)];
            const retryAfter = classification.retryAfterSec;
            const delaySec = typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter >= 0
                ? retryAfter
                : fallbackSec;
            worker.state = 'COOLDOWN_429';
            worker.cooldownUntilMs = now + Math.round(delaySec * 1000);
        }
        else if (nextState === 'EXHAUSTED') {
            worker.state = 'EXHAUSTED';
            worker.cooldownUntilMs = undefined;
        }
        else {
            worker.state = 'ERROR';
            worker.cooldownUntilMs = now + this.errorCooldownMs;
        }
        return { ...worker };
    }
    /** Clear cooldowns / exhaustions (manual recovery, e.g. credentials fixed). */
    resetWorker(workerId) {
        const worker = this.slots.get(workerId);
        if (!worker)
            return;
        worker.state = 'IDLE';
        worker.inFlight = 0;
        worker.cooldownUntilMs = undefined;
        worker.lastErrorCode = undefined;
        this.consecutive429.delete(workerId);
    }
    resetAll() {
        for (const id of this.order) {
            const worker = this.slots.get(id);
            if (!worker)
                continue;
            worker.inFlight = 0;
            if (worker.state !== 'EXHAUSTED') {
                worker.state = 'IDLE';
                worker.cooldownUntilMs = undefined;
            }
            else {
                worker.cooldownUntilMs = undefined;
            }
        }
        this.consecutive429.clear();
    }
    /**
     * Called on crash resume: clear in-flight markers left by the dead process;
     * preserve terminal EXHAUSTED and future cooldown deadlines.
     */
    prepareForResume(now) {
        for (const worker of this.slots.values()) {
            worker.inFlight = 0;
            if (worker.state === 'BUSY') {
                worker.state = 'IDLE';
                worker.cooldownUntilMs = undefined;
            }
        }
        this.refresh(now);
    }
    get(workerId) {
        const w = this.slots.get(workerId);
        return w ? { ...w } : undefined;
    }
    snapshot() {
        return this.order
            .map((id) => this.slots.get(id))
            .filter((w) => Boolean(w))
            .map((w) => ({ ...w }));
    }
    all() {
        return this.snapshot();
    }
    hasWorker(workerId) {
        return this.slots.has(workerId);
    }
}
exports.WorkerPool = WorkerPool;
function createWorkerPool(workers, options = {}) {
    return new WorkerPool(workers, options);
}
function isPoolExhausted(availability) {
    return !availability.available && availability.fastFailExhausted;
}
//# sourceMappingURL=workerPool.js.map