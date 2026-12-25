import { HubConfigError, resolveProviderApiKey } from './config';
import { redactSecrets, type DnsLookup, type RequestFn } from '../shared/modelDiscovery';
import {
  PricingCatalog,
  PRICING_STALE_WARNING,
  toProviderModelPriceFields,
  type PricingCatalogRefreshResult,
} from './pricingCatalog';
import type { HubStateStore } from './stateStore';
import type { HubPublicSnapshot, PriceSource, ProviderConfig, ProviderModelSpec } from './types';

const catalogCache = new Map<string, PricingCatalog>();
const loadedCatalogs = new WeakSet<PricingCatalog>();

export interface ProviderPricingDeps {
  env?: NodeJS.ProcessEnv;
  requestFn?: RequestFn;
  dnsLookup?: DnsLookup;
  now?: () => number;
  pricingCatalog?: PricingCatalog;
}

export interface RefreshProviderPricingParams {
  store: HubStateStore;
  hubDir: string;
  providerId: string;
  force?: boolean;
}

export interface RefreshProviderPricingResult {
  ok: boolean;
  providerId: string;
  stale: boolean;
  warnings: string[];
  updatedModels: number;
  models: ProviderModelSpec[];
  catalog: PricingCatalogRefreshResult;
  error?: { code: string; message: string; status?: number };
  snapshot: HubPublicSnapshot;
}

export interface AutoRefreshProviderPricingParams {
  store: HubStateStore;
  hubDir?: string;
  providerId?: string;
  trigger: 'startup' | 'discovery' | 'models_update';
}

export interface AutoRefreshProviderPricingDeps extends ProviderPricingDeps {
  timeoutMs?: number;
  /** Explicit opt-in/opt-out for background pricing refresh (tests inject offline seams). */
  allowAutoRefresh?: boolean;
}

export interface AutoRefreshProviderPricingResult {
  attempted: boolean;
  ok: boolean;
  updatedModels: number;
  stale: boolean;
  warnings: string[];
  providerIds: string[];
  skipped?: string;
  error?: string;
}

const AUTO_PRICING_TIMEOUT_MS = 3_000;

function hasMissingPricing(provider: ProviderConfig): boolean {
  const models = Array.isArray(provider.models) ? provider.models : [];
  if (models.length === 0) return false;
  return models.some((model) => {
    if (model.price_source === 'manual' || model.price_source === 'provider_api') return false;
    return typeof model.price_per_1m_in !== 'number' || typeof model.price_per_1m_out !== 'number';
  });
}

