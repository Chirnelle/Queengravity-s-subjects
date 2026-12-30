/**
 * Prompt-cache savings ledger (Track C / Phase 2B).
 *
 * Turns provider-reported cache usage ('cached_tokens',
 * 'cache_read_input_tokens', …) into a per-provider and global scoreboard:
 * hit rate, tokens served from cache and the USD those tokens would have cost
 * at the full input price.
 *
 * The tracker is pure in-memory (no I/O, no timers) and its snapshot is
 * desensitized: only aggregate counters per provider are exposed — never
 * prompt text, model ids, credentials or per-request detail.
 */

export interface PromptCacheRecordInput {
  providerId: string;
  modelId?: string;
  /** Prompt size reported for the request (cached tokens are treated as part of it). */
  inputTokens: number;
  /** Prompt tokens served from the provider-side cache. */
  cachedTokens: number;
  /** Tokens billed at the cache-write premium, when the provider reports it. */
  cacheCreationTokens?: number;
  /** Input price in USD per 1M tokens; remembered per provider/model when given. */
  pricePer1mIn?: number;
}

export interface PromptCacheProviderMetrics {
  providerId: string;
  requests: number;
  inputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  tokensSaved: number;
  hitRate: number;
  estimatedUsdSaved: number;
}

export interface PromptCacheTotals {
  requests: number;
  inputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  tokensSaved: number;
  hitRate: number;
  estimatedUsdSaved: number;
}

export interface PromptCacheSnapshot {
  /** Sorted by providerId so snapshots stay stable across reads. */
  providers: PromptCacheProviderMetrics[];
  totals: PromptCacheTotals;
}

/** Conservative placeholder price used until a caller reports the real one. */
export const DEFAULT_PRICE_PER_1M_IN = 1;
const HIT_RATE_DECIMALS = 4;
const USD_DECIMALS = 6;
const USD_PER_TOKEN = 1 / 1_000_000;

function positiveCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/** Cached share of the prompt; clamped so noisy provider reports cannot exceed 1. */
function hitRateOf(cachedTokens: number, inputTokens: number): number {
  const denominator = Math.max(inputTokens, cachedTokens);
  return denominator > 0 ? round(cachedTokens / denominator, HIT_RATE_DECIMALS) : 0;
}

function emptyMetrics(providerId: string): PromptCacheProviderMetrics {
  return {
    providerId,
    requests: 0,
    inputTokens: 0,
    cachedTokens: 0,
    cacheCreationTokens: 0,
    tokensSaved: 0,
    hitRate: 0,
    estimatedUsdSaved: 0,
  };
}

export class PromptCacheSavingsTracker {
  private readonly providers = new Map<string, PromptCacheProviderMetrics>();
  private readonly prices = new Map<string, number>();

  private resolvePrice(providerId: string, modelId: string, reported: unknown): number {
    const key = providerId + '\u0000' + modelId;
    if (typeof reported === 'number' && Number.isFinite(reported) && reported > 0) {
      this.prices.set(key, reported);
      return reported;
    }
    return this.prices.get(key) ?? DEFAULT_PRICE_PER_1M_IN;
  }

  /** Fold one request's cache usage into the ledger and return its provider row. */
  record(input: PromptCacheRecordInput): PromptCacheProviderMetrics {
    const providerId =
      typeof input?.providerId === 'string' && input.providerId.trim() ? input.providerId.trim() : 'unknown';
    const modelId = typeof input?.modelId === 'string' ? input.modelId.trim() : '';
    const inputTokens = positiveCount(input?.inputTokens);
    const cachedTokens = positiveCount(input?.cachedTokens);
    const cacheCreationTokens = positiveCount(input?.cacheCreationTokens);
    const pricePer1mIn = this.resolvePrice(providerId, modelId, input?.pricePer1mIn);

    const next = { ...(this.providers.get(providerId) ?? emptyMetrics(providerId)) };
    next.requests += 1;
    next.inputTokens += inputTokens;
    next.cachedTokens += cachedTokens;
    next.cacheCreationTokens += cacheCreationTokens;
    next.tokensSaved += cachedTokens;
    next.hitRate = hitRateOf(next.cachedTokens, next.inputTokens);
    next.estimatedUsdSaved = round(next.estimatedUsdSaved + cachedTokens * USD_PER_TOKEN * pricePer1mIn, USD_DECIMALS);
    this.providers.set(providerId, next);
    return { ...next };
  }

  /** Metrics for one provider; an unknown provider reports zeroed counters. */
  getProviderMetrics(providerId: string): PromptCacheProviderMetrics {
    const key = typeof providerId === 'string' ? providerId.trim() : '';
    const found = this.providers.get(key);
    return found ? { ...found } : emptyMetrics(key || 'unknown');
  }

  /** Desensitized snapshot: per-provider rows (sorted) plus global totals. */
  getSnapshot(): PromptCacheSnapshot {
    const providers = Array.from(this.providers.values())
      .map((entry) => ({ ...entry }))
      .sort((left, right) => left.providerId.localeCompare(right.providerId));
    const totals: PromptCacheTotals = {
      requests: 0,
      inputTokens: 0,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      tokensSaved: 0,
      hitRate: 0,
      estimatedUsdSaved: 0,
    };
    for (const entry of providers) {
      totals.requests += entry.requests;
      totals.inputTokens += entry.inputTokens;
      totals.cachedTokens += entry.cachedTokens;
      totals.cacheCreationTokens += entry.cacheCreationTokens;
      totals.tokensSaved += entry.tokensSaved;
      totals.estimatedUsdSaved = round(totals.estimatedUsdSaved + entry.estimatedUsdSaved, USD_DECIMALS);
    }
    totals.hitRate = hitRateOf(totals.cachedTokens, totals.inputTokens);
    return { providers, totals };
  }

  /** Drop every counter and remembered price (tests, provider removal). */
  reset(): void {
    this.providers.clear();
    this.prices.clear();
  }
}

/** Process-wide ledger shared by the drivers and the HUD/telemetry routes. */
export const sharedPromptCacheTracker = new PromptCacheSavingsTracker();
