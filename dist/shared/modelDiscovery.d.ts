/**
 * Stateless shared model discovery engine (plan-provider.md §1.2, §3.1–3.4).
 *
 * Node builtins only: no Electron, no Store, no module-level mutable state.
 * Both the Hub and `src/modelManagement.ts` can call this module directly.
 *
 * Security invariants:
 *  - only http(s) URLs without embedded credentials;
 *  - `kind: 'api'` requires https (loopback proxy excepted), `kind: 'local'`
 *    permits loopback and LAN private IPs (per user decision 4), but never
 *    cloud metadata / link-local addresses;
 *  - DNS is resolved before every request so hostname rebinding is rejected;
 *  - at most 2 same-origin redirects, no cross-origin redirect, no credential
 *    forwarding on cross-origin hops;
 *  - bounded candidates (3), pages (50), time (30s), models (10000) and bytes
 *    (8MB default);
 *  - every error string is passed through `redactSecrets` before it leaves.
 */
export type ApiFormat = 'openai' | 'anthropic' | 'google' | 'ollama' | 'auto';
export type ResolvedApiFormat = Exclude<ApiFormat, 'auto'>;
export type ProviderKind = 'api' | 'local';
export type Currency = 'USD' | 'CNY';
export type IpClass = 'loopback' | 'private' | 'metadata' | 'linklocal' | 'public' | 'invalid';
/** Shared with the pricing catalog: internal prices are always USD per 1M tokens. */
export declare const DEFAULT_USD_TO_CNY = 7.2;
/** Official default display currency per provider (user decision 5). */
export declare const PROVIDER_DEFAULT_CURRENCY: Record<string, Currency>;
export interface ModelPricing {
    /** Normalized USD per 1M tokens (internal canonical unit). */
    promptUsd?: number;
    completionUsd?: number;
    cacheReadUsd?: number;
    /** Official default currency used for display metadata. */
    currency: Currency;
    /** Original values in `currency`, retained for faithful UI display. */
    rawPrompt?: number;
    rawCompletion?: number;
    rawCacheRead?: number;
}
export interface DiscoveredModelSpec {
    id: string;
    displayName?: string;
    contextWindow?: number;
    maxOutputTokens?: number;
    supportsVision?: boolean;
    supportsThinking?: boolean;
    pricing?: ModelPricing;
    /** True when the model is discoverable on a free tier (zero price or `:free` suffix). */
    is_free?: boolean;
}
export interface HttpResponse {
    status: number;
    headers: Record<string, string>;
    body: string;
}
export type RequestFn = (url: string, options: {
    method: string;
    headers: Record<string, string>;
    timeoutMs: number;
    maxBytes: number;
    allowUnauthorized: boolean;
}) => Promise<HttpResponse>;
export type DnsLookup = (hostname: string) => Promise<Array<{
    address: string;
    family: number;
}>>;
export interface TargetGuardOptions {
    kind: ProviderKind;
    allowLan?: boolean;
    dnsLookup?: DnsLookup;
}
export interface TargetGuardResult {
    ok: boolean;
    reason?: string;
    classes?: IpClass[];
}
export interface DiscoverModelsInput {
    baseUrl: string;
    apiFormat: ApiFormat;
    apiKey?: string;
    providerHint?: string;
    /** Restrict discovery to free models (OpenRouter `:free` / zero-price). */
    freeOnly?: boolean;
    kind?: ProviderKind;
    customHeaders?: Record<string, string>;
    timeoutMs?: number;
    maxBytes?: number;
    allowUnauthorized?: boolean;
    /** Defaults to true for `kind: 'local'`, false for `kind: 'api'`. */
    allowLan?: boolean;
    /** Test seam — never called with credentials unless the caller supplied them. */
    requestFn?: RequestFn;
    dnsLookup?: DnsLookup;
    now?: () => number;
}
export interface DiscoverModelsResult {
    ok: boolean;
    models: DiscoveredModelSpec[];
    resolvedFormat: ResolvedApiFormat;
    resolvedUrl?: string;
    hasPricing: boolean;
    warnings: string[];
    error?: {
        code: string;
        message: string;
        status?: number;
    };
}
export declare function normalizeCurrency(value: unknown): Currency;
/** Convert an official-currency amount into the canonical internal USD/1M unit. */
export declare function normalizeToUsd(value: number, currency?: Currency): number;
export declare function officialCurrencyFor(providerHint?: string): Currency;
/** Mirrors `src/hub/iconResolver.ts:checkedUrl` semantics without a Hub dependency. */
export declare function checkedUrl(value: string): URL;
export declare function classifyIpAddress(raw: string): IpClass;
/** Pure hostname check mirroring `isSafePublicHost` in iconResolver.ts. */
export declare function isSafePublicHost(host: string): boolean;
/**
 * Validate a fetch target. DNS resolution is mandatory for hostnames so a
 * resolved private/rebound IP cannot slip past a string-only hostname check.
 */
export declare function assertSafeTargetUrl(url: string | URL, options: TargetGuardOptions): Promise<TargetGuardResult>;
/** Scrub known secrets plus common credential shapes from any outbound text. */
export declare function redactSecrets(text: string, secrets?: Array<string | undefined>): string;
export declare function resolveFormat(apiFormat: ApiFormat, baseUrl: string, providerHint?: string): ResolvedApiFormat;
/**
 * Resolve the Cloudflare Workers AI account path (`/client/v4/accounts/<id>/ai`).
 * Mirrors `src/providers.ts:workersAiAccountPath` without an Electron dependency,
 * additionally recognizing Hub provider hints (`cloudflare_workers_ai`, `workers-ai`).
 */
export declare function workersAiAccountPath(baseUrl: string, providerHint?: string): string | undefined;
/** Bounded, deduplicated candidate list (max 3) per protocol format. */
export declare function buildCandidateUrls(baseUrl: string, format: ResolvedApiFormat, providerHint?: string): string[];
export declare function buildAuthHeaders(format: ResolvedApiFormat, apiKey?: string, customHeaders?: Record<string, string>): Record<string, string>;
/** Parse model arrays from OpenAI/Anthropic/Google/Ollama/OpenRouter-shaped payloads. */
export declare function parseModelList(data: unknown, format: ResolvedApiFormat): DiscoveredModelSpec[];
export declare function discoverModels(input: DiscoverModelsInput): Promise<DiscoverModelsResult>;
//# sourceMappingURL=modelDiscovery.d.ts.map