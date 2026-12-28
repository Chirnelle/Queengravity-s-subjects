"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.PROVIDER_DEFAULT_MODELS = exports.DEPRECATED_MODEL_PREFIXES = exports.DEPRECATED_EXACT_MODEL_IDS = exports.DEAD_ENDPOINT_UNAVAILABLE_REASON = exports.DEAD_LOCAL_QWEN_MODEL_ID = exports.DEAD_LOCAL_QWEN_BASE_URL = exports.DEAD_LOCAL_QWEN_PROVIDER_ID = void 0;
exports.normalizeBaseUrl = normalizeBaseUrl;
exports.isDeadLegacyQwenProvider = isDeadLegacyQwenProvider;
exports.isDeprecatedModelId = isDeprecatedModelId;
exports.isLegacyCooldownKey = isLegacyCooldownKey;
exports.migrateLegacyProviderEntry = migrateLegacyProviderEntry;
exports.migrateLegacyProvidersConfig = migrateLegacyProvidersConfig;
exports.pruneLegacyStateEntries = pruneLegacyStateEntries;
exports.DEAD_LOCAL_QWEN_PROVIDER_ID = 'qwen';
exports.DEAD_LOCAL_QWEN_BASE_URL = 'http://127.0.0.1:8080/v1';
exports.DEAD_LOCAL_QWEN_MODEL_ID = 'Qwen';
exports.DEAD_ENDPOINT_UNAVAILABLE_REASON = 'legacy_dead_endpoint:http://127.0.0.1:8080/v1';
exports.DEPRECATED_EXACT_MODEL_IDS = new Set([
    'antigravity-preview-05-2026',
]);
exports.DEPRECATED_MODEL_PREFIXES = ['llama-prompt-guard-2-'];
exports.PROVIDER_DEFAULT_MODELS = {
    google_gemini: {
        id: 'gemini-2.5-pro',
        context_window: 1048576,
        price_per_1m_in: 1.25,
        price_per_1m_out: 10,
    },
    google_ai_studio: { id: 'gemini-2.5-flash', context_window: 1048576 },
};
function normalizeBaseUrl(url) {
    return url?.trim().replace(/\/+$/, '').toLowerCase() ?? '';
}
function isDeadLegacyQwenProvider(p) {
    return (p.id === exports.DEAD_LOCAL_QWEN_PROVIDER_ID &&
        normalizeBaseUrl(p.base_url) === exports.DEAD_LOCAL_QWEN_BASE_URL &&
        (p.models.length === 0 || p.models.some((m) => m.id === exports.DEAD_LOCAL_QWEN_MODEL_ID)));
}
function isDeprecatedModelId(modelId) {
    const trimmed = modelId.trim();
    if (exports.DEPRECATED_EXACT_MODEL_IDS.has(trimmed))
        return true;
    return exports.DEPRECATED_MODEL_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}
