/**
 * Shared HUD-local types + tiny pure helpers.
 *
 * These intentionally mirror `src/hub/types.ts` structurally so the preload
 * bundle stays self-contained (no cross-module imports that the bundler would
 * have to resolve at runtime).
 */

export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high';

/** contract_v2 §1 — provider grouping for the Left-Rail popover. */
export type ProviderCategory = 'native' | 'official' | 'cli' | 'relay' | 'local' | 'ide';

export type AnomalyKind =
  | 'tool_loop'
  | 'retry_storm'
  | 'hanging'
  | 'awaiting_approval'
  | 'provider_auth_401'
  | 'provider_billing_402'
  | 'provider_rate_limit_429'
  | 'context_high'
  | 'fatal'
  | 'circuit_broken';

export type AnomalySeverity = 'urgent_loop' | 'blocking' | 'hanging' | 'context' | 'fatal_transient';

export type AgentAutoTuneMode = 'off' | 'approve' | 'auto_safe';

export type ProviderUnavailableReason =
  | 'not_logged_in'
  | 'membership_required'
  | 'no_credits'
  | 'quota_exhausted'
  | 'rate_limited'
  | 'model_unavailable'
  | 'transient_failure';

export interface ProviderAvailabilityRecord {
  providerId: string;
  status: 'available' | 'unavailable' | 'probing';
  reason: ProviderUnavailableReason;
  detail: string;
  actionHint: string;
  since: string;
  recoverAt: string | null;
  nextProbeAt: string;
  failureCount: number;
  lastErrorCode?: string;
  lastTaskId?: string;
  acknowledgedByUserAt?: string | null;
}

export interface AutoTuneChanges {
  providerPriorityOrder?: string[];
  clearStaleCooldowns?: boolean;
  quarantineModels?: Array<{ nodeKey: string; reason?: string; durationSec?: number }>;
  enableProviders?: string[];
  disableProviders?: string[];
  idleShutdownMinutes?: { local?: number; cli?: number; ide?: number };
}

export interface AutoTuneProposal {
  proposalId: string;
  createdAt: string;
  reason: string;
  changes: AutoTuneChanges;
  status: 'pending' | 'applied' | 'rejected' | 'rolled_back';
  appliedAt?: string;
  snapshotId?: string;
}

export interface AutoTuneSnapshot {
  snapshotId: string;
  createdAt: string;
  reason: string;
}

export interface AgentAutoTuneState {
  mode: AgentAutoTuneMode;
  proposals: AutoTuneProposal[];
  snapshots: AutoTuneSnapshot[];
  auditLog: Array<{ at: string; action: string; summary: string; actor: 'user' | 'agent' }>;
}

export interface SubagentAnomaly {
  kind: AnomalyKind;
  severity: AnomalySeverity;
  message: string;
  detectedAt: number;
  flashUntil?: number;
  displayUntil?: number;
}

export interface SubagentCheckpoint {
  providerId: string;
  modelId: string;
  thinkingLevel?: ThinkingLevel;
  sessionId?: string;
  prompt?: string;
  cwd?: string;
  savedAt: number;
}

export interface OrchestratorWorkerControl {
  workerId: string;
  providerId: string;
  accountKey: string;
  tier: string;
  state: string;
  maxConcurrency: number;
  inFlight: number;
  cooldownUntilMs?: number;
  lastErrorCode?: string;
  routable: boolean;
}

export interface OrchestratorTaskCounts {
  total: number;
  pending: number;
  ready: number;
  running: number;
  done: number;
  failed: number;
  skipped: number;
  canceled: number;
  escalated: number;
}

export interface OrchestratorRunStatsSummary {
  total: number;
  done: number;
  escalated: number;
  skipped: number;
  workerSwitches: number;
  logicFailures: number;
  reviewRejects: number;
  workerFaults: number;
  mainWakeups: number;
  rpcRounds: number;
  bytesReturnedToMain: number;
  savedTokensEst: number;
}

export interface OrchestratorRunSummary {
  runId: string;
  status: string;
  done: boolean;
  createdAt: number;
  updatedAt: number;
  stats: OrchestratorRunStatsSummary;
  tasks: OrchestratorTaskCounts;
  workers: OrchestratorWorkerControl[];
}

/** Bounded HUD-safe projection: no prompts, logs, or absolute paths. */
export interface OrchestratorSummary {
  generatedAt: number;
  totalRuns: number;
  activeRuns: number;
  runs: OrchestratorRunSummary[];
}

export interface SubagentActivity {
  id: string;
  source: 'native_subagent' | 'hub_mcp' | 'orchestrator';
  providerId: string;
  modelId: string;
  status: 'running' | 'waiting' | 'completed' | 'failed' | 'aborted' | 'recovered';
  startedAt: number;
  lastActivityAt: number;
  endedAt?: number;
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  totalTokens: number;
  tokensPerSec?: number;
  contextUsagePct?: number;
  retryCount: number;
  anomaly?: SubagentAnomaly;
  checkpoint?: SubagentCheckpoint;
  /** Plan A Step 5 — synthetic orchestrator run projection (telemetry bridge). */
  orchestrator?: OrchestratorRunSummary;
}

export type AnalyticsRange = 'hour' | 'week' | 'month' | 'year';

export type AnalyticsMetric = 'tokens' | 'speed' | 'requests';

export interface AnalyticsBucket {
  key: string;
  label: string;
  inputCacheHit: number;
  inputCacheMiss: number;
  output: number;
  totalTokens: number;
  requests: number;
  avgSpeed?: number;
}

export interface AnalyticsSeries {
  providerId: string;
  range: AnalyticsRange;
  totalTokens: number;
  totalRequests: number;
  avgSpeed?: number;
  hasCacheData: boolean;
  hasSpeedData: boolean;
  buckets: AnalyticsBucket[];
}

export interface BalanceSummary {
  isAvailable: boolean;
  currency: string | null;
  totalBalance: string | null;
  grantedBalance: string | null;
  toppedUpBalance: string | null;
  fetchedAt: number | null;
  refreshing: boolean;
}

export interface RecentRequest {
  model: string;
  timestamp: number;
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  balance: { currency: string; totalBalance: string } | null;
}

export interface Totals {
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  requests: number;
}

export interface Stats {
  success: boolean;
  configured: boolean;
  balance: BalanceSummary | null;
  lastRequest: RecentRequest | null;
  session: Totals;
  today: Totals;
  recent: RecentRequest[];
  sessionEffort: string | null;
  orchestrator?: { model: string | null; isDeepseek: boolean };
  orchestratorEffort?: string | null;
  subagentEffort?: string | null;
  subagentModel?: string | null;
}

export interface SubagentModel {
  name: string;
  displayName: string;
  externalModelName: string;
}

export interface SubagentConfig {
  success: boolean;
  models: SubagentModel[];
  selected: string | null;
  efforts?: { orchestrator: string | null; subagent: string | null };
}

export interface ProviderModelSpec {
  id: string;
  context_window: number;
  is_free?: boolean;
  price_per_1m_in?: number;
  price_per_1m_out?: number;
  price_per_1m_cache_read?: number;
  price_currency?: 'USD' | 'CNY' | string;
  price_raw_in?: number;
  price_raw_out?: number;
  price_source?: 'manual' | 'provider_api' | 'models_dev' | 'official_web' | 'official_html' | 'builtin' | string;
  price_source_url?: string;
  price_updated_at?: string;
}

export interface VisibleProviderSummary {
  id: string;
  label: string;
  driver: 'api_agent' | 'cli_subagent' | 'ide';
  ideType?: string;
  quota_driver: string;
  configured: boolean;
  models: ProviderModelSpec[];
  thinkingKinds: 'none' | 'model_switch' | 'field';
  defaultThinkingLevel?: ThinkingLevel;
  category?: ProviderCategory;
  endpoint?: string;
  hasApiKey: boolean;
  apiKeySlots?: Array<{
    id: string;
    label: string;
    enabled: boolean;
    configured: boolean;
    maskedKey?: string;
    isPrimary?: boolean;
  }>;
  baseUrl?: string;
  workbuddySource?: 'cn' | 'intl';
  resetTimezone?: string;
  profileDirName?: string;
  source?: 'builtin' | 'custom_config' | 'custom_models';
  deletable?: boolean;
  userAdded?: boolean;
  billing?: {
    userBillingTag: 'free_verified' | 'paid_subscription' | 'paid_payg' | 'unknown';
    monthlySubscriptionUsd?: number;
    costSensitivity?: number;
    note?: string;
    /** Explicit user declaration that this provider (free or paid) includes a daily-resetting allowance/quota. */
    hasDailyAllowance?: boolean;
    /** Optional IANA timezone for daily allowance reset (e.g. "Asia/Shanghai", "UTC"). */
    dailyResetTimezone?: string;
    /** Whether credit pools are gifted/free credits or paid credits ('auto' treats CLI credits as gifted). */
    creditOrigin?: 'gifted' | 'paid' | 'auto';
    updatedAt?: string;
  };
  /** Live computed routing priority (mirrors hub computation). */
  computedPriority?: ProviderComputedPriority;
}

export type WorkbuddyFreeQuotaSource = 'local_cache' | 'cli' | 'reconcile' | 'unavailable';

export const WORKBUDDY_EDITIONS = ['cn', 'intl', 'cloudhosted', 'selfhosted', 'iOA'] as const;

export type WorkbuddyEdition = (typeof WORKBUDDY_EDITIONS)[number];

/** Contract v1 §A — dual WorkBuddy virtual source ids. */
export const WORKBUDDY_SOURCE_CN = 'workbuddy-cn' as const;
export const WORKBUDDY_SOURCE_INTL = 'workbuddy-intl' as const;
export const WORKBUDDY_SOURCE_IDS = [WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL] as const;
export type WorkbuddySourceId = (typeof WORKBUDDY_SOURCE_IDS)[number];

export function normalizeWorkbuddyEdition(value: unknown): WorkbuddyEdition {
  if (typeof value !== 'string') return 'cn';
  const trimmed = value.trim();
  if (trimmed === 'intl' || trimmed === 'external') return 'intl';
  if (trimmed === 'cloudhosted') return 'cloudhosted';
  if (trimmed === 'selfhosted') return 'selfhosted';
  if (trimmed === 'iOA' || trimmed.toLowerCase() === 'ioa') return 'iOA';
  return 'cn';
}

/** Contract v1 §B/§F — resolve any HUD WorkBuddy source label/id to its canonical source id. */
export function normalizeHudWorkbuddySourceId(value: unknown): WorkbuddySourceId | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim().toLowerCase();
  if (!raw) return null;
  if (
    raw === 'workbuddy-intl' ||
    raw === 'workbuddy_intl' ||
    raw === 'wb-intl' ||
    raw === 'intl' ||
    raw === 'external' ||
    raw === 'international'
  ) {
    return WORKBUDDY_SOURCE_INTL;
  }
  if (
    raw === 'workbuddy-cn' ||
    raw === 'workbuddy_cn' ||
    raw === 'wb-cn' ||
    raw === 'cn' ||
    raw === 'internal' ||
    raw === 'workbuddy' ||
    raw === 'workbuddy_cli' ||
    raw === 'workbuddy:active'
  ) {
    return WORKBUDDY_SOURCE_CN;
  }
  return null;
}

export function isWorkbuddyProviderId(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const raw = value.trim().toLowerCase();
  return (
    raw === 'workbuddy' ||
    raw === WORKBUDDY_SOURCE_CN ||
    raw === WORKBUDDY_SOURCE_INTL ||
    raw === 'workbuddy_cli' ||
    raw === 'workbuddy-cn' ||
    raw === 'workbuddy-intl'
  );
}

/** REQ-018 part A — built-in check-in provider ids (Trae / Qoder, CN + Global). */
export const CHECKIN_PROVIDER_IDS = ['trae-cn', 'trae-global', 'qoder-cn', 'qoder-global'] as const;

export function isProviderCheckinId(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return (CHECKIN_PROVIDER_IDS as readonly string[]).includes(value.trim().toLowerCase());
}

export function sourceIdForHudWorkbuddy(value: unknown): WorkbuddySourceId {
  return normalizeHudWorkbuddySourceId(value) ?? WORKBUDDY_SOURCE_CN;
}

export function editionForHudWorkbuddySource(value: unknown): 'cn' | 'intl' {
  return sourceIdForHudWorkbuddy(value) === WORKBUDDY_SOURCE_INTL ? 'intl' : 'cn';
}

