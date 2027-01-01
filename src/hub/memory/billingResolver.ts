/**
 * User-declared real billing resolver.
 *
 * Precedence (strict):
 *   1. `model.user_billing_tag` (per-model user override)
 *   2. `provider.billing.userBillingTag` (per-provider user declaration)
 *   3. `'unknown'` fallback (local category -> real free; else conservative pricing heuristic)
 */
import type { ProviderConfig, ProviderModelSpec } from '../types';
import { computeEffectiveBlendedCost } from '../routing/costScorer';
import type { ResolvedBillingInfo, RouterTaskType, UserBillingTag } from './types';

export const DEFAULT_RUN_COST_REF_USD = 0.01;

const ESTIMATED_OUTPUT_TOKENS_BY_TASK: Record<RouterTaskType, number> = {
  coding: 1800,
  refactoring: 2200,
  retrieval: 900,
  analysis: 1200,
  reasoning: 2400,
  web_research: 1200,
  general: 1000,
};

export function isValidUserBillingTag(value: unknown): value is UserBillingTag {
  return (
    value === 'free_verified' ||
    value === 'paid_subscription' ||
    value === 'paid_payg' ||
    value === 'unknown'
  );
}

export function resolveEffectiveBillingTag(
  provider: ProviderConfig,
  model?: ProviderModelSpec,
): UserBillingTag {
  if (model && isValidUserBillingTag(model.user_billing_tag) && model.user_billing_tag !== 'unknown') {
    return model.user_billing_tag;
  }
  const providerTag = provider?.billing?.userBillingTag;
  if (isValidUserBillingTag(providerTag) && providerTag !== 'unknown') {
    return providerTag;
  }
  if (provider?.category === 'local') {
    return 'free_verified';
  }
  return 'unknown';
}

/**
 * Catalog price resolution with legacy alias support.
 * Canonical fields are `price_per_1m_in` / `price_per_1m_out`; legacy catalog
 * snapshots may only expose `input_cost_per_1m` / `output_cost_per_1m`.
 */
export function resolveCatalogPrices(model?: ProviderModelSpec): {
  inPrice?: number;
  outPrice?: number;
} {
  const priced = model as
    | (ProviderModelSpec & { input_cost_per_1m?: number; output_cost_per_1m?: number })
    | undefined;
  const rawIn = priced?.price_per_1m_in ?? priced?.input_cost_per_1m;
  const rawOut = priced?.price_per_1m_out ?? priced?.output_cost_per_1m;
  return {
    inPrice: typeof rawIn === 'number' && Number.isFinite(rawIn) ? rawIn : undefined,
    outPrice: typeof rawOut === 'number' && Number.isFinite(rawOut) ? rawOut : undefined,
  };
}

export function isProviderModelRealFree(
  provider: ProviderConfig,
  model?: ProviderModelSpec,
): boolean {
  const tag = resolveEffectiveBillingTag(provider, model);
  if (tag === 'free_verified') return true;
  if (tag === 'paid_subscription' || tag === 'paid_payg') return false;
  // Unknown legacy fallback: trust local category or explicit zero catalog pricing
  if (provider?.category === 'local') return true;
  if (model?.is_free === true) return true;
  const { inPrice, outPrice } = resolveCatalogPrices(model);
  if (inPrice === 0 && outPrice === 0) return true;
  return false;
}

export function billingBadgeLabel(tag: UserBillingTag): string {
  switch (tag) {
    case 'free_verified':
      return '真免费';
    case 'paid_subscription':
      return '订阅';
    case 'paid_payg':
      return '按量付费';
    default:
      return '未标注';
  }
}

export interface ResolveBillingUtilityInput {
  provider: ProviderConfig;
  model?: ProviderModelSpec;
  taskType?: RouterTaskType;
  estInputTokens?: number;
  expansionRatio?: number;
  cacheHitRate?: number;
  quotaBurnPressure?: number; // 0..1 for paid_subscription
}

export function resolveEffectiveBilling(input: ResolveBillingUtilityInput): ResolvedBillingInfo {
  const { provider, model } = input;
  const tag = resolveEffectiveBillingTag(provider, model);
  const sensitivity =
    typeof provider?.billing?.costSensitivity === 'number' &&
    Number.isFinite(provider.billing.costSensitivity) &&
    provider.billing.costSensitivity >= 0
      ? Math.min(3, provider.billing.costSensitivity)
      : 1.0;

  const estIn = Math.max(0, input.estInputTokens ?? 2000);
  const exp = Math.max(1, input.expansionRatio ?? 4);
  const estOut = ESTIMATED_OUTPUT_TOKENS_BY_TASK[input.taskType ?? 'general'] ?? 1000;

  if (tag === 'free_verified') {
    return {
      tag,
      isRealFree: true,
      isRealPaid: false,
      costSensitivity: sensitivity,
      costUtility: 1.0,
      estimatedRunCostUsd: 0,
    };
  }

  if (tag === 'paid_subscription') {
    const burn = Math.max(0, Math.min(1, input.quotaBurnPressure ?? 0.2));
    const utility = Math.max(0.35, Math.min(0.85, 0.78 * (1 - 0.5 * burn)));
    return {
      tag,
      isRealFree: false,
      isRealPaid: true,
      costSensitivity: sensitivity,
      costUtility: utility,
      estimatedRunCostUsd: 0,
    };
  }

  // Compute real or catalog PAYG cost estimate (canonical + legacy catalog aliases)
  const { inPrice: resolvedIn, outPrice: resolvedOut } = resolveCatalogPrices(model);
  const priceIn = typeof resolvedIn === 'number' && resolvedIn > 0 ? resolvedIn : 0;
  const priceOut = typeof resolvedOut === 'number' && resolvedOut > 0 ? resolvedOut : 0;

  if (tag === 'unknown' && priceIn === 0 && priceOut === 0) {
    // Unverified cloud free-looking provider gets 0.85 (strictly below user-verified free_verified = 1.0)
    return {
      tag,
      isRealFree: model?.is_free === true,
      isRealPaid: false,
      costSensitivity: sensitivity,
      costUtility: 0.85,
      estimatedRunCostUsd: 0,
    };
  }

  const effPriceIn =
    priceIn > 0
      ? priceIn * (1 - Math.max(0, Math.min(1, input.cacheHitRate ?? 0)) * 0.9)
      : tag === 'paid_payg'
        ? 0.5
        : 0;
  const effPriceOut = priceOut > 0 ? priceOut : tag === 'paid_payg' ? 1.5 : 0;
  // Also ensure blended cost helper stays referenced cleanly
  const _blended = computeEffectiveBlendedCost({
    pricePer1mIn: priceIn,
    pricePer1mOut: priceOut,
    cacheHitRate: input.cacheHitRate ?? 0,
    isFree: false,
  });
  void _blended;

  const estimatedRunCostUsd = (estIn * exp * effPriceIn + estOut * effPriceOut) / 1_000_000;
  const costUtility = 1 / (1 + sensitivity * Math.log1p(estimatedRunCostUsd / DEFAULT_RUN_COST_REF_USD));

  return {
    tag,
    isRealFree: false,
    isRealPaid: tag === 'paid_payg' || estimatedRunCostUsd > 0,
    costSensitivity: sensitivity,
    costUtility: Math.max(0.05, Math.min(1, costUtility)),
    estimatedRunCostUsd: Math.round(estimatedRunCostUsd * 1_000_000) / 1_000_000,
  };
}
