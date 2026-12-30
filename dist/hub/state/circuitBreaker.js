"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.sharedNodeCircuitBreaker = exports.NodeCircuitBreakerRegistry = exports.DEFAULT_CIRCUIT_MAX_COOLDOWN_MS = void 0;
/** Exponential backoff ceiling — 30 minutes. */
exports.DEFAULT_CIRCUIT_MAX_COOLDOWN_MS = 30 * 60 * 1000;
const DEFAULT_OPTIONS = {
    thresholdByKind: {},
    defaultThreshold: 3,
    baseCooldownMs: 30000,
    maxCooldownMs: exports.DEFAULT_CIRCUIT_MAX_COOLDOWN_MS,
    backoffFactor: 2,
};
class NodeCircuitBreakerRegistry {
    constructor(options = {}, now = Date.now) {
        this.records = new Map();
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
    thresholdFor(errorKind) {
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
    refresh(record, nowMs) {
        if (record.state === 'OPEN' && nowMs - record.openedAt >= record.cooldownMs) {
            record.state = 'HALF_OPEN';
            record.probing = false;
        }
    }
    /** Whether a normal (non-probe) request may be dispatched to the node. */
    isAvailable(key, nowMs = this.now()) {
        const record = this.records.get(key);
        if (!record)
            return true;
        this.refresh(record, nowMs);
        return record.state === 'CLOSED';
    }
    /** Current (time-refreshed) state of a node; unknown nodes are CLOSED. */
    getState(key, nowMs = this.now()) {
        const record = this.records.get(key);
        if (!record)
            return 'CLOSED';
        this.refresh(record, nowMs);
        return record.state;
    }
    /**
     * Try to win the single HALF_OPEN probe slot. When the cooldown has elapsed
     * the node transitions OPEN → HALF_OPEN, and exactly one caller receives
     * `true`; every other caller receives `false` until the probe resolves.
     */
    tryAcquireProbe(key, nowMs = this.now()) {
        const record = this.records.get(key);
        if (!record)
            return false;
        this.refresh(record, nowMs);
        if (record.state !== 'HALF_OPEN' || record.probing)
            return false;
        record.probing = true;
        return true;
    }
    /** Release an in-flight probe without recording an outcome (e.g. cancellation). */
    cancelProbe(key) {
        const record = this.records.get(key);
        if (record)
            record.probing = false;
    }
    /** Record a success: any node returns to CLOSED with a zeroed failure count. */
    recordSuccess(key) {
        this.records.delete(key);
    }
    /**
     * Record a failure for a node. Consecutive failures reaching the (per error
     * kind) threshold open the circuit; a failed HALF_OPEN probe re-opens it and
     * doubles the cooldown (capped at `maxCooldownMs`).
     */
    recordFailure(key, errorKind, nowMs = this.now()) {
        const record = this.records.get(key) ?? {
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
            record.cooldownMs = Math.min(record.cooldownMs * this.options.backoffFactor, this.options.maxCooldownMs);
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
    isIncidentMode(candidateKeys, nowMs = this.now()) {
        if (!Array.isArray(candidateKeys) || candidateKeys.length === 0)
            return false;
        let openCount = 0;
        for (const key of candidateKeys) {
            const record = this.records.get(key);
            if (!record)
                continue;
            this.refresh(record, nowMs);
            if (record.state === 'OPEN')
                openCount += 1;
        }
        return openCount / candidateKeys.length > 0.5;
    }
    /** Export a sanitized, read-only snapshot for HUD / health endpoints. */
    getSnapshot(nowMs = this.now()) {
        const entries = [];
        let closed = 0;
        let open = 0;
        let halfOpen = 0;
        for (const [key, record] of this.records) {
            this.refresh(record, nowMs);
            if (record.state === 'CLOSED')
                closed += 1;
            else if (record.state === 'OPEN')
                open += 1;
            else
                halfOpen += 1;
            const retryAfterMs = record.state === 'OPEN'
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
            incidentMode: this.isIncidentMode(entries.map((entry) => entry.key), nowMs),
            entries,
        };
    }
    /** Reset a single node, or every tracked node when `key` is omitted. */
    reset(key) {
        if (key === undefined) {
            this.records.clear();
            return;
        }
        this.records.delete(key);
    }
}
exports.NodeCircuitBreakerRegistry = NodeCircuitBreakerRegistry;
exports.sharedNodeCircuitBreaker = new NodeCircuitBreakerRegistry();
//# sourceMappingURL=circuitBreaker.js.map