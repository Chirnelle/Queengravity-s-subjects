"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.refreshProviderPricingForHub = refreshProviderPricingForHub;
const config_1 = require("./config");
const modelDiscovery_1 = require("../shared/modelDiscovery");
const pricingCatalog_1 = require("./pricingCatalog");
const catalogCache = new Map();
const loadedCatalogs = new WeakSet();
async function ensureCatalog(hubDir, deps) {
    let catalog = deps.pricingCatalog;
    if (!catalog) {
        catalog = catalogCache.get(hubDir);
        if (!catalog) {
            catalog = new pricingCatalog_1.PricingCatalog(hubDir, {
                ...(deps.requestFn ? { requestFn: deps.requestFn } : {}),
                ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
                ...(deps.now ? { now: deps.now } : {}),
            });
            catalogCache.set(hubDir, catalog);
        }
    }
    if (!loadedCatalogs.has(catalog)) {
        await catalog.load();
        loadedCatalogs.add(catalog);
    }
    return catalog;
}
async function refreshProviderPricingForHub(params, deps = {}) {
    const rawId = typeof params.providerId === 'string' ? params.providerId.trim() : '';
    if (!rawId)
        throw new config_1.HubConfigError('provider_id_required', 'providerId is required', 400);
    const id = rawId === 'workbuddy' || rawId === 'workbuddy_cli' || rawId === 'workbuddy:active' ? 'workbuddy-cn' : rawId;
    const visible = params.store.getVisibleProviders().find(p => p.id === id || p.id === rawId);
    if (visible?.source === 'custom_models')
        throw new config_1.HubConfigError('custom_models_readonly', 'custom_models providers are read-only; disable in Hub or promote to a Hub provider instead', 403);
    const provider = params.store.getConfigs().providers.providers.find(p => p.id === id || p.id === rawId);
    if (!provider)
        throw new config_1.HubConfigError('provider_not_found', 'Provider not found: ' + id, 404);
    if (provider.driver === 'cli_subagent')
        throw new config_1.HubConfigError('unsupported_provider', 'CLI providers do not have a pricing catalog', 400);
    const catalog = await ensureCatalog(params.hubDir, deps);
    const catalogResult = await catalog.refresh({ force: params.force !== false });
    const existing = Array.isArray(provider.models) ? provider.models : [];
    let updatedModels = 0;
    const nextModels = existing.map(model => {
        if (model.price_source === 'manual' || model.price_source === 'provider_api')
            return model;
        const resolved = catalog.resolve({ id: model.id, providerHint: provider.id, provider: provider.id });
        if (!resolved)
            return model;
        const fields = (0, pricingCatalog_1.toProviderModelPriceFields)(resolved.record);
        delete fields.price_raw_cache_read;
        const next = { ...model, ...fields, price_source: resolved.source };
        if (!next.price_source_url)
            delete next.price_source_url;
        if (JSON.stringify(next) !== JSON.stringify(model))
            updatedModels++;
        return next;
    });
    const snapshot = updatedModels > 0
        ? params.store.updateProviderConfig(provider.id, { models: nextModels, mergeMode: 'replace' })
        : params.store.getPublicSnapshot();
    const secrets = [(0, config_1.resolveProviderApiKey)(provider, deps.env ? { env: deps.env } : {})];
    const stale = catalogResult.stale === true || catalogResult.ok === false;
    const warnings = Array.from(new Set((catalogResult.warnings ?? []).map(w => (0, modelDiscovery_1.redactSecrets)(w, secrets))
        .concat(stale && !(catalogResult.warnings ?? []).length ? [pricingCatalog_1.PRICING_STALE_WARNING] : [])));
    return {
        ok: catalogResult.ok,
        providerId: provider.id,
        stale,
        warnings,
        updatedModels,
        models: updatedModels > 0 ? nextModels : existing,
        catalog: catalogResult,
        ...(catalogResult.error ? { error: { ...catalogResult.error, message: (0, modelDiscovery_1.redactSecrets)(catalogResult.error.message, secrets) } } : {}),
        snapshot,
    };
}
//# sourceMappingURL=providerPricing.js.map