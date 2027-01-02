/**
 * Unified Provider Availability Ledger & Failure Diagnostics.
 *
 * Tracks temporary provider unavailability (not logged in, membership required,
 * no credits, periodic quota exhausted, rate limited, transient failure)
 * separately from manual `disabledProviders`, so faulty providers are hidden
 * from Agent selection immediately yet always auto-recover when the condition
 * clears or expires.
 */
import type {
  HubState,
  ProviderAvailabilityRecord,
  ProviderUnavailableReason,
  TaskSnapshot,
} from './types';

export type { ProviderAvailabilityRecord, ProviderUnavailableReason };

/** Escalating cooldowns for transient failures: 5m -> 15m -> 30m -> 60m. */
export const TRANSIENT_BACKOFF_SEC = [5 * 60, 15 * 60, 30 * 60, 60 * 60] as const;
/** Short retry grace (15s) for providers that recently succeeded in another/current session. */
export const RECENTLY_HEALTHY_RETRY_SEC = 15;
export const RECENTLY_HEALTHY_WINDOW_MS = 30 * 60 * 1000;
export const RECENTLY_HEALTHY_GRACE_ATTEMPTS = 2;
export const DEFAULT_RATE_LIMIT_SEC = 10 * 60;
export const DEFAULT_DAILY_QUOTA_SEC = 24 * 60 * 60;
export const DEFAULT_WEEKLY_QUOTA_SEC = 7 * 24 * 60 * 60;
export const PASSIVE_PROBE_INTERVAL_SEC = 30 * 60;
/** Long cooldown (6h) for models that were delisted or are no longer offered for free. */
export const MODEL_UNAVAILABLE_COOLDOWN_SEC = 6 * 60 * 60;

export interface ClassifiedProviderFailure {
  reason: ProviderUnavailableReason;
  recoverAfterSec: number | null;
  detail: string;
  actionHint: string;
  errorCode?: string;
  /**
   * `false` means the failure is model-scoped only (e.g. WorkBuddy per-model
   * free limit) and MUST NOT mark the whole provider unavailable.
   */
  unavailable?: boolean;
  scope?: 'provider' | 'model';
}

export interface PreflightAvailabilityResult {
  unavailable: boolean;
  reason?: ProviderUnavailableReason;
  detail?: string;
  actionHint?: string;
  recoverAt?: string | null;
}

const MEMBERSHIP_RE =
  /\b(pro|vip|plus|paid|premium|subscriber|membership)\b[^\n]{0,40}\b(only|required|needed|plan|subscription|exclusive|member)\b|\bmembership[_\s-]?required\b|仅限会员|需要会员|开通会员|订阅会员|会员专享/i;

const NOT_LOGGED_IN_RE =
  /\b(not[_\s-]?logged[_\s-]?in|unauthenticated|unauthorized|invalid[_\s-]?api[_\s-]?key|missing[_\s-]?api[_\s-]?key|auth[_\s-]?expired|disconnected|please[_\s-]?log\s*in|login[_\s-]?required|session[_\s-]?expired|401)\b|未登录|请先登录|登录已过期|凭据无效|账号未连接/i;

const NO_CREDITS_RE =
  /\b(insufficient[_\s-]?(?:balance|credits?|funds?)|no[_\s-]?resource[_\s-]?package|out[_\s-]?of[_\s-]?credits?|no[_\s-]?credits?|payment[_\s-]?required|credit[_\s-]?balance|402)\b|\[1113\]|余额不足|无可用资源包|积分不足|欠费|资源包已用完/i;

const QUOTA_EXHAUSTED_RE =
  /\b(quota[_\s-]?exhausted|exceeded[^\n]{0,30}quota|usage[_\s-]?limit|daily[_\s-]?limit|weekly[_\s-]?limit|monthly[_\s-]?limit|resource[_\s-]?exhausted|quota[_\s-]?limit)\b|额度已用尽|额度不足|配额耗尽|配额已满|每日[^\n]{0,20}额度/i;

const RATE_LIMIT_RE =
  /\b(429|rate[_\s-]?limit(?:ed)?|too[_\s-]?many[_\s-]?requests|throttl(?:ed|ing)?)\b|限流|请求过于频繁|频率超限|使用量已超出频率限制|超出频率限制|频率限制/i;

