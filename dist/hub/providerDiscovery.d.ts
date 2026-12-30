import { type DnsLookup, type RequestFn } from '../shared/modelDiscovery';
import type { HubStateStore } from './stateStore';
import type { ProviderAccountStore } from './providers/accounts';
import type { ProviderModelSpec } from './types';
import { type CuratedModelSet } from './discovery/freeModelCurator';
import { type ProbeProviderModelsBatchResult } from './discovery/capabilityProber';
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
    error?: {
        code: string;
        message: string;
        status?: number;
    };
}
/** Default cap on models probed per discovery call (keeps free-tier RPM safe). */
export declare const DEFAULT_MAX_PROBE_MODELS = 8;
export declare function discoverProviderModelsForHub(params: DiscoverProviderModelsParams & {
    store: HubStateStore;
}, deps?: ProviderDiscoveryDeps): Promise<DiscoverProviderModelsResult>;
//# sourceMappingURL=providerDiscovery.d.ts.map