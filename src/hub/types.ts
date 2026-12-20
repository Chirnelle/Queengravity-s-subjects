/**
 * Core data contracts for the Unified Subagent Hub (Contract v1 §2, v2 §1).
 * Pure types + a few tiny helpers; no I/O, no Electron.
 */
import type {
  HudDegradedReason,
  HudVisualSignals,
  HudVisualTelemetry,
} from './hudVisualState';
import type { ContextCompactionConfig } from './contextCompactor';
import type { ProviderCheckinStatePublic } from './providers/types';
export type {
  CapsuleVisualPhase,
  HudDegradedReason,
  HudVisualSignals,
  HudVisualTelemetry,
} from './hudVisualState';
export type { ContextCompactionConfig } from './contextCompactor';

export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high';

export type ApiFormat = 'openai' | 'anthropic' | 'google' | 'ollama' | 'auto';

/** REQ-017 §4.2 — price metadata: canonical USD/1M + official display currency. */
export type PriceCurrency = 'USD' | 'CNY';
export type PriceSource = 'manual' | 'provider_api' | 'models_dev' | 'official_web' | 'builtin';
export type ProviderSource = 'builtin' | 'custom_config' | 'custom_models';

export type ThinkingMapping =
  | { kind: 'model_switch'; off: string; low?: string; medium?: string; high: string }
  | { kind: 'field'; field: string; map: Record<ThinkingLevel, unknown> }
  | { kind: 'none' };

export interface ProviderModelSpec {
  id: string;
  context_window: number;
  is_free?: boolean;
  /** Canonical USD per 1M tokens (never display currency). */
  price_per_1m_in?: number;
  price_per_1m_out?: number;
  /** REQ-017 §4.2 — optional additive metadata; all optional for compatibility. */
  price_per_1m_cache_read?: number;
  price_currency?: PriceCurrency;
  price_raw_in?: number;
  price_raw_out?: number;
  price_source?: PriceSource;
  price_source_url?: string;
  price_updated_at?: string;
}

export type ProviderDriver = 'api_agent' | 'cli_subagent';
export type QuotaDriver = 'balance_api' | 'rate_limit' | 'local_ledger' | 'oauth_credits';

export interface ProviderConfig {
  id: string;
  label?: string;
  driver: ProviderDriver;
  quota_driver: QuotaDriver;
  api_format?: ApiFormat;
  base_url?: string;
  api_key_ref?: string;
  /** Contract UI v3.7 §1 — legacy plaintext API key (auto-migrated to apiKeyEnc). */
  apiKey?: string;
  /** Contract UI v3.7 §1 — DPAPI/safeStorage encrypted API key ("dpapi:<base64>"). */
  apiKeyEnc?: string;
  thinking_mapping?: ThinkingMapping;
  cli_command?: string;
  dynamic_models?: boolean;
  category?: ProviderCategory;
  /** Contract v1 §B — WorkBuddy virtual source edition (`cn` | `intl`). */
  workbuddySource?: 'cn' | 'intl';
  /** Contract v1 §B — daily free-quota reset timezone (IANA or UTC). */
  resetTimezone?: string;
  /** Contract v1 §B — optional isolated profile directory name override. */
  profileDirName?: string;
  /** REQ-017 §1.1 — set on providers created via `+ Add Provider` (or promoted). */
  userAdded?: boolean;
  models: ProviderModelSpec[];
}

export interface ProvidersConfigFile {
  version: 1;
  providers: ProviderConfig[];
}

export interface TierConfig {
  label: string;
  chain: string[];
  fallback_on: string[];
  max_context_pct?: number;
  timeout_ms?: number;
  max_steps?: number;
}

export interface TiersConfigFile {
  version: 1;
  tiers: Record<string, TierConfig>;
}

export interface CooldownEntry {
  until: string;
  reason: string;
  retryAfterSec?: number;
}

export type TaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'aborted' | 'interrupted';

export type HubToolName = 'offload_fast_task' | 'delegate_heavy_subagent';

export interface TaskSnapshot {
  taskId: string;
  tool: HubToolName;
  status: TaskStatus;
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
  /** WorkBuddy credit accounting source for this task (P1 §3). */
  creditSource?: 'jsonl_ledger' | 'jsonl_missing' | 'stream_json';
  cwd?: string;
  /** Contract UI v3.6 §1 — context compaction observability. */
  compactionCount?: number;
  savedTokensEst?: number;
  logs: string[];
  error?: string;
}