export function labelForHudWorkbuddySource(value: unknown): string {
  return sourceIdForHudWorkbuddy(value) === WORKBUDDY_SOURCE_INTL ? 'WorkBuddy INTL' : 'WorkBuddy CN';
}

/** True when two provider ids refer to the same provider, including legacy `workbuddy` ↔ `workbuddy-cn`. */
export function hudProviderIdsMatch(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a === b) return true;
  if (!isWorkbuddyProviderId(a) || !isWorkbuddyProviderId(b)) return false;
  return sourceIdForHudWorkbuddy(a) === sourceIdForHudWorkbuddy(b);
}

/**
 * Contract unified view v1 §A.4 — group match across all WorkBuddy aliases
 * (CN/INTL/legacy). Use ONLY for unified UI grouping/active/pinned/dock checks;
 * keep `hudProviderIdsMatch` semantics untouched for tasks/source isolation/lookups.
 */
export function hudWorkbuddyGroupMatch(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (isHudWorkbuddyAlias(a) && isHudWorkbuddyAlias(b)) return true;
  return hudProviderIdsMatch(a, b);
}

/** Contract unified view v1 §A.5 — true when a pinned slot id is any WorkBuddy alias. */
export function isHudWorkbuddyAlias(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (isWorkbuddyProviderId(value)) return true;
  const raw = value.trim().toLowerCase();
  return raw === 'workbuddy_cn' || raw === 'workbuddy_intl' || raw === 'wb-cn' || raw === 'wb-intl';
}

/** REQ-050 — dual-region UI families (CN/Global share one dock entry). */
export type HudDualRegionFamily = 'qoder' | 'trae';

/**
 * REQ-050 — resolve any Qoder/Trae alias to its unified UI family. Used ONLY for
 * unified dock/overview grouping/active/pinned checks; never includes WorkBuddy.
 */
export function hudDualRegionFamilyOf(value: unknown): HudDualRegionFamily | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim().toLowerCase();
  if (raw === 'qoder' || raw === 'qoder-cn' || raw === 'qoder-global') return 'qoder';
  if (raw === 'trae' || raw === 'trae-cn' || raw === 'trae-global') return 'trae';
  return null;
}

/** REQ-050 — true when both ids resolve to the same non-null dual-region family. */
export function hudDualRegionFamilyMatch(a: unknown, b: unknown): boolean {
  const familyA = hudDualRegionFamilyOf(a);
  if (familyA === null) return false;
  return familyA === hudDualRegionFamilyOf(b);
}

/**
 * Contract unified view v1 §A.2 — resolve the active canonical WorkBuddy page
 * source: canonical `selectedProviderId` first, else explicit override, else
 * normalized `workbuddyActiveSource` from snapshot/state, else legacy selected
 * source, else `workbuddy-cn`.
 */
export function resolveHudActiveWorkbuddySource(
  snapshot: HubPublicSnapshot | null | undefined,
  selectedProviderId?: string,
  explicitActiveSource?: unknown,
): WorkbuddySourceId {
  if (selectedProviderId === WORKBUDDY_SOURCE_CN || selectedProviderId === WORKBUDDY_SOURCE_INTL) {
    return selectedProviderId;
  }
  const explicit = normalizeHudWorkbuddySourceId(explicitActiveSource);
  if (explicit) return explicit;
  const snapActive = normalizeHudWorkbuddySourceId(
    snapshot?.workbuddyActiveSource ?? snapshot?.state?.workbuddyActiveSource,
  );
  if (snapActive) return snapActive;
  if (isWorkbuddyProviderId(selectedProviderId)) return sourceIdForHudWorkbuddy(selectedProviderId);
  return WORKBUDDY_SOURCE_CN;
}

export interface HudOverviewProviderEntry {
  provider: VisibleProviderSummary;
  unifiedWorkbuddy: boolean;
  unifiedWorkbuddySource?: WorkbuddySourceId;
  unifiedDualFamily?: HudDualRegionFamily;
}

/**
 * Contract unified view v1 §A.1 — collapse per-source WorkBuddy providers
 * (`workbuddy-cn` / `workbuddy-intl`) into one unified entry at the first
 * WorkBuddy position. Legacy single-source snapshots (only `workbuddy`) are
 * returned unchanged.
 */
export function collapseHudWorkbuddyOverviewProviders(
  providers: VisibleProviderSummary[],
  selectedProviderId: string,
  activeWorkbuddySourceId?: unknown,
  snapshot?: HubPublicSnapshot | null,
): HudOverviewProviderEntry[] {
  const list = (providers || []).filter((p): p is VisibleProviderSummary => Boolean(p && p.id));
  const hasPerSource = list.some(
    (p) => p.id === WORKBUDDY_SOURCE_CN || p.id === WORKBUDDY_SOURCE_INTL,
  );
  const activeWbSource = hasPerSource
    ? resolveHudActiveWorkbuddySource(snapshot, selectedProviderId, activeWorkbuddySourceId)
    : undefined;
  const activeWbProvider = hasPerSource
    ? list.find((p) => hudProviderIdsMatch(p.id, activeWbSource)) ??
      list.find((p) => isWorkbuddyProviderId(p.id)) ??
      list[0]
    : undefined;

  // REQ-050 — collapse dual-region CLI families (qoder CN/Global, trae CN/Global)
  // only when 2+ entries of the same family are present.
  const dualFamilyCounts = new Map<HudDualRegionFamily, number>();
  for (const provider of list) {
    if (isWorkbuddyProviderId(provider.id)) continue;
    const family = hudDualRegionFamilyOf(provider.id);
    if (!family) continue;
    dualFamilyCounts.set(family, (dualFamilyCounts.get(family) ?? 0) + 1);
  }
  const rawDisabled = snapshot?.state?.disabledProviders;
  const disabledProviders: string[] = Array.isArray(rawDisabled)
    ? rawDisabled.filter((entry): entry is string => typeof entry === 'string')
    : [];
  const dualRepresentatives = new Map<HudDualRegionFamily, VisibleProviderSummary>();
  for (const [family, count] of dualFamilyCounts.entries()) {
    if (count < 2) continue;
    const members = list.filter(
      (p) => !isWorkbuddyProviderId(p.id) && hudDualRegionFamilyOf(p.id) === family,
    );
    const representative =
      members.find((p) => hudDualRegionFamilyMatch(p.id, selectedProviderId)) ??
      members.find((p) => snapshot?.providerCheckins?.[p.id]?.loggedIn === true) ??
      members.find((p) => !disabledProviders.includes(p.id)) ??
      members[0];
    if (representative) dualRepresentatives.set(family, representative);
  }

  const entries: HudOverviewProviderEntry[] = [];
  let emittedWorkbuddy = false;
  const emittedDualFamilies = new Set<HudDualRegionFamily>();
  for (const provider of list) {
    if (hasPerSource && isWorkbuddyProviderId(provider.id)) {
      if (emittedWorkbuddy) continue;
      emittedWorkbuddy = true;
      entries.push({
        provider: activeWbProvider ?? provider,
        unifiedWorkbuddy: true,
        unifiedWorkbuddySource: activeWbSource,
      });
      continue;
    }
    const family = hudDualRegionFamilyOf(provider.id);
    const dualRepresentative = family ? dualRepresentatives.get(family) : undefined;
    if (family && dualRepresentative) {
      if (emittedDualFamilies.has(family)) continue;
      emittedDualFamilies.add(family);
      entries.push({
        provider: {
          ...dualRepresentative,
          label: family === 'qoder' ? 'Qoder' : 'Trae',
        },
        unifiedWorkbuddy: false,
        unifiedDualFamily: family,
      });
      continue;
    }
    entries.push({ provider, unifiedWorkbuddy: false });
  }
  return entries;
}

/** Lookup keys for quota/stats/overview maps (exact id first, then canonical/legacy aliases). */
export function hudProviderLookupKeys(providerId: string): string[] {
  if (!providerId) return [];
  if (!isWorkbuddyProviderId(providerId)) return [providerId];
  const sourceId = sourceIdForHudWorkbuddy(providerId);
  const keys: string[] = [];
  const push = (key: string): void => {
    if (key && !keys.includes(key)) keys.push(key);
  };
  push(providerId);
  push(sourceId);
  if (sourceId === WORKBUDDY_SOURCE_CN) {
    push('workbuddy');
    push('workbuddy_cli');
    push(WORKBUDDY_SOURCE_CN);
  }
  return keys;
}

