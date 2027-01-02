"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.MULTI_FACTOR_KEYS = exports.DEFAULT_FACTOR_WEIGHTS = exports.DEFAULT_RESET_URGENCY_REF = exports.DEFAULT_TASK_FIT = exports.DEFAULT_HEALTH_NEUTRAL = exports.DEFAULT_LATENCY_STD_REF_MS = exports.DEFAULT_LATENCY_NEUTRAL = exports.DEFAULT_LATENCY_REF_MS = exports.DEFAULT_COST_REF = exports.DEFAULT_OUTPUT_BLEND_WEIGHT = exports.DEFAULT_CACHE_DISCOUNT_FACTOR = void 0;
exports.computeEffectiveBlendedCost = computeEffectiveBlendedCost;
exports.scoreCandidateMultiFactor = scoreCandidateMultiFactor;
// ───────────────────────────── Constants ─────────────────────────────
/** Cache-hit tokens are billed at this fraction of the nominal input price. */
exports.DEFAULT_CACHE_DISCOUNT_FACTOR = 0.1;
/** Output tokens carry a lower volume but dominate cost; blend as `in + 3*out`. */
exports.DEFAULT_OUTPUT_BLEND_WEIGHT = 3;
/** Reference cost (per 1M tokens) for the log-inverse normalization. */
exports.DEFAULT_COST_REF = 1;
/** Reference latency (ms) where the inverse-latency factor equals 0.5. */
exports.DEFAULT_LATENCY_REF_MS = 800;
/** Neutral latency factor for candidates without a latency sample (new nodes). */
exports.DEFAULT_LATENCY_NEUTRAL = 0.6;
/** Reference latency std-dev (ms) for the stability normalization. */
exports.DEFAULT_LATENCY_STD_REF_MS = 150;
/** Neutral success rate / stability used when a candidate has no health sample. */
exports.DEFAULT_HEALTH_NEUTRAL = 0.8;
/** Caller-provided task-fit default (0..1). */
exports.DEFAULT_TASK_FIT = 0.5;
/** Reset-urgency bonus (from the quota preflight) that normalizes to 1.0. */
exports.DEFAULT_RESET_URGENCY_REF = 5;
/**
 * Default weights. `freeTier` is bounded (35) rather than dominant: it stays the
 * single heaviest factor, but 35 < 25 + 30 + 15 + 12 + 8 = 90, so a paid candidate
 * with materially better reliability, health stability, reset urgency and cost can
 * still outrank a free one instead of being mathematically locked out.
 */
exports.DEFAULT_FACTOR_WEIGHTS = {
    freeTier: 35,
    resetUrgency: 25,
    effectiveCostInv: 30,
    latencyInv: 15,
    healthStability: 12,
    taskFit: 8,
};
exports.MULTI_FACTOR_KEYS = [
    'freeTier',
    'resetUrgency',
    'effectiveCostInv',
    'latencyInv',
    'healthStability',
    'taskFit',
];
// ───────────────────────────── Helpers ─────────────────────────────
function isFiniteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
}
function clamp(value, min, max) {
    if (!Number.isFinite(value))
        return min;
    if (value < min)
        return min;
    if (value > max)
        return max;
    return value;
}
function clamp01(value) {
    return clamp(value, 0, 1);
}
function nonNegative(value, fallback) {
    return isFiniteNumber(value) && value >= 0 ? value : fallback;
}
// ───────────────────────────── Effective cost ─────────────────────────────
/**
 * Fold nominal pricing and cache behaviour into the real effective blended cost
 * (per 1M tokens). Free candidates always return exactly 0.
 *
 * `effectiveInput = priceIn * (1 - hitRate * (1 - discount))` discounts only the
 * cache-hit fraction of input tokens; the result is blended with output as
 * `effectiveInput + outputBlendWeight * priceOut`.
 */
