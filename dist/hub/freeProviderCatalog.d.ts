/**
 * REQ-026 — Universal declarative catalog & batch management engine for
 * `awesome-free-ai-apis` compatible providers (OpenAI-compatible, Anthropic
 * `/v1/messages`, Google Gemini native, and URL-template providers).
 *
 * Designed for zero-code onboarding, group-level batch control, and safe
 * Agent-delegated pool management (never exposes raw API keys).
 */
import type { ApiFormat, HubState, ProviderConfig } from './types';
export type FreeProviderProtocol = 'openai_compatible' | 'anthropic_compatible' | 'google_gemini' | 'template_openai';
export type FreeAuthFlowKind = 'oauth_pkce_loopback' | 'guided_console' | 'guided_template_console';
export interface FreeProviderAuthExtraField {
    key: 'accountId';
    label: string;
    pattern: string;
}
export interface FreeProviderAuthSpec {
    kind: FreeAuthFlowKind;
    consoleUrl: string;
    steps: string[];
    extraFields?: FreeProviderAuthExtraField[];
    pkce?: {
        authUrl: string;
        tokenUrl: string;
        callbackPath: '/callback';
    };
}
export interface FreeProviderBlueprint {
    id: string;
    label: string;
    protocol: FreeProviderProtocol;
    apiFormat: ApiFormat;
    baseUrl: string;
    defaultGroup: string;
    tierKind: 'permanent_free' | 'renewing_credits' | 'trial_credits';
    noCardRequired: boolean;
    defaultModels: Array<{
        id: string;
        contextWindow: number;
        isFree?: boolean;
    }>;
    notes?: string;
    authSpec?: FreeProviderAuthSpec;
}
export declare const FREE_PROVIDER_BLUEPRINTS: readonly FreeProviderBlueprint[];
/**
 * REQ-026 (Phase 4) — High-value / free high-cost-performance channel blueprints.
 *
 * Kept in a dedicated array so the original 19-entry `FREE_PROVIDER_BLUEPRINTS`
 * (and its env-var mapping / onboarding enumeration) stays 100% backward
 * compatible. These blueprints are still fully discoverable through
 * `findFreeProviderBlueprint`, `listBlueprintsByTier`, and `buildSafePoolSummary`.
 */
export declare const CHEAP_PROVIDER_BLUEPRINTS: readonly FreeProviderBlueprint[];
/** Combined blueprint pool: the original 19 free blueprints plus the added cheap/high-value channels. */
export declare const ALL_FREE_PROVIDER_BLUEPRINTS: readonly FreeProviderBlueprint[];
export declare function findFreeProviderBlueprint(id: string): FreeProviderBlueprint | undefined;
/**
 * Return the blueprint pool ordered by value tier:
 * no-card permanent-free > renewing credits > trial / low-cost.
 *
 * @param filter optional narrowing by `tierKind`, `noCardRequired`, and/or `defaultGroup`.
 */
export declare function listBlueprintsByTier(filter?: {
    tierKind?: string;
    noCardRequired?: boolean;
    group?: string;
}): FreeProviderBlueprint[];
export interface BatchImportRow {
    providerId: string;
    blueprintId?: string;
    label?: string;
    protocol?: FreeProviderProtocol;
    baseUrl?: string;
    accountId?: string;
    apiKey?: string;
    group?: string;
    models?: string[];
}
export interface BatchImportParsedItem {
    config: ProviderConfig;
    apiKey?: string;
    group: string;
    blueprintId?: string;
}
/**
 * Parse batch import payloads (structured array or CSV/pipe lines) into ready-to-save ProviderConfigs.
 * Line format: `blueprintOrId,apiKey[,baseUrlOrAccountId[,group]]`
 */
export declare function parseBatchProviderImport(input: string | BatchImportRow[]): {
    items: BatchImportParsedItem[];
    errors: string[];
};
export interface SafePoolProviderEntry {
    id: string;
    label: string;
    group: string;
    protocol: string;
    driver: string;
    disabled: boolean;
    coolingDown: boolean;
    cooldownUntil?: string;
    modelCount: number;
    hasFreeModel: boolean;
    /** REQ-028: Whether any non-concurrent CLI channel for this provider is currently busy. */
    busy: boolean;
    busyCount: number;
}
export interface SafePoolBusyChannel {
    key: string;
    providerId?: string;
    accountKey?: string;
    holderTaskId: string;
    elapsedMs: number;
}
/** Secret-free pool summary suitable for Agent-delegated pool management. */
export declare function buildSafePoolSummary(providers: readonly ProviderConfig[], state: HubState, nowMs?: number, busyChannels?: readonly SafePoolBusyChannel[]): {
    total: number;
    enabled: number;
    coolingDown: number;
    busyCount: number;
    busyChannels: SafePoolBusyChannel[];
    groups: Record<string, string[]>;
    providers: SafePoolProviderEntry[];
};
//# sourceMappingURL=freeProviderCatalog.d.ts.map