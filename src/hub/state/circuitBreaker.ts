/**
 * Lightweight node-level circuit breaker registry (Contract v1 §3 resilience).
 *
 * A node (identified by its `<providerId>:<modelId>` key) flows through a
 * three-state machine:
 *
 *   CLOSED ──(consecutive failures ≥ threshold)──▶ OPEN
 *   OPEN ──(cooldown elapsed)──▶ HALF_OPEN (single probe)
 *   HALF_OPEN ──(probe ok)──▶ CLOSED / ──(probe failed)──▶ OPEN (backoff ×2)
 *
 * Design goals: zero external dependencies, time-injectable (deterministic
 * tests), and safe to read from HUD / health endpoints via `getSnapshot()`.
 */

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface NodeCircuitBreakerOptions {
  /** Consecutive failures required to open, keyed by classified error kind. */
  thresholdByKind?: Record<string, number>;
  /** Fallback threshold for error kinds without an explicit entry. */
  defaultThreshold?: number;
  /** Cooldown applied when a circuit first opens (ms). */
  baseCooldownMs?: number;
  /** Hard cap for the exponential backoff (defaults to 30 minutes). */
  maxCooldownMs?: number;
  /** Multiplier applied to the cooldown each time a probe re-opens the circuit. */
  backoffFactor?: number;
}

/** Sanitized per-node view — exposes no internal mutable state. */
export interface NodeCircuitSnapshotEntry {
  key: string;
  state: CircuitState;
  consecutiveFailures: number;
  /** Milliseconds until the next probe is allowed (0 when CLOSED or eligible). */
  retryAfterMs: number;
  probing: boolean;
}

/** Sanitized registry snapshot for HUD / health endpoints. */
export interface NodeCircuitBreakerSnapshot {
  tracked: number;
  closed: number;
  open: number;
  halfOpen: number;
  incidentMode: boolean;
  entries: NodeCircuitSnapshotEntry[];
}

interface NodeCircuitRecord {
  state: CircuitState;
  consecutiveFailures: number;
  /** Epoch ms of the last transition into OPEN. */
  openedAt: number;
  /** Current cooldown window for this node (grows with backoff). */
  cooldownMs: number;
  probing: boolean;
}

/** Exponential backoff ceiling — 30 minutes. */
export const DEFAULT_CIRCUIT_MAX_COOLDOWN_MS = 30 * 60 * 1000;

const DEFAULT_OPTIONS: Required<NodeCircuitBreakerOptions> = {
  thresholdByKind: {},
  defaultThreshold: 3,
  baseCooldownMs: 30_000,
  maxCooldownMs: DEFAULT_CIRCUIT_MAX_COOLDOWN_MS,
  backoffFactor: 2,
};

export class NodeCircuitBreakerRegistry {
  private readonly records = new Map<string, NodeCircuitRecord>();
  private readonly options: Required<NodeCircuitBreakerOptions>;
  private readonly now: () => number;

  constructor(options: NodeCircuitBreakerOptions = {}, now: () => number = Date.now) {
    this.options = {
      ...DEFAULT_OPTIONS,
      ...options,
      thresholdByKind: {
        ...DEFAULT_OPTIONS.thresholdByKind,
        ...(options.thresholdByKind ?? {}),
      },
    };
    this.now = now;
  }