function isLegacyCooldownKey(key) {
    if (key === 'qwen:Qwen')
        return true;
    const colonIdx = key.indexOf(':');
    if (colonIdx === -1)
        return false;
    const modelPart = key.substring(colonIdx + 1);
    return isDeprecatedModelId(modelPart);
}
function migrateLegacyProviderEntry(provider) {
    const models = provider.models ?? [];
    const migratedModels = [];
    const removedModels = [];
    if (isDeadLegacyQwenProvider({ id: provider.id, base_url: provider.base_url, models })) {
        let changed = false;
        let qwenFound = false;
        const newModels = models.map((m) => {
            if (m.id !== exports.DEAD_LOCAL_QWEN_MODEL_ID)
                return m;
            qwenFound = true;
            if (m.available === false && m.unavailableReason === exports.DEAD_ENDPOINT_UNAVAILABLE_REASON) {
                return m;
            }
            changed = true;
            return {
                ...m,
                available: false,
                unavailableReason: exports.DEAD_ENDPOINT_UNAVAILABLE_REASON,
            };
        });
        if (!qwenFound) {
            newModels.push({
                id: exports.DEAD_LOCAL_QWEN_MODEL_ID,
                context_window: 0,
                available: false,
                unavailableReason: exports.DEAD_ENDPOINT_UNAVAILABLE_REASON,
            });
            changed = true;
        }
        if (changed) {
            migratedModels.push({ from: exports.DEAD_LOCAL_QWEN_MODEL_ID, to: exports.DEAD_LOCAL_QWEN_MODEL_ID });
        }
        return {
            provider: changed ? { ...provider, models: newModels } : provider,
            changed,
            disabled: true,
            migratedModels,
            removedModels,
        };
    }
    // Non-dead-qwen provider: replace deprecated models with the provider default
    // (when one exists) or remove them otherwise.
    const defaultModel = exports.PROVIDER_DEFAULT_MODELS[provider.id];
    const hasDefaultAlready = Boolean(defaultModel) && models.some((m) => m.id === defaultModel.id);
    let defaultAdded = hasDefaultAlready;
    const newModels = [];
    for (const m of models) {
        if (!isDeprecatedModelId(m.id)) {
            newModels.push(m);
            continue;
        }
        if (defaultModel && defaultModel.id !== m.id) {
            migratedModels.push({ from: m.id, to: defaultModel.id });
            if (!defaultAdded) {
                newModels.push({ ...defaultModel });
                defaultAdded = true;
            }
        }
        else {
            removedModels.push(m.id);
        }
    }
    const changed = migratedModels.length > 0 || removedModels.length > 0;
    if (!changed) {
        return { provider, changed: false, disabled: false, migratedModels, removedModels };
    }
    return {
        provider: { ...provider, models: newModels },
        changed: true,
        disabled: false,
        migratedModels,
        removedModels,
    };
}
function migrateLegacyProvidersConfig(config) {
    const disabledProviderIds = [];
    const allMigratedModels = [];
    const allRemovedModels = [];
    const newProviders = [];
    let changed = false;
    for (const provider of config.providers) {
        const result = migrateLegacyProviderEntry(provider);
        if (result.disabled)
            disabledProviderIds.push(provider.id);
        if (result.changed)
            changed = true;
        allMigratedModels.push(...result.migratedModels);
        allRemovedModels.push(...result.removedModels);
        newProviders.push(result.provider);
    }
    if (!changed) {
        return {
            config,
            changed: false,
            disabledProviderIds,
            migratedModels: [],
            removedModels: [],
        };
    }
    return {
        config: { version: config.version, providers: newProviders },
        changed: true,
        disabledProviderIds,
        migratedModels: allMigratedModels,
        removedModels: allRemovedModels,
    };
}
function isLegacySelectedModel(providerId, modelId) {
    if (isDeprecatedModelId(modelId))
        return true;
    return (providerId === exports.DEAD_LOCAL_QWEN_PROVIDER_ID &&
        modelId.trim() === exports.DEAD_LOCAL_QWEN_MODEL_ID);
}
function pruneLegacyStateEntries(state) {
    let changed = false;
    const prunedCooldownKeys = [];
    const migratedSelectedModels = {};
    const updates = {};
    // Prune legacy cooldown keys without mutating the source map.
    if (state.cooldowns) {
        const keys = Object.keys(state.cooldowns);
        const legacyKeys = keys.filter((key) => isLegacyCooldownKey(key));
        if (legacyKeys.length > 0) {
            const nextCooldowns = {};
            for (const key of keys) {
                if (isLegacyCooldownKey(key)) {
                    prunedCooldownKeys.push(key);
                }
                else {
                    nextCooldowns[key] = state.cooldowns[key];
                }
            }
            updates.cooldowns = nextCooldowns;
            changed = true;
        }
    }
    // Only rewrite selectedModel when it actually points at a deprecated/legacy model.
    if (state.providerSettings) {
        let nextProviderSettings;
        for (const providerId of Object.keys(state.providerSettings)) {
            const setting = state.providerSettings[providerId];
            if (!setting || typeof setting !== 'object')
                continue;
            const selectedModel = setting.selectedModel;
            if (typeof selectedModel !== 'string' || !isLegacySelectedModel(providerId, selectedModel)) {
                continue;
            }
            if (!nextProviderSettings) {
                nextProviderSettings = { ...state.providerSettings };
            }
            const defaultModel = exports.PROVIDER_DEFAULT_MODELS[providerId];
            const migratedId = defaultModel?.id;
            if (migratedId !== undefined) {
                nextProviderSettings[providerId] = { ...setting, selectedModel: migratedId };
                migratedSelectedModels[providerId] = migratedId;
            }
            else {
                const { selectedModel: _dropped, ...rest } = setting;
                nextProviderSettings[providerId] = rest;
                migratedSelectedModels[providerId] = undefined;
            }
            changed = true;
        }
        if (nextProviderSettings) {
            updates.providerSettings = nextProviderSettings;
        }
    }
    // disabledProviders is user-owned state: never remove `'qwen'` or mutate it.
    if (!changed) {
        return {
            state,
            changed: false,
            prunedCooldownKeys: [],
            migratedSelectedModels,
        };
    }
    return {
        state: { ...state, ...updates },
        changed: true,
        prunedCooldownKeys,
        migratedSelectedModels,
    };
}
//# sourceMappingURL=legacyModelMigration.js.map