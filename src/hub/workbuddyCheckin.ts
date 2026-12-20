import * as fs from 'node:fs';
import {
  editionForSourceId,
  getWorkbuddyProfileAuthPath,
  getWorkbuddyProfileDir,
  normalizeWorkbuddySourceId,
} from './workbuddyProfiles';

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

export type WorkbuddyCheckinOutcome =
  | 'checked_in_now'
  | 'already_checked_in'
  | 'auth_required'
  | 'unsupported'
  | 'retryable'
  | 'fatal';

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
export type CheckinFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<CheckinFetchResponse>;

export const WORKBUDDY_CHECKIN_API_PREFIX = '/v2/billing/meter';
export const WORKBUDDY_CHECKIN_REGION_PROFILES: Record<WorkbuddyCheckinRegion, { billingBase: string; timezone: string }> = {
  cn: { billingBase: 'https://www.codebuddy.cn', timezone: 'Asia/Shanghai' },
  intl: { billingBase: 'https://www.workbuddy.ai', timezone: 'UTC' },
};

const REQUEST_TIMEOUT_MS = 15_000;

export interface WorkbuddyCheckinCredential {
  accessToken: string;
  uid?: string;
  domain?: string;
  enterpriseId?: string;
  expiresAt?: number;
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** Read-only credential load from the isolated profile auth file. Never logs values. */
export function readWorkbuddyCheckinCredential(profileDir: string): WorkbuddyCheckinCredential | null {
  let parsed: Record<string, unknown> | null;
  try {
    parsed = asObj(JSON.parse(fs.readFileSync(getWorkbuddyProfileAuthPath(profileDir), 'utf8')));
  } catch {
    return null;
  }
  const auth = asObj(parsed?.auth);
  const account = asObj(parsed?.account);
  const accessToken = str(auth?.accessToken) ?? str(auth?.access_token);
  if (!accessToken) return null;
  const sso = asObj(account?.sso);
  const exp = Number(auth?.expiresAt);
  return {
    accessToken,
    uid: str(account?.uid),
    domain: str(auth?.domain),
    enterpriseId: str(account?.enterpriseId) ?? str(sso?.enterpriseId),
    ...(Number.isFinite(exp) && exp > 0 ? { expiresAt: exp < 1e12 ? exp * 1000 : exp } : {}),
  };
}

export function buildCheckinHeaders(cred: WorkbuddyCheckinCredential): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${cred.accessToken}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  if (cred.uid) headers['X-User-Id'] = cred.uid;
  if (cred.enterpriseId) {
    headers['X-Enterprise-Id'] = cred.enterpriseId;
    headers['X-Tenant-Id'] = cred.enterpriseId;
  }
  if (cred.domain) headers['X-Domain'] = cred.domain;
  return headers;
}

interface Envelope {
  httpStatus: number;
  code: number;
  message: string;
  data: Record<string, unknown>;
}