async function ensureCatalog(hubDir: string, deps: ProviderPricingDeps): Promise<PricingCatalog> {
  let catalog = deps.pricingCatalog;
  if (!catalog) {
    catalog = catalogCache.get(hubDir);
    if (!catalog) {
      catalog = new PricingCatalog(hubDir, {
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

export async function refreshProviderPricingForHub(params: RefreshProviderPricingParams, deps: ProviderPricingDeps = {}): Promise<RefreshProviderPricingResult> {
  const rawId = typeof params.providerId === 'string' ? params.providerId.trim() : '';
  if (!rawId) throw new HubConfigError('provider_id_required', 'providerId is required', 400);

  const id = rawId === 'workbuddy' || rawId === 'workbuddy_cli' || rawId === 'workbuddy:active' ? 'workbuddy-cn' : rawId;

  const visible = params.store.getVisibleProviders().find(p => p.id === id || p.id === rawId);
  if (visible?.source === 'custom_models') throw new HubConfigError('custom_models_readonly', 'custom_models providers are read-only; disable in Hub or promote to a Hub provider instead', 403);

  const provider: ProviderConfig | undefined = params.store.getConfigs().providers.providers.find(p => p.id === id || p.id === rawId);
  if (!provider) throw new HubConfigError('provider_not_found', 'Provider not found: ' + id, 404);
  if (provider.driver === 'cli_subagent' || provider.driver === 'ide') {
    throw new HubConfigError(
      'unsupported_provider',
      provider.driver === 'ide'
        ? 'IDE providers do not have a pricing catalog'
        : 'CLI providers do not have a pricing catalog',
      400,
    );
  }

  const catalog = await ensureCatalog(params.hubDir, deps);
  const catalogResult = await catalog.refresh({ force: params.force !== false });

  const existing = Array.isArray(provider.models) ? provider.models : [];
  let updatedModels = 0;
  const nextModels: ProviderModelSpec[] = existing.map(model => {
    if (model.price_source === 'manual' || model.price_source === 'provider_api') return model;
    const resolved = catalog.resolve({ id: model.id, providerHint: provider.id, provider: provider.id });
    if (!resolved) return model;
    const fields = toProviderModelPriceFields(resolved.record) as Record<string, unknown>;
    delete fields.price_raw_cache_read;
    const next: ProviderModelSpec = { ...model, ...(fields as Partial<ProviderModelSpec>), price_source: resolved.source as PriceSource };
    if (!next.price_source_url) delete next.price_source_url;
    if (JSON.stringify(next) !== JSON.stringify(model)) updatedModels++;
    return next;
  });

  const snapshot = updatedModels > 0
    ? params.store.updateProviderConfig(provider.id, { models: nextModels, mergeMode: 'replace' })
    : params.store.getPublicSnapshot();

  const secrets = [resolveProviderApiKey(provider, deps.env ? { env: deps.env } : {})];
  const stale = catalogResult.stale === true || catalogResult.ok === false;
  const warnings = Array.from(new Set(
    (catalogResult.warnings ?? []).map(w => redactSecrets(w, secrets))
      .concat(stale && !(catalogResult.warnings ?? []).length ? [PRICING_STALE_WARNING] : [])
  ));

  return {
    ok: catalogResult.ok,
    providerId: provider.id,
    stale,
    warnings,
    updatedModels,
    models: updatedModels > 0 ? nextModels : existing,
    catalog: catalogResult,
    ...(catalogResult.error ? { error: { ...catalogResult.error, message: redactSecrets(catalogResult.error.message, secrets) } } : {}),
    snapshot,
  };
}

/**
 * Best-effort automatic pricing refresh (TTL-aware via force:false). Never throws
 * and never blocks unit tests without an injected offline seam.
 */
export async function autoRefreshProviderPricingForHub(
  params: AutoRefreshProviderPricingParams,
  deps: AutoRefreshProviderPricingDeps = {},
): Promise<AutoRefreshProviderPricingResult> {
  const skipped = (reason: string): AutoRefreshProviderPricingResult => ({
    attempted: false,
    ok: true,
    updatedModels: 0,
    stale: false,
    warnings: [],
    providerIds: [],
    skipped: reason,
  });
  const hubDir = typeof params.hubDir === 'string' ? params.hubDir.trim() : '';
  if (!hubDir) return skipped('hub_dir_unavailable');
  const env = deps.env ?? process.env;
  if (env.AGY_DISABLE_PRICING_AUTO_REFRESH === '1') return skipped('disabled_by_env');
  if (deps.allowAutoRefresh === false) return skipped('disabled');
  const hasOfflineSeam = Boolean(deps.requestFn || deps.pricingCatalog || deps.dnsLookup);
  if (env.NODE_ENV === 'test' && deps.allowAutoRefresh !== true && !hasOfflineSeam) return skipped('test_guard');

  let catalog: PricingCatalog;
  try {
    catalog = await ensureCatalog(hubDir, deps);
  } catch (error) {
    return {
      attempted: true,
      ok: false,
      updatedModels: 0,
      stale: true,
      warnings: [PRICING_STALE_WARNING],
      providerIds: [],
      error: redactSecrets(error instanceof Error ? error.message : String(error), []),
    };
  }

  const normalizeId = (raw: string): string =>
    raw === 'workbuddy' || raw === 'workbuddy_cli' || raw === 'workbuddy:active' ? 'workbuddy-cn' : raw;
  const allProviders = params.store.getConfigs().providers.providers;
  const requestedId = typeof params.providerId === 'string' ? params.providerId.trim() : '';
  const candidates = requestedId
    ? allProviders.filter((p) => p.id === normalizeId(requestedId) || p.id === requestedId)
    : allProviders;
  const staleCatalog = catalog.getState().stale === true;

  const eligible = candidates.filter((provider) => {
    if (provider.driver === 'cli_subagent' || provider.driver === 'ide') return false;
    const key = resolveProviderApiKey(provider, deps.env ? { env: deps.env } : {});
    if (!key && provider.category !== 'local') return false;
    if (!hasMissingPricing(provider) && !staleCatalog) return false;
    return true;
  });
  if (eligible.length === 0) return skipped('no_missing_or_stale_pricing');

  const providerIds: string[] = [];
  const warnings: string[] = [];
  let updatedModels = 0;
  let ok = true;
  let stale = false;
  let error: string | undefined;

  const run = async (): Promise<void> => {
    for (const provider of eligible) {
      try {
        const result = await refreshProviderPricingForHub(
          { store: params.store, hubDir, providerId: provider.id, force: false },
          deps,
        );
        providerIds.push(provider.id);
        updatedModels += result.updatedModels;
        if (!result.ok) ok = false;
        if (result.stale) stale = true;
        for (const warning of result.warnings ?? []) warnings.push(warning);
        if (result.error && !error) error = result.error.message;
      } catch (err) {
        providerIds.push(provider.id);
        const status = (err as { status?: number })?.status;
        if (status === 403 || status === 404) continue;
        ok = false;
        stale = true;
        if (!error) {
          const secret = resolveProviderApiKey(provider, deps.env ? { env: deps.env } : {});
          error = redactSecrets(err instanceof Error ? err.message : String(err), [secret]);
        }
      }
    }
  };

  const timeoutMs = typeof deps.timeoutMs === 'number' && deps.timeoutMs > 0 ? deps.timeoutMs : AUTO_PRICING_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raced = await Promise.race([
      run().then(() => 'done' as const),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (raced === 'timeout') {
      ok = false;
      stale = true;
      error = error ?? 'pricing_refresh_timeout';
      warnings.push(PRICING_STALE_WARNING);
    }
  } catch (err) {
    ok = false;
    stale = true;
    error = error ?? redactSecrets(err instanceof Error ? err.message : String(err), []);
    warnings.push(PRICING_STALE_WARNING);
  } finally {
    if (timer) clearTimeout(timer);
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
