import { HubConfigError, resolveProviderApiKey } from './config';
import { isUnsupportedSubagentModel } from './routingPlan';
import {
  discoverModels,
  officialCurrencyFor,
  redactSecrets,
  type ApiFormat as SharedApiFormat,
  type DnsLookup,
  type ModelPricing,
  type RequestFn,
} from '../shared/modelDiscovery';
import type { HubStateStore } from './stateStore';
import type { ProviderAccountStore } from './providers/accounts';
import type { ApiFormat, ProviderConfig, ProviderModelSpec } from './types';
import {
  buildQoderTraeCliProbeEnv,
  probeQoderTraeCliModels,
  qoderTraeFamilyOf,
} from './drivers/qoderTraeCli';
import {
  curateSubagentModels,
  isFreePoolProvider,
  type CuratedModelSet,
  type CurateModelSpec,
  type ModelProbeResult,
} from './discovery/freeModelCurator';
import {
  probeProviderModelsBatch,
  type ProbeProviderModelsBatchResult,
} from './discovery/capabilityProber';

export interface ProviderDiscoveryDeps {
  env?: NodeJS.ProcessEnv;
  providerAccounts?: ProviderAccountStore;
  requestFn?: RequestFn;
  dnsLookup?: DnsLookup;
  now?: () => number;
}

export interface ProviderDiscoveredModel extends ProviderModelSpec {
  displayName?: string;
  maxOutputTokens?: number;
  supportsVision?: boolean;
  supportsThinking?: boolean;
}

export interface DiscoverProviderModelsParams {
  providerId?: string;
  baseUrl?: string;
  apiFormat?: string;
  apiKey?: string;
  kind?: 'api' | 'local';
  allowLan?: boolean;
  providerHint?: string;
  /** When true, run a capability probe batch over the discovered models. */
  probeCapabilities?: boolean;
  /** Cap on how many models get probed (default 8). */
  maxProbeModels?: number;
}

export interface DiscoverProviderModelsResult {
  ok: boolean;
  models: ProviderDiscoveredModel[];
  resolvedFormat: string;
  resolvedUrl?: string;
  hasPricing: boolean;
  warnings: string[];
  /** Curated, ranked subagent whitelist for the discovered models. */
  curated?: CuratedModelSet;
  /** Present only when `probeCapabilities` was requested. */
  probe?: ProbeProviderModelsBatchResult;
  error?: { code: string; message: string; status?: number };
}

/** Default cap on models probed per discovery call (keeps free-tier RPM safe). */
export const DEFAULT_MAX_PROBE_MODELS = 8;

/** Project discovered models into the curator's tolerant input shape. */
function toCurateSpecs(models: ProviderDiscoveredModel[]): CurateModelSpec[] {
  return models.map((m) => {
    const raw = m as unknown as Record<string, unknown>;
    const spec: CurateModelSpec = { id: String(m.id ?? '') };
    if (typeof m.context_window === 'number') spec.context_window = m.context_window;
    if (typeof raw.is_free === 'boolean') spec.is_free = raw.is_free;
    if (typeof raw.price_per_1m_in === 'number') spec.price_per_1m_in = raw.price_per_1m_in;
    if (typeof raw.price_per_1m_out === 'number') spec.price_per_1m_out = raw.price_per_1m_out;
    return spec;
  });
}

function normalizeMaxProbeModels(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : DEFAULT_MAX_PROBE_MODELS;
}

function isApiFormat(value: unknown): value is ApiFormat {
  return value === 'openai' || value === 'anthropic' || value === 'google' || value === 'ollama' || value === 'auto';
}

