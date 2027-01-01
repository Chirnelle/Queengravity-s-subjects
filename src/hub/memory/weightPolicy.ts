/**
 * Pluggable dynamic routing WeightPolicy abstraction.
 *
 * Implements:
 *  - `EmaUcbPolicy` (Phase 2 default): Q/R/H/C/L + UCB & idle-decay exploration * P_circuit
 *  - `LinUcbPolicy` (Phase 3 contextual bandit): 8-dim online ridge regression with UCB bonus
 *    bounded by context headroom & capability circuit safety floor.
 */
import type {
  CapabilityCircuitState,
  PolicyScoreResult,
  ResolvedBillingInfo,
  RouterTaskType,
  RouterWeightStrategy,
  RoutingFeatureContext,
  RunTelemetryRecord,
  SubagentProfileRecord,
} from './types';
import { effectiveExpansionRatio } from './contextBudgetGuard';

export interface StrategyWeights {
  wQ: number;
  wR: number;
  wH: number;
  wC: number;
  wL: number;
}

export const STRATEGY_WEIGHT_PRESETS: Record<RouterWeightStrategy, StrategyWeights> = {
  balanced: { wQ: 0.38, wR: 0.28, wH: 0.16, wC: 0.10, wL: 0.08 },
  free_first: { wQ: 0.32, wR: 0.26, wH: 0.16, wC: 0.18, wL: 0.08 },
  quality_first: { wQ: 0.48, wR: 0.26, wH: 0.16, wC: 0.04, wL: 0.06 },
  low_latency: { wQ: 0.30, wR: 0.25, wH: 0.17, wC: 0.08, wL: 0.20 },
};

const LATENCY_REF_MS_BY_TASK: Record<RouterTaskType, number> = {
  retrieval: 12_000,
  analysis: 14_000,
  coding: 30_000,
  refactoring: 32_000,
  reasoning: 45_000,
  web_research: 18_000,
  general: 20_000,
};

export interface WeightPolicy {
  readonly name: string;
  score(
    ctx: RoutingFeatureContext,
    profile: SubagentProfileRecord,
    contextLimit: number,
    billing: ResolvedBillingInfo,
    circuit: CapabilityCircuitState,
    poolStats: { totalTaskSamples: number; nowMs: number },
  ): PolicyScoreResult;
  onOutcome?(ctx: RoutingFeatureContext, run: RunTelemetryRecord): void;
}

function circuitMultiplierFor(circuit: CapabilityCircuitState): number {
  if (circuit.state === 'OPEN') return 0.10;
  if (circuit.state === 'HALF_OPEN') return 0.65;
  return 1.0;
}

export function computeLatencyUtility(
  latencyMsEma: number,
  sampleCount: number,
  taskType: RouterTaskType,
): number {
  if (sampleCount <= 0 || !Number.isFinite(latencyMsEma) || latencyMsEma <= 0) {
    return 0.60; // neutral cold-start latency utility
  }
  const ref = LATENCY_REF_MS_BY_TASK[taskType] ?? 20_000;
  const ratio = latencyMsEma / ref;
  return Math.max(0.05, Math.min(1.0, 1 / (1 + Math.pow(ratio, 1.2))));
}

export function computeHeadroomUtility(
  estInputTokens: number,
  contextLimit: number,
  taskType: RouterTaskType,
  expansionEma: number,
  expansionP90Est: number,
): number {
  if (contextLimit <= 0) return 0.5;
  const exp = effectiveExpansionRatio(taskType, expansionEma, expansionP90Est);
  const predicted = Math.max(1, estInputTokens) * exp;
  return Math.max(0, Math.min(1, 1 - predicted / contextLimit));
}

export class EmaUcbPolicy implements WeightPolicy {
  readonly name = 'ema_ucb_v1';
  private readonly beta: number;
  private readonly idleThresholdMs: number;

  constructor(options: { beta?: number; idleThresholdMs?: number } = {}) {
    this.beta = options.beta ?? 0.05;
    this.idleThresholdMs = options.idleThresholdMs ?? 24 * 60 * 60 * 1000;
  }

