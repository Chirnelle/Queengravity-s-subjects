"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.refreshProviderPricingForHub = refreshProviderPricingForHub;
exports.autoRefreshProviderPricingForHub = autoRefreshProviderPricingForHub;
const config_1 = require("./config");
const modelDiscovery_1 = require("../shared/modelDiscovery");
const pricingCatalog_1 = require("./pricingCatalog");
const catalogCache = new Map();
const loadedCatalogs = new WeakSet();
const AUTO_PRICING_TIMEOUT_MS = 3000;
function hasMissingPricing(provider) {
    const models = Array.isArray(provider.models) ? provider.models : [];
    if (models.length === 0)
        return false;
    return models.some((model) => {
        if (model.price_source === 'manual' || model.price_source === 'provider_api')
            return false;
        return typeof model.price_per_1m_in !== 'number' || typeof model.price_per_1m_out !== 'number';
    });
}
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
    if (provider.driver === 'cli_subagent' || provider.driver === 'ide') {
        throw new config_1.HubConfigError('unsupported_provider', provider.driver === 'ide'
            ? 'IDE providers do not have a pricing catalog'
            : 'CLI providers do not have a pricing catalog', 400);
    }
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
/**
 * Best-effort automatic pricing refresh (TTL-aware via force:false). Never throws
 * and never blocks unit tests without an injected offline seam.
 */
async function autoRefreshProviderPricingForHub(params, deps = {}) {
    const skipped = (reason) => ({
        attempted: false,
        ok: true,
        updatedModels: 0,
        stale: false,
        warnings: [],
        providerIds: [],
        skipped: reason,
    });
    const hubDir = typeof params.hubDir === 'string' ? params.hubDir.trim() : '';
    if (!hubDir)
        return skipped('hub_dir_unavailable');
    const env = deps.env ?? process.env;
    if (env.AGY_DISABLE_PRICING_AUTO_REFRESH === '1')
        return skipped('disabled_by_env');
    if (deps.allowAutoRefresh === false)
        return skipped('disabled');
    const hasOfflineSeam = Boolean(deps.requestFn || deps.pricingCatalog || deps.dnsLookup);
    if (env.NODE_ENV === 'test' && deps.allowAutoRefresh !== true && !hasOfflineSeam)
        return skipped('test_guard');
    let catalog;
    try {
        catalog = await ensureCatalog(hubDir, deps);
    }
    catch (error) {
        return {
            attempted: true,
            ok: false,
            updatedModels: 0,
            stale: true,
            warnings: [pricingCatalog_1.PRICING_STALE_WARNING],
            providerIds: [],
            error: (0, modelDiscovery_1.redactSecrets)(error instanceof Error ? error.message : String(error), []),
        };
    }
    const normalizeId = (raw) => raw === 'workbuddy' || raw === 'workbuddy_cli' || raw === 'workbuddy:active' ? 'workbuddy-cn' : raw;
    const allProviders = params.store.getConfigs().providers.providers;
    const requestedId = typeof params.providerId === 'string' ? params.providerId.trim() : '';
    const candidates = requestedId
        ? allProviders.filter((p) => p.id === normalizeId(requestedId) || p.id === requestedId)
        : allProviders;
    const staleCatalog = catalog.getState().stale === true;
    const eligible = candidates.filter((provider) => {
        if (provider.driver === 'cli_subagent' || provider.driver === 'ide')
            return false;
        const key = (0, config_1.resolveProviderApiKey)(provider, deps.env ? { env: deps.env } : {});
        if (!key && provider.category !== 'local')
            return false;
        if (!hasMissingPricing(provider) && !staleCatalog)
            return false;
        return true;
    });
    if (eligible.length === 0)
        return skipped('no_missing_or_stale_pricing');
    const providerIds = [];
    const warnings = [];
    let updatedModels = 0;
    let ok = true;
    let stale = false;
    let error;
    const run = async () => {
        for (const provider of eligible) {
            try {
                const result = await refreshProviderPricingForHub({ store: params.store, hubDir, providerId: provider.id, force: false }, deps);
                providerIds.push(provider.id);
                updatedModels += result.updatedModels;
                if (!result.ok)
                    ok = false;
                if (result.stale)
                    stale = true;
                for (const warning of result.warnings ?? [])
                    warnings.push(warning);
                if (result.error && !error)
                    error = result.error.message;
            }
            catch (err) {
                providerIds.push(provider.id);
                const status = err?.status;
                if (status === 403 || status === 404)
                    continue;
                ok = false;
                stale = true;
                if (!error) {
                    const secret = (0, config_1.resolveProviderApiKey)(provider, deps.env ? { env: deps.env } : {});
                    error = (0, modelDiscovery_1.redactSecrets)(err instanceof Error ? err.message : String(err), [secret]);
                }
            }
        }
    };
    const timeoutMs = typeof deps.timeoutMs === 'number' && deps.timeoutMs > 0 ? deps.timeoutMs : AUTO_PRICING_TIMEOUT_MS;
    let timer;
    try {
        const raced = await Promise.race([
            run().then(() => 'done'),
            new Promise((resolve) => {
                timer = setTimeout(() => resolve('timeout'), timeoutMs);
                timer.unref?.();
            }),
        ]);
        if (raced === 'timeout') {
            ok = false;
            stale = true;
            error = error ?? 'pricing_refresh_timeout';
            warnings.push(pricingCatalog_1.PRICING_STALE_WARNING);
        }
    }
    catch (err) {
        ok = false;
        stale = true;
        error = error ?? (0, modelDiscovery_1.redactSecrets)(err instanceof Error ? err.message : String(err), []);
        warnings.push(pricingCatalog_1.PRICING_STALE_WARNING);
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
    return {
        attempted: true,
        ok,
        updatedModels,
        stale,
        warnings: Array.from(new Set(warnings)),
        providerIds,
        ...(error ? { error } : {}),
    };
}
//# sourceMappingURL=providerPricing.js.map