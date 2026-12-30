/**
 * Quota preflight gate (track D / phase 1).
 * Combines a provider quota snapshot (balance / remaining credits / daily
 * left-over) with the live AdaptiveRateLimiter state to decide, before a request
 * is spent, whether to proceed, down-weight (warn), or switch away (skip).
 * Also reports a small reset-urgency bonus so routers prefer eating free or
 * rolling quota that is about to expire.
 */
import type { ProviderQuotaSnapshot } from '../types';
import { nextUtcMidnight, type AdaptiveRateLimiter, type RateLimiterKeyState } from './rateLimit';

export type QuotaPreflightDecision = 'proceed' | 'warn' | 'skip';

export interface QuotaPreflightInput {
  /** Provider quota snapshot (balance, remainingToday, 5h window, ...). */
  snapshot: ProviderQuotaSnapshot;
  /** Optional live adaptive limiter folded into the decision as a fallback. */
  limiter?: AdaptiveRateLimiter;
  /** Limiter key (`providerId:accountKey`); defaults to `snapshot.providerId`. */
  key?: string;
  /** Injectable clock (defaults to `Date.now`). */
  now?: number;
  /** Mark the quota as free / rolling-reset budget (enables the urgency bonus). */
  freeOrRollingReset?: boolean;
  /** Explicit reset time (ms epoch) when known outside the snapshot. */
  resetAt?: number;
  /** Warn threshold on usage fraction (0-1). Default 0.8. */
  warnThreshold?: number;
  /** Skip threshold on usage fraction (0-1). Default 0.95. */
  skipThreshold?: number;
  /** Max positive reset-urgency bonus. Default 5. */
  maxResetBonus?: number;
}

export interface QuotaPreflightResult {
  decision: QuotaPreflightDecision;
  reason: string;
  /** Remaining fraction (0-1) when derivable. */
  remainingFraction?: number;
  /** Used fraction (0-1) when derivable. */
  usedFraction?: number;
  /** Reset time in ms epoch when known/derivable. */
  resetAt?: number;
  timeUntilResetMs?: number;
  /** Small positive score (0 when not applicable) for expiring free/rolling quota. */
  resetUrgencyBonus: number;
}

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_RESET_BONUS = 5;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function firstFinite(...values: Array<number | undefined>): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

/** Derive the remaining fraction (0-1) from any window the snapshot exposes. */
function snapshotRemainingFraction(snapshot: ProviderQuotaSnapshot): number | undefined {
  const pct5 = firstFinite(
    snapshot.window5hRemainingPercent,
    snapshot.window5hRemainingPct,
    snapshot.fiveHourWindow?.remainingPercent,
    snapshot.fiveHourWindow?.remainingPct,
    snapshot.rolling5hWindow?.remainingPercent,
    snapshot.rolling5hWindow?.remainingPct,
  );
  const frac5 = firstFinite(
    snapshot.window5hRemainingFraction,
    snapshot.fiveHourWindow?.remainingFraction,
    snapshot.rolling5hWindow?.remainingFraction,
  );
  const pairRemaining = firstFinite(
    snapshot.window5hRemaining,
    snapshot.fiveHourWindow?.remaining,
    snapshot.rolling5hWindow?.remaining,
  );
  const pairLimit = firstFinite(
    snapshot.window5hLimit,
    snapshot.fiveHourWindow?.limit,
    snapshot.rolling5hWindow?.limit,
  );

  if (frac5 !== undefined) return clamp01(frac5);
  if (pct5 !== undefined) return clamp01(pct5 / 100);
  if (pairRemaining !== undefined && pairLimit !== undefined && pairLimit > 0) {
    return clamp01(pairRemaining / pairLimit);
  }
  if (snapshot.remainingFraction !== undefined) return clamp01(snapshot.remainingFraction);
  return undefined;
}

function hasFiveHourWindow(snapshot: ProviderQuotaSnapshot): boolean {
  return (
    firstFinite(
      snapshot.window5hRemainingPercent,
      snapshot.window5hRemainingPct,
      snapshot.window5hRemainingFraction,
      snapshot.window5hRemaining,
      snapshot.fiveHourWindow?.remainingPercent,
      snapshot.fiveHourWindow?.remainingPct,
      snapshot.fiveHourWindow?.remainingFraction,
      snapshot.fiveHourWindow?.remaining,
      snapshot.rolling5hWindow?.remainingPercent,
      snapshot.rolling5hWindow?.remainingPct,
      snapshot.rolling5hWindow?.remainingFraction,
      snapshot.rolling5hWindow?.remaining,
    ) !== undefined
  );
}

/**
 * Decide how a candidate provider should be treated before spending a request.
 * `proceed` keeps it; `warn` down-weights it (>= 80% used or very low quota);
 * `skip` switches away early (>= 95% used, exhausted, or in cooldown).
 */
