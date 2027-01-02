/**
 * Track 2C — free-cycle-aware, cache-adjusted effective-cost multi-factor scorer.
 * Pure TypeScript, Node stdlib only; no new dependencies.
 *
 * Two exported entry points:
 *  - `computeEffectiveBlendedCost`: fold nominal per-1M pricing with a historical
 *    cache-hit rate (and a cache discount factor) into the real effective price.
 *  - `scoreCandidateMultiFactor`: combine six normalized dimensions into a single
 *    ranking score, with a bounded (non-dominant) free-tier weight so a genuinely
 *    free node is preferred by default but a paid node with materially better
 *    reliability/health/cost can still win.
 */
/** Cache-hit tokens are billed at this fraction of the nominal input price. */
export declare const DEFAULT_CACHE_DISCOUNT_FACTOR = 0.1;
/** Output tokens carry a lower volume but dominate cost; blend as `in + 3*out`. */
export declare const DEFAULT_OUTPUT_BLEND_WEIGHT = 3;
/** Reference cost (per 1M tokens) for the log-inverse normalization. */
export declare const DEFAULT_COST_REF = 1;
/** Reference latency (ms) where the inverse-latency factor equals 0.5. */
export declare const DEFAULT_LATENCY_REF_MS = 800;
/** Neutral latency factor for candidates without a latency sample (new nodes). */
export declare const DEFAULT_LATENCY_NEUTRAL = 0.6;
/** Reference latency std-dev (ms) for the stability normalization. */
export declare const DEFAULT_LATENCY_STD_REF_MS = 150;
/** Neutral success rate / stability used when a candidate has no health sample. */
export declare const DEFAULT_HEALTH_NEUTRAL = 0.8;
/** Caller-provided task-fit default (0..1). */
export declare const DEFAULT_TASK_FIT = 0.5;
/** Reset-urgency bonus (from the quota preflight) that normalizes to 1.0. */
export declare const DEFAULT_RESET_URGENCY_REF = 5;
export type MultiFactorKey = 'freeTier' | 'resetUrgency' | 'effectiveCostInv' | 'latencyInv' | 'healthStability' | 'taskFit';
export interface MultiFactorWeights {
    freeTier: number;
    resetUrgency: number;
    effectiveCostInv: number;
    latencyInv: number;
    healthStability: number;
    taskFit: number;
}
/**
 * Default weights. `freeTier` is bounded (35) rather than dominant: it stays the
 * single heaviest factor, but 35 < 25 + 30 + 15 + 12 + 8 = 90, so a paid candidate
 * with materially better reliability, health stability, reset urgency and cost can
 * still outrank a free one instead of being mathematically locked out.
 */
export declare const DEFAULT_FACTOR_WEIGHTS: MultiFactorWeights;
export declare const MULTI_FACTOR_KEYS: readonly MultiFactorKey[];
export interface EffectiveCostInput {
    /** Nominal price per 1M input tokens. */
    pricePer1mIn?: number;
    /** Nominal price per 1M output tokens. */
    pricePer1mOut?: number;
    /** Historical cache-hit ratio (0..1). */
    cacheHitRate?: number;
    /** Fraction of the nominal input price billed for cache hits (default 0.1). */
    cacheDiscountFactor?: number;
    /** Output blend weight (default 3). */
    outputBlendWeight?: number;
    /** Force a free candidate (returns 0). */
    isFree?: boolean;
}
export interface CandidateScoreInput extends EffectiveCostInput {
    /** Explicit effective cost override; derived from pricing when omitted. */
    effectiveCost?: number;
    /** Strict-freeness flag (also implied by `isFree` or zero effective cost). */
    freeTier?: boolean;
    /** Positive reset-urgency bonus from the quota preflight (default 0). */
    resetUrgencyBonus?: number;
    /** 5h/day free window or 48h-expiring credits close to reset. */
    expiringSoon?: boolean;
    /** Observed p95 latency in ms; omitted / non-positive → neutral factor. */
    p95LatencyMs?: number;
    /** Recent success rate (0..1). */
    recentSuccessRate?: number;
    /** Latency standard deviation in ms. */
    latencyStdDevMs?: number;
    /** Caller-provided task-fit score (0..1); default 0.5. */
    taskFit?: number;
}
export interface FactorBreakdown {
    raw: number;
    weight: number;
    contribution: number;
}
export interface MultiFactorScore {
    totalScore: number;
    effectiveCost: number;
    factors: Record<MultiFactorKey, FactorBreakdown>;
}
/**
 * Fold nominal pricing and cache behaviour into the real effective blended cost
 * (per 1M tokens). Free candidates always return exactly 0.
 *
 * `effectiveInput = priceIn * (1 - hitRate * (1 - discount))` discounts only the
 * cache-hit fraction of input tokens; the result is blended with output as
 * `effectiveInput + outputBlendWeight * priceOut`.
 */
export declare function computeEffectiveBlendedCost(input?: EffectiveCostInput): number;
/**
 * Score a candidate across six normalized factors and return the weighted total
 * together with the effective cost and a per-factor breakdown.
 *
 * Factors:
 *  - `freeTier`        strict-freeness (largest weight, but bounded/overridable)
 *  - `resetUrgency`    reset-urgency bonus + expiring 5h/day free quota / 48h credits
 *  - `effectiveCostInv` log-inverse of the effective blended cost
 *  - `latencyInv`      inverse of p95 latency (neutral 0.6 with no sample)
 *  - `healthStability` recent success rate damped by latency variance
 *  - `taskFit`         caller-provided task fit (default 0.5)
 */
export declare function scoreCandidateMultiFactor(input: CandidateScoreInput, weights?: Partial<MultiFactorWeights>): MultiFactorScore;
//# sourceMappingURL=costScorer.d.ts.map