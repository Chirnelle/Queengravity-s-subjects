"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEFAULT_WEIGHT_PROFILES = exports.DEFAULT_COST_REF = void 0;
exports.canonicalProviderId = canonicalProviderId;
exports.getWorkbuddySourceOrder = getWorkbuddySourceOrder;
exports.computeContextBudget = computeContextBudget;
exports.isUnsupportedSubagentModel = isUnsupportedSubagentModel;
exports.computeRecentModelHealthPenalty = computeRecentModelHealthPenalty;
exports.computeMemoryFusionAdjustments = computeMemoryFusionAdjustments;
exports.rankCandidatesWithBreakdown = rankCandidatesWithBreakdown;
exports.rankCandidates = rankCandidates;
exports.rankFreeThenCheapNodes = rankFreeThenCheapNodes;
exports.diagnoseProviderPriority = diagnoseProviderPriority;
exports.getProviderPriorityEffectiveStatus = getProviderPriorityEffectiveStatus;
exports.resolveRoutingPlan = resolveRoutingPlan;
exports.buildPlanCandidates = buildPlanCandidates;
exports.computeProviderPrioritySnapshot = computeProviderPrioritySnapshot;
const quotaTierResolver_1 = require("./routing/quotaTierResolver");
const circuitBreaker_1 = require("./state/circuitBreaker");
const rateLimit_1 = require("./quota/rateLimit");
const preflight_1 = require("./quota/preflight");
const types_1 = require("./types");
const costRouter_1 = require("./costRouter");
const workbuddyProfiles_1 = require("./workbuddyProfiles");
const contractV1_1 = require("./contractV1");
const qoderTraeCli_1 = require("./drivers/qoderTraeCli");
const taskClassifier_1 = require("./routing/taskClassifier");
const costScorer_1 = require("./routing/costScorer");
const cacheMetrics_1 = require("./quota/cacheMetrics");
const providerAvailability_1 = require("./providerAvailability");
exports.DEFAULT_COST_REF = 1;
exports.DEFAULT_WEIGHT_PROFILES = {
    free_first: { preferApi: 120, preferCli: 80, isFree: 100, isExpiring: 35, providerPriority: 20, costScore: 10, paidFamilyPenalty: 8 },
    free_then_cheap: { preferApi: 120, preferCli: 80, isFree: 65, isExpiring: 30, providerPriority: 30, costScore: 35, paidFamilyPenalty: 10 },
    cheap_workhorse: { preferApi: 120, preferCli: 80, isFree: 20, isExpiring: 60, providerPriority: 15, costScore: 30, paidFamilyPenalty: 8 },
    geminiTeam: { preferApi: 0, preferCli: 0, isFree: 50, isExpiring: 0, providerPriority: 30, costScore: 20, paidFamilyPenalty: 0 },
    single_target: { preferApi: 0, preferCli: 0, isFree: 0, isExpiring: 0, providerPriority: 100, costScore: 0, paidFamilyPenalty: 0 },
};
const DEFAULT_CONFIGS = {
    providers: { version: 1, providers: [] },
    tiers: { version: 1, tiers: {} },
};
const DEFAULT_STRATEGIES = new Set([
    'free_first',
    'free_then_cheap',
    'cheap_workhorse',
]);
const DEFAULT_SUBAGENT_STRATEGIES = new Set([
    'free_first',
    'free_then_cheap',
    'cheap_workhorse',
    'workbuddy_or_workhorse',
]);
const CLI_NOT_CONFIGURED_MESSAGE = 'CLI_NOT_CONFIGURED: WorkBuddy CLI is not available. Install the `workbuddy` CLI or pick an API provider.';
// ───────────────────────────── Stage 3 helpers (§4) ─────────────────────────────
function workbuddyAliasCanonical(alias) {
    switch (alias) {
        case 'workbuddy':
        case 'workbuddy_cli':
        case 'workbuddy-cn':
        case 'wb-cn':
        case 'cn':
            return types_1.WORKBUDDY_SOURCE_CN;
        case 'workbuddy-intl':
        case 'wb-intl':
        case 'intl':
            return types_1.WORKBUDDY_SOURCE_INTL;
        default:
            return null;
    }
}
/** Normalize ONLY WorkBuddy aliases/suffixes; all other provider ids stay exact. */
function canonicalProviderId(providerId) {
    if (typeof providerId !== 'string' || !providerId)
        return '';
    const colon = providerId.indexOf(':');
    const prefix = colon > 0 ? providerId.slice(0, colon) : providerId;
    const canonical = workbuddyAliasCanonical(prefix);
    if (canonical)
        return canonical;
    return providerId;
}
/** WorkBuddy source order honoring providerPriority, else fixed CN → INTL. */
function getWorkbuddySourceOrder(state) {
    const base = [types_1.WORKBUDDY_SOURCE_CN, types_1.WORKBUDDY_SOURCE_INTL];
    const priority = state.providerPriority;
    if (!priority?.enabled || !Array.isArray(priority.order) || priority.order.length === 0) {
        return base;
    }
    const rank = new Map();
    priority.order.forEach((entry, index) => {
        if (typeof entry !== 'string' || !entry.trim())
            return;
        const canonical = canonicalProviderId(entry);
        if (canonical && !rank.has(canonical))
            rank.set(canonical, index);
    });
    const rankOf = (id) => {
        const value = rank.get(id);
        return value === undefined ? Number.MAX_SAFE_INTEGER : value;
    };
    return [...base].sort((a, b) => {
        const ra = rankOf(a);
        const rb = rankOf(b);
        if (ra !== rb)
            return ra - rb;
        return base.indexOf(a) - base.indexOf(b);
    });
}
/**
 * Context headroom budget: floor(window * maxPct) minus a reserved output
 * allowance (12k for CLI subagents, 4k for API, capped at 25% of window).
 */
function computeContextBudget(model, driver, maxContextPct = 1) {
    const window = Math.max(0, Math.floor((model?.context_window || 0)));
    const pct = Number.isFinite(maxContextPct) ? maxContextPct : 1;
    const reserved = Math.min(driver === 'cli_subagent' || driver === 'ide' ? 12000 : 4096, Math.floor(window * 0.25));
    return Math.max(0, Math.floor(window * pct) - reserved);
}
function buildPriorityRankMap(state) {
    const priority = state.providerPriority;
    if (!priority?.enabled)
        return null;
    const map = new Map();
    const order = Array.isArray(priority.order) ? priority.order : [];
    order.forEach((entry, index) => {
        if (typeof entry !== 'string' || !entry.trim())
            return;
        const canonical = canonicalProviderId(entry);
        if (canonical && !map.has(canonical))
            map.set(canonical, index);
    });
    return map;
}
const NON_TOOL_TEXT_MODEL_RE = /(?:^|[-_/])(tts|image|imagen|transcribe|embedding|embed|robotics|computer-use|nano-banana|veo|lyria|aqa|allam|orpheus|whisper|llama-guard|prompt-guard|safeguard)(?:[-_/]|$)|^antigravity-preview/i;
/**
 * Hard filter for models that must never be dispatched as text/tool subagents:
 * - Paid models accidentally discovered inside `openrouter_free`
 * - Non-text / non-tool-calling models (TTS, image, transcribe, robotics, audio/non-tool, preview)
 */
