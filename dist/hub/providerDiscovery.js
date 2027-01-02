"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEFAULT_MAX_PROBE_MODELS = void 0;
exports.discoverProviderModelsForHub = discoverProviderModelsForHub;
const config_1 = require("./config");
const routingPlan_1 = require("./routingPlan");
const modelDiscovery_1 = require("../shared/modelDiscovery");
const qoderTraeCli_1 = require("./drivers/qoderTraeCli");
const freeModelCurator_1 = require("./discovery/freeModelCurator");
const capabilityProber_1 = require("./discovery/capabilityProber");
/** Default cap on models probed per discovery call (keeps free-tier RPM safe). */
exports.DEFAULT_MAX_PROBE_MODELS = 8;
/** Project discovered models into the curator's tolerant input shape. */
function toCurateSpecs(models) {
    return models.map((m) => {
        const raw = m;
        const spec = { id: String(m.id ?? '') };
        if (typeof m.context_window === 'number')
            spec.context_window = m.context_window;
        if (typeof raw.is_free === 'boolean')
            spec.is_free = raw.is_free;
        if (typeof raw.price_per_1m_in === 'number')
            spec.price_per_1m_in = raw.price_per_1m_in;
        if (typeof raw.price_per_1m_out === 'number')
            spec.price_per_1m_out = raw.price_per_1m_out;
        return spec;
    });
}
function normalizeMaxProbeModels(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0
        ? Math.floor(value)
        : exports.DEFAULT_MAX_PROBE_MODELS;
}
function isApiFormat(value) {
    return value === 'openai' || value === 'anthropic' || value === 'google' || value === 'ollama' || value === 'auto';
}
function priceFieldsFromDiscovery(pricing, providerHint, nowMs, sourceUrl) {
    const out = {
        price_currency: pricing.currency ?? (0, modelDiscovery_1.officialCurrencyFor)(providerHint),
        price_source: 'provider_api',
        price_updated_at: new Date(nowMs).toISOString(),
    };
    if (typeof pricing.promptUsd === 'number' && Number.isFinite(pricing.promptUsd)) {
        out.price_per_1m_in = pricing.promptUsd;
        out.price_raw_in = typeof pricing.rawPrompt === 'number' && Number.isFinite(pricing.rawPrompt) ? pricing.rawPrompt : pricing.promptUsd;
    }
    if (typeof pricing.completionUsd === 'number' && Number.isFinite(pricing.completionUsd)) {
        out.price_per_1m_out = pricing.completionUsd;
        out.price_raw_out = typeof pricing.rawCompletion === 'number' && Number.isFinite(pricing.rawCompletion) ? pricing.rawCompletion : pricing.completionUsd;
    }
    if (typeof pricing.cacheReadUsd === 'number' && Number.isFinite(pricing.cacheReadUsd)) {
        out.price_per_1m_cache_read = pricing.cacheReadUsd;
    }
    if (pricing.promptUsd === 0 && pricing.completionUsd === 0) {
        out.is_free = true;
    }
    if (sourceUrl && /^https?:\/\//i.test(sourceUrl)) {
        out.price_source_url = sourceUrl;
    }
    return out;
}
async function discoverProviderModelsForHub(params, deps = {}) {
    const rawId = typeof params.providerId === 'string' ? params.providerId.trim() : '';
    let baseUrl = '';
    let apiFormat = 'auto';
    let apiKey;
    let kind = 'api';
    let allowLan = false;
    let providerHint;
    if (rawId) {
        const id = rawId === 'workbuddy' || rawId === 'workbuddy_cli' || rawId === 'workbuddy:active'
            ? 'workbuddy-cn'
            : rawId;
        const visible = params.store.getVisibleProviders().find((p) => p.id === id || p.id === rawId);
        if (visible?.source === 'custom_models') {
            throw new config_1.HubConfigError('custom_models_readonly', 'custom_models providers are read-only; disable in Hub or promote to a Hub provider instead', 403);
        }
        const provider = params.store
            .getConfigs()
            .providers.providers.find((p) => p.id === id || p.id === rawId);
        if (!provider)
            throw new config_1.HubConfigError('provider_not_found', `Provider not found: ${id}`, 404);
        if (provider.driver === 'ide') {
            return {
                ok: false,
                models: [],
                resolvedFormat: 'ide',
                hasPricing: false,
                error: {
                    code: 'unsupported_provider',
                    message: 'IDE providers connect via local MCP/CDP and do not expose an HTTP model list',
                    status: 400,
                },
                warnings: [],
            };
        }
        if (provider.driver === 'cli_subagent') {
            const qtFamily = (0, qoderTraeCli_1.qoderTraeFamilyOf)(provider.id);
            if (qtFamily) {
                const probeEnv = (0, qoderTraeCli_1.buildQoderTraeCliProbeEnv)(qtFamily, provider.id, deps.providerAccounts, deps.env ?? process.env);
                const probe = (0, qoderTraeCli_1.probeQoderTraeCliModels)(qtFamily, probeEnv);
                if (!probe.available) {
                    return {
                        ok: false,
                        models: [],
                        resolvedFormat: 'cli',
                        hasPricing: false,
                        error: {
                            code: probe.errorCode ?? 'cli_not_found',
                            message: probe.error ??
                                `${qtFamily} CLI binary not found on PATH or standard install locations`,
                        },
                        warnings: [],
                    };
                }
                const discoveredModels = probe.modelDetails.map((m) => ({
                    id: m.id,
                    context_window: 200000,
                    available: m.available,
                    ...(m.unavailableReason ? { unavailableReason: m.unavailableReason } : {}),
                }));
                return {
                    ok: discoveredModels.length > 0,
                    resolvedFormat: 'cli',
                    hasPricing: false,
                    models: discoveredModels,
                    curated: (0, freeModelCurator_1.curateSubagentModels)({
                        providerId: provider.id,
                        models: toCurateSpecs(discoveredModels),
                    }),
                    warnings: discoveredModels.length === 0 ? ['CLI responded but returned no parseable models'] : [],
                    ...(discoveredModels.length === 0
                        ? { error: { code: 'empty_model_list', message: `${qtFamily} CLI returned no models` } }
                        : {}),
                };
            }
            throw new config_1.HubConfigError('unsupported_provider', 'CLI providers do not expose an HTTP model list', 400);
        }
        baseUrl = typeof provider.base_url === 'string' ? provider.base_url.trim() : '';
        if (!baseUrl)
            throw new config_1.HubConfigError('base_url_required', 'Provider has no baseUrl configured', 400);
        apiFormat = isApiFormat(provider.api_format) ? provider.api_format : 'auto';
        apiKey = (0, config_1.resolveProviderApiKey)(provider, deps.env ? { env: deps.env } : {});
        kind = provider.category === 'local' ? 'local' : 'api';
        allowLan = kind === 'local';
        providerHint = provider.id;
    }
    else {
        baseUrl = typeof params.baseUrl === 'string' ? params.baseUrl.trim() : '';
        if (!baseUrl)
            throw new config_1.HubConfigError('base_url_required', 'baseUrl is required', 400);
        if (params.apiFormat !== undefined && params.apiFormat !== '') {
            if (!isApiFormat(params.apiFormat)) {
                throw new config_1.HubConfigError('invalid_api_format', "apiFormat must be 'openai' | 'anthropic' | 'google' | 'ollama' | 'auto'", 400);
            }
            apiFormat = params.apiFormat;
        }
        kind = params.kind === 'local' ? 'local' : 'api';
        allowLan = kind === 'local' && params.allowLan !== false;
        const rawKey = typeof params.apiKey === 'string' ? params.apiKey.trim() : '';
        apiKey = rawKey || undefined;
        providerHint =
            typeof params.providerHint === 'string' && params.providerHint.trim()
                ? params.providerHint.trim()
                : undefined;
    }
    const secrets = [apiKey];
    const freeOnly = Boolean((0, freeModelCurator_1.isFreePoolProvider)(rawId || providerHint || '') || /openrouter[_-]?free/i.test(rawId || providerHint || ''));
    const result = await (0, modelDiscovery_1.discoverModels)({
        baseUrl,
        apiFormat: apiFormat,
        ...(apiKey ? { apiKey } : {}),
        ...(providerHint ? { providerHint } : {}),
        kind,
        allowLan,
        ...(freeOnly ? { freeOnly } : {}),
        ...(deps.requestFn ? { requestFn: deps.requestFn } : {}),
        ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
        ...(deps.now ? { now: deps.now } : {}),
    });
    const nowMs = deps.now ? deps.now() : Date.now();
    const warnings = (result.warnings ?? []).map((w) => (0, modelDiscovery_1.redactSecrets)(w, secrets));
    if (!result.ok) {
        const rawErr = result.error;
        return {
            ok: false,
            models: [],
            resolvedFormat: result.resolvedFormat,
            ...(result.resolvedUrl ? { resolvedUrl: result.resolvedUrl } : {}),
            hasPricing: result.hasPricing,
            warnings,
            error: {
                code: rawErr?.code ?? 'discovery_failed',
                message: (0, modelDiscovery_1.redactSecrets)(rawErr?.message ?? 'Model discovery failed', secrets),
                ...(rawErr && typeof rawErr.status === 'number' ? { status: rawErr.status } : {}),
            },
        };
    }
    const rawModels = result.models.map((m) => ({
        id: m.id,
        context_window: typeof m.contextWindow === 'number' && Number.isFinite(m.contextWindow) && m.contextWindow > 0
            ? m.contextWindow
            : 32768,
        ...(m.displayName ? { displayName: m.displayName } : {}),
        ...(typeof m.maxOutputTokens === 'number' ? { maxOutputTokens: m.maxOutputTokens } : {}),
        ...(typeof m.supportsVision === 'boolean' ? { supportsVision: m.supportsVision } : {}),
        ...(typeof m.supportsThinking === 'boolean' ? { supportsThinking: m.supportsThinking } : {}),
        ...(m.pricing ? priceFieldsFromDiscovery(m.pricing, providerHint, nowMs, result.resolvedUrl) : {}),
        ...(freeOnly || m.is_free === true || m.id.toLowerCase().endsWith(':free')
            ? { is_free: true }
            : {}),
    }));
    const models = rawId
        ? rawModels.filter((m) => !(0, routingPlan_1.isUnsupportedSubagentModel)(rawId, m))
        : rawModels;
    const curateProviderId = providerHint ?? rawId ?? '';
    const curateSpecs = toCurateSpecs(models);
    let curated = (0, freeModelCurator_1.curateSubagentModels)({
        providerId: curateProviderId,
        models: curateSpecs,
    });
    let probe;
    if (params.probeCapabilities === true && models.length > 0) {
        const maxProbe = normalizeMaxProbeModels(params.maxProbeModels);
        // Prefer the curator's ranked survivors, falling back to raw discovery order.
        const rankedIds = [...curated.recommended, ...curated.readOnlyCandidates].map((e) => e.id);
        const targetIds = (rankedIds.length > 0 ? rankedIds : curateSpecs.map((s) => s.id)).slice(0, maxProbe);
        if (targetIds.length > 0) {
            try {
                probe = await (0, capabilityProber_1.probeProviderModelsBatch)({
                    models: targetIds,
                    baseUrl,
                    apiFormat,
                    ...(apiKey ? { apiKey } : {}),
                    ...(providerHint ? { providerHint } : {}),
                    ...(deps.now ? { now: deps.now } : {}),
                });
                curated = (0, freeModelCurator_1.curateSubagentModels)({
                    providerId: curateProviderId,
                    models: curateSpecs,
                    probeResults: probe.results,
                });
            }
            catch (err) {
                warnings.push((0, modelDiscovery_1.redactSecrets)(`capability probe failed: ${err instanceof Error ? err.message : String(err)}`, secrets));
            }
        }
    }
    return {
        ok: true,
        models,
        resolvedFormat: result.resolvedFormat,
        ...(result.resolvedUrl ? { resolvedUrl: result.resolvedUrl } : {}),
        hasPricing: result.hasPricing,
        warnings,
        curated,
        ...(probe ? { probe } : {}),
    };
}
//# sourceMappingURL=providerDiscovery.js.map