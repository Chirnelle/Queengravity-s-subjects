/**
 * Pre-dispatch Context Budget Guard & dynamic execution-time turn/tool caps.
 *
 * Prevents multi-turn tool-calling snowball overflows BEFORE wasting upstream tokens,
 * and scales `maxTurns` and `maxToolOutputChars` according to remaining safe headroom.
 */
import type {
  ContextBudgetDecision,
  ContextBudgetRejection,
  RouterTaskType,
} from './types';

export const DEFAULT_EXPANSION_PRIOR_BY_TASK: Record<RouterTaskType, number> = {
  coding: 6.0,
  refactoring: 6.0,
  retrieval: 8.0,
  analysis: 7.0,
  reasoning: 4.5,
  web_research: 7.0,
  general: 4.0,
};

export interface BudgetGuardInput {
  subagentId: string;
  taskType: RouterTaskType;
  driver: string;
  estInputTokens: number;
  contextLimit: number;
  expansionEma?: number;
  expansionP90Est?: number;
  policyMaxTurnsCap?: number;
  safeContextRatio?: number;  // default 0.75
  clampContextRatio?: number; // default 0.60
  largerAlternativeHint?: { subagentId: string; safeInputTokens: number };
}

export function effectiveExpansionRatio(
  taskType: RouterTaskType,
  expansionEma?: number,
  expansionP90Est?: number,
): number {
  const prior = DEFAULT_EXPANSION_PRIOR_BY_TASK[taskType] ?? 6.0;
  const ema =
    typeof expansionEma === 'number' && Number.isFinite(expansionEma) && expansionEma >= 1
      ? expansionEma
      : prior;
  const p90 =
    typeof expansionP90Est === 'number' && Number.isFinite(expansionP90Est) && expansionP90Est >= ema
      ? expansionP90Est
      : ema * 1.2;
  return Math.max(1.0, 0.7 * ema + 0.3 * p90);
}

export function reservedOutputTokens(contextLimit: number, driver: string): number {
  if (contextLimit <= 0) return 0;
  const base = driver === 'cli_subagent' || driver === 'ide' ? 12_000 : 4096;
  return Math.min(base, Math.floor(contextLimit * 0.25));
}

export function computeSafeInputTokens(
  contextLimit: number,
  driver: string,
  expansionRatio: number,
  safeRatio = 0.75,
): number {
  if (contextLimit <= 0) return 0;
  const safeThreshold = Math.floor(contextLimit * safeRatio) - reservedOutputTokens(contextLimit, driver);
  if (safeThreshold <= 0) return 0;
  return Math.max(512, Math.floor(safeThreshold / Math.max(1, expansionRatio)));
}

export function computeDynamicToolOutputChars(
  contextLimit: number,
  currentContextTokens: number,
  safeRatio = 0.72,
): number {
  if (contextLimit <= 0) return 12_000;
  const remainingTokens = Math.max(0, Math.floor(contextLimit * safeRatio) - Math.max(0, currentContextTokens));
  const rawChars = Math.floor(remainingTokens * 0.15 * 3.2);
  return Math.max(2400, Math.min(24_000, rawChars));
}

export function evaluateContextBudget(input: BudgetGuardInput): ContextBudgetDecision {
  const safeRatio = input.safeContextRatio ?? 0.75;
  const clampRatio = input.clampContextRatio ?? 0.60;
  const policyCap = Math.max(1, Math.min(30, input.policyMaxTurnsCap ?? 12));
  const contextLimit = Math.max(0, Math.floor(input.contextLimit || 0));
  const estInput = Math.max(1, Math.floor(input.estInputTokens || 1));
  const expRatio = effectiveExpansionRatio(input.taskType, input.expansionEma, input.expansionP90Est);

  // Unknown context limit -> allow with conservative defaults
  if (contextLimit <= 0) {
    return {
      action: 'allow',
      predictedPeakTokens: Math.ceil(estInput * expRatio),
      safeThresholdTokens: 0,
      expansionRatioUsed: Math.round(expRatio * 100) / 100,
      maxTurnsBudget: policyCap,
      maxToolOutputChars: 12_000,
    };
  }

  const reserved = reservedOutputTokens(contextLimit, input.driver);
  const predictedPeak = Math.ceil(estInput * expRatio + reserved);
  const safeThreshold = Math.floor(contextLimit * safeRatio);
  const clampThreshold = Math.floor(contextLimit * clampRatio);

  if (predictedPeak > safeThreshold) {
    const recMaxInput = computeSafeInputTokens(contextLimit, input.driver, expRatio, safeRatio);
    const suggestedActions: ContextBudgetRejection['suggested_actions'] = [
      {
        action: 'split_task',
        detail: `Predicted peak context ~${Math.round(predictedPeak / 1000)}k exceeds 75% safety threshold (${Math.round(safeThreshold / 1000)}k / ${Math.round(contextLimit / 1000)}k). Split into smaller subtasks (recommended input <= ${Math.round(recMaxInput / 1000)}k tokens).`,
      },
    ];
    if (input.largerAlternativeHint) {
      suggestedActions.push({
        action: 'compress_first',
        detail: `Dispatch a read-only summary/anchor extraction to ${input.largerAlternativeHint.subagentId} (safe input <= ${Math.round(input.largerAlternativeHint.safeInputTokens / 1000)}k) before editing.`,
      });
    } else {
      suggestedActions.push({
        action: 'compress_first',
        detail: 'Pass narrowed file paths / line ranges instead of broad directory dumps.',
      });
    }

    return {
      action: 'reject_budget',
      predictedPeakTokens: predictedPeak,
      safeThresholdTokens: safeThreshold,
      expansionRatioUsed: Math.round(expRatio * 100) / 100,
      maxTurnsBudget: 0,
      maxToolOutputChars: 2400,
      rejection: {
        ok: false,
        status: 'rejected_budget',
        code: 'PRECHECK_CONTEXT_OVERFLOW_RISK',
        target_subagent: input.subagentId,
        task_type: input.taskType,
        metrics: {
          estimated_input_tokens: estInput,
          historical_expansion_ratio: Math.round(expRatio * 100) / 100,
          predicted_peak_tokens: predictedPeak,
          context_limit: contextLimit,
          safe_threshold_tokens: safeThreshold,
          recommended_max_input_tokens: recMaxInput,
        },
        suggested_actions: suggestedActions,
      },
    };
  }

  const avgTurnGrowth = Math.max(1500, Math.floor((estInput * Math.max(0.5, expRatio - 1)) / 6));
  const computedTurns = Math.floor(Math.max(0, safeThreshold - estInput) / avgTurnGrowth);
  const clamped = predictedPeak > clampThreshold;
  const maxTurnsBudget = clamped
    ? Math.max(3, Math.min(policyCap, Math.min(6, computedTurns || 4)))
    : Math.max(3, Math.min(policyCap, computedTurns || policyCap));
  const maxToolOutputChars = computeDynamicToolOutputChars(
    contextLimit,
    clamped ? Math.floor(estInput * 1.8) : estInput,
  );

  return {
    action: clamped ? 'allow_clamped' : 'allow',
    predictedPeakTokens: predictedPeak,
    safeThresholdTokens: safeThreshold,
    expansionRatioUsed: Math.round(expRatio * 100) / 100,
    maxTurnsBudget,
    maxToolOutputChars,
  };
}