function priceFieldsFromDiscovery(
  pricing: ModelPricing,
  providerHint: string | undefined,
  nowMs: number,
  sourceUrl: string | undefined,
): Partial<ProviderModelSpec> {
  const out: Partial<ProviderModelSpec> = {
    price_currency: pricing.currency ?? officialCurrencyFor(providerHint),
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

export async function discoverProviderModelsForHub(
  params: DiscoverProviderModelsParams & { store: HubStateStore },
  deps: ProviderDiscoveryDeps = {},
): Promise<DiscoverProviderModelsResult> {
  const rawId = typeof params.providerId === 'string' ? params.providerId.trim() : '';
  let baseUrl = '';
  let apiFormat: ApiFormat = 'auto';
  let apiKey: string | undefined;
  let kind: 'api' | 'local' = 'api';
  let allowLan = false;
  let providerHint: string | undefined;
  if (rawId) {
    const id =
      rawId === 'workbuddy' || rawId === 'workbuddy_cli' || rawId === 'workbuddy:active'
        ? 'workbuddy-cn'
        : rawId;
    const visible = params.store.getVisibleProviders().find((p) => p.id === id || p.id === rawId);
    if (visible?.source === 'custom_models') {
      throw new HubConfigError(
        'custom_models_readonly',
        'custom_models providers are read-only; disable in Hub or promote to a Hub provider instead',
        403,
      );
    }
    const provider: ProviderConfig | undefined = params.store
      .getConfigs()
      .providers.providers.find((p) => p.id === id || p.id === rawId);
    if (!provider) throw new HubConfigError('provider_not_found', `Provider not found: ${id}`, 404);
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
      const qtFamily = qoderTraeFamilyOf(provider.id);
      if (qtFamily) {
        const probeEnv = buildQoderTraeCliProbeEnv(
          qtFamily,
          provider.id,
          deps.providerAccounts,
          deps.env ?? process.env,
        );
        const probe = probeQoderTraeCliModels(qtFamily, probeEnv);
        if (!probe.available) {
          return {
            ok: false,
            models: [],
            resolvedFormat: 'cli',
            hasPricing: false,
            error: {
              code: probe.errorCode ?? 'cli_not_found',
              message:
                probe.error ??
                `${qtFamily} CLI binary not found on PATH or standard install locations`,
            },
            warnings: [],
          };
        }
        const discoveredModels: ProviderDiscoveredModel[] = probe.modelDetails.map((m) => ({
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
          curated: curateSubagentModels({
            providerId: provider.id,
            models: toCurateSpecs(discoveredModels),
          }),
          warnings: discoveredModels.length === 0 ? ['CLI responded but returned no parseable models'] : [],
          ...(discoveredModels.length === 0
            ? { error: { code: 'empty_model_list', message: `${qtFamily} CLI returned no models` } }
            : {}),
        };
      }
      throw new HubConfigError('unsupported_provider', 'CLI providers do not expose an HTTP model list', 400);
    }
    baseUrl = typeof provider.base_url === 'string' ? provider.base_url.trim() : '';
    if (!baseUrl) throw new HubConfigError('base_url_required', 'Provider has no baseUrl configured', 400);
    apiFormat = isApiFormat(provider.api_format) ? provider.api_format : 'auto';
    apiKey = resolveProviderApiKey(provider, deps.env ? { env: deps.env } : {});
    kind = provider.category === 'local' ? 'local' : 'api';
    allowLan = kind === 'local';
    providerHint = provider.id;
  } else {
    baseUrl = typeof params.baseUrl === 'string' ? params.baseUrl.trim() : '';
    if (!baseUrl) throw new HubConfigError('base_url_required', 'baseUrl is required', 400);
    if (params.apiFormat !== undefined && params.apiFormat !== '') {
      if (!isApiFormat(params.apiFormat)) {
        throw new HubConfigError(
          'invalid_api_format',
          "apiFormat must be 'openai' | 'anthropic' | 'google' | 'ollama' | 'auto'",
          400,
        );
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
  const freeOnly = Boolean(
    isFreePoolProvider(rawId || providerHint || '') || /openrouter[_-]?free/i.test(rawId || providerHint || ''),
  );
  const result = await discoverModels({
    baseUrl,
    apiFormat: apiFormat as SharedApiFormat,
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
  const warnings = (result.warnings ?? []).map((w) => redactSecrets(w, secrets));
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
        message: redactSecrets(rawErr?.message ?? 'Model discovery failed', secrets),
        ...(rawErr && typeof rawErr.status === 'number' ? { status: rawErr.status } : {}),
      },
    };
  }
  const rawModels: ProviderDiscoveredModel[] = result.models.map((m) => ({
    id: m.id,
    context_window:
      typeof m.contextWindow === 'number' && Number.isFinite(m.contextWindow) && m.contextWindow > 0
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
    ? rawModels.filter((m) => !isUnsupportedSubagentModel(rawId, m))
    : rawModels;

  const curateProviderId = providerHint ?? rawId ?? '';
  const curateSpecs = toCurateSpecs(models);
  let curated: CuratedModelSet = curateSubagentModels({
    providerId: curateProviderId,
    models: curateSpecs,
  });
  let probe: ProbeProviderModelsBatchResult | undefined;

  if (params.probeCapabilities === true && models.length > 0) {
    const maxProbe = normalizeMaxProbeModels(params.maxProbeModels);
    // Prefer the curator's ranked survivors, falling back to raw discovery order.
    const rankedIds = [...curated.recommended, ...curated.readOnlyCandidates].map((e) => e.id);
    const targetIds = (rankedIds.length > 0 ? rankedIds : curateSpecs.map((s) => s.id)).slice(0, maxProbe);
    if (targetIds.length > 0) {
      try {
        probe = await probeProviderModelsBatch({
          models: targetIds,
          baseUrl,
          apiFormat,
          ...(apiKey ? { apiKey } : {}),
          ...(providerHint ? { providerHint } : {}),
          ...(deps.now ? { now: deps.now } : {}),
        });
        curated = curateSubagentModels({
          providerId: curateProviderId,
          models: curateSpecs,
          probeResults: probe.results as unknown as ModelProbeResult[],
        });
      } catch (err) {
        warnings.push(
          redactSecrets(
            `capability probe failed: ${err instanceof Error ? err.message : String(err)}`,
            secrets,
          ),
        );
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
