"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.THINKING_LEVELS = exports.HUB_LIVE_DELTA_CHANNEL = exports.MAX_SESSION_SETTINGS_ENTRIES = exports.SESSION_SETTINGS_TTL_MS = exports.MAX_SESSION_ID_LENGTH = exports.MAX_CUSTOM_PROMPT_SNIPPET_LENGTH = exports.PEER_REVIEW_ON_EXHAUSTED = exports.PEER_REVIEW_STRATEGIES = exports.MAX_AUTO_LEVEL_FILES = exports.AUTO_LEVEL_REASONS = exports.FRESH_INSTALL_ARCHITECTURE_MODE = exports.DEFAULT_ARCHITECTURE_MODE = exports.AGENT_ARCHITECTURE_MODES = exports.WORKBUDDY_LOW_COST_MAX_MULTIPLIER = exports.WORKBUDDY_PERMISSION_MODES = exports.WORKBUDDY_SOURCE_IDS = exports.WORKBUDDY_SOURCE_INTL = exports.WORKBUDDY_SOURCE_CN = exports.WORKBUDDY_EDITIONS = void 0;
exports.normalizeWorkbuddyEdition = normalizeWorkbuddyEdition;
exports.normalizeRoutingTarget = normalizeRoutingTarget;
exports.parseRoutingTargetInput = parseRoutingTargetInput;
exports.validateRoutingTargetInput = validateRoutingTargetInput;
exports.normalizeLockedTarget = normalizeLockedTarget;
exports.normalizeAgentArchitectureMode = normalizeAgentArchitectureMode;
exports.normalizeNonSoloArchitectureMode = normalizeNonSoloArchitectureMode;
exports.isStrictRestrictionsAllowedMode = isStrictRestrictionsAllowedMode;
exports.createDefaultCustomArchitectureRule = createDefaultCustomArchitectureRule;
exports.normalizeCustomArchitectureRule = normalizeCustomArchitectureRule;
exports.createDefaultArchitectureState = createDefaultArchitectureState;
exports.normalizeArchitectureState = normalizeArchitectureState;
exports.normalizeSessionId = normalizeSessionId;
exports.normalizeAutoLevelState = normalizeAutoLevelState;
exports.resolveEffectiveStateForSession = resolveEffectiveStateForSession;
exports.createDefaultPeerReviewPolicy = createDefaultPeerReviewPolicy;
exports.normalizePeerReviewPolicy = normalizePeerReviewPolicy;
exports.nodeKey = nodeKey;
exports.splitNodeKey = splitNodeKey;
exports.isThinkingLevel = isThinkingLevel;
exports.isProviderDisabled = isProviderDisabled;
exports.getProviderModelWhitelist = getProviderModelWhitelist;
exports.isModelAllowedByWhitelist = isModelAllowedByWhitelist;
exports.WORKBUDDY_EDITIONS = ['cn', 'intl', 'cloudhosted', 'selfhosted', 'iOA'];
/** Contract v1 §A — dual WorkBuddy virtual source ids. */
exports.WORKBUDDY_SOURCE_CN = 'workbuddy-cn';
exports.WORKBUDDY_SOURCE_INTL = 'workbuddy-intl';
exports.WORKBUDDY_SOURCE_IDS = [exports.WORKBUDDY_SOURCE_CN, exports.WORKBUDDY_SOURCE_INTL];
exports.WORKBUDDY_PERMISSION_MODES = [
    'acceptEdits',
    'bypassPermissions',
    'default',
    'plan',
    'dontAsk',
    'auto',
];
function normalizeWorkbuddyEdition(value) {
    if (typeof value !== 'string')
        return 'cn';
    const trimmed = value.trim();
    if (trimmed === 'intl' || trimmed === 'external')
        return 'intl';
    if (trimmed === 'cloudhosted')
        return 'cloudhosted';
    if (trimmed === 'selfhosted')
        return 'selfhosted';
    if (trimmed === 'iOA' || trimmed.toLowerCase() === 'ioa')
        return 'iOA';
    return 'cn';
}
/** Maximum WorkBuddy multiplier routed through the low-cost Workhorse tier. */
exports.WORKBUDDY_LOW_COST_MAX_MULTIPLIER = 0.35;
const INVALID_ROUTING_TARGET_HINT = 'Use null, "auto", or an empty string to unlock routing; otherwise pick a tier (free_first | cheap_workhorse), a WorkBuddy selector (workbuddy | workbuddy-cn | workbuddy-intl), or a provider/provider:model target.';
function normalizeRoutingTarget(target) {
    if (target === null || target === undefined)
        return 'auto';
    if (typeof target !== 'string')
        return 'auto';
    const raw = target.trim();
    if (!raw)
        return 'auto';
    const lower = raw.toLowerCase();
    if (lower === 'auto' || lower === 'unlock' || lower === 'none')
        return 'auto';
    if (lower === 'workbuddy_cli')
        return 'cheap_workhorse';
    if (lower === 'tier:free_first')
        return 'free_first';
    if (lower === 'tier:cheap_workhorse')
        return 'cheap_workhorse';
    if (lower === 'tier:free_then_cheap')
        return 'free_then_cheap';
    if (lower === 'free_first' || lower === 'cheap_workhorse' || lower === 'free_then_cheap')
        return lower;
    if (lower === 'wb-cn' || lower === 'workbuddy_cn' || lower === 'workbuddy:cn')
        return 'workbuddy-cn';
    if (lower === 'wb-intl' || lower === 'workbuddy_intl' || lower === 'workbuddy:intl')
        return 'workbuddy-intl';
    if (lower === 'ds')
        return 'deepseek';
    if (lower.startsWith('ds:'))
        return `deepseek:${raw.slice(3)}`;
    return raw;
}
function parseRoutingTargetInput(input) {
    if (input === null || input === undefined) {
        return { ok: true, canonical: 'auto', isUnlock: true };
    }
    if (typeof input !== 'string') {
        return {
            ok: false,
            canonical: '',
            isUnlock: false,
            error: 'invalid_locked_target',
            hint: 'lockedTarget must be a string or null (null, "", and "auto" unlock routing).',
        };
    }
    const raw = input.trim();
    if (!raw)
        return { ok: true, canonical: 'auto', isUnlock: true };
    if (raw.length > 200 || /[\u0000-\u001f\u007f]/.test(raw)) {
        return {
            ok: false,
            canonical: '',
            isUnlock: false,
            error: 'invalid_locked_target',
            hint: INVALID_ROUTING_TARGET_HINT,
        };
    }
    const canonical = normalizeRoutingTarget(raw);
    if (canonical === 'auto')
        return { ok: true, canonical: 'auto', isUnlock: true };
    if (raw.startsWith(':') || raw.endsWith(':') || raw.includes('::')) {
        return {
            ok: false,
            canonical: '',
            isUnlock: false,
            error: 'invalid_locked_target',
            hint: INVALID_ROUTING_TARGET_HINT,
        };
    }
    return { ok: true, canonical, isUnlock: false };
}
/** Validate a routing target against the known provider/tier configs when available. */
function validateRoutingTargetInput(input, ctx) {
    const parsed = parseRoutingTargetInput(input);
    if (!parsed.ok || parsed.isUnlock || !ctx)
        return parsed;
    const canonical = parsed.canonical;
    const lower = canonical.toLowerCase();
    if (lower === 'free_first' ||
        lower === 'cheap_workhorse' ||
        lower === 'free_then_cheap' ||
        lower === 'workbuddy_or_workhorse') {
        return parsed;
    }
    const tierId = lower.startsWith('tier:') ? canonical.slice('tier:'.length).trim() : canonical;
    if (tierId && ctx.tiers && Object.prototype.hasOwnProperty.call(ctx.tiers, tierId)) {
        return parsed;
    }
    const colon = canonical.indexOf(':');
    const prefix = (colon > 0 ? canonical.slice(0, colon) : canonical).trim();
    const prefixLower = prefix.toLowerCase();
    const knownWorkbuddy = prefixLower === 'workbuddy' ||
        prefixLower === 'workbuddy-cn' ||
        prefixLower === 'workbuddy-intl' ||
        prefixLower === 'workbuddy_cn' ||
        prefixLower === 'workbuddy_intl' ||
        prefixLower === 'wb-cn' ||
        prefixLower === 'wb-intl' ||
        prefixLower === 'cn' ||
        prefixLower === 'intl' ||
        prefixLower === 'deepseek' ||
        prefixLower === 'ds';
    if (knownWorkbuddy)
        return parsed;
    if (canonical.startsWith('models/'))
        return parsed;
    if (ctx.providers && ctx.providers.length > 0) {
        if (ctx.providers.some((p) => p.id === prefix))
            return parsed;
        return {
            ok: false,
            canonical: '',
            isUnlock: false,
            error: 'unknown_locked_target',
            hint: `Unknown routing target "${canonical}". ${INVALID_ROUTING_TARGET_HINT}`,
        };
    }
    return parsed;
}
/**
 * Backward compatibility (Contract UI v3.3 §1.1): the standalone WorkBuddy CLI
 * tier/lock was merged into `cheap_workhorse`.
 */