/**
 * WorkBuddy (credits-based, multi-model) per-model free limit phrases where
 * switching to another (credit) model is still possible. Such failures are
 * model-scoped and MUST NOT blacklist the whole provider.
 */
const MODEL_SWITCH_HINT_RE = /切换其他模型|切换模型|更换模型|其他模型/i;

const WORKBUDDY_PER_MODEL_LIMIT_RE =
  /切换其他模型|使用量已超出频率限制|超出频率限制|频率限制|每日[^\n]{0,20}额度|daily[_\s-]?limit|usage[_\s-]?limit/i;

function isWorkBuddyProvider(providerId: string): boolean {
  return normalizeProviderKey(providerId).startsWith('workbuddy');
}

/**
 * True when the failure is a per-model free-tier limit on a WorkBuddy-style
 * credits provider, so other models (e.g. DeepSeek) remain usable.
 */
export function isPerModelSwitchableLimit(providerId: string, hay: string, kind?: string): boolean {
  if (!isWorkBuddyProvider(providerId)) return false;
  const k = String(kind || '').toLowerCase();
  if (k === 'model_rate_limited' || k === 'model_quota_exhausted' || k === 'model_daily_limit') return true;
  const text = String(hay || '');
  if (MODEL_SWITCH_HINT_RE.test(text)) return true;
  return WORKBUDDY_PER_MODEL_LIMIT_RE.test(text);
}

const BUSY_OCCUPANCY_RE =
  /\b(channel[_\s-]?busy|already[_\s-]?(?:running|in[_\s-]?use|occupied)|profile[_\s-]?lock|concurrent[_\s-]?(?:limit|conflict|busy)|resource[_\s-]?busy|single[_\s-]?flight)\b|正在运行|已被占用|被占用/i;

const WEEKLY_HINT_RE = /\b(week|weekly|7\s*days?)\b|本周|周额度|每周/i;

const HTTP_404_RE = /\bhttp[\s:/]*404\b|\bstatus[\s:=]*404\b/i;

const MODEL_DELISTED_STRONG_RE =
  /unavailable for free|paid version is available|no endpoints found|model[\s_-]*not[\s_-]*found|models\/[^\s]+\s+(?:is|was)\s+not\s+found/i;

const MODEL_DELISTED_GENERIC_RE =
  /not\s+found|retired|removed|deprecated|discontinued|does not exist|gone|no longer available/i;

/**
 * Classify HTTP 404 / delisted-free-model failures. Requires either an explicit
 * delisted/no-longer-free phrase or a 404 (or generic not-found phrase) that is
 * clearly about a model, so generic endpoint 404s stay transient.
 */
function isDelistedModelError(hay: string, status: number | undefined): boolean {
  if (MODEL_DELISTED_STRONG_RE.test(hay)) return true;
  const has404 = status === 404 || HTTP_404_RE.test(hay);
  return /model/i.test(hay) && (has404 || MODEL_DELISTED_GENERIC_RE.test(hay));
}

export function isBusyOccupancyError(error: unknown, fallbackKind?: string): boolean {
  const kind = String(fallbackKind || '').toLowerCase();
  if (kind === 'busy' || kind === 'channel_busy' || kind === 'occupied') return true;
  const errObj = (error && typeof error === 'object' ? error : {}) as Record<string, unknown>;
  const code = typeof errObj.code === 'string' ? errObj.code : '';
  const msg = typeof error === 'string' ? error : typeof errObj.message === 'string' ? errObj.message : String(error ?? '');
  return BUSY_OCCUPANCY_RE.test(`${code} ${msg}`);
}

export function isExclusiveProvider(providerId: string, driver?: string): boolean {
  if (driver === 'cli_subagent' || driver === 'ide') return true;
  const key = normalizeProviderKey(providerId);
  return (
    key.startsWith('workbuddy') ||
    key.startsWith('qoder-') ||
    key.startsWith('trae-') ||
    key === 'trae_local'
  );
}

