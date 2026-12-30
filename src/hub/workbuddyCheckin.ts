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
  isJson: boolean;
  hasExplicitCode: boolean;
  explicitFailure: boolean;
  code: number;
  message: string;
  hasData: boolean;
  data: Record<string, unknown>;
}

function parseEnvelopeCode(raw: unknown): { hasExplicitCode: boolean; code: number } {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return { hasExplicitCode: true, code: raw };
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed)) return { hasExplicitCode: true, code: parsed };
  }
  return { hasExplicitCode: false, code: -1 };
}

function hasPositiveCheckinProof(data: Record<string, unknown>): boolean {
  if (data.today_checked_in === true || data.todayCheckedIn === true || data.checked_in === true) {
    return true;
  }
  for (const key of ['daily_credit', 'today_credit', 'streak_days'] as const) {
    const v = data[key];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return true;
  }
  return false;
}

async function post(
  fetchFn: CheckinFetch,
  region: WorkbuddyCheckinRegion,
  pathName: string,
  cred: WorkbuddyCheckinCredential,
  apiPrefix: string = WORKBUDDY_CHECKIN_API_PREFIX,
  billingBaseOverride?: string,
): Promise<Envelope> {
  const base = billingBaseOverride ?? WORKBUDDY_CHECKIN_REGION_PROFILES[region].billingBase;
  const url = `${base}${apiPrefix}/${pathName}`;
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
    let json: Record<string, unknown> | null = null;
    try {
      json = asObj(JSON.parse(text));
    } catch {
      json = null;
    }
    if (!json) {
      return {
        httpStatus: res.status,
        isJson: false,
        hasExplicitCode: false,
        explicitFailure: true,
        code: -1,
        message: 'Non-JSON response from check-in endpoint',
        hasData: false,
        data: {},
      };
    }
    const { hasExplicitCode, code } = parseEnvelopeCode(json.code);
    const parsedData = asObj(json.data);
    const data = parsedData ?? {};
    const explicitFailure =
      json.success === false ||
      json.ok === false ||
      typeof json.error === 'string' ||
      (asObj(json.error) !== null);
    const effectiveCode = hasExplicitCode
      ? code
      : !explicitFailure && res.status >= 200 && res.status < 300 && (json.success === true || hasPositiveCheckinProof(data))
        ? 0
        : -1;
    return {
      httpStatus: res.status,
      isJson: true,
      hasExplicitCode,
      explicitFailure,
      code: effectiveCode,
      message: str(json.message) ?? str(json.msg) ?? (typeof json.error === 'string' ? json.error : ''),
      hasData: parsedData !== null,
      data,
    };
  } finally {
    clearTimeout(timer);
  }
}

const isOk = (e: Envelope): boolean =>
  e.isJson && !e.explicitFailure && e.httpStatus >= 200 && e.httpStatus < 300 && (e.code === 0 || e.code === 200);
const isAuthFail = (e: Envelope): boolean =>
  e.httpStatus === 401 || e.httpStatus === 403 || e.code === 401 || e.code === 403;
const isAlreadyMsg = (m: string): boolean => /已签到|已经签到|already\s*checked\s*in/i.test(m);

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
    if (isOk(res)) {
      if (hasPositiveCheckinProof(res.data)) {
        return { ok: true, outcome: 'checked_in_now', region, ...mergedReward };
      }
      // REQ-034: Never trust an empty 200 OK without positive proof — read back status to verify.
      let verify = await post(fetchFn, region, 'checkin-activity-status', cred);
      if (!isOk(verify) && !isAuthFail(verify)) verify = await post(fetchFn, region, 'checkin-status', cred);
      if (isAuthFail(verify)) return failure(region, verify);
      if (isOk(verify)) {
        const verifiedDone = verify.data.today_checked_in ?? verify.data.todayCheckedIn;
        if (verifiedDone === true) {
          const vReward = credits(verify.data);
          for (const key of ['dailyCredit', 'todayCredit', 'totalCredits', 'streakDays'] as const) {
            if (vReward[key] !== undefined) mergedReward[key] = vReward[key];
          }
          return { ok: true, outcome: 'checked_in_now', region, ...mergedReward };
        }
      }
      return {
        ok: false,
        outcome: 'retryable',
        region,
        code: res.code,
        message: 'Check-in response could not be verified as checked in.',
      };
    }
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

// ───────────────────────────── WorkBuddy user resource summary (REQ-049) ─────────────────────────────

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

const round2 = (n: number): number => Math.round(n * 100) / 100;

function capacityNumber(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.max(0, round2(v));
  if (typeof v === 'string' && v.trim() !== '') {
    const parsed = Number(v.trim());
    if (Number.isFinite(parsed)) return Math.max(0, round2(parsed));
  }
  return 0;
}

function emptyResourceSummary(
  region: WorkbuddyCheckinRegion,
  outcome: WorkbuddyResourceSummary['outcome'],
  message: string,
  code?: number,
): WorkbuddyResourceSummary {
  return {
    ok: false,
    outcome,
    region,
    packages: [],
    remainingCredits: 0,
    totalCredits: 0,
    usedCredits: 0,
    ...(code !== undefined ? { code } : {}),
    message,
  };
}

/**
 * Candidate billing bases for the resource summary endpoint.
 *
 * The international edition may be served by either host: a `codebuddy.ai` login
 * must try `www.codebuddy.ai` first, everything else keeps the canonical
 * `www.workbuddy.ai` host first and falls back to `www.codebuddy.ai`.
 */