export type WorkbuddyFreeQuotaSource = 'local_cache' | 'cli' | 'reconcile' | 'unavailable';

export const WORKBUDDY_EDITIONS = ['cn', 'intl', 'cloudhosted', 'selfhosted', 'iOA'] as const;

export type WorkbuddyEdition = (typeof WORKBUDDY_EDITIONS)[number];

/** Contract v1 §A — dual WorkBuddy virtual source ids. */
export const WORKBUDDY_SOURCE_CN = 'workbuddy-cn' as const;
export const WORKBUDDY_SOURCE_INTL = 'workbuddy-intl' as const;
export const WORKBUDDY_SOURCE_IDS = [WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL] as const;
export type WorkbuddySourceId = (typeof WORKBUDDY_SOURCE_IDS)[number];

export const WORKBUDDY_PERMISSION_MODES = [
  'acceptEdits',
  'bypassPermissions',
  'default',
  'plan',
  'dontAsk',
  'auto',
] as const;
export type WorkbuddyPermissionMode = (typeof WORKBUDDY_PERMISSION_MODES)[number];

export function normalizeWorkbuddyEdition(value: unknown): WorkbuddyEdition {
  if (typeof value !== 'string') return 'cn';
  const trimmed = value.trim();
  if (trimmed === 'intl' || trimmed === 'external') return 'intl';
  if (trimmed === 'cloudhosted') return 'cloudhosted';
  if (trimmed === 'selfhosted') return 'selfhosted';
  if (trimmed === 'iOA' || trimmed.toLowerCase() === 'ioa') return 'iOA';
  return 'cn';
}

export interface WorkbuddyFreeQuota {
  remainingPercent: number | null;
  used?: number;
  limit?: number;
  source: WorkbuddyFreeQuotaSource;
}

/** WorkBuddy CLI model routing metadata (Contract UI v3.3 §1.1). */
export type WorkbuddyRoutingBadge = 'free_now' | 'pro_only' | 'beta' | 'new' | null;

export interface WorkbuddyRoutingModel {
  id: string;
  multiplier: number;
  badge?: WorkbuddyRoutingBadge;
  driftDetected?: boolean;
  enabled?: boolean;
  /** Contract UI v3.4 §1.2 — free-quota stoploss fields merged from the quota engine. */
  exhaustedToday?: boolean;
  resetAt?: string;
  nearLimitWarned?: boolean;
  freeQuotaMode?: 'server_exact' | 'learned_estimate' | 'uncalibrated';
}

/** Maximum WorkBuddy multiplier routed through the low-cost Workhorse tier. */
export const WORKBUDDY_LOW_COST_MAX_MULTIPLIER = 0.35;

/**
 * Canonical routing target used across persistence, planning, policy and HUD.
 * `auto`/null/empty explicitly unlock routing; legacy `workbuddy_cli` maps to the
 * `cheap_workhorse` tier. WorkBuddy aliases are canonicalized for matching while
 * the legacy wildcard `workbuddy` stays intact.
 */
export type RoutingTargetErrorCode = 'invalid_locked_target' | 'unknown_locked_target';

export interface RoutingTargetParseResult {
  ok: boolean;
  canonical: string;
  isUnlock: boolean;
  error?: RoutingTargetErrorCode;
  hint?: string;
}

export interface RoutingTargetConfigContext {
  providers?: ReadonlyArray<{ id: string }>;
  tiers?: Record<string, unknown>;
}

const INVALID_ROUTING_TARGET_HINT =
  'Use null, "auto", or an empty string to unlock routing; otherwise pick a tier (free_first | cheap_workhorse), a WorkBuddy selector (workbuddy | workbuddy-cn | workbuddy-intl), or a provider/provider:model target.';