  private thresholdFor(errorKind?: string): number {
    const byKind = this.options.thresholdByKind;
    if (errorKind && Object.prototype.hasOwnProperty.call(byKind, errorKind)) {
      const value = byKind[errorKind];
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return Math.floor(value);
      }
    }
    const fallback = this.options.defaultThreshold;
    return typeof fallback === 'number' && Number.isFinite(fallback) && fallback > 0
      ? Math.floor(fallback)
      : 1;
  }

  /** Apply the time-based OPEN → HALF_OPEN transition when the cooldown elapsed. */
  private refresh(record: NodeCircuitRecord, nowMs: number): void {
    if (record.state === 'OPEN' && nowMs - record.openedAt >= record.cooldownMs) {
      record.state = 'HALF_OPEN';
      record.probing = false;
    }
  }

  /** Whether a normal (non-probe) request may be dispatched to the node. */
  isAvailable(key: string, nowMs: number = this.now()): boolean {
    const record = this.records.get(key);
    if (!record) return true;
    this.refresh(record, nowMs);
    return record.state === 'CLOSED';
  }

  /** Current (time-refreshed) state of a node; unknown nodes are CLOSED. */
  getState(key: string, nowMs: number = this.now()): CircuitState {
    const record = this.records.get(key);
    if (!record) return 'CLOSED';
    this.refresh(record, nowMs);
    return record.state;
  }

  /**
   * Try to win the single HALF_OPEN probe slot. When the cooldown has elapsed
   * the node transitions OPEN → HALF_OPEN, and exactly one caller receives
   * `true`; every other caller receives `false` until the probe resolves.
   */
  tryAcquireProbe(key: string, nowMs: number = this.now()): boolean {
    const record = this.records.get(key);
    if (!record) return false;
    this.refresh(record, nowMs);
    if (record.state !== 'HALF_OPEN' || record.probing) return false;
    record.probing = true;
    return true;
  }

  /** Release an in-flight probe without recording an outcome (e.g. cancellation). */
  cancelProbe(key: string): void {
    const record = this.records.get(key);
    if (record) record.probing = false;
  }

  /** Record a success: any node returns to CLOSED with a zeroed failure count. */
  recordSuccess(key: string): void {
    this.records.delete(key);
  }

  /**
   * Record a failure for a node. Consecutive failures reaching the (per error
   * kind) threshold open the circuit; a failed HALF_OPEN probe re-opens it and
   * doubles the cooldown (capped at `maxCooldownMs`).
   */
  recordFailure(key: string, errorKind?: string, nowMs: number = this.now()): void {
    const record: NodeCircuitRecord = this.records.get(key) ?? {
      state: 'CLOSED',
      consecutiveFailures: 0,
      openedAt: 0,
      cooldownMs: this.options.baseCooldownMs,
      probing: false,
    };
    this.refresh(record, nowMs);
    const wasHalfOpen = record.state === 'HALF_OPEN';
    record.probing = false;
    record.consecutiveFailures += 1;

    if (wasHalfOpen) {
      // Probe failed: re-open immediately and escalate the backoff.
      record.state = 'OPEN';
      record.openedAt = nowMs;
      record.cooldownMs = Math.min(
        record.cooldownMs * this.options.backoffFactor,
        this.options.maxCooldownMs,
      );
      this.records.set(key, record);
      return;
    }

    if (record.state === 'OPEN') {
      // Already open and still cooling down: keep the existing deadline.
      this.records.set(key, record);
      return;
    }

    if (record.consecutiveFailures >= this.thresholdFor(errorKind)) {
      record.state = 'OPEN';
      record.openedAt = nowMs;
      record.cooldownMs = this.options.baseCooldownMs;
    }
    this.records.set(key, record);
  }

  /**
   * Incident mode is true when strictly more than half of the supplied active
   * candidates are OPEN — the routing layer should then prefer healthy nodes.
   */
  isIncidentMode(candidateKeys: string[], nowMs: number = this.now()): boolean {
    if (!Array.isArray(candidateKeys) || candidateKeys.length === 0) return false;
    let openCount = 0;
    for (const key of candidateKeys) {
      const record = this.records.get(key);
      if (!record) continue;
      this.refresh(record, nowMs);
      if (record.state === 'OPEN') openCount += 1;
    }
    return openCount / candidateKeys.length > 0.5;
  }

  /** Export a sanitized, read-only snapshot for HUD / health endpoints. */
  getSnapshot(nowMs: number = this.now()): NodeCircuitBreakerSnapshot {
    const entries: NodeCircuitSnapshotEntry[] = [];
    let closed = 0;
    let open = 0;
    let halfOpen = 0;
    for (const [key, record] of this.records) {
      this.refresh(record, nowMs);
      if (record.state === 'CLOSED') closed += 1;
      else if (record.state === 'OPEN') open += 1;
      else halfOpen += 1;
      const retryAfterMs =
        record.state === 'OPEN'
          ? Math.max(0, record.cooldownMs - (nowMs - record.openedAt))
          : 0;
      entries.push({
        key,
        state: record.state,
        consecutiveFailures: record.consecutiveFailures,
        retryAfterMs,
        probing: record.probing,
      });
    }
    return {
      tracked: entries.length,
      closed,
      open,
      halfOpen,
      incidentMode: this.isIncidentMode(
        entries.map((entry) => entry.key),
        nowMs,
      ),
      entries,
    };
  }

  /** Reset a single node, or every tracked node when `key` is omitted. */
  reset(key?: string): void {
    if (key === undefined) {
      this.records.clear();
      return;
    }
    this.records.delete(key);
  }
}

export const sharedNodeCircuitBreaker = new NodeCircuitBreakerRegistry();