export function hudLookupProviderEntry<T>(
  record: Record<string, T> | undefined | null,
  providerId: string,
): T | undefined {
  if (!record || typeof record !== 'object' || !providerId) return undefined;
  for (const key of hudProviderLookupKeys(providerId)) {
    if (Object.prototype.hasOwnProperty.call(record, key)) {
      const value = (record as Record<string, T>)[key];
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

const HUD_RESET_TIME_FORMATTERS = new Map<string, Intl.DateTimeFormat | null>();

function hudResetTimeFormatter(timeZone: string): Intl.DateTimeFormat | null {
  if (HUD_RESET_TIME_FORMATTERS.has(timeZone)) {
    return HUD_RESET_TIME_FORMATTERS.get(timeZone) ?? null;
  }
  let formatter: Intl.DateTimeFormat | null = null;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    formatter = null;
  }
  HUD_RESET_TIME_FORMATTERS.set(timeZone, formatter);
  return formatter;
}

/** Validate an IANA timezone name; falls back to the source default then UTC. */
export function normalizeHudResetTimezone(value: unknown, fallback = 'Asia/Shanghai'): string {
  const candidates = [typeof value === 'string' ? value.trim() : '', fallback, 'UTC'];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (hudResetTimeFormatter(candidate)) return candidate;
  }
  return 'UTC';
}

/** Format a WorkBuddy reset timestamp in the source's own timezone (no fixed +8h offset). */
export function formatHudWorkbuddyResetTime(
  resetAt: string | number | Date | undefined | null,
  resetTimezone?: unknown,
  fallbackTimezone = 'Asia/Shanghai',
): string {
  let ms: number;
  if (resetAt instanceof Date) ms = resetAt.getTime();
  else if (typeof resetAt === 'number') ms = resetAt;
  else if (typeof resetAt === 'string' && resetAt.trim()) ms = Date.parse(resetAt);
  else ms = NaN;
  if (!Number.isFinite(ms)) return '00:00';
  const timeZone = normalizeHudResetTimezone(resetTimezone, fallbackTimezone);
  const formatter = hudResetTimeFormatter(timeZone);
  if (!formatter) return '00:00';
  try {
    const parts = formatter.formatToParts(new Date(ms));
    const hourPart = parts.find((p) => p.type === 'hour')?.value ?? '00';
    const minutePart = parts.find((p) => p.type === 'minute')?.value ?? '00';
    const hour = Number(hourPart) % 24;
    const minute = Number(minutePart);
    const hh = String(Number.isFinite(hour) ? hour : 0).padStart(2, '0');
    const mm = String(Number.isFinite(minute) ? minute : 0).padStart(2, '0');
    return `${hh}:${mm}`;
  } catch {
    return '00:00';
  }
}

export interface WorkbuddyFreeQuota {
  remainingPercent: number | null;
  used?: number;
  limit?: number;
  source: WorkbuddyFreeQuotaSource;
}

export type FreeQuotaMode = 'server_exact' | 'learned_estimate' | 'uncalibrated';

export type FreeQuotaUnit =
  | 'billable_tokens'
  | 'total_tokens'
  | 'input_tokens'
  | 'cache_read_tokens'
  | 'output_tokens'
  | 'requests'
  | 'percent';

export type FreeQuotaExhaustedReason =
  | 'hard_limit_error'
  | 'credit_fallback_detected'
  | 'server_zero_remaining';

export interface FreeQuotaCap {
  value: number;
  unit: FreeQuotaUnit;
  sampleCount: number;
  updatedAt: string;
  cv?: number;
}

export interface FreeQuotaCapOverride {
  unit: FreeQuotaUnit;
  value: number;
  updatedAt: string;
}

export interface FreeModelCapSample {
  date: string;
  capturedAt: string;
  unit: FreeQuotaUnit;
  value: number;
  billableTokens: number;
  totalTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  requests: number;
  reason?: FreeQuotaExhaustedReason;
}

export interface FreeModelDailyQuota {
  modelId: string;
  dayKey: string;
  mode: FreeQuotaMode;
  unit: FreeQuotaUnit;
  zeroCostRunsToday: number;
  usedRequests: number;
  usedInputTokens: number;
  usedCacheReadTokens: number;
  usedOutputTokens: number;
  usedBillableTokens: number;
  usedTotalTokens: number;
  serverRemaining?: number;
  serverLimit?: number;
  serverUnit?: FreeQuotaUnit;
  serverFieldPath?: string;
  serverUpdatedAt?: string;
  learnedCap?: FreeQuotaCap;
  manualCapOverride?: FreeQuotaCapOverride;
  exhaustedToday: boolean;
  exhaustedReason?: FreeQuotaExhaustedReason;
  resetAt: string;
  softWarnRatio: number;
  nearLimitWarned: boolean;
  recentSamples: FreeModelCapSample[];
  driftDetected?: boolean;
  updatedAt?: string;
}

export interface SanitizedFieldNode {
  name: string;
  type: 'object' | 'array' | 'number' | 'string' | 'boolean' | 'null' | 'unknown';
  children?: SanitizedFieldNode[];
}

export interface WorkbuddyFreeQuotaInspection {
  sanitized: true;
  updatedAt?: string;
  sources: string[];
  fieldPaths: string[];
  tree: SanitizedFieldNode[];
}

export type WorkbuddyFreeQuotaAction =
  | 'free-quota-reset-day'
  | 'free-quota-override'
  | 'free-quota-inspect';

export interface ProviderStats {
  runTokens: number;
  todayTokens: number;
  tokensPerSec: number;
  cacheHitRate?: number;
  activeCount: number;
}

export interface TierConfig {
  label: string;
  chain: string[];
  fallback_on: string[];
  max_context_pct?: number;
  timeout_ms?: number;
  max_steps?: number;
}

export interface CooldownEntry {
  until: string;
  reason: string;
  retryAfterSec?: number;
}

export interface TaskMessageView {
  role: 'user' | 'assistant';
  text: string;
  at: string;
  truncated?: boolean;
}

export interface TaskContextUsageView {
  usedTokens?: number;
  limitTokens?: number;
  pct?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  reasoningTokens?: number;
}

export interface TaskChangedFileView {
  path: string;
  insertions: number;
  deletions: number;
  diff?: string;
}

export interface TaskSnapshot {
  taskId: string;
  /** REQ-041 — concise human-readable title; never the raw taskId. */
  title?: string;
  tool: 'offload_fast_task' | 'delegate_heavy_subagent';
  status: 'queued' | 'running' | 'completed' | 'failed' | 'aborted' | 'interrupted';
  tier?: string;
  provider?: string;
  model?: string;
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  spent?: string;
  spentCredits?: number;
  tokens?: { input: number; output: number; cached?: number; reasoning?: number };
  sessionId?: string;
  /** REQ-041 — bounded, redacted task content / reasoning / conversation. */
  prompt?: string;
  thinking?: string;
  thinkingUnavailableReason?: string;
  messages?: TaskMessageView[];
  contextUsage?: TaskContextUsageView;
  cwd?: string;
  /** Contract UI v3.6 §1 — context compaction observability. */
  compactionCount?: number;
  savedTokensEst?: number;
  changedFiles?: TaskChangedFileView[];
  logs: string[];
  error?: string;
}

export interface TaskDetailPayload {
  success?: boolean;
  ok?: boolean;
  task?: TaskSnapshot;
  changedFiles?: TaskChangedFileView[];
  canMessage?: boolean;
  messageUnsupportedReason?: string;
  thinkingUnavailableReason?: string;
  code?: string;
  error?: string;
  accepted?: boolean;
}

export interface ProviderQuotaSnapshot {
  providerId: string;
  driver: string;
  status: 'ok' | 'warn' | 'cooldown' | 'unconfigured' | 'exhausted' | 'cli_missing';
  source: string;
  balance?: number;
  currency?: string;
  remainingToday?: number;
  dailyLimit?: number;
  spentTodayUsd?: number;
  spentMonthUsd?: number;
  budgetWarnUsd?: number;
  cooldownUntil?: string;
  cooldownReason?: string;
  updatedAt?: string;
  expiringSoon?: Array<{ amount: number; daysLeft: number }>;
  freeQuota?: WorkbuddyFreeQuota;
  /** Contract UI v3.4 §2.2 — optional rolling 5h quota window telemetry. */
  window5hRemainingPct?: number;
  window5hRemainingPercent?: number;
  window5hRemainingFraction?: number;
  window5hRemaining?: number;
  window5hLimit?: number;
  remainingFraction?: number;
  fiveHourWindow?: {
    remainingPct?: number;
    remainingPercent?: number;
    remainingFraction?: number;
    remaining?: number;
    limit?: number;
  };
  rolling5hWindow?: {
    remainingPct?: number;
    remainingPercent?: number;
    remainingFraction?: number;
    remaining?: number;
    limit?: number;
  };
}

/** Per-subagent model override mode. */
export type SubagentOverrideMode = 'inherit' | 'lock' | 'fixed' | 'free_then_cheap';

/** Per-subagent model override policy. */
export interface SubagentOverridePolicy {
  mode: SubagentOverrideMode;
  target?: string;
  thinkingLevel?: ThinkingLevel;
}

/** Per-subagent default routing strategy. */
export type SubagentDefaultStrategy =
  | 'free_first'
  | 'free_then_cheap'
  | 'cheap_workhorse'
  | 'workbuddy_or_workhorse';

/** Per-subagent default routing policy. */
export interface SubagentDefaultPolicy {
  strategy: SubagentDefaultStrategy;
  thinkingLevel?: ThinkingLevel;
}

/** User-defined subagent provider priority order. */
export interface ProviderPriorityConfig {
  enabled: boolean;
  order: string[];
}

export type QuotaTier =
  | 'daily_allowance'
  | 'free_credits'
  | 'paid_rolling'
  | 'paid_payg'
  | 'unavailable';

export interface TemporaryPriorityBoost {
  providerId: string;
  /** Additive temporary priority boost (capped to [1, 80]). */
  boost: number;
  level?: 'high' | 'max';
  reason?: string;
  createdAt: number;
  expiresAt?: number;
  sessionId?: string;
}

export interface ProviderComputedPriorityBreakdown {
  baseQuotaTierScore: number;
  reliabilityScore: number;
  urgencyBonus: number;
  costScore: number;
  manualPriorityBonus: number;
  modePreferenceBonus: number;
  temporaryBoostBonus: number;
  penalties: number;
}

export interface ProviderComputedPriority {
  /** 1-based rank among visible providers (sorted by routable DESC, score DESC). */
  rank: number;
  /** Current computed routing score (rounded to 1 decimal place). */
  score: number;
  quotaTier: QuotaTier;
  quotaTierLabel: string;
  reliable: boolean;
  routable: boolean;
  /** Net manual boost from Subagents Priority + Free First / Workhorse preference. */
  manualBoost: number;
  temporaryBoost?: number;
  temporaryBoostReason?: string;
  bestModelId?: string;
  breakdown: ProviderComputedPriorityBreakdown;
}

/** Contract UI v3.6 §1 — 4-layer context compactor configuration (mirrors hub/contextCompactor). */
export interface ContextCompactionConfig {
  enabled: boolean;
  highWaterTokens: number;
  lowWaterTokens: number;
  preserveRecentMessages: number;
  toolOutputMaxChars: number;
  cliSegmentMaxTurns: number;
  semanticSummaryEnabled: boolean;
}

export interface WorkbuddyCredentialManagerConflict {
  risk: boolean;
  targets: number;
}

export interface WorkbuddyCredentialHealth {
  status: 'healthy' | 'paused' | 'unknown' | 'cli_missing';
  cliInstalled: boolean;
  cliVersion?: string;
  lastVerifiedAt?: string;
  pausedReason?: string;
  lastErrorCode?: string | number;
  consecutiveFailures: number;
  /** Contract v1 §A — shared Windows Credential Manager conflict warning. */
  credentialManagerConflict?: WorkbuddyCredentialManagerConflict;
  warning?: string;
}

/** Contract P0 v1 §R3.1 — five-state WorkBuddy auth model. */
export type WorkbuddyAuthState =
  | 'disconnected'
  | 'unverified_local'
  | 'connected_verified'
  | 'auth_expired'
  | 'account_restricted';

export interface WorkbuddyAuthInfo {
  state: WorkbuddyAuthState;
  verifiedAt: string | null;
  lastAuthError?: string;
  lastErrorCode?: string | number;
}

export interface WorkbuddySourceState {
  enabled: boolean;
  /** Contract UI v3.7 §2 — regional edition selector (default 'cn'). */
  edition?: WorkbuddyEdition;
  /** Persisted WorkBuddy login status (synced with local auth cache). */
  loggedIn?: boolean;
  /** Contract P0 v1 §R3.1 — five-state auth info. */
  auth?: WorkbuddyAuthInfo;
  selectedModel: string;
  allowAutoModelSwitch: boolean;
  autoSwitchScope: 'per_task' | 'overwrite_default';
  allowedAutoModels: string[];
  maxTurns: number;
  creditFuseLimit: number;
  officialCredits: number | null;
  activeTaskSpentCredits: number;
  expiringSoon: Array<{ amount: number; daysLeft: number }>;
  quotaSource: 'oauth' | 'cli_frame' | 'local_ledger' | 'unconfigured';
  lastSyncAt: string | null;
  freeQuota?: WorkbuddyFreeQuota;
  credentialHealth?: WorkbuddyCredentialHealth;
  resetTimezone?: string;
}

export type CapsuleMetricId = 'auto' | 'rate' | 'quota' | 'today_tokens' | 'today_cost' | 'checkin';

/** REQ-022 — main-agent architecture control plane (HUD mirror). */
export type AgentArchitectureMode = 'solo' | 'auto' | 'demiurge' | 'orchestrator' | 'boss' | 'custom';
export type NonSoloArchitectureMode = Exclude<AgentArchitectureMode, 'solo'>;
export const AGENT_ARCHITECTURE_MODES: readonly AgentArchitectureMode[] = [
  'solo',
  'auto',
  'demiurge',
  'orchestrator',
  'boss',
  'custom',
];
export const DEFAULT_ARCHITECTURE_MODE: AgentArchitectureMode = 'demiurge';

export interface CustomArchitectureRule {
  version: 1;
  allowSubagents: boolean;
  allowDagOrchestrator: boolean;
  blindMainAgent: boolean;
  maxSubagentTurns?: number;
  allowedTiers?: string[];
  customPromptSnippet?: string;
}

export type AutoArchitectureLevel = 'light' | 'project';
export type AutoLevelReason = 'files' | 'verify' | 'dag' | 'request' | 'panel';

/** Auto level of one conversation (HUD mirror of the Hub's `sessionSettings[id].auto`). */
export interface AutoLevelState {
  level: AutoArchitectureLevel;
  pinned: boolean;
  reason: AutoLevelReason;
}

export interface ArchitectureState {
  mode: AgentArchitectureMode;
  previousNonSoloMode?: NonSoloArchitectureMode;
  customRule?: CustomArchitectureRule;
  strictRestrictions?: boolean;
}

export type PeerReviewerStrategy = 'different_provider' | 'higher_tier' | 'any_other_worker';
export type PeerReviewOnExhausted = 'escalate' | 'accept_with_warn' | 'fail';

export interface PeerReviewPolicy {
  enabled: boolean;
  maxRounds: 1 | 2;
  reviewerStrategy: PeerReviewerStrategy;
  maxReviewCostUsd: number;
  stopOnPassOrNoDiff: boolean;
  onExhausted: PeerReviewOnExhausted;
}

export function isAgentArchitectureMode(value: unknown): value is AgentArchitectureMode {
  return typeof value === 'string' && (AGENT_ARCHITECTURE_MODES as readonly string[]).includes(value);
}

export function normalizeHudArchitectureMode(value: unknown): AgentArchitectureMode {
  return isAgentArchitectureMode(value) ? value : DEFAULT_ARCHITECTURE_MODE;
}

export function createDefaultHudCustomRule(): CustomArchitectureRule {
  return { version: 1, allowSubagents: true, allowDagOrchestrator: true, blindMainAgent: false };
}

export function normalizeHudCustomRule(
  raw: unknown,
  base: CustomArchitectureRule = createDefaultHudCustomRule(),
): CustomArchitectureRule {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const out: CustomArchitectureRule = {
    version: 1,
    allowSubagents: typeof obj.allowSubagents === 'boolean' ? obj.allowSubagents : base.allowSubagents,
    allowDagOrchestrator:
      typeof obj.allowDagOrchestrator === 'boolean' ? obj.allowDagOrchestrator : base.allowDagOrchestrator,
    blindMainAgent: typeof obj.blindMainAgent === 'boolean' ? obj.blindMainAgent : base.blindMainAgent,
  };
  if (typeof obj.maxSubagentTurns === 'number' && Number.isFinite(obj.maxSubagentTurns)) {
    out.maxSubagentTurns = Math.min(100, Math.max(1, Math.round(obj.maxSubagentTurns)));
  } else if (base.maxSubagentTurns !== undefined) {
    out.maxSubagentTurns = base.maxSubagentTurns;
  }
  if (Array.isArray(obj.allowedTiers)) {
    const tiers = Array.from(
      new Set(obj.allowedTiers.filter((entry): entry is string => typeof entry === 'string').map((entry) => entry.trim()).filter(Boolean)),
    ).slice(0, 16);
    if (tiers.length > 0) out.allowedTiers = tiers;
  } else if (base.allowedTiers && base.allowedTiers.length > 0) {
    out.allowedTiers = [...base.allowedTiers];
  }
  if (typeof obj.customPromptSnippet === 'string') {
    const snippet = obj.customPromptSnippet.trim().slice(0, 2000);
    if (snippet) out.customPromptSnippet = snippet;
  } else if (typeof base.customPromptSnippet === 'string' && base.customPromptSnippet) {
    out.customPromptSnippet = base.customPromptSnippet;
  }
  return out;
}

export function createDefaultHudPeerReviewPolicy(): PeerReviewPolicy {
  return {
    enabled: false,
    maxRounds: 1,
    reviewerStrategy: 'different_provider',
    maxReviewCostUsd: 0.1,
    stopOnPassOrNoDiff: true,
    onExhausted: 'escalate',
  };
}

export function normalizeHudPeerReviewPolicy(raw: unknown): PeerReviewPolicy {
  const base = createDefaultHudPeerReviewPolicy();
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const rawRounds = typeof obj.maxRounds === 'number' && Number.isFinite(obj.maxRounds) ? obj.maxRounds : base.maxRounds;
  const maxRounds: 1 | 2 = Math.min(2, Math.max(1, Math.round(rawRounds))) === 2 ? 2 : 1;
  const rawCost =
    typeof obj.maxReviewCostUsd === 'number' && Number.isFinite(obj.maxReviewCostUsd)
      ? obj.maxReviewCostUsd
      : base.maxReviewCostUsd;
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : base.enabled,
    maxRounds,
    reviewerStrategy:
      obj.reviewerStrategy === 'different_provider' ||
      obj.reviewerStrategy === 'higher_tier' ||
      obj.reviewerStrategy === 'any_other_worker'
        ? obj.reviewerStrategy
        : base.reviewerStrategy,
    maxReviewCostUsd: Math.max(0, Math.min(1000, rawCost)),
    stopOnPassOrNoDiff:
      typeof obj.stopOnPassOrNoDiff === 'boolean' ? obj.stopOnPassOrNoDiff : base.stopOnPassOrNoDiff,
    onExhausted:
      obj.onExhausted === 'escalate' || obj.onExhausted === 'accept_with_warn' || obj.onExhausted === 'fail'
        ? obj.onExhausted
        : base.onExhausted,
  };
}