export function normalizeRoutingTarget(target: string | null | undefined): string {
  if (target === null || target === undefined) return 'auto';
  if (typeof target !== 'string') return 'auto';
  const raw = target.trim();
  if (!raw) return 'auto';
  const lower = raw.toLowerCase();
  if (lower === 'auto' || lower === 'unlock' || lower === 'none') return 'auto';
  if (lower === 'workbuddy_cli') return 'cheap_workhorse';
  if (lower === 'tier:free_first') return 'free_first';
  if (lower === 'tier:cheap_workhorse') return 'cheap_workhorse';
  if (lower === 'tier:free_then_cheap') return 'free_then_cheap';
  if (lower === 'free_first' || lower === 'cheap_workhorse' || lower === 'free_then_cheap')
    return lower;
  if (lower === 'wb-cn' || lower === 'workbuddy_cn' || lower === 'workbuddy:cn') return 'workbuddy-cn';
  if (lower === 'wb-intl' || lower === 'workbuddy_intl' || lower === 'workbuddy:intl')
    return 'workbuddy-intl';
  if (lower === 'ds') return 'deepseek';
  if (lower.startsWith('ds:')) return `deepseek:${raw.slice(3)}`;
  return raw;
}

export function parseRoutingTargetInput(input: unknown): RoutingTargetParseResult {
  if (input === null || input === undefined) {
    return { ok: true, canonical: 'auto', isUnlock: true };
  }
  if (typeof input !== 'string') {
    return {
      ok: false,
      canonical: '',
      isUnlock: false,
      error: 'invalid_locked_target',
      hint: 'lockedTarget must be a string or null (null, "", and "auto" unlock routing).',
    };
  }
  const raw = input.trim();
  if (!raw) return { ok: true, canonical: 'auto', isUnlock: true };
  if (raw.length > 200 || /[\u0000-\u001f\u007f]/.test(raw)) {
    return {
      ok: false,
      canonical: '',
      isUnlock: false,
      error: 'invalid_locked_target',
      hint: INVALID_ROUTING_TARGET_HINT,
    };
  }
  const canonical = normalizeRoutingTarget(raw);
  if (canonical === 'auto') return { ok: true, canonical: 'auto', isUnlock: true };
  if (raw.startsWith(':') || raw.endsWith(':') || raw.includes('::')) {
    return {
      ok: false,
      canonical: '',
      isUnlock: false,
      error: 'invalid_locked_target',
      hint: INVALID_ROUTING_TARGET_HINT,
    };
  }
  return { ok: true, canonical, isUnlock: false };
}

/** Validate a routing target against the known provider/tier configs when available. */
export function validateRoutingTargetInput(
  input: unknown,
  ctx?: RoutingTargetConfigContext,
): RoutingTargetParseResult {
  const parsed = parseRoutingTargetInput(input);
  if (!parsed.ok || parsed.isUnlock || !ctx) return parsed;
  const canonical = parsed.canonical;
  const lower = canonical.toLowerCase();
  if (
    lower === 'free_first' ||
    lower === 'cheap_workhorse' ||
    lower === 'free_then_cheap' ||
    lower === 'workbuddy_or_workhorse'
  ) {
    return parsed;
  }
  const tierId = lower.startsWith('tier:') ? canonical.slice('tier:'.length).trim() : canonical;
  if (tierId && ctx.tiers && Object.prototype.hasOwnProperty.call(ctx.tiers, tierId)) {
    return parsed;
  }
  const colon = canonical.indexOf(':');
  const prefix = (colon > 0 ? canonical.slice(0, colon) : canonical).trim();
  const prefixLower = prefix.toLowerCase();
  const knownWorkbuddy =
    prefixLower === 'workbuddy' ||
    prefixLower === 'workbuddy-cn' ||
    prefixLower === 'workbuddy-intl' ||
    prefixLower === 'workbuddy_cn' ||
    prefixLower === 'workbuddy_intl' ||
    prefixLower === 'wb-cn' ||
    prefixLower === 'wb-intl' ||
    prefixLower === 'cn' ||
    prefixLower === 'intl' ||
    prefixLower === 'deepseek' ||
    prefixLower === 'ds';
  if (knownWorkbuddy) return parsed;
  if (canonical.startsWith('models/')) return parsed;
  if (ctx.providers && ctx.providers.length > 0) {
    if (ctx.providers.some((p) => p.id === prefix)) return parsed;
    return {
      ok: false,
      canonical: '',
      isUnlock: false,
      error: 'unknown_locked_target',
      hint: `Unknown routing target "${canonical}". ${INVALID_ROUTING_TARGET_HINT}`,
    };
  }
  return parsed;
}

/**
 * Backward compatibility (Contract UI v3.3 §1.1): the standalone WorkBuddy CLI
 * tier/lock was merged into `cheap_workhorse`.
 */
