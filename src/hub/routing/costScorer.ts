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

// ───────────────────────────── Constants ─────────────────────────────

/** Cache-hit tokens are billed at this fraction of the nominal input price. */
export const DEFAULT_CACHE_DISCOUNT_FACTOR = 0.1;
/** Output tokens carry a lower volume but dominate cost; blend as `in + 3*out`. */
export const DEFAULT_OUTPUT_BLEND_WEIGHT = 3;
/** Reference cost (per 1M tokens) for the log-inverse normalization. */
export const DEFAULT_COST_REF = 1;
/** Reference latency (ms) where the inverse-latency factor equals 0.5. */
export const DEFAULT_LATENCY_REF_MS = 800;
/** Neutral latency factor for candidates without a latency sample (new nodes). */
export const DEFAULT_LATENCY_NEUTRAL = 0.6;
/** Reference latency std-dev (ms) for the stability normalization. */
export const DEFAULT_LATENCY_STD_REF_MS = 150;
/** Neutral success rate / stability used when a candidate has no health sample. */
export const DEFAULT_HEALTH_NEUTRAL = 0.8;
/** Caller-provided task-fit default (0..1). */
export const DEFAULT_TASK_FIT = 0.5;
/** Reset-urgency bonus (from the quota preflight) that normalizes to 1.0. */
export const DEFAULT_RESET_URGENCY_REF = 5;

// ───────────────────────────── Types ─────────────────────────────

export type MultiFactorKey =
  | 'freeTier'
  | 'resetUrgency'
  | 'effectiveCostInv'
  | 'latencyInv'
  | 'healthStability'
  | 'taskFit';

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
export const DEFAULT_FACTOR_WEIGHTS: MultiFactorWeights = {
  freeTier: 35,
  resetUrgency: 25,
  effectiveCostInv: 30,
  latencyInv: 15,
  healthStability: 12,
  taskFit: 8,
};

export const MULTI_FACTOR_KEYS: readonly MultiFactorKey[] = [
  'freeTier',
  'resetUrgency',
  'effectiveCostInv',
  'latencyInv',
  'healthStability',
  'taskFit',
];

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

// ───────────────────────────── Helpers ─────────────────────────────

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

function nonNegative(value: unknown, fallback: number): number {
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
export function computeEffectiveBlendedCost(input: EffectiveCostInput = {}): number {
  const source = input ?? {};
  if (source.isFree === true) return 0;

  const priceIn = nonNegative(source.pricePer1mIn, 0);
  const priceOut = nonNegative(source.pricePer1mOut, 0);
  if (priceIn === 0 && priceOut === 0) return 0;

  const cacheHitRate = clamp01(isFiniteNumber(source.cacheHitRate) ? source.cacheHitRate : 0);
  const discount = clamp01(
    isFiniteNumber(source.cacheDiscountFactor) ? source.cacheDiscountFactor : DEFAULT_CACHE_DISCOUNT_FACTOR,
  );
  const outputBlendWeight = nonNegative(source.outputBlendWeight, DEFAULT_OUTPUT_BLEND_WEIGHT);

  const effectiveInput = priceIn * (1 - cacheHitRate * (1 - discount));
  return effectiveInput + outputBlendWeight * priceOut;
}

// ───────────────────────────── Factor normalization ─────────────────────────────

function resolveWeights(override?: Partial<MultiFactorWeights>): MultiFactorWeights {
  const resolved: MultiFactorWeights = { ...DEFAULT_FACTOR_WEIGHTS };
  if (override) {
    for (const key of MULTI_FACTOR_KEYS) {
      const value = override[key];
      if (isFiniteNumber(value) && value >= 0) resolved[key] = value;
    }
  }
  return resolved;
}

/** `1 / (1 + log1p(cost / costRef))` — 1 at zero cost, decaying with cost. */
function effectiveCostInverse(effectiveCost: number, costRef: number): number {
  const ref = costRef > 0 ? costRef : DEFAULT_COST_REF;
  const cost = nonNegative(effectiveCost, 0);
  return 1 / (1 + Math.log1p(cost / ref));
}

/** Neutral 0.6 when no latency sample; otherwise a `ref / (ref + p95)` inverse. */
function latencyInverse(p95LatencyMs: number | undefined): number {
  if (!isFiniteNumber(p95LatencyMs) || p95LatencyMs <= 0) return DEFAULT_LATENCY_NEUTRAL;
  return DEFAULT_LATENCY_REF_MS / (DEFAULT_LATENCY_REF_MS + p95LatencyMs);
}

/** Success rate damped by latency stability: `success * stdRef / (stdRef + stdDev)`. */
function healthStabilityRaw(recentSuccessRate: number | undefined, latencyStdDevMs: number | undefined): number {
  const success = isFiniteNumber(recentSuccessRate) ? clamp01(recentSuccessRate) : DEFAULT_HEALTH_NEUTRAL;
  const stability =
    isFiniteNumber(latencyStdDevMs) && latencyStdDevMs > 0
      ? DEFAULT_LATENCY_STD_REF_MS / (DEFAULT_LATENCY_STD_REF_MS + latencyStdDevMs)
      : DEFAULT_HEALTH_NEUTRAL;
  return clamp01(success * stability);
}

/** Combine the preflight bonus with the `expiringSoon` flag, then clamp to 0..1. */
function resetUrgencyRaw(resetUrgencyBonus: number | undefined, expiringSoon: boolean | undefined): number {
  const bonusNorm =
    isFiniteNumber(resetUrgencyBonus) && resetUrgencyBonus > 0
      ? clamp01(resetUrgencyBonus / DEFAULT_RESET_URGENCY_REF)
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
export function scoreCandidateMultiFactor(
  input: CandidateScoreInput,
  weights?: Partial<MultiFactorWeights>,
): MultiFactorScore {
  const source = input ?? {};
  const resolvedWeights = resolveWeights(weights);

  const derivedCost =
    isFiniteNumber(source.effectiveCost) && source.effectiveCost >= 0
      ? source.effectiveCost
      : computeEffectiveBlendedCost(source);
  const isFree = source.isFree === true || source.freeTier === true || derivedCost === 0;
  const effectiveCost = isFree ? 0 : nonNegative(derivedCost, 0);

  const raw: Record<MultiFactorKey, number> = {
    freeTier: isFree ? 1 : 0,
    resetUrgency: resetUrgencyRaw(source.resetUrgencyBonus, source.expiringSoon),
    effectiveCostInv: effectiveCostInverse(effectiveCost, DEFAULT_COST_REF),
    latencyInv: latencyInverse(source.p95LatencyMs),
    healthStability: healthStabilityRaw(source.recentSuccessRate, source.latencyStdDevMs),
    taskFit: clamp01(isFiniteNumber(source.taskFit) ? source.taskFit : DEFAULT_TASK_FIT),
  };

  const factors = {} as Record<MultiFactorKey, FactorBreakdown>;
  let totalScore = 0;
  for (const key of MULTI_FACTOR_KEYS) {
    const weight = resolvedWeights[key];
    const contribution = raw[key] * weight;
    factors[key] = { raw: raw[key], weight, contribution };
    totalScore += contribution;
  }

  return { totalScore, effectiveCost, factors };
}