export function isProviderBusyInTasks(providerId: string, tasks: TaskSnapshot[] | undefined): boolean {
  if (!Array.isArray(tasks) || tasks.length === 0) return false;
  const key = normalizeProviderKey(providerId);
  if (!key) return false;
  return tasks.some((t) => {
    if (!t || (t.status !== 'running' && t.status !== 'queued')) return false;
    return normalizeProviderKey(t.provider || '') === key;
  });
}

export function wasProviderRecentlyHealthy(
  providerId: string,
  tasks: TaskSnapshot[] | undefined,
  nowMs = Date.now(),
  windowMs = RECENTLY_HEALTHY_WINDOW_MS,
): boolean {
  if (!Array.isArray(tasks) || tasks.length === 0) return false;
  const key = normalizeProviderKey(providerId);
  if (!key) return false;
  return tasks.some((t) => {
    if (!t || t.status !== 'completed') return false;
    if (normalizeProviderKey(t.provider || '') !== key) return false;
    const ts = Date.parse(String(t.endedAt || t.updatedAt || t.startedAt || ''));
    return Number.isFinite(ts) && nowMs - ts <= windowMs && ts <= nowMs + 60_000;
  });
}

function sanitizeDetail(raw: string): string {
  const cleaned = String(raw || '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\b(?:sk|ghp|AIza)[A-Za-z0-9_-]{12,}\b/g, '[redacted-key]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{10,}/gi, 'Bearer [redacted]')
    .replace(/[A-Za-z]:\x5cUsers\x5c[^\x5c\s]+/g, '<user-home>')
    .replace(/\/(?:Users|home)\/[^/\s]+/g, '<user-home>')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 220 ? `${cleaned.slice(0, 219)}…` : cleaned;
}

export function reasonLabelZh(reason: ProviderUnavailableReason): string {
  switch (reason) {
    case 'not_logged_in':
      return '未登录';
    case 'membership_required':
      return '需会员权限';
    case 'no_credits':
      return '积分/余额不足';
    case 'quota_exhausted':
      return '等待额度刷新';
    case 'rate_limited':
      return '触发限流';
    case 'model_unavailable':
      return '模型已下架/不再免费';
    case 'transient_failure':
      return '调用失败暂避';
  }
}

export function defaultActionHint(reason: ProviderUnavailableReason): string {
  switch (reason) {
    case 'not_logged_in':
      return '请先登录该供应商账号或配置有效密钥，完成后将自动恢复。';
    case 'membership_required':
      return '该 CLI/渠道仅限会员使用，已暂停调用；开通或变更权限后可点击立即重检。';
    case 'no_credits':
      return '积分或余额不足，请补充积分/资源包，检测到恢复后将自动归队。';
    case 'quota_exhausted':
      return '周期额度已用尽，到达刷新时间后将自动恢复。';
    case 'rate_limited':
      return '触发上游限流，冷却期满后将自动恢复。';
    case 'model_unavailable':
      return '该免费模型已下架或不再免费，请更换其他可用模型或从免费池中移除该失效模型。';
    case 'transient_failure':
      return '近期调用失败，已进入短期退避冷却，到期自动探测恢复。';
  }
}