export function normalizeLockedTarget(target: string): string {
  if (typeof target !== 'string') return target;
  const parsed = parseRoutingTargetInput(target);
  return parsed.ok ? parsed.canonical : target.trim();
}

export interface ProviderQuotaSnapshot {
  providerId: string;
  driver: string;
  status: 'ok' | 'warn' | 'cooldown' | 'unconfigured' | 'cli_missing';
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
  lastProbeError?: string;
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
  /** Contract v1 §B — per-source free-quota reset timezone. */
  resetTimezone?: string;
  /** Optional WorkBuddy CLI permission mode override for this source. */
  permissionMode?: WorkbuddyPermissionMode;
}

export type CapsuleMetricId = 'auto' | 'rate' | 'quota' | 'today_tokens' | 'today_cost' | 'checkin';

/** REQ-022 — main-agent architecture control plane (Batch 1 skeleton). */
export type AgentArchitectureMode = 'solo' | 'demiurge' | 'orchestrator' | 'boss' | 'custom';
export type NonSoloArchitectureMode = Exclude<AgentArchitectureMode, 'solo'>;
export const AGENT_ARCHITECTURE_MODES: readonly AgentArchitectureMode[] = [
  'solo',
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

export interface ArchitectureState {
  mode: AgentArchitectureMode;
  previousNonSoloMode?: NonSoloArchitectureMode;
  customRule?: CustomArchitectureRule;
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

export const PEER_REVIEW_STRATEGIES: readonly PeerReviewerStrategy[] = [
  'different_provider',
  'higher_tier',
  'any_other_worker',
];
export const PEER_REVIEW_ON_EXHAUSTED: readonly PeerReviewOnExhausted[] = [
  'escalate',
  'accept_with_warn',
  'fail',
];
export const MAX_CUSTOM_PROMPT_SNIPPET_LENGTH = 2000;

export function normalizeAgentArchitectureMode(value: unknown): AgentArchitectureMode | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return (AGENT_ARCHITECTURE_MODES as readonly string[]).includes(normalized)
    ? (normalized as AgentArchitectureMode)
    : null;
}

export function normalizeNonSoloArchitectureMode(value: unknown): NonSoloArchitectureMode | null {
  const mode = normalizeAgentArchitectureMode(value);
  return mode && mode !== 'solo' ? mode : null;
}

export function createDefaultCustomArchitectureRule(): CustomArchitectureRule {
  return { version: 1, allowSubagents: true, allowDagOrchestrator: true, blindMainAgent: false };
}

export function normalizeCustomArchitectureRule(
  raw: unknown,
  base: CustomArchitectureRule = createDefaultCustomArchitectureRule(),
): CustomArchitectureRule {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const out: CustomArchitectureRule = {
    version: 1,
    allowSubagents: typeof obj.allowSubagents === 'boolean' ? obj.allowSubagents : base.allowSubagents,
    allowDagOrchestrator:
      typeof obj.allowDagOrchestrator === 'boolean' ? obj.allowDagOrchestrator : base.allowDagOrchestrator,
    blindMainAgent: typeof obj.blindMainAgent === 'boolean' ? obj.blindMainAgent : base.blindMainAgent,
  };
  if (obj.maxSubagentTurns === null) {
    /* explicit clear */
  } else if (obj.maxSubagentTurns !== undefined) {
    if (typeof obj.maxSubagentTurns === 'number' && Number.isFinite(obj.maxSubagentTurns)) {
      out.maxSubagentTurns = Math.min(100, Math.max(1, Math.round(obj.maxSubagentTurns)));
    } else if (base.maxSubagentTurns !== undefined) {
      out.maxSubagentTurns = base.maxSubagentTurns;
    }
  } else if (base.maxSubagentTurns !== undefined) {
    out.maxSubagentTurns = base.maxSubagentTurns;
  }
  if (Array.isArray(obj.allowedTiers)) {
    const tiers = Array.from(
      new Set(
        obj.allowedTiers
          .filter((entry): entry is string => typeof entry === 'string')
          .map((entry) => entry.trim().slice(0, 64))
          .filter(Boolean),
      ),
    ).slice(0, 16);
    if (tiers.length > 0) out.allowedTiers = tiers;
  } else if (obj.allowedTiers === null || obj.allowedTiers === '') {
    /* explicit clear */
  } else if (base.allowedTiers && base.allowedTiers.length > 0) {
    out.allowedTiers = [...base.allowedTiers];
  }
  if (typeof obj.customPromptSnippet === 'string') {
    const snippet = obj.customPromptSnippet.trim().slice(0, MAX_CUSTOM_PROMPT_SNIPPET_LENGTH);
    if (snippet) out.customPromptSnippet = snippet;
  } else if (obj.customPromptSnippet === null) {
    /* explicit clear */
  } else if (typeof base.customPromptSnippet === 'string' && base.customPromptSnippet) {
    out.customPromptSnippet = base.customPromptSnippet;
  }
  return out;
}

export function createDefaultArchitectureState(): ArchitectureState {
  return { mode: DEFAULT_ARCHITECTURE_MODE };
}

export function normalizeArchitectureState(raw: unknown, base?: ArchitectureState): ArchitectureState {
  const fallback = base ?? createDefaultArchitectureState();
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const mode = normalizeAgentArchitectureMode(obj.mode) ?? fallback.mode;
  const out: ArchitectureState = { mode };
  if (mode === 'solo') {
    out.previousNonSoloMode =
      normalizeNonSoloArchitectureMode(obj.previousNonSoloMode) ??
      (fallback.previousNonSoloMode
        ? (fallback.previousNonSoloMode as NonSoloArchitectureMode)
        : 'demiurge');
  }
  const baseRule = fallback.customRule ?? (mode === 'custom' ? createDefaultCustomArchitectureRule() : undefined);
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && Object.prototype.hasOwnProperty.call(obj, 'customRule')) {
    if (obj.customRule !== undefined && obj.customRule !== null) {
      out.customRule = normalizeCustomArchitectureRule(obj.customRule, baseRule);
    }
  } else if (baseRule) {
    out.customRule = normalizeCustomArchitectureRule(baseRule, baseRule);
  }
  if (mode === 'custom' && !out.customRule) out.customRule = createDefaultCustomArchitectureRule();
  return out;
}

