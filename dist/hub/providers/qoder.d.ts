import { type CredentialAdapter, type ProviderCheckinResult, type ProviderId, type ProviderQuota, type ProviderRegion, type QuotaCheckinDriver } from './types';
/**
 * Qoder (CN / Global) quota + daily check-in driver.
 *
 * Facts extracted read-only from the reference switcher (`modules/qoder` in
 * NextAgentX/qoder-trae-workbuddy-switch):
 * - Region-isolated endpoints (never cross-region fallback):
 *     CN:     openapi https://openapi.qoder.com.cn | website https://qoder.com.cn
 *     Global: openapi https://openapi.qoder.sh    | website https://qoder.com
 * - Current check-in lives on the campaign platform:
 *     GET  {openapi}/sash/api/v1/me/campaigns
 *     POST {openapi}/sash/api/v1/me/campaigns/{id}/claim  (body `{}`)
 *   Legacy fallback (usually CN DISABLED / Global 404):
 *     GET  {openapi}/sash/api/v1/me/daily-check-in/status
 *     POST {openapi}/sash/api/v1/me/daily-check-in/claim
 * - Quota: GET {openapi}/api/v2/quota/usage (+ best-effort GET /api/v2/user/plan).
 * - Credential sources (read-only, memory-only decryption):
 *     1) Desktop: %APPDATA%/<desktopAppDir>/auth.v1.dat (Chromium v10 AES-256-GCM;
 *        key = DPAPI(Local State os_crypt.encrypted_key after `DPAPI` prefix)).
 *     2) CLI: <HOME>/<cliHomeDir>/.auth/user (plain JSON or AES-128-CBC with
 *        key = iv = machine_id[:16] from sibling `.auth/machine_id`).
 * - Device-targeted campaigns require the official client's native identity bridge
 *   (`runtime-info.exe prod --account-stdin`). When unavailable, all `cosy-machine*`
 *   headers are omitted (never fake them).
 *
 * Compliance: read-only local client access; no mutation of third-party configs/DBs,
 * no machine-id modification, no captcha/risk-control bypass, no concurrent scanning.
 */
