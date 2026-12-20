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
  if (provider.driver === 'cli_subagent') throw new HubConfigError('unsupported_provider', 'CLI providers do not have a pricing catalog', 400);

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
