"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MODEL_FAMILY_RULES = void 0;
exports.normalizeModelId = normalizeModelId;
exports.resolveModelFamily = resolveModelFamily;
exports.resolveModelFamilyId = resolveModelFamilyId;
exports.findSiblingModelsInProvider = findSiblingModelsInProvider;
/**
 * Canonical form used for every comparison: lower-case, vendor namespace and
 * `:free`/`@version` decorations stripped, so `anthropic/claude-sonnet-4:beta`
 * and `claude-sonnet-4` collapse onto the same key.
 */
function normalizeModelId(modelId) {
    if (typeof modelId !== 'string')
        return '';
    return modelId
        .trim()
        .toLowerCase()
        .replace(/^.*\//, '')
        .replace(/@.*$/, '')
        .replace(/:(free|beta|latest|preview|stable|extended)$/g, '')
        .trim();
}
exports.MODEL_FAMILY_RULES = [
    {
        id: 'claude',
        label: 'Claude Sonnet/Opus',
        matches: (n) => /claude/.test(n),
        tier: (n) => (/opus/.test(n) ? 'opus' : /sonnet/.test(n) ? 'sonnet' : /haiku/.test(n) ? 'haiku' : 'other'),
    },
    {
        id: 'gemini',
        label: 'Gemini Pro/Flash',
        matches: (n) => /gemini/.test(n),
        tier: (n) => (/flash/.test(n) ? 'flash' : /pro/.test(n) ? 'pro' : 'other'),
    },
    {
        id: 'gpt',
        label: 'GPT-4o/5',
        matches: (n) => /(^|-)gpt-|chatgpt|^o[1-9](-|$)/.test(n),
        tier: (n) => (/gpt-5/.test(n) ? '5' : /4o/.test(n) ? '4o' : 'other'),
    },
    {
        id: 'deepseek',
        label: 'DeepSeek V3/R1',
        matches: (n) => /deepseek/.test(n),
        tier: (n) => (/reasoner|(^|-)r1(-|$)/.test(n) ? 'r1' : /(^|-)v3|chat/.test(n) ? 'v3' : 'other'),
    },
    {
        id: 'qwen-coder',
        label: 'Qwen Coder',
        matches: (n) => /qwen/.test(n) && /coder/.test(n),
        tier: (n) => (/coder/.test(n) ? 'coder' : 'other'),
    },
];
/** Resolve the same-family rule for a model id, or `null` when it has no family. */
function resolveModelFamily(modelId) {
    const normalized = normalizeModelId(modelId);
    if (!normalized)
        return null;
    for (const rule of exports.MODEL_FAMILY_RULES) {
        if (rule.matches(normalized))
            return rule;
    }
    return null;
}
function resolveModelFamilyId(modelId) {
    return resolveModelFamily(modelId)?.id ?? null;
}
function toModelPredicate(filter) {
    if (!filter)
        return () => true;
    if (typeof filter === 'function')
        return filter;
    const allowed = new Set(filter.map((id) => normalizeModelId(id)).filter((id) => id.length > 0));
    return (model) => allowed.has(normalizeModelId(model.id));
}
/**
 * Cheaper-first ranking (same-family degradation): free models first, then known
 * prices ascending, then models without price metadata.
 */
function priceRank(model) {
    if (model.is_free)
        return -1;
    const inPrice = model.price_per_1m_in;
    const outPrice = model.price_per_1m_out;
    if (inPrice === undefined && outPrice === undefined)
        return Number.POSITIVE_INFINITY;
    return (inPrice ?? 0) + (outPrice ?? 0);
}
/**
 * Same-provider, same-family models that can replace `failedModelId` seamlessly.
 *
 * Exclusions applied before ranking: the failed model itself, duplicate ids,
 * models marked `available: false`, models of another family, and models rejected
 * by `allowedModelFilter` (whitelist of ids, or a predicate).
 *
 * Order: same-tier siblings first, then cheaper (degrading) models, then the
 * provider's declared order — deterministic for callers appending to a queue.
 */
function findSiblingModelsInProvider(provider, failedModelId, allowedModelFilter) {
    const family = resolveModelFamily(failedModelId);
    if (!family)
        return [];
    const failedNormalized = normalizeModelId(failedModelId);
    if (!failedNormalized)
        return [];
    const failedTier = family.tier(failedNormalized);
    const isAllowed = toModelPredicate(allowedModelFilter);
    const models = Array.isArray(provider?.models) ? provider.models : [];
    const seen = new Set();
    const candidates = [];
    models.forEach((model, index) => {
        const id = model?.id;
        if (typeof id !== 'string' || !id.trim())
            return;
        const normalized = normalizeModelId(id);
        if (!normalized || seen.has(normalized))
            return;
        seen.add(normalized);
        if (normalized === failedNormalized)
            return;
        if (model.available === false)
            return;
        if (!family.matches(normalized))
            return;
        if (!isAllowed(model))
            return;
        candidates.push({
            model,
            sameTier: family.tier(normalized) === failedTier,
            price: priceRank(model),
            index,
        });
    });
    candidates.sort((a, b) => {
        if (a.sameTier !== b.sameTier)
            return a.sameTier ? -1 : 1;
        if (a.price !== b.price)
            return a.price - b.price;
        return a.index - b.index;
    });
    return candidates.map((entry) => entry.model);
}
//# sourceMappingURL=modelFamilyFallback.js.map