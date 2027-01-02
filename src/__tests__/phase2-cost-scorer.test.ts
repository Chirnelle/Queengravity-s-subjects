import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CACHE_DISCOUNT_FACTOR,
  DEFAULT_FACTOR_WEIGHTS,
  DEFAULT_LATENCY_NEUTRAL,
  DEFAULT_TASK_FIT,
  MULTI_FACTOR_KEYS,
  computeEffectiveBlendedCost,
  scoreCandidateMultiFactor,
  type MultiFactorKey,
} from '../hub/routing/costScorer';

describe('computeEffectiveBlendedCost', () => {
  it('returns 0 for free models regardless of nominal pricing', () => {
    expect(computeEffectiveBlendedCost({ isFree: true, pricePer1mIn: 9, pricePer1mOut: 9 })).toBe(0);
    expect(computeEffectiveBlendedCost({ isFree: true, pricePer1mIn: 0, pricePer1mOut: 0 })).toBe(0);
  });

  it('returns 0 when both prices are zero and treats negative prices as zero', () => {
    expect(computeEffectiveBlendedCost({ pricePer1mIn: 0, pricePer1mOut: 0 })).toBe(0);
    expect(computeEffectiveBlendedCost({ pricePer1mIn: -5, pricePer1mOut: -3 })).toBe(0);
  });

  it('blends nominal pricing as input + 3x output with no cache hits', () => {
    // 2 + 3 * 4 = 14
    expect(computeEffectiveBlendedCost({ pricePer1mIn: 2, pricePer1mOut: 4 })).toBeCloseTo(14, 12);
  });

  it('applies the default 0.1 cache discount to the cache-hit input fraction', () => {
    const fullHit = computeEffectiveBlendedCost({ pricePer1mIn: 2, pricePer1mOut: 4, cacheHitRate: 1 });
    // 2 * (1 - 1 * 0.9) + 3 * 4 = 0.2 + 12 = 12.2
    expect(fullHit).toBeCloseTo(0.2 + 12, 12);

    const halfHit = computeEffectiveBlendedCost({ pricePer1mIn: 2, pricePer1mOut: 4, cacheHitRate: 0.5 });
    // 2 * (1 - 0.5 * 0.9) + 12 = 1.1 + 12 = 13.1
    expect(halfHit).toBeCloseTo(1.1 + 12, 12);
    expect(DEFAULT_CACHE_DISCOUNT_FACTOR).toBe(0.1);
  });

  it('clamps cacheHitRate into 0..1', () => {
    const clampedHigh = computeEffectiveBlendedCost({ pricePer1mIn: 2, pricePer1mOut: 4, cacheHitRate: 2 });
    const clampedLow = computeEffectiveBlendedCost({ pricePer1mIn: 2, pricePer1mOut: 4, cacheHitRate: -1 });
    expect(clampedHigh).toBeCloseTo(12.2, 12);
    expect(clampedLow).toBeCloseTo(14, 12);
  });

  it('honors custom cacheDiscountFactor and outputBlendWeight', () => {
    // discount 0 => cache hits are free at a full hit rate: 0 + 12 = 12
    expect(
      computeEffectiveBlendedCost({
        pricePer1mIn: 2,
        pricePer1mOut: 4,
        cacheHitRate: 1,
        cacheDiscountFactor: 0,
      }),
    ).toBeCloseTo(12, 12);
    // outputBlendWeight 1 => 2 + 4 = 6
    expect(computeEffectiveBlendedCost({ pricePer1mIn: 2, pricePer1mOut: 4, outputBlendWeight: 1 })).toBeCloseTo(6, 12);
  });
});