export interface HubState {
  version: 1;
  updatedAt: string;
  routing: {
    allowAgentPickEngine: boolean;
    lockedTarget: string;
    paidFamilyOrder?: 'workbuddy_first' | 'api_first';
    nativeTierFallbackMode?: 'passthrough_with_warning' | 'block';
    /** Temporary additive priority boosts (auto-expire via `expiresAt`). */
    temporaryBoosts?: TemporaryPriorityBoost[];
  };
  deepseek: { selectedModel: string; thinkingLevel: ThinkingLevel; balanceCny: number | null };
  /** Legacy CN mirror kept in sync with `workbuddySources['workbuddy-cn']`. */
  workbuddy: WorkbuddySourceState;
  /** Contract v1 §B — per-source WorkBuddy state (optional until integrated). */
  workbuddySources?: Record<WorkbuddySourceId, WorkbuddySourceState>;
  workbuddyActiveSource?: WorkbuddySourceId;
  providerSettings: Record<
    string,
    {
      selectedModel?: string;
      thinkingLevel?: ThinkingLevel;
      enabledFreeModels?: string[];
      modelWhitelist?: string[];
    }
  >;
  cooldowns: Record<string, CooldownEntry>;
  quotas: Record<string, ProviderQuotaSnapshot>;
  tasks: TaskSnapshot[];
  ui: { pinnedSlots: string[]; capsuleMetric?: CapsuleMetricId };
  subagentOverrides?: Record<string, SubagentOverridePolicy>;
  subagentDefaults?: Record<string, SubagentDefaultPolicy>;
  disabledProviders?: string[];
  /** REQ-055 — user-configured low-privacy provider IDs. */
  lowPrivacyProviders?: string[];
  /** REQ-055 — effective-state marker for session-scoped low-privacy disable. */
  lowPrivacyDisabledForSession?: boolean;
  providerPriority?: ProviderPriorityConfig;
  /** REQ-022 — main-agent architecture (optional for legacy persisted state). */
  architecture?: ArchitectureState;
  /** REQ-023 — bounded peer-review policy (optional for legacy persisted state). */
  peerReview?: PeerReviewPolicy;
  /** REQ-011 — local model idle auto-shutdown config (optional for legacy persisted state). */
  localModelLifecycle?: LocalModelIdleConfig;
  /** Persisted web access configuration (optional for legacy persisted state). */
  webAccess?: { enabled: boolean; allowLocalhost?: boolean; searchEngine?: 'auto' | 'google' | 'duckduckgo' };
  /** Authorized Agent Self-Tuning state (HUD-only mode toggle + proposals + rollback snapshots). */
  agentAutoTune?: AgentAutoTuneState;
  providerAvailability?: Record<string, ProviderAvailabilityRecord>;
  sessionSettings?: Record<string, { disabledProviders?: string[]; routing?: HubState['routing'] }>;
}

export type CapsuleVisualPhase =
  | 'idle'
  | 'running'
  | 'parallel'
  | 'waiting'
  | 'degraded'
  | 'anomaly_low'
  | 'anomaly_high'
  | 'settled';

export interface HudVisualTelemetry {
  phase: CapsuleVisualPhase;
  activeCount: number;
  anomalyLevel: 0 | 1 | 2 | 3 | 4 | 5 | 6;
  anomalyCount: number;
  routingLocked: boolean;
  hasPendingTodo: boolean;
  degradedReason?: 'fallback' | 'model_cooldown' | 'multiplier_drift';
  waitingSinceMs?: number;
  settledSeq?: number;
}

export const CAPSULE_VISUAL_PHASES: readonly CapsuleVisualPhase[] = [
  'idle',
  'running',
  'parallel',
  'waiting',
  'degraded',
  'anomaly_low',
  'anomaly_high',
  'settled',
];

export const WAITING_THRESHOLD_MS = 12_000;
export const SETTLED_DURATION_MS = 850;
export const SETTLED_MIN_RUN_MS = 400;

export function isCapsuleVisualPhase(value: unknown): value is CapsuleVisualPhase {
  return typeof value === 'string' && (CAPSULE_VISUAL_PHASES as readonly string[]).includes(value);
}

export function clampVisualCount(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(4, Math.floor(num));
}

/** Contract UI v3.4 §2.1 — HUD cumulative metric ranges (Asia/Shanghai dates). */
export type HudMetricRange = 'today' | 'yesterday' | '7d' | '30d';

export interface RangeMetricSummary {
  tokens: number;
  spendLabel: string;
  costUsd?: number;
  costCny?: number;
  creditsSpent?: number;
  window5hUnits?: number;
}

export interface HubWindowStats {
  overall: Record<HudMetricRange, RangeMetricSummary>;
  byProvider: Record<string, Record<HudMetricRange, RangeMetricSummary>>;
}

export type WindowStats = HubWindowStats;

export interface WorkbuddySourcePublicSnapshot {
  providerId: WorkbuddySourceId;
  label: string;
  edition: 'cn' | 'intl';
  loggedIn: boolean;
  profileDir: string;
  profileIsolated: boolean;
  resetTimezone: string;
  selectedModel: string;
  config?: unknown;
  quad?: unknown;
  models?: unknown;
  freeQuota?: WorkbuddyFreeQuota;
  credentialHealth?: WorkbuddyCredentialHealth;
  /** Contract P0 v1 §R3.1 — five-state auth info. */
  auth?: WorkbuddyAuthInfo;
}

export interface WorkbuddyCheckinStatePublic {
  sourceId: string;
  lastBizDate: string | null;
  status: string;
  lastAttemptAt: number | null;
  nextRetryAt: number | null;
  retryCountToday: number;
  lastErrorCode: string | null;
  running?: boolean;
}

export interface ProviderCheckinQuotaPublic {
  remaining: number;
  total: number;
  used?: number;
  planName?: string;
  updatedAt?: number;
}

export interface ProviderCheckinCapabilitiesPublic {
  supportsQuota: boolean;
  supportsCheckin: boolean;
  routable: boolean;
  engineKind?: 'cli' | 'none';
}

export interface ProviderCheckinStatePublic {
  providerId: string;
  accountKey: string;
  provider: string;
  region: string;
  label: string;
  loggedIn: boolean;
  loginStatus?: 'logged_in' | 'expired' | 'invalid' | 'missing' | 'unverified';
  routable: boolean;
  capabilities: ProviderCheckinCapabilitiesPublic;
  lastBizDate: string | null;
  status: string;
  lastAttemptAt: number | null;
  nextRetryAt: number | null;
  retryCountToday: number;
  lastErrorCode: string | null;
  running: boolean;
  quota: ProviderCheckinQuotaPublic | null;
}

/** Sanitized provider account slot (mirrors hub/types.ts; no credentials/paths). */
export interface ProviderAccountPublic {
  accountKey: string;
  providerId: string;
  accountId: string;
  label: string;
  active: boolean;
  /** Whether an isolated CLI profile for this account currently holds credentials. */
  hasAuth?: boolean;
}

export interface LocalModelIdleConfig {
  enabled: boolean;
  idleTimeoutMs: number;
  cliEnabled?: boolean;
  cliIdleTimeoutMs?: number;
  ideEnabled?: boolean;
  ideIdleTimeoutMs?: number;
}

export interface LocalModelProviderStatus {
  providerId: string;
  endpoint?: string;
  category?: 'local' | 'cli' | 'ide';
  models: string[];
  inFlight: number;
  lastActivityAt: number | null;
  lastUnloadAt: number | null;
  lastUnloadReason?: string;
  lastUnloadError?: string;
  hasManagedStopper: boolean;
  nextUnloadAt: number | null;
}

export interface LocalModelLifecyclePublicSnapshot {
  config: LocalModelIdleConfig;
  providers: LocalModelProviderStatus[];
  updatedAt: number;
}

export interface AdvisorPublicLeadScope {
  primarySessionId: string;
  allowedSessionIds: string[];
  enteredAt: string;
  workspaceId: string;
}

export interface AdvisorPublicManagerCounts {
  pending: number;
  claimed: number;
  terminal: number;
}

export interface AdvisorPublicManagerItem {
  itemId: string;
  directiveId: string;
  chainId: string;
  sessionId?: string;
  workspaceId: string;
  kind: 'task_packet';
  objective: string;
  acceptanceCriteria: string[];
  writeDomain: string;
  allowedPaths: string[];
  permissionMode: 'plan' | 'acceptEdits';
  snapshotHash: string;
  hopCount: number;
  maxHops: number;
  budget?: { maxCostUsd?: number; maxWallTimeMs?: number };
  targetDriver?: 'api_agent' | 'cli_subagent';
  status: 'pending' | 'claimed' | 'completed' | 'failed' | 'aborted';
  createdAt: string;
  updatedAt: string;
  claimedBy: string | null;
  claimedAt: string | null;
  factsSha256?: string | null;
  report?: {
    status: 'COMPLETED' | 'FAILED' | 'ABORTED';
    code?: string;
    summary: string;
    modifiedPaths?: string[];
    reportedAt: string;
  } | null;
  instructions: string[];
}

