import { type CredentialAdapter, type EphemeralCredential, type ProviderId, type ProviderQuota, type ProviderRegion, type QuotaCheckinDriver } from './types';
export interface TraeRegionProfile {
    accountBase: string;
    icubeBase: string;
    website: string;
    timezone: string;
    dataDirs: readonly string[];
    userAgent: string;
    packageType: string;
    userRegion: string;
    acceptLanguage: string;
}
export declare const TRAE_REGION_PROFILES: Record<ProviderRegion, TraeRegionProfile>;
export declare const TRAE_API_PATHS: {
    readonly checkinClaim: "/trae/api/v2/ug/checkin_credits/claim";
    readonly checkinStatus: "/trae/api/v2/ug/checkin_credits/status";
    readonly entitlement: "/trae/api/v2/pay/ide_user_ent_usage";
};
export declare function traeProviderId(region: ProviderRegion): ProviderId;
export declare const TRAE_TC_HEADER: readonly [116, 99, 5, 16, 0, 0];
export declare function deriveTraeTcKeys(random: Buffer, mode?: 'aes' | 'aes_private'): {
    key: Buffer;
    iv: Buffer;
};
/**
 * Decrypt a Trae `tc` storage.json envelope:
 * base64([magic 6B][random 32B][AES-128-CBC(SHA512(body) 64B || body)]).
 */
export declare function traeTcDecrypt(b64: string, mode?: 'aes' | 'aes_private'): string;
export interface TraeJwtInfo {
    uid?: string;
    expMs?: number;
}
export declare function normalizeTraeToken(raw: string): string;
export declare function traeAuthorizationHeader(raw: string): string;
export declare function parseTraeJwt(raw: string): TraeJwtInfo;
/** Deterministic byte stream: SHA256("<salt>:<seed>" || u32be(counter)) concatenated. */
export declare function traeSeededStream(seed: string, salt: string, nbytes: number): Buffer;
export declare function isTraeClientDeviceId(value: string): boolean;
export interface TraeDeviceEntry {
    deviceId: string;
    deviceIdSource: 'client' | 'derived';
    marketUserId: string;
    sessionId: string;
}
export declare function deriveTraeDeviceEntry(uid: string, clientDeviceId?: string | null): TraeDeviceEntry;
export interface TraeCredentialAdapterOptions {
    env?: NodeJS.ProcessEnv;
    /** Explicit storage.json path override per region (tests / advanced diagnostics). */
    storagePaths?: Partial<Record<ProviderRegion, string>>;
}
export interface TraeCredentialRecord {
    token: string;
    refreshToken?: string;
    userId?: string;
    expiredAtMs?: number;
    clientDeviceId?: string;
}
export declare function parseTraeCloudideJson(plain: string): TraeCredentialRecord | null;
export declare function createTraeCredentialAdapter(region: ProviderRegion, opts?: TraeCredentialAdapterOptions): CredentialAdapter;
export declare function buildTraeHeaders(cred: Pick<EphemeralCredential, 'accessToken' | 'meta'> & {
    region?: ProviderRegion;
}, opts?: {
    requestId?: string;
    traceId?: string;
    region?: ProviderRegion;
}): Record<string, string>;
export declare function parseTraeQuota(payload: Record<string, unknown>, nowMs?: number): ProviderQuota;
export declare function createTraeDriver(region: ProviderRegion): QuotaCheckinDriver;
export declare function sanitizeTraeErrorCode(code: string | undefined): string;
//# sourceMappingURL=trae.d.ts.map