function isUnsupportedSubagentModel(providerId, model) {
    const pid = canonicalProviderId(providerId);
    const id = String(model?.id || '').trim();
    if (!id)
        return 'invalid_model_id';
    if (pid === 'openrouter_free' || pid.startsWith('openrouter_free_')) {
        const hasNonZeroPrice = (typeof model.price_per_1m_in === 'number' && model.price_per_1m_in > 0) ||
            (typeof model.price_per_1m_out === 'number' && model.price_per_1m_out > 0);
        const isFreeModel = !hasNonZeroPrice &&
            (id.endsWith(':free') ||
                (model.price_per_1m_in === 0 && model.price_per_1m_out === 0));
        if (!isFreeModel)
            return 'paid_model_in_free_provider';
    }
    if (NON_TOOL_TEXT_MODEL_RE.test(id)) {
        return 'non_tool_calling_model';
    }
    return null;
}
const SCORE_TIE_EPSILON = 1e-6;
/** Max absolute task-fit contribution; keeps the bonus bounded vs. base weights. */
const MAX_TASK_FIT_BONUS = 12;
const RANKING_FEATURE_KEYS = [
    'preferApi',
    'preferCli',
    'isFree',
    'isExpiring',
    'providerPriority',
    'costScore',
    'paidFamilyPenalty',
];
function resolveWeightProfileKey(strategy) {
    if (strategy === 'geminiTeam')
        return 'geminiTeam';
    if (strategy === 'free_first')
        return 'free_first';
    if (strategy === 'free_then_cheap')
        return 'free_then_cheap';
    if (strategy === 'single_target')
        return 'single_target';
    return 'cheap_workhorse';
}
function isWebCapableApiDriver(driver) {
    return driver !== 'cli_subagent' && driver !== 'ide_cdp' && driver !== 'ide';
}
function computeRecentModelHealthPenalty(state, providerId, modelId) {
    const tasks = Array.isArray(state?.tasks) ? state.tasks : [];
    if (tasks.length === 0 || !providerId || !modelId)
        return 0;
    const targetProvider = canonicalProviderId(providerId);
    let total = 0;
    let failed = 0;
    for (let i = tasks.length - 1; i >= 0 && total < 10; i -= 1) {
        const t = tasks[i];
        if (!t || (t.status !== 'completed' && t.status !== 'failed'))
            continue;
        if (canonicalProviderId(String(t.provider ?? '')) !== targetProvider)
            continue;
        if (String(t.model ?? '') !== modelId)
            continue;
        total += 1;
        if (t.status === 'failed')
            failed += 1;
    }
    if (total < 3)
        return 0;
    const failRate = failed / total;
    if (failRate < 0.6)
        return 0;
    return -Math.round(45 * failRate);
}
function computeMemoryFusionAdjustments(memoryScore, options) {
    const clamp01 = (v) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
    const round2 = (v) => Math.round(v * 100) / 100;
    const c = memoryScore.components;
    // Non-economic capability score (excludes c.cost so isFree + costScore are never double-counted).
    const explore = Math.max(0, Math.min(0.12, Number.isFinite(c.explore) ? c.explore : 0));
    const capabilityScore = 0.42 * clamp01(c.quality) +
        0.31 * clamp01(c.reliability) +
        0.18 * clamp01(c.headroom) +
        0.09 * clamp01(c.latency) +
        explore;
    void options?.providerPriorityEnabled;
    // Capability weighting is now provider-priority agnostic: healthy nodes get a
    // modest positive spread, genuinely degraded nodes are pushed well below zero.
    let memoryWeight;
    let memoryContribution;
    if (capabilityScore >= 0.65) {
        memoryWeight = 32;
        memoryContribution = round2((capabilityScore - 0.5) * 32);
    }
    else {
        memoryWeight = 90;
        memoryContribution = round2(Math.max(-58, -12 - (0.65 - capabilityScore) * 90));
    }
    const mult = Number.isFinite(c.circuitMultiplier) ? c.circuitMultiplier : 1;
    // L2 OPEN (-260) strictly dominates preferApi(120) + isFree(100) + providerPriority(30) = 250.
    const circuitPenalty = mult <= 0.15 ? -260 : mult < 0.99 ? -45 : 0;
    const headroom = clamp01(c.headroom);
    const headroomRiskPenalty = headroom < 0.15 ? -round2(((0.15 - headroom) / 0.15) * 140) : 0;
    return {
        capabilityScore,
        memoryContribution,
        memoryWeight,
        circuitPenalty,
        headroomRiskPenalty,
    };
}
function rankCandidatesWithBreakdown(nodes, strategy, state, options = {}) {
    const profileKey = resolveWeightProfileKey(strategy);
    const profile = {
        ...exports.DEFAULT_WEIGHT_PROFILES[profileKey],
        ...(options.weights ?? {}),
    };
    const costRef = options.costRef !== undefined && Number.isFinite(options.costRef) && options.costRef > 0
        ? options.costRef
        : exports.DEFAULT_COST_REF;
    const rankMap = buildPriorityRankMap(state);
    const paidFamilyOrder = state.routing?.paidFamilyOrder ?? 'workbuddy_first';
    const incidentMode = circuitBreaker_1.sharedNodeCircuitBreaker.isIncidentMode((nodes || []).map((n) => n.nodeKey));
    const taskProfile = options.taskProfile ??
        (typeof options.prompt === 'string' && options.prompt.trim().length > 0
            ? (0, taskClassifier_1.classifyTaskProfile)({ prompt: options.prompt, webAccess: options.webAccess === true })
            : null);
    const now = options.now ?? Date.now();
    const providerPriorityEnabled = Boolean(state.providerPriority?.enabled &&
        Array.isArray(state.providerPriority.order) &&
        state.providerPriority.order.length > 0);
    const scored = (nodes || []).map((node) => {
        const driver = String(node.provider.driver ?? '');
        const canonical = canonicalProviderId(node.provider.id);
        const priorityRank = rankMap ? rankMap.get(canonical) : undefined;
        const familyMatches = paidFamilyOrder === 'api_first'
            ? node.costFamily === 'api'
            : node.costFamily === 'workbuddy';
        const rawCost = node.nativeCost > 0 ? node.nativeCost : 0;
        // Phase 2C — cache-adjusted effective cost; untouched unless the shared
        // tracker has a non-zero hit rate for this provider.
        const cacheHitRate = cacheMetrics_1.sharedPromptCacheTracker.getProviderMetrics(canonical).hitRate;
        const priceIn = node.model?.price_per_1m_in;
        const priceOut = node.model?.price_per_1m_out;
        const hasPricing = (typeof priceIn === 'number' && Number.isFinite(priceIn) && priceIn > 0) ||
            (typeof priceOut === 'number' && Number.isFinite(priceOut) && priceOut > 0);
        const effectiveCost = cacheHitRate > 0 && node.bucket !== 0 && hasPricing
            ? (0, costScorer_1.computeEffectiveBlendedCost)({
                pricePer1mIn: priceIn,
                pricePer1mOut: priceOut,
                cacheHitRate,
                isFree: node.model?.is_free === true,
            })
            : rawCost;
        const raw = {
            preferApi: options.webAccess === true && isWebCapableApiDriver(driver) ? 1 : 0,
            preferCli: options.requiresLocalFiles === true && driver === 'cli_subagent' ? 1 : 0,
            isFree: node.bucket === 0 ? 1 : 0,
            isExpiring: node.bucket === 1 ? 1 : 0,
            providerPriority: priorityRank === undefined ? 0 : 1 / (1 + 0.5 * priorityRank),
            costScore: 1 / (1 + Math.log1p(effectiveCost / costRef)),
            paidFamilyPenalty: node.bucket === 2 && !familyMatches ? -1 : 0,
        };
        const features = {};
        // Legacy weighted-feature table kept for diagnostics ONLY (no longer summed).
        for (const key of RANKING_FEATURE_KEYS) {
            const weight = key === 'isExpiring' && options.preferExpiring === false ? 0 : profile[key];
            const contribution = raw[key] * weight;
            features[`legacy_${key}`] = { raw: raw[key], weight, contribution };
        }
        const healthPenalty = computeRecentModelHealthPenalty(state, canonical, node.model.id);
        const memoryScore = profileKey !== 'single_target' && typeof options.memoryScorer === 'function'
            ? options.memoryScorer(node, taskProfile)
            : null;
        const memoryAdj = memoryScore
            ? computeMemoryFusionAdjustments(memoryScore, { providerPriorityEnabled })
            : null;
        // ── Quota-tier base score + urgency (Step 3 unified ordering) ──
        const nodeWithUrgency = node;
        const quotaTierInfo = node.quotaTierInfo ??
            (0, quotaTierResolver_1.resolveQuotaTier)({
                provider: node.provider,
                model: node.model,
                quota: state.quotas?.[node.provider.id],
                isWorkbuddyFreeModel: node.bucket === 0 && Boolean(node.workbuddySource),
                workbuddyFreeQuotaExhausted: false,
                workbuddyHasExpiringCredits: node.bucket === 1,
                resetUrgencyBonus: nodeWithUrgency.resetUrgencyBonus ?? 0,
            });
        const baseQuotaTierScore = quotaTierInfo.baseScore;
        const urgencyBonus = quotaTierInfo.dailyUrgencyBonus +
            quotaTierInfo.expiringBonus +
            quotaTierInfo.rollingUrgencyBonus;
        // ── Cost contribution (tier-weighted so paid tiers stay cost-sensitive) ──
        const costRaw = 1 / (1 + Math.log1p(Math.max(0, effectiveCost) / costRef));
        const costWeight = quotaTierInfo.quotaTier === 'paid_payg'
            ? 10
            : quotaTierInfo.quotaTier === 'paid_rolling'
                ? 8
                : 2;
        const costContribution = costRaw * costWeight;
        // ── Capability (router memory / reliability) contribution ──
        const capabilityContribution = memoryAdj ? memoryAdj.memoryContribution : 6.4;
        // ── Penalties (all negative adjustments rolled into one field) ──
        let penalties = 0;
        if (memoryAdj) {
            if (memoryAdj.circuitPenalty < 0) {
                features.routerMemoryCircuit = {
                    raw: -1,
                    weight: Math.abs(memoryAdj.circuitPenalty),
                    contribution: memoryAdj.circuitPenalty,
                };
            }
            penalties += memoryAdj.circuitPenalty;
            if (memoryAdj.headroomRiskPenalty < 0) {
                features.routerMemoryHeadroomRisk = {
                    raw: Math.round((memoryAdj.headroomRiskPenalty / 140) * 1000) / 1000,
                    weight: 140,
                    contribution: memoryAdj.headroomRiskPenalty,
                };
            }
            penalties += memoryAdj.headroomRiskPenalty;
        }
        else if (healthPenalty < 0) {
            features.recentHealthPenalty = { raw: healthPenalty, weight: 1, contribution: healthPenalty };
            penalties += healthPenalty;
        }
        if (incidentMode && circuitBreaker_1.sharedNodeCircuitBreaker.getState(node.nodeKey) === 'HALF_OPEN') {
            features.incidentHalfOpenPenalty = { raw: -30, weight: 1, contribution: -30 };
            penalties -= 30;
        }
        const quotaSnap = state.quotas?.[canonical];
        if (quotaSnap) {
            const pf = (0, preflight_1.evaluateQuotaPreflight)({
                snapshot: quotaSnap,
                limiter: rateLimit_1.sharedAdaptiveRateLimiter,
                key: canonical,
                freeOrRollingReset: node.bucket <= 1,
            });
            if (pf.decision === 'warn') {
                features.quotaPreflightPenalty = { raw: -12, weight: 1, contribution: -12 };
                penalties -= 12;
            }
        }
        // ── Manual provider-priority bonus (drag order) ──
        const manualPriorityBonus = providerPriorityEnabled && priorityRank !== undefined ? 14 / (1 + 0.5 * priorityRank) : 0;
        // ── Strategy-specific mode preference ──
        const tierKey = quotaTierInfo.quotaTier;
        let modePreferenceBonus = 0;
        if (strategy === 'free_first' || strategy === 'free_then_cheap') {
            modePreferenceBonus =
                tierKey === 'daily_allowance'
                    ? 6
                    : tierKey === 'free_credits'
                        ? 8
                        : tierKey === 'paid_rolling'
                            ? -4
                            : tierKey === 'paid_payg'
                                ? -6
                                : 0;
        }
        else if (strategy === 'cheap_workhorse' || strategy === 'workbuddy_or_workhorse') {
            modePreferenceBonus =
                (tierKey === 'paid_rolling' ? 6 : tierKey === 'paid_payg' ? 4 : 0) +
                    (memoryAdj ? (memoryAdj.capabilityScore - 0.5) * 16 : 0);
        }
        // ── Temporary priority boosts (state-level + per-request natural language) ──
        const stateBoost = (0, quotaTierResolver_1.resolveActiveTemporaryBoost)(state.routing?.temporaryBoosts, node.provider.id, now);
        let temporaryBoostBonus = Math.max(0, Number.isFinite(stateBoost.boost) ? stateBoost.boost : 0);
        let temporaryBoostReason = stateBoost.reason;
        const requestedBoosts = options.temporaryBoostProviders;
        if (Array.isArray(requestedBoosts)) {
            for (const entry of requestedBoosts) {
                if (!entry || typeof entry.providerId !== 'string')
                    continue;
                if (canonicalProviderId(entry.providerId) !== canonical)
                    continue;
                const rawBoost = typeof entry.boost === 'number' && Number.isFinite(entry.boost)
                    ? entry.boost
                    : entry.level
                        ? quotaTierResolver_1.TEMP_BOOST_LEVEL_VALUES[entry.level]
                        : quotaTierResolver_1.TEMP_BOOST_LEVEL_VALUES.high;
                const clamped = Math.max(0, Math.min(quotaTierResolver_1.MAX_TEMP_BOOST, rawBoost));
                if (clamped > temporaryBoostBonus) {
                    temporaryBoostBonus = clamped;
                    if (typeof entry.reason === 'string' && entry.reason.trim()) {
                        temporaryBoostReason = entry.reason;
                    }
                }
            }
        }
        const totalScore = baseQuotaTierScore +
            urgencyBonus +
            costContribution +
            capabilityContribution +
            penalties +
            manualPriorityBonus +
            modePreferenceBonus +
            temporaryBoostBonus;
        features.quotaTierBase = {
            raw: baseQuotaTierScore,
            weight: 1,
            contribution: baseQuotaTierScore,
        };
        if (urgencyBonus !== 0) {
            features.urgencyBonus = { raw: urgencyBonus, weight: 1, contribution: urgencyBonus };
        }
        features.costScore = { raw: costRaw, weight: costWeight, contribution: costContribution };
        const capabilityKey = memoryAdj ? 'routerMemory' : 'capability';
        features[capabilityKey] = {
            raw: memoryAdj ? Math.round(memoryAdj.capabilityScore * 1000) / 1000 : 0.5,
            weight: memoryAdj ? memoryAdj.memoryWeight : 1,
            contribution: capabilityContribution,
        };
        if (penalties !== 0) {
            features.penalties = { raw: penalties, weight: 1, contribution: penalties };
        }
        if (manualPriorityBonus !== 0) {
            features.manualPriorityBonus = {
                raw: Math.round(manualPriorityBonus * 1000) / 1000,
                weight: 1,
                contribution: manualPriorityBonus,
            };
        }
        if (modePreferenceBonus !== 0) {
            features.modePreferenceBonus = {
                raw: Math.round(modePreferenceBonus * 1000) / 1000,
                weight: 1,
                contribution: modePreferenceBonus,
            };
        }
        if (temporaryBoostBonus !== 0) {
            features.temporaryBoostBonus = {
                raw: temporaryBoostBonus,
                weight: 1,
                contribution: temporaryBoostBonus,
            };
        }
        const breakdown = {
            profileKey,
            totalScore,
            features,
            pinOrder: node.pinOrder ?? 2,
            chainIndex: node.chainIndex,
            nodeKey: node.nodeKey,
        };
        const candidate = {
            ...node,
            costTier: node.bucket === 0 ? 'free' : 'cheap',
            blendedCost: node.bucket === 0 ? 0 : node.nativeCost,
            expiringSoon: node.bucket === 1,
            scoreBreakdown: breakdown,
            quotaTier: quotaTierInfo.quotaTier,
            quotaTierInfo,
            baseQuotaTierScore,
            reliabilityScore: capabilityContribution,
            penalties,
            urgencyBonus,
            costScoreContribution: costContribution,
            manualPriorityBonus,
            modePreferenceBonus,
            temporaryBoostBonus,
            ...(temporaryBoostReason ? { temporaryBoostReason } : {}),
        };
        return { candidate, breakdown };
    });
    return scored.sort((a, b) => {
        // Pin order (source affinity) only dominates for explicit single-target
        // pins or hard pin-0 locks; broad tiers rank purely on total score.
        const comparePins = strategy === 'single_target' ||
            a.breakdown.pinOrder === 0 ||
            b.breakdown.pinOrder === 0;
        if (comparePins && a.breakdown.pinOrder !== b.breakdown.pinOrder) {
            return a.breakdown.pinOrder - b.breakdown.pinOrder;
        }
        const scoreDelta = b.breakdown.totalScore - a.breakdown.totalScore;
        if (Math.abs(scoreDelta) > SCORE_TIE_EPSILON)
            return scoreDelta;
        if (a.candidate.chainIndex !== b.candidate.chainIndex) {
            return a.candidate.chainIndex - b.candidate.chainIndex;
        }
        return a.candidate.nodeKey.localeCompare(b.candidate.nodeKey);
    });
}
function rankCandidates(nodes, strategy, state, options = {}) {
    return rankCandidatesWithBreakdown(nodes, strategy, state, options).map((entry) => entry.candidate);
}
/** Legacy-compatible free_then_cheap node ranking entry point. */
function rankFreeThenCheapNodes(nodes, state, options) {
    return rankCandidates(nodes, 'free_then_cheap', state, options);
}
// ───────────────────────────── Priority diagnostics (§4) ─────────────────────────────
function diagnoseProviderPriority(priority, configuredIds, disabledIds) {
    const configured = new Set((configuredIds || [])
        .filter((id) => typeof id === 'string')
        .map(canonicalProviderId)
        .filter(Boolean));
    const disabled = new Set((disabledIds || [])
        .filter((id) => typeof id === 'string')
        .map(canonicalProviderId)
        .filter(Boolean));
    const staleOrderIds = [];
    const disabledOrderIds = [];
    const activeOrderIds = [];
    const order = Array.isArray(priority?.order) ? priority.order : [];
    for (const raw of order) {
        if (typeof raw !== 'string' || !raw.trim())
            continue;
        const canonical = canonicalProviderId(raw);
        if (!configured.has(canonical)) {
            staleOrderIds.push(raw);
            continue;
        }
        if (disabled.has(canonical))
            disabledOrderIds.push(raw);
        else
            activeOrderIds.push(raw);
    }
    return {
        staleOrderIds,
        disabledOrderIds,
        activeOrderIds,
        matchingCount: disabledOrderIds.length + activeOrderIds.length,
    };
}
function getProviderPriorityEffectiveStatus(state, configs) {
    const priority = state.providerPriority;
    const orderIds = Array.isArray(priority?.order)
        ? priority.order.filter((id) => typeof id === 'string')
        : [];
    const cfg = configs ?? DEFAULT_CONFIGS;
    const configuredIds = cfg.providers.providers.map((p) => p.id);
    const diag = diagnoseProviderPriority(priority, configuredIds, state.disabledProviders);
    const effectiveOrderIds = diag.activeOrderIds
        .map(canonicalProviderId)
        .filter((id, index, arr) => Boolean(id) && arr.indexOf(id) === index);
    if (!priority?.enabled) {
        return {
            active: false,
            state: 'disabled',
            orderIds,
            effectiveOrderIds,
            staleOrderIds: diag.staleOrderIds,
            disabledOrderIds: diag.disabledOrderIds,
            label: 'Disabled',
        };
    }
    if (!state.routing.allowAgentPickEngine) {
        const rawLock = (0, types_1.normalizeRoutingTarget)(state.routing.lockedTarget);
        const classified = classifyLockTarget(rawLock, cfg, state);
        if (classified.isExplicitSingleTarget || classified.isCliSingleLock) {
            return {
                active: false,
                state: 'inactive_single_target_locked',
                lockedTarget: classified.target,
                orderIds,
                effectiveOrderIds,
                staleOrderIds: diag.staleOrderIds,
                disabledOrderIds: diag.disabledOrderIds,
                label: 'Inactive (Single Target Locked)',
            };
        }
    }
    if (diag.activeOrderIds.length === 0) {
        return {
            active: false,
            state: 'inactive_no_matching_providers',
            orderIds,
            effectiveOrderIds,
            staleOrderIds: diag.staleOrderIds,
            disabledOrderIds: diag.disabledOrderIds,
            label: 'Inactive (No matching providers)',
        };
    }
    return {
        active: true,
        state: 'active',
        orderIds,
        effectiveOrderIds,
        staleOrderIds: diag.staleOrderIds,
        disabledOrderIds: diag.disabledOrderIds,
        label: 'Active',
    };
}
// ───────────────────────────── Stage 1 scope resolution (§2) ─────────────────────────────
function resolveTierStrategy(raw, configs) {
    let id = (raw || '').trim();
    if (!id)
        return null;
    if (id.toLowerCase().startsWith('tier:'))
        id = id.slice('tier:'.length).trim();
    if (!id)
        return null;
    const normalized = (0, types_1.normalizeRoutingTarget)(id);
    if (DEFAULT_STRATEGIES.has(normalized)) {
        return { strategy: normalized, tierId: normalized };
    }
    if (configs.tiers.tiers[normalized]) {
        return { strategy: 'custom_tier', tierId: normalized };
    }
    return null;
}
function isWorkbuddySelectorTarget(target) {
    const trimmed = (target || '').trim();
    if (!trimmed)
        return false;
    const lower = trimmed.toLowerCase();
    const colon = lower.indexOf(':');
    if (colon > 0) {
        return workbuddySelectorSourceIds(lower.slice(0, colon)) !== null;
    }
    if (lower === '*')
        return false;
    return workbuddySelectorSourceIds(lower) !== null;
}
function providerIdForSelector(target, configs, state) {
    const trimmed = (target || '').trim();
    if (!trimmed)
        return '';
    if (trimmed === 'ds' || trimmed.startsWith('ds:'))
        return 'deepseek';
    if (trimmed.startsWith('models/')) {
        const rest = trimmed.slice('models/'.length);
        const slash = rest.indexOf('/');
        if (slash > 0)
            return rest.slice(0, slash);
        const model = rest;
        if (configs) {
            const provider = configs.providers.providers.find((p) => Array.isArray(p.models) &&
                p.models.some((m) => m && typeof m.id === 'string' && m.id === model));
            if (provider)
                return provider.id;
        }
        if (state && Array.isArray(state.disabledProviders)) {
            const match = state.disabledProviders.find((id) => typeof id === 'string' && (model === id || model.startsWith(`${id}-`)));
            if (match)
                return match;
        }
        return model;
    }
    const colon = trimmed.indexOf(':');
    if (colon > 0)
        return trimmed.slice(0, colon);
    return trimmed;
}
function classifyLockTarget(rawTarget, configs, state) {
    let raw = (rawTarget || '').trim();
    if (!raw)
        raw = 'auto';
    const normalized = (0, types_1.normalizeRoutingTarget)(raw);
    const target = normalized || 'auto';
    const lower = target.toLowerCase();
    if (lower === 'auto') {
        return {
            strategy: 'cheap_workhorse',
            target,
            tierId: 'cheap_workhorse',
            isExplicitSingleTarget: false,
            isCliSingleLock: false,
        };
    }
    const tier = resolveTierStrategy(target, configs);
    if (tier) {
        return {
            strategy: tier.strategy,
            target,
            tierId: tier.tierId,
            isExplicitSingleTarget: false,
            isCliSingleLock: false,
        };
    }
    if ((0, costRouter_1.parseWorkbuddySentinelEntry)(target)) {
        return {
            strategy: 'single_target',
            target,
            isExplicitSingleTarget: false,
            isCliSingleLock: true,
        };
    }
    if ((0, costRouter_1.parseWorkbuddyActiveEntry)(target)) {
        return {
            strategy: 'single_target',
            target,
            isExplicitSingleTarget: true,
            isCliSingleLock: true,
        };
    }
    if (isWorkbuddySelectorTarget(target)) {
        return {
            strategy: 'single_target',
            target,
            isExplicitSingleTarget: true,
            isCliSingleLock: true,
        };
    }
    const providerId = providerIdForSelector(target, configs, state);
    const provider = configs.providers.providers.find((p) => p.id === providerId);
    return {
        strategy: 'single_target',
        target,
        isExplicitSingleTarget: true,
        isCliSingleLock: provider?.driver === 'cli_subagent',
    };
}
function lookupKeys(request) {
    const raw = request.channel === 'native_subagent'
        ? [request.subagentKey, request.selector]
        : [request.subagentKey, request.tool];
    const out = [];
    for (const key of raw) {
        if (typeof key !== 'string')
            continue;
        const trimmed = key.trim();
        if (!trimmed)
            continue;
        if (!out.includes(trimmed))
            out.push(trimmed);
    }
    return out;
}
function providedIgnoredArgs(request) {
    const out = [];
    if (typeof request.engine === 'string' && request.engine.trim())
        out.push('engine');
    if (typeof request.tier === 'string' && request.tier.trim())
        out.push('tier');
    if (typeof request.workbuddyModel === 'string' && request.workbuddyModel.trim()) {
        out.push('workbuddyModel');
    }
    return out;
}
function tierIdForDefaultStrategy(strategy) {
    switch (strategy) {
        case 'free_first':
            return 'free_first';
        case 'free_then_cheap':
            return 'free_then_cheap';
        case 'cheap_workhorse':
            return 'cheap_workhorse';
        case 'workbuddy_or_workhorse':
            return 'cheap_workhorse';
        default:
            return 'cheap_workhorse';
    }
}
function resolveScope(request, state, configs) {
    const routing = state.routing;
    const providedArgs = providedIgnoredArgs(request);
    const keys = lookupKeys(request);
    const extState = state;
    const overrides = extState.subagentOverrides;
    const defaults = extState.subagentDefaults;
    const withIgnored = (scope) => providedArgs.length ? { ...scope, ignoredArgs: providedArgs } : scope;
    const wbModelRaw = typeof request.workbuddyModel === 'string' ? request.workbuddyModel.trim() : '';
    const pinnedRaw = typeof request.pinnedProviderId === 'string' ? request.pinnedProviderId.trim() : '';
    if (pinnedRaw) {
        const normalized = (0, types_1.normalizeRoutingTarget)(pinnedRaw);
        const classified = classifyLockTarget(normalized, configs, state);
        return {
            scope: withIgnored({
                source: 'agent_explicit',
                strategy: classified.strategy,
                target: classified.target,
                ...(classified.tierId ? { tierId: classified.tierId } : {}),
                isExplicitLock: false,
                isExplicitSingleTarget: true,
                isCliSingleLock: classified.isCliSingleLock,
            }),
            reasonHint: { explicitEngine: pinnedRaw },
        };
    }
    // 1. global_lock
    if (!routing.allowAgentPickEngine) {
        const normalized = (0, types_1.normalizeRoutingTarget)(routing.lockedTarget);
        const classified = classifyLockTarget(normalized, configs, state);
        return {
            scope: withIgnored({
                source: 'global_lock',
                strategy: classified.strategy,
                target: classified.target,
                ...(classified.tierId ? { tierId: classified.tierId } : {}),
                isExplicitLock: true,
                isExplicitSingleTarget: classified.isExplicitSingleTarget,
                isCliSingleLock: classified.isCliSingleLock,
            }),
            reasonHint: {},
        };
    }
    // 2. subagent_lock (lock / fixed with non-empty target)
    if (overrides && keys.length > 0) {
        for (const key of keys) {
            const policy = overrides[key];
            if (!policy || typeof policy !== 'object')
                continue;
            const mode = String(policy.mode || '');
            if ((mode === 'lock' || mode === 'fixed') &&
                typeof policy.target === 'string' &&
                policy.target.trim()) {
                const normalized = (0, types_1.normalizeRoutingTarget)(policy.target.trim());
                const classified = classifyLockTarget(normalized, configs, state);
                return {
                    scope: withIgnored({
                        source: 'subagent_lock',
                        strategy: classified.strategy,
                        target: classified.target,
                        ...(classified.tierId ? { tierId: classified.tierId } : {}),
                        isExplicitLock: true,
                        isExplicitSingleTarget: classified.isExplicitSingleTarget,
                        isCliSingleLock: classified.isCliSingleLock,
                        ...(policy.thinkingLevel ? { thinkingLevel: policy.thinkingLevel } : {}),
                    }),
                    reasonHint: { lockMode: mode === 'fixed' ? 'fixed' : 'lock' },
                };
            }
        }
    }
    // 3. agent_explicit
    const tierRaw = typeof request.tier === 'string' ? request.tier.trim() : '';
    const engineRaw = typeof request.engine === 'string' ? request.engine.trim() : '';
    if (tierRaw || engineRaw || wbModelRaw) {
        if (tierRaw) {
            const tier = resolveTierStrategy(tierRaw, configs);
            if (tier) {
                const target = (0, types_1.normalizeRoutingTarget)(tierRaw);
                return {
                    scope: {
                        source: 'agent_explicit',
                        strategy: tier.strategy,
                        target,
                        tierId: tier.tierId,
                        isExplicitLock: false,
                        isExplicitSingleTarget: false,
                        isCliSingleLock: false,
                    },
                    reasonHint: { explicitTier: tierRaw },
                };
            }
            if (!engineRaw) {
                const normalized = (0, types_1.normalizeRoutingTarget)(tierRaw);
                const classified = classifyLockTarget(normalized, configs, state);
                return {
                    scope: {
                        source: 'agent_explicit',
                        strategy: classified.strategy,
                        target: classified.target,
                        ...(classified.tierId ? { tierId: classified.tierId } : {}),
                        isExplicitLock: false,
                        isExplicitSingleTarget: classified.isExplicitSingleTarget,
                        isCliSingleLock: classified.isCliSingleLock,
                    },
                    reasonHint: { explicitTier: tierRaw },
                };
            }
        }
        if (engineRaw) {
            const normalized = (0, types_1.normalizeRoutingTarget)(engineRaw);
            const classified = classifyLockTarget(normalized, configs, state);
            return {
                scope: {
                    source: 'agent_explicit',
                    strategy: classified.strategy,
                    target: classified.target,
                    ...(classified.tierId ? { tierId: classified.tierId } : {}),
                    isExplicitLock: false,
                    isExplicitSingleTarget: classified.isExplicitSingleTarget,
                    isCliSingleLock: classified.isCliSingleLock,
                    ...(wbModelRaw ? { requestedWorkbuddyModel: wbModelRaw } : {}),
                },
                reasonHint: { explicitEngine: engineRaw },
            };
        }
        if (wbModelRaw) {
            return {
                scope: {
                    source: 'agent_explicit',
                    strategy: 'workbuddy_or_workhorse',
                    target: 'workbuddy',
                    tierId: 'cheap_workhorse',
                    isExplicitLock: false,
                    isExplicitSingleTarget: true,
                    isCliSingleLock: false,
                    requestedWorkbuddyModel: wbModelRaw,
                },
                reasonHint: { explicitWorkbuddyModelOnly: true },
            };
        }
    }
    // 4a. explicit subagentDefaults
    if (defaults && typeof defaults === 'object') {
        for (const key of keys) {
            const entry = defaults[key];
            if (!entry || typeof entry !== 'object')
                continue;
            const rawStrategy = typeof entry.strategy === 'string' ? entry.strategy.trim() : '';
            let strategy;
            let tierId;
            if (DEFAULT_SUBAGENT_STRATEGIES.has(rawStrategy)) {
                strategy = rawStrategy;
                tierId = tierIdForDefaultStrategy(strategy);
            }
            else {
                const tier = resolveTierStrategy(rawStrategy, configs);
                if (tier) {
                    strategy = tier.strategy;
                    tierId = tier.tierId;
                }
                else if (rawStrategy) {
                    strategy = rawStrategy;
                    tierId = rawStrategy;
                }
                else {
                    strategy = 'cheap_workhorse';
                    tierId = 'cheap_workhorse';
                }
            }
            const target = strategy === 'workbuddy_or_workhorse'
                ? 'workbuddy'
                : strategy === 'custom_tier'
                    ? tierId
                    : strategy;
            return {
                scope: {
                    source: 'subagent_default',
                    strategy,
                    target,
                    tierId,
                    isExplicitLock: false,
                    isExplicitSingleTarget: false,
                    isCliSingleLock: false,
                    ...(entry.thinkingLevel ? { thinkingLevel: entry.thinkingLevel } : {}),
                },
                reasonHint: {},
            };
        }
    }
    // 4b. legacy subagentOverrides free_then_cheap (unmigrated fixture/defense)
    if (overrides && keys.length > 0) {
        for (const key of keys) {
            const policy = overrides[key];
            if (policy && String(policy.mode || '') === 'free_then_cheap') {
                return {
                    scope: {
                        source: 'subagent_default',
                        strategy: 'free_then_cheap',
                        target: 'free_then_cheap',
                        tierId: 'free_then_cheap',
                        isExplicitLock: false,
                        isExplicitSingleTarget: false,
                        isCliSingleLock: false,
                        ...(policy.thinkingLevel ? { thinkingLevel: policy.thinkingLevel } : {}),
                    },
                    reasonHint: { legacyOverride: true },
                };
            }
        }
    }
    // 4c. built-ins (channel-specific key only)
    const builtinKey = request.channel === 'native_subagent'
        ? typeof request.selector === 'string'
            ? request.selector.trim()
            : ''
        : typeof request.tool === 'string'
            ? request.tool.trim()
            : '';
    if (request.channel === 'native_subagent') {
        if (builtinKey === 'research') {
            return {
                scope: {
                    source: 'subagent_default',
                    strategy: 'free_then_cheap',
                    target: 'free_then_cheap',
                    tierId: 'free_then_cheap',
                    isExplicitLock: false,
                    isExplicitSingleTarget: false,
                    isCliSingleLock: false,
                },
                reasonHint: {},
            };
        }
    }
    else {
        if (builtinKey === 'delegate_heavy_subagent') {
            return {
                scope: {
                    source: 'subagent_default',
                    strategy: 'free_then_cheap',
                    target: 'free_then_cheap',
                    tierId: 'free_then_cheap',
                    isExplicitLock: false,
                    isExplicitSingleTarget: false,
                    isCliSingleLock: false,
                },
                reasonHint: {},
            };
        }
        if (builtinKey === 'offload_fast_task' || builtinKey === 'research') {
            return {
                scope: {
                    source: 'subagent_default',
                    strategy: 'free_then_cheap',
                    target: 'free_then_cheap',
                    tierId: 'free_then_cheap',
                    isExplicitLock: false,
                    isExplicitSingleTarget: false,
                    isCliSingleLock: false,
                },
                reasonHint: {},
            };
        }
    }
    return {
        scope: {
            source: 'global_default',
            strategy: 'free_then_cheap',
            target: 'free_then_cheap',
            tierId: 'free_then_cheap',
            isExplicitLock: false,
            isExplicitSingleTarget: false,
            isCliSingleLock: false,
        },
        reasonHint: {},
    };
}
// ───────────────────────────── Stage 2 prechecks (§3) ─────────────────────────────
function workbuddyDisabledLabel(state, candidates) {
    const disabled = Array.isArray(state.disabledProviders) ? state.disabledProviders : [];
    for (const candidate of candidates) {
        if (candidate && disabled.includes(candidate))
            return candidate;
    }
    for (const candidate of candidates) {
        if (!candidate)
            continue;
        const source = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(candidate);
        if (!source)
            continue;
        for (const id of disabled) {
            if (typeof id === 'string' && (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(id) === source)
                return id;
        }
    }
    return candidates.find(Boolean) ?? 'workbuddy';
}
function disabledLabelForProvider(state, providerId) {
    const disabled = Array.isArray(state.disabledProviders) ? state.disabledProviders : [];
    if (disabled.includes(providerId))
        return providerId;
    const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(providerId);
    if (canonical) {
        const match = disabled.find((id) => typeof id === 'string' && (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(id) === canonical);
        if (match)
            return match;
    }
    return providerId;
}
function workbuddySelectorTargetDisabledLabel(request, target, state, providers) {
    const active = (0, costRouter_1.parseWorkbuddyActiveEntry)(target);
    if (active) {
        const allDisabled = active.sourceIds.every((sourceId) => {
            const provider = (0, costRouter_1.resolveWorkbuddyProviderForSource)(providers, sourceId);
            return (0, costRouter_1.isWorkbuddySourceDisabled)(state, sourceId, provider?.id);
        });
        if (allDisabled) {
            const sourceId = active.sourceIds[0] ?? types_1.WORKBUDDY_SOURCE_CN;
            const provider = (0, costRouter_1.resolveWorkbuddyProviderForSource)(providers, sourceId);
            return workbuddyDisabledLabel(state, [provider?.id, sourceId, target]);
        }
        return undefined;
    }
    if (isWorkbuddySelectorTarget(target)) {
        let sourceId = types_1.WORKBUDDY_SOURCE_CN;
        const colon = target.indexOf(':');
        if (colon > 0) {
            const prefix = target.slice(0, colon).trim();
            const lowerPrefix = prefix.toLowerCase();
            const modelId = target.slice(colon + 1);
            sourceId = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(prefix) ?? types_1.WORKBUDDY_SOURCE_CN;
            if (modelId && (lowerPrefix === 'workbuddy' || lowerPrefix === 'workbuddy_cli')) {
                const owner = (0, costRouter_1.findWorkbuddyModelOwnerSource)(modelId, request.workbuddyModels, state, providers);
                if (owner)
                    sourceId = owner;
            }
            const provider = (0, costRouter_1.resolveWorkbuddyProviderForSource)(providers, sourceId) ??
                providers.find((p) => p.id === prefix);
            if ((0, costRouter_1.isWorkbuddySourceDisabled)(state, sourceId, provider?.id)) {
                return workbuddyDisabledLabel(state, [provider?.id, sourceId, target]);
            }
            return undefined;
        }
        sourceId = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(target) ?? types_1.WORKBUDDY_SOURCE_CN;
        const provider = (0, costRouter_1.resolveWorkbuddyProviderForSource)(providers, sourceId);
        if ((0, costRouter_1.isWorkbuddySourceDisabled)(state, sourceId, provider?.id)) {
            return workbuddyDisabledLabel(state, [provider?.id, sourceId, target]);
        }
        return undefined;
    }
    return undefined;
}
function precheckTargetDisabled(request, scope, state, configs) {
    const providers = configs.providers.providers;
    const target = (scope.target || '').trim();
    if (scope.isExplicitSingleTarget) {
        const wbLabel = workbuddySelectorTargetDisabledLabel(request, target, state, providers);
        if ((0, costRouter_1.parseWorkbuddyActiveEntry)(target) || isWorkbuddySelectorTarget(target)) {
            return wbLabel;
        }
        const providerId = providerIdForSelector(target, configs, state);
        if (providerId && (0, types_1.isProviderDisabled)(state, providerId)) {
            return disabledLabelForProvider(state, providerId);
        }
        return undefined;
    }
    if (scope.isExplicitLock) {
        const sentinel = (0, costRouter_1.parseWorkbuddySentinelEntry)(target);
        if (sentinel) {
            const allDisabled = sentinel.sourceIds.every((sourceId) => {
                const provider = (0, costRouter_1.resolveWorkbuddyProviderForSource)(providers, sourceId);
                return (0, costRouter_1.isWorkbuddySourceDisabled)(state, sourceId, provider?.id);
            });
            if (allDisabled) {
                const sourceId = sentinel.sourceIds[0] ?? types_1.WORKBUDDY_SOURCE_CN;
                const provider = (0, costRouter_1.resolveWorkbuddyProviderForSource)(providers, sourceId);
                return workbuddyDisabledLabel(state, [provider?.id, sourceId, target]);
            }
            return undefined;
        }
        const wbLabel = workbuddySelectorTargetDisabledLabel(request, target, state, providers);
        if (wbLabel)
            return wbLabel;
        if ((0, costRouter_1.parseWorkbuddyActiveEntry)(target) || isWorkbuddySelectorTarget(target)) {
            return undefined;
        }
        const providerId = providerIdForSelector(target, configs, state);
        if (providerId) {
            const provider = providers.find((p) => p.id === providerId);
            if (provider) {
                const wbSource = (0, costRouter_1.workbuddySourceForProvider)(provider);
                if ((0, types_1.isProviderDisabled)(state, provider.id)) {
                    return wbSource
                        ? workbuddyDisabledLabel(state, [provider.id, wbSource, target])
                        : disabledLabelForProvider(state, provider.id);
                }
                if (wbSource && (0, costRouter_1.isWorkbuddySourceDisabled)(state, wbSource, provider.id)) {
                    return workbuddyDisabledLabel(state, [provider.id, wbSource, target]);
                }
            }
        }
    }
    return undefined;
}
// ───────────────────────────── Stage 2 expansion (§3) ─────────────────────────────
/** Resolve a WorkBuddy selector prefix to its source(s); null for non-WorkBuddy prefixes. */
function workbuddySelectorSourceIds(prefix) {
    const lower = (prefix || '').trim().toLowerCase();
    if (!lower)
        return null;
    if (lower === '*' || lower === 'workbuddy')
        return [...types_1.WORKBUDDY_SOURCE_IDS];
    if (lower === 'workbuddy_cn')
        return [types_1.WORKBUDDY_SOURCE_CN];
    if (lower === 'workbuddy_intl')
        return [types_1.WORKBUDDY_SOURCE_INTL];
    const normalized = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(lower);
    if (normalized)
        return [normalized];
    if ((0, workbuddyProfiles_1.isWorkbuddyProviderId)(lower))
        return [types_1.WORKBUDDY_SOURCE_CN];
    return null;
}
function orderWorkbuddySources(sourceIds) {
    const out = [];
    for (const sourceId of [types_1.WORKBUDDY_SOURCE_CN, types_1.WORKBUDDY_SOURCE_INTL]) {
        if (sourceIds.includes(sourceId) && !out.includes(sourceId))
            out.push(sourceId);
    }
    return out;
}
function pickActiveModelId(state, provider, sourceId) {
    const sourceState = (0, costRouter_1.resolveWorkbuddySourceState)(state, sourceId);
    return (sourceState?.selectedModel ||
        state.providerSettings?.[provider.id]?.selectedModel ||
        provider.models?.[0]?.id ||
        '');
}
function resolveActiveSelection(state, sourceId, provider, requested) {
    const sourceState = (0, costRouter_1.resolveWorkbuddySourceState)(state, sourceId);
    const selected = pickActiveModelId(state, provider, sourceId);
    if (requested) {
        if (requested === selected) {
            return { modelId: selected };
        }
        if (sourceState?.allowAutoModelSwitch === false) {
            return { modelId: selected, reason: 'WorkBuddy model locked by user' };
        }
        const allowed = Array.isArray(sourceState?.allowedAutoModels)
            ? sourceState.allowedAutoModels
            : [];
        if (allowed.includes(requested)) {
            return {
                modelId: requested,
                reason: `Agent picked ${requested}`,
                autoSwitched: true,
                overwriteDefault: sourceState?.autoSwitchScope === 'overwrite_default',
            };
        }
        return {
            modelId: selected,
            reason: `Model ${requested} not in whitelist; fell back to ${selected}`,
        };
    }
    return { modelId: selected };
}
function resolveEligibleActiveSelection(state, request, sourceId, provider, requested) {
    const selection = resolveActiveSelection(state, sourceId, provider, requested);
    if (!selection.modelId)
        return null;
    const meta = metaForSource(request, sourceId, selection.modelId);
    if (selection.autoSwitched && meta && !(0, costRouter_1.isWorkbuddyModelEligible)(meta)) {
        const fallback = pickActiveModelId(state, provider, sourceId);
        if (!fallback || fallback === selection.modelId)
            return null;
        const fallbackMeta = metaForSource(request, sourceId, fallback);
        if (fallbackMeta && !(0, costRouter_1.isWorkbuddyModelEligible)(fallbackMeta))
            return null;
        return {
            modelId: fallback,
            meta: fallbackMeta,
            reason: `Model ${selection.modelId} not eligible; fell back to ${fallback}`,
        };
    }
    if (meta && !(0, costRouter_1.isWorkbuddyModelEligible)(meta))
        return null;
    return {
        modelId: selection.modelId,
        meta,
        ...(selection.reason ? { reason: selection.reason } : {}),
        ...(selection.autoSwitched ? { autoSwitched: true } : {}),
        ...(selection.overwriteDefault !== undefined
            ? { overwriteDefault: selection.overwriteDefault }
            : {}),
    };
}
function metaForSource(request, sourceId, modelId) {
    return (0, costRouter_1.resolveWorkbuddyModelsForSource)(request.workbuddyModels, sourceId).find((model) => model.id === modelId);
}
function makeRawWorkbuddyNode(provider, sourceId, modelId, chainIndex, request, extra = {}) {
    const spec = (0, costRouter_1.workbuddyModelSpec)(provider, modelId);
    if (!spec)
        return undefined;
    const meta = metaForSource(request, sourceId, modelId);
    return {
        provider,
        model: spec,
        workbuddySource: sourceId,
        meta,
        chainIndex,
        ...extra,
    };
}
function expandSentinelEntry(entry, state, configs, request, now, startChainIndex, pinOrder, options = {}) {
    const parsed = (0, costRouter_1.parseWorkbuddySentinelEntry)(entry);
    if (!parsed)
        return [];
    const originalSourceIds = parsed.sourceIds;
    let sourceIds = originalSourceIds;
    if (parsed.tier !== 'free') {
        const expiring = [];
        const rest = [];
        for (const sourceId of originalSourceIds) {
            if ((0, costRouter_1.workbuddySourceHasExpiringCredits)(state, sourceId, now))
                expiring.push(sourceId);
            else
                rest.push(sourceId);
        }
        sourceIds = [...expiring, ...rest];
    }
    const out = [];
    let chain = startChainIndex;
    for (const sourceId of sourceIds) {
        const provider = (0, costRouter_1.resolveWorkbuddyProviderForSource)(configs.providers.providers, sourceId);
        if (!provider)
            continue;
        if (options.skipUnavailable &&
            ((0, costRouter_1.isWorkbuddySourceDisabled)(state, sourceId, provider.id) ||
                !(0, costRouter_1.isWorkbuddySourceEligible)(state, sourceId, provider))) {
            continue;
        }
        const models = (0, costRouter_1.resolveWorkbuddyModelsForSource)(request.workbuddyModels, sourceId)
            .filter(costRouter_1.isWorkbuddyModelEligible)
            .filter((meta) => {
            if (parsed.tier === 'free')
                return (0, costRouter_1.isWorkbuddyModelFree)(meta);
            return (!(0, costRouter_1.isWorkbuddyModelFree)(meta) &&
                meta.multiplier > 0 &&
                meta.multiplier <= types_1.WORKBUDDY_LOW_COST_MAX_MULTIPLIER);
        })
            .sort((a, b) => a.multiplier - b.multiplier || a.id.localeCompare(b.id));
        for (const meta of models) {
            const spec = (0, costRouter_1.workbuddyModelSpec)(provider, meta.id);
            if (!spec)
                continue;
            out.push({
                provider,
                model: spec,
                workbuddySource: sourceId,
                meta,
                chainIndex: chain,
                ...(pinOrder !== undefined ? { pinOrder } : {}),
            });
            chain += 1;
        }
    }
    return out;
}
function expandWorkbuddySourceActive(sourceIds, state, configs, request, startChainIndex, options = {}) {
    const out = [];
    let chain = startChainIndex;
    for (const sourceId of orderWorkbuddySources(sourceIds)) {
        const provider = (0, costRouter_1.resolveWorkbuddyProviderForSource)(configs.providers.providers, sourceId);
        if (!provider)
            continue;
        if (options.skipUnavailable &&
            ((0, costRouter_1.isWorkbuddySourceDisabled)(state, sourceId, provider.id) ||
                !(0, costRouter_1.isWorkbuddySourceEligible)(state, sourceId, provider))) {
            continue;
        }
        const selection = resolveEligibleActiveSelection(state, request, sourceId, provider, options.requestedModel);
        if (!selection)
            continue;
        const spec = (0, costRouter_1.workbuddyModelSpec)(provider, selection.modelId);
        if (!spec)
            continue;
        out.push({
            provider,
            model: spec,
            workbuddySource: sourceId,
            meta: selection.meta,
            chainIndex: chain,
            ...(options.pinOrder !== undefined ? { pinOrder: options.pinOrder } : {}),
            ...(selection.reason ? { reason: selection.reason } : {}),
            ...(selection.autoSwitched ? { autoSwitched: true } : {}),
            ...(selection.overwriteDefault !== undefined
                ? { overwriteDefault: selection.overwriteDefault }
                : {}),
        });
        chain += 1;
    }
    return out;
}
function expandWorkbuddyModelSelector(entry, state, configs, request, startChainIndex, pinOrder, skipUnavailable = false) {
    const split = (0, types_1.splitNodeKey)(entry);
    const rawPrefix = (split.providerId || '').trim();
    const rawModelId = (split.modelId || '').trim();
    const providers = configs.providers.providers;
    const prefixSources = workbuddySelectorSourceIds(rawPrefix);
    if (!prefixSources) {
        if (!rawPrefix || !rawModelId)
            return [];
        const providerId = rawPrefix === 'ds' ? 'deepseek' : rawPrefix;
        const provider = providers.find((p) => p.id === providerId);
        if (!provider)
            return [];
        if (skipUnavailable) {
            if (!isChainProviderAvailable(provider, state))
                return [];
            if (request.visibleProviderIds && !request.visibleProviderIds.has(provider.id))
                return [];
            if (request.cliReady === false &&
                provider.driver === 'cli_subagent' &&
                !(0, qoderTraeCli_1.isQoderTraeProviderId)(provider.id))
                return [];
        }
        const model = provider.models?.find((m) => m.id === rawModelId);
        if (!model)
            return [];
        return [
            {
                provider,
                model,
                chainIndex: startChainIndex,
                ...(pinOrder !== undefined ? { pinOrder } : {}),
            },
        ];
    }
    const requested = typeof request.workbuddyModel === 'string' ? request.workbuddyModel.trim() : '';
    const lowerModelId = rawModelId.toLowerCase();
    const isActive = !rawModelId || lowerModelId === 'active';
    if (isActive) {
        const out = [];
        let chain = startChainIndex;
        for (const sourceId of orderWorkbuddySources(prefixSources)) {
            const provider = (0, costRouter_1.resolveWorkbuddyProviderForSource)(providers, sourceId);
            if (!provider)
                continue;
            if (skipUnavailable &&
                ((0, costRouter_1.isWorkbuddySourceDisabled)(state, sourceId, provider.id) ||
                    !(0, costRouter_1.isWorkbuddySourceEligible)(state, sourceId, provider))) {
                continue;
            }
            const selection = resolveEligibleActiveSelection(state, request, sourceId, provider, requested || undefined);
            if (!selection)
                continue;
            const node = makeRawWorkbuddyNode(provider, sourceId, selection.modelId, chain, request, {
                ...(pinOrder !== undefined ? { pinOrder } : {}),
                ...(selection.reason ? { reason: selection.reason } : {}),
                ...(selection.autoSwitched ? { autoSwitched: true } : {}),
                ...(selection.overwriteDefault !== undefined
                    ? { overwriteDefault: selection.overwriteDefault }
                    : {}),
            });
            if (!node)
                continue;
            out.push(node);
            chain += 1;
        }
        return out;
    }
    let sourceIds = orderWorkbuddySources(prefixSources);
    const owner = (0, costRouter_1.findWorkbuddyModelOwnerSource)(rawModelId, request.workbuddyModels, state, providers);
    if (owner)
        sourceIds = [owner];
    const out = [];
    let chain = startChainIndex;
    for (const sourceId of sourceIds) {
        let provider = (0, costRouter_1.resolveWorkbuddyProviderForSource)(providers, sourceId);
        if (!provider) {
            provider = providers.find((p) => p.id === rawPrefix ||
                (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(p.id) === sourceId ||
                (0, costRouter_1.workbuddySourceForProvider)(p) === sourceId);
        }
        if (!provider)
            continue;
        if (skipUnavailable &&
            ((0, costRouter_1.isWorkbuddySourceDisabled)(state, sourceId, provider.id) ||
                !(0, costRouter_1.isWorkbuddySourceEligible)(state, sourceId, provider))) {
            continue;
        }
        const explicitMeta = (0, costRouter_1.findWorkbuddyRoutingModel)(rawModelId, request.workbuddyModels, sourceId);
        const explicitEligible = Boolean(explicitMeta && (0, costRouter_1.isWorkbuddyModelEligible)(explicitMeta));
        if (explicitEligible) {
            const node = makeRawWorkbuddyNode(provider, sourceId, rawModelId, chain, request, {
                ...(pinOrder !== undefined ? { pinOrder } : {}),
            });
            if (!node)
                continue;
            out.push(node);
            chain += 1;
            continue;
        }
        const fallback = resolveEligibleActiveSelection(state, request, sourceId, provider, requested || undefined);
        if (!fallback)
            continue;
        const reason = fallback.reason ||
            (explicitMeta
                ? `Model ${rawModelId} not eligible; fell back to ${fallback.modelId}`
                : `Unknown WorkBuddy model ${rawModelId}; fell back to ${fallback.modelId}`);
        const node = makeRawWorkbuddyNode(provider, sourceId, fallback.modelId, chain, request, {
            ...(pinOrder !== undefined ? { pinOrder } : {}),
            reason,
        });
        if (!node)
            continue;
        out.push(node);
        chain += 1;
    }
    return out;
}
function pickApiModel(provider, state, explicitModelId) {
    if (!Array.isArray(provider.models) || provider.models.length === 0)
        return undefined;
    if (explicitModelId) {
        const match = provider.models.find((m) => m.id === explicitModelId);
        if (match)
            return match;
    }
    const usable = provider.models.filter((m) => m &&
        typeof m.id === 'string' &&
        m.id &&
        m.available !== false &&
        (0, types_1.isModelAllowedByWhitelist)(state, provider.id, m.id) &&
        isUnsupportedSubagentModel(provider.id, m) === null);
    const selected = state.providerSettings?.[provider.id]?.selectedModel;
    if (selected) {
        const match = usable.find((m) => m.id === selected);
        if (match)
            return match;
    }
    if (usable.length > 0)
        return usable[0];
    return undefined;
}
/**
 * Every eligible API model of a provider, in preference order: the explicitly
 * requested model / persisted `selectedModel` first (only when it is itself
 * eligible), then the remaining models in their original configured order.
 * Excludes unavailable, non-whitelisted and unsupported models.
 */
function collectEligibleApiModels(provider, state, requestedModel) {
    const models = Array.isArray(provider.models) ? provider.models : [];
    const eligible = models.filter((m) => m &&
        typeof m.id === 'string' &&
        m.id &&
        m.available !== false &&
        (0, types_1.isModelAllowedByWhitelist)(state, provider.id, m.id) &&
        isUnsupportedSubagentModel(provider.id, m) === null);
    if (eligible.length === 0)
        return [];
    const preferred = [requestedModel, state.providerSettings?.[provider.id]?.selectedModel].filter((id) => typeof id === 'string' && id.length > 0);
    const firstId = preferred.find((id) => eligible.some((m) => m.id === id));
    if (!firstId)
        return eligible;
    return [
        ...eligible.filter((m) => m.id === firstId),
        ...eligible.filter((m) => m.id !== firstId),
    ];
}
/**
 * Multi-model expansion for a bare/qualified provider API branch. Falls back to
 * the single `pickApiModel` node so diagnostics still surface a lone candidate.
 */
function expandApiModelNodes(provider, state, base, requestedModel) {
    const models = collectEligibleApiModels(provider, state, requestedModel);
    if (models.length > 0) {
        return models.map((model) => ({
            provider,
            model,
            chainIndex: base.chainIndex,
            ...(base.pinOrder !== undefined ? { pinOrder: base.pinOrder } : {}),
        }));
    }
    const model = pickApiModel(provider, state, requestedModel);
    if (!model)
        return [];
    return [
        {
            provider,
            model,
            chainIndex: base.chainIndex,
            ...(base.pinOrder !== undefined ? { pinOrder: base.pinOrder } : {}),
        },
    ];
}
function isChainProviderAvailable(provider, state) {
    if (provider.driver === 'agy_official_native' || provider.escalation_only === true)
        return false;
    if ((0, types_1.isProviderDisabled)(state, provider.id))
        return false;
    const wbSource = (0, costRouter_1.workbuddySourceForProvider)(provider);
    if (wbSource &&
        ((0, costRouter_1.isWorkbuddySourceDisabled)(state, wbSource, provider.id) ||
            !(0, costRouter_1.isWorkbuddySourceEligible)(state, wbSource, provider))) {
        return false;
    }
    return true;
}
function expandChainEntry(entry, state, configs, request, now, startChainIndex, pinOrder) {
    const trimmed = (entry || '').trim();
    if (!trimmed)
        return [];
    if ((0, costRouter_1.parseWorkbuddySentinelEntry)(trimmed)) {
        return expandSentinelEntry(trimmed, state, configs, request, now, startChainIndex, pinOrder, {
            skipUnavailable: true,
        });
    }
    const active = (0, costRouter_1.parseWorkbuddyActiveEntry)(trimmed);
    if (active) {
        return expandWorkbuddySourceActive(active.sourceIds, state, configs, request, startChainIndex, {
            ...(pinOrder !== undefined ? { pinOrder } : {}),
            skipUnavailable: true,
        });
    }
    if (!trimmed.includes(':')) {
        const wbSources = workbuddySelectorSourceIds(trimmed);
        if (wbSources) {
            return expandWorkbuddySourceActive(wbSources, state, configs, request, startChainIndex, {
                ...(pinOrder !== undefined ? { pinOrder } : {}),
                skipUnavailable: true,
            });
        }
        const wbSource = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(trimmed);
        if (wbSource) {
            return expandWorkbuddySourceActive([wbSource], state, configs, request, startChainIndex, {
                ...(pinOrder !== undefined ? { pinOrder } : {}),
                skipUnavailable: true,
            });
        }
        const providerId = trimmed === 'ds' ? 'deepseek' : trimmed;
        const provider = configs.providers.providers.find((p) => p.id === providerId);
        if (!provider)
            return [];
        if (!isChainProviderAvailable(provider, state))
            return [];
        return expandApiModelNodes(provider, state, { chainIndex: startChainIndex, pinOrder });
    }
    const split = (0, types_1.splitNodeKey)(trimmed);
    const rawPrefix = (split.providerId || '').trim();
    if (workbuddySelectorSourceIds(rawPrefix)) {
        return expandWorkbuddyModelSelector(trimmed, state, configs, request, startChainIndex, pinOrder, true);
    }
    const providerId = rawPrefix === 'ds' ? 'deepseek' : rawPrefix;
    const provider = configs.providers.providers.find((p) => p.id === providerId);
    if (!provider)
        return [];
    if (!isChainProviderAvailable(provider, state))
        return [];
    return expandApiModelNodes(provider, state, { chainIndex: startChainIndex, pinOrder }, split.modelId || undefined);
}
function expandChainEntries(chain, state, configs, request, now, pinOrder) {
    const out = [];
    let chainIndex = 0;
    for (const entry of chain) {
        if (typeof entry !== 'string')
            continue;
        const nodes = expandChainEntry(entry, state, configs, request, now, chainIndex, pinOrder);
        out.push(...nodes);
        chainIndex += nodes.length;
    }
    return out;
}
function expandSingleTarget(scope, state, configs, request, now) {
    const target = (scope.target || '').trim();
    if (!target)
        return [];
    if ((0, costRouter_1.parseWorkbuddySentinelEntry)(target)) {
        return expandSentinelEntry(target, state, configs, request, now, 0);
    }
    const active = (0, costRouter_1.parseWorkbuddyActiveEntry)(target);
    if (active) {
        return expandWorkbuddySourceActive(active.sourceIds, state, configs, request, 0, {
            requestedModel: scope.requestedWorkbuddyModel,
        });
    }
    if (isWorkbuddySelectorTarget(target)) {
        if (target.includes(':')) {
            return expandWorkbuddyModelSelector(target, state, configs, request, 0);
        }
        const sourceIds = workbuddySelectorSourceIds(target) ?? [
            (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(target) ?? types_1.WORKBUDDY_SOURCE_CN,
        ];
        return expandWorkbuddySourceActive(sourceIds, state, configs, request, 0, {
            requestedModel: scope.requestedWorkbuddyModel,
        });
    }
    const providerId = providerIdForSelector(target, configs, state);
    const provider = configs.providers.providers.find((p) => p.id === providerId);
    if (!provider)
        return [];
    let explicitModelId;
    if (target.startsWith('models/')) {
        const rest = target.slice('models/'.length);
        const slash = rest.indexOf('/');
        if (slash > 0)
            explicitModelId = rest.slice(slash + 1) || undefined;
    }
    else if (target.includes(':')) {
        explicitModelId = target.slice(target.indexOf(':') + 1) || undefined;
    }
    return expandApiModelNodes(provider, state, { chainIndex: 0 }, explicitModelId);
}
function buildConfiguredPool(mode, state, configs, request) {
    const out = [];
    let chain = 0;
    for (const provider of configs.providers.providers) {
        if (!provider)
            continue;
        const wbSource = (0, costRouter_1.workbuddySourceForProvider)(provider);
        if (wbSource) {
            const models = (0, costRouter_1.resolveWorkbuddyModelsForSource)(request.workbuddyModels, wbSource).filter(costRouter_1.isWorkbuddyModelEligible);
            for (const meta of models) {
                const free = (0, costRouter_1.isWorkbuddyModelFree)(meta);
                const lowcost = !free && meta.multiplier > 0 && meta.multiplier <= types_1.WORKBUDDY_LOW_COST_MAX_MULTIPLIER;
                if (mode === 'lowcost' && !lowcost)
                    continue;
                if (mode === 'free_then_cheap' && !(free || lowcost))
                    continue;
                const spec = (0, costRouter_1.workbuddyModelSpec)(provider, meta.id);
                if (!spec)
                    continue;
                out.push({
                    provider,
                    model: spec,
                    workbuddySource: wbSource,
                    meta,
                    chainIndex: chain,
                });
                chain += 1;
            }
            continue;
        }
        if (provider.driver === 'agy_official_native' || provider.escalation_only === true)
            continue;
        const isRoutableCli = provider.driver === 'cli_subagent' && (0, qoderTraeCli_1.isQoderTraeProviderId)(provider.id);
        const isRoutableIde = provider.driver === 'ide';
        if (provider.driver !== 'api_agent' && !isRoutableCli && !isRoutableIde && mode !== 'all')
            continue;
        if (!Array.isArray(provider.models))
            continue;
        for (const model of provider.models) {
            if (!model || typeof model.id !== 'string' || !model.id)
                continue;
            out.push({ provider, model, chainIndex: chain });
            chain += 1;
        }
    }
    return out;
}
function buildChainNodeIndex(tierName, state, configs, request, now) {
    const map = new Map();
    const chain = configs.tiers.tiers[tierName]?.chain;
    if (!Array.isArray(chain))
        return map;
    chain.forEach((entry, index) => {
        if (typeof entry !== 'string')
            return;
        const trimmed = entry.trim();
        const isBareNonWb = trimmed.length > 0 &&
            !trimmed.includes(':') &&
            !(0, costRouter_1.parseWorkbuddySentinelEntry)(trimmed) &&
            !(0, costRouter_1.parseWorkbuddyActiveEntry)(trimmed) &&
            !workbuddySelectorSourceIds(trimmed) &&
            !(0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(trimmed);
        if (isBareNonWb) {
            const providerId = trimmed === 'ds' ? 'deepseek' : trimmed;
            const provider = configs.providers.providers.find((p) => p.id === providerId);
            if (provider && isChainProviderAvailable(provider, state) && Array.isArray(provider.models)) {
                for (const model of provider.models) {
                    if (!model || typeof model.id !== 'string' || !model.id)
                        continue;
                    const key = (0, types_1.nodeKey)(provider.id, model.id);
                    if (!map.has(key))
                        map.set(key, index);
                }
                return;
            }
        }
        const nodes = expandChainEntry(entry, state, configs, request, now, 0);
        for (const node of nodes) {
            const key = (0, types_1.nodeKey)(node.provider.id, node.model.id);
            if (!map.has(key))
                map.set(key, index);
            const wbSource = node.workbuddySource ?? (0, costRouter_1.workbuddySourceForProvider)(node.provider);
            if (wbSource) {
                const sourceKey = `${wbSource}:${node.model.id}`;
                if (!map.has(sourceKey))
                    map.set(sourceKey, index);
            }
        }
    });
    return map;
}
function assignFreeThenCheapChainIndex(nodes, state, configs, request, now) {
    const freeChain = buildChainNodeIndex('free_first', state, configs, request, now);
    const cheapChain = buildChainNodeIndex('cheap_workhorse', state, configs, request, now);
    const sourceOrder = getWorkbuddySourceOrder(state);
    const sourceIndex = (sourceId) => {
        if (!sourceId)
            return 2;
        const index = sourceOrder.indexOf(sourceId);
        return index >= 0 ? index : 2;
    };
    const SOURCE_STRIDE = 1000000000;
    const API_BASE = 10 * SOURCE_STRIDE;
    return nodes.map((node) => {
        const wbSource = node.workbuddySource ?? (0, costRouter_1.workbuddySourceForProvider)(node.provider);
        const isWb = Boolean(wbSource);
        const key = (0, types_1.nodeKey)(node.provider.id, node.model.id);
        const free = isWb
            ? node.meta
                ? (0, costRouter_1.isWorkbuddyModelFree)(node.meta)
                : false
            : (0, costRouter_1.isModelFree)(node.provider, node.model);
        const map = free ? freeChain : cheapChain;
        let chainRank = map.get(key);
        if (chainRank === undefined && wbSource) {
            chainRank = map.get(`${wbSource}:${node.model.id}`);
        }
        const safeRank = chainRank === undefined ? SOURCE_STRIDE - 1 : Math.min(chainRank, SOURCE_STRIDE - 1);
        const base = isWb ? sourceIndex(wbSource) * SOURCE_STRIDE : API_BASE;
        return { ...node, chainIndex: base + safeRank };
    });
}
function expandForScope(scope, state, configs, request, now) {
    switch (scope.strategy) {
        case 'single_target':
            return expandSingleTarget(scope, state, configs, request, now);
        case 'free_first': {
            // Broad free-first preference: always consider the FULL configured pool so
            // paid providers and custom/unchained providers are never excluded.
            return buildConfiguredPool('all', state, configs, request);
        }
        case 'free_then_cheap': {
            const pool = buildConfiguredPool('all', state, configs, request);
            return assignFreeThenCheapChainIndex(pool, state, configs, request, now);
        }
        case 'cheap_workhorse': {
            // Broad cheap-workhorse preference: always consider the FULL configured pool.
            const chainNodes = buildConfiguredPool('all', state, configs, request);
            const legacyWorkbuddyCli = (typeof request.tier === 'string' && request.tier.trim() === 'workbuddy_cli') ||
                (typeof request.engine === 'string' && request.engine.trim() === 'workbuddy_cli');
            if (!legacyWorkbuddyCli)
                return chainNodes;
            const out = [];
            const sourceOrder = getWorkbuddySourceOrder(state);
            for (let pin = 0; pin < sourceOrder.length; pin += 1) {
                const sourceId = sourceOrder[pin];
                if (!sourceId)
                    continue;
                const provider = (0, costRouter_1.resolveWorkbuddyProviderForSource)(configs.providers.providers, sourceId);
                if (!provider)
                    continue;
                const nodes = expandWorkbuddySourceActive([sourceId], state, configs, request, 0, {
                    pinOrder: pin,
                    skipUnavailable: true,
                });
                out.push(...nodes.map((node) => ({ ...node, pinOrder: pin, chainIndex: 0 })));
            }
            out.push(...chainNodes);
            const bestByKey = new Map();
            for (const node of out) {
                const key = (0, types_1.nodeKey)(node.provider.id, node.model.id);
                const prev = bestByKey.get(key);
                if (!prev) {
                    bestByKey.set(key, node);
                    continue;
                }
                const prevPin = prev.pinOrder ?? Number.MAX_SAFE_INTEGER;
                const nextPin = node.pinOrder ?? Number.MAX_SAFE_INTEGER;
                const prevChain = prev.chainIndex ?? Number.MAX_SAFE_INTEGER;
                const nextChain = node.chainIndex ?? Number.MAX_SAFE_INTEGER;
                if (nextPin < prevPin || (nextPin === prevPin && nextChain < prevChain)) {
                    bestByKey.set(key, node);
                }
            }
            return Array.from(bestByKey.values());
        }
        case 'custom_tier': {
            const tierId = scope.tierId || '';
            const tier = tierId ? configs.tiers.tiers[tierId] : undefined;
            if (tier && Array.isArray(tier.chain)) {
                return expandChainEntries(tier.chain, state, configs, request, now);
            }
            return buildConfiguredPool('all', state, configs, request);
        }
        case 'workbuddy_or_workhorse': {
            const out = [];
            const sourceOrder = getWorkbuddySourceOrder(state);
            // Only pin WorkBuddy ahead of the pool when an explicit WorkBuddy model was requested.
            const pinWorkbuddy = scope.isExplicitSingleTarget === true;
            for (let pin = 0; pin < 2; pin += 1) {
                const sourceId = sourceOrder[pin];
                if (!sourceId)
                    continue;
                const provider = (0, costRouter_1.resolveWorkbuddyProviderForSource)(configs.providers.providers, sourceId);
                if (!provider)
                    continue;
                const nodes = expandWorkbuddySourceActive([sourceId], state, configs, request, 0, {
                    ...(pinWorkbuddy ? { pinOrder: pin } : {}),
                    requestedModel: scope.requestedWorkbuddyModel,
                    skipUnavailable: true,
                });
                out.push(...nodes.map((node) => ({
                    ...node,
                    ...(pinWorkbuddy ? { pinOrder: pin } : {}),
                    chainIndex: 0,
                })));
            }
            // Remainder pool: FULL configured pool (WorkBuddy + all API/CLI providers).
            const pool = buildConfiguredPool('all', state, configs, request);
            out.push(...pool.map((node, index) => ({
                ...node,
                ...(pinWorkbuddy ? { pinOrder: 2 } : {}),
                chainIndex: index,
            })));
            const bestByKey = new Map();
            for (const node of out) {
                const key = (0, types_1.nodeKey)(node.provider.id, node.model.id);
                const prev = bestByKey.get(key);
                if (!prev) {
                    bestByKey.set(key, node);
                    continue;
                }
                const prevPin = prev.pinOrder ?? Number.MAX_SAFE_INTEGER;
                const nextPin = node.pinOrder ?? Number.MAX_SAFE_INTEGER;
                const prevChain = prev.chainIndex ?? Number.MAX_SAFE_INTEGER;
                const nextChain = node.chainIndex ?? Number.MAX_SAFE_INTEGER;
                if (nextPin < prevPin || (nextPin === prevPin && nextChain < prevChain)) {
                    bestByKey.set(key, node);
                }
            }
            return Array.from(bestByKey.values());
        }
        default:
            return [];
    }
}
function resolveMaxContextPct(scope, configs) {
    let tierId;
    switch (scope.strategy) {
        case 'free_first':
            tierId = 'free_first';
            break;
        case 'free_then_cheap':
            tierId = 'free_then_cheap';
            break;
        case 'workbuddy_or_workhorse':
            tierId = 'cheap_workhorse';
            break;
        case 'cheap_workhorse':
            tierId = scope.tierId || 'cheap_workhorse';
            break;
        case 'custom_tier':
            tierId = scope.tierId;
            break;
        default:
            tierId = scope.tierId;
            break;
    }
    const tier = tierId ? configs.tiers.tiers[tierId] : undefined;
    return tier?.max_context_pct ?? 1;
}
// ───────────────────────────── Stage 2 hard gate (§3) ─────────────────────────────
function gateNode(raw, scope, request, state, now, maxContextPct, skipped, skippedSeen) {
    const provider = raw.provider;
    const model = raw.model;
    const key = (0, types_1.nodeKey)(provider.id, model.id);
    const wbSource = raw.workbuddySource ?? (0, costRouter_1.workbuddySourceForProvider)(provider);
    const addSkipped = (reason) => {
        const token = `${key}|${reason}`;
        if (!skippedSeen.has(token)) {
            skippedSeen.add(token);
            skipped.push({ nodeKey: key, reason });
        }
        return {};
    };
    // 0. Agy Official escalation-only isolation (never enters automatic routing pools)
    if (provider.driver === 'agy_official_native' || provider.escalation_only === true) {
        return addSkipped('agy_official_escalation_only');
    }
    // 1. Disabled
    const disabled = wbSource
        ? (0, types_1.isProviderDisabled)(state, provider.id) || (0, costRouter_1.isWorkbuddySourceDisabled)(state, wbSource, provider.id)
        : (0, types_1.isProviderDisabled)(state, provider.id);
    if (disabled) {
        if (scope.isExplicitSingleTarget) {
            const label = wbSource
                ? workbuddyDisabledLabel(state, [provider.id, wbSource, scope.target])
                : disabledLabelForProvider(state, provider.id);
            return { reject: { code: 'POLICY_DISABLED', label } };
        }
        return addSkipped('provider_disabled');
    }
    // 2. Channel isolation
    if (request.channel === 'native_subagent') {
        if (scope.isCliSingleLock) {
            return { reject: { code: 'NO_CANDIDATES', label: scope.target } };
        }
        if (provider.driver === 'cli_subagent' || provider.driver === 'ide') {
            return addSkipped('cli_channel_isolated');
        }
    }
    // 3. Visibility / readiness / eligibility
    if (request.visibleProviderIds) {
        if (wbSource) {
            if (!(0, costRouter_1.isWorkbuddyProviderVisible)(request.visibleProviderIds, provider, wbSource)) {
                return addSkipped('not_visible');
            }
        }
        else if (!request.visibleProviderIds.has(provider.id)) {
            return addSkipped('not_visible');
        }
    }
    if (request.cliReady === false &&
        provider.driver === 'cli_subagent' &&
        !(0, qoderTraeCli_1.isQoderTraeProviderId)(provider.id)) {
        return addSkipped('cli_not_configured');
    }
    if (wbSource && !(0, costRouter_1.isWorkbuddySourceEligible)(state, wbSource, provider)) {
        return addSkipped('source_unavailable');
    }
    // 4. Model eligibility (configured WorkBuddy models may lack routing meta)
    let meta = raw.meta;
    if (wbSource) {
        if (!meta)
            meta = metaForSource(request, wbSource, model.id);
        if (meta && !(0, costRouter_1.isWorkbuddyModelEligible)(meta)) {
            return addSkipped('model_ineligible');
        }
    }
    if (model.available === false) {
        return addSkipped('model_unavailable');
    }
    if (!(0, types_1.isModelAllowedByWhitelist)(state, provider.id, model.id) ||
        (wbSource && !(0, types_1.isModelAllowedByWhitelist)(state, wbSource, model.id))) {
        return addSkipped('not_in_model_whitelist');
    }
    // Bucket / cost family / native cost
    let bucket;
    let costFamily;
    let nativeCost;
    if (wbSource) {
        const free = meta ? (0, costRouter_1.isWorkbuddyModelFree)(meta) : false;
        const expiring = !free && (0, costRouter_1.workbuddySourceHasExpiringCredits)(state, wbSource, now);
        bucket = free ? 0 : expiring ? 1 : 2;
        nativeCost = free ? 0 : meta?.multiplier ?? 0;
        costFamily = 'workbuddy';
    }
    else {
        const free = (0, costRouter_1.isModelFree)(provider, model);
        bucket = free ? 0 : 2;
        nativeCost = free ? 0 : (0, costRouter_1.blendedModelCost)(provider, model);
        costFamily = 'api';
    }
    // 5. Free quota stoploss
    let warning = raw.warning;
    if (wbSource && meta && bucket === 0 && (0, costRouter_1.isWorkbuddyFreeQuotaExhausted)(meta, now)) {
        // Only an explicit single-target CLI/WorkBuddy lock overrides the free-quota stoploss.
        // Broad tier preferences skip the exhausted model so allowance/gifted/paid models take over.
        if (scope.isExplicitSingleTarget || scope.isCliSingleLock) {
            const overrideWarning = (0, costRouter_1.workbuddyFreeQuotaOverrideWarning)(meta, now);
            if (overrideWarning)
                warning = overrideWarning;
        }
        else {
            return addSkipped('free_quota_exhausted');
        }
    }
    // 6. Cooldown, exclusive busy-occupancy lock & unified provider availability gate
    if ((0, providerAvailability_1.isExclusiveProvider)(provider.id, provider.driver) && (0, providerAvailability_1.isProviderBusyInTasks)(provider.id, state.tasks)) {
        return addSkipped('cooldown');
    }
    const providerAvail = (0, providerAvailability_1.evaluateProviderPreflight)(provider.id, state, now);
    if (providerAvail.unavailable) {
        return addSkipped('cooldown');
    }
    if (wbSource) {
        if ((0, costRouter_1.isWorkbuddyNodeCoolingDown)(state, provider.id, wbSource, key, now)) {
            return addSkipped('cooldown');
        }
    }
    else if ((0, costRouter_1.isNodeCoolingDown)(state, provider.id, key, now)) {
        return addSkipped('cooldown');
    }
    if (circuitBreaker_1.sharedNodeCircuitBreaker.getState(key, now) === 'OPEN') {
        return addSkipped('cooldown');
    }
    let resetUrgencyBonus = 0;
    if (!scope.isExplicitLock && !scope.isExplicitSingleTarget) {
        const quotaSnap = state.quotas?.[provider.id];
        if (quotaSnap) {
            const preflight = (0, preflight_1.evaluateQuotaPreflight)({
                snapshot: quotaSnap,
                limiter: rateLimit_1.sharedAdaptiveRateLimiter,
                key: provider.id,
                now,
                freeOrRollingReset: bucket <= 1,
            });
            resetUrgencyBonus = preflight.resetUrgencyBonus ?? 0;
            if (preflight.decision === 'skip') {
                return addSkipped('cooldown');
            }
        }
    }
    // 6b. Unsupported / paid-in-free / non-tool-calling model filter
    const explicitModelPinned = (scope.isExplicitSingleTarget || scope.isExplicitLock) &&
        typeof scope.target === 'string' &&
        (scope.target.includes(':') || scope.target.startsWith('models/'));
    if (!explicitModelPinned) {
        const unsupportedReason = isUnsupportedSubagentModel(provider.id, model);
        if (unsupportedReason) {
            return addSkipped(unsupportedReason);
        }
    }
    // 7. Context budget
    const budget = computeContextBudget(model, provider.driver, maxContextPct);
    if (request.estimatedTokens > budget) {
        return addSkipped('context_window_too_small');
    }
    const quotaTierInfo = (0, quotaTierResolver_1.resolveQuotaTier)({
        provider,
        model,
        quota: state.quotas?.[provider.id],
        isWorkbuddyFreeModel: wbSource ? (meta ? (0, costRouter_1.isWorkbuddyModelFree)(meta) : false) : false,
        workbuddyFreeQuotaExhausted: false,
        workbuddyHasExpiringCredits: wbSource
            ? (0, costRouter_1.workbuddySourceHasExpiringCredits)(state, wbSource, now)
            : false,
        resetUrgencyBonus,
    });
    const node = {
        nodeKey: key,
        provider,
        model,
        ...(warning ? { warning } : {}),
        ...(raw.reason ? { reason: raw.reason } : {}),
        ...(wbSource ? { workbuddySource: wbSource } : {}),
        canonicalProviderId: canonicalProviderId(provider.id),
        bucket,
        costFamily,
        nativeCost,
        quotaTier: quotaTierInfo.quotaTier,
        quotaTierInfo,
        chainIndex: raw.chainIndex,
        ...(raw.pinOrder !== undefined ? { pinOrder: raw.pinOrder } : {}),
        ...(raw.autoSwitched ? { autoSwitched: true } : {}),
        ...(raw.overwriteDefault !== undefined ? { overwriteDefault: raw.overwriteDefault } : {}),
    };
    return { accepted: { node, raw } };
}
function dedupeAcceptedPairs(pairs) {
    const best = new Map();
    pairs.forEach((pair, index) => {
        const pin = pair.node.pinOrder ?? 2;
        const chain = pair.node.chainIndex;
        const existing = best.get(pair.node.nodeKey);
        if (!existing ||
            pin < existing.pin ||
            (pin === existing.pin &&
                (chain < existing.chain || (chain === existing.chain && index < existing.index)))) {
            best.set(pair.node.nodeKey, { pair, pin, chain, index });
        }
    });
    return [...best.values()].sort((a, b) => a.index - b.index).map((entry) => entry.pair);
}
function buildEligible(scope, request, state, configs, now) {
    const maxContextPct = resolveMaxContextPct(scope, configs);
    const rawNodes = expandForScope(scope, state, configs, request, now);
    const skipped = [];
    const skippedSeen = new Set();
    const accepted = [];
    for (const raw of rawNodes) {
        const result = gateNode(raw, scope, request, state, now, maxContextPct, skipped, skippedSeen);
        if (result.reject) {
            return { pairs: [], skipped, reject: result.reject };
        }
        if (result.accepted)
            accepted.push(result.accepted);
    }
    return { pairs: dedupeAcceptedPairs(accepted), skipped };
}
// ───────────────────────────── Decision metadata helpers ─────────────────────────────
function buildAllowedReason(reasonHint, scope, first) {
    if (scope.source === 'global_lock')
        return `Routing locked to ${scope.target}`;
    if (scope.source === 'subagent_lock') {
        return reasonHint.lockMode === 'fixed' ? 'subagent_override:fixed' : 'subagent_override:lock';
    }
    if (scope.source === 'agent_explicit') {
        if (reasonHint.explicitWorkbuddyModelOnly) {
            return first.reason ?? 'WorkBuddy default model';
        }
        if (reasonHint.explicitTier !== undefined) {
            return `Tier ${reasonHint.explicitTier}`;
        }
        if (reasonHint.explicitEngine !== undefined) {
            if (scope.strategy === 'single_target' && first.workbuddySource) {
                return first.reason ?? 'WorkBuddy default model';
            }
            return `Engine ${reasonHint.explicitEngine}`;
        }
    }
    if (scope.source === 'subagent_default') {
        if (reasonHint.legacyOverride)
            return 'subagent_override:free_then_cheap';
        if (scope.strategy === 'workbuddy_or_workhorse') {
            return first.reason ?? 'WorkBuddy default model';
        }
        return `Tier ${scope.tierId ?? scope.strategy}`;
    }
    return `Tier ${scope.tierId ?? 'cheap_workhorse'}`;
}
function buildDisplayBadge(scope, first, reasonHint) {
    const pair = `${first.provider.id}/${first.model.id}`;
    if (scope.source === 'global_lock' || scope.source === 'subagent_lock') {
        return `🔒 ${pair}`;
    }
    if (scope.source === 'subagent_default' &&
        (scope.strategy === 'free_then_cheap' || reasonHint.legacyOverride)) {
        return '🆓 Free→Cheap';
    }
    if (first.workbuddySource) {
        if (first.reason === 'WorkBuddy model locked by user')
            return `🔒 ${pair}`;
        return `🤖 ${pair}`;
    }
    if (first.autoSwitched)
        return `🤖 ${pair}`;
    return pair;
}
function rejectedMeta(scope, code, reason, displayBadge, skipped, providerId = '', targetOverride, extra) {
    return {
        allowed: false,
        target: targetOverride ?? scope.target,
        providerId,
        modelId: '',
        ...(scope.tierId ? { tier: scope.tierId } : {}),
        reason,
        rejectedReason: reason,
        displayBadge,
        rejectedCode: code,
        scopeSource: scope.source,
        skipped,
        ...(extra?.hint ? { hint: extra.hint } : {}),
        ...(extra?.suggestedAction ? { suggestedAction: extra.suggestedAction } : {}),
    };
}
function canonicalCustomTierKey(raw) {
    let id = String(raw ?? '').trim().toLowerCase();
    if (id.startsWith('tier:'))
        id = id.slice('tier:'.length).trim();
    return (0, types_1.normalizeRoutingTarget)(id).toLowerCase();
}
function applyArchitectureRoutingPolicy(request, state, configs, scope) {
    const policy = (0, contractV1_1.resolveArchitecturePolicy)(state.architecture);
    if (policy.mode === 'solo') {
        return {
            scope,
            rejected: {
                code: 'SOLO_MODE_ACTIVE',
                reason: 'Solo mode is active; the main agent must implement directly without dispatching subagents.',
                badge: '⛔ Solo mode',
                hint: 'Switch the Subject Harness architecture away from Solo to dispatch subagents.',
            },
        };
    }
    if (policy.mode === 'custom' && !policy.allowSubagents) {
        return {
            scope,
            rejected: {
                code: 'ARCHITECTURE_MODE_BLOCKED',
                reason: 'Custom architecture rule disables subagent dispatch (allowSubagents=false).',
                badge: '⛔ custom rule blocks dispatch',
                hint: 'Enable allowSubagents in the Custom architecture rule to dispatch subagents.',
            },
        };
    }
    if (policy.mode !== 'custom')
        return { scope };
    const allowedTiers = (policy.allowedTiers ?? []).map((tier) => tier.trim()).filter(Boolean);
    if (allowedTiers.length === 0)
        return { scope };
    const allowedKeys = new Set(allowedTiers.map(canonicalCustomTierKey));
    const explicitTierRaw = typeof request.tier === 'string' ? request.tier.trim() : '';
    if (explicitTierRaw && !allowedKeys.has(canonicalCustomTierKey(explicitTierRaw))) {
        return {
            scope,
            rejected: {
                code: 'ARCHITECTURE_TIER_NOT_ALLOWED',
                reason: `Tier "${explicitTierRaw}" is not allowed by the Custom architecture rule.`,
                badge: '⛔ custom rule tier',
                targetOverride: explicitTierRaw,
                hint: `Use one of the allowed tiers: ${allowedTiers.join(', ')}.`,
            },
        };
    }
    const explicitTarget = Boolean(explicitTierRaw) ||
        Boolean(typeof request.engine === 'string' && request.engine.trim()) ||
        Boolean(typeof request.workbuddyModel === 'string' && request.workbuddyModel.trim()) ||
        scope.isExplicitLock ||
        scope.isExplicitSingleTarget ||
        scope.isCliSingleLock;
    if (explicitTarget) {
        const lockTier = scope.tierId?.trim();
        const tierStrategies = [
            'custom_tier', 'cheap_workhorse', 'free_first', 'free_then_cheap', 'workbuddy_or_workhorse',
        ];
        if (scope.isExplicitLock &&
            lockTier &&
            tierStrategies.includes(scope.strategy) &&
            !allowedKeys.has(canonicalCustomTierKey(lockTier))) {
            return {
                scope,
                rejected: {
                    code: 'ARCHITECTURE_TIER_NOT_ALLOWED',
                    reason: `Locked routing target "${lockTier}" is not allowed by the Custom architecture rule.`,
                    badge: '⛔ custom rule tier',
                    targetOverride: lockTier,
                    hint: `Use one of the allowed tiers: ${allowedTiers.join(', ')}.`,
                },
            };
        }
        return { scope };
    }
    let derived;
    for (const candidateTier of allowedTiers) {
        const resolved = resolveTierStrategy(candidateTier, configs);
        if (!resolved)
            continue;
        const target = resolved.strategy === 'workbuddy_or_workhorse'
            ? 'workbuddy'
            : resolved.strategy === 'custom_tier'
                ? resolved.tierId
                : resolved.strategy;
        derived = { ...resolved, target };
        break;
    }
    if (!derived) {
        return {
            scope,
            rejected: {
                code: 'ARCHITECTURE_TIER_NOT_ALLOWED',
                reason: `Custom architecture rule allowed tiers are not configured: ${allowedTiers.join(', ')}.`,
                badge: '⛔ custom rule tier',
                hint: 'Configure one of the allowed tiers or update allowedTiers in the Custom architecture rule.',
            },
        };
    }
    return {
        scope: {
            ...scope,
            strategy: derived.strategy,
            target: derived.target,
            tierId: derived.tierId,
            isExplicitLock: false,
            isExplicitSingleTarget: false,
            isCliSingleLock: false,
        },
    };
}
// ───────────────────────────── Main resolver (§1) ─────────────────────────────
function resolveRoutingPlan(request, state, configs) {
    const cfg = configs ?? DEFAULT_CONFIGS;
    const now = request.now ?? Date.now();
    const effectiveState = (0, types_1.resolveEffectiveStateForSession)(state, request.sessionId, now);
    const resolvedScope = resolveScope(request, effectiveState, cfg);
    let scope = resolvedScope.scope;
    const reasonHint = resolvedScope.reasonHint;
    // REQ-005 / REQ-022 — Solo / Custom architecture routing policy.
    const archAdjustment = applyArchitectureRoutingPolicy(request, effectiveState, cfg, scope);
    if (archAdjustment.rejected) {
        const rejected = archAdjustment.rejected;
        return {
            allowed: false,
            scope,
            decisionMeta: rejectedMeta(scope, rejected.code, rejected.reason, rejected.badge, [], '', rejected.targetOverride, rejected.hint ? { hint: rejected.hint } : undefined),
            candidates: [],
        };
    }
    scope = archAdjustment.scope;
    const pinnedRequestedId = typeof request.pinnedProviderId === 'string' ? request.pinnedProviderId.trim() : '';
    if (pinnedRequestedId) {
        const resolvedPinnedId = providerIdForSelector((0, types_1.normalizeRoutingTarget)(pinnedRequestedId), cfg, effectiveState);
        const lowerPinned = resolvedPinnedId.toLowerCase();
        if (lowerPinned === 'deepseek' || lowerPinned === 'ds' || lowerPinned.startsWith('deepseek-') || lowerPinned.startsWith('deepseek:')) {
            return {
                allowed: false,
                scope,
                decisionMeta: rejectedMeta(scope, 'DEEPSEEK_SUBAGENT_FORBIDDEN', 'DeepSeek providers are forbidden for subagent dispatch.', '⛔ deepseek forbidden', [], resolvedPinnedId),
                candidates: [],
            };
        }
    }
    // Target-level disabled precheck (explicit single target / lock sentinel)
    const disabledLabel = precheckTargetDisabled(request, scope, effectiveState, cfg);
    if (disabledLabel) {
        const reason = `Provider ${disabledLabel} is disabled by user`;
        return {
            allowed: false,
            scope,
            decisionMeta: rejectedMeta(scope, 'POLICY_DISABLED', reason, `⛔ ${disabledLabel} (disabled)`, [], disabledLabel),
            candidates: [],
        };
    }
    // Native channel CLI-source lock rejection
    if (request.channel === 'native_subagent' && scope.isCliSingleLock) {
        const reason = `Routing locked to CLI source (${scope.target}); use delegate_heavy_subagent instead.`;
        return {
            allowed: false,
            scope,
            decisionMeta: rejectedMeta(scope, 'NO_CANDIDATES', reason, `⛔ ${scope.target} (CLI lock)`, [], '', scope.target),
            candidates: [],
        };
    }
    let built = buildEligible(scope, request, effectiveState, cfg, now);
    if (!built.reject && built.pairs.length === 0 && !scope.isExplicitSingleTarget && !scope.isCliSingleLock) {
        const fallbackScope = { ...scope, strategy: 'free_then_cheap', target: 'free_then_cheap', tierId: 'free_then_cheap', isExplicitLock: false };
        const fallbackBuilt = buildEligible(fallbackScope, request, effectiveState, cfg, now);
        if (!fallbackBuilt.reject && fallbackBuilt.pairs.length > 0) {
            scope = fallbackScope;
            built = fallbackBuilt;
        }
    }
    if (built.reject) {
        const label = built.reject.label;
        if (built.reject.code === 'POLICY_DISABLED') {
            const reason = `Provider ${label} is disabled by user`;
            return {
                allowed: false,
                scope,
                decisionMeta: rejectedMeta(scope, 'POLICY_DISABLED', reason, `⛔ ${label} (disabled)`, built.skipped, label),
                candidates: [],
            };
        }
        const reason = `Routing locked to CLI source (${scope.target}); use delegate_heavy_subagent instead.`;
        return {
            allowed: false,
            scope,
            decisionMeta: rejectedMeta(scope, 'NO_CANDIDATES', reason, `⛔ ${scope.target} (CLI lock)`, built.skipped, '', scope.target),
            candidates: [],
        };
    }
    let eligibleNodes = built.pairs.map((pair) => pair.node);
    if (pinnedRequestedId) {
        eligibleNodes = eligibleNodes.filter((node) => node.provider.id === pinnedRequestedId || (0, costRouter_1.workbuddySourceForProvider)(node.provider) === pinnedRequestedId);
    }
    if (eligibleNodes.length === 0) {
        const skipped = built.skipped;
        const skippedReasons = new Set(skipped.map((entry) => entry.reason));
        let code = 'NO_CANDIDATES';
        let reason = 'No eligible provider available';
        let badge = '⛔ no eligible providers';
        if (skippedReasons.has('cli_not_configured') ||
            (scope.isExplicitSingleTarget && scope.isCliSingleLock)) {
            code = 'CLI_NOT_CONFIGURED';
            reason = CLI_NOT_CONFIGURED_MESSAGE;
            badge = '⛔ CLI not configured';
        }
        else if (skipped.length > 0 &&
            skipped.every((entry) => entry.reason === 'context_window_too_small')) {
            code = 'CONTEXT_TOO_LARGE';
            reason = 'Request exceeds the context window of all available candidates';
            badge = '⛔ context too large';
        }
        else if (skipped.length > 0 &&
            skipped.every((entry) => entry.reason === 'cooldown') &&
            (scope.source === 'global_lock' || scope.source === 'subagent_lock')) {
            code = 'LOCKED_TARGET_COOLDOWN';
            reason = `Routing is locked to ${scope.target}, which is in cooldown. Switch routing back to Agent Auto or retry later.`;
            badge = `⏳ ${scope.target} (locked cooldown)`;
        }
        return {
            allowed: false,
            scope,
            decisionMeta: rejectedMeta(scope, code, reason, badge, skipped, '', undefined, code === 'LOCKED_TARGET_COOLDOWN'
                ? {
                    hint: 'Unlock routing (POST /_hub/routing {"lockedTarget":null} or switch Agent Auto in HUD) to let the router pick another provider.',
                    suggestedAction: 'unlock_auto',
                }
                : undefined),
            candidates: [],
        };
    }
    const preferCliForLocalFiles = request.requiresLocalFiles === true &&
        !pinnedRequestedId &&
        !scope.isExplicitLock &&
        !scope.isExplicitSingleTarget &&
        !scope.isCliSingleLock &&
        scope.strategy !== 'single_target';
    const preferApiForWebAccess = request.webAccess === true &&
        !pinnedRequestedId &&
        !scope.isExplicitLock &&
        !scope.isExplicitSingleTarget &&
        !scope.isCliSingleLock &&
        scope.strategy !== 'single_target';
    const ranked = rankCandidates(eligibleNodes, scope.strategy, effectiveState, {
        now,
        ...(preferCliForLocalFiles ? { requiresLocalFiles: true } : {}),
        ...(preferApiForWebAccess ? { webAccess: true } : {}),
        ...(request.prompt ? { prompt: request.prompt } : {}),
        ...(request.memoryScorer ? { memoryScorer: request.memoryScorer } : {}),
        ...(request.temporaryBoostProviders
            ? { temporaryBoostProviders: request.temporaryBoostProviders }
            : {}),
    });
    const first = ranked[0];
    const reason = buildAllowedReason(reasonHint, scope, first);
    const displayBadge = buildDisplayBadge(scope, first, reasonHint);
    const decisionMeta = {
        allowed: true,
        target: scope.target,
        providerId: first.provider.id,
        modelId: first.model.id,
        ...(scope.tierId ? { tier: scope.tierId } : {}),
        reason,
        displayBadge,
        ...(first.warning ? { warning: first.warning } : {}),
        ...(first.autoSwitched !== undefined ? { autoSwitched: first.autoSwitched } : {}),
        ...(first.overwriteDefault !== undefined ? { overwriteDefault: first.overwriteDefault } : {}),
        scopeSource: scope.source,
        skipped: built.skipped,
    };
    return { allowed: true, scope, decisionMeta, candidates: ranked };
}
/**
 * Build the gated eligible node pool without ranking (helper for 3b/3c).
 */
function buildPlanCandidates(request, state, configs) {
    const cfg = configs ?? DEFAULT_CONFIGS;
    const now = request.now ?? Date.now();
    const effectiveState = (0, types_1.resolveEffectiveStateForSession)(state, request.sessionId, now);
    const { scope: baseScope } = resolveScope(request, effectiveState, cfg);
    const archAdjustment = applyArchitectureRoutingPolicy(request, effectiveState, cfg, baseScope);
    if (archAdjustment.rejected) {
        return { scope: baseScope, candidates: [], skipped: [], rejectedCode: archAdjustment.rejected.code };
    }
    const scope = archAdjustment.scope;
    const disabledLabel = precheckTargetDisabled(request, scope, effectiveState, cfg);
    if (disabledLabel) {
        return { scope, candidates: [], skipped: [], rejectedCode: 'POLICY_DISABLED' };
    }
    if (request.channel === 'native_subagent' && scope.isCliSingleLock) {
        return { scope, candidates: [], skipped: [], rejectedCode: 'NO_CANDIDATES' };
    }
    const built = buildEligible(scope, request, effectiveState, cfg, now);
    if (built.reject) {
        return {
            scope,
            candidates: [],
            skipped: built.skipped,
            rejectedCode: built.reject.code,
        };
    }
    const pinnedRequestedId = typeof request.pinnedProviderId === 'string' ? request.pinnedProviderId.trim() : '';
    const pinnedNodes = built.pairs.map((pair) => pair.node);
    return {
        scope,
        candidates: pinnedRequestedId
            ? pinnedNodes.filter((node) => node.provider.id === pinnedRequestedId || (0, costRouter_1.workbuddySourceForProvider)(node.provider) === pinnedRequestedId)
            : pinnedNodes,
        skipped: built.skipped,
    };
}
// ───────────────────────────── Live provider priority snapshot (§4) ─────────────────────────────
/** Round to 1 decimal place (priority snapshot scores are display values). */
function roundPriority1(value) {
    const n = typeof value === 'number' && Number.isFinite(value) ? value : 0;
    return Math.round(n * 10) / 10;
}
function emptyPriorityBreakdown() {
    return {
        baseQuotaTierScore: 0,
        reliabilityScore: 0,
        urgencyBonus: 0,
        costScore: 0,
        manualPriorityBonus: 0,
        modePreferenceBonus: 0,
        temporaryBoostBonus: 0,
        penalties: 0,
    };
}
function unavailableProviderPriority() {
    return {
        rank: 0,
        score: -1000,
        quotaTier: 'unavailable',
        quotaTierLabel: quotaTierResolver_1.QUOTA_TIER_LABELS.unavailable,
        reliable: false,
        routable: false,
        manualBoost: 0,
        breakdown: emptyPriorityBreakdown(),
    };
}
/**
 * Compute the live per-provider computed priority snapshot (rank/score/quota
 * tier + breakdown) used by HUD diagnostics and provider-priority previews.
 * Pure: resolves eligibility via the same Stage 2 gate + Stage 3 ranking as
 * `resolveRoutingPlan`, in default auto mode.
 */
function computeProviderPrioritySnapshot(state, configs, options) {
    const now = options?.now ?? Date.now();
    const effectiveState = (0, types_1.resolveEffectiveStateForSession)(state, options?.sessionId);
    let strategy;
    if (effectiveState.routing?.allowAgentPickEngine === false) {
        const classified = classifyLockTarget((0, types_1.normalizeRoutingTarget)(effectiveState.routing.lockedTarget), configs);
        strategy =
            classified.strategy === 'free_first'
                ? 'free_first'
                : classified.strategy === 'cheap_workhorse'
                    ? 'cheap_workhorse'
                    : 'free_then_cheap';
    }
    else {
        strategy = 'free_then_cheap';
    }
    const scope = {
        source: 'default_auto',
        strategy,
        target: strategy,
        isExplicitLock: false,
        isExplicitSingleTarget: false,
        isCliSingleLock: false,
    };
    const request = {
        channel: 'hub_mcp',
        cliReady: options?.cliReady ?? true,
        estimatedTokens: 0,
        now,
        ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
        ...(options?.visibleProviders
            ? { visibleProviderIds: new Set(options.visibleProviders.map((p) => p.id)) }
            : {}),
    };
    const built = buildEligible(scope, request, effectiveState, configs, now);
    const ranked = built.reject || built.pairs.length === 0
        ? []
        : rankCandidatesWithBreakdown(built.pairs.map((pair) => pair.node), strategy, effectiveState, { now, memoryScorer: options?.memoryScorer });
    // Best (first) ranked entry per provider — keyed by canonical AND raw id.
    const bestByProvider = new Map();
    for (const entry of ranked) {
        const rawId = entry.candidate.provider.id;
        const canonical = canonicalProviderId(rawId);
        if (canonical && !bestByProvider.has(canonical))
            bestByProvider.set(canonical, entry);
        if (rawId && !bestByProvider.has(rawId))
            bestByProvider.set(rawId, entry);
    }
    const list = options?.visibleProviders ?? configs.providers.providers;
    const entries = [];
    for (const p of list) {
        if (!p || typeof p.id !== 'string' || !p.id)
            continue;
        const meta = p;
        const configured = meta.configured !== false;
        const best = bestByProvider.get(p.id) ?? bestByProvider.get(canonicalProviderId(p.id));
        // Native / escalation-only providers never participate in auto routing.
        if (meta.category === 'native' || meta.driver === 'agy_official_native' || !best) {
            entries.push({ id: p.id, configured, priority: unavailableProviderPriority() });
            continue;
        }
        const c = best.candidate;
        const quotaTier = c.quotaTier ?? 'paid_payg';
        const baseQuotaTierScore = roundPriority1(c.baseQuotaTierScore ?? quotaTierResolver_1.QUOTA_TIER_BASE_SCORES[quotaTier]);
        const reliabilityScore = roundPriority1(c.reliabilityScore ?? 6.4);
        const urgencyBonus = roundPriority1(c.urgencyBonus ?? 0);
        const costScore = roundPriority1(c.costScoreContribution ?? 0);
        const manualPriorityBonus = roundPriority1(c.manualPriorityBonus ?? 0);
        const modePreferenceBonus = roundPriority1(c.modePreferenceBonus ?? 0);
        const temporaryBoostBonus = roundPriority1(c.temporaryBoostBonus ?? 0);
        const penalties = roundPriority1(c.penalties ?? 0);
        const score = roundPriority1(best.breakdown.totalScore);
        const reliable = penalties > -30 && reliabilityScore >= 0;
        const manualBoost = roundPriority1(manualPriorityBonus + modePreferenceBonus);
        const breakdown = {
            baseQuotaTierScore,
            reliabilityScore,
            urgencyBonus,
            costScore,
            manualPriorityBonus,
            modePreferenceBonus,
            temporaryBoostBonus,
            penalties,
        };
        const priority = {
            rank: 0,
            score,
            quotaTier,
            quotaTierLabel: quotaTierResolver_1.QUOTA_TIER_LABELS[quotaTier],
            reliable,
            routable: true,
            manualBoost,
            bestModelId: c.model.id,
            breakdown,
            ...(temporaryBoostBonus > 0 ? { temporaryBoost: temporaryBoostBonus } : {}),
            ...(c.temporaryBoostReason ? { temporaryBoostReason: c.temporaryBoostReason } : {}),
        };
        entries.push({ id: p.id, configured, priority });
    }
    entries.sort((a, b) => {
        const routableDelta = Number(b.priority.routable) - Number(a.priority.routable);
        if (routableDelta !== 0)
            return routableDelta;
        const scoreDelta = b.priority.score - a.priority.score;
        if (Math.abs(scoreDelta) > SCORE_TIE_EPSILON)
            return scoreDelta;
        const configuredDelta = Number(b.configured) - Number(a.configured);
        if (configuredDelta !== 0)
            return configuredDelta;
        return a.id.localeCompare(b.id);
    });
    const snapshot = new Map();
    entries.forEach((entry, index) => {
        snapshot.set(entry.id, { ...entry.priority, rank: index + 1 });
    });
    return snapshot;
}
//# sourceMappingURL=routingPlan.js.map