describe('scoreCandidateMultiFactor — factor shape', () => {
  it('emits all six factors with a self-consistent weighted total', () => {
    const score = scoreCandidateMultiFactor({ isFree: true, p95LatencyMs: 120 });
    expect(Object.keys(score.factors).sort()).toEqual([...MULTI_FACTOR_KEYS].sort());
    let sum = 0;
    for (const key of MULTI_FACTOR_KEYS) {
      const factor = score.factors[key];
      expect(factor.weight).toBe(DEFAULT_FACTOR_WEIGHTS[key]);
      expect(factor.contribution).toBeCloseTo(factor.raw * factor.weight, 12);
      expect(factor.raw).toBeGreaterThanOrEqual(0);
      expect(factor.raw).toBeLessThanOrEqual(1);
      sum += factor.contribution;
    }
    expect(score.totalScore).toBeCloseTo(sum, 12);
    expect(score.effectiveCost).toBe(0);
  });

  it('derives and exposes the effective cost, forcing 0 for free candidates', () => {
    const paid = scoreCandidateMultiFactor({ pricePer1mIn: 2, pricePer1mOut: 4 });
    expect(paid.effectiveCost).toBeCloseTo(14, 12);
    const free = scoreCandidateMultiFactor({ pricePer1mIn: 2, pricePer1mOut: 4, freeTier: true });
    expect(free.effectiveCost).toBe(0);
    expect(free.factors.freeTier.raw).toBe(1);
  });
});

describe('scoreCandidateMultiFactor — free tier dominance', () => {
  it('bounds free-tier weighting so best-case paid can still compete', () => {
    const nonFreeMax =
      DEFAULT_FACTOR_WEIGHTS.resetUrgency +
      DEFAULT_FACTOR_WEIGHTS.effectiveCostInv +
      DEFAULT_FACTOR_WEIGHTS.latencyInv +
      DEFAULT_FACTOR_WEIGHTS.healthStability +
      DEFAULT_FACTOR_WEIGHTS.taskFit;

    // freeTier is the heaviest single factor, but bounded below the non-free total.
    expect(DEFAULT_FACTOR_WEIGHTS.freeTier).toBeLessThan(nonFreeMax);
    expect(DEFAULT_FACTOR_WEIGHTS.freeTier).toBeGreaterThan(DEFAULT_FACTOR_WEIGHTS.effectiveCostInv);

    // A healthy free node still outranks a typical paid node.
    const healthyFree = scoreCandidateMultiFactor({
      isFree: true,
      p95LatencyMs: 300,
      recentSuccessRate: 1,
      latencyStdDevMs: 20,
    });
    const typicalPaid = scoreCandidateMultiFactor({
      pricePer1mIn: 3,
      pricePer1mOut: 15,
      p95LatencyMs: 1200,
      recentSuccessRate: 0.9,
      latencyStdDevMs: 300,
    });
    expect(healthyFree.totalScore).toBeGreaterThan(typicalPaid.totalScore);

    // But an extreme best-case paid node can overtake a maximally degraded slow free node.
    const degradedFree = scoreCandidateMultiFactor({
      isFree: true,
      p95LatencyMs: 10_000,
      recentSuccessRate: 0,
      latencyStdDevMs: 10_000,
    });
    const extremePaid = scoreCandidateMultiFactor({
      pricePer1mIn: 0.0001,
      pricePer1mOut: 0.0001,
      p95LatencyMs: 40,
      recentSuccessRate: 1,
      latencyStdDevMs: 1,
      expiringSoon: true,
      resetUrgencyBonus: 5,
      taskFit: 1,
    });
    expect(extremePaid.totalScore).toBeGreaterThan(degradedFree.totalScore);
    expect(extremePaid.totalScore).toBeLessThanOrEqual(nonFreeMax);
  });
});

describe('scoreCandidateMultiFactor — effectiveCostInv', () => {
  it('is a decreasing log-inverse of the effective cost', () => {
    const cheap = scoreCandidateMultiFactor({ pricePer1mIn: 0.1, pricePer1mOut: 0.1 });
    const pricey = scoreCandidateMultiFactor({ pricePer1mIn: 100, pricePer1mOut: 100 });
    expect(cheap.factors.effectiveCostInv.raw).toBeGreaterThan(pricey.factors.effectiveCostInv.raw);
    expect(cheap.totalScore).toBeGreaterThan(pricey.totalScore);
  });
});

