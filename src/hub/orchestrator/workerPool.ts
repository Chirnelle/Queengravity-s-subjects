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
import {
  OrchestratorError,
  OrchestratorValidationError,
  ORCH_TASK_SPEC_INVALID,
  isWorkerTier,
  workerTierRank,
  type DagTaskNode,
  type FaultClassification,
  type WorkerSlot,
  type WorkerTier,
} from './types';

export interface WorkerPoolOptions {
  backoff429Sec?: number[];
  errorCooldownMs?: number;
  defaultMaxConcurrency?: number;
}

export interface SelectWorkerOptions {
  now: number;
  /** Prefer (but do not hard-exclude) workers not in this list, e.g. retry after logic failure. */
  preferDifferentWorkerIds?: string[];
  preferDifferentProviderFrom?: { providerId: string; accountKey?: string };
  preferHigherTierThan?: WorkerTier;
}

export interface PoolAvailability {
  available: boolean;
  eligibleTotal: number;
  anyBusy: boolean;
  fastFailExhausted: boolean;
  waitMs?: number;
}

const DEFAULT_BACKOFF_429_SEC = [5, 15, 45];
const DEFAULT_ERROR_COOLDOWN_MS = 30000;

export function isWorkerEligibleForTask(worker: WorkerSlot, task: DagTaskNode): boolean {
  if (!worker || worker.routable === false) return false;
  const rank = workerTierRank(worker.tier);
  const required = workerTierRank(task.tier);
  if (rank < required) return false; // never downgrade
  if (rank > required && task.allowUpgrade !== true) return false; // explicit upgrade only
  return true;
}

export class WorkerPool {
  private readonly slots = new Map<string, WorkerSlot>();
  private readonly order: string[] = [];
  private readonly consecutive429 = new Map<string, number>();
  private readonly backoff429Sec: number[];
  private readonly errorCooldownMs: number;