export function createDefaultPeerReviewPolicy(): PeerReviewPolicy {
  return {
    enabled: false,
    maxRounds: 1,
    reviewerStrategy: 'different_provider',
    maxReviewCostUsd: 0.1,
    stopOnPassOrNoDiff: true,
    onExhausted: 'escalate',
  };
}

export function normalizePeerReviewPolicy(
  raw: unknown,
  base: PeerReviewPolicy = createDefaultPeerReviewPolicy(),
): PeerReviewPolicy {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const rawRounds = typeof obj.maxRounds === 'number' && Number.isFinite(obj.maxRounds) ? obj.maxRounds : base.maxRounds;
  const maxRounds: 1 | 2 = Math.min(2, Math.max(1, Math.round(rawRounds))) === 2 ? 2 : 1;
  const rawCost =
    typeof obj.maxReviewCostUsd === 'number' && Number.isFinite(obj.maxReviewCostUsd)
      ? obj.maxReviewCostUsd
      : base.maxReviewCostUsd;
  const maxReviewCostUsd = Math.max(0, Math.min(1000, rawCost));
  const strategy =
    typeof obj.reviewerStrategy === 'string' &&
    (PEER_REVIEW_STRATEGIES as readonly string[]).includes(obj.reviewerStrategy)
      ? (obj.reviewerStrategy as PeerReviewerStrategy)
      : base.reviewerStrategy;
  const onExhausted =
    typeof obj.onExhausted === 'string' &&
    (PEER_REVIEW_ON_EXHAUSTED as readonly string[]).includes(obj.onExhausted)
      ? (obj.onExhausted as PeerReviewOnExhausted)
      : base.onExhausted;
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : base.enabled,
    maxRounds,
    reviewerStrategy: strategy,
    maxReviewCostUsd,
    stopOnPassOrNoDiff:
      typeof obj.stopOnPassOrNoDiff === 'boolean' ? obj.stopOnPassOrNoDiff : base.stopOnPassOrNoDiff,
    onExhausted,
  };
}

