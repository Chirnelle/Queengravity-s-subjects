/**
 * Real WorkBuddy daily check-in.
 *
 * Protocol (verified against the reference switcher's `modules/checkin.rs`):
 *   POST {billingBase}/v2/billing/meter/checkin-activity-status  (fallback: checkin-status)
 *   POST {billingBase}/v2/billing/meter/daily-checkin
 * Body `{}`; headers Bearer access token + X-User-Id (+ X-Enterprise-Id/X-Tenant-Id/X-Domain when known).
 * Success codes: `code` 0 or 200. "Already checked in" is a business success.
 *
 * The reference marks the international edition as unsupported; we still try the same
 * paths there but classify 404/405 as `unsupported` instead of an error.
 */
export type WorkbuddyCheckinRegion = 'cn' | 'intl';
export type WorkbuddyCheckinOutcome = 'checked_in_now' | 'already_checked_in' | 'auth_required' | 'unsupported' | 'retryable' | 'fatal';
export interface WorkbuddyCheckinResult {
    ok: boolean;
    outcome: WorkbuddyCheckinOutcome;
    region: WorkbuddyCheckinRegion;
    message?: string;
    code?: number;
    dailyCredit?: number;
    todayCredit?: number;
    totalCredits?: number;
    streakDays?: number;
}
export interface CheckinFetchResponse {
    status: number;
    text: () => Promise<string>;
}
export type CheckinFetch = (url: string, init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
}) => Promise<CheckinFetchResponse>;
export declare const WORKBUDDY_CHECKIN_API_PREFIX = "/v2/billing/meter";
export declare const WORKBUDDY_CHECKIN_REGION_PROFILES: Record<WorkbuddyCheckinRegion, {
    billingBase: string;
    timezone: string;
}>;
export interface WorkbuddyCheckinCredential {
    accessToken: string;
    uid?: string;
    domain?: string;
    enterpriseId?: string;
    expiresAt?: number;
}
/** Read-only credential load from the isolated profile auth file. Never logs values. */
export declare function readWorkbuddyCheckinCredential(profileDir: string): WorkbuddyCheckinCredential | null;
export declare function buildCheckinHeaders(cred: WorkbuddyCheckinCredential): Record<string, string>;
/** Status -> (if needed) daily-checkin. Already-checked-in is a success. */
export declare function performWorkbuddyCheckin(region: WorkbuddyCheckinRegion, cred: WorkbuddyCheckinCredential | null, fetchFn?: CheckinFetch, now?: number): Promise<WorkbuddyCheckinResult>;
/** Convenience: resolve the isolated profile of a virtual source and run the check-in. */
export declare function checkinWorkbuddySource(hubDir: string, sourceId: string | null | undefined, fetchFn?: CheckinFetch, nowMs?: number): Promise<WorkbuddyCheckinResult>;
export interface WorkbuddyResourcePackage {
    packageCode: string;
    cycleTotalCapacity: number;
    cycleRemainCapacity: number;
    cycleUsedCapacity: number;
    capacityUnit?: string;
}
export interface WorkbuddyResourceSummary {
    ok: boolean;
    outcome: 'ok' | 'auth_required' | 'unsupported' | 'retryable' | 'fatal';
    region: WorkbuddyCheckinRegion;
    packages: WorkbuddyResourcePackage[];
    remainingCredits: number;
    totalCredits: number;
    usedCredits: number;
    code?: number;
    message?: string;
}
/**
 * Candidate billing bases for the resource summary endpoint.
 *
 * The international edition may be served by either host: a `codebuddy.ai` login
 * must try `www.codebuddy.ai` first, everything else keeps the canonical
 * `www.workbuddy.ai` host first and falls back to `www.codebuddy.ai`.
 */
export declare function resolveResourceSummaryBases(region: WorkbuddyCheckinRegion, cred: WorkbuddyCheckinCredential): string[];
/** Fetch the real WorkBuddy per-package resource summary (no `/v2` prefix). Never logs tokens. */
export declare function fetchWorkbuddyResourceSummary(region: WorkbuddyCheckinRegion, cred: WorkbuddyCheckinCredential | null, fetchFn?: CheckinFetch, now?: number): Promise<WorkbuddyResourceSummary>;
/** Resolve the isolated profile of a virtual source and fetch its resource summary. */
export declare function fetchWorkbuddyResourceSummaryForSource(hubDir: string, sourceId: string | null | undefined, fetchFn?: CheckinFetch, nowMs?: number): Promise<WorkbuddyResourceSummary>;
//# sourceMappingURL=workbuddyCheckin.d.ts.map