export interface WebAccessConfig {
    enabled: boolean;
    allowLocalhost?: boolean;
    searchEngine?: 'auto' | 'google' | 'duckduckgo';
}
export declare const DEFAULT_WEB_ACCESS_CONFIG: WebAccessConfig;
export type WebSearchEngine = 'auto' | 'google' | 'duckduckgo';
export type WebFetchLike = (url: string, init?: RequestInit) => Promise<Response>;
export type WebLookupFn = (hostname: string, options: {
    all: true;
    verbatim: true;
}) => Promise<Array<{
    address: string;
    family?: number;
}>>;
export interface SafeUrlOptions {
    allowLocalhost?: boolean;
    skipDnsCheck?: boolean;
    lookup?: WebLookupFn;
}
export interface WebSearchSource {
    title: string;
    url: string;
    snippet?: string;
}
export interface WebSearchOptions {
    count?: number;
    engine?: WebSearchEngine;
    googleApiKey?: string;
    googleModel?: string;
    fetchImpl?: WebFetchLike;
    timeoutMs?: number;
    skipDnsCheck?: boolean;
}
export interface WebSearchResult {
    engine: 'google' | 'duckduckgo';
    query: string;
    summary: string;
    sources: WebSearchSource[];
    output: string;
}
export interface WebFetchOptions {
    maxChars?: number;
    raw?: boolean;
    allowLocalhost?: boolean;
    fetchImpl?: WebFetchLike;
    timeoutMs?: number;
    skipDnsCheck?: boolean;
    lookup?: WebLookupFn;
}
export interface WebFetchResult {
    url: string;
    contentType: string;
    text: string;
    output: string;
}
export interface LocalWebBridgeOptions extends Partial<WebAccessConfig> {
    config?: WebAccessConfig;
    googleApiKey?: string;
    googleModel?: string;
    fetchImpl?: WebFetchLike;
    timeoutMs?: number;
    skipDnsCheck?: boolean;
    lookup?: WebLookupFn;
}
export interface LocalWebBridgeResult {
    ok: boolean;
    output: string;
}
export interface LocalWebBridge {
    search(query: string, count?: number): Promise<LocalWebBridgeResult>;
    fetch(url: string, maxChars?: number, raw?: boolean): Promise<LocalWebBridgeResult>;
}
export declare function normalizeWebAccessConfig(raw: unknown, base?: WebAccessConfig): WebAccessConfig;
export declare function assertSafeWebUrl(rawUrl: string, options?: SafeUrlOptions): Promise<URL>;
export declare function htmlToCleanText(html: string, maxChars?: number): string;
export declare function redactWebSecrets(text: string): string;
export declare function wrapUntrustedWebContent(source: string, content: string): string;
export declare function runWebSearch(query: string, options?: WebSearchOptions): Promise<WebSearchResult>;
export declare function runWebFetch(rawUrl: string, options?: WebFetchOptions): Promise<WebFetchResult>;
export declare function createLocalWebBridge(options?: LocalWebBridgeOptions): LocalWebBridge;
//# sourceMappingURL=webTools.d.ts.map