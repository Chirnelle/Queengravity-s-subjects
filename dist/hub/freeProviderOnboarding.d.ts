import { type FreeProviderBlueprint, type FreeProviderProtocol } from './freeProviderCatalog';
import type { FreeProviderAuthManager } from './freeProviderAuth';
import { discoverProviderModelsForHub, type DiscoverProviderModelsResult, type ProviderDiscoveryDeps } from './providerDiscovery';
import type { HubStateStore } from './stateStore';
import type { ApiFormat, ProviderModelSpec } from './types';
export declare const FREE_PROVIDER_ENV_VARS: Readonly<Record<string, readonly string[]>>;
export declare const FREE_PROVIDER_ACCOUNT_ID_ENV_VARS: readonly string[];
export type FreeProviderKeySource = 'input' | 'env' | 'hub_config' | 'none';
export type FreeProviderOnboardingStatus = 'ready' | 'configured' | 'needs_auth' | 'needs_account_id' | 'enrolled' | 'updated' | 'verified_existing' | 'auth_started' | 'failed' | 'skipped';
export type FreeProviderOnboardAction = 'verify_and_enroll' | 'verify_existing' | 'start_oauth' | 'open_console' | 'need_account_id' | 'none';
export interface FreeProviderOnboardingInputRow {
    providerId?: string;
    blueprintId?: string;
    id?: string;
    apiKey?: string;
    api_key?: string;
    key?: string;
    token?: string;
    accountId?: string;
    account_id?: string;
    baseUrl?: string;
    base_url?: string;
    group?: string;
    models?: Array<string | {
        id?: string;
        contextWindow?: number;
        context_window?: number;
        isFree?: boolean;
        is_free?: boolean;
    }>;
    label?: string;
}
export interface ParsedFreeProviderOnboardingRow {
    blueprintId: string;
    apiKey?: string;
    accountId?: string;
    baseUrl?: string;
    group?: string;
    models?: ProviderModelSpec[];
    label?: string;
}
export interface ParseFreeProviderOnboardingInputResult {
    rows: ParsedFreeProviderOnboardingRow[];
    errors: string[];
    /** Internal only — never serialize this field. Used for redaction. */
    secrets: string[];
}
export interface EnrollFreeProviderParams {
    store: HubStateStore;
    blueprint: FreeProviderBlueprint;
    apiKey: string;
    baseUrl?: string;
    apiFormat?: ApiFormat;
    models?: ProviderModelSpec[];
    existingProviderId?: string;
    /** Target group id; `false` skips group assignment. Defaults to `free-pool`. */
    group?: string | false;
    label?: string;
}
export interface EnrollFreeProviderResult {
    ok: boolean;
    providerId: string;
    action: 'added' | 'updated' | 'none';
    grouped: boolean;
    groupId?: string;
    modelCount: number;
    errorCode?: string;
    errorMessage?: string;
}
export interface FreeProviderOnboardingPlanItem {
    providerId: string;
    blueprintId: string;
    label: string;
    configured: boolean;
    existingProviderId?: string;
    matchedBy?: 'id' | 'alias' | 'base_url';
    status: FreeProviderOnboardingStatus;
    action: FreeProviderOnboardAction;
    apiFormat: ApiFormat;
    protocol: FreeProviderProtocol;
    baseUrl: string;
    defaultGroup: string;
    tierKind: FreeProviderBlueprint['tierKind'];
    noCardRequired: boolean;
    requiresAccountId: boolean;
    hasAccountId: boolean;
    accountIdValid?: boolean;
    keyAvailable: boolean;
    keySource: FreeProviderKeySource;
    envVars: string[];
    envVarName?: string;
    authKind?: NonNullable<FreeProviderBlueprint['authSpec']>['kind'];
    consoleUrl?: string;
    steps: string[];
    disabled: boolean;
    coolingDown: boolean;
    cooldownKeys: string[];
    errorCode?: string;
    errorMessage?: string;
    warnings: string[];
}
export interface FreeProviderOnboardingReportItem extends FreeProviderOnboardingPlanItem {
    result: 'planned' | 'enrolled' | 'updated' | 'verified_existing' | 'auth_started' | 'needs_auth' | 'needs_account_id' | 'failed' | 'skipped';
    verified?: boolean;
    modelCount?: number;
    configProviderId?: string;
    grouped?: boolean;
    groupId?: string;
    enabled?: boolean;
    cooldownsCleared?: number;
    sessionId?: string;
    openUrl?: string;
    expiresAt?: number;
}
export interface FreeProviderOnboardingSummary {
    total: number;
    configured: number;
    ready: number;
    needsAuth: number;
    needsAccountId: number;
    enrolled: number;
    updated: number;
    verifiedExisting: number;
    authStarted: number;
    failed: number;
    skipped: number;
}
export interface FreeProviderOnboardingReport {
    ok: boolean;
    dryRun: boolean;
    generatedAt: string;
    summary: FreeProviderOnboardingSummary;
    items: FreeProviderOnboardingReportItem[];
    warnings: string[];
    errors: string[];
}
export interface FreeProviderAutoOnboardParams {
    providerIds?: string[];
    input?: string | FreeProviderOnboardingInputRow[];
    dryRun?: boolean;
    verify?: boolean;
    startAuth?: boolean;
    useEnv?: boolean;
    useExisting?: boolean;
    enable?: boolean;
    clearCooldowns?: boolean;
    addToGroup?: boolean | string;
    group?: string;
}
export type FreeProviderDiscoverModelsFn = (params: Parameters<typeof discoverProviderModelsForHub>[0], deps?: ProviderDiscoveryDeps) => Promise<DiscoverProviderModelsResult>;
export interface FreeProviderOnboardDeps {
    store: HubStateStore;
    env?: NodeJS.ProcessEnv;
    providerDiscoveryDeps?: ProviderDiscoveryDeps;
    freeProviderAuth?: FreeProviderAuthManager | null;
    broadcastState?: () => void;
    now?: () => number;
    /** Test seam; defaults to `discoverProviderModelsForHub`. */
    discoverModels?: FreeProviderDiscoverModelsFn;
}
/**
 * Parse `provider=API_KEY` lines, CSV/pipe rows, or JSON arrays/objects into
 * blueprint-keyed onboarding rows. Error messages never echo raw input/key text.
 */
export declare function parseFreeProviderOnboardingInput(input: string | FreeProviderOnboardingInputRow[]): ParseFreeProviderOnboardingInputResult;
/**
 * Persist a verified provider credential into Hub config and ensure group
 * membership. Shared by FreeProviderAuthManager enrollment and automated
 * onboarding so there is a single enrollment path.
 */
export declare function enrollFreeProviderConfig(params: EnrollFreeProviderParams): EnrollFreeProviderResult;
/**
 * Discover free-provider readiness from explicit input, environment variables,
 * and existing Hub configuration; when `dryRun !== true`, verify credentials
 * via model discovery and enroll/update them (plus optionally start PKCE auth).
 */
export declare function runFreeProviderAutoOnboard(params: FreeProviderAutoOnboardParams, deps: FreeProviderOnboardDeps): Promise<FreeProviderOnboardingReport>;
//# sourceMappingURL=freeProviderOnboarding.d.ts.map