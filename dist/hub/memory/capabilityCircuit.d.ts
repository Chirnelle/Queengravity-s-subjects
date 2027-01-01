/**
 * Persistent L2 Capability Circuit Breaker (SQLite-backed).
 *
 * Strictly decoupled from L1 transport/network circuit breaker (`sharedNodeCircuitBreaker`):
 *  - Only reacts to L2 `capability_failure` on `<subagentId>|<taskType>`.
 *  - 3 consecutive capability failures -> OPEN (10 min cooldown, exponential backoff cap 60 min).
 *  - OPEN -> HALF_OPEN after cooldown elapses -> single probe -> CLOSED on success or OPEN (x2) on failure.
 *  - L1 `infra_transient` NEVER increments L2 failure counts.
 */
import type { SqliteDbHandle } from './sqliteAdapter';
import type { CapabilityCircuitState, FaultLayer, RouterTaskType } from './types';
export declare const L2_FAILURE_THRESHOLD = 3;
export declare const L2_BASE_COOLDOWN_MS: number;
export declare const L2_MAX_COOLDOWN_MS: number;
export declare function circuitKeyFor(subagentId: string, taskType: RouterTaskType | '*'): string;
export declare class CapabilityCircuitBreaker {
    private readonly db;
    private readonly options;
    constructor(db: SqliteDbHandle, options?: {
        threshold?: number;
        baseCooldownMs?: number;
        maxCooldownMs?: number;
    });
    private get threshold();
    private get baseCooldownMs();
    private get maxCooldownMs();
    evaluate(subagentId: string, taskType: RouterTaskType, nowMs?: number): CapabilityCircuitState;
    weightMultiplier(state: CapabilityCircuitState): number;
    recordOutcome(subagentId: string, taskType: RouterTaskType, faultLayer: FaultLayer | null, errorType: string | null, nowMs?: number): CapabilityCircuitState;
    listOpenOrHalfOpen(nowMs?: number): CapabilityCircuitState[];
    reset(subagentId?: string): void;
    private save;
}
//# sourceMappingURL=capabilityCircuit.d.ts.map