  constructor(workers: WorkerSlot[], options: WorkerPoolOptions = {}) {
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
        throw new OrchestratorValidationError(ORCH_TASK_SPEC_INVALID, 'WorkerSlot.workerId is required');
      }
      if (this.slots.has(raw.workerId)) {
        throw new OrchestratorValidationError(
          ORCH_TASK_SPEC_INVALID,
          `Duplicate workerId in worker pool: ${raw.workerId}`,
          { workerId: raw.workerId },
        );
      }
      if (!isWorkerTier(raw.tier)) {
        throw new OrchestratorValidationError(
          ORCH_TASK_SPEC_INVALID,
          `Worker ${raw.workerId} has invalid tier: ${String(raw.tier)}`,
          { workerId: raw.workerId },
        );
      }
      const maxConcurrency =
        typeof raw.maxConcurrency === 'number' && Number.isFinite(raw.maxConcurrency)
          ? Math.max(1, Math.floor(raw.maxConcurrency))
          : defaultMax;
      const inFlight =
        typeof raw.inFlight === 'number' && Number.isFinite(raw.inFlight)
          ? Math.max(0, Math.min(maxConcurrency, Math.floor(raw.inFlight)))
          : 0;
      const state = raw.state ?? (inFlight > 0 ? 'BUSY' : 'IDLE');
      const slot: WorkerSlot = {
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
  refresh(now: number): void {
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

  private isSelectableNow(worker: WorkerSlot): boolean {
    if (worker.routable === false) return false;
    if (worker.state !== 'IDLE' && worker.state !== 'BUSY') return false;
    return worker.inFlight < worker.maxConcurrency;
  }

  private eligibleWorkers(task: DagTaskNode): WorkerSlot[] {
    const out: WorkerSlot[] = [];
    for (const id of this.order) {
      const w = this.slots.get(id);
      if (w && isWorkerEligibleForTask(w, task)) out.push(w);
    }
    return out;
  }

  /**
   * Select the best selectable worker for `task`.
   * Ordering: exact tier before upgrade, preferred (not avoided / diverse
   * provider / higher tier) before fallback, least loaded, deterministic id.
   */
  selectWorker(task: DagTaskNode, opts: SelectWorkerOptions): WorkerSlot | null {
    this.refresh(opts.now);
    const eligible = this.eligibleWorkers(task).filter((w) => this.isSelectableNow(w));
    if (eligible.length === 0) return null;
    const requiredRank = workerTierRank(task.tier);
    const avoid = new Set(opts.preferDifferentWorkerIds ?? []);
    const scored = eligible.map((worker) => {
      const rank = workerTierRank(worker.tier);
      const exactRank = rank === requiredRank ? 0 : 1;
      const avoidPenalty = avoid.has(worker.workerId) ? 1 : 0;
      let diversityPenalty = 0;
      if (opts.preferDifferentProviderFrom) {
        const { providerId, accountKey } = opts.preferDifferentProviderFrom;
        const sameProvider = worker.providerId === providerId;
        const sameAccount = accountKey !== undefined && worker.accountKey === accountKey;
        if (sameProvider && sameAccount) diversityPenalty = 2;
        else if (sameProvider) diversityPenalty = 1;
      }
      let tierPreference = 0;
      if (opts.preferHigherTierThan) {
        const executorRank = workerTierRank(opts.preferHigherTierThan);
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
    scored.sort(
      (a, b) =>
        a.exactRank - b.exactRank ||
        a.avoidPenalty - b.avoidPenalty ||
        a.tierPreference - b.tierPreference ||
        a.diversityPenalty - b.diversityPenalty ||
        a.load - b.load ||
        b.maxConcurrency - a.maxConcurrency ||
        a.id.localeCompare(b.id),
    );
    return { ...scored[0].worker };
  }

  /**
   * Evaluate whether any task needs to wait (busy/cooldown) or whether all
   * eligible workers are terminally EXHAUSTED/ERROR -> fast-fail.
   */
  evaluateAvailability(task: DagTaskNode, now: number): PoolAvailability {
    this.refresh(now);
    const eligible = this.eligibleWorkers(task);
    if (eligible.length === 0) {
      return { available: false, eligibleTotal: 0, anyBusy: false, fastFailExhausted: true };
    }
    if (eligible.some((w) => this.isSelectableNow(w))) {
      return { available: true, eligibleTotal: eligible.length, anyBusy: false, fastFailExhausted: false };
    }
    const anyBusy = eligible.some(
      (w) =>
        (w.state === 'IDLE' || w.state === 'BUSY') && w.inFlight >= w.maxConcurrency,
    );
    if (anyBusy) {
      return {
        available: false,
        eligibleTotal: eligible.length,
        anyBusy: true,
        fastFailExhausted: false,
      };
    }
    const cooldownDelays: number[] = [];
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

  acquire(workerId: string): WorkerSlot {
    const worker = this.slots.get(workerId);
    if (!worker) {
      throw new OrchestratorError('ORCH_WORKER_UNKNOWN', `Unknown workerId: ${workerId}`);
    }
    if (worker.routable === false) {
      throw new OrchestratorError('ORCH_WORKER_UNROUTABLE', `Worker is not routable: ${workerId}`);
    }
    if (worker.state !== 'IDLE' && worker.state !== 'BUSY') {
      throw new OrchestratorError(
        'ORCH_WORKER_UNAVAILABLE',
        `Worker ${workerId} is unavailable (${worker.state})`,
      );
    }
    if (worker.inFlight >= worker.maxConcurrency) {
      throw new OrchestratorError(
        'ORCH_WORKER_SATURATED',
        `Worker ${workerId} is at max concurrency (${worker.maxConcurrency})`,
      );
    }
    worker.inFlight += 1;
    worker.state = 'BUSY';
    return { ...worker };
  }

  release(workerId: string): void {
    const worker = this.slots.get(workerId);
    if (!worker) return;
    worker.inFlight = Math.max(0, worker.inFlight - 1);
    if (worker.inFlight === 0 && worker.state === 'BUSY') {
      worker.state = 'IDLE';
    }
  }

  markSuccess(workerId: string): void {
    const worker = this.slots.get(workerId);
    if (!worker) return;
    this.consecutive429.delete(workerId);
    if (worker.state === 'IDLE' || worker.state === 'BUSY') {
      worker.lastErrorCode = undefined;
    }
  }

  markWorkerFault(
    workerId: string,
    classification: FaultClassification,
    now: number,
  ): WorkerSlot {
    const worker = this.slots.get(workerId);
    if (!worker) {
      throw new OrchestratorError('ORCH_WORKER_UNKNOWN', `Unknown workerId: ${workerId}`);
    }
    const nextState = classification.nextWorkerState ?? 'ERROR';
    worker.lastErrorCode = classification.code;
    if (nextState === 'COOLDOWN_429') {
      const count = (this.consecutive429.get(workerId) ?? 0) + 1;
      this.consecutive429.set(workerId, count);
      const fallbackSec = this.backoff429Sec[Math.min(count - 1, this.backoff429Sec.length - 1)];
      const retryAfter = classification.retryAfterSec;
      const delaySec =
        typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter >= 0
          ? retryAfter
          : fallbackSec;
      worker.state = 'COOLDOWN_429';
      worker.cooldownUntilMs = now + Math.round(delaySec * 1000);
    } else if (nextState === 'EXHAUSTED') {
      worker.state = 'EXHAUSTED';
      worker.cooldownUntilMs = undefined;
    } else {
      worker.state = 'ERROR';
      worker.cooldownUntilMs = now + this.errorCooldownMs;
    }
    return { ...worker };
  }

  /** Clear cooldowns / exhaustions (manual recovery, e.g. credentials fixed). */
  resetWorker(workerId: string): void {
    const worker = this.slots.get(workerId);
    if (!worker) return;
    worker.state = 'IDLE';
    worker.inFlight = 0;
    worker.cooldownUntilMs = undefined;
    worker.lastErrorCode = undefined;
    this.consecutive429.delete(workerId);
  }

  resetAll(): void {
    for (const id of this.order) {
      const worker = this.slots.get(id);
      if (!worker) continue;
      worker.inFlight = 0;
      if (worker.state !== 'EXHAUSTED') {
        worker.state = 'IDLE';
        worker.cooldownUntilMs = undefined;
      } else {
        worker.cooldownUntilMs = undefined;
      }
    }
    this.consecutive429.clear();
  }

  /**
   * Called on crash resume: clear in-flight markers left by the dead process;
   * preserve terminal EXHAUSTED and future cooldown deadlines.
   */
  prepareForResume(now: number): void {
    for (const worker of this.slots.values()) {
      worker.inFlight = 0;
      if (worker.state === 'BUSY') {
        worker.state = 'IDLE';
        worker.cooldownUntilMs = undefined;
      }
    }
    this.refresh(now);
  }

  get(workerId: string): WorkerSlot | undefined {
    const w = this.slots.get(workerId);
    return w ? { ...w } : undefined;
  }

  snapshot(): WorkerSlot[] {
    return this.order
      .map((id) => this.slots.get(id))
      .filter((w): w is WorkerSlot => Boolean(w))
      .map((w) => ({ ...w }));
  }

  all(): WorkerSlot[] {
    return this.snapshot();
  }

  hasWorker(workerId: string): boolean {
    return this.slots.has(workerId);
  }
}

export function createWorkerPool(
  workers: WorkerSlot[],
  options: WorkerPoolOptions = {},
): WorkerPool {
  return new WorkerPool(workers, options);
}

export function isPoolExhausted(availability: PoolAvailability): boolean {
  return !availability.available && availability.fastFailExhausted;
}