export function classifyProviderFailure(
  error: unknown,
  opts?: {
    providerId?: string;
    fallbackKind?: string;
    priorFailureCount?: number;
    retryAfterSec?: number;
    recentlyHealthy?: boolean;
  },
): ClassifiedProviderFailure {
  const errObj = (error && typeof error === 'object' ? error : {}) as Record<string, unknown>;
  const rawMessage =
    typeof error === 'string'
      ? error
      : typeof errObj.message === 'string'
        ? errObj.message
        : String(error ?? '');
  const status = typeof errObj.status === 'number' ? errObj.status : typeof errObj.httpStatus === 'number' ? errObj.httpStatus : undefined;
  const code = typeof errObj.code === 'string' ? errObj.code : undefined;
  const retryAfterSec =
    typeof opts?.retryAfterSec === 'number' && opts.retryAfterSec > 0
      ? opts.retryAfterSec
      : typeof errObj.retryAfterSec === 'number' && errObj.retryAfterSec > 0
        ? errObj.retryAfterSec
        : undefined;
  const kind = String(opts?.fallbackKind || '').toLowerCase();
  const hay = `${code ?? ''} ${rawMessage}`;
  const detail = sanitizeDetail(rawMessage || code || kind || 'Provider request failed');

  if (MEMBERSHIP_RE.test(hay)) {
    return {
      reason: 'membership_required',
      recoverAfterSec: null,
      detail,
      actionHint: defaultActionHint('membership_required'),
      errorCode: code || 'MEMBERSHIP_REQUIRED',
    };
  }

  if (status === 401 || kind === 'auth' || NOT_LOGGED_IN_RE.test(hay)) {
    return {
      reason: 'not_logged_in',
      recoverAfterSec: null,
      detail,
      actionHint: defaultActionHint('not_logged_in'),
      errorCode: code || (status === 401 ? 'HTTP_401' : 'NOT_LOGGED_IN'),
    };
  }

  if (status === 402 || NO_CREDITS_RE.test(hay)) {
    return {
      reason: 'no_credits',
      recoverAfterSec: null,
      detail,
      actionHint: defaultActionHint('no_credits'),
      errorCode: code || (status === 402 ? 'HTTP_402' : 'NO_CREDITS'),
    };
  }

  if (opts?.providerId && isPerModelSwitchableLimit(opts.providerId, hay, kind)) {
    return {
      reason: 'rate_limited',
      recoverAfterSec: retryAfterSec ?? DEFAULT_RATE_LIMIT_SEC,
      detail,
      actionHint: '该免费模型已达每日限流，已自动切换至积分模型（如 DeepSeek），无需禁用整个供应商。',
      errorCode: code || 'MODEL_RATE_LIMITED',
      unavailable: false,
      scope: 'model',
    };
  }

  if (kind === 'quota_exhausted' || QUOTA_EXHAUSTED_RE.test(hay)) {
    const sec = retryAfterSec ?? (WEEKLY_HINT_RE.test(hay) ? DEFAULT_WEEKLY_QUOTA_SEC : DEFAULT_DAILY_QUOTA_SEC);
    return {
      reason: 'quota_exhausted',
      recoverAfterSec: sec,
      detail,
      actionHint: defaultActionHint('quota_exhausted'),
      errorCode: code || 'QUOTA_EXHAUSTED',
    };
  }

  if (status === 429 || kind === '429' || kind === 'rate_limit' || RATE_LIMIT_RE.test(hay)) {
    const sec = retryAfterSec ?? DEFAULT_RATE_LIMIT_SEC;
    return {
      reason: 'rate_limited',
      recoverAfterSec: sec,
      detail,
      actionHint: defaultActionHint('rate_limited'),
      errorCode: code || 'HTTP_429',
    };
  }

  if (isDelistedModelError(hay, status)) {
    return {
      reason: 'model_unavailable',
      recoverAfterSec: Math.max(retryAfterSec ?? 0, MODEL_UNAVAILABLE_COOLDOWN_SEC),
      detail,
      actionHint: defaultActionHint('model_unavailable'),
      errorCode: 'MODEL_UNAVAILABLE',
    };
  }

  const prior = Math.max(0, Math.floor(opts?.priorFailureCount ?? 0));
  if (opts?.recentlyHealthy && prior < RECENTLY_HEALTHY_GRACE_ATTEMPTS) {
    return {
      reason: 'transient_failure',
      recoverAfterSec: RECENTLY_HEALTHY_RETRY_SEC,
      detail,
      actionHint: '该供应商近期曾成功运行，本次为突发波动，已给予短冷却并允许快速重试。',
      errorCode: code || (status ? `HTTP_${status}` : 'TRANSIENT_FAILURE'),
    };
  }
  const effectivePrior = opts?.recentlyHealthy ? Math.max(0, prior - RECENTLY_HEALTHY_GRACE_ATTEMPTS) : prior;
  const backoffIdx = Math.min(effectivePrior, TRANSIENT_BACKOFF_SEC.length - 1);
  return {
    reason: 'transient_failure',
    recoverAfterSec: retryAfterSec ?? TRANSIENT_BACKOFF_SEC[backoffIdx],
    detail,
    actionHint: defaultActionHint('transient_failure'),
    errorCode: code || (status ? `HTTP_${status}` : 'TRANSIENT_FAILURE'),
  };
}

export function normalizeProviderKey(providerId: string): string {
  return String(providerId || '').trim().toLowerCase();
}

