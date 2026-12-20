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
export declare function refreshProviderPricingForHub(params: RefreshProviderPricingParams, deps?: ProviderPricingDeps): Promise<RefreshProviderPricingResult>;
//# sourceMappingURL=providerPricing.d.ts.map