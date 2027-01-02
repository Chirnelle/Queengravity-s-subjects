"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEFAULT_TEMP_BOOST_TTL_MS = exports.MAX_TEMP_BOOST = exports.TEMP_BOOST_LEVEL_VALUES = exports.QUOTA_TIER_LABELS = exports.QUOTA_TIER_BASE_SCORES = void 0;
exports.hasRollingQuotaWindow = hasRollingQuotaWindow;
exports.hasActiveDailyAllowance = hasActiveDailyAllowance;
exports.isCliGiftedCreditsProvider = isCliGiftedCreditsProvider;
exports.resolveQuotaTier = resolveQuotaTier;
exports.resolveActiveTemporaryBoost = resolveActiveTemporaryBoost;
exports.pruneExpiredTemporaryBoosts = pruneExpiredTemporaryBoosts;
const billingResolver_1 = require("../memory/billingResolver");
exports.QUOTA_TIER_BASE_SCORES = {
    daily_allowance: 60,
    free_credits: 35,
    paid_rolling: 18,
    paid_payg: 8,
    unavailable: -1000,
};
exports.QUOTA_TIER_LABELS = {
    daily_allowance: '每日限额',
    free_credits: '免费积分',
    paid_rolling: '滚动付费',
    paid_payg: '按量付费',
    unavailable: '不可用',
};
exports.TEMP_BOOST_LEVEL_VALUES = { high: 45, max: 75 };
exports.MAX_TEMP_BOOST = 80;
exports.DEFAULT_TEMP_BOOST_TTL_MS = 30 * 60 * 1000;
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
function firstFiniteNumber(...values) {
    for (const value of values) {
        if (isFiniteNumber(value))
            return value;
    }
    return undefined;
}
/** True when the snapshot exposes any finite numeric rolling 5h window field. */
function hasRollingQuotaWindow(quota) {
    if (!quota || typeof quota !== 'object')
        return false;
    const fiveHour = quota.fiveHourWindow;
    const rolling = quota.rolling5hWindow;
    const found = firstFiniteNumber(quota.window5hRemainingPct, quota.window5hRemainingPercent, quota.window5hRemainingFraction, quota.window5hRemaining, quota.window5hLimit, fiveHour?.remainingPct, fiveHour?.remainingPercent, fiveHour?.remainingFraction, fiveHour?.remaining, fiveHour?.limit, rolling?.remainingPct, rolling?.remainingPercent, rolling?.remainingFraction, rolling?.remaining, rolling?.limit);
    return found !== undefined;
}
/**
 * True when the candidate has a daily-resetting allowance (free or paid).
 * Deliberately ignores 5h rolling windows (`window5h*`, `fiveHourWindow`,
 * `rolling5hWindow`): those are `paid_rolling`, never `daily_allowance`.
 */
function hasActiveDailyAllowance(input) {
    if (input.isWorkbuddyFreeModel === true && input.workbuddyFreeQuotaExhausted !== true) {
        return true;
    }
    const quota = input.quota;
    if (quota &&
        isFiniteNumber(quota.dailyLimit) &&
        quota.dailyLimit > 0 &&
        (typeof quota.remainingToday !== 'number' || quota.remainingToday > 0)) {
        return true;
    }
    if (input.provider?.billing?.hasDailyAllowance === true &&
        quota?.status !== 'cooldown' &&
        quota?.remainingToday !== 0) {
        return true;
    }
    // Only the three strict daily-allowance signals above qualify. Rate-limited
    // APIs and 5h rolling paid windows are deliberately NOT daily allowances.
    return false;
}
/**
 * True when a CLI/IDE provider's credits are gifted (free) rather than paid.
 * WorkBuddy / Qoder / Trae CLI credits default to gifted unless the user
 * explicitly declared a paid origin or paid billing tag.
 */
function isCliGiftedCreditsProvider(provider) {
    if (!provider || (provider.driver !== 'cli_subagent' && provider.driver !== 'ide')) {
        return false;
    }
    const billing = provider.billing;
    if (billing?.creditOrigin === 'paid')
        return false;
    if (billing?.creditOrigin === 'gifted')
        return true;
    if (billing?.userBillingTag === 'paid_payg' ||
        billing?.userBillingTag === 'paid_subscription') {
        return false;
    }
    return true;
}
function buildResolvedTier(quotaTier, extras = {}) {
    return {
        quotaTier,
        label: exports.QUOTA_TIER_LABELS[quotaTier],
        baseScore: extras.baseScore ?? exports.QUOTA_TIER_BASE_SCORES[quotaTier],
        expiringBonus: extras.expiringBonus ?? 0,
        dailyUrgencyBonus: extras.dailyUrgencyBonus ?? 0,
        rollingUrgencyBonus: extras.rollingUrgencyBonus ?? 0,
    };
}
/**
 * Resolve the routing quota tier for a provider/model candidate.
 * Priority: daily allowance > free credits > paid rolling > fixed PAYG.
 */