describe('scoreCandidateMultiFactor — latencyInv', () => {
  it('gives a neutral 0.6 factor when there is no latency sample', () => {
    const unknown = scoreCandidateMultiFactor({});
    expect(unknown.factors.latencyInv.raw).toBe(DEFAULT_LATENCY_NEUTRAL);
  });

  it('rewards fast nodes and does not penalize a brand-new node below a very slow one', () => {
    const fast = scoreCandidateMultiFactor({ p95LatencyMs: 100 });
    const unknown = scoreCandidateMultiFactor({});
    const slow = scoreCandidateMultiFactor({ p95LatencyMs: 6000 });
    expect(fast.factors.latencyInv.raw).toBeGreaterThan(DEFAULT_LATENCY_NEUTRAL);
    expect(slow.factors.latencyInv.raw).toBeLessThan(DEFAULT_LATENCY_NEUTRAL);
    expect(unknown.totalScore).toBeGreaterThan(slow.totalScore);
  });
});

describe('scoreCandidateMultiFactor — resetUrgency', () => {
  it('combines the reset-urgency bonus with the expiringSoon flag', () => {
    const idle = scoreCandidateMultiFactor({});
    const expiring = scoreCandidateMultiFactor({ expiringSoon: true });
    const bonus = scoreCandidateMultiFactor({ resetUrgencyBonus: 5 });
    const halfBonus = scoreCandidateMultiFactor({ resetUrgencyBonus: 2.5 });
    const combined = scoreCandidateMultiFactor({ resetUrgencyBonus: 5, expiringSoon: true });

    expect(idle.factors.resetUrgency.raw).toBe(0);
    expect(expiring.factors.resetUrgency.raw).toBe(1);
    expect(bonus.factors.resetUrgency.raw).toBe(1);
    expect(halfBonus.factors.resetUrgency.raw).toBeCloseTo(0.5, 12);
    expect(combined.factors.resetUrgency.raw).toBe(1);
    expect(expiring.totalScore).toBeGreaterThan(idle.totalScore);
  });
});

describe('scoreCandidateMultiFactor — healthStability', () => {
  it('rewards high success rate and low latency variance', () => {
    const healthy = scoreCandidateMultiFactor({ recentSuccessRate: 1, latencyStdDevMs: 0 });
    const flaky = scoreCandidateMultiFactor({ recentSuccessRate: 0.2, latencyStdDevMs: 2000 });
    expect(healthy.factors.healthStability.raw).toBeGreaterThan(flaky.factors.healthStability.raw);
    expect(healthy.totalScore).toBeGreaterThan(flaky.totalScore);
  });
});

describe('scoreCandidateMultiFactor — taskFit and weight overrides', () => {
  it('defaults taskFit to 0.5 and scales with the caller-provided value', () => {
    const defaulted = scoreCandidateMultiFactor({});
    expect(defaulted.factors.taskFit.raw).toBe(DEFAULT_TASK_FIT);
    const perfect = scoreCandidateMultiFactor({ taskFit: 1 });
    expect(perfect.factors.taskFit.raw).toBe(1);
    expect(perfect.totalScore).toBeGreaterThan(defaulted.totalScore);
    expect(scoreCandidateMultiFactor({ taskFit: 5 }).factors.taskFit.raw).toBe(1);
  });

  it('applies validated weight overrides and ignores invalid ones', () => {
    const defaultFree = scoreCandidateMultiFactor({ isFree: true });
    const zeroed = scoreCandidateMultiFactor({ isFree: true }, { freeTier: 0 });
    expect(zeroed.factors.freeTier.weight).toBe(0);
    expect(zeroed.factors.freeTier.contribution).toBe(0);
    expect(zeroed.totalScore).toBeLessThan(defaultFree.totalScore);

    const invalid = scoreCandidateMultiFactor({ isFree: true }, { freeTier: -10 });
    expect(invalid.factors.freeTier.weight).toBe(DEFAULT_FACTOR_WEIGHTS.freeTier);
  });

  it('ranks a cheaper task-fit node above an expensive one when weights all collapse to cost/fit', () => {
    const collapsed: Record<MultiFactorKey, number> = {
      freeTier: 0,
      resetUrgency: 0,
      effectiveCostInv: 100,
      latencyInv: 0,
      healthStability: 0,
      taskFit: 0,
    };
    const cheap = scoreCandidateMultiFactor({ pricePer1mIn: 1, pricePer1mOut: 1 }, collapsed);
    const pricey = scoreCandidateMultiFactor({ pricePer1mIn: 500, pricePer1mOut: 500 }, collapsed);
    expect(cheap.totalScore).toBeGreaterThan(pricey.totalScore);
  });
});