export function getEffectiveProviderAvailability(
  providerId: string,
  map: Record<string, ProviderAvailabilityRecord> | undefined,
  nowMs = Date.now(),
): ProviderAvailabilityRecord | null {
  const key = normalizeProviderKey(providerId);
  if (!key || !map) return null;
  const rec = map[key] ?? map[providerId];
  if (!rec || rec.status === 'available') return null;
  if (rec.status === 'unavailable' && rec.recoverAt) {
    const recoverMs = Date.parse(rec.recoverAt);
    if (Number.isFinite(recoverMs) && recoverMs <= nowMs) {
      return { ...rec, status: 'probing' };
    }
  }
  return rec;
}

export function isProviderUnavailable(
  providerId: string,
  map: Record<string, ProviderAvailabilityRecord> | undefined,
  nowMs = Date.now(),
): boolean {
  const eff = getEffectiveProviderAvailability(providerId, map, nowMs);
  return eff?.status === 'unavailable';
}

export function listUnavailableProviders(
  map: Record<string, ProviderAvailabilityRecord> | undefined,
  nowMs = Date.now(),
  opts?: { onlyUnacknowledged?: boolean },
): ProviderAvailabilityRecord[] {
  if (!map || typeof map !== 'object') return [];
  const out: ProviderAvailabilityRecord[] = [];
  for (const [key, raw] of Object.entries(map)) {
    if (!raw || typeof raw !== 'object') continue;
    const eff = getEffectiveProviderAvailability(raw.providerId || key, map, nowMs);
    if (!eff || eff.status !== 'unavailable') continue;
    if (opts?.onlyUnacknowledged && eff.acknowledgedByUserAt) continue;
    out.push(eff);
  }
  out.sort((a, b) => (Date.parse(b.since || '') || 0) - (Date.parse(a.since || '') || 0));
  return out;
}

export function markProviderUnavailable(
  map: Record<string, ProviderAvailabilityRecord>,
  input: {
    providerId: string;
    reason: ProviderUnavailableReason;
    detail?: string;
    actionHint?: string;
    recoverAfterSec?: number | null;
    recoverAt?: string | null;
    errorCode?: string;
    taskId?: string;
  },
  nowMs = Date.now(),
): ProviderAvailabilityRecord {
  const key = normalizeProviderKey(input.providerId);
  const prev = map[key];
  const wasUnavailable = Boolean(prev && prev.status === 'unavailable');
  const reasonChanged = !prev || prev.reason !== input.reason;
  const nextCount = (prev?.failureCount ?? 0) + 1;

  let recoverAt: string | null = null;
  if (input.recoverAt !== undefined) {
    recoverAt = input.recoverAt;
  } else if (typeof input.recoverAfterSec === 'number' && Number.isFinite(input.recoverAfterSec) && input.recoverAfterSec > 0) {
    recoverAt = new Date(nowMs + Math.round(input.recoverAfterSec * 1000)).toISOString();
  }

  const probeMs = recoverAt
    ? Math.min(Date.parse(recoverAt) || nowMs + PASSIVE_PROBE_INTERVAL_SEC * 1000, nowMs + PASSIVE_PROBE_INTERVAL_SEC * 1000)
    : nowMs + PASSIVE_PROBE_INTERVAL_SEC * 1000;

  const record: ProviderAvailabilityRecord = {
    providerId: key,
    status: 'unavailable',
    reason: input.reason,
    detail: sanitizeDetail(input.detail || defaultActionHint(input.reason)),
    actionHint: input.actionHint || defaultActionHint(input.reason),
    since: wasUnavailable && !reasonChanged && prev?.since ? prev.since : new Date(nowMs).toISOString(),
    recoverAt,
    nextProbeAt: new Date(probeMs).toISOString(),
    failureCount: nextCount,
    ...(input.errorCode ? { lastErrorCode: input.errorCode } : {}),
    ...(input.taskId ? { lastTaskId: input.taskId } : prev?.lastTaskId ? { lastTaskId: prev.lastTaskId } : {}),
    acknowledgedByUserAt: wasUnavailable && !reasonChanged ? (prev?.acknowledgedByUserAt ?? null) : null,
  };
  map[key] = record;
  return record;
}