  score(
    ctx: RoutingFeatureContext,
    profile: SubagentProfileRecord,
    contextLimit: number,
    billing: ResolvedBillingInfo,
    circuit: CapabilityCircuitState,
    poolStats: { totalTaskSamples: number; nowMs: number },
  ): PolicyScoreResult {
    const w = STRATEGY_WEIGHT_PRESETS[ctx.strategy] ?? STRATEGY_WEIGHT_PRESETS.balanced;

    const quality = Math.max(0, Math.min(1, profile.qualityEma));
    const reliability = Math.max(0, Math.min(1, 1 - profile.capErrorRateEma));
    const headroom = computeHeadroomUtility(
      ctx.estInputTokens,
      contextLimit,
      ctx.taskType,
      profile.expansionEma,
      profile.expansionP90Est,
    );
    const cost = Math.max(0, Math.min(1, billing.costUtility));
    const latency = computeLatencyUtility(profile.latencyMsEma, profile.sampleCount, ctx.taskType);

    const ucbTerm =
      this.beta * Math.sqrt(Math.log(Math.max(0, poolStats.totalTaskSamples) + 2) / (profile.sampleCount + 1));
    const idleBonus =
      profile.lastRunAtMs > 0 && poolStats.nowMs - profile.lastRunAtMs > this.idleThresholdMs
        ? 0.05
        : 0;
    const explore = Math.min(0.12, ucbTerm + idleBonus);
    const circuitMultiplier = circuitMultiplierFor(circuit);

    const rawSum =
      w.wQ * quality +
      w.wR * reliability +
      w.wH * headroom +
      w.wC * cost +
      w.wL * latency +
      explore;
    const weight = Math.round(Math.max(0, rawSum * circuitMultiplier) * 10_000) / 10_000;

    return {
      weight,
      propensity: 1.0,
      components: {
        quality: Math.round(quality * 1000) / 1000,
        reliability: Math.round(reliability * 1000) / 1000,
        headroom: Math.round(headroom * 1000) / 1000,
        cost: Math.round(cost * 1000) / 1000,
        latency: Math.round(latency * 1000) / 1000,
        explore: Math.round(explore * 1000) / 1000,
        circuitMultiplier,
      },
    };
  }
}

/**
 * Phase 3 lightweight diagonal LinUCB Contextual Bandit (8 features, zero external deps).
 * Falls back smoothly to EmaUcbPolicy priors when arm samples < 5, and always respects
 * headroom + capability circuit multipliers.
 */
export class LinUcbPolicy implements WeightPolicy {
  readonly name = 'linucb_v1';
  private readonly fallback = new EmaUcbPolicy();
  private readonly arms = new Map<string, { diagA: number[]; b: number[]; n: number }>();
  private readonly alpha: number;
  private readonly dim = 8;

  constructor(alpha = 0.25) {
    this.alpha = alpha;
  }

  private featurize(
    ctx: RoutingFeatureContext,
    headroom: number,
    cost: number,
    latency: number,
  ): number[] {
    const compNum = ctx.complexity === 'heavy' ? 1 : ctx.complexity === 'medium' ? 0.5 : 0;
    return [
      1,
      Math.min(1, Math.log1p(ctx.estInputTokens / 1000) / 5),
      Math.min(1, ctx.fileCount / 10),
      ctx.isWriteTask ? 1 : 0,
      compNum,
      headroom,
      cost,
      latency,
    ];
  }

  score(
    ctx: RoutingFeatureContext,
    profile: SubagentProfileRecord,
    contextLimit: number,
    billing: ResolvedBillingInfo,
    circuit: CapabilityCircuitState,
    poolStats: { totalTaskSamples: number; nowMs: number },
  ): PolicyScoreResult {
    const base = this.fallback.score(ctx, profile, contextLimit, billing, circuit, poolStats);
    const armKey = `${profile.subagentId}|${ctx.taskType}`;
    const arm = this.arms.get(armKey);
    if (!arm || arm.n < 5) {
      return base;
    }
    const x = this.featurize(ctx, base.components.headroom, base.components.cost, base.components.latency);
    let mean = 0;
    let variance = 0;
    for (let i = 0; i < this.dim; i += 1) {
      const invA = 1 / Math.max(1e-4, arm.diagA[i]);
      mean += (arm.b[i] * invA) * x[i];
      variance += x[i] * x[i] * invA;
    }
    const ucb = Math.max(0, Math.min(1.12, mean + this.alpha * Math.sqrt(Math.max(0, variance))));
    const blended = 0.65 * ucb + 0.35 * (base.weight / Math.max(0.01, base.components.circuitMultiplier));
    return {
      weight: Math.round(Math.max(0, blended * base.components.circuitMultiplier) * 10_000) / 10_000,
      propensity: base.propensity,
      components: base.components,
    };
  }

  onOutcome(ctx: RoutingFeatureContext, run: RunTelemetryRecord): void {
    if (run.qualityScore === null || run.faultLayer === 'infra_transient') return;
    const armKey = `${run.subagentId}|${ctx.taskType}`;
    let arm = this.arms.get(armKey);
    if (!arm) {
      arm = { diagA: new Array(this.dim).fill(1), b: new Array(this.dim).fill(0), n: 0 };
      this.arms.set(armKey, arm);
    }
    const headroom = Math.max(0, 1 - run.peakUtilization);
    const cost = run.estimatedCostUsd > 0 ? 1 / (1 + Math.log1p(run.estimatedCostUsd / 0.01)) : 1;
    const latency = computeLatencyUtility(run.latencyMs, 1, ctx.taskType);
    const x = this.featurize(ctx, headroom, cost, latency);
    for (let i = 0; i < this.dim; i += 1) {
      arm.diagA[i] += x[i] * x[i];
      arm.b[i] += run.qualityScore * x[i];
    }
    arm.n += 1;
  }
}