function computeEffectiveBlendedCost(input = {}) {
    const source = input ?? {};
    if (source.isFree === true)
        return 0;
    const priceIn = nonNegative(source.pricePer1mIn, 0);
    const priceOut = nonNegative(source.pricePer1mOut, 0);
    if (priceIn === 0 && priceOut === 0)
        return 0;
    const cacheHitRate = clamp01(isFiniteNumber(source.cacheHitRate) ? source.cacheHitRate : 0);
    const discount = clamp01(isFiniteNumber(source.cacheDiscountFactor) ? source.cacheDiscountFactor : exports.DEFAULT_CACHE_DISCOUNT_FACTOR);
    const outputBlendWeight = nonNegative(source.outputBlendWeight, exports.DEFAULT_OUTPUT_BLEND_WEIGHT);
    const effectiveInput = priceIn * (1 - cacheHitRate * (1 - discount));
    return effectiveInput + outputBlendWeight * priceOut;
}
// ───────────────────────────── Factor normalization ─────────────────────────────
function resolveWeights(override) {
    const resolved = { ...exports.DEFAULT_FACTOR_WEIGHTS };
    if (override) {
        for (const key of exports.MULTI_FACTOR_KEYS) {
            const value = override[key];
            if (isFiniteNumber(value) && value >= 0)
                resolved[key] = value;
        }
    }
    return resolved;
}
/** `1 / (1 + log1p(cost / costRef))` — 1 at zero cost, decaying with cost. */
function effectiveCostInverse(effectiveCost, costRef) {
    const ref = costRef > 0 ? costRef : exports.DEFAULT_COST_REF;
    const cost = nonNegative(effectiveCost, 0);
    return 1 / (1 + Math.log1p(cost / ref));
}
/** Neutral 0.6 when no latency sample; otherwise a `ref / (ref + p95)` inverse. */
function latencyInverse(p95LatencyMs) {
    if (!isFiniteNumber(p95LatencyMs) || p95LatencyMs <= 0)
        return exports.DEFAULT_LATENCY_NEUTRAL;
    return exports.DEFAULT_LATENCY_REF_MS / (exports.DEFAULT_LATENCY_REF_MS + p95LatencyMs);
}
/** Success rate damped by latency stability: `success * stdRef / (stdRef + stdDev)`. */
function healthStabilityRaw(recentSuccessRate, latencyStdDevMs) {
    const success = isFiniteNumber(recentSuccessRate) ? clamp01(recentSuccessRate) : exports.DEFAULT_HEALTH_NEUTRAL;
    const stability = isFiniteNumber(latencyStdDevMs) && latencyStdDevMs > 0
        ? exports.DEFAULT_LATENCY_STD_REF_MS / (exports.DEFAULT_LATENCY_STD_REF_MS + latencyStdDevMs)
        : exports.DEFAULT_HEALTH_NEUTRAL;
    return clamp01(success * stability);
}
/** Combine the preflight bonus with the `expiringSoon` flag, then clamp to 0..1. */
function resetUrgencyRaw(resetUrgencyBonus, expiringSoon) {
    const bonusNorm = isFiniteNumber(resetUrgencyBonus) && resetUrgencyBonus > 0
        ? clamp01(resetUrgencyBonus / exports.DEFAULT_RESET_URGENCY_REF)
        : 0;
    const expiringComponent = expiringSoon === true ? 1 : 0;
    return clamp01(bonusNorm + expiringComponent);
}
// ───────────────────────────── Multi-factor scorer ─────────────────────────────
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
function scoreCandidateMultiFactor(input, weights) {
    const source = input ?? {};
    const resolvedWeights = resolveWeights(weights);
    const derivedCost = isFiniteNumber(source.effectiveCost) && source.effectiveCost >= 0
        ? source.effectiveCost
        : computeEffectiveBlendedCost(source);
    const isFree = source.isFree === true || source.freeTier === true || derivedCost === 0;
    const effectiveCost = isFree ? 0 : nonNegative(derivedCost, 0);
    const raw = {
        freeTier: isFree ? 1 : 0,
        resetUrgency: resetUrgencyRaw(source.resetUrgencyBonus, source.expiringSoon),
        effectiveCostInv: effectiveCostInverse(effectiveCost, exports.DEFAULT_COST_REF),
        latencyInv: latencyInverse(source.p95LatencyMs),
        healthStability: healthStabilityRaw(source.recentSuccessRate, source.latencyStdDevMs),
        taskFit: clamp01(isFiniteNumber(source.taskFit) ? source.taskFit : exports.DEFAULT_TASK_FIT),
    };
    const factors = {};
    let totalScore = 0;
    for (const key of exports.MULTI_FACTOR_KEYS) {
        const weight = resolvedWeights[key];
        const contribution = raw[key] * weight;
        factors[key] = { raw: raw[key], weight, contribution };
        totalScore += contribution;
    }
    return { totalScore, effectiveCost, factors };
}
//# sourceMappingURL=costScorer.js.map