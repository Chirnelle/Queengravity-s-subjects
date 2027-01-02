/**
 * Step 3 unified routing plan (Contract v1 §1–§4).
 * Pure TypeScript; zero I/O, zero Electron imports.
 *
 * Stages:
 *  1. Scope resolution (global lock → subagent lock → agent explicit → defaults)
 *  2. Hard eligibility gate + pool expansion + context budget
 *  3. Unified tuple comparator + provider priority diagnostics
 */
import type {
  HubState,
  HubToolName,
  PolicyDecision,
  ProviderComputedPriority,
  ProviderComputedPriorityBreakdown,
  ProviderConfig,
  ProviderModelSpec,
  ProvidersConfigFile,
  QuotaTier,
  ThinkingLevel,
  TierConfig,
  TiersConfigFile,
  VisibleProviderSummary,
  WorkbuddyRoutingModel,
  WorkbuddySourceId,
} from './types';
import {
  MAX_TEMP_BOOST,
  QUOTA_TIER_BASE_SCORES,
  QUOTA_TIER_LABELS,
  TEMP_BOOST_LEVEL_VALUES,
  resolveActiveTemporaryBoost,
  resolveQuotaTier,
  type ResolvedQuotaTier,
} from './routing/quotaTierResolver';
import { sharedNodeCircuitBreaker } from './state/circuitBreaker';
import { sharedAdaptiveRateLimiter } from './quota/rateLimit';
import { evaluateQuotaPreflight } from './quota/preflight';
import {
  WORKBUDDY_LOW_COST_MAX_MULTIPLIER,
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_IDS,
  WORKBUDDY_SOURCE_INTL,
  isModelAllowedByWhitelist,
  isProviderDisabled,
  nodeKey,
  normalizeRoutingTarget,
  resolveEffectiveStateForSession,
  splitNodeKey,
} from './types';
import {
  blendedModelCost,
  findWorkbuddyModelOwnerSource,
  findWorkbuddyRoutingModel,
  isModelFree,
  isNodeCoolingDown,
  isWorkbuddyFreeQuotaExhausted,
  isWorkbuddyModelEligible,
  isWorkbuddyModelFree,
  isWorkbuddyNodeCoolingDown,
  isWorkbuddyProviderVisible,
  isWorkbuddySourceDisabled,
  isWorkbuddySourceEligible,
  orderedWorkbuddySourceIds,
  parseWorkbuddyActiveEntry,
  parseWorkbuddySentinelEntry,
  resolveWorkbuddyModelsForSource,
  resolveWorkbuddyProviderForSource,
  resolveWorkbuddySourceState,
  workbuddyFreeQuotaOverrideWarning,
  workbuddyModelSpec,
  workbuddySourceForProvider,
  workbuddySourceHasExpiringCredits,
  type WorkbuddyRoutingModelsInput,
} from './costRouter';
import { isWorkbuddyProviderId, normalizeWorkbuddySourceId } from './workbuddyProfiles';
import { resolveArchitecturePolicy } from './contractV1';
import { isQoderTraeProviderId } from './drivers/qoderTraeCli';
import {
  classifyTaskProfile,
  computeTaskModelFitScore,
  type TaskProfile,
} from './routing/taskClassifier';
import type { PolicyScoreResult } from './memory/types';
import { computeEffectiveBlendedCost } from './routing/costScorer';
import { sharedPromptCacheTracker } from './quota/cacheMetrics';
import {
  evaluateProviderPreflight,
  isExclusiveProvider,
  isProviderBusyInTasks,
} from './providerAvailability';

// ───────────────────────────── Public types (§1) ─────────────────────────────

export interface RoutingConfigs {
  providers: ProvidersConfigFile;
  tiers: TiersConfigFile;
}

/** Config bundle accepted by routing helpers (superset of RoutingConfigs). */
export interface HubConfigs extends RoutingConfigs {
  compaction?: unknown;
}

export type MemoryCandidateScorer = (
  node: EligibleNode,
  taskProfile: TaskProfile | null,
) => PolicyScoreResult | null;

export type RoutingPlanChannel = 'hub_mcp' | 'native_subagent';

export type RoutingScopeSource =
  | 'global_lock'
  | 'subagent_lock'
  | 'agent_explicit'
  | 'subagent_default'
  | 'global_default'
  | 'default_auto';

export type RoutingStrategy =
  | 'single_target'
  | 'free_first'
  | 'free_then_cheap'
  | 'cheap_workhorse'
  | 'workbuddy_or_workhorse'
  | 'custom_tier';

export type RoutingRejectedCode =
  | 'POLICY_DISABLED'
  | 'NO_CANDIDATES'
  | 'CLI_NOT_CONFIGURED'
  | 'CONTEXT_TOO_LARGE'
  | 'LOCKED_TARGET_COOLDOWN'
  | 'SOLO_MODE_ACTIVE'
  | 'ARCHITECTURE_MODE_BLOCKED'
  | 'ARCHITECTURE_TIER_NOT_ALLOWED'
  | 'DEEPSEEK_SUBAGENT_FORBIDDEN';

export interface RoutingPlanRequest {
  channel: RoutingPlanChannel;
  tool?: HubToolName | 'research' | (string & {});
  subagentKey?: string;
  selector?: string;
  engine?: string;
  tier?: string;
  workbuddyModel?: string;
  estimatedTokens: number;
  visibleProviderIds?: Set<string>;
  cliReady?: boolean;
  workbuddyModels?: WorkbuddyRoutingModelsInput;
  now?: number;
  nativeTierFallbackMode?: 'passthrough_with_warning' | 'block';
  /** REQ-029 — optional session/conversation scope override. */
  sessionId?: string;
  /** REQ-054 — internal pinned single-provider dispatch for ProviderGroupScheduler. */
  pinnedProviderId?: string;
  /** REQ-054 — internal: disables cross-provider failover inside TaskManager. */
  disableInternalFailover?: boolean;
  /** Prefer file-capable CLI subagent workers when the request supplies local files. */
  requiresLocalFiles?: boolean;
  /** Prefer API-agent providers so web_search/web_fetch tools are available. */
  webAccess?: boolean;
  /** Optional raw prompt / readOnly flag for task-aware dynamic memory scoring. */
  prompt?: string;
  readOnly?: boolean;
  /** Optional dynamic EMA/Bandit candidate scorer from RouterMemoryMiddleware. */
  memoryScorer?: (node: EligibleNode, taskProfile: TaskProfile | null) => PolicyScoreResult | null;
  /** Optional natural-language per-request temporary priority boosts. */
  temporaryBoostProviders?: Array<{
    providerId: string;
    boost?: number;
    level?: 'high' | 'max';
    reason?: string;
  }>;
}

export interface ScopeDecision {
  source: RoutingScopeSource;
  strategy: RoutingStrategy;
  target: string;
  tierId?: string;
  isExplicitLock: boolean;
  isExplicitSingleTarget: boolean;
  isCliSingleLock: boolean;
  requestedWorkbuddyModel?: string;
  thinkingLevel?: ThinkingLevel;
  ignoredArgs?: string[];
}

export interface Candidate {
  nodeKey: string;
  provider: ProviderConfig;
  model: ProviderModelSpec;
  warning?: string;
  reason?: string;
  workbuddySource?: WorkbuddySourceId;
}

export interface EligibleNode extends Candidate {
  canonicalProviderId: string;
  bucket: 0 | 1 | 2;
  costFamily: 'workbuddy' | 'api';
  nativeCost: number;
  chainIndex: number;
  pinOrder?: number;
  autoSwitched?: boolean;
  overwriteDefault?: boolean;
  quotaTier?: QuotaTier;
  quotaTierInfo?: ResolvedQuotaTier;
}

export interface WeightProfile {
  preferApi: number;
  preferCli: number;
  isFree: number;
  isExpiring: number;
  providerPriority: number;
  costScore: number;
  paidFamilyPenalty: number;
}

export type WeightProfileKey =
  | 'free_first'
  | 'free_then_cheap'
  | 'cheap_workhorse'
  | 'single_target'
  | 'geminiTeam';

export const DEFAULT_COST_REF = 1;

export const DEFAULT_WEIGHT_PROFILES: Record<WeightProfileKey, WeightProfile> = {
  free_first: { preferApi: 120, preferCli: 80, isFree: 100, isExpiring: 35, providerPriority: 20, costScore: 10, paidFamilyPenalty: 8 },
  free_then_cheap: { preferApi: 120, preferCli: 80, isFree: 65, isExpiring: 30, providerPriority: 30, costScore: 35, paidFamilyPenalty: 10 },
  cheap_workhorse: { preferApi: 120, preferCli: 80, isFree: 20, isExpiring: 60, providerPriority: 15, costScore: 30, paidFamilyPenalty: 8 },
  geminiTeam: { preferApi: 0, preferCli: 0, isFree: 50, isExpiring: 0, providerPriority: 30, costScore: 20, paidFamilyPenalty: 0 },
  single_target: { preferApi: 0, preferCli: 0, isFree: 0, isExpiring: 0, providerPriority: 100, costScore: 0, paidFamilyPenalty: 0 },
};

export interface RankingFeatureBreakdown {
  raw: number;
  weight: number;
  contribution: number;
}

export interface RankingBreakdown {
  profileKey: WeightProfileKey;
  totalScore: number;
  features: Record<string, RankingFeatureBreakdown>;
  pinOrder: number;
  chainIndex: number;
  nodeKey: string;
}

export interface ScoredCandidate {
  candidate: RankedCandidate;
  breakdown: RankingBreakdown;
}

export interface RankedCandidate extends EligibleNode {
  costTier: 'free' | 'cheap';
  blendedCost: number;
  expiringSoon?: boolean;
  scoreBreakdown?: RankingBreakdown;
  quotaTier?: QuotaTier;
  quotaTierInfo?: ResolvedQuotaTier;
  baseQuotaTierScore?: number;
  temporaryBoostBonus?: number;
  temporaryBoostReason?: string;
  modePreferenceBonus?: number;
  manualPriorityBonus?: number;
  reliabilityScore?: number;
  penalties?: number;
  urgencyBonus?: number;
  costScoreContribution?: number;
}

export interface RoutingDecisionMeta extends PolicyDecision {
  scopeSource: RoutingScopeSource;
  rejectedCode?: RoutingRejectedCode;
  skipped: Array<{ nodeKey: string; reason: string }>;
}

export interface RoutingPlanResult {
  allowed: boolean;
  scope: ScopeDecision;
  decisionMeta: RoutingDecisionMeta;
  candidates: RankedCandidate[];
}

export interface ProviderPriorityDiagnostics {
  staleOrderIds: string[];
  disabledOrderIds: string[];
  activeOrderIds: string[];
  matchingCount: number;
}

export interface ProviderPriorityEffectiveStatus {
  active: boolean;
  state:
    | 'disabled'
    | 'active'
    | 'inactive_single_target_locked'
    | 'inactive_no_matching_providers';
  lockedTarget?: string;
  orderIds: string[];
  effectiveOrderIds: string[];
  staleOrderIds: string[];
  disabledOrderIds: string[];
  label: string;
}

export interface RankCandidatesOptions {
  preferExpiring?: boolean;
  requiresLocalFiles?: boolean;
  webAccess?: boolean;
  weights?: Partial<WeightProfile>;
  costRef?: number;
  /** Phase 2A — pre-classified task profile driving the bounded task-fit bonus. */
  taskProfile?: TaskProfile;
  /** Phase 2A — raw prompt; classified on the fly when no taskProfile is given. */
  prompt?: string;
  /** Optional dynamic EMA/Bandit candidate scorer from RouterMemoryMiddleware. */
  memoryScorer?: (node: EligibleNode, taskProfile: TaskProfile | null) => PolicyScoreResult | null;
  /** Per-request temporary priority boosts (natural-language targeting). */
  temporaryBoostProviders?: Array<{
    providerId: string;
    boost?: number;
    level?: 'high' | 'max';
    reason?: string;
  }>;
  /** Timestamp used for temporary boosts / expiring-credit calculations. */
  now?: number;
}

export interface BuildPlanCandidatesResult {
  scope: ScopeDecision;
  candidates: EligibleNode[];
  skipped: Array<{ nodeKey: string; reason: string }>;
  rejectedCode?: RoutingRejectedCode;
}

// ───────────────────────────── Internal extension types ─────────────────────────────

type ExtendedRouting = HubState['routing'] & {
  paidFamilyOrder?: 'workbuddy_first' | 'api_first';
  nativeTierFallbackMode?: 'passthrough_with_warning' | 'block';
};

type SubagentDefaultEntry = {
  strategy?: string;
  thinkingLevel?: ThinkingLevel;
};

type ExtendedHubState = HubState & {
  subagentDefaults?: Record<string, SubagentDefaultEntry>;
  subagentOverrides?: Record<
    string,
    { mode?: string; target?: string; thinkingLevel?: ThinkingLevel }
  >;
};

interface TargetClassification {
  strategy: RoutingStrategy;
  target: string;
  tierId?: string;
  isExplicitSingleTarget: boolean;
  isCliSingleLock: boolean;
}

interface ReasonHint {
  lockMode?: 'lock' | 'fixed';
  legacyOverride?: boolean;
  explicitTier?: string;
  explicitEngine?: string;
  explicitWorkbuddyModelOnly?: boolean;
}

interface ScopeResolution {
  scope: ScopeDecision;
  reasonHint: ReasonHint;
}

interface RawNode {
  provider: ProviderConfig;
  model: ProviderModelSpec;
  workbuddySource?: WorkbuddySourceId;
  meta?: WorkbuddyRoutingModel;
  chainIndex: number;
  pinOrder?: number;
  warning?: string;
  reason?: string;
  autoSwitched?: boolean;
  overwriteDefault?: boolean;
}

interface AcceptedPair {
  node: EligibleNode;
  raw: RawNode;
}

interface GateResult {
  accepted?: AcceptedPair;
  reject?: { code: RoutingRejectedCode; label: string };
}

const DEFAULT_CONFIGS: RoutingConfigs = {
  providers: { version: 1, providers: [] },
  tiers: { version: 1, tiers: {} },
};

const DEFAULT_STRATEGIES: ReadonlySet<string> = new Set([
  'free_first',
  'free_then_cheap',
  'cheap_workhorse',
]);

const DEFAULT_SUBAGENT_STRATEGIES: ReadonlySet<string> = new Set([
  'free_first',
  'free_then_cheap',
  'cheap_workhorse',
  'workbuddy_or_workhorse',
]);

const CLI_NOT_CONFIGURED_MESSAGE =
  'CLI_NOT_CONFIGURED: WorkBuddy CLI is not available. Install the `workbuddy` CLI or pick an API provider.';

// ───────────────────────────── Stage 3 helpers (§4) ─────────────────────────────

function workbuddyAliasCanonical(alias: string): string | null {
  switch (alias) {
    case 'workbuddy':
    case 'workbuddy_cli':
    case 'workbuddy-cn':
    case 'wb-cn':
    case 'cn':
      return WORKBUDDY_SOURCE_CN;
    case 'workbuddy-intl':
    case 'wb-intl':
    case 'intl':
      return WORKBUDDY_SOURCE_INTL;
    default:
      return null;
  }
}

/** Normalize ONLY WorkBuddy aliases/suffixes; all other provider ids stay exact. */
export function canonicalProviderId(providerId: string): string {
  if (typeof providerId !== 'string' || !providerId) return '';
  const colon = providerId.indexOf(':');
  const prefix = colon > 0 ? providerId.slice(0, colon) : providerId;
  const canonical = workbuddyAliasCanonical(prefix);
  if (canonical) return canonical;
  return providerId;
}

/** WorkBuddy source order honoring providerPriority, else fixed CN → INTL. */
export function getWorkbuddySourceOrder(state: HubState): WorkbuddySourceId[] {
  const base: WorkbuddySourceId[] = [WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL];
  const priority = state.providerPriority;
  if (!priority?.enabled || !Array.isArray(priority.order) || priority.order.length === 0) {
    return base;
  }
  const rank = new Map<string, number>();
  priority.order.forEach((entry, index) => {
    if (typeof entry !== 'string' || !entry.trim()) return;
    const canonical = canonicalProviderId(entry);
    if (canonical && !rank.has(canonical)) rank.set(canonical, index);
  });
  const rankOf = (id: string): number => {
    const value = rank.get(id);
    return value === undefined ? Number.MAX_SAFE_INTEGER : value;
  };
  return [...base].sort((a, b) => {
    const ra = rankOf(a);
    const rb = rankOf(b);
    if (ra !== rb) return ra - rb;
    return base.indexOf(a) - base.indexOf(b);
  });
}

