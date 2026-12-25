"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.mapWorkerTierToGeminiTier = mapWorkerTierToGeminiTier;
exports.defaultThinkingLevelForTier = defaultThinkingLevelForTier;
exports.classifyGeminiTaskProfile = classifyGeminiTaskProfile;
exports.resolveGeminiTeamCandidate = resolveGeminiTeamCandidate;
const types_1 = require("./types");
const PRO_ROLE_RE = /\b(plan|architect|review|audit|security|debug|rca|arbitrat|escalat|orchestrat|peer[_-]?review)/i;
const LITE_ROLE_RE = /\b(explor|search|scan|research|summariz|extract|translat|format|compact|classif|manifest|index|triage)/i;
const LOGIC_FAILURE_KINDS = new Set(['app-logic', 'test-logic']);
const TIER_ORDER = ['flash_lite', 'flash', 'pro'];
function mapWorkerTierToGeminiTier(workerTier) {
    switch (workerTier) {
        case 'tier_fast':
            return 'flash_lite';
        case 'tier_standard':
            return 'flash';
        case 'tier_reasoning':
            return 'pro';
    }
}
function defaultThinkingLevelForTier(tier, hasWriteDomain = false) {
    switch (tier) {
        case 'flash_lite':
            return 'off';
        case 'flash':
            return hasWriteDomain ? 'medium' : 'low';
        case 'pro':
            return 'high';
    }
}
function classifyGeminiTaskProfile(input) {
    const channel = input.channel ?? (input.tool === 'native_subagent' ? 'native_subagent' : 'api_agent');
    const isApiChannel = channel === 'api_agent';
    const roleHint = [input.typeName, input.role, input.objective].filter(Boolean).join(' ');
    const tokens = typeof input.estimatedInputTokens === 'number' && Number.isFinite(input.estimatedInputTokens)
        ? Math.max(0, input.estimatedInputTokens)
        : 0;
    let tier;
    let reason = 'standard_execution';
    const normalizedSelector = (input.selector ?? '').trim().toLowerCase();
    if (normalizedSelector === 'flash_lite' || normalizedSelector === 'flash' || normalizedSelector === 'pro') {
        tier = normalizedSelector;
        reason = `explicit_tier:${tier}`;
    }
    else if (PRO_ROLE_RE.test(roleHint) || tokens >= 80000) {
        tier = 'pro';
        reason = tokens >= 80000 ? 'large_context_reasoning' : 'complex_role_reasoning';
    }
    else if ((input.tool === 'offload_fast_task' || (!input.hasWriteDomain && LITE_ROLE_RE.test(roleHint))) &&
        tokens < 40000) {
        tier = 'flash_lite';
        reason = 'fast_readonly_classification';
    }
    else {
        tier = 'flash';
        reason = input.hasWriteDomain ? 'standard_write_task' : 'standard_read_task';
    }
    let escalatedFrom;
    const failures = typeof input.failureCount === 'number' && input.failureCount > 0 ? Math.floor(input.failureCount) : 0;
    const failureKind = input.lastFailureKind ?? 'unknown';
    if (failures >= 1 && LOGIC_FAILURE_KINDS.has(failureKind) && tier !== 'pro') {
        const idx = TIER_ORDER.indexOf(tier);
        const nextTier = TIER_ORDER[Math.min(TIER_ORDER.length - 1, idx + 1)];
        const budgetExhausted = nextTier === 'pro' &&
            typeof input.remainingBudgetUsd === 'number' &&
            Number.isFinite(input.remainingBudgetUsd) &&
            input.remainingBudgetUsd <= 0;
        if (budgetExhausted) {
            reason = `${reason};escalation_budget_capped`;
        }
        else {
            escalatedFrom = tier;
            tier = nextTier;
            reason = `escalated:${escalatedFrom}->${tier}(${failureKind})`;
        }
    }
    else if (failures >= 1 && !LOGIC_FAILURE_KINDS.has(failureKind)) {
        reason = `${reason};no_escalate_on_${failureKind}`;
    }
    const preferStructuredJson = Boolean(input.preferStructuredJson) && isApiChannel;
    return {
        tier,
        thinkingLevel: defaultThinkingLevelForTier(tier, Boolean(input.hasWriteDomain)),
        preferStructuredJson,
        allowUpgradeOnRetry: tier !== 'pro',
        canApplyThinkingBudget: isApiChannel,
        canApplyResponseSchema: isApiChannel,
        canApplyCachedContent: isApiChannel,
        ...(escalatedFrom ? { escalatedFrom } : {}),
        reason,
    };
}
function modelMatchesGeminiTier(modelId, tier) {
    const lower = modelId.toLowerCase();
    if (!lower.includes('gemini'))
        return false;
    if (tier === 'flash_lite') {
        return lower.includes('flash-lite') || lower.includes('flash_lite');
    }
    if (tier === 'flash') {
        return lower.includes('flash') && !lower.includes('flash-lite') && !lower.includes('flash_lite');
    }
    return lower.includes('pro') || lower.includes('ultra') || lower.includes('thinking');
}
function classifyProviderSource(provider, modelId) {
    const pid = provider.id.toLowerCase();
    if (pid.includes('cloudcode') || pid.includes('google_native') || pid === 'google-native') {
        return 'google_native_pool';
    }
    if (provider.api_format === 'google' || pid.includes('gemini') || pid === 'google') {
        return 'google_api';
    }
    if (pid.includes('openrouter') && modelId.toLowerCase().includes(':free')) {
        return 'openrouter_free';
    }
    return 'other_gemini';
}
function isCoolingDown(state, providerId, nowMs) {
    const entry = state.cooldowns?.[providerId];
    if (!entry)
        return false;
    const until = typeof entry.until === 'number' ? entry.until : 0;
    return until > nowMs;
}
/**
 * Resolves the best available Gemini candidate for `tier`, respecting:
 *  - REQ-029 session effective state (Solo blocks dispatch -> returns null)
 *  - Provider disabled state & cooldowns (aligned with Google Native Pool)
 *  - REQ-021 free-first preference within the requested tier
 *  - Fallback to native IDE tier passthrough (`flash_lite` / `flash` / `pro`)
 */
