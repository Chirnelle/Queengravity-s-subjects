/**
 * Step 3 unified routing plan (Contract v1 §1–§4).
 * Pure TypeScript; zero I/O, zero Electron imports.
 *
 * Stages:
 *  1. Scope resolution (global lock → subagent lock → agent explicit → defaults)
 *  2. Hard eligibility gate + pool expansion + context budget
 *  3. Unified tuple comparator + provider priority diagnostics
 */
import type { HubState, HubToolName, PolicyDecision, ProviderComputedPriority, ProviderConfig, ProviderModelSpec, ProvidersConfigFile, QuotaTier, ThinkingLevel, TiersConfigFile, VisibleProviderSummary, WorkbuddySourceId } from './types';
import { type ResolvedQuotaTier } from './routing/quotaTierResolver';
import { type WorkbuddyRoutingModelsInput } from './costRouter';
import { type TaskProfile } from './routing/taskClassifier';
import type { PolicyScoreResult } from './memory/types';
export interface RoutingConfigs {
    providers: ProvidersConfigFile;
    tiers: TiersConfigFile;
}
/** Config bundle accepted by routing helpers (superset of RoutingConfigs). */
export interface HubConfigs extends RoutingConfigs {
    compaction?: unknown;
}
export type MemoryCandidateScorer = (node: EligibleNode, taskProfile: TaskProfile | null) => PolicyScoreResult | null;
export type RoutingPlanChannel = 'hub_mcp' | 'native_subagent';
export type RoutingScopeSource = 'global_lock' | 'subagent_lock' | 'agent_explicit' | 'subagent_default' | 'global_default' | 'default_auto';
export type RoutingStrategy = 'single_target' | 'free_first' | 'free_then_cheap' | 'cheap_workhorse' | 'workbuddy_or_workhorse' | 'custom_tier';
export type RoutingRejectedCode = 'POLICY_DISABLED' | 'NO_CANDIDATES' | 'CLI_NOT_CONFIGURED' | 'CONTEXT_TOO_LARGE' | 'LOCKED_TARGET_COOLDOWN' | 'SOLO_MODE_ACTIVE' | 'ARCHITECTURE_MODE_BLOCKED' | 'ARCHITECTURE_TIER_NOT_ALLOWED' | 'DEEPSEEK_SUBAGENT_FORBIDDEN';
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
export type WeightProfileKey = 'free_first' | 'free_then_cheap' | 'cheap_workhorse' | 'single_target' | 'geminiTeam';
export declare const DEFAULT_COST_REF = 1;
export declare const DEFAULT_WEIGHT_PROFILES: Record<WeightProfileKey, WeightProfile>;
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
    skipped: Array<{
        nodeKey: string;
        reason: string;
    }>;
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
    state: 'disabled' | 'active' | 'inactive_single_target_locked' | 'inactive_no_matching_providers';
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
    skipped: Array<{
        nodeKey: string;
        reason: string;
    }>;
    rejectedCode?: RoutingRejectedCode;
}
/** Normalize ONLY WorkBuddy aliases/suffixes; all other provider ids stay exact. */
export declare function canonicalProviderId(providerId: string): string;
/** WorkBuddy source order honoring providerPriority, else fixed CN → INTL. */
export declare function getWorkbuddySourceOrder(state: HubState): WorkbuddySourceId[];
/**
 * Context headroom budget: floor(window * maxPct) minus a reserved output
 * allowance (12k for CLI subagents, 4k for API, capped at 25% of window).
 */
export declare function computeContextBudget(model: ProviderModelSpec, driver: ProviderConfig['driver'], maxContextPct?: number): number;
/**
 * Hard filter for models that must never be dispatched as text/tool subagents:
 * - Paid models accidentally discovered inside `openrouter_free`
 * - Non-text / non-tool-calling models (TTS, image, transcribe, robotics, audio/non-tool, preview)
 */
export declare function isUnsupportedSubagentModel(providerId: string, model: Pick<ProviderModelSpec, 'id' | 'is_free' | 'price_per_1m_in' | 'price_per_1m_out'>): string | null;
export declare function computeRecentModelHealthPenalty(state: HubState, providerId: string, modelId: string): number;
export interface MemoryFusionAdjustments {
    capabilityScore: number;
    memoryContribution: number;
    memoryWeight: number;
    circuitPenalty: number;
    headroomRiskPenalty: number;
}
export declare function computeMemoryFusionAdjustments(memoryScore: PolicyScoreResult, options: {
    providerPriorityEnabled: boolean;
}): MemoryFusionAdjustments;
export declare function rankCandidatesWithBreakdown(nodes: EligibleNode[], strategy: RoutingStrategy | 'geminiTeam', state: HubState, options?: RankCandidatesOptions): ScoredCandidate[];
export declare function rankCandidates(nodes: EligibleNode[], strategy: RoutingStrategy, state: HubState, options?: RankCandidatesOptions): RankedCandidate[];
/** Legacy-compatible free_then_cheap node ranking entry point. */
export declare function rankFreeThenCheapNodes(nodes: EligibleNode[], state: HubState, options?: RankCandidatesOptions): RankedCandidate[];
export declare function diagnoseProviderPriority(priority: {
    enabled?: boolean;
    order?: string[];
} | undefined, configuredIds: readonly string[], disabledIds?: readonly string[]): ProviderPriorityDiagnostics;
export declare function getProviderPriorityEffectiveStatus(state: HubState, configs?: RoutingConfigs): ProviderPriorityEffectiveStatus;
export declare function resolveRoutingPlan(request: RoutingPlanRequest, state: HubState, configs?: RoutingConfigs): RoutingPlanResult;
/**
 * Build the gated eligible node pool without ranking (helper for 3b/3c).
 */
export declare function buildPlanCandidates(request: RoutingPlanRequest, state: HubState, configs?: RoutingConfigs): BuildPlanCandidatesResult;
/**
 * Compute the live per-provider computed priority snapshot (rank/score/quota
 * tier + breakdown) used by HUD diagnostics and provider-priority previews.
 * Pure: resolves eligibility via the same Stage 2 gate + Stage 3 ranking as
 * `resolveRoutingPlan`, in default auto mode.
 */
export declare function computeProviderPrioritySnapshot(state: HubState, configs: RoutingConfigs, options?: {
    now?: number;
    sessionId?: string;
    cliReady?: boolean;
    memoryScorer?: MemoryCandidateScorer;
    visibleProviders?: VisibleProviderSummary[];
}): Map<string, ProviderComputedPriority>;
//# sourceMappingURL=routingPlan.d.ts.map