export function evaluateQuotaPreflight(input: QuotaPreflightInput): QuotaPreflightResult {
  const now = input.now ?? Date.now();
  const snapshot = input.snapshot;

  let remainingFraction = snapshotRemainingFraction(snapshot);

  const hasDaily =
    snapshot.remainingToday !== undefined && snapshot.dailyLimit !== undefined && snapshot.dailyLimit > 0;
  if (remainingFraction === undefined && hasDaily) {
    remainingFraction = clamp01(snapshot.remainingToday / snapshot.dailyLimit);
  }

  const limiterState: RateLimiterKeyState | undefined = input.limiter
    ? input.limiter.getState(input.key ?? snapshot.providerId)
    : undefined;
  if (
    remainingFraction === undefined &&
    limiterState &&
    limiterState.remaining !== undefined &&
    limiterState.limit !== undefined &&
    limiterState.limit > 0
  ) {
    remainingFraction = clamp01(limiterState.remaining / limiterState.limit);
  }

  const usedFraction = remainingFraction !== undefined ? clamp01(1 - remainingFraction) : undefined;
  const warnThreshold = input.warnThreshold ?? 0.8;
  const skipThreshold = input.skipThreshold ?? 0.95;

  let decision: QuotaPreflightDecision = 'proceed';
  let reason = 'within budget';

  const exhausted =
    snapshot.status === 'cooldown' ||
    (typeof snapshot.balance === 'number' && snapshot.balance <= 0) ||
    snapshot.remainingToday === 0 ||
    (remainingFraction !== undefined && remainingFraction <= 0);

  if (exhausted) {
    decision = 'skip';
    reason = 'quota exhausted';
  } else if (usedFraction !== undefined && usedFraction >= skipThreshold) {
    decision = 'skip';
    reason = `usage ${Math.round(usedFraction * 100)}% >= ${Math.round(skipThreshold * 100)}%`;
  } else if (usedFraction !== undefined && usedFraction >= warnThreshold) {
    decision = 'warn';
    reason = `usage ${Math.round(usedFraction * 100)}% >= ${Math.round(warnThreshold * 100)}%`;
  } else if (snapshot.status === 'warn') {
    decision = 'warn';
    reason = 'snapshot warn';
  } else if (
    typeof snapshot.remainingToday === 'number' &&
    snapshot.remainingToday > 0 &&
    snapshot.remainingToday <= 2
  ) {
    decision = 'warn';
    reason = 'low remaining';
  } else if (
    remainingFraction === undefined &&
    limiterState &&
    limiterState.remaining !== undefined &&
    limiterState.remaining > 0 &&
    limiterState.remaining <= 1
  ) {
    decision = 'warn';
    reason = 'low remaining (limiter)';
  }

  // A live rate-limit hold (short-term pacing) is never a hard skip; it only
  // down-weights the provider while the limiter drains the queue.
  if (decision === 'proceed' && limiterState && limiterState.limitedUntil > now) {
    decision = 'warn';
    reason = 'rate limited (pacing)';
  }

  const has5h = hasFiveHourWindow(snapshot);
  const isFreeOrRolling = input.freeOrRollingReset ?? (has5h || hasDaily || snapshot.freeQuota !== undefined);

  let resetAt = input.resetAt;
  if (resetAt === undefined && limiterState?.resetAt !== undefined && limiterState.resetAt > now) {
    resetAt = limiterState.resetAt;
  }
  if (resetAt === undefined) {
    if (hasDaily) resetAt = nextUtcMidnight(now);
    else if (has5h) resetAt = now + FIVE_HOURS_MS;
    else if (isFreeOrRolling) resetAt = nextUtcMidnight(now);
  }

  let resetUrgencyBonus = 0;
  if (isFreeOrRolling && resetAt !== undefined && resetAt > now) {
    const cycle = has5h && !hasDaily ? FIVE_HOURS_MS : DAY_MS;
    const timeUntilReset = resetAt - now;
    const urgency = clamp01(1 - timeUntilReset / cycle);
    // Only reward quota that is genuinely about to roll over.
    if (urgency >= 0.5) {
      const usable = remainingFraction === undefined ? 1 : clamp01(remainingFraction);
      const maxBonus = input.maxResetBonus ?? DEFAULT_MAX_RESET_BONUS;
      resetUrgencyBonus = Math.round(urgency * usable * maxBonus * 1000) / 1000;
    }
  }

  return {
    decision,
    reason,
    ...(remainingFraction !== undefined ? { remainingFraction } : {}),
    ...(usedFraction !== undefined ? { usedFraction } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(resetAt !== undefined ? { timeUntilResetMs: Math.max(0, resetAt - now) } : {}),
    resetUrgencyBonus,
  };
}
