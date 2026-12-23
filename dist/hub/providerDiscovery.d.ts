import { type DnsLookup, type RequestFn } from '../shared/modelDiscovery';
import type { HubStateStore } from './stateStore';
import type { ProviderAccountStore } from './providers/accounts';
import type { ProviderModelSpec } from './types';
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
}
export interface DiscoverProviderModelsResult {
    ok: boolean;
    models: ProviderDiscoveredModel[];
    resolvedFormat: string;
    resolvedUrl?: string;
    hasPricing: boolean;
    warnings: string[];
    error?: {
        code: string;
        message: string;
        status?: number;
    };
}
export declare function discoverProviderModelsForHub(params: DiscoverProviderModelsParams & {
    store: HubStateStore;
}, deps?: ProviderDiscoveryDeps): Promise<DiscoverProviderModelsResult>;
//# sourceMappingURL=providerDiscovery.d.ts.map