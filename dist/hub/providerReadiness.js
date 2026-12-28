"use strict";
/**
 * Single source of truth for provider readiness.
 *
 * Pure, dependency-free evaluator shared by Hub runtime, HUD, the PreInvocation
 * reminder hook and diagnostics so the "Free Workers Ready" count reflects what
 * can actually be dispatched right now.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.evaluateProviderReadiness = evaluateProviderReadiness;
function evaluateProviderReadiness(input) {
    const provider = input?.provider;
    const providerId = String(provider?.id ?? '').trim();
    const normId = providerId.toLowerCase();
    const nowMs = typeof input?.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    const block = (blockReason, detail) => ({
        providerId,
        ready: false,
        blockReason,
        detail,
    });
    if (!provider || !providerId) {
        return block('disabled', 'Provider is missing an id');
    }
    // 1. Manually disabled providers.
    const disabled = input.disabledProviders ?? [];
    if (disabled.some((entry) => {
        const key = normalizeId(entry);
        return key === normId;
    })) {
        return block('disabled', `${providerId} is disabled`);
    }
    // 2. Temporarily unavailable ledger (expired recoverAt auto-recovers).
    const availability = input.availability ?? {};
    const availRec = availability[normId] ?? availability[providerId];
    if (availRec && availRec.status === 'unavailable') {
        const recoverMs = toTimestampMs(availRec.recoverAt);
        const expired = availRec.recoverAt
            ? Number.isFinite(recoverMs) && recoverMs <= nowMs
            : false;
        if (!expired) {
            return block('unavailable', typeof availRec.detail === 'string' && availRec.detail
                ? String(availRec.detail)
                : `${providerId} is temporarily unavailable`);
        }
    }
    // 3. WorkBuddy dual-source login gate.
    if (normId === 'workbuddy-cn' || normId === 'workbuddy-intl') {
        const source = input.workbuddySources?.[normId] ?? input.workbuddySources?.[providerId];
        if (!source ||
            source.enabled === false ||
            source.loggedIn !== true ||
            source.auth?.state === 'disconnected') {
            return block('not_logged_in', `${providerId} is not logged in (${source?.auth?.state || (source?.enabled === false ? 'disabled' : 'logged_out')})`);
        }
    }
    // 4. Model list checks.
    const models = Array.isArray(provider.models) ? provider.models.filter((model) => Boolean(model)) : [];
    if (models.length === 0) {
        return block('no_models', `${providerId} has no configured models`);
    }
    if (models.every((model) => model.available === false)) {
        return block('all_models_unavailable', `${providerId} has no available models (all models are marked unavailable)`);
    }
    // 5. Active provider-level cooldown (wildcard or every model cooled down).
    const cooldowns = input.cooldowns ?? {};
    const wildcardCooldown = cooldowns[`${providerId}:*`] ?? cooldowns[`${normId}:*`];
    if (isCooldownActive(wildcardCooldown, nowMs)) {
        return block('provider_cooldown', `${providerId} is in cooldown until ${formatCooldownUntil(wildcardCooldown)}`);
    }
    const everyModelCoolingDown = models.length > 0 &&
        models.every((model) => {
            const key = `${providerId}:${model.id}`;
            const altKey = `${normId}:${model.id}`;
            return isCooldownActive(cooldowns[key] ?? cooldowns[altKey], nowMs);
        });
    if (everyModelCoolingDown) {
        return block('provider_cooldown', `${providerId} models are all in cooldown`);
    }
    // 6. Remote API providers require a key unless keyless/local.
    const driver = String(provider.driver || '').trim().toLowerCase();
    if (driver === 'api_agent') {
        const rawApiKey = typeof provider.api_key === 'string'
            ? provider.api_key.trim()
            : typeof provider.apiKey === 'string'
                ? provider.apiKey.trim()
                : '';
        const explicitKeyless = rawApiKey === 'none' || rawApiKey === 'keyless';
        const encryptedKey = typeof provider.apiKeyEnc === 'string' &&
            provider.apiKeyEnc.trim() &&
            !provider.apiKeyEnc.trim().startsWith('DECRYPTION_FAILED')
            ? provider.apiKeyEnc.trim()
            : '';
        const keyRef = typeof provider.api_key_ref === 'string' ? provider.api_key_ref.trim() : '';
        const hasApiKey = Boolean((rawApiKey && !explicitKeyless) || encryptedKey || keyRef);
        const localOrKeyless = explicitKeyless ||
            isLocalEndpoint(provider.base_url ?? provider.baseUrl) ||
            isKeylessProviderId(normId);
        if (!hasApiKey && !localOrKeyless) {
            return block('missing_api_key', `${providerId} is a remote API provider without an API key`);
        }
    }
    return { providerId, ready: true };
}
function normalizeId(value) {
    return String(value ?? '').trim().toLowerCase();
}
function toTimestampMs(value) {
    if (typeof value === 'number')
        return Number.isFinite(value) ? value : NaN;
    if (typeof value === 'string' && value.trim()) {
        const parsed = Date.parse(value);
        return Number.isFinite(parsed) ? parsed : NaN;
    }
    return NaN;
}
function isCooldownActive(entry, nowMs) {
    if (!entry || typeof entry !== 'object')
        return false;
    const raw = entry.until !== undefined ? entry.until : entry.expiresAt;
    const untilMs = toTimestampMs(raw);
    return Number.isFinite(untilMs) && untilMs > nowMs;
}
function formatCooldownUntil(entry) {
    if (!entry)
        return 'unknown';
    const raw = entry.until !== undefined ? entry.until : entry.expiresAt;
    if (typeof raw === 'string')
        return raw;
    const ms = toTimestampMs(raw);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : String(raw ?? 'unknown');
}
function isLocalEndpoint(baseUrl) {
    const raw = String(baseUrl || '').trim();
    if (!raw)
        return false;
    const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
    try {
        const host = new URL(candidate).hostname.toLowerCase().replace(/^\[|\]$/g, '');
        return (host === 'localhost' ||
            host.endsWith('.localhost') ||
            host === '0.0.0.0' ||
            host === '::1' ||
            host === 'host.docker.internal' ||
            /^127(?:\.\d{1,3}){3}$/.test(host));
    }
    catch {
        return /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[?::1\]?)(?::|\/|$)/i.test(raw);
    }
}
const KEYLESS_PROVIDER_IDS = new Set([
    'opencode',
    'opencode_free',
    'zen',
    'google-cloudcode',
    'ollama',
    'lmstudio',
    'llamacpp',
    'vllm',
    'localai',
    'tabby',
    'textgen',
    'litellm',
    'aphrodite',
    'custom',
]);
function isKeylessProviderId(id) {
    if (KEYLESS_PROVIDER_IDS.has(id))
        return true;
    return id === 'zen' || /^opencode(?:[-_]free)?$/.test(id);
}
//# sourceMappingURL=providerReadiness.js.map