/** REQ-010 — sanitized public projection for Gemini-Advisor bridge / Gemini lead state. */
export interface AdvisorPendingConfirmationItem {
  directiveId: string;
  status: string;
  objective: string;
  writeDomain?: string;
  expiresAt?: string;
}

export interface AdvisorPublicSnapshot {
  initialized: boolean;
  enabled: boolean;
  connected: boolean;
  state: 'off' | 'idle' | 'running' | 'paused_kill_switch' | 'paused_circuit_breaker';
  workspaceId: string | null;
  allowWriteEdits: boolean;
  maxHops: number;
  allowUnattendedExecutor: boolean;
  managerMode: 'main_agent_required' | 'unattended_executor';
  consecutiveFailures: number;
  processedCount: number;
  activeDirectiveId: string | null;
  lastError: string | null;
  lastSnapshotDriftWarning: string | null;
  lastReport: { directiveId: string; status: string; at: string } | null;
  lastFactsPushAt: string | null;
  lastFactsPushError: string | null;
  facts: { factsId: string; factsSha256: string; generatedAt: string; ttlSec: number } | null;
  leadActive: boolean;
  leadScopes: AdvisorPublicLeadScope[];
  manager: AdvisorPublicManagerCounts;
  pendingManagerItems: AdvisorPublicManagerItem[];
  pendingManagerCount: number;
  /** REQ-047 — local proposals awaiting one-click user confirmation in HUD. */
  pendingConfirmationItems?: AdvisorPendingConfirmationItem[];
}

/** REQ-052 — HUD mirror of free-provider auth flow (see src/hub/freeProviderAuth.ts). */
export type HudFreeAuthFlowKind = 'oauth_pkce_loopback' | 'guided_console' | 'guided_template_console';

export interface HudFreeAuthExtraField {
  key: 'accountId';
  label: string;
  pattern: string;
}

export type HudFreeAuthPhase =
  | 'awaiting_user'
  | 'exchanging'
  | 'verifying'
  | 'enrolled'
  | 'failed'
  | 'cancelled'
  | 'timed_out';

export interface HudFreeAuthSession {
  sessionId: string;
  providerId: string;
  label: string;
  kind: HudFreeAuthFlowKind;
  phase: HudFreeAuthPhase;
  promptUser: boolean;
  steps: string[];
  extraFields?: HudFreeAuthExtraField[];
  expiresAt: number;
  errorCode?: string;
  errorMessage?: string;
  modelCount?: number;
}

/** REQ-054 — sanitized provider group runtime projection (ids/counts/timestamps only). */
export type ProviderEligibilityReason =
  | 'READY'
  | 'DISABLED'
  | 'DEEPSEEK_FORBIDDEN'
  | 'AUTH_REQUIRED'
  | 'UNCONFIGURED'
  | 'QUOTA_EXHAUSTED'
  | 'COOLDOWN_ACTIVE'
  | 'PAUSED';

export interface ProviderEligibility {
  providerId: string;
  eligible: boolean;
  reason: ProviderEligibilityReason;
  tierTag?: 'free_api' | 'free_cli_credits' | 'local';
  remainingRatio?: number;
  expiringCredit?: boolean;
  effectiveMaxConcurrency: number;
}

export type GroupJobStatus = 'queued' | 'running' | 'completed' | 'partial' | 'exhausted' | 'cancelled' | 'failed';

export interface GroupJobSnapshot {
  jobId: string;
  groupId: string;
  sessionId?: string;
  status: GroupJobStatus;
  total: number;
  done: number;
  failed: number;
  byProvider: Record<string, number>;
  inFlightByProvider?: Record<string, number>;
  createdAt: number;
  updatedAt: number;
}

export interface ProviderGroupRuntimeSnapshot {
  groupsHealth: Record<string, Record<string, { state: string; inFlight: number; cooldownUntil?: number }>>;
  eligibility: Record<string, ProviderEligibility>;
  activeJobs: GroupJobSnapshot[];
  recentJobs: GroupJobSnapshot[];
}

export interface HudTraeSelectorsStatus {
  path: string;
  loaded: boolean;
  ok: boolean;
  error: string | null;
  targetTitleKeywords: string[];
  counts: {
    newChat: number;
    chatInput: number;
    sendButton: number;
    stopButton: number;
    lastReply: number;
  };
  reloadedAt: number | null;
}

export interface HudTraeSubmissionStatus {
  taskId: string;
  status: string;
  summary: string;
  changedFiles: string[];
  verification: string;
  errorDetail: string;
  submittedAt: string;
}

export interface HudTraeSelfCheckResult {
  ok: boolean;
  checkedAt: number;
  cdp: { ok: boolean; error?: string; targetTitle?: string; targetUrl?: string; websocketUrl?: string };
  mcp: { ok: boolean; status?: number; tools?: string[]; error?: string };
  selectors: {
    ok: boolean;
    error?: string;
    path: string;
    counts?: HudTraeSelectorsStatus['counts'];
  };
}

export interface HudSwarmMemberSummary {
  name: string;
  role: string;
  provider?: string;
  tier: string;
  depth: 0 | 1;
  parentName?: string;
  readOnly: boolean;
  writeDomain: string;
  allowedPaths: string[];
  status: 'waiting' | 'working' | 'done' | 'blocked' | 'killed';
  currentActivity: string;
  turns: number;
  updatedAt: number;
  error?: string;
}

export interface HudSwarmMessage {
  seq: number;
  ts: number;
  from: string;
  to: string[];
  kind: string;
  text: string;
  artifacts?: string[];
}

export interface HudSwarmRunSummary {
  runId: string;
  sessionId: string;
  title: string;
  goal: string;
  status: 'running' | 'completed' | 'stopped' | 'failed' | 'timeout';
  policy: {
    exclusiveWrite: boolean;
    allowWorkerSpawn: boolean;
    maxParallel: number;
    maxMembers: number;
    maxMessages: number;
  };
  messageCount: number;
  maxMessages: number;
  createdAt: number;
  updatedAt: number;
  endedAt?: number;
  stopReason?: string;
  members: HudSwarmMemberSummary[];
  recentMessages: HudSwarmMessage[];
}

export interface HudSwarmSnapshot {
  activeRuns: HudSwarmRunSummary[];
  recentRuns: HudSwarmRunSummary[];
}

export interface HudTraeWorkerStatus {
  state: 'stopped' | 'idle' | 'running' | 'cooldown' | 'error';
  listening: boolean;
  singleFlight: true;
  bridgeUrl: string;
  cdpUrl: string;
  host: string;
  exePath: string;
  cdpPort: number;
  mcpPort: number;
  selectorsPath: string;
  lightweightMode: boolean;
  userDataDir?: string;
  extensionsDir?: string;
  hasLocalToken: boolean;
  tokenMasked: string;
  selectors: HudTraeSelectorsStatus;
  bridgeError: string | null;
  queueLength: number;
  activeTask: {
    taskId: string;
    providerId?: string;
    modelId?: string;
    startedAt: string;
    lastHeartbeatAt: string;
    stage: string;
    note?: string;
  } | null;
  cooldown: { until: string; reason: string; retryAfterSec?: number } | null;
  timeoutStreak: number;
  lastError: string | null;
  lastSubmission: HudTraeSubmissionStatus | null;
  lastLaunch: { pid: number | null; launchedAt: number; args: string[]; error?: string } | null;
  lastSelfCheck: HudTraeSelfCheckResult | null;
  lifecycleMode?: 'on_demand' | 'persistent';
  idleTtlMs?: number;
  offscreenWindow?: boolean;
  slimProfile?: boolean;
  profileSeedDir?: string;
  effectiveProfileDir?: string;
  effectiveExtensionsDir?: string;
  managedPid?: number | null;
  idleDeadlineAt?: string | null;
  lastIdleKill?: { at: string; pid: number | null; reason?: string } | null;
  lastColdStart?: { at: string; pid: number | null } | null;
}

export interface HubPublicSnapshot {
  version: 1;
  state: HubState;
  providers: VisibleProviderSummary[];
  tiers: Record<string, TierConfig>;
  cliReady: boolean;
  deepseekStats?: unknown;
  providerStats?: Record<string, ProviderStats>;
  /** Contract UI v3.4 §2.1 — multi-range cumulative tokens + spend summary. */
  windowStats?: HubWindowStats;
  /** contract_v2 §1 additions (optional so v1 snapshots stay assignable). */
  activeSubagents?: SubagentActivity[];
  errorAgentCount?: number;
  tokensPerSec?: number;
  lastSessionTopBurn?: { providerId: string; modelId: string; totalTokens: number; endedAt: number };
  /** contract_ui_v3.2 §3 — push-driven HUD visual telemetry (optional for legacy hubs). */
  visualState?: HudVisualTelemetry;
  /** Contract UI v3.6 §1 — 4-layer context compactor configuration. */
  compaction?: ContextCompactionConfig;
  /** Contract v1 §E — per-source WorkBuddy snapshot (optional until integrated). */
  workbuddySources?: Record<WorkbuddySourceId, WorkbuddySourcePublicSnapshot>;
  workbuddyActiveSource?: WorkbuddySourceId;
  /** Legacy active-source mirrors for back-compat. */
  workbuddyQuad?: unknown;
  workbuddyModels?: unknown;
  /** Check-in scheduler status (sanitized metadata only, never tokens). */
  workbuddyCheckinStates?: Record<string, WorkbuddyCheckinStatePublic>;
  /** Trae/Qoder provider quota + check-in status (sanitized metadata only, never tokens). */
  providerCheckins?: Record<string, ProviderCheckinStatePublic>;
  /** Provider account slots grouped by providerId (sanitized metadata only). */
  providerAccounts?: Record<string, ProviderAccountPublic[]>;
  /** Plan A Step 5 — bounded read-only Orchestrator summary. */
  orchestratorSummary?: OrchestratorSummary;
  /** REQ-011 — local model idle auto-shutdown status (optional for legacy hubs). */
  localModelsStatus?: LocalModelLifecyclePublicSnapshot;
  /** REQ-010 — Gemini-Advisor / Gemini-lead bridge summary (optional for legacy hubs). */
  advisor?: AdvisorPublicSnapshot;
  /** REQ-052 — active free-provider auth session (optional for legacy hubs). */
  freeAuthSession?: HudFreeAuthSession | null;
  /** REQ-054 — sanitized provider-group health/eligibility and job projection. */
  providerGroupRuntime?: ProviderGroupRuntimeSnapshot;
  /** REQ-056 — TRAE desktop IDE worker public status (token masked). */
  traeWorker?: HudTraeWorkerStatus;
  /** REQ-059 — Subject Harness Swarm active/recent runs snapshot. */
  swarm?: HudSwarmSnapshot;
}

export function isOrchestratorRunSummary(value: unknown): value is OrchestratorRunSummary {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const run = value as Partial<OrchestratorRunSummary>;
  return (
    typeof run.runId === 'string' &&
    run.runId.length > 0 &&
    typeof run.status === 'string' &&
    typeof run.done === 'boolean' &&
    typeof run.createdAt === 'number' &&
    typeof run.updatedAt === 'number' &&
    Boolean(run.stats) &&
    typeof run.stats === 'object' &&
    Boolean(run.tasks) &&
    typeof run.tasks === 'object' &&
    Array.isArray(run.workers)
  );
}

export function resolveOrchestratorSummary(
  snapshot: HubPublicSnapshot | null | undefined,
): OrchestratorSummary | undefined {
  if (!snapshot) return undefined;
  if (snapshot.orchestratorSummary && Array.isArray(snapshot.orchestratorSummary.runs)) {
    return snapshot.orchestratorSummary;
  }
  const derived = new Map<string, OrchestratorRunSummary>();
  for (const activity of snapshot.activeSubagents || []) {
    if (activity.source !== 'orchestrator') continue;
    const run = activity.orchestrator;
    if (!isOrchestratorRunSummary(run)) continue;
    derived.set(run.runId, run);
  }
  if (derived.size === 0) return undefined;
  const runs = Array.from(derived.values()).sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1;
    return b.updatedAt - a.updatedAt;
  });
  return {
    generatedAt: runs.reduce((max, run) => Math.max(max, run.updatedAt), 0),
    totalRuns: runs.length,
    activeRuns: runs.filter((run) => !run.done).length,
    runs,
  };
}