function resolveQuotaTier(input) {
    const { provider, model, quota } = input;
    const resetUrgency = isFiniteNumber(input.resetUrgencyBonus) ? input.resetUrgencyBonus : 0;
    if (hasActiveDailyAllowance({
        provider,
        model,
        quota,
        isWorkbuddyFreeModel: input.isWorkbuddyFreeModel,
        workbuddyFreeQuotaExhausted: input.workbuddyFreeQuotaExhausted,
    })) {
        return buildResolvedTier('daily_allowance', {
            baseScore: 60,
            dailyUrgencyBonus: clamp(resetUrgency, 0, 8),
        });
    }
    const expiringSoonFromQuota = Array.isArray(quota?.expiringSoon) &&
        quota.expiringSoon.some((entry) => entry && entry.amount > 0 && entry.daysLeft <= 2);
    // Branch 2a: non-CLI zero-burn free / local (e.g. ollama, free-tier API).
    const nonCliFree = provider.driver !== 'cli_subagent' &&
        provider.driver !== 'ide' &&
        (model
            ? (0, billingResolver_1.isProviderModelRealFree)(provider, model)
            : provider?.billing?.userBillingTag === 'free_verified' || provider?.category === 'local');
    if (nonCliFree) {
        return buildResolvedTier('free_credits', {
            baseScore: 42,
            expiringBonus: expiringSoonFromQuota ? 10 : 0,
        });
    }
    // Branch 2b: CLI gifted credits (WorkBuddy / Qoder / Trae) or explicitly free CLI model.
    const cliFree = isCliGiftedCreditsProvider(provider) ||
        (model
            ? (0, billingResolver_1.isProviderModelRealFree)(provider, model)
            : provider?.billing?.userBillingTag === 'free_verified');
    if (cliFree) {
        const expiringBonus = input.workbuddyHasExpiringCredits === true || expiringSoonFromQuota ? 10 : 0;
        return buildResolvedTier('free_credits', { baseScore: 35, expiringBonus });
    }
    const providerIdLower = typeof provider?.id === 'string' ? provider.id.toLowerCase() : '';
    if (hasRollingQuotaWindow(quota) ||
        provider?.billing?.userBillingTag === 'paid_subscription' ||
        providerIdLower.includes('opencode')) {
        return buildResolvedTier('paid_rolling', {
            baseScore: 18,
            rollingUrgencyBonus: clamp((input.resetUrgencyBonus ?? 0) * 0.5, 0, 3),
        });
    }
    return buildResolvedTier('paid_payg', { baseScore: 8 });
}
function normalizeBoostProviderId(providerId) {
    const lower = providerId.trim().toLowerCase();
    const colon = lower.indexOf(':');
    const base = colon >= 0 ? lower.slice(0, colon).trim() : lower;
    if (!base)
        return '';
    if (base === 'workbuddy' || base === 'workbuddy_cli' || base === 'workbuddy:active' || base === 'wb-cn' || base === 'cn') {
        return 'workbuddy-cn';
    }
    if (base === 'wb-intl' || base === 'intl')
        return 'workbuddy-intl';
    return base;
}
function isBoostActive(entry, now) {
    if (!entry || typeof entry !== 'object')
        return false;
    if (typeof entry.expiresAt === 'number' && entry.expiresAt <= now)
        return false;
    return true;
}
/**
 * Resolve the highest active temporary boost for a provider at `now`.
 * Provider ids match case-insensitively (with `:model` suffixes stripped and
 * legacy WorkBuddy aliases canonicalized).
 */
function resolveActiveTemporaryBoost(boosts, providerId, now) {
    if (!Array.isArray(boosts) || boosts.length === 0)
        return { boost: 0 };
    const target = normalizeBoostProviderId(providerId);
    if (!target)
        return { boost: 0 };
    let best = null;
    for (const entry of boosts) {
        if (!isBoostActive(entry, now))
            continue;
        if (typeof entry.providerId !== 'string')
            continue;
        if (normalizeBoostProviderId(entry.providerId) !== target)
            continue;
        const boost = clamp(isFiniteNumber(entry.boost) ? entry.boost : 0, 0, exports.MAX_TEMP_BOOST);
        if (!best || boost > best.boost) {
            best = {
                boost,
                ...(typeof entry.reason === 'string' && entry.reason.trim()
                    ? { reason: entry.reason }
                    : {}),
            };
        }
    }
    return best ?? { boost: 0 };
}
/** Keep only active temporary boosts (`expiresAt` unset or in the future). */
function pruneExpiredTemporaryBoosts(boosts, now) {
    if (!Array.isArray(boosts))
        return [];
    return boosts.filter((entry) => isBoostActive(entry, now));
}
//# sourceMappingURL=quotaTierResolver.js.map