export type MainAgentOperatingMode = 'direct' | 'packet_only';
export type MainAgentIdentityRole = 'main' | 'subagent' | 'standby';
/** Unified MainAgent identity (any configured non-DeepSeek subagent may take this role). */
export interface MainAgentIdentity {
  role: MainAgentIdentityRole; providerId: string; modelId: string; label?: string;
  driver?: ProviderDriver | 'native' | 'orchestrator'; thinkingLevel?: ThinkingLevel;
  sessionId?: string; cwd?: string; updatedAt?: number;
}
export interface MainAgentTaskBinding {
  taskId: string; packetId?: string; title?: string; status?: string; providerId?: string; modelId?: string;
  sessionId?: string; writeDomain?: string; tool?: HubToolName; tier?: string; updatedAt?: number;
}
export interface MainAgentWriteDomainLease {
  cwd: string; lockOwner: string; state: 'held' | 'frozen' | 'released'; previousOwner?: string; transferredAt?: number;
}
export interface MainAgentPermissions { mode: WorkbuddyPermissionMode; grantedPaths: string[]; bypassReauthorized: boolean }
export interface MainAgentStandby { identity: MainAgentIdentity; dispatchableAsSubagent: boolean; parkedAt: number }
export interface MainAgentHandoffSummary {
  handoffId: string; action: 'promote' | 'switch'; fromProviderId: string; fromModelId: string;
  toProviderId: string; toModelId: string; sessionId?: string; openTaskIds: string[]; writeDomains: string[];
  permissionMode: WorkbuddyPermissionMode; soloGuardActive: boolean; deepseekGuardPassed: boolean;
  compactedTokens: number; createdAt: number;
}
export interface MainAgentState {
  version: 1; operatingMode: MainAgentOperatingMode; active: MainAgentIdentity; standby?: MainAgentStandby;
  sessionSnapshot?: SubagentCheckpoint; openTasks: MainAgentTaskBinding[]; decisions: string[];
  writeDomains: MainAgentWriteDomainLease[]; permissions: MainAgentPermissions;
  compactedSummary: string; compactedTokens: number; maxReturnTokens: number; handoffCount: number;
  lastHandoffAt?: number; lastHandoff?: MainAgentHandoffSummary;
}
export interface MainAgentCandidateView {
  providerId: string; modelId: string; providerLabel: string; driver: ProviderDriver;
  available: boolean; reason?: string; isCurrentMain: boolean;
}
export interface MainAgentPublicSnapshot {
  state: MainAgentState; activeOwner: string; candidates: MainAgentCandidateView[];
  soloGuard: { active: boolean; architectureMode: AgentArchitectureMode };
  contractVersion: string; updatedAt: string;
}

export interface HubState {
  version: 1;
  updatedAt: string;
  routing: {
    allowAgentPickEngine: boolean;
    lockedTarget: string;
    paidFamilyOrder?: 'workbuddy_first' | 'api_first';
    nativeTierFallbackMode?: 'passthrough_with_warning' | 'block';
  };
  deepseek: { selectedModel: string; thinkingLevel: ThinkingLevel; balanceCny: number | null };
  /** Legacy CN mirror kept in sync with `workbuddySources['workbuddy-cn']`. */
  workbuddy: WorkbuddySourceState;
  /** Contract v1 §B — per-source WorkBuddy state (optional until integrated). */
  workbuddySources?: Record<WorkbuddySourceId, WorkbuddySourceState>;
  workbuddyActiveSource?: WorkbuddySourceId;
  providerSettings: Record<
    string,
    { selectedModel?: string; thinkingLevel?: ThinkingLevel; enabledFreeModels?: string[] }
  >;
  cooldowns: Record<string, CooldownEntry>;
  quotas: Record<string, ProviderQuotaSnapshot>;
  tasks: TaskSnapshot[];
  ui: { pinnedSlots: string[]; capsuleMetric?: CapsuleMetricId };
  subagentOverrides?: Record<string, SubagentOverridePolicy>;
  subagentDefaults?: Record<string, SubagentDefaultPolicy>;
  disabledProviders?: string[];
  providerPriority?: ProviderPriorityConfig;
  /** REQ-022 — main-agent architecture (optional for legacy persisted state). */
  architecture?: ArchitectureState;
  /** REQ-023 — bounded peer-review policy (optional for legacy persisted state). */
  peerReview?: PeerReviewPolicy;
  /** REQ-015 MVP2+ — unified MainAgent identity, takeover and packet-only state (optional). */
  mainAgent?: MainAgentState;
}