export function markProviderAvailable(
  map: Record<string, ProviderAvailabilityRecord> | undefined,
  providerId: string,
): boolean {
  if (!map) return false;
  const key = normalizeProviderKey(providerId);
  if (!key) return false;
  let removed = false;
  if (Object.prototype.hasOwnProperty.call(map, key)) {
    delete map[key];
    removed = true;
  }
  if (providerId !== key && Object.prototype.hasOwnProperty.call(map, providerId)) {
    delete map[providerId];
    removed = true;
  }
  return removed;
}

export function acknowledgeProviderAlerts(
  map: Record<string, ProviderAvailabilityRecord> | undefined,
  providerIds?: string[],
  nowMs = Date.now(),
): number {
  if (!map) return 0;
  const filter = Array.isArray(providerIds) && providerIds.length > 0
    ? new Set(providerIds.map(normalizeProviderKey))
    : null;
  const ackAt = new Date(nowMs).toISOString();
  let count = 0;
  for (const [key, rec] of Object.entries(map)) {
    if (!rec || rec.status !== 'unavailable') continue;
    const norm = normalizeProviderKey(rec.providerId || key);
    if (filter && !filter.has(norm)) continue;
    if (!rec.acknowledgedByUserAt) {
      rec.acknowledgedByUserAt = ackAt;
      count += 1;
    }
  }
  return count;
}

/**
 * Preflight check using already-known local auth & credit state (zero network calls).
 */
export function evaluateProviderPreflight(
  providerId: string,
  state: Partial<HubState> | null | undefined,
  nowMs = Date.now(),
): PreflightAvailabilityResult {
  const key = normalizeProviderKey(providerId);
  if (!key || !state) return { unavailable: false };

  // 1. Persisted unavailable gate (respects expiry auto-recovery into probing)
  const eff = getEffectiveProviderAvailability(key, state.providerAvailability, nowMs);
  if (eff && eff.status === 'unavailable') {
    return {
      unavailable: true,
      reason: eff.reason,
      detail: eff.detail,
      actionHint: eff.actionHint,
      recoverAt: eff.recoverAt,
    };
  }

  // 2. WorkBuddy login & credit preflight
  if (key === 'workbuddy' || key === 'workbuddy-cn' || key === 'workbuddy-intl') {
    const sourceKey = key === 'workbuddy-intl' ? 'workbuddy-intl' : 'workbuddy-cn';
    const wb = state.workbuddySources?.[sourceKey] ?? (key === 'workbuddy' ? state.workbuddy : undefined);
    if (wb) {
      const authState = wb.auth?.state;
      if (wb.loggedIn === false || authState === 'disconnected' || authState === 'auth_expired' || authState === 'account_restricted') {
        return {
          unavailable: true,
          reason: 'not_logged_in',
          detail: `${key} is not logged in (${authState || 'disconnected'})`,
          actionHint: defaultActionHint('not_logged_in'),
          recoverAt: null,
        };
      }
      const noOfficial = typeof wb.officialCredits === 'number' && wb.officialCredits <= 0;
      const noFree = typeof wb.freeQuota?.remainingPercent === 'number' && wb.freeQuota.remainingPercent <= 0;
      if (noOfficial && noFree) {
        return {
          unavailable: true,
          reason: 'no_credits',
          detail: `${key} has 0 credits and 0% free quota remaining`,
          actionHint: defaultActionHint('no_credits'),
          recoverAt: null,
        };
      }
    }
  }

  // 3. DeepSeek known zero/negative balance preflight
  if (key === 'deepseek' && typeof state.deepseek?.balanceCny === 'number' && state.deepseek.balanceCny <= 0) {
    return {
      unavailable: true,
      reason: 'no_credits',
      detail: `DeepSeek balance is ${state.deepseek.balanceCny} CNY`,
      actionHint: defaultActionHint('no_credits'),
      recoverAt: null,
    };
  }

  return { unavailable: false };
}

