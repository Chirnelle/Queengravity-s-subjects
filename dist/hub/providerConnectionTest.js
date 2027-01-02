"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.testProviderConnectionForHub = testProviderConnectionForHub;
const config_1 = require("./config");
const capabilityProber_1 = require("./discovery/capabilityProber");
const workbuddyProfiles_1 = require("./workbuddyProfiles");
const qoderTraeCli_1 = require("./drivers/qoderTraeCli");
const agyOfficialCatalog_1 = require("./agyOfficialCatalog");
const agyOfficialCoordinator_1 = require("./agyOfficialCoordinator");
const routingPlan_1 = require("./routingPlan");
const LOCAL_PROVIDER_IDS = new Set([
    'ollama',
    'lmstudio',
    'llamacpp',
    'vllm',
    'localai',
    'tabby',
    'textgen',
    'litellm',
    'aphrodite',
]);
function isLocalEndpointUrl(urlStr) {
    if (!urlStr)
        return false;
    return /^(?:https?:\/\/)?(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[?::1\]?)(?::|\/|$)/i.test(urlStr.trim());
}
function classifyProviderKind(provider, baseUrl) {
    if (provider.id === 'agy_official' || provider.driver === 'agy_official_native')
        return 'agy_official';
    if (provider.driver === 'ide' || provider.category === 'ide')
        return 'ide';
    if (provider.driver === 'cli_subagent' || (0, workbuddyProfiles_1.isWorkbuddyProviderId)(provider.id) || (0, qoderTraeCli_1.qoderTraeFamilyOf)(provider.id)) {
        return 'cli';
    }
    if (provider.category === 'local' ||
        provider.quota_driver === 'local_ledger' ||
        LOCAL_PROVIDER_IDS.has(provider.id.toLowerCase()) ||
        isLocalEndpointUrl(baseUrl ?? provider.base_url)) {
        return 'local';
    }
    return 'api';
}
function toProbeApiFormat(provider) {
    if (provider.api_format === 'anthropic')
        return 'anthropic';
    if (provider.api_format === 'google')
        return 'google';
    return 'openai';
}
async function testLocalEndpoint(provider, baseUrl, timeoutMs, fetchImpl, now) {
    const started = now();
    const elapsed = () => Math.max(0, now() - started);
    const trimmed = baseUrl.trim().replace(/\/+$/, '');
    if (!trimmed) {
        return {
            ok: false,
            providerId: provider.id,
            kind: 'local',
            latencyMs: elapsed(),
            code: 'missing_base_url',
            summary: 'Missing local endpoint URL',
            error: 'Configure a local endpoint URL (e.g. http://localhost:11434) first.',
        };
    }
    const isOllama = provider.id.toLowerCase() === 'ollama' || /:11434(?:\/|$)/.test(trimmed);
    const probeUrls = isOllama
        ? [`${trimmed}/api/tags`, `${trimmed}/v1/models`]
        : [`${trimmed}/v1/models`, `${trimmed}/models`];
    let lastStatus;
    let lastErr = 'Local server unreachable';
    for (const probeUrl of probeUrls) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const resp = await fetchImpl(probeUrl, { method: 'GET', signal: controller.signal });
            lastStatus = resp.status;
            if (resp.status >= 200 && resp.status < 300) {
                let modelsCount = 0;
                let modelIds = [];
                try {
                    const parsed = JSON.parse(await resp.text());
                    const list = Array.isArray(parsed.models)
                        ? parsed.models.map((m) => String(m?.name ?? m?.id ?? '')).filter(Boolean)
                        : Array.isArray(parsed.data)
                            ? parsed.data.map((m) => String(m?.id ?? '')).filter(Boolean)
                            : [];
                    modelIds = list;
                    modelsCount = list.length;
                }
                catch {
                    /* non-JSON 2xx still proves liveness */
                }
                const configuredModel = provider.models?.[0]?.id;
                const missingConfigured = configuredModel && modelIds.length > 0 && !modelIds.includes(configuredModel)
                    ? `Configured model "${configuredModel}" not loaded in local server.`
                    : undefined;
                return {
                    ok: true,
                    providerId: provider.id,
                    kind: 'local',
                    latencyMs: elapsed(),
                    summary: `Connected (${elapsed()}ms · ${modelsCount} local model${modelsCount === 1 ? '' : 's'})`,
                    details: {
                        statusCode: resp.status,
                        modelsCount,
                        ...(configuredModel ? { modelId: configuredModel } : {}),
                        ...(missingConfigured ? { warning: missingConfigured } : {}),
                    },
                };
            }
            lastErr = `HTTP ${resp.status} from ${probeUrl}`;
        }
        catch (error) {
            lastErr =
                error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
                    ? `Timeout after ${timeoutMs}ms`
                    : error instanceof Error
                        ? error.message
                        : String(error);
        }
        finally {
            clearTimeout(timer);
        }
    }
    return {
        ok: false,
        providerId: provider.id,
        kind: 'local',
        latencyMs: elapsed(),
        code: lastStatus ? `http_${lastStatus}` : 'unreachable',
        summary: `Connection failed (${lastErr})`,
        error: lastErr,
        details: lastStatus ? { statusCode: lastStatus } : undefined,
    };
}
async function testAgyOfficial(provider, deps, now) {
    const started = now();
    const elapsed = () => Math.max(0, now() - started);
    const catalog = deps.agyOfficialCatalog ?? agyOfficialCatalog_1.sharedAgyOfficialCatalog;
    const coordinator = deps.agyOfficialCoordinator ?? agyOfficialCoordinator_1.sharedAgyOfficialCoordinator;
    const status = coordinator.getStatusSnapshot();
    if (status.emergencyStop) {
        return {
            ok: false,
            providerId: provider.id,
            kind: 'agy_official',
            latencyMs: elapsed(),
            code: 'emergency_stopped',
            summary: 'Halted by Emergency Stop',
            error: 'Agy Official emergency stop is active. Clear it in HUD first.',
        };
    }
    // Zero-quota compliance check: refresh official dynamic catalog only (no paid inference, no token extraction).
    const snap = await catalog.refresh({ force: false, env: deps.env });
    if (!snap.available || snap.models.length === 0) {
        return {
            ok: false,
            providerId: provider.id,
            kind: 'agy_official',
            latencyMs: elapsed(),
            code: 'official_catalog_unavailable',
            summary: `Official CLI unavailable (${snap.error || 'no models discovered'})`,
            error: snap.error || 'No official Antigravity models discovered.',
            details: { modelsCount: 0, authStatus: status.settings.enabled ? 'enabled' : 'disabled_default' },
        };
    }
    const resolved = await catalog.resolveHighEndModel({
        mode: status.settings.selectionMode,
        pinnedModelSlug: status.settings.pinnedModelSlug,
    }, { allowRefresh: false });
    const modeNote = status.settings.enabled
        ? 'escalation-only enabled'
        : 'disabled by default (saving quota; unlocks on verbal auth)';
    return {
        ok: true,
        providerId: provider.id,
        kind: 'agy_official',
        latencyMs: elapsed(),
        summary: `Official CLI ready (${elapsed()}ms · ${snap.models.length} models · ${resolved.modelSlug ?? 'dynamic'})`,
        details: {
            modelId: resolved.modelSlug,
            modelsCount: snap.models.length,
            authStatus: modeNote,
            ...(status.settings.enabled ? {} : { warning: 'Currently disabled by default to save official quota.' }),
        },
    };
}
async function testIdeProvider(provider, deps, timeoutMs, fetchImpl, now) {
    const started = now();
    const elapsed = () => Math.max(0, now() - started);
    const workerStatus = deps.traeWorker?.getStatus?.();
    if (!workerStatus) {
        return {
            ok: false,
            providerId: provider.id,
            kind: 'ide',
            latencyMs: elapsed(),
            code: 'ide_worker_unavailable',
            summary: 'IDE worker not initialized',
            error: 'Start the IDE worker from the Overview panel first.',
        };
    }
    const bridgeUrl = workerStatus.bridgeUrl;
    if (!workerStatus.listening || !bridgeUrl) {
        return {
            ok: false,
            providerId: provider.id,
            kind: 'ide',
            latencyMs: elapsed(),
            code: 'ide_bridge_not_listening',
            summary: `IDE worker ${workerStatus.state || 'idle'} (bridge not listening)`,
            error: 'IDE MCP callback bridge is not listening.',
            details: { authStatus: workerStatus.state || 'idle', ...(bridgeUrl ? { bridgeUrl } : {}) },
        };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 3000));
    try {
        const resp = await fetchImpl(bridgeUrl, { method: 'GET', signal: controller.signal });
        // Any HTTP response (including 404/405 on loopback bridge) proves TCP/HTTP server is alive.
        return {
            ok: true,
            providerId: provider.id,
            kind: 'ide',
            latencyMs: elapsed(),
            summary: `IDE bridge reachable (${elapsed()}ms · ${workerStatus.state || 'ready'})`,
            details: { statusCode: resp.status, bridgeUrl, authStatus: workerStatus.state || 'ready' },
        };
    }
    catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return {
            ok: false,
            providerId: provider.id,
            kind: 'ide',
            latencyMs: elapsed(),
            code: 'ide_bridge_unreachable',
            summary: `IDE bridge unreachable (${msg})`,
            error: msg,
            details: { bridgeUrl, authStatus: workerStatus.state || 'error' },
        };
    }
    finally {
        clearTimeout(timer);
    }
}
async function testCliProvider(provider, deps, now) {
    const started = now();
    const elapsed = () => Math.max(0, now() - started);
    // 1. WorkBuddy CN / INTL — delegate to real ACP JSON-RPC auth probe
    if ((0, workbuddyProfiles_1.isWorkbuddyProviderId)(provider.id)) {
        const sourceId = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(provider.id);
        if (!sourceId || !deps.workbuddyAuth) {
            return {
                ok: false,
                providerId: provider.id,
                kind: 'cli',
                latencyMs: elapsed(),
                code: 'workbuddy_auth_unavailable',
                summary: 'WorkBuddy auth service unavailable',
                error: 'WorkBuddy auth service is not initialized.',
            };
        }
        const probe = await deps.workbuddyAuth.probe(sourceId);
        const modelsCount = Array.isArray(probe.models?.availableModels)
            ? probe.models.availableModels.length
            : undefined;
        return {
            ok: probe.ok,
            providerId: provider.id,
            kind: 'cli',
            latencyMs: elapsed(),
            summary: probe.ok
                ? `Connected via ACP (${elapsed()}ms${modelsCount ? ` · ${modelsCount} models` : ''})`
                : `WorkBuddy probe failed (${probe.error || probe.outcome || 'auth error'})`,
            ...(probe.ok ? {} : { code: probe.outcome || 'probe_failed', error: probe.error || 'WorkBuddy probe failed' }),
            details: {
                authStatus: probe.ok ? 'verified' : probe.outcome || 'unverified',
                ...(modelsCount !== undefined ? { modelsCount } : {}),
            },
        };
    }
    // 2. Qoder / Trae CLI — verify binary + real auth state + non-help live model list
    const family = (0, qoderTraeCli_1.qoderTraeFamilyOf)(provider.id);
    if (family) {
        const env = (0, qoderTraeCli_1.buildQoderTraeCliProbeEnv)(family, provider.id, deps.providerAccounts, deps.env ?? process.env);
        const bin = (0, qoderTraeCli_1.resolveQoderTraeCliBinary)(family, env, undefined, provider.id);
        if (!bin.available) {
            return {
                ok: false,
                providerId: provider.id,
                kind: 'cli',
                latencyMs: elapsed(),
                code: 'cli_not_found',
                summary: `${family} CLI binary not found`,
                error: `Install the official ${family === 'qoder' ? 'qodercli' : 'trae-cli'} binary first.`,
            };
        }
        const checkinRec = deps.providerCheckinScheduler
            ?.getRecords()
            .find((r) => r.providerId === provider.id);
        const isLoggedIn = typeof checkinRec?.loggedIn === 'boolean'
            ? checkinRec.loggedIn
            : typeof checkinRec?.quota?.loggedIn === 'boolean'
                ? checkinRec.quota.loggedIn
                : checkinRec?.lastOutcome === 'no_credential'
                    ? false
                    : undefined;
        const loginStatus = checkinRec?.loginStatus ??
            checkinRec?.quota?.loginStatus ??
            (checkinRec?.lastOutcome === 'no_credential' ? 'missing' : undefined);
        if (isLoggedIn === false) {
            const status = loginStatus || 'missing';
            return {
                ok: false,
                providerId: provider.id,
                kind: 'cli',
                latencyMs: elapsed(),
                code: 'auth_required',
                summary: `CLI found, but account not logged in (${status})`,
                error: `${provider.label || provider.id} login status is "${status}". Authorize or re-login first.`,
                details: { authStatus: status },
            };
        }
        const probe = (0, qoderTraeCli_1.probeQoderTraeCliModels)(family, env, undefined, provider.id);
        if (!probe.available || probe.models.length === 0) {
            return {
                ok: false,
                providerId: provider.id,
                kind: 'cli',
                latencyMs: elapsed(),
                code: probe.errorCode || 'probe_failed',
                summary: probe.error || `${family} CLI probe failed`,
                error: probe.error || `${family} CLI returned no models`,
                details: { authStatus: loginStatus || 'unknown', modelsCount: 0 },
            };
        }
        if (probe.helpOnlyFallback) {
            return {
                ok: false,
                providerId: provider.id,
                kind: 'cli',
                latencyMs: elapsed(),
                code: 'cli_help_only_unverified',
                summary: `${family} CLI found, but live model/auth probe failed (only --help responded)`,
                error: 'CLI binary exists locally, but live model listing failed. Verify login and network.',
                details: { authStatus: loginStatus || 'unverified', modelsCount: probe.models.length },
            };
        }
        return {
            ok: true,
            providerId: provider.id,
            kind: 'cli',
            latencyMs: elapsed(),
            summary: `Connected (${elapsed()}ms · ${probe.models.length} models)`,
            details: {
                authStatus: isLoggedIn ? 'logged_in' : 'cli_verified',
                modelsCount: probe.models.length,
            },
        };
    }
    return {
        ok: false,
        providerId: provider.id,
        kind: 'cli',
        latencyMs: elapsed(),
        code: 'unsupported_cli_provider',
        summary: `Unsupported CLI provider: ${provider.id}`,
        error: `No connection probe implemented for CLI provider "${provider.id}".`,
    };
}
async function testApiProvider(provider, params, deps, timeoutMs, fetchImpl, now) {
    const started = now();
    const elapsed = () => Math.max(0, now() - started);
    const baseUrl = (params.baseUrl || provider.base_url || '').trim();
    if (!baseUrl) {
        return {
            ok: false,
            providerId: provider.id,
            kind: 'api',
            latencyMs: elapsed(),
            code: 'missing_base_url',
            summary: 'Missing Base URL',
            error: 'Configure a Base URL before testing connection.',
        };
    }
    const overrideKey = typeof params.apiKey === 'string' && params.apiKey.trim() ? params.apiKey.trim() : undefined;
    const resolvedSlots = overrideKey
        ? [{ id: 'override', label: 'Entered Key', apiKey: overrideKey }]
        : (0, config_1.resolveProviderApiKeys)(provider, deps.env ? { env: deps.env } : {}).filter((s) => params.keySlotId ? s.id === params.keySlotId : true);
    if (resolvedSlots.length === 0) {
        return {
            ok: false,
            providerId: provider.id,
            kind: 'api',
            latencyMs: elapsed(),
            code: 'missing_api_key',
            summary: 'Missing API key',
            error: 'Enter or save an API key before testing connection.',
        };
    }
    const modelId = (params.modelId ||
        provider.models?.find((m) => m.available !== false && (0, routingPlan_1.isUnsupportedSubagentModel)(provider.id, m) === null)?.id ||
        provider.models?.find((m) => m.available !== false)?.id ||
        provider.models?.[0]?.id ||
        '').trim();
    if (!modelId) {
        return {
            ok: false,
            providerId: provider.id,
            kind: 'api',
            latencyMs: elapsed(),
            code: 'missing_model',
            summary: 'No model configured to probe',
            error: 'Fetch or add at least one model before testing connection.',
        };
    }
    const apiFormat = toProbeApiFormat(provider);
    const slotsToTest = resolvedSlots.slice(0, 4);
    const slotResults = await Promise.all(slotsToTest.map(async (slot) => {
        const probe = await (0, capabilityProber_1.probeModelCapabilities)({
            baseUrl,
            apiFormat,
            apiKey: slot.apiKey,
            modelId,
            timeoutMs,
            fetchImpl,
            now,
        });
        return {
            slotId: slot.id,
            label: slot.label || slot.id,
            ok: probe.reachable,
            latencyMs: probe.latencyMs,
            ...(probe.statusCode !== undefined ? { statusCode: probe.statusCode } : {}),
            supportsTools: probe.supportsTools,
            ...(probe.errorKind ? { errorKind: probe.errorKind } : {}),
        };
    }));
    const passed = slotResults.filter((r) => r.ok);
    const failed = slotResults.filter((r) => !r.ok);
    const primary = passed[0] ?? slotResults[0];
    if (passed.length > 0) {
        const toolsNote = primary.supportsTools ? 'tools OK' : 'no tools';
        const poolNote = slotResults.length > 1 ? ` · ${passed.length}/${slotResults.length} keys OK` : '';
        const warning = failed.length > 0
            ? `${failed.length} key slot(s) failed: ${failed.map((f) => `${f.label}(${f.errorKind || f.statusCode || 'err'})`).join(', ')}`
            : primary.supportsTools === false
                ? `Model "${modelId}" is reachable but does not support tool calling.`
                : undefined;
        return {
            ok: true,
            providerId: provider.id,
            kind: 'api',
            latencyMs: elapsed(),
            summary: `Connected (${primary.latencyMs}ms · ${modelId} · ${toolsNote}${poolNote})`,
            details: {
                modelId,
                statusCode: primary.statusCode,
                supportsTools: primary.supportsTools,
                keySlotResults: slotResults,
                ...(warning ? { warning } : {}),
            },
        };
    }
    const errKind = primary.errorKind || 'unreachable';
    const statusSuffix = primary.statusCode ? ` (HTTP ${primary.statusCode})` : '';
    return {
        ok: false,
        providerId: provider.id,
        kind: 'api',
        latencyMs: elapsed(),
        code: errKind,
        summary: `Failed: ${errKind}${statusSuffix} (${modelId})`,
        error: `Real inference probe to ${modelId} failed with ${errKind}${statusSuffix}.`,
        details: {
            modelId,
            ...(primary.statusCode !== undefined ? { statusCode: primary.statusCode } : {}),
            supportsTools: false,
            keySlotResults: slotResults,
        },
    };
}
async function testProviderConnectionForHub(params, deps = {}) {
    const now = deps.now ?? Date.now;
    const fetchImpl = deps.fetchImpl ?? fetch;
    const timeoutMs = Math.max(1000, Math.min(20000, Math.floor(params.timeoutMs ?? 10000)));
    const providerId = String(params.providerId || '').trim();
    const providers = params.store.getConfigs().providers.providers;
    const provider = providers.find((p) => p.id === providerId);
    if (!provider) {
        return {
            ok: false,
            providerId,
            kind: 'api',
            latencyMs: 0,
            code: 'provider_not_found',
            summary: `Provider "${providerId}" not found`,
            error: `Provider "${providerId}" is not configured.`,
        };
    }
    const kind = classifyProviderKind(provider, params.baseUrl);
    if (kind === 'agy_official')
        return testAgyOfficial(provider, deps, now);
    if (kind === 'ide')
        return testIdeProvider(provider, deps, timeoutMs, fetchImpl, now);
    if (kind === 'cli')
        return testCliProvider(provider, deps, now);
    if (kind === 'local') {
        return testLocalEndpoint(provider, params.baseUrl || provider.base_url || '', Math.min(timeoutMs, 5000), fetchImpl, now);
    }
    return testApiProvider(provider, params, deps, timeoutMs, fetchImpl, now);
}
//# sourceMappingURL=providerConnectionTest.js.map