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
/** Exponential backoff ceiling — 30 minutes. */
export declare const DEFAULT_CIRCUIT_MAX_COOLDOWN_MS: number;
export declare class NodeCircuitBreakerRegistry {
    private readonly records;
    private readonly options;
    private readonly now;
    constructor(options?: NodeCircuitBreakerOptions, now?: () => number);
    private thresholdFor;
    /** Apply the time-based OPEN → HALF_OPEN transition when the cooldown elapsed. */
    private refresh;
    /** Whether a normal (non-probe) request may be dispatched to the node. */
    isAvailable(key: string, nowMs?: number): boolean;
    /** Current (time-refreshed) state of a node; unknown nodes are CLOSED. */
    getState(key: string, nowMs?: number): CircuitState;
    /**
     * Try to win the single HALF_OPEN probe slot. When the cooldown has elapsed
     * the node transitions OPEN → HALF_OPEN, and exactly one caller receives
     * `true`; every other caller receives `false` until the probe resolves.
     */
    tryAcquireProbe(key: string, nowMs?: number): boolean;
    /** Release an in-flight probe without recording an outcome (e.g. cancellation). */
    cancelProbe(key: string): void;
    /** Record a success: any node returns to CLOSED with a zeroed failure count. */
    recordSuccess(key: string): void;
    /**
     * Record a failure for a node. Consecutive failures reaching the (per error
     * kind) threshold open the circuit; a failed HALF_OPEN probe re-opens it and
     * doubles the cooldown (capped at `maxCooldownMs`).
     */
    recordFailure(key: string, errorKind?: string, nowMs?: number): void;
    /**
     * Incident mode is true when strictly more than half of the supplied active
     * candidates are OPEN — the routing layer should then prefer healthy nodes.
     */
    isIncidentMode(candidateKeys: string[], nowMs?: number): boolean;
    /** Export a sanitized, read-only snapshot for HUD / health endpoints. */
    getSnapshot(nowMs?: number): NodeCircuitBreakerSnapshot;
    /** Reset a single node, or every tracked node when `key` is omitted. */
    reset(key?: string): void;
}
export declare const sharedNodeCircuitBreaker: NodeCircuitBreakerRegistry;
//# sourceMappingURL=circuitBreaker.d.ts.map