function normalizeLockedTarget(target) {
    if (typeof target !== 'string')
        return target;
    const parsed = parseRoutingTargetInput(target);
    return parsed.ok ? parsed.canonical : target.trim();
}
exports.AGENT_ARCHITECTURE_MODES = [
    'solo',
    'auto',
    'demiurge',
    'orchestrator',
    'boss',
    'custom',
];
/** Fallback for persisted state that has no usable mode. */
exports.DEFAULT_ARCHITECTURE_MODE = 'demiurge';
/** Mode written into a brand-new hub-state.json. */
exports.FRESH_INSTALL_ARCHITECTURE_MODE = 'demiurge';
exports.AUTO_LEVEL_REASONS = ['files', 'verify', 'dag', 'request', 'panel'];
exports.MAX_AUTO_LEVEL_FILES = 32;
exports.PEER_REVIEW_STRATEGIES = [
    'different_provider',
    'higher_tier',
    'any_other_worker',
];
exports.PEER_REVIEW_ON_EXHAUSTED = [
    'escalate',
    'accept_with_warn',
    'fail',
];
exports.MAX_CUSTOM_PROMPT_SNIPPET_LENGTH = 2000;
function normalizeAgentArchitectureMode(value) {
    if (typeof value !== 'string')
        return null;
    const normalized = value.trim().toLowerCase();
    return exports.AGENT_ARCHITECTURE_MODES.includes(normalized)
        ? normalized
        : null;
}
function normalizeNonSoloArchitectureMode(value) {
    const mode = normalizeAgentArchitectureMode(value);
    return mode && mode !== 'solo' ? mode : null;
}
function isStrictRestrictionsAllowedMode(mode) {
    return mode !== 'solo' && mode !== 'custom';
}
function createDefaultCustomArchitectureRule() {
    return { version: 1, allowSubagents: true, allowDagOrchestrator: true, blindMainAgent: false };
}
function normalizeCustomArchitectureRule(raw, base = createDefaultCustomArchitectureRule()) {
    const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const out = {
        version: 1,
        allowSubagents: typeof obj.allowSubagents === 'boolean' ? obj.allowSubagents : base.allowSubagents,
        allowDagOrchestrator: typeof obj.allowDagOrchestrator === 'boolean' ? obj.allowDagOrchestrator : base.allowDagOrchestrator,
        blindMainAgent: typeof obj.blindMainAgent === 'boolean' ? obj.blindMainAgent : base.blindMainAgent,
    };
    if (obj.maxSubagentTurns === null) {
        /* explicit clear */
    }
    else if (obj.maxSubagentTurns !== undefined) {
        if (typeof obj.maxSubagentTurns === 'number' && Number.isFinite(obj.maxSubagentTurns)) {
            out.maxSubagentTurns = Math.min(100, Math.max(1, Math.round(obj.maxSubagentTurns)));
        }
        else if (base.maxSubagentTurns !== undefined) {
            out.maxSubagentTurns = base.maxSubagentTurns;
        }
    }
    else if (base.maxSubagentTurns !== undefined) {
        out.maxSubagentTurns = base.maxSubagentTurns;
    }
    if (Array.isArray(obj.allowedTiers)) {
        const tiers = Array.from(new Set(obj.allowedTiers
            .filter((entry) => typeof entry === 'string')
            .map((entry) => entry.trim().slice(0, 64))
            .filter(Boolean))).slice(0, 16);
        if (tiers.length > 0)
            out.allowedTiers = tiers;
    }
    else if (obj.allowedTiers === null || obj.allowedTiers === '') {
        /* explicit clear */
    }
    else if (base.allowedTiers && base.allowedTiers.length > 0) {
        out.allowedTiers = [...base.allowedTiers];
    }
    if (typeof obj.customPromptSnippet === 'string') {
        const snippet = obj.customPromptSnippet.trim().slice(0, exports.MAX_CUSTOM_PROMPT_SNIPPET_LENGTH);
        if (snippet)
            out.customPromptSnippet = snippet;
    }
    else if (obj.customPromptSnippet === null) {
        /* explicit clear */
    }
    else if (typeof base.customPromptSnippet === 'string' && base.customPromptSnippet) {
        out.customPromptSnippet = base.customPromptSnippet;
    }
    return out;
}
function createDefaultArchitectureState() {
    return { mode: exports.DEFAULT_ARCHITECTURE_MODE };
}
function normalizeArchitectureState(raw, base) {
    const fallback = base ?? createDefaultArchitectureState();
    const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const mode = normalizeAgentArchitectureMode(obj.mode) ?? fallback.mode;
    const out = { mode };
    if (mode === 'solo') {
        out.previousNonSoloMode =
            normalizeNonSoloArchitectureMode(obj.previousNonSoloMode) ??
                (fallback.previousNonSoloMode
                    ? fallback.previousNonSoloMode
                    : 'demiurge');
    }
    const baseRule = fallback.customRule ?? (mode === 'custom' ? createDefaultCustomArchitectureRule() : undefined);
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && Object.prototype.hasOwnProperty.call(obj, 'customRule')) {
        if (obj.customRule !== undefined && obj.customRule !== null) {
            out.customRule = normalizeCustomArchitectureRule(obj.customRule, baseRule);
        }
    }
    else if (baseRule) {
        out.customRule = normalizeCustomArchitectureRule(baseRule, baseRule);
    }
    if (mode === 'custom' && !out.customRule)
        out.customRule = createDefaultCustomArchitectureRule();
    const strictValue = typeof obj.strictRestrictions === 'boolean' ? obj.strictRestrictions : fallback.strictRestrictions;
    if (isStrictRestrictionsAllowedMode(mode) && strictValue === true) {
        out.strictRestrictions = true;
    }
    return out;
}
exports.MAX_SESSION_ID_LENGTH = 128;
exports.SESSION_SETTINGS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
exports.MAX_SESSION_SETTINGS_ENTRIES = 64;
const RESERVED_SESSION_IDS = new Set(['__proto__', 'constructor', 'prototype']);
/** REQ-029 — normalize a conversation/session identifier; null when invalid. */
function normalizeSessionId(value) {
    if (typeof value !== 'string')
        return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > exports.MAX_SESSION_ID_LENGTH)
        return null;
    if (RESERVED_SESSION_IDS.has(trimmed))
        return null;
    if (/[\u0000-\u001f\u007f]/.test(trimmed))
        return null;
    return trimmed;
}
function normalizeAutoLevelState(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return null;
    const obj = raw;
    if (obj.level !== 'light' && obj.level !== 'project')
        return null;
    const reason = exports.AUTO_LEVEL_REASONS.find((value) => value === obj.reason);
    if (!reason)
        return null;
    const files = Array.isArray(obj.files)
        ? obj.files
            .filter((value) => typeof value === 'string' && value.length > 0 && value.length <= 4096)
            .slice(0, exports.MAX_AUTO_LEVEL_FILES)
        : [];
    return {
        level: obj.level,
        pinned: obj.pinned === true,
        reason,
        at: typeof obj.at === 'number' && Number.isFinite(obj.at) ? obj.at : 0,
        ...(files.length > 0 ? { files } : {}),
    };
}
/** REQ-029 — pure session overlay resolver: missing/invalid session returns global state unchanged. */
function resolveEffectiveStateForSession(state, sessionId, now) {
    const sessionKey = normalizeSessionId(sessionId);
    if (!sessionKey)
        return state;
    const entries = state.sessionSettings;
    if (!entries || typeof entries !== 'object' || Array.isArray(entries))
        return state;
    if (!Object.prototype.hasOwnProperty.call(entries, sessionKey))
        return state;
    const entry = entries[sessionKey];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
        return state;
    const updatedAt = typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0;
    if (updatedAt <= 0)
        return state;
    if (now !== undefined && now - updatedAt > exports.SESSION_SETTINGS_TTL_MS)
        return state;
    const hasArch = entry.architecture !== undefined &&
        entry.architecture !== null &&
        typeof entry.architecture === 'object' &&
        !Array.isArray(entry.architecture);
    const hasRouting = entry.routing !== undefined &&
        entry.routing !== null &&
        typeof entry.routing === 'object' &&
        !Array.isArray(entry.routing);
    const hasDisabled = Array.isArray(entry.disabledProviders);
    const hasPriority = entry.providerPriority !== undefined &&
        entry.providerPriority !== null &&
        typeof entry.providerPriority === 'object' &&
        !Array.isArray(entry.providerPriority);
    const hasLowPrivacy = entry.lowPrivacyDisabled === true;
    const auto = normalizeAutoLevelState(entry.auto);
    if (!hasArch && !hasRouting && !hasDisabled && !hasPriority && !hasLowPrivacy && !auto)
        return state;
    const out = { ...state };
    if (hasArch) {
        out.architecture = normalizeArchitectureState(entry.architecture, normalizeArchitectureState(state.architecture));
    }
    if (auto && out.architecture?.mode === 'auto') {
        out.architecture = { ...out.architecture, autoLevel: auto.level };
    }
    if (hasRouting) {
        const routing = entry.routing;
        const merged = { ...state.routing };
        if (typeof routing.allowAgentPickEngine === 'boolean') {
            merged.allowAgentPickEngine = routing.allowAgentPickEngine;
        }
        if (typeof routing.lockedTarget === 'string') {
            merged.lockedTarget = routing.lockedTarget;
        }
        if (routing.paidFamilyOrder === 'workbuddy_first' || routing.paidFamilyOrder === 'api_first') {
            merged.paidFamilyOrder = routing.paidFamilyOrder;
        }
        if (routing.nativeTierFallbackMode === 'passthrough_with_warning' ||
            routing.nativeTierFallbackMode === 'block') {
            merged.nativeTierFallbackMode = routing.nativeTierFallbackMode;
        }
        const globalBoosts = Array.isArray(state.routing.temporaryBoosts)
            ? state.routing.temporaryBoosts
            : [];
        const sessionBoosts = Array.isArray(routing.temporaryBoosts) ? routing.temporaryBoosts : [];
        if (globalBoosts.length > 0 || sessionBoosts.length > 0) {
            merged.temporaryBoosts = [...globalBoosts, ...sessionBoosts];
        }
        else {
            delete merged.temporaryBoosts;
        }
        out.routing = merged;
    }
    if (hasLowPrivacy)
        out.lowPrivacyDisabledForSession = true;
    if (hasDisabled || hasLowPrivacy) {
        const baseDisabled = hasDisabled
            ? entry.disabledProviders
                .filter((v) => typeof v === 'string' && v.trim().length > 0)
                .map((v) => v.trim())
            : Array.isArray(state.disabledProviders)
                ? state.disabledProviders
                    .filter((v) => typeof v === 'string' && v.trim().length > 0)
                    .map((v) => v.trim())
                : [];
        const lowPrivacy = hasLowPrivacy && Array.isArray(state.lowPrivacyProviders)
            ? state.lowPrivacyProviders
                .filter((v) => typeof v === 'string' && v.trim().length > 0)
                .map((v) => v.trim())
            : [];
        const mergedDisabled = Array.from(new Set([...baseDisabled, ...lowPrivacy])).sort();
        if (mergedDisabled.length > 0 || hasDisabled)
            out.disabledProviders = mergedDisabled;
    }
    if (hasPriority) {
        const p = entry.providerPriority;
        out.providerPriority = {
            enabled: p.enabled === true,
            order: Array.isArray(p.order)
                ? Array.from(new Set(p.order.filter((v) => typeof v === 'string' && v.trim().length > 0)))
                : [],
        };
    }
    return out;
}
function createDefaultPeerReviewPolicy() {
    return {
        enabled: false,
        maxRounds: 1,
        reviewerStrategy: 'different_provider',
        maxReviewCostUsd: 0.1,
        stopOnPassOrNoDiff: true,
        onExhausted: 'escalate',
    };
}
function normalizePeerReviewPolicy(raw, base = createDefaultPeerReviewPolicy()) {
    const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const rawRounds = typeof obj.maxRounds === 'number' && Number.isFinite(obj.maxRounds) ? obj.maxRounds : base.maxRounds;
    const maxRounds = Math.min(2, Math.max(1, Math.round(rawRounds))) === 2 ? 2 : 1;
    const rawCost = typeof obj.maxReviewCostUsd === 'number' && Number.isFinite(obj.maxReviewCostUsd)
        ? obj.maxReviewCostUsd
        : base.maxReviewCostUsd;
    const maxReviewCostUsd = Math.max(0, Math.min(1000, rawCost));
    const strategy = typeof obj.reviewerStrategy === 'string' &&
        exports.PEER_REVIEW_STRATEGIES.includes(obj.reviewerStrategy)
        ? obj.reviewerStrategy
        : base.reviewerStrategy;
    const onExhausted = typeof obj.onExhausted === 'string' &&
        exports.PEER_REVIEW_ON_EXHAUSTED.includes(obj.onExhausted)
        ? obj.onExhausted
        : base.onExhausted;
    return {
        enabled: typeof obj.enabled === 'boolean' ? obj.enabled : base.enabled,
        maxRounds,
        reviewerStrategy: strategy,
        maxReviewCostUsd,
        stopOnPassOrNoDiff: typeof obj.stopOnPassOrNoDiff === 'boolean' ? obj.stopOnPassOrNoDiff : base.stopOnPassOrNoDiff,
        onExhausted,
    };
}
/** IPC channel for the lightweight live-delta channel (additive; `hub:state` stays authoritative). */
exports.HUB_LIVE_DELTA_CHANNEL = 'hub:live-delta';
/** Node key used for cooldowns / candidate identity: `<providerId>:<modelId>`. */
function nodeKey(providerId, modelId) {
    return `${providerId}:${modelId}`;
}
/** Split a node key back into provider/model. Model ids may contain `:`. */
function splitNodeKey(key) {
    const index = key.indexOf(':');
    if (index < 0)
        return { providerId: key, modelId: '' };
    return { providerId: key.slice(0, index), modelId: key.slice(index + 1) };
}
exports.THINKING_LEVELS = ['off', 'low', 'medium', 'high'];
function isThinkingLevel(value) {
    return typeof value === 'string' && exports.THINKING_LEVELS.includes(value);
}
function canonicalDisabledProviderId(providerId) {
    if (!providerId)
        return '';
    const id = providerId.trim().toLowerCase();
    if (!id)
        return '';
    if (id === exports.WORKBUDDY_SOURCE_CN ||
        id === 'workbuddy' ||
        id === 'workbuddy_cli' ||
        id === 'workbuddy:active' ||
        id === 'workbuddy_cn' ||
        id === 'wb-cn' ||
        id.startsWith('wb-cn:')) {
        return exports.WORKBUDDY_SOURCE_CN;
    }
    if (id === exports.WORKBUDDY_SOURCE_INTL ||
        id === 'workbuddy_intl' ||
        id === 'wb-intl' ||
        id.startsWith('wb-intl:')) {
        return exports.WORKBUDDY_SOURCE_INTL;
    }
    if (id === 'qoder' || id === 'qoder_cn' || id === 'qoder-cn')
        return 'qoder-cn';
    if (id === 'qoder_global' || id === 'qoder-global' || id === 'qoder-intl' || id === 'qoder_intl') {
        return 'qoder-global';
    }
    if (id === 'trae' || id === 'trae_cn' || id === 'trae-cn')
        return 'trae-cn';
    if (id === 'trae_global' || id === 'trae-global' || id === 'trae-intl' || id === 'trae_intl') {
        return 'trae-global';
    }
    if (id === 'ds')
        return 'deepseek';
    return id;
}
/** True when the user has explicitly disabled `providerId` in HubState. */
function isProviderDisabled(state, providerId) {
    if (!providerId || !Array.isArray(state.disabledProviders) || state.disabledProviders.length === 0) {
        return false;
    }
    const targetRaw = providerId.trim().toLowerCase();
    const targetCanonical = canonicalDisabledProviderId(providerId);
    for (const entry of state.disabledProviders) {
        if (typeof entry !== 'string')
            continue;
        const entryRaw = entry.trim().toLowerCase();
        if (!entryRaw)
            continue;
        if (entryRaw === targetRaw)
            return true;
        const entryCanonical = canonicalDisabledProviderId(entry);
        if (entryCanonical && entryCanonical === targetCanonical)
            return true;
    }
    return false;
}
/** Resolve effective model whitelist for a provider (empty array = allow all available models). */
function getProviderModelWhitelist(state, providerId) {
    if (!state?.providerSettings || !providerId)
        return [];
    const norm = providerId.trim().toLowerCase();
    const settings = state.providerSettings[providerId] ??
        Object.entries(state.providerSettings).find(([k]) => k.trim().toLowerCase() === norm)?.[1];
    if (!settings)
        return [];
    const raw = Array.isArray(settings.modelWhitelist)
        ? settings.modelWhitelist
        : Array.isArray(settings.enabledFreeModels)
            ? settings.enabledFreeModels
            : [];
    const out = [];
    const seen = new Set();
    for (const item of raw) {
        if (typeof item !== 'string')
            continue;
        const trimmed = item.trim();
        if (!trimmed)
            continue;
        const lower = trimmed.toLowerCase();
        if (seen.has(lower))
            continue;
        seen.add(lower);
        out.push(trimmed);
    }
    return out;
}
/** True when `modelId` is permitted by the provider's model whitelist (always true if whitelist is empty). */
function isModelAllowedByWhitelist(state, providerId, modelId) {
    const whitelist = getProviderModelWhitelist(state, providerId);
    if (whitelist.length === 0)
        return true;
    const target = String(modelId || '').trim().toLowerCase();
    if (!target)
        return false;
    return whitelist.some((entry) => entry.toLowerCase() === target);
}
//# sourceMappingURL=types.js.map