export function withResolvedOrchestratorSummary(
  snapshot: HubPublicSnapshot | null,
): HubPublicSnapshot | null {
  if (!snapshot) return null;
  const resolved = resolveOrchestratorSummary(snapshot);
  if (!resolved) return snapshot;
  if (snapshot.orchestratorSummary === resolved) return snapshot;
  return { ...snapshot, orchestratorSummary: resolved };
}

const HUD_LOW_BALANCE_CNY = 10;
const HUD_LOW_BALANCE_USD = 1;
const HUD_LOW_WORKBUDDY_CREDITS = 20;
const HUD_LOW_ROLLING_5H_PCT = 10;

function hudNormalizeCurrency(value: unknown): 'CNY' | 'USD' | 'CREDITS' | undefined {
  if (typeof value !== 'string') return undefined;
  const upper = value.trim().toUpperCase();
  if (upper === 'CNY' || upper === 'RMB' || upper === '\u00a5' || upper === '\uffe5') return 'CNY';
  if (upper === 'USD' || upper === '$') return 'USD';
  if (upper === 'CREDITS' || upper === 'CREDIT' || upper === 'PTS' || upper === 'POINTS') return 'CREDITS';
  return undefined;
}

function hudDefaultCurrency(providerId: string): 'CNY' | 'USD' | 'CREDITS' {
  const id = String(providerId || '').toLowerCase();
  if (id === 'workbuddy' || id.startsWith('workbuddy')) return 'CREDITS';
  if (id === 'deepseek' || id.startsWith('deepseek')) return 'CNY';
  return 'USD';
}

function hudFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function hudExtractDeepseekStatsBalance(
  deepseekStats: unknown,
): { balance: number; currency: 'CNY' | 'USD' | 'CREDITS' } | undefined {
  if (!deepseekStats || typeof deepseekStats !== 'object' || Array.isArray(deepseekStats)) return undefined;
  const root = deepseekStats as Record<string, unknown>;
  const balanceObj =
    root.balance && typeof root.balance === 'object' && !Array.isArray(root.balance)
      ? (root.balance as Record<string, unknown>)
      : root;
  const rawTotal = balanceObj.totalBalance ?? balanceObj.total_balance ?? balanceObj.balance;
  const parsed =
    typeof rawTotal === 'number'
      ? Number.isFinite(rawTotal)
        ? rawTotal
        : undefined
      : typeof rawTotal === 'string' && rawTotal.trim() !== '' && Number.isFinite(Number(rawTotal))
        ? Number(rawTotal)
        : undefined;
  if (parsed === undefined) return undefined;
  return { balance: parsed, currency: hudNormalizeCurrency(balanceObj.currency) ?? 'CNY' };
}

function hudExtractRolling5hPct(quota: Record<string, unknown>): number | undefined {
  const values: number[] = [];
  const clamp = (n: number): number => Math.min(100, Math.max(0, n));
  const pushPct = (value: unknown): void => {
    const n = hudFinite(value);
    if (n !== undefined) values.push(clamp(n));
  };
  const pushFraction = (value: unknown): void => {
    const n = hudFinite(value);
    if (n !== undefined) values.push(clamp(n * 100));
  };
  const pushRatio = (remaining: unknown, limit: unknown): void => {
    const r = hudFinite(remaining);
    const l = hudFinite(limit);
    if (r !== undefined && l !== undefined && l > 0) values.push(clamp((r / l) * 100));
  };
  for (const key of [
    'window5hRemainingPct',
    'window5hRemainingPercent',
    'remainingWindow5hPct',
    'remainingWindow5hPercent',
    'remaining5hPct',
    'remaining5hPercent',
    'rolling5hRemainingPct',
    'rolling5hRemainingPercent',
    'fiveHourRemainingPct',
    'fiveHourRemainingPercent',
  ]) {
    pushPct(quota[key]);
  }
  for (const key of [
    'window5hRemainingFraction',
    'remainingWindow5hFraction',
    'remaining5hFraction',
    'fiveHourRemainingFraction',
    'rolling5hRemainingFraction',
    'remainingFraction',
  ]) {
    pushFraction(quota[key]);
  }
  pushRatio(quota.window5hRemaining, quota.window5hLimit ?? quota.limit);
  pushRatio(quota.fiveHourRemaining, quota.fiveHourLimit ?? quota.window5hLimit ?? quota.limit);
  pushRatio(quota.rolling5hRemaining, quota.rolling5hLimit ?? quota.limit);
  pushRatio(
    quota.remaining5h,
    quota.window5hLimit ?? quota.fiveHourLimit ?? quota.rolling5hLimit ?? quota.limit,
  );
  for (const key of [
    'window5h',
    'rolling5hWindow',
    'fiveHourWindow',
    'window5hQuota',
    'rolling5h',
    'fiveHour',
    'rateLimitWindow',
  ]) {
    const nested = quota[key];
    if (!nested || typeof nested !== 'object' || Array.isArray(nested)) continue;
    const obj = nested as Record<string, unknown>;
    pushPct(obj.remainingPct);
    pushPct(obj.remainingPercent);
    pushFraction(obj.remainingFraction);
    pushRatio(obj.remaining, obj.limit ?? obj.max);
  }
  if (Array.isArray(quota.buckets)) {
    for (const item of quota.buckets) {
      if (!item || typeof item !== 'object') continue;
      const bucket = item as Record<string, unknown>;
      const id = String(bucket.id ?? bucket.bucketId ?? bucket.name ?? '').toLowerCase();
      if (!/(five.?hour|5.?h|rolling)/.test(id)) continue;
      pushPct(bucket.remainingPercent);
      pushPct(bucket.remainingPct);
      pushFraction(bucket.remainingFraction);
      pushRatio(bucket.remaining, bucket.limit);
    }
  }
  return values.length > 0 ? Math.min(...values) : undefined;
}

function hudCountLowQuotaIssues(snapshot: HubPublicSnapshot | null): number {
  if (!snapshot || typeof snapshot !== 'object') return 0;
  const state = snapshot.state;
  const quotasRaw =
    state && state.quotas && typeof state.quotas === 'object'
      ? (state.quotas as Record<string, unknown>)
      : {};
  const providers = Array.isArray(snapshot.providers) ? snapshot.providers : [];
  const providerList: Array<{ id: string; configured?: boolean }> = [];
  for (const provider of providers) {
    if (!provider || typeof provider !== 'object') continue;
    const id = (provider as { id?: unknown }).id;
    if (typeof id === 'string' && id) {
      providerList.push(provider as { id: string; configured?: boolean });
    }
  }
  const findProviderEntry = (providerId: string): { id?: string; configured?: boolean } | undefined =>
    providerList.find((entry) => entry.id === providerId) ??
    providerList.find((entry) => hudProviderIdsMatch(entry.id, providerId));
  const disabled = new Set<string>(
    Array.isArray(state?.disabledProviders)
      ? state.disabledProviders.filter((entry): entry is string => typeof entry === 'string')
      : [],
  );
  const isDisabled = (providerId: string): boolean =>
    disabled.has(providerId) || [...disabled].some((id) => hudProviderIdsMatch(id, providerId));
  const isEligible = (providerId: string): boolean => {
    if (!providerId || isDisabled(providerId)) return false;
    const entry = findProviderEntry(providerId);
    if (entry) return entry.configured !== false;
    return true;
  };
  const providerIds = new Set<string>();
  for (const id of Object.keys(quotasRaw)) providerIds.add(id);
  if (state?.deepseek && typeof state.deepseek.balanceCny === 'number') providerIds.add('deepseek');
  if (hudExtractDeepseekStatsBalance(snapshot.deepseekStats)) providerIds.add('deepseek');
  for (const sourceId of WORKBUDDY_SOURCE_IDS) {
    if (state?.workbuddySources?.[sourceId]) providerIds.add(sourceId);
    if (snapshot.workbuddySources?.[sourceId]) providerIds.add(sourceId);
  }
  if (state?.workbuddy) providerIds.add('workbuddy');
  const legacyQuad = (
    snapshot as HubPublicSnapshot & { workbuddyQuad?: { totalRemaining?: number | null } }
  ).workbuddyQuad;
  if (
    legacyQuad &&
    (legacyQuad.totalRemaining === null || typeof legacyQuad.totalRemaining === 'number')
  ) {
    providerIds.add('workbuddy');
  }
  const canonicalIds = new Set<string>();
  const seenProviderIds = new Set<string>();
  for (const id of providerIds) {
    let effective = id;
    if (isWorkbuddyProviderId(id)) {
      const src = sourceIdForHudWorkbuddy(id);
      if (src === WORKBUDDY_SOURCE_CN && providerIds.has(WORKBUDDY_SOURCE_CN)) {
        effective = WORKBUDDY_SOURCE_CN;
      } else if (src === WORKBUDDY_SOURCE_INTL && providerIds.has(WORKBUDDY_SOURCE_INTL)) {
        effective = WORKBUDDY_SOURCE_INTL;
      }
    }
    if (seenProviderIds.has(effective)) continue;
    seenProviderIds.add(effective);
    canonicalIds.add(effective);
  }

  let issues = 0;
  for (const providerId of canonicalIds) {
    if (!isEligible(providerId)) continue;
    const quotaValue = hudLookupProviderEntry(quotasRaw, providerId);
    const quota =
      quotaValue && typeof quotaValue === 'object' && !Array.isArray(quotaValue)
        ? (quotaValue as Record<string, unknown>)
        : undefined;
    const lowerId = providerId.toLowerCase();
    if (quota && quota.status === 'unconfigured') {
      const hasDeepseekFallback =
        lowerId === 'deepseek' &&
        (hudFinite(state?.deepseek?.balanceCny) !== undefined ||
          hudExtractDeepseekStatsBalance(snapshot.deepseekStats) !== undefined);
      if (!hasDeepseekFallback) continue;
    }
    const isWorkbuddy = isWorkbuddyProviderId(providerId);
    let balanceIssue = Boolean(quota && quota.status === 'exhausted');

    if (isWorkbuddy) {
      const sourceId = sourceIdForHudWorkbuddy(providerId);
      const wb =
        state?.workbuddySources?.[sourceId] ??
        (sourceId === WORKBUDDY_SOURCE_CN ? state?.workbuddy : undefined);
      const pubSource = snapshot.workbuddySources?.[sourceId];
      const pubQuad = pubSource?.quad as
        | { totalRemaining?: number | null; packages?: unknown[] }
        | undefined;
      const legacySourceQuad =
        sourceId === WORKBUDDY_SOURCE_CN
          ? ((
              snapshot as HubPublicSnapshot & {
                workbuddyQuad?: { totalRemaining?: number | null; packages?: unknown[] };
              }
            ).workbuddyQuad ?? undefined)
          : undefined;
      const quad = pubQuad ?? legacySourceQuad;
      const providerConfigured = findProviderEntry(providerId)?.configured === true;
      const rawSource: string = typeof wb?.quotaSource === 'string' ? String(wb.quotaSource) : '';
      const sourceConfigured = rawSource !== '' && rawSource !== 'unconfigured' && rawSource !== 'none';
      const quotaActive = Boolean(quota && quota.status !== 'unconfigured');
      if (sourceConfigured || wb?.enabled === true || quotaActive || providerConfigured || rawSource !== 'none') {
        const credits: number[] = [];
        const officialConfigured =
          typeof wb?.officialCredits === 'number' &&
          Number.isFinite(wb.officialCredits) &&
          (wb?.enabled === true || sourceConfigured || quotaActive || providerConfigured || rawSource !== 'none');
        if (officialConfigured) credits.push(wb.officialCredits as number);
        if (quota) {
          const qBalance = hudFinite(quota.balance);
          const qCurrency = hudNormalizeCurrency(quota.currency) ?? 'CREDITS';
          if (qBalance !== undefined) {
            if (qCurrency === 'CREDITS') credits.push(qBalance);
            else if (qCurrency === 'CNY' && qBalance < HUD_LOW_BALANCE_CNY) balanceIssue = true;
            else if (qCurrency === 'USD' && qBalance <= HUD_LOW_BALANCE_USD) balanceIssue = true;
          }
        }
        if (quad && typeof quad.totalRemaining === 'number' && Number.isFinite(quad.totalRemaining)) {
          const quadKnown =
            sourceConfigured ||
            quotaActive ||
            (typeof wb?.officialCredits === 'number' && Number.isFinite(wb.officialCredits)) ||
            quad.totalRemaining > 0 ||
            (Array.isArray(quad.packages) && quad.packages.length > 0);
          if (quadKnown) credits.push(quad.totalRemaining);
        }
        if (credits.some((value) => value <= HUD_LOW_WORKBUDDY_CREDITS)) balanceIssue = true;
      }
    } else {
      let balance = quota ? hudFinite(quota.balance) : undefined;
      let currency = quota ? hudNormalizeCurrency(quota.currency) : undefined;
      if (!currency) currency = hudDefaultCurrency(providerId);
      if (lowerId === 'deepseek') {
        if (balance === undefined && state?.deepseek) {
          const dsBalance = hudFinite(state.deepseek.balanceCny);
          if (dsBalance !== undefined) {
            balance = dsBalance;
            if (!quota || !hudNormalizeCurrency(quota.currency)) currency = 'CNY';
          }
        }
        if (balance === undefined) {
          const statsBalance = hudExtractDeepseekStatsBalance(snapshot.deepseekStats);
          if (statsBalance) {
            balance = statsBalance.balance;
            const quotaCurrency = quota ? hudNormalizeCurrency(quota.currency) : undefined;
            currency = quotaCurrency ?? statsBalance.currency;
          }
        }
      }
      if (balance !== undefined) {
        if (currency === 'CNY' && balance < HUD_LOW_BALANCE_CNY) balanceIssue = true;
        else if (currency === 'USD' && balance <= HUD_LOW_BALANCE_USD) balanceIssue = true;
        else if (currency === 'CREDITS' && balance <= HUD_LOW_WORKBUDDY_CREDITS) balanceIssue = true;
      }
    }
    if (balanceIssue) issues += 1;
    if (quota) {
      const pct = hudExtractRolling5hPct(quota);
      if (pct !== undefined && pct <= HUD_LOW_ROLLING_5H_PCT) issues += 1;
    }
  }
  return issues;
}

