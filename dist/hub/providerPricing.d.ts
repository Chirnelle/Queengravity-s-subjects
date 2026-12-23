import { type DnsLookup, type RequestFn } from '../shared/modelDiscovery';
import { PricingCatalog, type PricingCatalogRefreshResult } from './pricingCatalog';
import type { HubStateStore } from './stateStore';
import type { HubPublicSnapshot, ProviderModelSpec } from './types';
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
    error?: {
        code: string;
        message: string;
        status?: number;
    };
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
export declare function refreshProviderPricingForHub(params: RefreshProviderPricingParams, deps?: ProviderPricingDeps): Promise<RefreshProviderPricingResult>;
/**
 * Best-effort automatic pricing refresh (TTL-aware via force:false). Never throws
 * and never blocks unit tests without an injected offline seam.
 */
export declare function autoRefreshProviderPricingForHub(params: AutoRefreshProviderPricingParams, deps?: AutoRefreshProviderPricingDeps): Promise<AutoRefreshProviderPricingResult>;
//# sourceMappingURL=providerPricing.d.ts.map