/**
 * Context headroom budget: floor(window * maxPct) minus a reserved output
 * allowance (12k for CLI subagents, 4k for API, capped at 25% of window).
 */
export function computeContextBudget(
  model: ProviderModelSpec,
  driver: ProviderConfig['driver'],
  maxContextPct = 1,
): number {
  const window = Math.max(0, Math.floor((model?.context_window || 0) as number));
  const pct = Number.isFinite(maxContextPct) ? maxContextPct : 1;
  const reserved = Math.min(
    driver === 'cli_subagent' || driver === 'ide' ? 12000 : 4096,
    Math.floor(window * 0.25),
  );
  return Math.max(0, Math.floor(window * pct) - reserved);
}

function buildPriorityRankMap(state: HubState): Map<string, number> | null {
  const priority = state.providerPriority;
  if (!priority?.enabled) return null;
  const map = new Map<string, number>();
  const order = Array.isArray(priority.order) ? priority.order : [];
  order.forEach((entry, index) => {
    if (typeof entry !== 'string' || !entry.trim()) return;
    const canonical = canonicalProviderId(entry);
    if (canonical && !map.has(canonical)) map.set(canonical, index);
  });
  return map;
}

const NON_TOOL_TEXT_MODEL_RE =
  /(?:^|[-_/])(tts|image|imagen|transcribe|embedding|embed|robotics|computer-use|nano-banana|veo|lyria|aqa|allam|orpheus|whisper|llama-guard|prompt-guard|safeguard)(?:[-_/]|$)|^antigravity-preview/i;

/**
 * Hard filter for models that must never be dispatched as text/tool subagents:
 * - Paid models accidentally discovered inside `openrouter_free`
 * - Non-text / non-tool-calling models (TTS, image, transcribe, robotics, audio/non-tool, preview)
 */
export function isUnsupportedSubagentModel(
  providerId: string,
  model: Pick<ProviderModelSpec, 'id' | 'is_free' | 'price_per_1m_in' | 'price_per_1m_out'>,
): string | null {
  const pid = canonicalProviderId(providerId);
  const id = String(model?.id || '').trim();
  if (!id) return 'invalid_model_id';
  if (pid === 'openrouter_free' || pid.startsWith('openrouter_free_')) {
    const hasNonZeroPrice =
      (typeof model.price_per_1m_in === 'number' && model.price_per_1m_in > 0) ||
      (typeof model.price_per_1m_out === 'number' && model.price_per_1m_out > 0);
    const isFreeModel =
      !hasNonZeroPrice &&
      (id.endsWith(':free') ||
        (model.price_per_1m_in === 0 && model.price_per_1m_out === 0));
    if (!isFreeModel) return 'paid_model_in_free_provider';
  }
  if (NON_TOOL_TEXT_MODEL_RE.test(id)) {
    return 'non_tool_calling_model';
  }
  return null;
}

const SCORE_TIE_EPSILON = 1e-6;
/** Max absolute task-fit contribution; keeps the bonus bounded vs. base weights. */
const MAX_TASK_FIT_BONUS = 12;
const RANKING_FEATURE_KEYS: readonly (keyof WeightProfile)[] = [
  'preferApi',
  'preferCli',
  'isFree',
  'isExpiring',
  'providerPriority',
  'costScore',
  'paidFamilyPenalty',
];

function resolveWeightProfileKey(strategy: RoutingStrategy | 'geminiTeam'): WeightProfileKey {
  if (strategy === 'geminiTeam') return 'geminiTeam';
  if (strategy === 'free_first') return 'free_first';
  if (strategy === 'free_then_cheap') return 'free_then_cheap';
  if (strategy === 'single_target') return 'single_target';
  return 'cheap_workhorse';
}

function isWebCapableApiDriver(driver: string): boolean {
  return driver !== 'cli_subagent' && driver !== 'ide_cdp' && driver !== 'ide';
}

export function computeRecentModelHealthPenalty(
  state: HubState,
  providerId: string,
  modelId: string,
): number {
  const tasks = Array.isArray(state?.tasks) ? state.tasks : [];
  if (tasks.length === 0 || !providerId || !modelId) return 0;
  const targetProvider = canonicalProviderId(providerId);
  let total = 0;
  let failed = 0;
  for (let i = tasks.length - 1; i >= 0 && total < 10; i -= 1) {
    const t = tasks[i];
    if (!t || (t.status !== 'completed' && t.status !== 'failed')) continue;
    if (canonicalProviderId(String(t.provider ?? '')) !== targetProvider) continue;
    if (String(t.model ?? '') !== modelId) continue;
    total += 1;
    if (t.status === 'failed') failed += 1;
  }
  if (total < 3) return 0;
  const failRate = failed / total;
  if (failRate < 0.6) return 0;
  return -Math.round(45 * failRate);
}

export interface MemoryFusionAdjustments {
  capabilityScore: number;
  memoryContribution: number;
  memoryWeight: number;
  circuitPenalty: number;
  headroomRiskPenalty: number;
}

export function computeMemoryFusionAdjustments(
  memoryScore: PolicyScoreResult,
  options: { providerPriorityEnabled: boolean },
): MemoryFusionAdjustments {
  const clamp01 = (v: number): number => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
  const round2 = (v: number): number => Math.round(v * 100) / 100;
  const c = memoryScore.components;
  // Non-economic capability score (excludes c.cost so isFree + costScore are never double-counted).
  const explore = Math.max(0, Math.min(0.12, Number.isFinite(c.explore) ? c.explore : 0));
  const capabilityScore =
    0.42 * clamp01(c.quality) +
    0.31 * clamp01(c.reliability) +
    0.18 * clamp01(c.headroom) +
    0.09 * clamp01(c.latency) +
    explore;

  void options?.providerPriorityEnabled;
  // Capability weighting is now provider-priority agnostic: healthy nodes get a
  // modest positive spread, genuinely degraded nodes are pushed well below zero.
  let memoryWeight: number;
  let memoryContribution: number;
  if (capabilityScore >= 0.65) {
    memoryWeight = 32;
    memoryContribution = round2((capabilityScore - 0.5) * 32);
  } else {
    memoryWeight = 90;
    memoryContribution = round2(Math.max(-58, -12 - (0.65 - capabilityScore) * 90));
  }

  const mult = Number.isFinite(c.circuitMultiplier) ? c.circuitMultiplier : 1;
  // L2 OPEN (-260) strictly dominates preferApi(120) + isFree(100) + providerPriority(30) = 250.
  const circuitPenalty = mult <= 0.15 ? -260 : mult < 0.99 ? -45 : 0;

  const headroom = clamp01(c.headroom);
  const headroomRiskPenalty =
    headroom < 0.15 ? -round2(((0.15 - headroom) / 0.15) * 140) : 0;

  return {
    capabilityScore,
    memoryContribution,
    memoryWeight,
    circuitPenalty,
    headroomRiskPenalty,
  };
}

export function rankCandidatesWithBreakdown(
  nodes: EligibleNode[],
  strategy: RoutingStrategy | 'geminiTeam',
  state: HubState,
  options: RankCandidatesOptions = {},
): ScoredCandidate[] {
  const profileKey = resolveWeightProfileKey(strategy);
  const profile: WeightProfile = {
    ...DEFAULT_WEIGHT_PROFILES[profileKey],
    ...(options.weights ?? {}),
  };
  const costRef =
    options.costRef !== undefined && Number.isFinite(options.costRef) && options.costRef > 0
      ? options.costRef
      : DEFAULT_COST_REF;
  const rankMap = buildPriorityRankMap(state);
  const paidFamilyOrder =
    (state.routing as ExtendedRouting | undefined)?.paidFamilyOrder ?? 'workbuddy_first';
  const incidentMode = sharedNodeCircuitBreaker.isIncidentMode(
    (nodes || []).map((n) => n.nodeKey),
  );
  const taskProfile: TaskProfile | null =
    options.taskProfile ??
    (typeof options.prompt === 'string' && options.prompt.trim().length > 0
      ? classifyTaskProfile({ prompt: options.prompt, webAccess: options.webAccess === true })
      : null);

  const now = options.now ?? Date.now();
  const providerPriorityEnabled = Boolean(
    state.providerPriority?.enabled &&
      Array.isArray(state.providerPriority.order) &&
      state.providerPriority.order.length > 0,
  );

  const scored: ScoredCandidate[] = (nodes || []).map((node) => {
    const driver = String(node.provider.driver ?? '');
    const canonical = canonicalProviderId(node.provider.id);
    const priorityRank = rankMap ? rankMap.get(canonical) : undefined;
    const familyMatches =
      paidFamilyOrder === 'api_first'
        ? node.costFamily === 'api'
        : node.costFamily === 'workbuddy';
    const rawCost = node.nativeCost > 0 ? node.nativeCost : 0;
    // Phase 2C — cache-adjusted effective cost; untouched unless the shared
    // tracker has a non-zero hit rate for this provider.
    const cacheHitRate = sharedPromptCacheTracker.getProviderMetrics(canonical).hitRate;
    const priceIn = node.model?.price_per_1m_in;
    const priceOut = node.model?.price_per_1m_out;
    const hasPricing =
      (typeof priceIn === 'number' && Number.isFinite(priceIn) && priceIn > 0) ||
      (typeof priceOut === 'number' && Number.isFinite(priceOut) && priceOut > 0);
    const effectiveCost =
      cacheHitRate > 0 && node.bucket !== 0 && hasPricing
        ? computeEffectiveBlendedCost({
            pricePer1mIn: priceIn,
            pricePer1mOut: priceOut,
            cacheHitRate,
            isFree: node.model?.is_free === true,
          })
        : rawCost;
    const raw: Record<keyof WeightProfile, number> = {
      preferApi: options.webAccess === true && isWebCapableApiDriver(driver) ? 1 : 0,
      preferCli: options.requiresLocalFiles === true && driver === 'cli_subagent' ? 1 : 0,
      isFree: node.bucket === 0 ? 1 : 0,
      isExpiring: node.bucket === 1 ? 1 : 0,
      providerPriority: priorityRank === undefined ? 0 : 1 / (1 + 0.5 * priorityRank),
      costScore: 1 / (1 + Math.log1p(effectiveCost / costRef)),
      paidFamilyPenalty: node.bucket === 2 && !familyMatches ? -1 : 0,
    };

    const features: Record<string, RankingFeatureBreakdown> = {};
    // Legacy weighted-feature table kept for diagnostics ONLY (no longer summed).
    for (const key of RANKING_FEATURE_KEYS) {
      const weight =
        key === 'isExpiring' && options.preferExpiring === false ? 0 : profile[key];
      const contribution = raw[key] * weight;
      features[`legacy_${key}`] = { raw: raw[key], weight, contribution };
    }
    const healthPenalty = computeRecentModelHealthPenalty(state, canonical, node.model.id);
    const memoryScore =
      profileKey !== 'single_target' && typeof options.memoryScorer === 'function'
        ? options.memoryScorer(node, taskProfile)
        : null;
    const memoryAdj = memoryScore
      ? computeMemoryFusionAdjustments(memoryScore, { providerPriorityEnabled })
      : null;

    // ── Quota-tier base score + urgency (Step 3 unified ordering) ──
    const nodeWithUrgency = node as EligibleNode & { resetUrgencyBonus?: number };
    const quotaTierInfo =
      node.quotaTierInfo ??
      resolveQuotaTier({
        provider: node.provider,
        model: node.model,
        quota: state.quotas?.[node.provider.id],
        isWorkbuddyFreeModel: node.bucket === 0 && Boolean(node.workbuddySource),
        workbuddyFreeQuotaExhausted: false,
        workbuddyHasExpiringCredits: node.bucket === 1,
        resetUrgencyBonus: nodeWithUrgency.resetUrgencyBonus ?? 0,
      });
    const baseQuotaTierScore = quotaTierInfo.baseScore;
    const urgencyBonus =
      quotaTierInfo.dailyUrgencyBonus +
      quotaTierInfo.expiringBonus +
      quotaTierInfo.rollingUrgencyBonus;

    // ── Cost contribution (tier-weighted so paid tiers stay cost-sensitive) ──
    const costRaw = 1 / (1 + Math.log1p(Math.max(0, effectiveCost) / costRef));
    const costWeight =
      quotaTierInfo.quotaTier === 'paid_payg'
        ? 10
        : quotaTierInfo.quotaTier === 'paid_rolling'
          ? 8
          : 2;
    const costContribution = costRaw * costWeight;

    // ── Capability (router memory / reliability) contribution ──
    const capabilityContribution = memoryAdj ? memoryAdj.memoryContribution : 6.4;

    // ── Penalties (all negative adjustments rolled into one field) ──
    let penalties = 0;
    if (memoryAdj) {
      if (memoryAdj.circuitPenalty < 0) {
        features.routerMemoryCircuit = {
          raw: -1,
          weight: Math.abs(memoryAdj.circuitPenalty),
          contribution: memoryAdj.circuitPenalty,
        };
      }
      penalties += memoryAdj.circuitPenalty;
      if (memoryAdj.headroomRiskPenalty < 0) {
        features.routerMemoryHeadroomRisk = {
          raw: Math.round((memoryAdj.headroomRiskPenalty / 140) * 1000) / 1000,
          weight: 140,
          contribution: memoryAdj.headroomRiskPenalty,
        };
      }
      penalties += memoryAdj.headroomRiskPenalty;
    } else if (healthPenalty < 0) {
      features.recentHealthPenalty = { raw: healthPenalty, weight: 1, contribution: healthPenalty };
      penalties += healthPenalty;
    }
    if (incidentMode && sharedNodeCircuitBreaker.getState(node.nodeKey) === 'HALF_OPEN') {
      features.incidentHalfOpenPenalty = { raw: -30, weight: 1, contribution: -30 };
      penalties -= 30;
    }
    const quotaSnap = state.quotas?.[canonical];
    if (quotaSnap) {
      const pf = evaluateQuotaPreflight({
        snapshot: quotaSnap,
        limiter: sharedAdaptiveRateLimiter,
        key: canonical,
        freeOrRollingReset: node.bucket <= 1,
      });
      if (pf.decision === 'warn') {
        features.quotaPreflightPenalty = { raw: -12, weight: 1, contribution: -12 };
        penalties -= 12;
      }
    }

    // ── Manual provider-priority bonus (drag order) ──
    const manualPriorityBonus =
      providerPriorityEnabled && priorityRank !== undefined ? 14 / (1 + 0.5 * priorityRank) : 0;

    // ── Strategy-specific mode preference ──
    const tierKey = quotaTierInfo.quotaTier;
    let modePreferenceBonus = 0;
    if (strategy === 'free_first' || strategy === 'free_then_cheap') {
      modePreferenceBonus =
        tierKey === 'daily_allowance'
          ? 6
          : tierKey === 'free_credits'
            ? 8
            : tierKey === 'paid_rolling'
              ? -4
              : tierKey === 'paid_payg'
                ? -6
                : 0;
    } else if (strategy === 'cheap_workhorse' || strategy === 'workbuddy_or_workhorse') {
      modePreferenceBonus =
        (tierKey === 'paid_rolling' ? 6 : tierKey === 'paid_payg' ? 4 : 0) +
        (memoryAdj ? (memoryAdj.capabilityScore - 0.5) * 16 : 0);
    }

    // ── Temporary priority boosts (state-level + per-request natural language) ──
    const stateBoost = resolveActiveTemporaryBoost(
      state.routing?.temporaryBoosts,
      node.provider.id,
      now,
    );
    let temporaryBoostBonus = Math.max(0, Number.isFinite(stateBoost.boost) ? stateBoost.boost : 0);
    let temporaryBoostReason: string | undefined = stateBoost.reason;
    const requestedBoosts = options.temporaryBoostProviders;
    if (Array.isArray(requestedBoosts)) {
      for (const entry of requestedBoosts) {
        if (!entry || typeof entry.providerId !== 'string') continue;
        if (canonicalProviderId(entry.providerId) !== canonical) continue;
        const rawBoost =
          typeof entry.boost === 'number' && Number.isFinite(entry.boost)
            ? entry.boost
            : entry.level
              ? TEMP_BOOST_LEVEL_VALUES[entry.level]
              : TEMP_BOOST_LEVEL_VALUES.high;
        const clamped = Math.max(0, Math.min(MAX_TEMP_BOOST, rawBoost));
        if (clamped > temporaryBoostBonus) {
          temporaryBoostBonus = clamped;
          if (typeof entry.reason === 'string' && entry.reason.trim()) {
            temporaryBoostReason = entry.reason;
          }
        }
      }
    }

    const totalScore =
      baseQuotaTierScore +
      urgencyBonus +
      costContribution +
      capabilityContribution +
      penalties +
      manualPriorityBonus +
      modePreferenceBonus +
      temporaryBoostBonus;

    features.quotaTierBase = {
      raw: baseQuotaTierScore,
      weight: 1,
      contribution: baseQuotaTierScore,
    };
    if (urgencyBonus !== 0) {
      features.urgencyBonus = { raw: urgencyBonus, weight: 1, contribution: urgencyBonus };
    }
    features.costScore = { raw: costRaw, weight: costWeight, contribution: costContribution };
    const capabilityKey = memoryAdj ? 'routerMemory' : 'capability';
    features[capabilityKey] = {
      raw: memoryAdj ? Math.round(memoryAdj.capabilityScore * 1000) / 1000 : 0.5,
      weight: memoryAdj ? memoryAdj.memoryWeight : 1,
      contribution: capabilityContribution,
    };
    if (penalties !== 0) {
      features.penalties = { raw: penalties, weight: 1, contribution: penalties };
    }
    if (manualPriorityBonus !== 0) {
      features.manualPriorityBonus = {
        raw: Math.round(manualPriorityBonus * 1000) / 1000,
        weight: 1,
        contribution: manualPriorityBonus,
      };
    }
    if (modePreferenceBonus !== 0) {
      features.modePreferenceBonus = {
        raw: Math.round(modePreferenceBonus * 1000) / 1000,
        weight: 1,
        contribution: modePreferenceBonus,
      };
    }
    if (temporaryBoostBonus !== 0) {
      features.temporaryBoostBonus = {
        raw: temporaryBoostBonus,
        weight: 1,
        contribution: temporaryBoostBonus,
      };
    }

    const breakdown: RankingBreakdown = {
      profileKey,
      totalScore,
      features,
      pinOrder: node.pinOrder ?? 2,
      chainIndex: node.chainIndex,
      nodeKey: node.nodeKey,
    };
    const candidate: RankedCandidate = {
      ...node,
      costTier: node.bucket === 0 ? 'free' : 'cheap',
      blendedCost: node.bucket === 0 ? 0 : node.nativeCost,
      expiringSoon: node.bucket === 1,
      scoreBreakdown: breakdown,
      quotaTier: quotaTierInfo.quotaTier,
      quotaTierInfo,
      baseQuotaTierScore,
      reliabilityScore: capabilityContribution,
      penalties,
      urgencyBonus,
      costScoreContribution: costContribution,
      manualPriorityBonus,
      modePreferenceBonus,
      temporaryBoostBonus,
      ...(temporaryBoostReason ? { temporaryBoostReason } : {}),
    };
    return { candidate, breakdown };
  });

  return scored.sort((a, b) => {
    // Pin order (source affinity) only dominates for explicit single-target
    // pins or hard pin-0 locks; broad tiers rank purely on total score.
    const comparePins =
      strategy === 'single_target' ||
      a.breakdown.pinOrder === 0 ||
      b.breakdown.pinOrder === 0;
    if (comparePins && a.breakdown.pinOrder !== b.breakdown.pinOrder) {
      return a.breakdown.pinOrder - b.breakdown.pinOrder;
    }
    const scoreDelta = b.breakdown.totalScore - a.breakdown.totalScore;
    if (Math.abs(scoreDelta) > SCORE_TIE_EPSILON) return scoreDelta;
    if (a.candidate.chainIndex !== b.candidate.chainIndex) {
      return a.candidate.chainIndex - b.candidate.chainIndex;
    }
    return a.candidate.nodeKey.localeCompare(b.candidate.nodeKey);
  });
}