/**
 * Safe fallback when a legacy hub snapshot omits `visualState`.
 * Mirrors the §3 priority chain so older snapshots still render a sensible state.
 */
export function fallbackVisualState(snapshot: HubPublicSnapshot | null, now = 0): HudVisualTelemetry {
  const activeSubagents = snapshot?.activeSubagents ?? [];
  const liveSubagents = activeSubagents.filter((a) => a.status === 'running' || a.status === 'waiting');
  const runningTasks = (snapshot?.state?.tasks ?? []).filter((t) => t.status === 'running');
  const activeCount = liveSubagents.length || runningTasks.length;

  let anomalyCount = 0;
  let anomalyLevel = 0;
  for (const activity of activeSubagents) {
    if (activity.status === 'completed' || activity.status === 'aborted') continue;
    const anomaly = activity.anomaly;
    if (!anomaly) continue;
    if (typeof anomaly.displayUntil === 'number' && anomaly.displayUntil > 0 && now >= anomaly.displayUntil) continue;
    if (anomaly.severity === 'hanging' && typeof anomaly.flashUntil === 'number' && now >= anomaly.flashUntil) continue;
    anomalyCount += 1;
    const level =
      anomaly.severity === 'urgent_loop' || anomaly.severity === 'blocking'
        ? 4
        : anomaly.severity === 'hanging'
          ? 3
          : anomaly.severity === 'context'
            ? 2
            : 1;
    if (level > anomalyLevel) anomalyLevel = level;
  }
  const errorCount = Number(snapshot?.errorAgentCount ?? 0);
  if (errorCount > 0) {
    anomalyCount = Math.max(anomalyCount, errorCount);
    const errLevel = errorCount >= 2 ? 4 : 2;
    if (errLevel > anomalyLevel) anomalyLevel = errLevel;
  }
  anomalyCount = Math.max(0, anomalyCount);
  const lowQuotaIssues = hudCountLowQuotaIssues(snapshot);
  if (lowQuotaIssues > 0) {
    anomalyCount += lowQuotaIssues;
    if (anomalyLevel < 2) anomalyLevel = 2;
  } else if (anomalyLevel > 0 && anomalyLevel < 4 && anomalyCount >= 2) {
    anomalyLevel = 4;
  }

  const routing = snapshot?.state?.routing;
  const routingLocked = Boolean(routing && !routing.allowAgentPickEngine && routing.lockedTarget);
  const expiringSoon = [
    ...(snapshot?.state?.workbuddy?.expiringSoon ?? []),
    ...WORKBUDDY_SOURCE_IDS.flatMap((sourceId) => snapshot?.state?.workbuddySources?.[sourceId]?.expiringSoon ?? []),
  ];
  const hasPendingTodo = Boolean(
    expiringSoon.some((entry) => entry.daysLeft <= 7 && entry.amount > 0),
  );
  const cooldownActive = Object.values(snapshot?.state?.cooldowns ?? {}).some((c) => {
    const until = Date.parse(c.until);
    return Number.isFinite(until) && until > now;
  });
  const waiting = liveSubagents.some((a) => a.status === 'waiting');

  // Safe fallback settled detection: completed >= 400ms run ended within the
  // 850ms one-shot window (only when no higher-priority phase is active).
  let recentSettledAt: number | undefined;
  for (const activity of activeSubagents) {
    if (activity.status !== 'completed') continue;
    const endedAt = activity.endedAt;
    if (typeof endedAt !== 'number' || endedAt <= 0) continue;
    if (now < endedAt || now - endedAt >= SETTLED_DURATION_MS) continue;
    if (endedAt - activity.startedAt >= SETTLED_MIN_RUN_MS) {
      recentSettledAt = Math.max(recentSettledAt ?? 0, endedAt);
    }
  }
  for (const task of snapshot?.state?.tasks ?? []) {
    if (task.status !== 'completed' || !task.endedAt) continue;
    const startMs = Date.parse(task.startedAt);
    const endMs = Date.parse(task.endedAt);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
    if (now < endMs || now - endMs >= SETTLED_DURATION_MS) continue;
    if (endMs - startMs >= SETTLED_MIN_RUN_MS) {
      recentSettledAt = Math.max(recentSettledAt ?? 0, endMs);
    }
  }

  let phase: CapsuleVisualPhase = 'idle';
  if (anomalyLevel >= 4) phase = 'anomaly_high';
  else if (anomalyLevel >= 1) phase = 'anomaly_low';
  else if (activeCount > 0 && cooldownActive) phase = 'degraded';
  else if (activeCount > 0 && waiting) phase = 'waiting';
  else if (activeCount >= 2) phase = 'parallel';
  else if (activeCount === 1) phase = 'running';
  else if (recentSettledAt !== undefined) phase = 'settled';

  return {
    phase,
    activeCount,
    anomalyLevel: Math.min(6, Math.max(0, anomalyLevel)) as HudVisualTelemetry['anomalyLevel'],
    anomalyCount,
    routingLocked,
    hasPendingTodo,
    ...(phase === 'degraded' ? { degradedReason: 'model_cooldown' as const } : {}),
    ...(activeCount > 0 && waiting ? { waitingSinceMs: WAITING_THRESHOLD_MS } : {}),
    ...(phase === 'settled' && recentSettledAt !== undefined ? { settledSeq: recentSettledAt } : {}),
  };
}

/** Read the pushed `visualState` when present; otherwise derive a safe fallback. */
export function resolveVisualState(snapshot: HubPublicSnapshot | null, now = 0): HudVisualTelemetry {
  const raw =
    (snapshot as { visualState?: Partial<HudVisualTelemetry> } | null)?.visualState ??
    (snapshot as { state?: { visualState?: Partial<HudVisualTelemetry> } } | null)?.state?.visualState;
  if (raw && typeof raw === 'object' && isCapsuleVisualPhase((raw as { phase?: unknown }).phase)) {
    const activeCountRaw = Number(raw.activeCount);
    const activeCount = Number.isFinite(activeCountRaw) && activeCountRaw > 0 ? Math.floor(activeCountRaw) : 0;
    const anomalyLevelRaw = Number(raw.anomalyLevel);
    const anomalyLevel = Math.min(
      6,
      Math.max(0, Number.isFinite(anomalyLevelRaw) ? Math.floor(anomalyLevelRaw) : 0),
    ) as HudVisualTelemetry['anomalyLevel'];
    const anomalyCountRaw = Number(raw.anomalyCount);
    const anomalyCount = Math.max(
      0,
      Number.isFinite(anomalyCountRaw) ? Math.floor(anomalyCountRaw) : 0,
    );
    const phase = raw.phase as CapsuleVisualPhase;
    // `settled` is a one-shot 850ms state — any new live task or anomaly
    // immediately cancels it in favour of the freshly derived phase.
    if (phase === 'settled') {
      const live =
        (snapshot?.activeSubagents ?? []).some((a) => a.status === 'running' || a.status === 'waiting') ||
        (snapshot?.state?.tasks ?? []).some((t) => t.status === 'running');
      const hasErrors = Number(snapshot?.errorAgentCount ?? 0) > 0;
      if (live || hasErrors) return fallbackVisualState(snapshot, now);
    }
    return {
      phase,
      activeCount,
      anomalyLevel,
      anomalyCount,
      routingLocked: Boolean(raw.routingLocked),
      hasPendingTodo: Boolean(raw.hasPendingTodo),
      ...(raw.degradedReason ? { degradedReason: raw.degradedReason } : {}),
      ...(typeof raw.waitingSinceMs === 'number' ? { waitingSinceMs: raw.waitingSinceMs } : {}),
      ...(typeof raw.settledSeq === 'number' ? { settledSeq: raw.settledSeq } : {}),
    };
  }
  return fallbackVisualState(snapshot, now);
}

export interface HubFlashEvent {
  kind: 'fallback' | 'auto_model' | 'fuse' | 'warning' | 'login_success' | 'login_status';
  text: string;
  provider?: string;
  providerId?: string;
  sourceId?: WorkbuddySourceId;
  edition?: WorkbuddyEdition;
  status?: 'pending' | 'success' | 'error';
  message?: string;
  model?: string;
  timestamp: number;
}

export type WorkbuddyBadge = 'free_now' | 'pro_only' | 'beta' | 'new' | null;

export interface MergedWorkbuddyModel {
  id: string;
  label: string;
  multiplier: number;
  badge?: WorkbuddyBadge;
  iconKey?: string;
  source: 'preset' | 'local_cache' | 'cli' | 'custom';
  fetchedAt?: string;
  driftDetected?: boolean;
  driftReason?: string;
  enabled?: boolean;
  staleFreeBadge?: boolean;
  isCustom?: boolean;
  overridden?: boolean;
  exhaustedToday?: boolean;
  resetAt?: string;
  nearLimitWarned?: boolean;
  freeQuotaMode?: FreeQuotaMode;
  freeQuota?: FreeModelDailyQuota;
}

export interface WorkbuddyModelsSnapshot {
  selectedModelId: string;
  lastSyncedAt?: string;
  syncSource: 'preset' | 'local_cache' | 'cli';
  stale?: boolean;
  models: MergedWorkbuddyModel[];
  freeQuota?: WorkbuddyFreeQuota;
  freeQuotas?: Record<string, FreeModelDailyQuota>;
}

export interface WorkbuddyActionAlert {
  code: string;
  severity: 'info' | 'warn' | 'error';
  message: string;
  action?: string;
  modelId?: string;
  amberOnly?: boolean;
}

export interface WorkbuddyQuadState {
  version: 2;
  expiringSoonWindowHours: number;
  todayUsage: {
    date: string;
    inputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
    estimatedCreditsSpent: number;
  };
  checkin: {
    mode: 'client_link_only' | 'manual_link' | 'manual_api';
    serverVerified?: boolean;
    localDismissedDate?: string;
    lastAttemptAt?: string;
    blockedUntil?: string;
    lastError?: string;
    claimUrl?: string;
    endpoint?: string;
  };
  credentialHealth: {
    status: 'healthy' | 'paused' | 'unknown' | 'cli_missing';
    cliInstalled: boolean;
    cliVersion?: string;
    lastVerifiedAt?: string;
    pausedReason?: string;
    lastErrorCode?: string | number;
    consecutiveFailures: number;
    credentialManagerConflict?: WorkbuddyCredentialManagerConflict;
    warning?: string;
  };
  totalRemaining: number | null;
  expiringSoonCredits: number | null;
  billableTokens: number;
  cacheHitRate: number;
  actionAlerts: WorkbuddyActionAlert[];
  freeQuota?: WorkbuddyFreeQuota;
  freeQuotas?: Record<string, FreeModelDailyQuota>;
}