function resolveGeminiTeamCandidate(tier, ctx) {
    const nowMs = ctx.nowMs ?? Date.now();
    const effectiveState = (0, types_1.resolveEffectiveStateForSession)(ctx.state, ctx.sessionId, nowMs);
    if (effectiveState.architecture?.mode === 'solo') {
        return null;
    }
    const preferFree = ctx.preferFree !== false;
    const priorityOrder = Array.isArray(effectiveState.providerPriority)
        ? effectiveState.providerPriority
        : [];
    const scored = [];
    for (const provider of ctx.providers) {
        if (!provider || provider.driver === 'cli_subagent' || provider.driver === 'ide')
            continue;
        if ((0, types_1.isProviderDisabled)(effectiveState, provider.id))
            continue;
        if (isCoolingDown(effectiveState, provider.id, nowMs))
            continue;
        const models = Array.isArray(provider.models) ? provider.models : [];
        for (const model of models) {
            if (!model?.id || !modelMatchesGeminiTier(model.id, tier))
                continue;
            const isFree = model.is_free === true ||
                model.id.toLowerCase().includes(':free') ||
                ((model.price_per_1m_in ?? 0) === 0 && (model.price_per_1m_out ?? 0) === 0 && provider.id.toLowerCase().includes('free'));
            const source = classifyProviderSource(provider, model.id);
            const sourceRank = source === 'google_native_pool'
                ? 0
                : source === 'google_api'
                    ? 1
                    : source === 'openrouter_free'
                        ? 2
                        : 3;
            const pIdx = priorityOrder.indexOf(provider.id);
            const priorityRank = pIdx >= 0 ? pIdx : 999;
            const cost = (model.price_per_1m_in ?? 0) + (model.price_per_1m_out ?? 0);
            scored.push({
                candidate: {
                    providerId: provider.id,
                    modelId: model.id,
                    isFree,
                    source,
                },
                freeBucket: preferFree ? (isFree ? 0 : 1) : 0,
                sourceRank,
                priorityRank,
                cost,
            });
        }
    }
    scored.sort((a, b) => a.freeBucket - b.freeBucket ||
        a.sourceRank - b.sourceRank ||
        a.priorityRank - b.priorityRank ||
        a.cost - b.cost);
    if (scored.length > 0) {
        return scored[0].candidate;
    }
    return {
        providerId: 'native',
        modelId: tier,
        isFree: true,
        source: 'native_passthrough',
    };
}
//# sourceMappingURL=geminiTeamPolicy.js.map