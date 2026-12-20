/**
 * Layered pricing catalog (plan-provider.md §4.1–4.4, §5.1 Phase 1).
 *
 * Priority (highest wins): manual override > provider API pricing (parsed by
 * `discoverModels`) > models.dev public catalog > builtin defaults.
 * Official-site HTML allowlist (L3) is explicitly deferred per user decision 3.
 *
 * Internal prices are always canonical USD per 1M tokens; display metadata
 * keeps the provider's official default currency (user decision 5). All
 * network / filesystem / clock access goes through injectable seams so unit
 * tests stay offline and deterministic.
 */
import { type Currency, type DnsLookup, type ModelPricing, type RequestFn } from '../shared/modelDiscovery';
export { DEFAULT_USD_TO_CNY } from '../shared/modelDiscovery';
/** Fixed public URL — never derived from user input. */
export declare const MODELS_DEV_URL = "https://models.dev/api.json";
export declare const MEMORY_TTL_MS: number;
export declare const DISK_TTL_MS: number;
export declare const MODELS_DEV_TIMEOUT_MS = 8000;
export declare const MODELS_DEV_MAX_BYTES: number;
export declare const PRICING_CACHE_FILENAME = "pricing-cache.json";
export declare const PRICING_STALE_WARNING = "pricing stale";
export type PriceSource = 'manual' | 'provider_api' | 'models_dev' | 'official_web' | 'builtin';
/** Canonical price record: USD/1M for routing, official currency for display. */
export interface PricingRecord {
    promptUsd: number;
    completionUsd: number;
    cacheReadUsd?: number;
    currency: Currency;
    rawPrompt?: number;
    rawCompletion?: number;
    rawCacheRead?: number;
    source: PriceSource;
    sourceUrl?: string;
    updatedAt: string;
    contextWindow?: number;
}
export interface PricingCatalogState {
    version: 1;
    fetchedAt?: number;
    etag?: string;
    /** models.dev-derived canonical entries, keyed by `pricingKey`. */
    entries: Record<string, PricingRecord>;
    /** L0 overrides; refresh never touches these. */
    manual: Record<string, PricingRecord>;
    /** Disk cache older than 24h or a failed refresh; non-blocking. */
    stale: boolean;
}
export interface ManualPriceInput {
    /** Canonical USD/1M values. If omitted, derived from the raw_* fields. */
    promptUsd?: number;
    completionUsd?: number;
    cacheReadUsd?: number;
    /** Official display currency; defaults to the provider's official currency. */
    currency?: unknown;
    rawPrompt?: number;
    rawCompletion?: number;
    rawCacheRead?: number;
}
export interface PricingLookupModel {
    id: string;
    providerHint?: string;
    provider?: string;
    pricing?: ModelPricing;
}
export interface ResolvedPricing {
    record: PricingRecord;
    source: PriceSource;
    stale: boolean;
}
export interface PricingCatalogRefreshResult {
    ok: boolean;
    status: 'updated' | 'not_modified' | 'failed' | 'fresh';
    entries: number;
    stale: boolean;
    warnings: string[];
    error?: {
        code: string;
        message: string;
        status?: number;
    };
}
/** Minimal fs seams; defaults use node:fs/promises. */
export interface PricingFs {
    readFile: (file: string) => Promise<string>;
    writeFile: (file: string, data: string, options?: {
        mode?: number;
        flag?: string;
    }) => Promise<void>;
    mkdir: (dir: string, options?: {
        recursive?: boolean;
        mode?: number;
    }) => Promise<void>;
    rename: (from: string, to: string) => Promise<void>;
    unlink: (file: string) => Promise<void>;
    exists: (file: string) => Promise<boolean>;
}
export interface PricingCatalogDeps {
    /** Reuses the shared HTTP seam; never receives user credentials. */
    requestFn?: RequestFn;
    dnsLookup?: DnsLookup;
    /** Epoch milliseconds. */
    now?: () => number;
    fs?: Partial<PricingFs>;
    /** Random suffix for atomic temp files. */
    randomId?: () => string;
    /** Only used to REDACT error output — never sent on the wire. */
    secrets?: Array<string | undefined>;
}
export declare function emptyPricingState(): PricingCatalogState;
export declare function normalizeModelId(id: string, providerHint?: string): string;
export declare function pricingKey(providerHint?: string, modelId?: string): string;
/** L1: convert pricing already embedded in a discoverModels response. */
export declare function fromModelPricing(pricing: ModelPricing, providerHint?: string, sourceUrl?: string, now?: number): PricingRecord | undefined;
/** L2: parse a models.dev/api.json payload into canonical entries. Pure. */
export declare function parseModelsDevCatalog(data: unknown, now?: number): Record<string, PricingRecord>;
/** Layered resolution: L0 manual > L1 provider API > L2 models.dev. */
export declare function resolvePricing(model: PricingLookupModel, state: PricingCatalogState): ResolvedPricing | undefined;
/** Shape consumed by HUD cards / costRouter (§4.3). Pure. */
export declare function toProviderModelPriceFields(record: PricingRecord): Record<string, number | string | boolean>;
export declare class PricingCatalog {
    private state;
    private memoryFetchedAt;
    private readonly hubDir;
    private readonly deps;
    private readonly fs;
    constructor(hubDir: string, deps?: PricingCatalogDeps);
    get cachePath(): string;
    getState(): PricingCatalogState;
    private now;
    private redact;
    /** Load the 24h disk cache. Expired data is retained but marked stale. */
    load(): Promise<PricingCatalogState>;
    private validRecords;
    private validSource;
    /** Atomic temp-file + rename write (mirrors hub/config.ts writeJsonAtomic). */
    private persist;
    /**
     * Refresh L2 from models.dev. Never sends user credentials, custom headers
     * or cookies; only Accept + conditional If-None-Match. Any failure retains
     * the previous pricing and is reported non-blockingly.
     */
    refresh(options?: {
        force?: boolean;
    }): Promise<PricingCatalogRefreshResult>;
    /** L0 write; never affected by refresh. */
    setManualOverride(providerHint: string, modelId: string, input: ManualPriceInput): Promise<PricingRecord>;
    /** Returns true when an override actually existed. */
    clearManualOverride(providerHint: string, modelId: string): Promise<boolean>;
    resolve(model: PricingLookupModel): ResolvedPricing | undefined;
}
//# sourceMappingURL=pricingCatalog.d.ts.map