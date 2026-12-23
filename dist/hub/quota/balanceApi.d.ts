import type { ProviderConfig, ProviderQuotaSnapshot } from '../types';
export type FetchLike = (url: string, init: {
    method: string;
    headers: Record<string, string>;
    timeoutMs: number;
}) => Promise<{
    status: number;
    body: string;
}>;
/** Default fetch over Node stdlib; never echoes the key in errors. */
export declare const nodeFetch: FetchLike;
export declare function refreshDeepseekQuota(provider: ProviderConfig, apiKey: string | undefined, fetchImpl?: FetchLike): Promise<ProviderQuotaSnapshot>;
export declare function refreshOpenRouterQuota(provider: ProviderConfig, apiKey: string | undefined, fetchImpl?: FetchLike): Promise<ProviderQuotaSnapshot>;
export declare function isOpenCodeProvider(provider: Pick<ProviderConfig, 'id' | 'base_url'>): boolean;
export interface OpenCodeGoWindowStats {
    usedPercent: number;
    remainingPercent: number;
    spentUsd?: number;
    limitUsd?: number;
    remainingUsd?: number;
    resetAt?: string;
}
export declare function parseOpenCodeGoQuotaPayload(raw: unknown): OpenCodeGoWindowStats | null;
/** REQ-027 — OpenCode Console Go plan 5-hour rolling window quota driver. */
export declare function refreshOpenCodeGoQuota(provider: ProviderConfig, apiKey: string | undefined, fetchImpl?: FetchLike, localFallbackUsedPct?: number): Promise<ProviderQuotaSnapshot>;
export declare function refreshBalanceApiQuota(provider: ProviderConfig, apiKey: string | undefined, fetchImpl?: FetchLike, localFallbackUsedPct?: number): Promise<ProviderQuotaSnapshot>;
//# sourceMappingURL=balanceApi.d.ts.map