export interface VisibleProviderSummary {
  id: string;
  label: string;
  driver: ProviderDriver;
  quota_driver: string;
  configured: boolean;
  models: ProviderModelSpec[];
  thinkingKinds: 'none' | 'model_switch' | 'field';
  category?: ProviderCategory;
  endpoint?: string;
  hasApiKey: boolean;
  baseUrl?: string;
  workbuddySource?: 'cn' | 'intl';
  resetTimezone?: string;
  profileDirName?: string;
  /** REQ-017 §1.1 — dual-source projection; optional for config back-compat. */
  source?: ProviderSource;
  /** Only `custom_config` providers may be hard-deleted. */
  deletable?: boolean;
  /** True for user-added (or promoted) providers in `providers.json`. */
  userAdded?: boolean;
}

export interface ProviderStats {
  runTokens: number;
  todayTokens: number;
  tokensPerSec: number;
  cacheHitRate?: number;
  activeCount: number;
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

/** Sanitized provider account slot exposed on the snapshot (no credentials/paths). */
export interface ProviderAccountPublic {
  accountKey: string;
  providerId: string;
  accountId: string;
  label: string;
  active: boolean;
}

export interface HubPublicSnapshot {
  version: 1;
  /** Monotonic snapshot revision for push-driven HUD render deduplication (v28). */
  revision?: number;
  state: HubState;
  providers: VisibleProviderSummary[];
  tiers: Record<string, TierConfig>;
  cliReady: boolean;
  deepseekStats?: unknown;
  providerStats?: Record<string, ProviderStats>;
  /** Contract UI v3.4 §2.1 — multi-range cumulative tokens + spend summary. */
  windowStats?: HubWindowStats;
  activeSubagents?: SubagentActivity[];
  errorAgentCount?: number;
  tokensPerSec?: number;
  lastSessionTopBurn?: { providerId: string; modelId: string; totalTokens: number; endedAt: number };
  /** Contract UI v3.2 — HUD visual state arbitration telemetry. */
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
  /** REQ-015 MVP2+ — read-only MainAgent state/candidates/guards projection. */
  mainAgent?: MainAgentPublicSnapshot;
  /** REQ-028 — cross-session busy non-concurrent CLI channels (zero secrets). */
  busyChannels?: Array<{
    key: string;
    holderTaskId: string;
    acquiredAtMs: number;
    elapsedMs: number;
    providerId?: string;
    accountKey?: string;
    retryAfterMs?: number;
  }>;
}

/** IPC channel for the lightweight live-delta channel (additive; `hub:state` stays authoritative). */
export const HUB_LIVE_DELTA_CHANNEL = 'hub:live-delta';

/** Lightweight changed-only task summary for delta IPC (HUD leaf updates). */
export interface HubLiveTaskSummary {
  taskId: string;
  status: string;
  tool?: string;
  provider?: string;
  model?: string;
  startedAt?: string;
  updatedAt?: string;
  endedAt?: string;
  totalTokens?: number;
  spent?: string;
  spentCredits?: number;
  error?: string;
}

/** Live token/cost/balance/cooldown counters projected for the HUD leaves. */
export interface HubLiveTokenCounters {
  runTokens?: number;
  todayTokens?: number;
  sessionTokens?: number;
  deepseekTodayTokens?: number;
  costCnyToday?: number;
  costUsdToday?: number;
  creditsSpentToday?: number;
  window5hUnitsToday?: number;
  balanceCny?: number | null;
  workbuddyCredits?: number | null;
  cooldownCount?: number;
  cooldownUntilMs?: number;
}

/**
 * Additive live-delta payload (Contract v1 §A.3). Only fields whose values
 * changed since the previously emitted delta are present; unchanged nested
 * objects/arrays are omitted. `revision` is monotonic per emitted delta and
 * `snapshotRevision` identifies the full `hub:state` snapshot it is based on
 * (full snapshot/pull is the fallback when a delta cannot be applied).
 */
export interface HubLiveDelta {
  version: 1;
  /** Monotonic live-delta revision. */
  revision: number;
  /** Full-snapshot revision at emit time (full fallback / stale detection). */
  snapshotRevision?: number;
  phase?: HudVisualTelemetry['phase'];
  activeCount?: number;
  anomalyLevel?: HudVisualTelemetry['anomalyLevel'];
  anomalyCount?: number;
  routingLocked?: boolean;
  hasPendingTodo?: boolean;
  degradedReason?: HudDegradedReason | null;
  waitingSinceMs?: number | null;
  settledSeq?: number;
  tokensPerSec?: number;
  errorAgentCount?: number;
  lastSessionTopBurn?: {
    providerId: string;
    modelId: string;
    totalTokens: number;
    endedAt: number;
  } | null;
  visualState?: HudVisualTelemetry;
  hudSignals?: HudVisualSignals;
  /** Only providers whose stats changed since the last emitted delta. */
  providerStats?: Record<string, ProviderStats>;
  /** Providers removed since the last emitted delta. */
  removedProviders?: string[];
  /** Full fresh activity array, only when any activity changed. */
  activeSubagents?: SubagentActivity[];
  /** Changed task status/id summaries (full list whenever anything changed). */
  tasks?: HubLiveTaskSummary[];
  tokenCounters?: HubLiveTokenCounters;
  /** Live cooldown map, only when changed. */
  cooldowns?: Record<string, CooldownEntry>;
}

export type HubLiveDeltaListener = (delta: HubLiveDelta) => void;

/** Additive preload-world subscription API exposed as `window.__agyHubPreload`. */
export interface AgyHubPreloadApi {
  onHubLiveDelta(listener: HubLiveDeltaListener): () => void;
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

export interface PolicyDecision {
  allowed: boolean;
  target: string;
  providerId: string;
  modelId: string;
  tier?: string;
  reason: string;
  displayBadge: string;
  autoSwitched?: boolean;
  overwriteDefault?: boolean;
  rejectedReason?: string;
  /** Set when an explicit HUD lock overrides an exhausted free-quota stoploss. */
  warning?: string;
  rejectedCode?: string;
  hint?: string;
  suggestedAction?: 'unlock_auto';
}

export interface HubRuntimeInfo {
  version: 1;
  port: number;
  pid: number;
  instance: string;
  token: string;
}

/* ------------------------------------------------------------------ *
 * Contract v2 §1 — Telemetry, anomalies, analytics
 * ------------------------------------------------------------------ */

export type ProviderCategory = 'official' | 'cli' | 'relay' | 'local';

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
}

export type AnalyticsRange = 'hour' | 'week' | 'month' | 'year';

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

/** Node key used for cooldowns / candidate identity: `<providerId>:<modelId>`. */
export function nodeKey(providerId: string, modelId: string): string {
  return `${providerId}:${modelId}`;
}

/** Split a node key back into provider/model. Model ids may contain `:`. */
export function splitNodeKey(key: string): { providerId: string; modelId: string } {
  const index = key.indexOf(':');
  if (index < 0) return { providerId: key, modelId: '' };
  return { providerId: key.slice(0, index), modelId: key.slice(index + 1) };
}

export const THINKING_LEVELS: readonly ThinkingLevel[] = ['off', 'low', 'medium', 'high'];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (THINKING_LEVELS as readonly string[]).includes(value);
}