export declare const QODER_DESKTOP_CLIENT_TYPE = "10";
export declare const QODER_DESKTOP_VERSION = "0.4.3";
export declare const QODER_MACHINE_OS = "x86_64_win32";
export declare const QODER_MACHINE_HOSTNAME = "DESKTOP-QODER";
export declare const QODER_DAILY_TIMEZONE = "Asia/Shanghai";
export interface QoderRegionProfile {
    openapiBase: string;
    website: string;
    domain: string;
    apiUserAgent: string;
    cliHomeDir: string;
    desktopAppDir: string;
    /** Candidate `%APPDATA%` dirs, first existing wins. Defaults to `[desktopAppDir]`. */
    desktopAppDirs?: readonly string[];
    launcherNames: readonly string[];
    timezone: string;
}
export declare const QODER_REGION_PROFILES: Record<ProviderRegion, QoderRegionProfile>;
export declare const QODER_API_PATHS: {
    readonly quotaUsage: "/api/v2/quota/usage";
    readonly userPlan: "/api/v2/user/plan";
    readonly campaigns: "/sash/api/v1/me/campaigns";
    readonly campaignClaimTemplate: "/sash/api/v1/me/campaigns/{id}/claim";
    readonly checkinStatus: "/sash/api/v1/me/daily-check-in/status";
    readonly checkinClaim: "/sash/api/v1/me/daily-check-in/claim";
};
export declare function qoderProviderId(region: ProviderRegion): ProviderId;
export declare class QoderProviderError extends Error {
    readonly code: string;
    constructor(code: string, message?: string);
}
export interface QoderPathOverrides {
    desktopAuthFile?: string;
    desktopLocalStateFile?: string;
    cliAuthFile?: string;
    cliMachineIdFile?: string;
}
export interface QoderCredentialAdapterOptions {
    env?: NodeJS.ProcessEnv;
    /** Injectable DPAPI unprotect for tests (encrypted key bytes after `DPAPI` prefix -> 32B AES key). */
    dpapiUnprotect?: (encrypted: Buffer) => Promise<Buffer | null> | Buffer | null;
    pathOverrides?: Partial<Record<ProviderRegion, QoderPathOverrides>>;
    /** Optional hook fired after an async desktop credential read resolves with an account. */
    onDesktopCredentialResolved?: () => void;
}
export interface QoderAccountRecord {
    uid: string;
    accessToken?: string;
    refreshToken?: string;
    personalToken?: string;
    expiresAt?: number;
}
export declare function parseQoderAccountRecord(raw: unknown): QoderAccountRecord | null;
/** Decrypt Qt/Electron Chromium `v10` AES-256-GCM blob. Returns UTF-8 plaintext or null. */
export declare function decryptQoderDesktopAuth(blob: Uint8Array, key: Uint8Array): string | null;
/** Decrypt Qoder CLI credential blob (base64 AES-128-CBC, key = iv = machine_id[:16]). */
export declare function decryptQoderCliBlob(blob: Uint8Array | string, machineId: string): string | null;
export declare function createQoderCredentialAdapter(region: ProviderRegion, opts?: QoderCredentialAdapterOptions): CredentialAdapter;
export declare function deriveQoderId(uid: string, salt: string): string;
export declare function buildQoderOpenApiHeaders(region: ProviderRegion, uid: string, accessToken: string, nowMs?: number): Record<string, string>;
export declare function buildQoderDesktopHeaders(region: ProviderRegion, uid: string, accessToken: string, identity: QoderNativeIdentity | null, nowMs?: number, desktopVersion?: string): Record<string, string>;
export interface QoderNativeIdentity {
    machineToken: string;
    machineType: string;
    machineCode: string;
}
export declare function parseQoderNativeIdentity(payload: unknown): QoderNativeIdentity | null;
/** Parse Qoder launcher `state.ini` (UTF-8 / UTF-8-BOM / UTF-16LE / UTF-16BE), key `installDir` case-insensitive. */
export declare function parseQoderStateIni(input: Uint8Array | string): string | null;
export declare function clearQoderNativeIdentityCache(): void;
export declare function qoderNativeIdentityDisabled(env?: NodeJS.ProcessEnv): boolean;
export interface QoderNativeResolveOptions {
    env?: NodeJS.ProcessEnv;
    force?: boolean;
    disabled?: boolean;
    timeoutMs?: number;
    now?: () => number;
}
export declare function resolveQoderNativeIdentity(region: ProviderRegion, uid: string, opts?: QoderNativeResolveOptions): Promise<QoderNativeIdentity | null>;
export interface QoderCampaignItem {
    campaignId: string;
    campaignKey: string;
    title: string;
    description: string;
    detailUrl: string;
    buttonText: string;
    actionType: string;
    claimStatus: string;
    benefitKind: string;
    benefitAmount: number;
    requiredAchievementKey: string;
    achievementCompleted: boolean;
    unavailableReason: string;
    startAt: number;
    endAt: number;
}
export type QoderCampaignClass = 'already' | 'claimable' | 'pending' | 'locked' | 'view';
export interface QoderCampaignsPayload {
    showCampaign: boolean;
    claimable: boolean;
    campaignUrl: string;
    items: QoderCampaignItem[];
}
export declare function parseQoderCampaigns(payload: unknown): QoderCampaignsPayload;
export declare function qoderCampaignIsActiveAt(item: QoderCampaignItem, nowSec: number): boolean;
export declare function isQoderCreditKind(item: QoderCampaignItem): boolean;
export declare function isQoderDailyCheckinAt(item: QoderCampaignItem, nowSec: number): boolean;
export declare function classifyQoderCampaignAt(item: QoderCampaignItem, nowSec: number): QoderCampaignClass;
export declare function classifyQoderCampaign(item: QoderCampaignItem, nowMs?: number): QoderCampaignClass;
export declare function parseQoderQuota(payload: unknown, nowMs?: number): ProviderQuota;
export declare function interpretQoderCampaignClaim(payload: unknown, region: ProviderRegion, fallbackAmount?: number): ProviderCheckinResult;
export declare function interpretQoderLegacyClaim(payload: unknown, region: ProviderRegion): ProviderCheckinResult;
export interface QoderDriverOptions {
    env?: NodeJS.ProcessEnv;
    now?: () => number;
    /** Optional injected native identity resolver (tests). Return null to omit cosy-machine* headers. */
    resolveNativeIdentity?: (region: ProviderRegion, uid: string) => Promise<QoderNativeIdentity | null> | QoderNativeIdentity | null;
    disableNativeIdentity?: boolean;
    /** Best-effort /api/v2/user/plan lookup in fetchQuota (default true). */
    fetchPlan?: boolean;
}
export declare function createQoderDriver(region: ProviderRegion, opts?: QoderDriverOptions): QuotaCheckinDriver;
//# sourceMappingURL=qoder.d.ts.map