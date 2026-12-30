"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.CHEAP_API_MAX_BLENDED_USD_PER_1M = exports.MAX_RECOMMENDED_BLUEPRINTS = exports.STRONG_MIN_NODES = exports.FRAGILE_MAX_NODES = void 0;
exports.buildPoolCoverageReport = buildPoolCoverageReport;
exports.diffCuratedWhitelist = diffCuratedWhitelist;
const types_1 = require("../types");
const freeProviderCatalog_1 = require("../freeProviderCatalog");
const providerAvailability_1 = require("../providerAvailability");
/** Healthy free + CLI nodes below this count is `fragile`. */
exports.FRAGILE_MAX_NODES = 2;
/** Healthy free + CLI nodes at or above this count is `strong`. */
exports.STRONG_MIN_NODES = 4;
exports.MAX_RECOMMENDED_BLUEPRINTS = 5;
/** Blended USD/1M (input + 3x output) at or below this counts as a "cheap" API. */
exports.CHEAP_API_MAX_BLENDED_USD_PER_1M = 1;
/** Compact key used for case/format-insensitive id comparison. */
function normalizeKey(value) {
    return String(value ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
}
/** Trim + drop empties + case-insensitive dedupe (keeps first original casing). */
function sanitizeIdList(list) {
    const out = [];
    if (!Array.isArray(list))
        return out;
    const seen = new Set();
    for (const raw of list) {
        if (typeof raw !== 'string')
            continue;
        const trimmed = raw.trim();
        if (!trimmed)
            continue;
        const key = trimmed.toLowerCase();
        if (seen.has(key))
            continue;
        seen.add(key);
        out.push(trimmed);
    }
    return out;
}
function isCliDriver(driver) {
    return driver === 'cli_subagent' || driver === 'ide';
}
function hasFreeModel(models) {
    if (!Array.isArray(models))
        return false;
    return models.some((model) => {
        if (!model)
            return false;
        if (model.is_free === true)
            return true;
        return model.price_per_1m_in === 0 && model.price_per_1m_out === 0;
    });
}
/** Cheapest blended USD/1M across non-free models; Infinity when none are priced. */
function minBlendedCost(models) {
    if (!Array.isArray(models))
        return Number.POSITIVE_INFINITY;
    let min = Number.POSITIVE_INFINITY;
    for (const model of models) {
        if (!model || model.is_free === true)
            continue;
        const inPrice = typeof model.price_per_1m_in === 'number' ? Math.max(0, model.price_per_1m_in) : undefined;
        const outPrice = typeof model.price_per_1m_out === 'number' ? Math.max(0, model.price_per_1m_out) : undefined;
        if (inPrice === undefined && outPrice === undefined)
            continue;
        const blended = (inPrice ?? 0) + 3 * (outPrice ?? 0);
        if (blended > 0 && blended < min)
            min = blended;
    }
    return min;
}
function isCoolingDown(state, providerId, nowMs) {
    const cooldowns = state?.cooldowns;
    if (!cooldowns || typeof cooldowns !== 'object')
        return false;
    const norm = normalizeKey(providerId);
    if (!norm)
        return false;
    for (const [key, entry] of Object.entries(cooldowns)) {
        if (!entry || typeof entry !== 'object')
            continue;
        const keyNorm = normalizeKey(key);
        if (keyNorm !== norm && !keyNorm.startsWith(`${norm}_`) && !key.startsWith(`${String(providerId).trim()}:`)) {
            continue;
        }
        const untilMs = Date.parse(String(entry.until ?? ''));
        if (Number.isFinite(untilMs) && untilMs > nowMs)
            return true;
    }
    return false;
}
function isTemporarilyUnavailable(state, providerId, nowMs) {
    const effective = (0, providerAvailability_1.getEffectiveProviderAvailability)(providerId, state?.providerAvailability, nowMs);
    return effective?.status === 'unavailable';
}
/** 免卡永久免费 (0) > 周期免费 (1) > 高性价比 (2). */
function blueprintTierRank(blueprint) {
    if (blueprint.tierKind === 'permanent_free' && blueprint.noCardRequired === true)
        return 0;
    if (blueprint.tierKind === 'renewing_credits')
        return 1;
    return 2;
}
function resilienceLevelFor(healthyNodes) {
    if (healthyNodes >= exports.STRONG_MIN_NODES)
        return 'strong';
    if (healthyNodes >= exports.FRAGILE_MAX_NODES)
        return 'adequate';
    return 'fragile';
}
/**
 * Build a desensitized coverage report for the configured provider pool.
 *
 * Purely derived from `providers` + `state` + `blueprints`; no network, no I/O,
 * and no mutation of the inputs.
 */
function buildPoolCoverageReport(input) {
    const providers = Array.isArray(input?.providers) ? input.providers.filter(Boolean) : [];
    const state = (input?.state ?? {});
    const blueprints = Array.isArray(input?.blueprints) ? input.blueprints : [];
    const nowMs = typeof input?.now === 'number' && Number.isFinite(input.now) ? input.now : Date.now();
    const configuredKeys = new Set();
    let enabled = 0;
    let healthyFreeProviders = 0;
    let healthyCliProviders = 0;
    let healthyCheapApiProviders = 0;
    let coolingDown = 0;
    for (const provider of providers) {
        const id = String(provider?.id ?? '').trim();
        if (!id)
            continue;
        configuredKeys.add(normalizeKey(id));
        const blueprint = (0, freeProviderCatalog_1.findFreeProviderBlueprint)(id);
        if (blueprint)
            configuredKeys.add(normalizeKey(blueprint.id));
        if ((0, types_1.isProviderDisabled)(state, id))
            continue;
        enabled += 1;
        const cooling = isCoolingDown(state, id, nowMs);
        if (cooling)
            coolingDown += 1;
        if (cooling || isTemporarilyUnavailable(state, id, nowMs))
            continue;
        if (isCliDriver(provider.driver)) {
            healthyCliProviders += 1;
        }
        else if (hasFreeModel(provider.models)) {
            healthyFreeProviders += 1;
        }
        else if (minBlendedCost(provider.models) <= exports.CHEAP_API_MAX_BLENDED_USD_PER_1M) {
            healthyCheapApiProviders += 1;
        }
    }
    const healthyNodes = healthyFreeProviders + healthyCliProviders;
    const resilienceLevel = resilienceLevelFor(healthyNodes);
    const gaps = [];
    if (enabled === 0) {
        gaps.push('No enabled provider is available for routing; all configured providers are disabled.');
    }
    if (healthyFreeProviders === 0) {
        gaps.push('No healthy free API provider is available as a zero-cost fallback.');
    }
    if (healthyCliProviders === 0) {
        gaps.push('No healthy CLI provider is available.');
    }
    if (healthyNodes === 0) {
        gaps.push('No healthy free or CLI worker is available; the free pool is exhausted.');
    }
    else if (healthyNodes === 1) {
        gaps.push('Only a single healthy free/CLI provider remains; one failure can break routing.');
    }
    if (coolingDown > 0) {
        gaps.push(`${coolingDown} enabled provider(s) are cooling down and temporarily unavailable.`);
    }
    // Exclude providers already configured (matched through their blueprint alias)
    // and providers the user explicitly disabled.
    const excludedKeys = new Set(configuredKeys);
    for (const disabledId of state?.disabledProviders ?? []) {
        if (typeof disabledId !== 'string' || !disabledId.trim())
            continue;
        excludedKeys.add(normalizeKey(disabledId));
        const blueprint = (0, freeProviderCatalog_1.findFreeProviderBlueprint)(disabledId);
        if (blueprint)
            excludedKeys.add(normalizeKey(blueprint.id));
    }
    const recommendedBlueprints = blueprints
        .filter((blueprint) => Boolean(blueprint && blueprint.id))
        .filter((blueprint) => !excludedKeys.has(normalizeKey(blueprint.id)))
        .sort((a, b) => {
        const rankDiff = blueprintTierRank(a) - blueprintTierRank(b);
        return rankDiff !== 0 ? rankDiff : a.id.localeCompare(b.id);
    })
        .slice(0, exports.MAX_RECOMMENDED_BLUEPRINTS)
        .map((blueprint) => ({
        id: blueprint.id,
        label: blueprint.label,
        tierKind: blueprint.tierKind,
        noCardRequired: blueprint.noCardRequired === true,
        consoleUrl: blueprint.authSpec?.consoleUrl ?? '',
    }));
    return {
        counts: {
            totalConfigured: providers.length,
            enabled,
            healthyFreeProviders,
            healthyCliProviders,
            healthyCheapApiProviders,
            coolingDown,
        },
        resilienceLevel,
        gaps,
        recommendedBlueprints,
    };
}
/**
 * Incrementally reconcile a curated model list with the persisted whitelist.
 *
 * Guarantees:
 *   - Existing entries are never silently removed (the user's manual locks in
 *     particular survive verbatim); the diff is purely additive plus advisory
 *     flags.
 *   - Ids flagged `failedIds` are never added and are surfaced via
 *     `toFlagSuspect` instead.
 *   - Pinned manual ids are reported in `keptManual`, never flagged, and always
 *     present in `nextWhitelist`.
 */
function diffCuratedWhitelist(existingWhitelist, curatedIds, options) {
    const existing = sanitizeIdList(existingWhitelist);
    const curated = sanitizeIdList(curatedIds);
    const pinned = sanitizeIdList(options?.pinnedManualIds);
    const failed = sanitizeIdList(options?.failedIds);
    const existingSet = new Set(existing.map((id) => id.toLowerCase()));
    const curatedSet = new Set(curated.map((id) => id.toLowerCase()));
    const pinnedSet = new Set(pinned.map((id) => id.toLowerCase()));
    const failedSet = new Set(failed.map((id) => id.toLowerCase()));
    const toAdd = curated.filter((id) => {
        const key = id.toLowerCase();
        return !existingSet.has(key) && !failedSet.has(key);
    });
    const keptManual = existing.filter((id) => pinnedSet.has(id.toLowerCase()));
    const toFlagSuspect = existing.filter((id) => {
        const key = id.toLowerCase();
        if (pinnedSet.has(key))
            return false;
        return failedSet.has(key) || !curatedSet.has(key);
    });
    const nextWhitelist = [...existing];
    const nextSet = new Set(nextWhitelist.map((id) => id.toLowerCase()));
    const append = (id) => {
        const key = id.toLowerCase();
        if (nextSet.has(key))
            return;
        nextSet.add(key);
        nextWhitelist.push(id);
    };
    for (const id of toAdd)
        append(id);
    // Never silently drop a user-locked manual model, even if it is missing from
    // the current whitelist snapshot.
    for (const id of pinned)
        append(id);
    return { toAdd, toFlagSuspect, keptManual, nextWhitelist };
}
//# sourceMappingURL=poolAuditor.js.map