export function rankCandidates(
  nodes: EligibleNode[],
  strategy: RoutingStrategy,
  state: HubState,
  options: RankCandidatesOptions = {},
): RankedCandidate[] {
  return rankCandidatesWithBreakdown(nodes, strategy, state, options).map(
    (entry) => entry.candidate,
  );
}

/** Legacy-compatible free_then_cheap node ranking entry point. */
export function rankFreeThenCheapNodes(
  nodes: EligibleNode[],
  state: HubState,
  options?: RankCandidatesOptions,
): RankedCandidate[] {
  return rankCandidates(nodes, 'free_then_cheap', state, options);
}

// ───────────────────────────── Priority diagnostics (§4) ─────────────────────────────

export function diagnoseProviderPriority(
  priority: { enabled?: boolean; order?: string[] } | undefined,
  configuredIds: readonly string[],
  disabledIds?: readonly string[],
): ProviderPriorityDiagnostics {
  const configured = new Set(
    (configuredIds || [])
      .filter((id): id is string => typeof id === 'string')
      .map(canonicalProviderId)
      .filter(Boolean),
  );
  const disabled = new Set(
    (disabledIds || [])
      .filter((id): id is string => typeof id === 'string')
      .map(canonicalProviderId)
      .filter(Boolean),
  );
  const staleOrderIds: string[] = [];
  const disabledOrderIds: string[] = [];
  const activeOrderIds: string[] = [];
  const order = Array.isArray(priority?.order) ? priority.order : [];
  for (const raw of order) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const canonical = canonicalProviderId(raw);
    if (!configured.has(canonical)) {
      staleOrderIds.push(raw);
      continue;
    }
    if (disabled.has(canonical)) disabledOrderIds.push(raw);
    else activeOrderIds.push(raw);
  }
  return {
    staleOrderIds,
    disabledOrderIds,
    activeOrderIds,
    matchingCount: disabledOrderIds.length + activeOrderIds.length,
  };
}

export function getProviderPriorityEffectiveStatus(
  state: HubState,
  configs?: RoutingConfigs,
): ProviderPriorityEffectiveStatus {
  const priority = state.providerPriority;
  const orderIds = Array.isArray(priority?.order)
    ? priority.order.filter((id): id is string => typeof id === 'string')
    : [];
  const cfg = configs ?? DEFAULT_CONFIGS;
  const configuredIds = cfg.providers.providers.map((p) => p.id);
  const diag = diagnoseProviderPriority(priority, configuredIds, state.disabledProviders);
  const effectiveOrderIds = diag.activeOrderIds
    .map(canonicalProviderId)
    .filter((id, index, arr) => Boolean(id) && arr.indexOf(id) === index);

  if (!priority?.enabled) {
    return {
      active: false,
      state: 'disabled',
      orderIds,
      effectiveOrderIds,
      staleOrderIds: diag.staleOrderIds,
      disabledOrderIds: diag.disabledOrderIds,
      label: 'Disabled',
    };
  }

  if (!state.routing.allowAgentPickEngine) {
    const rawLock = normalizeRoutingTarget(state.routing.lockedTarget);
    const classified = classifyLockTarget(rawLock, cfg, state);
    if (classified.isExplicitSingleTarget || classified.isCliSingleLock) {
      return {
        active: false,
        state: 'inactive_single_target_locked',
        lockedTarget: classified.target,
        orderIds,
        effectiveOrderIds,
        staleOrderIds: diag.staleOrderIds,
        disabledOrderIds: diag.disabledOrderIds,
        label: 'Inactive (Single Target Locked)',
      };
    }
  }

  if (diag.activeOrderIds.length === 0) {
    return {
      active: false,
      state: 'inactive_no_matching_providers',
      orderIds,
      effectiveOrderIds,
      staleOrderIds: diag.staleOrderIds,
      disabledOrderIds: diag.disabledOrderIds,
      label: 'Inactive (No matching providers)',
    };
  }

  return {
    active: true,
    state: 'active',
    orderIds,
    effectiveOrderIds,
    staleOrderIds: diag.staleOrderIds,
    disabledOrderIds: diag.disabledOrderIds,
    label: 'Active',
  };
}

// ───────────────────────────── Stage 1 scope resolution (§2) ─────────────────────────────

function resolveTierStrategy(
  raw: string,
  configs: RoutingConfigs,
): { strategy: RoutingStrategy; tierId: string } | null {
  let id = (raw || '').trim();
  if (!id) return null;
  if (id.toLowerCase().startsWith('tier:')) id = id.slice('tier:'.length).trim();
  if (!id) return null;
  const normalized = normalizeRoutingTarget(id);
  if (DEFAULT_STRATEGIES.has(normalized)) {
    return { strategy: normalized as RoutingStrategy, tierId: normalized };
  }
  if (configs.tiers.tiers[normalized]) {
    return { strategy: 'custom_tier', tierId: normalized };
  }
  return null;
}

function isWorkbuddySelectorTarget(target: string): boolean {
  const trimmed = (target || '').trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  const colon = lower.indexOf(':');
  if (colon > 0) {
    return workbuddySelectorSourceIds(lower.slice(0, colon)) !== null;
  }
  if (lower === '*') return false;
  return workbuddySelectorSourceIds(lower) !== null;
}

function providerIdForSelector(
  target: string,
  configs?: RoutingConfigs,
  state?: HubState,
): string {
  const trimmed = (target || '').trim();
  if (!trimmed) return '';
  if (trimmed === 'ds' || trimmed.startsWith('ds:')) return 'deepseek';
  if (trimmed.startsWith('models/')) {
    const rest = trimmed.slice('models/'.length);
    const slash = rest.indexOf('/');
    if (slash > 0) return rest.slice(0, slash);
    const model = rest;
    if (configs) {
      const provider = configs.providers.providers.find(
        (p) =>
          Array.isArray(p.models) &&
          p.models.some((m) => m && typeof m.id === 'string' && m.id === model),
      );
      if (provider) return provider.id;
    }
    if (state && Array.isArray(state.disabledProviders)) {
      const match = state.disabledProviders.find(
        (id) => typeof id === 'string' && (model === id || model.startsWith(`${id}-`)),
      );
      if (match) return match;
    }
    return model;
  }
  const colon = trimmed.indexOf(':');
  if (colon > 0) return trimmed.slice(0, colon);
  return trimmed;
}

function classifyLockTarget(
  rawTarget: string,
  configs: RoutingConfigs,
  state?: HubState,
): TargetClassification {
  let raw = (rawTarget || '').trim();
  if (!raw) raw = 'auto';
  const normalized = normalizeRoutingTarget(raw);
  const target = normalized || 'auto';
  const lower = target.toLowerCase();

  if (lower === 'auto') {
    return {
      strategy: 'cheap_workhorse',
      target,
      tierId: 'cheap_workhorse',
      isExplicitSingleTarget: false,
      isCliSingleLock: false,
    };
  }

  const tier = resolveTierStrategy(target, configs);
  if (tier) {
    return {
      strategy: tier.strategy,
      target,
      tierId: tier.tierId,
      isExplicitSingleTarget: false,
      isCliSingleLock: false,
    };
  }

  if (parseWorkbuddySentinelEntry(target)) {
    return {
      strategy: 'single_target',
      target,
      isExplicitSingleTarget: false,
      isCliSingleLock: true,
    };
  }

  if (parseWorkbuddyActiveEntry(target)) {
    return {
      strategy: 'single_target',
      target,
      isExplicitSingleTarget: true,
      isCliSingleLock: true,
    };
  }

  if (isWorkbuddySelectorTarget(target)) {
    return {
      strategy: 'single_target',
      target,
      isExplicitSingleTarget: true,
      isCliSingleLock: true,
    };
  }

  const providerId = providerIdForSelector(target, configs, state);
  const provider = configs.providers.providers.find((p) => p.id === providerId);
  return {
    strategy: 'single_target',
    target,
    isExplicitSingleTarget: true,
    isCliSingleLock: provider?.driver === 'cli_subagent',
  };
}