function canonicalWorkbuddyDisabledId(providerId: string): 'workbuddy-cn' | 'workbuddy-intl' | null {
  if (!providerId) return null;
  const id = providerId.trim().toLowerCase();
  if (
    id === WORKBUDDY_SOURCE_CN ||
    id === 'workbuddy' ||
    id === 'workbuddy_cli' ||
    id === 'workbuddy:active'
  ) {
    return WORKBUDDY_SOURCE_CN;
  }
  if (id === WORKBUDDY_SOURCE_INTL) return WORKBUDDY_SOURCE_INTL;
  return null;
}

/** True when the user has explicitly disabled `providerId` in HubState. */
export function isProviderDisabled(state: HubState, providerId: string): boolean {
  if (!providerId || !Array.isArray(state.disabledProviders)) return false;
  const disabled = state.disabledProviders;
  if (disabled.includes(providerId)) return true;
  // Legacy `workbuddy`/`workbuddy_cli`/`workbuddy:active` alias -> `workbuddy-cn`.
  const canonical = canonicalWorkbuddyDisabledId(providerId);
  if (canonical && disabled.includes(canonical)) return true;
  if (canonical === WORKBUDDY_SOURCE_CN) {
    return (
      disabled.includes('workbuddy') ||
      disabled.includes('workbuddy_cli') ||
      disabled.includes('workbuddy:active')
    );
  }
  return false;
}