export interface WorkbuddyV2Snapshot {
  success?: boolean;
  models: WorkbuddyModelsSnapshot | null;
  quad: WorkbuddyQuadState;
  cliReady?: boolean;
  freeQuota?: WorkbuddyFreeQuota;
  freeQuotas?: Record<string, FreeModelDailyQuota>;
  freeQuotaAlerts?: WorkbuddyActionAlert[];
}

/** Effort values accepted by the legacy DeepSeek controls (order preserved). */
export const EFFORTS = ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export const HUD_BADGE_ID = 'agy-deepseek-hud';
export const HUD_POPOVER_ID = 'agy-deepseek-popover';
export const HUD_STYLE_ID = 'agy-deepseek-hud-style';

/** Contract v1 §5 `hub:*` invoke channel names. */
export const HUB_CHANNELS = {
  getState: 'hub:get-state',
  setRouting: 'hub:set-routing',
  setWorkbuddy: 'hub:set-workbuddy',
  setProviderSetting: 'hub:set-provider-setting',
  setPinnedSlots: 'hub:set-pinned-slots',
  setCapsuleMetric: 'hub:set-capsule-metric',
  refreshQuota: 'hub:refresh-quota',
  reloadConfig: 'hub:reload-config',
  abortTask: 'hub:abort-task',
  getTask: 'hub:get-task',
  sendTaskMessage: 'hub:send-task-message',
  getAnalytics: 'hub:get-analytics',
  abortActivity: 'hub:abort-activity',
  recoverActivity: 'hub:recover-activity',
  setActiveSubagent: 'hub:set-active-subagent',
  reconcileWorkbuddyCredits: 'hub:reconcile-workbuddy-credits',
  setProviderDisabled: 'hub:set-provider-disabled',
  setLowPrivacy: 'hub:set-low-privacy',
  setProviderPriority: 'hub:set-provider-priority',
  openProviderLogin: 'hub:open-provider-login',
  installWorkbuddyCli: 'hub:install-workbuddy-cli',
  workbuddySnapshot: 'hub:workbuddy-snapshot',
  workbuddyAction: 'hub:workbuddy-action',
  providerCheckinAction: 'hub:provider-checkin-action',
  updateProviderConfig: 'hub:update-provider-config',
  addProvider: 'hub:add-provider',
  deleteProvider: 'hub:delete-provider',
  discoverProviderModels: 'hub:discover-provider-models',
  testProviderConnection: 'hub:test-provider-connection',
  agyOfficialAction: 'hub:agy-official-action',
  refreshProviderPricing: 'hub:refresh-provider-pricing',
  setLocalModelIdle: 'hub:set-local-model-idle',
  setWebAccess: 'hub:set-web-access',
  openBrowserLogin: 'hub:open-browser-login',
  autoTune: 'hub:auto-tune',
  unloadLocalModel: 'hub:unload-local-model',
  traeWorkerAction: 'hub:trae-worker-action',
  advisorControl: 'hub:advisor-control',
} as const;

/** Every `hub:*` invoke action understood by the HUD. */
export type HubIpcAction =
  | 'get-state'
  | 'set-routing'
  | 'set-architecture'
  | 'advisor-control'
  | 'set-peer-review'
  | 'set-workbuddy'
  | 'set-provider-setting'
  | 'set-pinned-slots'
  | 'ack-provider-alerts'
  | 'recheck-provider'
  | 'set-capsule-metric'
  | 'refresh-quota'
  | 'reload-config'
  | 'abort-task'
  | 'get-task'
  | 'send-task-message'
  | 'get-analytics'
  | 'abort-activity'
  | 'recover-activity'
  | 'set-active-subagent'
  | 'set-subagent-override'
  | 'set-provider-priority'
  | 'get-icon'
  | 'reconcile-workbuddy-credits'
  | 'set-provider-disabled'
  | 'set-low-privacy'
  | 'open-provider-login'
  | 'install-workbuddy-cli'
  | 'workbuddy-snapshot'
  | 'workbuddy-action'
  | 'provider-checkin-action'
  | 'update-provider-config'
  | 'add-provider'
  | 'delete-provider'
  | 'discover-provider-models'
  | 'test-provider-connection'
  | 'agy-official-action'
  | 'refresh-provider-pricing'
  | 'set-local-model-idle'
  | 'set-web-access'
  | 'open-browser-login'
  | 'auto-tune'
  | 'unload-local-model'
  | 'trae-worker-action'
  | 'swarm-action';

export function hubIpcChannel(name: HubIpcAction): string {
  return `hub:${name}`;
}

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function esc(value: unknown): string {
  return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, (ch) => ESCAPES[ch]!);
}

export function formatTokens(value: number): string {
  const n = Number.isFinite(value) && value >= 0 ? value : 0;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1).replace(/\.0$/, '')}k`;
  return String(n);
}

export function currencySymbol(currency: string | null): string {
  switch ((currency || '').toUpperCase()) {
    case 'CNY':
      return '\u00a5';
    case 'USD':
      return '$';
    case 'EUR':
      return '\u20ac';
    default:
      return currency ? `${currency} ` : '';
  }
}

export function balanceText(balance: BalanceSummary | null): string {
  if (!balance || !balance.isAvailable) return '--';
  if (balance.totalBalance === null || balance.totalBalance === undefined) return '--';
  return `${currencySymbol(balance.currency)}${balance.totalBalance}`;
}

export function cacheRate(hit: number, miss: number): string {
  const denominator = hit + miss;
  if (denominator <= 0) return '\u2014';
  return `${Math.round((hit / denominator) * 100)}%`;
}

/** "2m10s" / "45s" / "0s" countdown for a cooldown `until` ISO timestamp. */
export function formatCountdown(until: string | undefined, now: number): string {
  if (!until) return '';
  const target = Date.parse(until);
  if (!Number.isFinite(target)) return '';
  const sec = Math.max(0, Math.round((target - now) / 1000));
  if (sec <= 0) return '';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h}h${String(m % 60).padStart(2, '0')}m`;
  }
  return m > 0 ? `${m}m${String(s).padStart(2, '0')}s` : `${s}s`;
}

export function isCoolingDown(until: string | undefined, now: number): boolean {
  if (!until) return false;
  const target = Date.parse(until);
  return Number.isFinite(target) && target > now;
}

/** Trim a long model / provider id into a capsule-sized short name. */
export function shortName(value: string | undefined, max = 14): string {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const tail = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
  return tail.length > max ? `${tail.slice(0, max - 1)}\u2026` : tail;
}

export function providerIcon(id: string): string {
  switch (id) {
    case 'deepseek':
      return '\u{1F433}';
    case 'workbuddy':
    case 'workbuddy-cn':
    case 'workbuddy-intl':
      return '\u{1F4BC}';
    case 'openrouter_free':
      return '\u{1F9ED}';
    case 'google_gemini':
      return '\u2726';
    case 'zhipu':
      return '\u{1F9E0}';
    case 'dashscope':
      return '\u2601';
    case 'minimax':
      return '\u{1F3B5}';
    case 'openai':
      return '\u{1F916}';
    case 'anthropic':
      return '\u{1F9E0}';
    case 'trae':
    case 'trae-cn':
    case 'trae-global':
      return '\u25B6';
    case 'qoder':
    case 'qoder-cn':
    case 'qoder-global':
      return '\u2B22';
    case 'ollama':
      return '\u{1F999}';
    default:
      return '\u{1F50C}';
  }
}

/** REQ-041 — friendly provider label (incl. WorkBuddy/Trae/Qoder source ids) for task rows/detail. */
export function providerDisplayLabel(id: string | undefined, fallback?: string): string {
  const raw = String(id || '').trim();
  const lower = raw.toLowerCase();
  if (!raw) return fallback || 'Unknown provider';
  if (isWorkbuddyProviderId(raw)) return labelForHudWorkbuddySource(raw);
  switch (lower) {
    case 'deepseek':
      return 'DeepSeek';
    case 'google_gemini':
      return 'Gemini';
    case 'openai':
      return 'OpenAI';
    case 'anthropic':
      return 'Anthropic';
    case 'openrouter':
      return 'OpenRouter';
    case 'openrouter_free':
      return 'OpenRouter Free';
    case 'zhipu':
      return 'Zhipu';
    case 'dashscope':
      return 'DashScope';
    case 'minimax':
      return 'MiniMax';
    case 'ollama':
      return 'Ollama';
    case 'trae':
      return 'Trae';
    case 'trae-cn':
      return 'Trae CN';
    case 'trae-global':
      return 'Trae Global';
    case 'qoder':
      return 'Qoder';
    case 'qoder-cn':
      return 'Qoder CN';
    case 'qoder-global':
      return 'Qoder Global';
    default:
      return fallback || raw;
  }
}

export function providerShortLabel(id: string, label?: string): string {
  switch (id) {
    case 'deepseek':
      return 'DS';
    case 'workbuddy':
    case 'workbuddy-cn':
    case 'workbuddy-intl':
      return 'WB';
    case 'openrouter_free':
      return 'OR';
    case 'google_gemini':
      return 'Gem';
    case 'zhipu':
      return 'GLM';
    case 'dashscope':
      return 'Qwen';
    case 'minimax':
      return 'Mini';
    default:
      return shortName(label || id, 6) || id;
  }
}

/**
 * Contract UI v1 §1.2 — canonical ordering of preset providers that are
 * eligible for a floating dock button. Unconfigured presets are hidden and
 * non-preset providers never receive a dock button.
 */
export const PRESET_DOCK_PROVIDER_IDS = [
  'deepseek',
  'google_gemini',
  'openai',
  'anthropic',
  'openrouter_free',
  'openrouter',
  'zhipu',
  'dashscope',
  'minimax',
  'workbuddy-cn',
  'workbuddy-intl',
  'workbuddy',
  'ollama',
] as const;

/** True when `id` is one of the preset dock-eligible providers. */
export function isPresetDockProvider(id: string): boolean {
  return (PRESET_DOCK_PROVIDER_IDS as readonly string[]).includes(id);
}

/** Providers that have an official login / API key page (mirrors backend allowlist). */
export const PROVIDER_LOGIN_IDS = new Set<string>([
  'deepseek',
  'workbuddy',
  'workbuddy-cn',
  'workbuddy-intl',
  'openrouter',
  'openrouter_free',
  'google_gemini',
  'openai',
  'anthropic',
  'zhipu',
  'dashscope',
  'minimax',
  'ollama',
]);

export function hasProviderLoginUrl(providerId: string): boolean {
  return PROVIDER_LOGIN_IDS.has(providerId);
}

/**
 * Short monogram fallback shown while an online brand icon is loading (or if
 * it fails to resolve). Kept to 1–2 glyphs so it fits a 42px squircle.
 */
export function providerMonogram(id: string, label?: string): string {
  switch (id) {
    case 'overview':
      return 'AG';
    case 'deepseek':
      return 'DS';
    case 'google_gemini':
      return 'GM';
    case 'openai':
      return 'AI';
    case 'anthropic':
      return 'AN';
    case 'openrouter_free':
    case 'openrouter':
      return 'OR';
    case 'zhipu':
      return 'GL';
    case 'dashscope':
      return 'QW';
    case 'minimax':
      return 'MM';
    case 'workbuddy':
    case 'workbuddy-cn':
    case 'workbuddy-intl':
      return 'WB';
    case 'ollama':
      return 'OL';
    default: {
      const short = providerShortLabel(id, label);
      return short.slice(0, 2).toUpperCase() || '?';
    }
  }
}

/** Brand accent color used for the monogram fallback + status dot tinting. */
export function providerAccentColor(id: string): string {
  switch (id) {
    case 'overview':
      return '#8b5cf6';
    case 'deepseek':
      return '#4d6bfe';
    case 'google_gemini':
      return '#4285f4';
    case 'openai':
      return '#10a37f';
    case 'anthropic':
      return '#d97757';
    case 'openrouter_free':
    case 'openrouter':
      return '#6467f2';
    case 'zhipu':
      return '#3859ff';
    case 'dashscope':
      return '#615ced';
    case 'minimax':
      return '#f23f5d';
    case 'workbuddy':
    case 'workbuddy-cn':
    case 'workbuddy-intl':
      return '#0052d9';
    case 'ollama':
      return '#111827';
    default:
      return '#71717a';
  }
}