function lookupKeys(request: RoutingPlanRequest): string[] {
  const raw =
    request.channel === 'native_subagent'
      ? [request.subagentKey, request.selector]
      : [request.subagentKey, request.tool];
  const out: string[] = [];
  for (const key of raw) {
    if (typeof key !== 'string') continue;
    const trimmed = key.trim();
    if (!trimmed) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function providedIgnoredArgs(request: RoutingPlanRequest): string[] {
  const out: string[] = [];
  if (typeof request.engine === 'string' && request.engine.trim()) out.push('engine');
  if (typeof request.tier === 'string' && request.tier.trim()) out.push('tier');
  if (typeof request.workbuddyModel === 'string' && request.workbuddyModel.trim()) {
    out.push('workbuddyModel');
  }
  return out;
}

function tierIdForDefaultStrategy(strategy: RoutingStrategy): string {
  switch (strategy) {
    case 'free_first':
      return 'free_first';
    case 'free_then_cheap':
      return 'free_then_cheap';
    case 'cheap_workhorse':
      return 'cheap_workhorse';
    case 'workbuddy_or_workhorse':
      return 'cheap_workhorse';
    default:
      return 'cheap_workhorse';
  }
}

function resolveScope(
  request: RoutingPlanRequest,
  state: HubState,
  configs: RoutingConfigs,
): ScopeResolution {
  const routing = state.routing;
  const providedArgs = providedIgnoredArgs(request);
  const keys = lookupKeys(request);
  const extState = state as ExtendedHubState;
  const overrides = extState.subagentOverrides;
  const defaults = extState.subagentDefaults;
  const withIgnored = (scope: ScopeDecision): ScopeDecision =>
    providedArgs.length ? { ...scope, ignoredArgs: providedArgs } : scope;
  const wbModelRaw =
    typeof request.workbuddyModel === 'string' ? request.workbuddyModel.trim() : '';
  const pinnedRaw = typeof request.pinnedProviderId === 'string' ? request.pinnedProviderId.trim() : '';
  if (pinnedRaw) {
    const normalized = normalizeRoutingTarget(pinnedRaw);
    const classified = classifyLockTarget(normalized, configs, state);
    return {
      scope: withIgnored({
        source: 'agent_explicit',
        strategy: classified.strategy,
        target: classified.target,
        ...(classified.tierId ? { tierId: classified.tierId } : {}),
        isExplicitLock: false,
        isExplicitSingleTarget: true,
        isCliSingleLock: classified.isCliSingleLock,
      }),
      reasonHint: { explicitEngine: pinnedRaw },
    };
  }

  // 1. global_lock
  if (!routing.allowAgentPickEngine) {
    const normalized = normalizeRoutingTarget(routing.lockedTarget);
    const classified = classifyLockTarget(normalized, configs, state);
    return {
      scope: withIgnored({
        source: 'global_lock',
        strategy: classified.strategy,
        target: classified.target,
        ...(classified.tierId ? { tierId: classified.tierId } : {}),
        isExplicitLock: true,
        isExplicitSingleTarget: classified.isExplicitSingleTarget,
        isCliSingleLock: classified.isCliSingleLock,
      }),
      reasonHint: {},
    };
  }

  // 2. subagent_lock (lock / fixed with non-empty target)
  if (overrides && keys.length > 0) {
    for (const key of keys) {
      const policy = overrides[key];
      if (!policy || typeof policy !== 'object') continue;
      const mode = String(policy.mode || '');
      if (
        (mode === 'lock' || mode === 'fixed') &&
        typeof policy.target === 'string' &&
        policy.target.trim()
      ) {
        const normalized = normalizeRoutingTarget(policy.target.trim());
        const classified = classifyLockTarget(normalized, configs, state);
        return {
          scope: withIgnored({
            source: 'subagent_lock',
            strategy: classified.strategy,
            target: classified.target,
            ...(classified.tierId ? { tierId: classified.tierId } : {}),
            isExplicitLock: true,
            isExplicitSingleTarget: classified.isExplicitSingleTarget,
            isCliSingleLock: classified.isCliSingleLock,
            ...(policy.thinkingLevel ? { thinkingLevel: policy.thinkingLevel } : {}),
          }),
          reasonHint: { lockMode: mode === 'fixed' ? 'fixed' : 'lock' },
        };
      }
    }
  }

  // 3. agent_explicit
  const tierRaw = typeof request.tier === 'string' ? request.tier.trim() : '';
  const engineRaw = typeof request.engine === 'string' ? request.engine.trim() : '';
  if (tierRaw || engineRaw || wbModelRaw) {
    if (tierRaw) {
      const tier = resolveTierStrategy(tierRaw, configs);
      if (tier) {
        const target = normalizeRoutingTarget(tierRaw);
        return {
          scope: {
            source: 'agent_explicit',
            strategy: tier.strategy,
            target,
            tierId: tier.tierId,
            isExplicitLock: false,
            isExplicitSingleTarget: false,
            isCliSingleLock: false,
          },
          reasonHint: { explicitTier: tierRaw },
        };
      }
      if (!engineRaw) {
        const normalized = normalizeRoutingTarget(tierRaw);
        const classified = classifyLockTarget(normalized, configs, state);
        return {
          scope: {
            source: 'agent_explicit',
            strategy: classified.strategy,
            target: classified.target,
            ...(classified.tierId ? { tierId: classified.tierId } : {}),
            isExplicitLock: false,
            isExplicitSingleTarget: classified.isExplicitSingleTarget,
            isCliSingleLock: classified.isCliSingleLock,
          },
          reasonHint: { explicitTier: tierRaw },
        };
      }
    }
    if (engineRaw) {
      const normalized = normalizeRoutingTarget(engineRaw);
      const classified = classifyLockTarget(normalized, configs, state);
      return {
        scope: {
          source: 'agent_explicit',
          strategy: classified.strategy,
          target: classified.target,
          ...(classified.tierId ? { tierId: classified.tierId } : {}),
          isExplicitLock: false,
          isExplicitSingleTarget: classified.isExplicitSingleTarget,
          isCliSingleLock: classified.isCliSingleLock,
          ...(wbModelRaw ? { requestedWorkbuddyModel: wbModelRaw } : {}),
        },
        reasonHint: { explicitEngine: engineRaw },
      };
    }
    if (wbModelRaw) {
      return {
        scope: {
          source: 'agent_explicit',
          strategy: 'workbuddy_or_workhorse',
          target: 'workbuddy',
          tierId: 'cheap_workhorse',
          isExplicitLock: false,
          isExplicitSingleTarget: true,
          isCliSingleLock: false,
          requestedWorkbuddyModel: wbModelRaw,
        },
        reasonHint: { explicitWorkbuddyModelOnly: true },
      };
    }
  }

  // 4a. explicit subagentDefaults
  if (defaults && typeof defaults === 'object') {
    for (const key of keys) {
      const entry = defaults[key];
      if (!entry || typeof entry !== 'object') continue;
      const rawStrategy = typeof entry.strategy === 'string' ? entry.strategy.trim() : '';
      let strategy: RoutingStrategy;
      let tierId: string;
      if (DEFAULT_SUBAGENT_STRATEGIES.has(rawStrategy)) {
        strategy = rawStrategy as RoutingStrategy;
        tierId = tierIdForDefaultStrategy(strategy);
      } else {
        const tier = resolveTierStrategy(rawStrategy, configs);
        if (tier) {
          strategy = tier.strategy;
          tierId = tier.tierId;
        } else if (rawStrategy) {
          strategy = rawStrategy as RoutingStrategy;
          tierId = rawStrategy;
        } else {
          strategy = 'cheap_workhorse';
          tierId = 'cheap_workhorse';
        }
      }
      const target =
        strategy === 'workbuddy_or_workhorse'
          ? 'workbuddy'
          : strategy === 'custom_tier'
            ? tierId
            : strategy;
      return {
        scope: {
          source: 'subagent_default',
          strategy,
          target,
          tierId,
          isExplicitLock: false,
          isExplicitSingleTarget: false,
          isCliSingleLock: false,
          ...(entry.thinkingLevel ? { thinkingLevel: entry.thinkingLevel } : {}),
        },
        reasonHint: {},
      };
    }
  }

  // 4b. legacy subagentOverrides free_then_cheap (unmigrated fixture/defense)
  if (overrides && keys.length > 0) {
    for (const key of keys) {
      const policy = overrides[key];
      if (policy && String(policy.mode || '') === 'free_then_cheap') {
        return {
          scope: {
            source: 'subagent_default',
            strategy: 'free_then_cheap',
            target: 'free_then_cheap',
            tierId: 'free_then_cheap',
            isExplicitLock: false,
            isExplicitSingleTarget: false,
            isCliSingleLock: false,
            ...(policy.thinkingLevel ? { thinkingLevel: policy.thinkingLevel } : {}),
          },
          reasonHint: { legacyOverride: true },
        };
      }
    }
  }

  // 4c. built-ins (channel-specific key only)
  const builtinKey =
    request.channel === 'native_subagent'
      ? typeof request.selector === 'string'
        ? request.selector.trim()
        : ''
      : typeof request.tool === 'string'
        ? request.tool.trim()
        : '';
  if (request.channel === 'native_subagent') {
    if (builtinKey === 'research') {
      return {
        scope: {
          source: 'subagent_default',
          strategy: 'free_then_cheap',
          target: 'free_then_cheap',
          tierId: 'free_then_cheap',
          isExplicitLock: false,
          isExplicitSingleTarget: false,
          isCliSingleLock: false,
        },
        reasonHint: {},
      };
    }
  } else {
    if (builtinKey === 'delegate_heavy_subagent') {
      return {
        scope: {
          source: 'subagent_default',
          strategy: 'free_then_cheap',
          target: 'free_then_cheap',
          tierId: 'free_then_cheap',
          isExplicitLock: false,
          isExplicitSingleTarget: false,
          isCliSingleLock: false,
        },
        reasonHint: {},
      };
    }
    if (builtinKey === 'offload_fast_task' || builtinKey === 'research') {
      return {
        scope: {
          source: 'subagent_default',
          strategy: 'free_then_cheap',
          target: 'free_then_cheap',
          tierId: 'free_then_cheap',
          isExplicitLock: false,
          isExplicitSingleTarget: false,
          isCliSingleLock: false,
        },
        reasonHint: {},
      };
    }
  }
  return {
    scope: {
      source: 'global_default',
      strategy: 'free_then_cheap',
      target: 'free_then_cheap',
      tierId: 'free_then_cheap',
      isExplicitLock: false,
      isExplicitSingleTarget: false,
      isCliSingleLock: false,
    },
    reasonHint: {},
  };
}

// ───────────────────────────── Stage 2 prechecks (§3) ─────────────────────────────

function workbuddyDisabledLabel(state: HubState, candidates: Array<string | undefined>): string {
  const disabled = Array.isArray(state.disabledProviders) ? state.disabledProviders : [];
  for (const candidate of candidates) {
    if (candidate && disabled.includes(candidate)) return candidate;
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    const source = normalizeWorkbuddySourceId(candidate);
    if (!source) continue;
    for (const id of disabled) {
      if (typeof id === 'string' && normalizeWorkbuddySourceId(id) === source) return id;
    }
  }
  return candidates.find(Boolean) ?? 'workbuddy';
}

function disabledLabelForProvider(state: HubState, providerId: string): string {
  const disabled = Array.isArray(state.disabledProviders) ? state.disabledProviders : [];
  if (disabled.includes(providerId)) return providerId;
  const canonical = normalizeWorkbuddySourceId(providerId);
  if (canonical) {
    const match = disabled.find(
      (id) => typeof id === 'string' && normalizeWorkbuddySourceId(id) === canonical,
    );
    if (match) return match;
  }
  return providerId;
}

function workbuddySelectorTargetDisabledLabel(
  request: RoutingPlanRequest,
  target: string,
  state: HubState,
  providers: readonly ProviderConfig[],
): string | undefined {
  const active = parseWorkbuddyActiveEntry(target);
  if (active) {
    const allDisabled = active.sourceIds.every((sourceId) => {
      const provider = resolveWorkbuddyProviderForSource(providers, sourceId);
      return isWorkbuddySourceDisabled(state, sourceId, provider?.id);
    });
    if (allDisabled) {
      const sourceId = active.sourceIds[0] ?? WORKBUDDY_SOURCE_CN;
      const provider = resolveWorkbuddyProviderForSource(providers, sourceId);
      return workbuddyDisabledLabel(state, [provider?.id, sourceId, target]);
    }
    return undefined;
  }

  if (isWorkbuddySelectorTarget(target)) {
    let sourceId: WorkbuddySourceId = WORKBUDDY_SOURCE_CN;
    const colon = target.indexOf(':');
    if (colon > 0) {
      const prefix = target.slice(0, colon).trim();
      const lowerPrefix = prefix.toLowerCase();
      const modelId = target.slice(colon + 1);
      sourceId = normalizeWorkbuddySourceId(prefix) ?? WORKBUDDY_SOURCE_CN;
      if (modelId && (lowerPrefix === 'workbuddy' || lowerPrefix === 'workbuddy_cli')) {
        const owner = findWorkbuddyModelOwnerSource(
          modelId,
          request.workbuddyModels,
          state,
          providers,
        );
        if (owner) sourceId = owner;
      }
      const provider =
        resolveWorkbuddyProviderForSource(providers, sourceId) ??
        providers.find((p) => p.id === prefix);
      if (isWorkbuddySourceDisabled(state, sourceId, provider?.id)) {
        return workbuddyDisabledLabel(state, [provider?.id, sourceId, target]);
      }
      return undefined;
    }
    sourceId = normalizeWorkbuddySourceId(target) ?? WORKBUDDY_SOURCE_CN;
    const provider = resolveWorkbuddyProviderForSource(providers, sourceId);
    if (isWorkbuddySourceDisabled(state, sourceId, provider?.id)) {
      return workbuddyDisabledLabel(state, [provider?.id, sourceId, target]);
    }
    return undefined;
  }
  return undefined;
}

function precheckTargetDisabled(
  request: RoutingPlanRequest,
  scope: ScopeDecision,
  state: HubState,
  configs: RoutingConfigs,
): string | undefined {
  const providers = configs.providers.providers;
  const target = (scope.target || '').trim();

  if (scope.isExplicitSingleTarget) {
    const wbLabel = workbuddySelectorTargetDisabledLabel(request, target, state, providers);
    if (parseWorkbuddyActiveEntry(target) || isWorkbuddySelectorTarget(target)) {
      return wbLabel;
    }

    const providerId = providerIdForSelector(target, configs, state);
    if (providerId && isProviderDisabled(state, providerId)) {
      return disabledLabelForProvider(state, providerId);
    }
    return undefined;
  }

  if (scope.isExplicitLock) {
    const sentinel = parseWorkbuddySentinelEntry(target);
    if (sentinel) {
      const allDisabled = sentinel.sourceIds.every((sourceId) => {
        const provider = resolveWorkbuddyProviderForSource(providers, sourceId);
        return isWorkbuddySourceDisabled(state, sourceId, provider?.id);
      });
      if (allDisabled) {
        const sourceId = sentinel.sourceIds[0] ?? WORKBUDDY_SOURCE_CN;
        const provider = resolveWorkbuddyProviderForSource(providers, sourceId);
        return workbuddyDisabledLabel(state, [provider?.id, sourceId, target]);
      }
      return undefined;
    }

    const wbLabel = workbuddySelectorTargetDisabledLabel(request, target, state, providers);
    if (wbLabel) return wbLabel;
    if (parseWorkbuddyActiveEntry(target) || isWorkbuddySelectorTarget(target)) {
      return undefined;
    }

    const providerId = providerIdForSelector(target, configs, state);
    if (providerId) {
      const provider = providers.find((p) => p.id === providerId);
      if (provider) {
        const wbSource = workbuddySourceForProvider(provider);
        if (isProviderDisabled(state, provider.id)) {
          return wbSource
            ? workbuddyDisabledLabel(state, [provider.id, wbSource, target])
            : disabledLabelForProvider(state, provider.id);
        }
        if (wbSource && isWorkbuddySourceDisabled(state, wbSource, provider.id)) {
          return workbuddyDisabledLabel(state, [provider.id, wbSource, target]);
        }
      }
    }
  }

  return undefined;
}

// ───────────────────────────── Stage 2 expansion (§3) ─────────────────────────────

/** Resolve a WorkBuddy selector prefix to its source(s); null for non-WorkBuddy prefixes. */
function workbuddySelectorSourceIds(prefix: string): WorkbuddySourceId[] | null {
  const lower = (prefix || '').trim().toLowerCase();
  if (!lower) return null;
  if (lower === '*' || lower === 'workbuddy') return [...WORKBUDDY_SOURCE_IDS];
  if (lower === 'workbuddy_cn') return [WORKBUDDY_SOURCE_CN];
  if (lower === 'workbuddy_intl') return [WORKBUDDY_SOURCE_INTL];
  const normalized = normalizeWorkbuddySourceId(lower);
  if (normalized) return [normalized];
  if (isWorkbuddyProviderId(lower)) return [WORKBUDDY_SOURCE_CN];
  return null;
}

function orderWorkbuddySources(sourceIds: readonly WorkbuddySourceId[]): WorkbuddySourceId[] {
  const out: WorkbuddySourceId[] = [];
  for (const sourceId of [WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL]) {
    if (sourceIds.includes(sourceId) && !out.includes(sourceId)) out.push(sourceId);
  }
  return out;
}

function pickActiveModelId(
  state: HubState,
  provider: ProviderConfig,
  sourceId: WorkbuddySourceId,
): string {
  const sourceState = resolveWorkbuddySourceState(state, sourceId);
  return (
    sourceState?.selectedModel ||
    state.providerSettings?.[provider.id]?.selectedModel ||
    provider.models?.[0]?.id ||
    ''
  );
}

function resolveActiveSelection(
  state: HubState,
  sourceId: WorkbuddySourceId,
  provider: ProviderConfig,
  requested?: string,
): { modelId: string; reason?: string; autoSwitched?: boolean; overwriteDefault?: boolean } {
  const sourceState = resolveWorkbuddySourceState(state, sourceId);
  const selected = pickActiveModelId(state, provider, sourceId);
  if (requested) {
    if (requested === selected) {
      return { modelId: selected };
    }
    if (sourceState?.allowAutoModelSwitch === false) {
      return { modelId: selected, reason: 'WorkBuddy model locked by user' };
    }
    const allowed = Array.isArray(sourceState?.allowedAutoModels)
      ? sourceState.allowedAutoModels
      : [];
    if (allowed.includes(requested)) {
      return {
        modelId: requested,
        reason: `Agent picked ${requested}`,
        autoSwitched: true,
        overwriteDefault: sourceState?.autoSwitchScope === 'overwrite_default',
      };
    }
    return {
      modelId: selected,
      reason: `Model ${requested} not in whitelist; fell back to ${selected}`,
    };
  }
  return { modelId: selected };
}

interface ActiveWorkbuddySelection {
  modelId: string;
  meta?: WorkbuddyRoutingModel;
  reason?: string;
  autoSwitched?: boolean;
  overwriteDefault?: boolean;
}

function resolveEligibleActiveSelection(
  state: HubState,
  request: RoutingPlanRequest,
  sourceId: WorkbuddySourceId,
  provider: ProviderConfig,
  requested?: string,
): ActiveWorkbuddySelection | null {
  const selection = resolveActiveSelection(state, sourceId, provider, requested);
  if (!selection.modelId) return null;
  const meta = metaForSource(request, sourceId, selection.modelId);
  if (selection.autoSwitched && meta && !isWorkbuddyModelEligible(meta)) {
    const fallback = pickActiveModelId(state, provider, sourceId);
    if (!fallback || fallback === selection.modelId) return null;
    const fallbackMeta = metaForSource(request, sourceId, fallback);
    if (fallbackMeta && !isWorkbuddyModelEligible(fallbackMeta)) return null;
    return {
      modelId: fallback,
      meta: fallbackMeta,
      reason: `Model ${selection.modelId} not eligible; fell back to ${fallback}`,
    };
  }
  if (meta && !isWorkbuddyModelEligible(meta)) return null;
  return {
    modelId: selection.modelId,
    meta,
    ...(selection.reason ? { reason: selection.reason } : {}),
    ...(selection.autoSwitched ? { autoSwitched: true } : {}),
    ...(selection.overwriteDefault !== undefined
      ? { overwriteDefault: selection.overwriteDefault }
      : {}),
  };
}

function metaForSource(
  request: RoutingPlanRequest,
  sourceId: WorkbuddySourceId,
  modelId: string,
): WorkbuddyRoutingModel | undefined {
  return resolveWorkbuddyModelsForSource(request.workbuddyModels, sourceId).find(
    (model) => model.id === modelId,
  );
}

function makeRawWorkbuddyNode(
  provider: ProviderConfig,
  sourceId: WorkbuddySourceId,
  modelId: string,
  chainIndex: number,
  request: RoutingPlanRequest,
  extra: Partial<RawNode> = {},
): RawNode | undefined {
  const spec = workbuddyModelSpec(provider, modelId);
  if (!spec) return undefined;
  const meta = metaForSource(request, sourceId, modelId);
  return {
    provider,
    model: spec,
    workbuddySource: sourceId,
    meta,
    chainIndex,
    ...extra,
  };
}

function expandSentinelEntry(
  entry: string,
  state: HubState,
  configs: RoutingConfigs,
  request: RoutingPlanRequest,
  now: number,
  startChainIndex: number,
  pinOrder?: number,
  options: { skipUnavailable?: boolean } = {},
): RawNode[] {
  const parsed = parseWorkbuddySentinelEntry(entry);
  if (!parsed) return [];
  const originalSourceIds = parsed.sourceIds;
  let sourceIds = originalSourceIds;
  if (parsed.tier !== 'free') {
    const expiring: WorkbuddySourceId[] = [];
    const rest: WorkbuddySourceId[] = [];
    for (const sourceId of originalSourceIds) {
      if (workbuddySourceHasExpiringCredits(state, sourceId, now)) expiring.push(sourceId);
      else rest.push(sourceId);
    }
    sourceIds = [...expiring, ...rest];
  }
  const out: RawNode[] = [];
  let chain = startChainIndex;
  for (const sourceId of sourceIds) {
    const provider = resolveWorkbuddyProviderForSource(configs.providers.providers, sourceId);
    if (!provider) continue;
    if (
      options.skipUnavailable &&
      (isWorkbuddySourceDisabled(state, sourceId, provider.id) ||
        !isWorkbuddySourceEligible(state, sourceId, provider))
    ) {
      continue;
    }
    const models = resolveWorkbuddyModelsForSource(request.workbuddyModels, sourceId)
      .filter(isWorkbuddyModelEligible)
      .filter((meta) => {
        if (parsed.tier === 'free') return isWorkbuddyModelFree(meta);
        return (
          !isWorkbuddyModelFree(meta) &&
          meta.multiplier > 0 &&
          meta.multiplier <= WORKBUDDY_LOW_COST_MAX_MULTIPLIER
        );
      })
      .sort((a, b) => a.multiplier - b.multiplier || a.id.localeCompare(b.id));
    for (const meta of models) {
      const spec = workbuddyModelSpec(provider, meta.id);
      if (!spec) continue;
      out.push({
        provider,
        model: spec,
        workbuddySource: sourceId,
        meta,
        chainIndex: chain,
        ...(pinOrder !== undefined ? { pinOrder } : {}),
      });
      chain += 1;
    }
  }
  return out;
}

function expandWorkbuddySourceActive(
  sourceIds: readonly WorkbuddySourceId[],
  state: HubState,
  configs: RoutingConfigs,
  request: RoutingPlanRequest,
  startChainIndex: number,
  options: { pinOrder?: number; requestedModel?: string; skipUnavailable?: boolean } = {},
): RawNode[] {
  const out: RawNode[] = [];
  let chain = startChainIndex;
  for (const sourceId of orderWorkbuddySources(sourceIds)) {
    const provider = resolveWorkbuddyProviderForSource(configs.providers.providers, sourceId);
    if (!provider) continue;
    if (
      options.skipUnavailable &&
      (isWorkbuddySourceDisabled(state, sourceId, provider.id) ||
        !isWorkbuddySourceEligible(state, sourceId, provider))
    ) {
      continue;
    }
    const selection = resolveEligibleActiveSelection(
      state,
      request,
      sourceId,
      provider,
      options.requestedModel,
    );
    if (!selection) continue;
    const spec = workbuddyModelSpec(provider, selection.modelId);
    if (!spec) continue;
    out.push({
      provider,
      model: spec,
      workbuddySource: sourceId,
      meta: selection.meta,
      chainIndex: chain,
      ...(options.pinOrder !== undefined ? { pinOrder: options.pinOrder } : {}),
      ...(selection.reason ? { reason: selection.reason } : {}),
      ...(selection.autoSwitched ? { autoSwitched: true } : {}),
      ...(selection.overwriteDefault !== undefined
        ? { overwriteDefault: selection.overwriteDefault }
        : {}),
    });
    chain += 1;
  }
  return out;
}

function expandWorkbuddyModelSelector(
  entry: string,
  state: HubState,
  configs: RoutingConfigs,
  request: RoutingPlanRequest,
  startChainIndex: number,
  pinOrder?: number,
  skipUnavailable = false,
): RawNode[] {
  const split = splitNodeKey(entry);
  const rawPrefix = (split.providerId || '').trim();
  const rawModelId = (split.modelId || '').trim();
  const providers = configs.providers.providers;
  const prefixSources = workbuddySelectorSourceIds(rawPrefix);
  if (!prefixSources) {
    if (!rawPrefix || !rawModelId) return [];
    const providerId = rawPrefix === 'ds' ? 'deepseek' : rawPrefix;
    const provider = providers.find((p) => p.id === providerId);
    if (!provider) return [];
    if (skipUnavailable) {
      if (!isChainProviderAvailable(provider, state)) return [];
      if (request.visibleProviderIds && !request.visibleProviderIds.has(provider.id)) return [];
      if (
        request.cliReady === false &&
        provider.driver === 'cli_subagent' &&
        !isQoderTraeProviderId(provider.id)
      )
        return [];
    }
    const model = provider.models?.find((m) => m.id === rawModelId);
    if (!model) return [];
    return [
      {
        provider,
        model,
        chainIndex: startChainIndex,
        ...(pinOrder !== undefined ? { pinOrder } : {}),
      },
    ];
  }
  const requested =
    typeof request.workbuddyModel === 'string' ? request.workbuddyModel.trim() : '';
  const lowerModelId = rawModelId.toLowerCase();
  const isActive = !rawModelId || lowerModelId === 'active';
  if (isActive) {
    const out: RawNode[] = [];
    let chain = startChainIndex;
    for (const sourceId of orderWorkbuddySources(prefixSources)) {
      const provider = resolveWorkbuddyProviderForSource(providers, sourceId);
      if (!provider) continue;
      if (
        skipUnavailable &&
        (isWorkbuddySourceDisabled(state, sourceId, provider.id) ||
          !isWorkbuddySourceEligible(state, sourceId, provider))
      ) {
        continue;
      }
      const selection = resolveEligibleActiveSelection(
        state,
        request,
        sourceId,
        provider,
        requested || undefined,
      );
      if (!selection) continue;
      const node = makeRawWorkbuddyNode(provider, sourceId, selection.modelId, chain, request, {
        ...(pinOrder !== undefined ? { pinOrder } : {}),
        ...(selection.reason ? { reason: selection.reason } : {}),
        ...(selection.autoSwitched ? { autoSwitched: true } : {}),
        ...(selection.overwriteDefault !== undefined
          ? { overwriteDefault: selection.overwriteDefault }
          : {}),
      });
      if (!node) continue;
      out.push(node);
      chain += 1;
    }
    return out;
  }

  let sourceIds = orderWorkbuddySources(prefixSources);
  const owner = findWorkbuddyModelOwnerSource(
    rawModelId,
    request.workbuddyModels,
    state,
    providers,
  );
  if (owner) sourceIds = [owner];

  const out: RawNode[] = [];
  let chain = startChainIndex;
  for (const sourceId of sourceIds) {
    let provider = resolveWorkbuddyProviderForSource(providers, sourceId);
    if (!provider) {
      provider = providers.find(
        (p) =>
          p.id === rawPrefix ||
          normalizeWorkbuddySourceId(p.id) === sourceId ||
          workbuddySourceForProvider(p) === sourceId,
      );
    }
    if (!provider) continue;
    if (
      skipUnavailable &&
      (isWorkbuddySourceDisabled(state, sourceId, provider.id) ||
        !isWorkbuddySourceEligible(state, sourceId, provider))
    ) {
      continue;
    }
    const explicitMeta = findWorkbuddyRoutingModel(rawModelId, request.workbuddyModels, sourceId);
    const explicitEligible = Boolean(explicitMeta && isWorkbuddyModelEligible(explicitMeta));
    if (explicitEligible) {
      const node = makeRawWorkbuddyNode(provider, sourceId, rawModelId, chain, request, {
        ...(pinOrder !== undefined ? { pinOrder } : {}),
      });
      if (!node) continue;
      out.push(node);
      chain += 1;
      continue;
    }
    const fallback = resolveEligibleActiveSelection(
      state,
      request,
      sourceId,
      provider,
      requested || undefined,
    );
    if (!fallback) continue;
    const reason =
      fallback.reason ||
      (explicitMeta
        ? `Model ${rawModelId} not eligible; fell back to ${fallback.modelId}`
        : `Unknown WorkBuddy model ${rawModelId}; fell back to ${fallback.modelId}`);
    const node = makeRawWorkbuddyNode(provider, sourceId, fallback.modelId, chain, request, {
      ...(pinOrder !== undefined ? { pinOrder } : {}),
      reason,
    });
    if (!node) continue;
    out.push(node);
    chain += 1;
  }
  return out;
}

function pickApiModel(
  provider: ProviderConfig,
  state: HubState,
  explicitModelId?: string,
): ProviderModelSpec | undefined {
  if (!Array.isArray(provider.models) || provider.models.length === 0) return undefined;
  if (explicitModelId) {
    const match = provider.models.find((m) => m.id === explicitModelId);
    if (match) return match;
  }
  const usable = provider.models.filter(
    (m) =>
      m &&
      typeof m.id === 'string' &&
      m.id &&
      m.available !== false &&
      isModelAllowedByWhitelist(state, provider.id, m.id) &&
      isUnsupportedSubagentModel(provider.id, m) === null,
  );
  const selected = state.providerSettings?.[provider.id]?.selectedModel;
  if (selected) {
    const match = usable.find((m) => m.id === selected);
    if (match) return match;
  }
  if (usable.length > 0) return usable[0];
  return undefined;
}

/**
 * Every eligible API model of a provider, in preference order: the explicitly
 * requested model / persisted `selectedModel` first (only when it is itself
 * eligible), then the remaining models in their original configured order.
 * Excludes unavailable, non-whitelisted and unsupported models.
 */
function collectEligibleApiModels(
  provider: ProviderConfig,
  state: HubState,
  requestedModel?: string,
): ProviderModelSpec[] {
  const models = Array.isArray(provider.models) ? provider.models : [];
  const eligible = models.filter(
    (m) =>
      m &&
      typeof m.id === 'string' &&
      m.id &&
      m.available !== false &&
      isModelAllowedByWhitelist(state, provider.id, m.id) &&
      isUnsupportedSubagentModel(provider.id, m) === null,
  );
  if (eligible.length === 0) return [];
  const preferred = [requestedModel, state.providerSettings?.[provider.id]?.selectedModel].filter(
    (id): id is string => typeof id === 'string' && id.length > 0,
  );
  const firstId = preferred.find((id) => eligible.some((m) => m.id === id));
  if (!firstId) return eligible;
  return [
    ...eligible.filter((m) => m.id === firstId),
    ...eligible.filter((m) => m.id !== firstId),
  ];
}

/**
 * Multi-model expansion for a bare/qualified provider API branch. Falls back to
 * the single `pickApiModel` node so diagnostics still surface a lone candidate.
 */
function expandApiModelNodes(
  provider: ProviderConfig,
  state: HubState,
  base: { chainIndex: number; pinOrder?: number },
  requestedModel?: string,
): RawNode[] {
  const models = collectEligibleApiModels(provider, state, requestedModel);
  if (models.length > 0) {
    return models.map((model) => ({
      provider,
      model,
      chainIndex: base.chainIndex,
      ...(base.pinOrder !== undefined ? { pinOrder: base.pinOrder } : {}),
    }));
  }
  const model = pickApiModel(provider, state, requestedModel);
  if (!model) return [];
  return [
    {
      provider,
      model,
      chainIndex: base.chainIndex,
      ...(base.pinOrder !== undefined ? { pinOrder: base.pinOrder } : {}),
    },
  ];
}

function isChainProviderAvailable(provider: ProviderConfig, state: HubState): boolean {
  if (provider.driver === 'agy_official_native' || provider.escalation_only === true) return false;
  if (isProviderDisabled(state, provider.id)) return false;
  const wbSource = workbuddySourceForProvider(provider);
  if (
    wbSource &&
    (isWorkbuddySourceDisabled(state, wbSource, provider.id) ||
      !isWorkbuddySourceEligible(state, wbSource, provider))
  ) {
    return false;
  }
  return true;
}

function expandChainEntry(
  entry: string,
  state: HubState,
  configs: RoutingConfigs,
  request: RoutingPlanRequest,
  now: number,
  startChainIndex: number,
  pinOrder?: number,
): RawNode[] {
  const trimmed = (entry || '').trim();
  if (!trimmed) return [];

  if (parseWorkbuddySentinelEntry(trimmed)) {
    return expandSentinelEntry(trimmed, state, configs, request, now, startChainIndex, pinOrder, {
      skipUnavailable: true,
    });
  }

  const active = parseWorkbuddyActiveEntry(trimmed);
  if (active) {
    return expandWorkbuddySourceActive(active.sourceIds, state, configs, request, startChainIndex, {
      ...(pinOrder !== undefined ? { pinOrder } : {}),
      skipUnavailable: true,
    });
  }

  if (!trimmed.includes(':')) {
    const wbSources = workbuddySelectorSourceIds(trimmed);
    if (wbSources) {
      return expandWorkbuddySourceActive(wbSources, state, configs, request, startChainIndex, {
        ...(pinOrder !== undefined ? { pinOrder } : {}),
        skipUnavailable: true,
      });
    }
    const wbSource = normalizeWorkbuddySourceId(trimmed);
    if (wbSource) {
      return expandWorkbuddySourceActive([wbSource], state, configs, request, startChainIndex, {
        ...(pinOrder !== undefined ? { pinOrder } : {}),
        skipUnavailable: true,
      });
    }
    const providerId = trimmed === 'ds' ? 'deepseek' : trimmed;
    const provider = configs.providers.providers.find((p) => p.id === providerId);
    if (!provider) return [];
    if (!isChainProviderAvailable(provider, state)) return [];
    return expandApiModelNodes(provider, state, { chainIndex: startChainIndex, pinOrder });
  }

  const split = splitNodeKey(trimmed);
  const rawPrefix = (split.providerId || '').trim();
  if (workbuddySelectorSourceIds(rawPrefix)) {
    return expandWorkbuddyModelSelector(
      trimmed,
      state,
      configs,
      request,
      startChainIndex,
      pinOrder,
      true,
    );
  }
  const providerId = rawPrefix === 'ds' ? 'deepseek' : rawPrefix;
  const provider = configs.providers.providers.find((p) => p.id === providerId);
  if (!provider) return [];
  if (!isChainProviderAvailable(provider, state)) return [];
  return expandApiModelNodes(
    provider,
    state,
    { chainIndex: startChainIndex, pinOrder },
    split.modelId || undefined,
  );
}

function expandChainEntries(
  chain: readonly string[],
  state: HubState,
  configs: RoutingConfigs,
  request: RoutingPlanRequest,
  now: number,
  pinOrder?: number,
): RawNode[] {
  const out: RawNode[] = [];
  let chainIndex = 0;
  for (const entry of chain) {
    if (typeof entry !== 'string') continue;
    const nodes = expandChainEntry(entry, state, configs, request, now, chainIndex, pinOrder);
    out.push(...nodes);
    chainIndex += nodes.length;
  }
  return out;
}

function expandSingleTarget(
  scope: ScopeDecision,
  state: HubState,
  configs: RoutingConfigs,
  request: RoutingPlanRequest,
  now: number,
): RawNode[] {
  const target = (scope.target || '').trim();
  if (!target) return [];

  if (parseWorkbuddySentinelEntry(target)) {
    return expandSentinelEntry(target, state, configs, request, now, 0);
  }

  const active = parseWorkbuddyActiveEntry(target);
  if (active) {
    return expandWorkbuddySourceActive(active.sourceIds, state, configs, request, 0, {
      requestedModel: scope.requestedWorkbuddyModel,
    });
  }

  if (isWorkbuddySelectorTarget(target)) {
    if (target.includes(':')) {
      return expandWorkbuddyModelSelector(target, state, configs, request, 0);
    }
    const sourceIds = workbuddySelectorSourceIds(target) ?? [
      normalizeWorkbuddySourceId(target) ?? WORKBUDDY_SOURCE_CN,
    ];
    return expandWorkbuddySourceActive(sourceIds, state, configs, request, 0, {
      requestedModel: scope.requestedWorkbuddyModel,
    });
  }

  const providerId = providerIdForSelector(target, configs, state);
  const provider = configs.providers.providers.find((p) => p.id === providerId);
  if (!provider) return [];
  let explicitModelId: string | undefined;
  if (target.startsWith('models/')) {
    const rest = target.slice('models/'.length);
    const slash = rest.indexOf('/');
    if (slash > 0) explicitModelId = rest.slice(slash + 1) || undefined;
  } else if (target.includes(':')) {
    explicitModelId = target.slice(target.indexOf(':') + 1) || undefined;
  }
  return expandApiModelNodes(provider, state, { chainIndex: 0 }, explicitModelId);
}

function buildConfiguredPool(
  mode: 'all' | 'lowcost' | 'free_then_cheap',
  state: HubState,
  configs: RoutingConfigs,
  request: RoutingPlanRequest,
): RawNode[] {
  const out: RawNode[] = [];
  let chain = 0;
  for (const provider of configs.providers.providers) {
    if (!provider) continue;
    const wbSource = workbuddySourceForProvider(provider);
    if (wbSource) {
      const models = resolveWorkbuddyModelsForSource(request.workbuddyModels, wbSource).filter(
        isWorkbuddyModelEligible,
      );
      for (const meta of models) {
        const free = isWorkbuddyModelFree(meta);
        const lowcost =
          !free && meta.multiplier > 0 && meta.multiplier <= WORKBUDDY_LOW_COST_MAX_MULTIPLIER;
        if (mode === 'lowcost' && !lowcost) continue;
        if (mode === 'free_then_cheap' && !(free || lowcost)) continue;
        const spec = workbuddyModelSpec(provider, meta.id);
        if (!spec) continue;
        out.push({
          provider,
          model: spec,
          workbuddySource: wbSource,
          meta,
          chainIndex: chain,
        });
        chain += 1;
      }
      continue;
    }
    if (provider.driver === 'agy_official_native' || provider.escalation_only === true) continue;
    const isRoutableCli = provider.driver === 'cli_subagent' && isQoderTraeProviderId(provider.id);
    const isRoutableIde = provider.driver === 'ide';
    if (provider.driver !== 'api_agent' && !isRoutableCli && !isRoutableIde && mode !== 'all') continue;
    if (!Array.isArray(provider.models)) continue;
    for (const model of provider.models) {
      if (!model || typeof model.id !== 'string' || !model.id) continue;
      out.push({ provider, model, chainIndex: chain });
      chain += 1;
    }
  }
  return out;
}

function buildChainNodeIndex(
  tierName: string,
  state: HubState,
  configs: RoutingConfigs,
  request: RoutingPlanRequest,
  now: number,
): Map<string, number> {
  const map = new Map<string, number>();
  const chain = configs.tiers.tiers[tierName]?.chain;
  if (!Array.isArray(chain)) return map;
  chain.forEach((entry, index) => {
    if (typeof entry !== 'string') return;
    const trimmed = entry.trim();
    const isBareNonWb =
      trimmed.length > 0 &&
      !trimmed.includes(':') &&
      !parseWorkbuddySentinelEntry(trimmed) &&
      !parseWorkbuddyActiveEntry(trimmed) &&
      !workbuddySelectorSourceIds(trimmed) &&
      !normalizeWorkbuddySourceId(trimmed);
    if (isBareNonWb) {
      const providerId = trimmed === 'ds' ? 'deepseek' : trimmed;
      const provider = configs.providers.providers.find((p) => p.id === providerId);
      if (provider && isChainProviderAvailable(provider, state) && Array.isArray(provider.models)) {
        for (const model of provider.models) {
          if (!model || typeof model.id !== 'string' || !model.id) continue;
          const key = nodeKey(provider.id, model.id);
          if (!map.has(key)) map.set(key, index);
        }
        return;
      }
    }
    const nodes = expandChainEntry(entry, state, configs, request, now, 0);
    for (const node of nodes) {
      const key = nodeKey(node.provider.id, node.model.id);
      if (!map.has(key)) map.set(key, index);
      const wbSource = node.workbuddySource ?? workbuddySourceForProvider(node.provider);
      if (wbSource) {
        const sourceKey = `${wbSource}:${node.model.id}`;
        if (!map.has(sourceKey)) map.set(sourceKey, index);
      }
    }
  });
  return map;
}

function assignFreeThenCheapChainIndex(
  nodes: RawNode[],
  state: HubState,
  configs: RoutingConfigs,
  request: RoutingPlanRequest,
  now: number,
): RawNode[] {
  const freeChain = buildChainNodeIndex('free_first', state, configs, request, now);
  const cheapChain = buildChainNodeIndex('cheap_workhorse', state, configs, request, now);
  const sourceOrder = getWorkbuddySourceOrder(state);
  const sourceIndex = (sourceId: WorkbuddySourceId | undefined): number => {
    if (!sourceId) return 2;
    const index = sourceOrder.indexOf(sourceId);
    return index >= 0 ? index : 2;
  };
  const SOURCE_STRIDE = 1_000_000_000;
  const API_BASE = 10 * SOURCE_STRIDE;

  return nodes.map((node) => {
    const wbSource = node.workbuddySource ?? workbuddySourceForProvider(node.provider);
    const isWb = Boolean(wbSource);
    const key = nodeKey(node.provider.id, node.model.id);
    const free = isWb
      ? node.meta
        ? isWorkbuddyModelFree(node.meta)
        : false
      : isModelFree(node.provider, node.model);
    const map = free ? freeChain : cheapChain;
    let chainRank = map.get(key);
    if (chainRank === undefined && wbSource) {
      chainRank = map.get(`${wbSource}:${node.model.id}`);
    }
    const safeRank =
      chainRank === undefined ? SOURCE_STRIDE - 1 : Math.min(chainRank, SOURCE_STRIDE - 1);
    const base = isWb ? sourceIndex(wbSource) * SOURCE_STRIDE : API_BASE;
    return { ...node, chainIndex: base + safeRank };
  });
}

function expandForScope(
  scope: ScopeDecision,
  state: HubState,
  configs: RoutingConfigs,
  request: RoutingPlanRequest,
  now: number,
): RawNode[] {
  switch (scope.strategy) {
    case 'single_target':
      return expandSingleTarget(scope, state, configs, request, now);

    case 'free_first': {
      // Broad free-first preference: always consider the FULL configured pool so
      // paid providers and custom/unchained providers are never excluded.
      return buildConfiguredPool('all', state, configs, request);
    }

    case 'free_then_cheap': {
      const pool = buildConfiguredPool('all', state, configs, request);
      return assignFreeThenCheapChainIndex(pool, state, configs, request, now);
    }

    case 'cheap_workhorse': {
      // Broad cheap-workhorse preference: always consider the FULL configured pool.
      const chainNodes = buildConfiguredPool('all', state, configs, request);
      const legacyWorkbuddyCli =
        (typeof request.tier === 'string' && request.tier.trim() === 'workbuddy_cli') ||
        (typeof request.engine === 'string' && request.engine.trim() === 'workbuddy_cli');
      if (!legacyWorkbuddyCli) return chainNodes;
      const out: RawNode[] = [];
      const sourceOrder = getWorkbuddySourceOrder(state);
      for (let pin = 0; pin < sourceOrder.length; pin += 1) {
        const sourceId = sourceOrder[pin];
        if (!sourceId) continue;
        const provider = resolveWorkbuddyProviderForSource(configs.providers.providers, sourceId);
        if (!provider) continue;
        const nodes = expandWorkbuddySourceActive([sourceId], state, configs, request, 0, {
          pinOrder: pin,
          skipUnavailable: true,
        });
        out.push(...nodes.map((node) => ({ ...node, pinOrder: pin, chainIndex: 0 })));
      }
      out.push(...chainNodes);
      const bestByKey = new Map<string, RawNode>();
      for (const node of out) {
        const key = nodeKey(node.provider.id, node.model.id);
        const prev = bestByKey.get(key);
        if (!prev) {
          bestByKey.set(key, node);
          continue;
        }
        const prevPin = prev.pinOrder ?? Number.MAX_SAFE_INTEGER;
        const nextPin = node.pinOrder ?? Number.MAX_SAFE_INTEGER;
        const prevChain = prev.chainIndex ?? Number.MAX_SAFE_INTEGER;
        const nextChain = node.chainIndex ?? Number.MAX_SAFE_INTEGER;
        if (nextPin < prevPin || (nextPin === prevPin && nextChain < prevChain)) {
          bestByKey.set(key, node);
        }
      }
      return Array.from(bestByKey.values());
    }

    case 'custom_tier': {
      const tierId = scope.tierId || '';
      const tier = tierId ? configs.tiers.tiers[tierId] : undefined;
      if (tier && Array.isArray(tier.chain)) {
        return expandChainEntries(tier.chain, state, configs, request, now);
      }
      return buildConfiguredPool('all', state, configs, request);
    }

    case 'workbuddy_or_workhorse': {
      const out: RawNode[] = [];
      const sourceOrder = getWorkbuddySourceOrder(state);
      // Only pin WorkBuddy ahead of the pool when an explicit WorkBuddy model was requested.
      const pinWorkbuddy = scope.isExplicitSingleTarget === true;
      for (let pin = 0; pin < 2; pin += 1) {
        const sourceId = sourceOrder[pin];
        if (!sourceId) continue;
        const provider = resolveWorkbuddyProviderForSource(configs.providers.providers, sourceId);
        if (!provider) continue;
        const nodes = expandWorkbuddySourceActive([sourceId], state, configs, request, 0, {
          ...(pinWorkbuddy ? { pinOrder: pin } : {}),
          requestedModel: scope.requestedWorkbuddyModel,
          skipUnavailable: true,
        });
        out.push(
          ...nodes.map((node) => ({
            ...node,
            ...(pinWorkbuddy ? { pinOrder: pin } : {}),
            chainIndex: 0,
          })),
        );
      }
      // Remainder pool: FULL configured pool (WorkBuddy + all API/CLI providers).
      const pool = buildConfiguredPool('all', state, configs, request);
      out.push(
        ...pool.map((node, index) => ({
          ...node,
          ...(pinWorkbuddy ? { pinOrder: 2 } : {}),
          chainIndex: index,
        })),
      );
      const bestByKey = new Map<string, RawNode>();
      for (const node of out) {
        const key = nodeKey(node.provider.id, node.model.id);
        const prev = bestByKey.get(key);
        if (!prev) {
          bestByKey.set(key, node);
          continue;
        }
        const prevPin = prev.pinOrder ?? Number.MAX_SAFE_INTEGER;
        const nextPin = node.pinOrder ?? Number.MAX_SAFE_INTEGER;
        const prevChain = prev.chainIndex ?? Number.MAX_SAFE_INTEGER;
        const nextChain = node.chainIndex ?? Number.MAX_SAFE_INTEGER;
        if (nextPin < prevPin || (nextPin === prevPin && nextChain < prevChain)) {
          bestByKey.set(key, node);
        }
      }
      return Array.from(bestByKey.values());
    }

    default:
      return [];
  }
}

function resolveMaxContextPct(scope: ScopeDecision, configs: RoutingConfigs): number {
  let tierId: string | undefined;
  switch (scope.strategy) {
    case 'free_first':
      tierId = 'free_first';
      break;
    case 'free_then_cheap':
      tierId = 'free_then_cheap';
      break;
    case 'workbuddy_or_workhorse':
      tierId = 'cheap_workhorse';
      break;
    case 'cheap_workhorse':
      tierId = scope.tierId || 'cheap_workhorse';
      break;
    case 'custom_tier':
      tierId = scope.tierId;
      break;
    default:
      tierId = scope.tierId;
      break;
  }
  const tier = tierId ? configs.tiers.tiers[tierId] : undefined;
  return tier?.max_context_pct ?? 1;
}

// ───────────────────────────── Stage 2 hard gate (§3) ─────────────────────────────

function gateNode(
  raw: RawNode,
  scope: ScopeDecision,
  request: RoutingPlanRequest,
  state: HubState,
  now: number,
  maxContextPct: number,
  skipped: Array<{ nodeKey: string; reason: string }>,
  skippedSeen: Set<string>,
): GateResult {
  const provider = raw.provider;
  const model = raw.model;
  const key = nodeKey(provider.id, model.id);
  const wbSource = raw.workbuddySource ?? workbuddySourceForProvider(provider);
  const addSkipped = (reason: string): GateResult => {
    const token = `${key}|${reason}`;
    if (!skippedSeen.has(token)) {
      skippedSeen.add(token);
      skipped.push({ nodeKey: key, reason });
    }
    return {};
  };

  // 0. Agy Official escalation-only isolation (never enters automatic routing pools)
  if (provider.driver === 'agy_official_native' || provider.escalation_only === true) {
    return addSkipped('agy_official_escalation_only');
  }

  // 1. Disabled
  const disabled = wbSource
    ? isProviderDisabled(state, provider.id) || isWorkbuddySourceDisabled(state, wbSource, provider.id)
    : isProviderDisabled(state, provider.id);
  if (disabled) {
    if (scope.isExplicitSingleTarget) {
      const label = wbSource
        ? workbuddyDisabledLabel(state, [provider.id, wbSource, scope.target])
        : disabledLabelForProvider(state, provider.id);
      return { reject: { code: 'POLICY_DISABLED', label } };
    }
    return addSkipped('provider_disabled');
  }

  // 2. Channel isolation
  if (request.channel === 'native_subagent') {
    if (scope.isCliSingleLock) {
      return { reject: { code: 'NO_CANDIDATES', label: scope.target } };
    }
    if (provider.driver === 'cli_subagent' || provider.driver === 'ide') {
      return addSkipped('cli_channel_isolated');
    }
  }

  // 3. Visibility / readiness / eligibility
  if (request.visibleProviderIds) {
    if (wbSource) {
      if (!isWorkbuddyProviderVisible(request.visibleProviderIds, provider, wbSource)) {
        return addSkipped('not_visible');
      }
    } else if (!request.visibleProviderIds.has(provider.id)) {
      return addSkipped('not_visible');
    }
  }
  if (
    request.cliReady === false &&
    provider.driver === 'cli_subagent' &&
    !isQoderTraeProviderId(provider.id)
  ) {
    return addSkipped('cli_not_configured');
  }
  if (wbSource && !isWorkbuddySourceEligible(state, wbSource, provider)) {
    return addSkipped('source_unavailable');
  }

  // 4. Model eligibility (configured WorkBuddy models may lack routing meta)
  let meta = raw.meta;
  if (wbSource) {
    if (!meta) meta = metaForSource(request, wbSource, model.id);
    if (meta && !isWorkbuddyModelEligible(meta)) {
      return addSkipped('model_ineligible');
    }
  }
  if (model.available === false) {
    return addSkipped('model_unavailable');
  }
  if (
    !isModelAllowedByWhitelist(state, provider.id, model.id) ||
    (wbSource && !isModelAllowedByWhitelist(state, wbSource, model.id))
  ) {
    return addSkipped('not_in_model_whitelist');
  }

  // Bucket / cost family / native cost
  let bucket: 0 | 1 | 2;
  let costFamily: 'workbuddy' | 'api';
  let nativeCost: number;
  if (wbSource) {
    const free = meta ? isWorkbuddyModelFree(meta) : false;
    const expiring = !free && workbuddySourceHasExpiringCredits(state, wbSource, now);
    bucket = free ? 0 : expiring ? 1 : 2;
    nativeCost = free ? 0 : meta?.multiplier ?? 0;
    costFamily = 'workbuddy';
  } else {
    const free = isModelFree(provider, model);
    bucket = free ? 0 : 2;
    nativeCost = free ? 0 : blendedModelCost(provider, model);
    costFamily = 'api';
  }

  // 5. Free quota stoploss
  let warning = raw.warning;
  if (wbSource && meta && bucket === 0 && isWorkbuddyFreeQuotaExhausted(meta, now)) {
    // Only an explicit single-target CLI/WorkBuddy lock overrides the free-quota stoploss.
    // Broad tier preferences skip the exhausted model so allowance/gifted/paid models take over.
    if (scope.isExplicitSingleTarget || scope.isCliSingleLock) {
      const overrideWarning = workbuddyFreeQuotaOverrideWarning(meta, now);
      if (overrideWarning) warning = overrideWarning;
    } else {
      return addSkipped('free_quota_exhausted');
    }
  }

  // 6. Cooldown, exclusive busy-occupancy lock & unified provider availability gate
  if (isExclusiveProvider(provider.id, provider.driver) && isProviderBusyInTasks(provider.id, state.tasks)) {
    return addSkipped('cooldown');
  }
  const providerAvail = evaluateProviderPreflight(provider.id, state, now);
  if (providerAvail.unavailable) {
    return addSkipped('cooldown');
  }
  if (wbSource) {
    if (isWorkbuddyNodeCoolingDown(state, provider.id, wbSource, key, now)) {
      return addSkipped('cooldown');
    }
  } else if (isNodeCoolingDown(state, provider.id, key, now)) {
    return addSkipped('cooldown');
  }
  if (sharedNodeCircuitBreaker.getState(key, now) === 'OPEN') {
    return addSkipped('cooldown');
  }
  let resetUrgencyBonus = 0;
  if (!scope.isExplicitLock && !scope.isExplicitSingleTarget) {
    const quotaSnap = state.quotas?.[provider.id];
    if (quotaSnap) {
      const preflight = evaluateQuotaPreflight({
        snapshot: quotaSnap,
        limiter: sharedAdaptiveRateLimiter,
        key: provider.id,
        now,
        freeOrRollingReset: bucket <= 1,
      });
      resetUrgencyBonus = preflight.resetUrgencyBonus ?? 0;
      if (preflight.decision === 'skip') {
        return addSkipped('cooldown');
      }
    }
  }

  // 6b. Unsupported / paid-in-free / non-tool-calling model filter
  const explicitModelPinned =
    (scope.isExplicitSingleTarget || scope.isExplicitLock) &&
    typeof scope.target === 'string' &&
    (scope.target.includes(':') || scope.target.startsWith('models/'));
  if (!explicitModelPinned) {
    const unsupportedReason = isUnsupportedSubagentModel(provider.id, model);
    if (unsupportedReason) {
      return addSkipped(unsupportedReason);
    }
  }

  // 7. Context budget
  const budget = computeContextBudget(model, provider.driver, maxContextPct);
  if (request.estimatedTokens > budget) {
    return addSkipped('context_window_too_small');
  }

  const quotaTierInfo = resolveQuotaTier({
    provider,
    model,
    quota: state.quotas?.[provider.id],
    isWorkbuddyFreeModel: wbSource ? (meta ? isWorkbuddyModelFree(meta) : false) : false,
    workbuddyFreeQuotaExhausted: false,
    workbuddyHasExpiringCredits: wbSource
      ? workbuddySourceHasExpiringCredits(state, wbSource, now)
      : false,
    resetUrgencyBonus,
  });

  const node: EligibleNode = {
    nodeKey: key,
    provider,
    model,
    ...(warning ? { warning } : {}),
    ...(raw.reason ? { reason: raw.reason } : {}),
    ...(wbSource ? { workbuddySource: wbSource } : {}),
    canonicalProviderId: canonicalProviderId(provider.id),
    bucket,
    costFamily,
    nativeCost,
    quotaTier: quotaTierInfo.quotaTier,
    quotaTierInfo,
    chainIndex: raw.chainIndex,
    ...(raw.pinOrder !== undefined ? { pinOrder: raw.pinOrder } : {}),
    ...(raw.autoSwitched ? { autoSwitched: true } : {}),
    ...(raw.overwriteDefault !== undefined ? { overwriteDefault: raw.overwriteDefault } : {}),
  };
  return { accepted: { node, raw } };
}

function dedupeAcceptedPairs(pairs: AcceptedPair[]): AcceptedPair[] {
  const best = new Map<
    string,
    { pair: AcceptedPair; pin: number; chain: number; index: number }
  >();
  pairs.forEach((pair, index) => {
    const pin = pair.node.pinOrder ?? 2;
    const chain = pair.node.chainIndex;
    const existing = best.get(pair.node.nodeKey);
    if (
      !existing ||
      pin < existing.pin ||
      (pin === existing.pin &&
        (chain < existing.chain || (chain === existing.chain && index < existing.index)))
    ) {
      best.set(pair.node.nodeKey, { pair, pin, chain, index });
    }
  });
  return [...best.values()].sort((a, b) => a.index - b.index).map((entry) => entry.pair);
}

interface BuildEligibleResult {
  pairs: AcceptedPair[];
  skipped: Array<{ nodeKey: string; reason: string }>;
  reject?: { code: RoutingRejectedCode; label: string };
}

function buildEligible(
  scope: ScopeDecision,
  request: RoutingPlanRequest,
  state: HubState,
  configs: RoutingConfigs,
  now: number,
): BuildEligibleResult {
  const maxContextPct = resolveMaxContextPct(scope, configs);
  const rawNodes = expandForScope(scope, state, configs, request, now);
  const skipped: Array<{ nodeKey: string; reason: string }> = [];
  const skippedSeen = new Set<string>();
  const accepted: AcceptedPair[] = [];
  for (const raw of rawNodes) {
    const result = gateNode(
      raw,
      scope,
      request,
      state,
      now,
      maxContextPct,
      skipped,
      skippedSeen,
    );
    if (result.reject) {
      return { pairs: [], skipped, reject: result.reject };
    }
    if (result.accepted) accepted.push(result.accepted);
  }
  return { pairs: dedupeAcceptedPairs(accepted), skipped };
}

// ───────────────────────────── Decision metadata helpers ─────────────────────────────

function buildAllowedReason(
  reasonHint: ReasonHint,
  scope: ScopeDecision,
  first: RankedCandidate,
): string {
  if (scope.source === 'global_lock') return `Routing locked to ${scope.target}`;
  if (scope.source === 'subagent_lock') {
    return reasonHint.lockMode === 'fixed' ? 'subagent_override:fixed' : 'subagent_override:lock';
  }
  if (scope.source === 'agent_explicit') {
    if (reasonHint.explicitWorkbuddyModelOnly) {
      return first.reason ?? 'WorkBuddy default model';
    }
    if (reasonHint.explicitTier !== undefined) {
      return `Tier ${reasonHint.explicitTier}`;
    }
    if (reasonHint.explicitEngine !== undefined) {
      if (scope.strategy === 'single_target' && first.workbuddySource) {
        return first.reason ?? 'WorkBuddy default model';
      }
      return `Engine ${reasonHint.explicitEngine}`;
    }
  }
  if (scope.source === 'subagent_default') {
    if (reasonHint.legacyOverride) return 'subagent_override:free_then_cheap';
    if (scope.strategy === 'workbuddy_or_workhorse') {
      return first.reason ?? 'WorkBuddy default model';
    }
    return `Tier ${scope.tierId ?? scope.strategy}`;
  }
  return `Tier ${scope.tierId ?? 'cheap_workhorse'}`;
}

function buildDisplayBadge(
  scope: ScopeDecision,
  first: RankedCandidate,
  reasonHint: ReasonHint,
): string {
  const pair = `${first.provider.id}/${first.model.id}`;
  if (scope.source === 'global_lock' || scope.source === 'subagent_lock') {
    return `🔒 ${pair}`;
  }
  if (
    scope.source === 'subagent_default' &&
    (scope.strategy === 'free_then_cheap' || reasonHint.legacyOverride)
  ) {
    return '🆓 Free→Cheap';
  }
  if (first.workbuddySource) {
    if (first.reason === 'WorkBuddy model locked by user') return `🔒 ${pair}`;
    return `🤖 ${pair}`;
  }
  if (first.autoSwitched) return `🤖 ${pair}`;
  return pair;
}

function rejectedMeta(
  scope: ScopeDecision,
  code: RoutingRejectedCode,
  reason: string,
  displayBadge: string,
  skipped: Array<{ nodeKey: string; reason: string }>,
  providerId = '',
  targetOverride?: string,
  extra?: { hint?: string; suggestedAction?: 'unlock_auto' },
): RoutingDecisionMeta {
  return {
    allowed: false,
    target: targetOverride ?? scope.target,
    providerId,
    modelId: '',
    ...(scope.tierId ? { tier: scope.tierId } : {}),
    reason,
    rejectedReason: reason,
    displayBadge,
    rejectedCode: code,
    scopeSource: scope.source,
    skipped,
    ...(extra?.hint ? { hint: extra.hint } : {}),
    ...(extra?.suggestedAction ? { suggestedAction: extra.suggestedAction } : {}),
  };
}

interface ArchitectureRoutingAdjustment {
  scope: ScopeDecision;
  rejected?: {
    code: RoutingRejectedCode;
    reason: string;
    badge: string;
    targetOverride?: string;
    hint?: string;
  };
}

function canonicalCustomTierKey(raw: string): string {
  let id = String(raw ?? '').trim().toLowerCase();
  if (id.startsWith('tier:')) id = id.slice('tier:'.length).trim();
  return normalizeRoutingTarget(id).toLowerCase();
}

function applyArchitectureRoutingPolicy(
  request: RoutingPlanRequest,
  state: HubState,
  configs: RoutingConfigs,
  scope: ScopeDecision,
): ArchitectureRoutingAdjustment {
  const policy = resolveArchitecturePolicy(state.architecture);
  if (policy.mode === 'solo') {
    return {
      scope,
      rejected: {
        code: 'SOLO_MODE_ACTIVE',
        reason: 'Solo mode is active; the main agent must implement directly without dispatching subagents.',
        badge: '⛔ Solo mode',
        hint: 'Switch the Subject Harness architecture away from Solo to dispatch subagents.',
      },
    };
  }
  if (policy.mode === 'custom' && !policy.allowSubagents) {
    return {
      scope,
      rejected: {
        code: 'ARCHITECTURE_MODE_BLOCKED',
        reason: 'Custom architecture rule disables subagent dispatch (allowSubagents=false).',
        badge: '⛔ custom rule blocks dispatch',
        hint: 'Enable allowSubagents in the Custom architecture rule to dispatch subagents.',
      },
    };
  }
  if (policy.mode !== 'custom') return { scope };
  const allowedTiers = (policy.allowedTiers ?? []).map((tier) => tier.trim()).filter(Boolean);
  if (allowedTiers.length === 0) return { scope };
  const allowedKeys = new Set(allowedTiers.map(canonicalCustomTierKey));
  const explicitTierRaw = typeof request.tier === 'string' ? request.tier.trim() : '';
  if (explicitTierRaw && !allowedKeys.has(canonicalCustomTierKey(explicitTierRaw))) {
    return {
      scope,
      rejected: {
        code: 'ARCHITECTURE_TIER_NOT_ALLOWED',
        reason: `Tier "${explicitTierRaw}" is not allowed by the Custom architecture rule.`,
        badge: '⛔ custom rule tier',
        targetOverride: explicitTierRaw,
        hint: `Use one of the allowed tiers: ${allowedTiers.join(', ')}.`,
      },
    };
  }
  const explicitTarget =
    Boolean(explicitTierRaw) ||
    Boolean(typeof request.engine === 'string' && request.engine.trim()) ||
    Boolean(typeof request.workbuddyModel === 'string' && request.workbuddyModel.trim()) ||
    scope.isExplicitLock ||
    scope.isExplicitSingleTarget ||
    scope.isCliSingleLock;
  if (explicitTarget) {
    const lockTier = scope.tierId?.trim();
    const tierStrategies: RoutingStrategy[] = [
      'custom_tier', 'cheap_workhorse', 'free_first', 'free_then_cheap', 'workbuddy_or_workhorse',
    ];
    if (
      scope.isExplicitLock &&
      lockTier &&
      tierStrategies.includes(scope.strategy) &&
      !allowedKeys.has(canonicalCustomTierKey(lockTier))
    ) {
      return {
        scope,
        rejected: {
          code: 'ARCHITECTURE_TIER_NOT_ALLOWED',
          reason: `Locked routing target "${lockTier}" is not allowed by the Custom architecture rule.`,
          badge: '⛔ custom rule tier',
          targetOverride: lockTier,
          hint: `Use one of the allowed tiers: ${allowedTiers.join(', ')}.`,
        },
      };
    }
    return { scope };
  }
  let derived: { strategy: RoutingStrategy; tierId: string; target: string } | undefined;
  for (const candidateTier of allowedTiers) {
    const resolved = resolveTierStrategy(candidateTier, configs);
    if (!resolved) continue;
    const target =
      resolved.strategy === 'workbuddy_or_workhorse'
        ? 'workbuddy'
        : resolved.strategy === 'custom_tier'
          ? resolved.tierId
          : resolved.strategy;
    derived = { ...resolved, target };
    break;
  }
  if (!derived) {
    return {
      scope,
      rejected: {
        code: 'ARCHITECTURE_TIER_NOT_ALLOWED',
        reason: `Custom architecture rule allowed tiers are not configured: ${allowedTiers.join(', ')}.`,
        badge: '⛔ custom rule tier',
        hint: 'Configure one of the allowed tiers or update allowedTiers in the Custom architecture rule.',
      },
    };
  }
  return {
    scope: {
      ...scope,
      strategy: derived.strategy,
      target: derived.target,
      tierId: derived.tierId,
      isExplicitLock: false,
      isExplicitSingleTarget: false,
      isCliSingleLock: false,
    },
  };
}

// ───────────────────────────── Main resolver (§1) ─────────────────────────────

export function resolveRoutingPlan(
  request: RoutingPlanRequest,
  state: HubState,
  configs?: RoutingConfigs,
): RoutingPlanResult {
  const cfg = configs ?? DEFAULT_CONFIGS;
  const now = request.now ?? Date.now();
  const effectiveState = resolveEffectiveStateForSession(state, request.sessionId, now);
  const resolvedScope = resolveScope(request, effectiveState, cfg);
  let scope = resolvedScope.scope;
  const reasonHint = resolvedScope.reasonHint;

  // REQ-005 / REQ-022 — Solo / Custom architecture routing policy.
  const archAdjustment = applyArchitectureRoutingPolicy(request, effectiveState, cfg, scope);
  if (archAdjustment.rejected) {
    const rejected = archAdjustment.rejected;
    return {
      allowed: false,
      scope,
      decisionMeta: rejectedMeta(
        scope,
        rejected.code,
        rejected.reason,
        rejected.badge,
        [],
        '',
        rejected.targetOverride,
        rejected.hint ? { hint: rejected.hint } : undefined,
      ),
      candidates: [],
    };
  }
  scope = archAdjustment.scope;
  const pinnedRequestedId = typeof request.pinnedProviderId === 'string' ? request.pinnedProviderId.trim() : '';
  if (pinnedRequestedId) {
    const resolvedPinnedId = providerIdForSelector(normalizeRoutingTarget(pinnedRequestedId), cfg, effectiveState);
    const lowerPinned = resolvedPinnedId.toLowerCase();
    if (lowerPinned === 'deepseek' || lowerPinned === 'ds' || lowerPinned.startsWith('deepseek-') || lowerPinned.startsWith('deepseek:')) {
      return {
        allowed: false,
        scope,
        decisionMeta: rejectedMeta(
          scope,
          'DEEPSEEK_SUBAGENT_FORBIDDEN',
          'DeepSeek providers are forbidden for subagent dispatch.',
          '⛔ deepseek forbidden',
          [],
          resolvedPinnedId,
        ),
        candidates: [],
      };
    }
  }
  // Target-level disabled precheck (explicit single target / lock sentinel)
  const disabledLabel = precheckTargetDisabled(request, scope, effectiveState, cfg);
  if (disabledLabel) {
    const reason = `Provider ${disabledLabel} is disabled by user`;
    return {
      allowed: false,
      scope,
      decisionMeta: rejectedMeta(
        scope,
        'POLICY_DISABLED',
        reason,
        `⛔ ${disabledLabel} (disabled)`,
        [],
        disabledLabel,
      ),
      candidates: [],
    };
  }

  // Native channel CLI-source lock rejection
  if (request.channel === 'native_subagent' && scope.isCliSingleLock) {
    const reason = `Routing locked to CLI source (${scope.target}); use delegate_heavy_subagent instead.`;
    return {
      allowed: false,
      scope,
      decisionMeta: rejectedMeta(
        scope,
        'NO_CANDIDATES',
        reason,
        `⛔ ${scope.target} (CLI lock)`,
        [],
        '',
        scope.target,
      ),
      candidates: [],
    };
  }

  let built = buildEligible(scope, request, effectiveState, cfg, now);
  if (!built.reject && built.pairs.length === 0 && !scope.isExplicitSingleTarget && !scope.isCliSingleLock) {
    const fallbackScope: ScopeDecision = { ...scope, strategy: 'free_then_cheap', target: 'free_then_cheap', tierId: 'free_then_cheap', isExplicitLock: false };
    const fallbackBuilt = buildEligible(fallbackScope, request, effectiveState, cfg, now);
    if (!fallbackBuilt.reject && fallbackBuilt.pairs.length > 0) { scope = fallbackScope; built = fallbackBuilt; }
  }
  if (built.reject) {
    const label = built.reject.label;
    if (built.reject.code === 'POLICY_DISABLED') {
      const reason = `Provider ${label} is disabled by user`;
      return {
        allowed: false,
        scope,
        decisionMeta: rejectedMeta(
          scope,
          'POLICY_DISABLED',
          reason,
          `⛔ ${label} (disabled)`,
          built.skipped,
          label,
        ),
        candidates: [],
      };
    }
    const reason = `Routing locked to CLI source (${scope.target}); use delegate_heavy_subagent instead.`;
    return {
      allowed: false,
      scope,
      decisionMeta: rejectedMeta(
        scope,
        'NO_CANDIDATES',
        reason,
        `⛔ ${scope.target} (CLI lock)`,
        built.skipped,
        '',
        scope.target,
      ),
      candidates: [],
    };
  }

  let eligibleNodes = built.pairs.map((pair) => pair.node);
  if (pinnedRequestedId) {
    eligibleNodes = eligibleNodes.filter(
      (node) => node.provider.id === pinnedRequestedId || workbuddySourceForProvider(node.provider) === pinnedRequestedId,
    );
  }
  if (eligibleNodes.length === 0) {
    const skipped = built.skipped;
    const skippedReasons = new Set(skipped.map((entry) => entry.reason));
    let code: RoutingRejectedCode = 'NO_CANDIDATES';
    let reason = 'No eligible provider available';
    let badge = '⛔ no eligible providers';

    if (
      skippedReasons.has('cli_not_configured') ||
      (scope.isExplicitSingleTarget && scope.isCliSingleLock)
    ) {
      code = 'CLI_NOT_CONFIGURED';
      reason = CLI_NOT_CONFIGURED_MESSAGE;
      badge = '⛔ CLI not configured';
    } else if (
      skipped.length > 0 &&
      skipped.every((entry) => entry.reason === 'context_window_too_small')
    ) {
      code = 'CONTEXT_TOO_LARGE';
      reason = 'Request exceeds the context window of all available candidates';
      badge = '⛔ context too large';
    } else if (
      skipped.length > 0 &&
      skipped.every((entry) => entry.reason === 'cooldown') &&
      (scope.source === 'global_lock' || scope.source === 'subagent_lock')
    ) {
      code = 'LOCKED_TARGET_COOLDOWN';
      reason = `Routing is locked to ${scope.target}, which is in cooldown. Switch routing back to Agent Auto or retry later.`;
      badge = `⏳ ${scope.target} (locked cooldown)`;
    }

    return {
      allowed: false,
      scope,
      decisionMeta: rejectedMeta(
        scope,
        code,
        reason,
        badge,
        skipped,
        '',
        undefined,
        code === 'LOCKED_TARGET_COOLDOWN'
          ? {
              hint: 'Unlock routing (POST /_hub/routing {"lockedTarget":null} or switch Agent Auto in HUD) to let the router pick another provider.',
              suggestedAction: 'unlock_auto',
            }
          : undefined,
      ),
      candidates: [],
    };
  }

  const preferCliForLocalFiles =
    request.requiresLocalFiles === true &&
    !pinnedRequestedId &&
    !scope.isExplicitLock &&
    !scope.isExplicitSingleTarget &&
    !scope.isCliSingleLock &&
    scope.strategy !== 'single_target';
  const preferApiForWebAccess =
    request.webAccess === true &&
    !pinnedRequestedId &&
    !scope.isExplicitLock &&
    !scope.isExplicitSingleTarget &&
    !scope.isCliSingleLock &&
    scope.strategy !== 'single_target';
  const ranked = rankCandidates(eligibleNodes, scope.strategy, effectiveState, {
    now,
    ...(preferCliForLocalFiles ? { requiresLocalFiles: true } : {}),
    ...(preferApiForWebAccess ? { webAccess: true } : {}),
    ...(request.prompt ? { prompt: request.prompt } : {}),
    ...(request.memoryScorer ? { memoryScorer: request.memoryScorer } : {}),
    ...(request.temporaryBoostProviders
      ? { temporaryBoostProviders: request.temporaryBoostProviders }
      : {}),
  });
  const first = ranked[0];
  const reason = buildAllowedReason(reasonHint, scope, first);
  const displayBadge = buildDisplayBadge(scope, first, reasonHint);

  const decisionMeta: RoutingDecisionMeta = {
    allowed: true,
    target: scope.target,
    providerId: first.provider.id,
    modelId: first.model.id,
    ...(scope.tierId ? { tier: scope.tierId } : {}),
    reason,
    displayBadge,
    ...(first.warning ? { warning: first.warning } : {}),
    ...(first.autoSwitched !== undefined ? { autoSwitched: first.autoSwitched } : {}),
    ...(first.overwriteDefault !== undefined ? { overwriteDefault: first.overwriteDefault } : {}),
    scopeSource: scope.source,
    skipped: built.skipped,
  };

  return { allowed: true, scope, decisionMeta, candidates: ranked };
}

/**
 * Build the gated eligible node pool without ranking (helper for 3b/3c).
 */
export function buildPlanCandidates(
  request: RoutingPlanRequest,
  state: HubState,
  configs?: RoutingConfigs,
): BuildPlanCandidatesResult {
  const cfg = configs ?? DEFAULT_CONFIGS;
  const now = request.now ?? Date.now();
  const effectiveState = resolveEffectiveStateForSession(state, request.sessionId, now);
  const { scope: baseScope } = resolveScope(request, effectiveState, cfg);
  const archAdjustment = applyArchitectureRoutingPolicy(request, effectiveState, cfg, baseScope);
  if (archAdjustment.rejected) {
    return { scope: baseScope, candidates: [], skipped: [], rejectedCode: archAdjustment.rejected.code };
  }
  const scope = archAdjustment.scope;
  const disabledLabel = precheckTargetDisabled(request, scope, effectiveState, cfg);
  if (disabledLabel) {
    return { scope, candidates: [], skipped: [], rejectedCode: 'POLICY_DISABLED' };
  }
  if (request.channel === 'native_subagent' && scope.isCliSingleLock) {
    return { scope, candidates: [], skipped: [], rejectedCode: 'NO_CANDIDATES' };
  }
  const built = buildEligible(scope, request, effectiveState, cfg, now);
  if (built.reject) {
    return {
      scope,
      candidates: [],
      skipped: built.skipped,
      rejectedCode: built.reject.code,
    };
  }
  const pinnedRequestedId = typeof request.pinnedProviderId === 'string' ? request.pinnedProviderId.trim() : '';
  const pinnedNodes = built.pairs.map((pair) => pair.node);
  return {
    scope,
    candidates: pinnedRequestedId
      ? pinnedNodes.filter(
          (node) => node.provider.id === pinnedRequestedId || workbuddySourceForProvider(node.provider) === pinnedRequestedId,
        )
      : pinnedNodes,
    skipped: built.skipped,
  };
}

// ───────────────────────────── Live provider priority snapshot (§4) ─────────────────────────────

/** Round to 1 decimal place (priority snapshot scores are display values). */
function roundPriority1(value: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  return Math.round(n * 10) / 10;
}

function emptyPriorityBreakdown(): ProviderComputedPriorityBreakdown {
  return {
    baseQuotaTierScore: 0,
    reliabilityScore: 0,
    urgencyBonus: 0,
    costScore: 0,
    manualPriorityBonus: 0,
    modePreferenceBonus: 0,
    temporaryBoostBonus: 0,
    penalties: 0,
  };
}

function unavailableProviderPriority(): ProviderComputedPriority {
  return {
    rank: 0,
    score: -1000,
    quotaTier: 'unavailable',
    quotaTierLabel: QUOTA_TIER_LABELS.unavailable,
    reliable: false,
    routable: false,
    manualBoost: 0,
    breakdown: emptyPriorityBreakdown(),
  };
}

interface ProviderPrioritySnapshotEntry {
  id: string;
  configured: boolean;
  priority: ProviderComputedPriority;
}

/**
 * Compute the live per-provider computed priority snapshot (rank/score/quota
 * tier + breakdown) used by HUD diagnostics and provider-priority previews.
 * Pure: resolves eligibility via the same Stage 2 gate + Stage 3 ranking as
 * `resolveRoutingPlan`, in default auto mode.
 */
export function computeProviderPrioritySnapshot(
  state: HubState,
  configs: RoutingConfigs,
  options?: {
    now?: number;
    sessionId?: string;
    cliReady?: boolean;
    memoryScorer?: MemoryCandidateScorer;
    visibleProviders?: VisibleProviderSummary[];
  },
): Map<string, ProviderComputedPriority> {
  const now = options?.now ?? Date.now();
  const effectiveState = resolveEffectiveStateForSession(state, options?.sessionId);

  let strategy: RoutingStrategy;
  if (effectiveState.routing?.allowAgentPickEngine === false) {
    const classified = classifyLockTarget(
      normalizeRoutingTarget(effectiveState.routing.lockedTarget),
      configs,
    );
    strategy =
      classified.strategy === 'free_first'
        ? 'free_first'
        : classified.strategy === 'cheap_workhorse'
          ? 'cheap_workhorse'
          : 'free_then_cheap';
  } else {
    strategy = 'free_then_cheap';
  }

  const scope: ScopeDecision = {
    source: 'default_auto',
    strategy,
    target: strategy,
    isExplicitLock: false,
    isExplicitSingleTarget: false,
    isCliSingleLock: false,
  };

  const request: RoutingPlanRequest = {
    channel: 'hub_mcp',
    cliReady: options?.cliReady ?? true,
    estimatedTokens: 0,
    now,
    ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
    ...(options?.visibleProviders
      ? { visibleProviderIds: new Set(options.visibleProviders.map((p) => p.id)) }
      : {}),
  };

  const built = buildEligible(scope, request, effectiveState, configs, now);
  const ranked =
    built.reject || built.pairs.length === 0
      ? []
      : rankCandidatesWithBreakdown(
          built.pairs.map((pair) => pair.node),
          strategy,
          effectiveState,
          { now, memoryScorer: options?.memoryScorer },
        );

  // Best (first) ranked entry per provider — keyed by canonical AND raw id.
  const bestByProvider = new Map<string, ScoredCandidate>();
  for (const entry of ranked) {
    const rawId = entry.candidate.provider.id;
    const canonical = canonicalProviderId(rawId);
    if (canonical && !bestByProvider.has(canonical)) bestByProvider.set(canonical, entry);
    if (rawId && !bestByProvider.has(rawId)) bestByProvider.set(rawId, entry);
  }

  const list = options?.visibleProviders ?? configs.providers.providers;
  const entries: ProviderPrioritySnapshotEntry[] = [];

  for (const p of list) {
    if (!p || typeof p.id !== 'string' || !p.id) continue;
    const meta = p as { category?: string; driver?: string; configured?: boolean };
    const configured = meta.configured !== false;
    const best = bestByProvider.get(p.id) ?? bestByProvider.get(canonicalProviderId(p.id));

    // Native / escalation-only providers never participate in auto routing.
    if (meta.category === 'native' || meta.driver === 'agy_official_native' || !best) {
      entries.push({ id: p.id, configured, priority: unavailableProviderPriority() });
      continue;
    }

    const c = best.candidate;
    const quotaTier: QuotaTier = c.quotaTier ?? 'paid_payg';
    const baseQuotaTierScore = roundPriority1(
      c.baseQuotaTierScore ?? QUOTA_TIER_BASE_SCORES[quotaTier],
    );
    const reliabilityScore = roundPriority1(c.reliabilityScore ?? 6.4);
    const urgencyBonus = roundPriority1(c.urgencyBonus ?? 0);
    const costScore = roundPriority1(c.costScoreContribution ?? 0);
    const manualPriorityBonus = roundPriority1(c.manualPriorityBonus ?? 0);
    const modePreferenceBonus = roundPriority1(c.modePreferenceBonus ?? 0);
    const temporaryBoostBonus = roundPriority1(c.temporaryBoostBonus ?? 0);
    const penalties = roundPriority1(c.penalties ?? 0);
    const score = roundPriority1(best.breakdown.totalScore);
    const reliable = penalties > -30 && reliabilityScore >= 0;
    const manualBoost = roundPriority1(manualPriorityBonus + modePreferenceBonus);
    const breakdown: ProviderComputedPriorityBreakdown = {
      baseQuotaTierScore,
      reliabilityScore,
      urgencyBonus,
      costScore,
      manualPriorityBonus,
      modePreferenceBonus,
      temporaryBoostBonus,
      penalties,
    };
    const priority: ProviderComputedPriority = {
      rank: 0,
      score,
      quotaTier,
      quotaTierLabel: QUOTA_TIER_LABELS[quotaTier],
      reliable,
      routable: true,
      manualBoost,
      bestModelId: c.model.id,
      breakdown,
      ...(temporaryBoostBonus > 0 ? { temporaryBoost: temporaryBoostBonus } : {}),
      ...(c.temporaryBoostReason ? { temporaryBoostReason: c.temporaryBoostReason } : {}),
    };
    entries.push({ id: p.id, configured, priority });
  }

  entries.sort((a, b) => {
    const routableDelta = Number(b.priority.routable) - Number(a.priority.routable);
    if (routableDelta !== 0) return routableDelta;
    const scoreDelta = b.priority.score - a.priority.score;
    if (Math.abs(scoreDelta) > SCORE_TIE_EPSILON) return scoreDelta;
    const configuredDelta = Number(b.configured) - Number(a.configured);
    if (configuredDelta !== 0) return configuredDelta;
    return a.id.localeCompare(b.id);
  });

  const snapshot = new Map<string, ProviderComputedPriority>();
  entries.forEach((entry, index) => {
    snapshot.set(entry.id, { ...entry.priority, rank: index + 1 });
  });
  return snapshot;
}