export function formatRemainingZh(recoverAt: string | null | undefined, nowMs = Date.now()): string {
  if (!recoverAt) return '';
  const target = Date.parse(recoverAt);
  if (!Number.isFinite(target)) return '';
  const sec = Math.max(0, Math.ceil((target - nowMs) / 1000));
  if (sec <= 0) return '即将恢复';
  if (sec < 60) return `${sec}秒`;
  const min = Math.ceil(sec / 60);
  if (min < 60) return `${min}分钟`;
  const hours = Math.floor(min / 60);
  const remMin = min % 60;
  if (hours < 24) return remMin > 0 ? `${hours}小时${remMin}分` : `${hours}小时`;
  const days = Math.floor(hours / 24);
  const remH = hours % 24;
  return remH > 0 ? `${days}天${remH}小时` : `${days}天`;
}

export interface FailureDiagnosticsReport {
  ok: true;
  generatedAt: string;
  unavailableCount: number;
  unacknowledgedCount: number;
  unavailableProviders: Array<{
    providerId: string;
    reason: ProviderUnavailableReason;
    reasonZh: string;
    detail: string;
    actionHint: string;
    since: string;
    recoverAt: string | null;
    remainingSec: number | null;
    remainingText: string;
    failureCount: number;
    acknowledged: boolean;
    autoRecoveryMode: 'timer' | 'event_and_passive_probe';
  }>;
  recentFailures: Array<{
    taskId: string;
    provider: string;
    model?: string;
    status: string;
    endedAt?: string;
    reason: ProviderUnavailableReason;
    reasonZh: string;
    detail: string;
    actionHint: string;
  }>;
}

export function buildFailureDiagnosticsReport(
  state: Partial<HubState> | null | undefined,
  tasks: TaskSnapshot[],
  opts?: { provider?: string; taskId?: string; limit?: number; nowMs?: number },
): FailureDiagnosticsReport {
  const nowMs = opts?.nowMs ?? Date.now();
  const limit = Math.max(1, Math.min(30, Math.floor(opts?.limit ?? 10)));
  const filterProvider = opts?.provider ? normalizeProviderKey(opts.provider) : null;
  const filterTaskId = opts?.taskId ? String(opts.taskId).trim() : null;

  const unavailable = listUnavailableProviders(state?.providerAvailability, nowMs).filter(
    (rec) => !filterProvider || normalizeProviderKey(rec.providerId) === filterProvider,
  );

  const unavailableProviders = unavailable.map((rec) => {
    const targetMs = rec.recoverAt ? Date.parse(rec.recoverAt) : NaN;
    const remainingSec = Number.isFinite(targetMs) ? Math.max(0, Math.ceil((targetMs - nowMs) / 1000)) : null;
    return {
      providerId: rec.providerId,
      reason: rec.reason,
      reasonZh: reasonLabelZh(rec.reason),
      detail: rec.detail,
      actionHint: rec.actionHint,
      since: rec.since,
      recoverAt: rec.recoverAt,
      remainingSec,
      remainingText: formatRemainingZh(rec.recoverAt, nowMs),
      failureCount: rec.failureCount,
      acknowledged: Boolean(rec.acknowledgedByUserAt),
      autoRecoveryMode: rec.recoverAt ? ('timer' as const) : ('event_and_passive_probe' as const),
    };
  });

  const failedTasks = (Array.isArray(tasks) ? tasks : [])
    .filter((t) => {
      if (!t || (t.status !== 'failed' && !t.error)) return false;
      if (filterTaskId && t.taskId !== filterTaskId) return false;
      if (filterProvider && normalizeProviderKey(t.provider || '') !== filterProvider) return false;
      return true;
    })
    .slice(0, limit);

  const recentFailures = failedTasks.map((t) => {
    const classified = classifyProviderFailure(t.error || 'Task failed');
    return {
      taskId: t.taskId,
      provider: t.provider || 'unknown',
      ...(t.model ? { model: t.model } : {}),
      status: t.status,
      ...(t.endedAt ? { endedAt: t.endedAt } : {}),
      reason: classified.reason,
      reasonZh: reasonLabelZh(classified.reason),
      detail: classified.detail,
      actionHint: classified.actionHint,
    };
  });

  return {
    ok: true,
    generatedAt: new Date(nowMs).toISOString(),
    unavailableCount: unavailableProviders.length,
    unacknowledgedCount: unavailableProviders.filter((p) => !p.acknowledged).length,
    unavailableProviders,
    recentFailures,
  };
}