async function post(
  fetchFn: CheckinFetch,
  region: WorkbuddyCheckinRegion,
  pathName: string,
  cred: WorkbuddyCheckinCredential,
): Promise<Envelope> {
  const url = `${WORKBUDDY_CHECKIN_REGION_PROFILES[region].billingBase}${WORKBUDDY_CHECKIN_API_PREFIX}/${pathName}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: buildCheckinHeaders(cred),
      body: '{}',
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = asObj(JSON.parse(text)) ?? {};
    } catch {
      /* non-JSON body */
    }
    const code = Number(json.code);
    return {
      httpStatus: res.status,
      code: Number.isFinite(code) ? code : res.status >= 200 && res.status < 300 ? 0 : -1,
      message: str(json.message) ?? str(json.msg) ?? '',
      data: asObj(json.data) ?? {},
    };
  } finally {
    clearTimeout(timer);
  }
}

const isOk = (e: Envelope): boolean => e.httpStatus >= 200 && e.httpStatus < 300 && (e.code === 0 || e.code === 200);
const isAuthFail = (e: Envelope): boolean =>
  e.httpStatus === 401 || e.httpStatus === 403 || e.code === 401 || e.code === 403;
const isAlreadyMsg = (m: string): boolean => /已签到|已经签到|repeat|already/i.test(m);

function credits(data: Record<string, unknown>): Pick<WorkbuddyCheckinResult, 'dailyCredit' | 'todayCredit' | 'totalCredits' | 'streakDays'> {
  const n = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  return {
    dailyCredit: n(data.daily_credit),
    todayCredit: n(data.today_credit),
    totalCredits: n(data.total_credits),
    streakDays: n(data.streak_days),
  };
}

function failure(region: WorkbuddyCheckinRegion, e: Envelope): WorkbuddyCheckinResult {
  if (isAuthFail(e)) {
    return { ok: false, outcome: 'auth_required', region, code: e.code, message: 'WorkBuddy login expired; please sign in again.' };
  }
  if (e.httpStatus === 404 || e.httpStatus === 405) {
    return { ok: false, outcome: 'unsupported', region, code: e.code, message: 'Check-in is not supported by this edition.' };
  }
  const retryable = e.httpStatus === 429 || e.httpStatus >= 500 || e.httpStatus === 0;
  return {
    ok: false,
    outcome: retryable ? 'retryable' : 'fatal',
    region,
    code: e.code,
    message: e.message ? `${e.message} (code=${e.code})` : `HTTP ${e.httpStatus} (code=${e.code})`,
  };
}

/** Status -> (if needed) daily-checkin. Already-checked-in is a success. */
export async function performWorkbuddyCheckin(
  region: WorkbuddyCheckinRegion,
  cred: WorkbuddyCheckinCredential | null,
  fetchFn: CheckinFetch = (url, init) => fetch(url, init) as unknown as Promise<CheckinFetchResponse>,
  now: number = Date.now(),
): Promise<WorkbuddyCheckinResult> {
  if (!cred) return { ok: false, outcome: 'auth_required', region, message: 'No WorkBuddy login found for this edition.' };
  if (cred.expiresAt && cred.expiresAt <= now) {
    return { ok: false, outcome: 'auth_required', region, message: 'WorkBuddy access token expired; reopen WorkBuddy to refresh.' };
  }
  try {
    let status = await post(fetchFn, region, 'checkin-activity-status', cred);
    if (!isOk(status) && !isAuthFail(status)) status = await post(fetchFn, region, 'checkin-status', cred);
    if (isAuthFail(status)) return failure(region, status);
    let reward: ReturnType<typeof credits> = {};
    if (isOk(status)) {
      reward = credits(status.data);
      const done = status.data.today_checked_in ?? status.data.todayCheckedIn;
      if (done === true) {
        return { ok: true, outcome: 'already_checked_in', region, ...reward };
      }
    }
    const res = await post(fetchFn, region, 'daily-checkin', cred);
    const resReward = credits(res.data);
    const mergedReward: ReturnType<typeof credits> = { ...reward };
    for (const key of ['dailyCredit', 'todayCredit', 'totalCredits', 'streakDays'] as const) {
      if (resReward[key] !== undefined) mergedReward[key] = resReward[key];
    }
    if (isOk(res)) return { ok: true, outcome: 'checked_in_now', region, ...mergedReward };
    if (isAlreadyMsg(res.message)) return { ok: true, outcome: 'already_checked_in', region, message: res.message, ...mergedReward };
    return failure(region, res);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Check-in request failed.';
    return { ok: false, outcome: 'retryable', region, message };
  }
}

/** Convenience: resolve the isolated profile of a virtual source and run the check-in. */
export async function checkinWorkbuddySource(
  hubDir: string,
  sourceId: string | null | undefined,
  fetchFn?: CheckinFetch,
  nowMs: number = Date.now(),
): Promise<WorkbuddyCheckinResult> {
  const canonical = normalizeWorkbuddySourceId(sourceId) ?? 'workbuddy-cn';
  const region: WorkbuddyCheckinRegion = editionForSourceId(canonical);
  const profileDir = getWorkbuddyProfileDir(hubDir, canonical);
  return performWorkbuddyCheckin(region, readWorkbuddyCheckinCredential(profileDir), fetchFn, nowMs);
}