export function resolveResourceSummaryBases(
  region: WorkbuddyCheckinRegion,
  cred: WorkbuddyCheckinCredential,
): string[] {
  if (region !== 'intl') return [WORKBUDDY_CHECKIN_REGION_PROFILES[region].billingBase];
  const dom = (cred.domain || '').trim().toLowerCase();
  if (dom.includes('codebuddy.ai')) return ['https://www.codebuddy.ai', 'https://www.workbuddy.ai'];
  return [WORKBUDDY_CHECKIN_REGION_PROFILES.intl.billingBase, 'https://www.codebuddy.ai'];
}

/** Fetch the real WorkBuddy per-package resource summary (no `/v2` prefix). Never logs tokens. */
export async function fetchWorkbuddyResourceSummary(
  region: WorkbuddyCheckinRegion,
  cred: WorkbuddyCheckinCredential | null,
  fetchFn: CheckinFetch = (url, init) => fetch(url, init) as unknown as Promise<CheckinFetchResponse>,
  now: number = Date.now(),
): Promise<WorkbuddyResourceSummary> {
  if (!cred || (Number.isFinite(cred.expiresAt) && cred.expiresAt! <= now)) {
    return emptyResourceSummary(region, 'auth_required', 'WorkBuddy login required.');
  }
  const bases = resolveResourceSummaryBases(region, cred);
  let env: Envelope | null = null;
  let fallbackVerdict: Envelope | null = null;
  let succeeded = false;
  for (const base of bases) {
    let attempt: Envelope;
    try {
      attempt = await post(fetchFn, region, 'get-user-resource-summary', cred, '/billing/meter', base);
    } catch {
      // Generic message: never echo request headers/URLs that may carry credentials.
      env = { httpStatus: 0, isJson: false, hasExplicitCode: false, explicitFailure: true, code: -1, message: '', hasData: false, data: {} };
      continue;
    }
    env = attempt;
    if (isOk(attempt) && attempt.hasExplicitCode && attempt.hasData) {
      succeeded = true;
      break;
    }
    // A token issued for one host can be rejected (401) by the sibling host — keep trying the others.
    if (!fallbackVerdict && (isAuthFail(attempt) || attempt.httpStatus === 404 || attempt.httpStatus === 405)) {
      fallbackVerdict = attempt;
    }
  }
  if (!env) {
    return emptyResourceSummary(region, 'retryable', 'WorkBuddy resource summary request failed; please retry.');
  }
  if (!succeeded) {
    // Report the last response, unless the last host was merely unreachable and an earlier host
    // returned a definitive auth/unsupported verdict.
    if (env.httpStatus === 0 && fallbackVerdict && fallbackVerdict !== env) env = fallbackVerdict;
  }
  if (isAuthFail(env)) {
    return emptyResourceSummary(region, 'auth_required', 'WorkBuddy login required.', env.hasExplicitCode ? env.code : undefined);
  }
  if (env.httpStatus === 404 || env.httpStatus === 405) {
    return emptyResourceSummary(region, 'unsupported', 'Resource summary is not supported by this edition.', env.hasExplicitCode ? env.code : undefined);
  }
  if (env.httpStatus === 429 || env.httpStatus >= 500 || env.httpStatus === 0) {
    return emptyResourceSummary(region, 'retryable', 'WorkBuddy resource summary request failed; please retry.', env.hasExplicitCode ? env.code : undefined);
  }
  if (!isOk(env) || !env.hasExplicitCode || !env.hasData) {
    return emptyResourceSummary(region, 'fatal', 'Invalid WorkBuddy resource summary response.', env.hasExplicitCode ? env.code : undefined);
  }

  const rawPackages = Array.isArray(env.data.Packages)
    ? env.data.Packages
    : Array.isArray(env.data.packages)
      ? env.data.packages
      : [];
  const packages: WorkbuddyResourcePackage[] = [];
  for (const item of rawPackages) {
    const obj = asObj(item);
    if (!obj) continue;
    const packageCode = str(obj.PackageCode) ?? str(obj.packageCode) ?? str(obj.Id) ?? str(obj.id);
    if (!packageCode) continue;
    const capacityUnit = str(obj.CapacityUnit) ?? str(obj.capacityUnit);
    packages.push({
      packageCode,
      cycleTotalCapacity: capacityNumber(obj.CycleTotalCapacity ?? obj.cycleTotalCapacity),
      cycleRemainCapacity: capacityNumber(obj.CycleRemainCapacity ?? obj.cycleRemainCapacity),
      cycleUsedCapacity: capacityNumber(obj.CycleUsedCapacity ?? obj.cycleUsedCapacity),
      ...(capacityUnit ? { capacityUnit } : {}),
    });
  }
  const sum = (pick: (p: WorkbuddyResourcePackage) => number): number =>
    round2(packages.reduce((acc, p) => acc + pick(p), 0));
  return {
    ok: true,
    outcome: 'ok',
    region,
    packages,
    remainingCredits: sum((p) => p.cycleRemainCapacity),
    totalCredits: sum((p) => p.cycleTotalCapacity),
    usedCredits: sum((p) => p.cycleUsedCapacity),
    code: env.code,
  };
}

/** Resolve the isolated profile of a virtual source and fetch its resource summary. */
export async function fetchWorkbuddyResourceSummaryForSource(
  hubDir: string,
  sourceId: string | null | undefined,
  fetchFn?: CheckinFetch,
  nowMs: number = Date.now(),
): Promise<WorkbuddyResourceSummary> {
  const canonical = normalizeWorkbuddySourceId(sourceId) ?? 'workbuddy-cn';
  const region: WorkbuddyCheckinRegion = editionForSourceId(canonical);
  const cred = readWorkbuddyCheckinCredential(getWorkbuddyProfileDir(hubDir, canonical));
  return fetchWorkbuddyResourceSummary(region, cred, fetchFn, nowMs);
}
