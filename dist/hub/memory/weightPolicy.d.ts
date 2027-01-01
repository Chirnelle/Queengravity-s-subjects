/**
 * Pluggable dynamic routing WeightPolicy abstraction.
 *
 * Implements:
 *  - `EmaUcbPolicy` (Phase 2 default): Q/R/H/C/L + UCB & idle-decay exploration * P_circuit
 *  - `LinUcbPolicy` (Phase 3 contextual bandit): 8-dim online ridge regression with UCB bonus
 *    bounded by context headroom & capability circuit safety floor.
 */
import type { CapabilityCircuitState, PolicyScoreResult, ResolvedBillingInfo, RouterTaskType, RouterWeightStrategy, RoutingFeatureContext, RunTelemetryRecord, SubagentProfileRecord } from './types';
export interface StrategyWeights {
    wQ: number;
    wR: number;
    wH: number;
    wC: number;
    wL: number;
}
export declare const STRATEGY_WEIGHT_PRESETS: Record<RouterWeightStrategy, StrategyWeights>;
export interface WeightPolicy {
    readonly name: string;
    score(ctx: RoutingFeatureContext, profile: SubagentProfileRecord, contextLimit: number, billing: ResolvedBillingInfo, circuit: CapabilityCircuitState, poolStats: {
        totalTaskSamples: number;
        nowMs: number;
    }): PolicyScoreResult;
    onOutcome?(ctx: RoutingFeatureContext, run: RunTelemetryRecord): void;
}
export declare function computeLatencyUtility(latencyMsEma: number, sampleCount: number, taskType: RouterTaskType): number;
export declare function computeHeadroomUtility(estInputTokens: number, contextLimit: number, taskType: RouterTaskType, expansionEma: number, expansionP90Est: number): number;
export declare class EmaUcbPolicy implements WeightPolicy {
    readonly name = "ema_ucb_v1";
    private readonly beta;
    private readonly idleThresholdMs;
    constructor(options?: {
        beta?: number;
        idleThresholdMs?: number;
    });
    score(ctx: RoutingFeatureContext, profile: SubagentProfileRecord, contextLimit: number, billing: ResolvedBillingInfo, circuit: CapabilityCircuitState, poolStats: {
        totalTaskSamples: number;
        nowMs: number;
    }): PolicyScoreResult;
}
/**
 * Phase 3 lightweight diagonal LinUCB Contextual Bandit (8 features, zero external deps).
 * Falls back smoothly to EmaUcbPolicy priors when arm samples < 5, and always respects
 * headroom + capability circuit multipliers.
 */
export declare class LinUcbPolicy implements WeightPolicy {
    readonly name = "linucb_v1";
    private readonly fallback;
    private readonly arms;
    private readonly alpha;
    private readonly dim;
    constructor(alpha?: number);
    private featurize;
    score(ctx: RoutingFeatureContext, profile: SubagentProfileRecord, contextLimit: number, billing: ResolvedBillingInfo, circuit: CapabilityCircuitState, poolStats: {
        totalTaskSamples: number;
        nowMs: number;
    }): PolicyScoreResult;
    onOutcome(ctx: RoutingFeatureContext, run: RunTelemetryRecord): void;
}
//# sourceMappingURL=weightPolicy.d.ts.map