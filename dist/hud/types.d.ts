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
export type AnomalyKind = 'tool_loop' | 'retry_storm' | 'hanging' | 'awaiting_approval' | 'provider_auth_401' | 'provider_billing_402' | 'provider_rate_limit_429' | 'context_high' | 'fatal' | 'circuit_broken';
export type AnomalySeverity = 'urgent_loop' | 'blocking' | 'hanging' | 'context' | 'fatal_transient';
export type AgentAutoTuneMode = 'off' | 'approve' | 'auto_safe';
export type ProviderUnavailableReason = 'not_logged_in' | 'membership_required' | 'no_credits' | 'quota_exhausted' | 'rate_limited' | 'model_unavailable' | 'transient_failure';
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
    quarantineModels?: Array<{
        nodeKey: string;
        reason?: string;
        durationSec?: number;
    }>;
    enableProviders?: string[];
    disableProviders?: string[];
    idleShutdownMinutes?: {
        local?: number;
        cli?: number;
        ide?: number;
    };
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
    auditLog: Array<{
        at: string;
        action: string;
        summary: string;
        actor: 'user' | 'agent';
    }>;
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
    balance: {
        currency: string;
        totalBalance: string;
    } | null;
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
    orchestrator?: {
        model: string | null;
        isDeepseek: boolean;
    };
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
    efforts?: {
        orchestrator: string | null;
        subagent: string | null;
    };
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
export declare const WORKBUDDY_EDITIONS: readonly ["cn", "intl", "cloudhosted", "selfhosted", "iOA"];
export type WorkbuddyEdition = (typeof WORKBUDDY_EDITIONS)[number];
/** Contract v1 §A — dual WorkBuddy virtual source ids. */
export declare const WORKBUDDY_SOURCE_CN: "workbuddy-cn";
export declare const WORKBUDDY_SOURCE_INTL: "workbuddy-intl";
export declare const WORKBUDDY_SOURCE_IDS: readonly ["workbuddy-cn", "workbuddy-intl"];
export type WorkbuddySourceId = (typeof WORKBUDDY_SOURCE_IDS)[number];
export declare function normalizeWorkbuddyEdition(value: unknown): WorkbuddyEdition;
/** Contract v1 §B/§F — resolve any HUD WorkBuddy source label/id to its canonical source id. */
export declare function normalizeHudWorkbuddySourceId(value: unknown): WorkbuddySourceId | null;
export declare function isWorkbuddyProviderId(value: unknown): boolean;
/** REQ-018 part A — built-in check-in provider ids (Trae / Qoder, CN + Global). */
export declare const CHECKIN_PROVIDER_IDS: readonly ["trae-cn", "trae-global", "qoder-cn", "qoder-global"];
export declare function isProviderCheckinId(value: unknown): boolean;
export declare function sourceIdForHudWorkbuddy(value: unknown): WorkbuddySourceId;
export declare function editionForHudWorkbuddySource(value: unknown): 'cn' | 'intl';
export declare function labelForHudWorkbuddySource(value: unknown): string;
/** True when two provider ids refer to the same provider, including legacy `workbuddy` ↔ `workbuddy-cn`. */
export declare function hudProviderIdsMatch(a: unknown, b: unknown): boolean;
/**
 * Contract unified view v1 §A.4 — group match across all WorkBuddy aliases
 * (CN/INTL/legacy). Use ONLY for unified UI grouping/active/pinned/dock checks;
 * keep `hudProviderIdsMatch` semantics untouched for tasks/source isolation/lookups.
 */
export declare function hudWorkbuddyGroupMatch(a: unknown, b: unknown): boolean;
/** Contract unified view v1 §A.5 — true when a pinned slot id is any WorkBuddy alias. */
export declare function isHudWorkbuddyAlias(value: unknown): boolean;
/** REQ-050 — dual-region UI families (CN/Global share one dock entry). */
export type HudDualRegionFamily = 'qoder' | 'trae';
/**
 * REQ-050 — resolve any Qoder/Trae alias to its unified UI family. Used ONLY for
 * unified dock/overview grouping/active/pinned checks; never includes WorkBuddy.
 */
export declare function hudDualRegionFamilyOf(value: unknown): HudDualRegionFamily | null;
/** REQ-050 — true when both ids resolve to the same non-null dual-region family. */
export declare function hudDualRegionFamilyMatch(a: unknown, b: unknown): boolean;
/**
 * Contract unified view v1 §A.2 — resolve the active canonical WorkBuddy page
 * source: canonical `selectedProviderId` first, else explicit override, else
 * normalized `workbuddyActiveSource` from snapshot/state, else legacy selected
 * source, else `workbuddy-cn`.
 */
export declare function resolveHudActiveWorkbuddySource(snapshot: HubPublicSnapshot | null | undefined, selectedProviderId?: string, explicitActiveSource?: unknown): WorkbuddySourceId;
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
export declare function collapseHudWorkbuddyOverviewProviders(providers: VisibleProviderSummary[], selectedProviderId: string, activeWorkbuddySourceId?: unknown, snapshot?: HubPublicSnapshot | null): HudOverviewProviderEntry[];
/** Lookup keys for quota/stats/overview maps (exact id first, then canonical/legacy aliases). */
export declare function hudProviderLookupKeys(providerId: string): string[];
export declare function hudLookupProviderEntry<T>(record: Record<string, T> | undefined | null, providerId: string): T | undefined;
/** Validate an IANA timezone name; falls back to the source default then UTC. */
export declare function normalizeHudResetTimezone(value: unknown, fallback?: string): string;
/** Format a WorkBuddy reset timestamp in the source's own timezone (no fixed +8h offset). */
export declare function formatHudWorkbuddyResetTime(resetAt: string | number | Date | undefined | null, resetTimezone?: unknown, fallbackTimezone?: string): string;
export interface WorkbuddyFreeQuota {
    remainingPercent: number | null;
    used?: number;
    limit?: number;
    source: WorkbuddyFreeQuotaSource;
}
export type FreeQuotaMode = 'server_exact' | 'learned_estimate' | 'uncalibrated';
export type FreeQuotaUnit = 'billable_tokens' | 'total_tokens' | 'input_tokens' | 'cache_read_tokens' | 'output_tokens' | 'requests' | 'percent';
export type FreeQuotaExhaustedReason = 'hard_limit_error' | 'credit_fallback_detected' | 'server_zero_remaining';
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
export type WorkbuddyFreeQuotaAction = 'free-quota-reset-day' | 'free-quota-override' | 'free-quota-inspect';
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
    tokens?: {
        input: number;
        output: number;
        cached?: number;
        reasoning?: number;
    };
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
    expiringSoon?: Array<{
        amount: number;
        daysLeft: number;
    }>;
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
export type SubagentDefaultStrategy = 'free_first' | 'free_then_cheap' | 'cheap_workhorse' | 'workbuddy_or_workhorse';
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
export type QuotaTier = 'daily_allowance' | 'free_credits' | 'paid_rolling' | 'paid_payg' | 'unavailable';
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
export type WorkbuddyAuthState = 'disconnected' | 'unverified_local' | 'connected_verified' | 'auth_expired' | 'account_restricted';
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
    expiringSoon: Array<{
        amount: number;
        daysLeft: number;
    }>;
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
export declare const AGENT_ARCHITECTURE_MODES: readonly AgentArchitectureMode[];
export declare const DEFAULT_ARCHITECTURE_MODE: AgentArchitectureMode;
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
export declare function isAgentArchitectureMode(value: unknown): value is AgentArchitectureMode;
export declare function normalizeHudArchitectureMode(value: unknown): AgentArchitectureMode;
export declare function createDefaultHudCustomRule(): CustomArchitectureRule;
export declare function normalizeHudCustomRule(raw: unknown, base?: CustomArchitectureRule): CustomArchitectureRule;
export declare function createDefaultHudPeerReviewPolicy(): PeerReviewPolicy;
export declare function normalizeHudPeerReviewPolicy(raw: unknown): PeerReviewPolicy;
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
    deepseek: {
        selectedModel: string;
        thinkingLevel: ThinkingLevel;
        balanceCny: number | null;
    };
    /** Legacy CN mirror kept in sync with `workbuddySources['workbuddy-cn']`. */
    workbuddy: WorkbuddySourceState;
    /** Contract v1 §B — per-source WorkBuddy state (optional until integrated). */
    workbuddySources?: Record<WorkbuddySourceId, WorkbuddySourceState>;
    workbuddyActiveSource?: WorkbuddySourceId;
    providerSettings: Record<string, {
        selectedModel?: string;
        thinkingLevel?: ThinkingLevel;
        enabledFreeModels?: string[];
        modelWhitelist?: string[];
    }>;
    cooldowns: Record<string, CooldownEntry>;
    quotas: Record<string, ProviderQuotaSnapshot>;
    tasks: TaskSnapshot[];
    ui: {
        pinnedSlots: string[];
        capsuleMetric?: CapsuleMetricId;
    };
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
    webAccess?: {
        enabled: boolean;
        allowLocalhost?: boolean;
        searchEngine?: 'auto' | 'google' | 'duckduckgo';
    };
    /** Authorized Agent Self-Tuning state (HUD-only mode toggle + proposals + rollback snapshots). */
    agentAutoTune?: AgentAutoTuneState;
    providerAvailability?: Record<string, ProviderAvailabilityRecord>;
    sessionSettings?: Record<string, {
        disabledProviders?: string[];
        routing?: HubState['routing'];
    }>;
}
export type CapsuleVisualPhase = 'idle' | 'running' | 'parallel' | 'waiting' | 'degraded' | 'anomaly_low' | 'anomaly_high' | 'settled';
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
export declare const CAPSULE_VISUAL_PHASES: readonly CapsuleVisualPhase[];
export declare const WAITING_THRESHOLD_MS = 12000;
export declare const SETTLED_DURATION_MS = 850;
export declare const SETTLED_MIN_RUN_MS = 400;
export declare function isCapsuleVisualPhase(value: unknown): value is CapsuleVisualPhase;
export declare function clampVisualCount(value: unknown): number;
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
    budget?: {
        maxCostUsd?: number;
        maxWallTimeMs?: number;
    };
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
    lastReport: {
        directiveId: string;
        status: string;
        at: string;
    } | null;
    lastFactsPushAt: string | null;
    lastFactsPushError: string | null;
    facts: {
        factsId: string;
        factsSha256: string;
        generatedAt: string;
        ttlSec: number;
    } | null;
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
export type HudFreeAuthPhase = 'awaiting_user' | 'exchanging' | 'verifying' | 'enrolled' | 'failed' | 'cancelled' | 'timed_out';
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
export type ProviderEligibilityReason = 'READY' | 'DISABLED' | 'DEEPSEEK_FORBIDDEN' | 'AUTH_REQUIRED' | 'UNCONFIGURED' | 'QUOTA_EXHAUSTED' | 'COOLDOWN_ACTIVE' | 'PAUSED';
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
    groupsHealth: Record<string, Record<string, {
        state: string;
        inFlight: number;
        cooldownUntil?: number;
    }>>;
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
    cdp: {
        ok: boolean;
        error?: string;
        targetTitle?: string;
        targetUrl?: string;
        websocketUrl?: string;
    };
    mcp: {
        ok: boolean;
        status?: number;
        tools?: string[];
        error?: string;
    };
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
    cooldown: {
        until: string;
        reason: string;
        retryAfterSec?: number;
    } | null;
    timeoutStreak: number;
    lastError: string | null;
    lastSubmission: HudTraeSubmissionStatus | null;
    lastLaunch: {
        pid: number | null;
        launchedAt: number;
        args: string[];
        error?: string;
    } | null;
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
    lastIdleKill?: {
        at: string;
        pid: number | null;
        reason?: string;
    } | null;
    lastColdStart?: {
        at: string;
        pid: number | null;
    } | null;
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
    lastSessionTopBurn?: {
        providerId: string;
        modelId: string;
        totalTokens: number;
        endedAt: number;
    };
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
export declare function isOrchestratorRunSummary(value: unknown): value is OrchestratorRunSummary;
export declare function resolveOrchestratorSummary(snapshot: HubPublicSnapshot | null | undefined): OrchestratorSummary | undefined;
export declare function withResolvedOrchestratorSummary(snapshot: HubPublicSnapshot | null): HubPublicSnapshot | null;
/**
 * Safe fallback when a legacy hub snapshot omits `visualState`.
 * Mirrors the §3 priority chain so older snapshots still render a sensible state.
 */
export declare function fallbackVisualState(snapshot: HubPublicSnapshot | null, now?: number): HudVisualTelemetry;
/** Read the pushed `visualState` when present; otherwise derive a safe fallback. */
export declare function resolveVisualState(snapshot: HubPublicSnapshot | null, now?: number): HudVisualTelemetry;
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
export declare const EFFORTS: readonly ["", "none", "minimal", "low", "medium", "high", "xhigh", "max"];
export declare const HUD_BADGE_ID = "agy-deepseek-hud";
export declare const HUD_POPOVER_ID = "agy-deepseek-popover";
export declare const HUD_STYLE_ID = "agy-deepseek-hud-style";
/** Contract v1 §5 `hub:*` invoke channel names. */
export declare const HUB_CHANNELS: {
    readonly getState: "hub:get-state";
    readonly setRouting: "hub:set-routing";
    readonly setWorkbuddy: "hub:set-workbuddy";
    readonly setProviderSetting: "hub:set-provider-setting";
    readonly setPinnedSlots: "hub:set-pinned-slots";
    readonly setCapsuleMetric: "hub:set-capsule-metric";
    readonly refreshQuota: "hub:refresh-quota";
    readonly reloadConfig: "hub:reload-config";
    readonly abortTask: "hub:abort-task";
    readonly getTask: "hub:get-task";
    readonly sendTaskMessage: "hub:send-task-message";
    readonly getAnalytics: "hub:get-analytics";
    readonly abortActivity: "hub:abort-activity";
    readonly recoverActivity: "hub:recover-activity";
    readonly setActiveSubagent: "hub:set-active-subagent";
    readonly reconcileWorkbuddyCredits: "hub:reconcile-workbuddy-credits";
    readonly setProviderDisabled: "hub:set-provider-disabled";
    readonly setLowPrivacy: "hub:set-low-privacy";
    readonly setProviderPriority: "hub:set-provider-priority";
    readonly openProviderLogin: "hub:open-provider-login";
    readonly installWorkbuddyCli: "hub:install-workbuddy-cli";
    readonly workbuddySnapshot: "hub:workbuddy-snapshot";
    readonly workbuddyAction: "hub:workbuddy-action";
    readonly providerCheckinAction: "hub:provider-checkin-action";
    readonly updateProviderConfig: "hub:update-provider-config";
    readonly addProvider: "hub:add-provider";
    readonly deleteProvider: "hub:delete-provider";
    readonly discoverProviderModels: "hub:discover-provider-models";
    readonly testProviderConnection: "hub:test-provider-connection";
    readonly agyOfficialAction: "hub:agy-official-action";
    readonly refreshProviderPricing: "hub:refresh-provider-pricing";
    readonly setLocalModelIdle: "hub:set-local-model-idle";
    readonly setWebAccess: "hub:set-web-access";
    readonly openBrowserLogin: "hub:open-browser-login";
    readonly autoTune: "hub:auto-tune";
    readonly unloadLocalModel: "hub:unload-local-model";
    readonly traeWorkerAction: "hub:trae-worker-action";
    readonly advisorControl: "hub:advisor-control";
};
/** Every `hub:*` invoke action understood by the HUD. */
export type HubIpcAction = 'get-state' | 'set-routing' | 'set-architecture' | 'advisor-control' | 'set-peer-review' | 'set-workbuddy' | 'set-provider-setting' | 'set-pinned-slots' | 'ack-provider-alerts' | 'recheck-provider' | 'set-capsule-metric' | 'refresh-quota' | 'reload-config' | 'abort-task' | 'get-task' | 'send-task-message' | 'get-analytics' | 'abort-activity' | 'recover-activity' | 'set-active-subagent' | 'set-subagent-override' | 'set-provider-priority' | 'get-icon' | 'reconcile-workbuddy-credits' | 'set-provider-disabled' | 'set-low-privacy' | 'open-provider-login' | 'install-workbuddy-cli' | 'workbuddy-snapshot' | 'workbuddy-action' | 'provider-checkin-action' | 'update-provider-config' | 'add-provider' | 'delete-provider' | 'discover-provider-models' | 'test-provider-connection' | 'agy-official-action' | 'refresh-provider-pricing' | 'set-local-model-idle' | 'set-web-access' | 'open-browser-login' | 'auto-tune' | 'unload-local-model' | 'trae-worker-action' | 'swarm-action';
export declare function hubIpcChannel(name: HubIpcAction): string;
export declare function esc(value: unknown): string;
export declare function formatTokens(value: number): string;
export declare function currencySymbol(currency: string | null): string;
export declare function balanceText(balance: BalanceSummary | null): string;
export declare function cacheRate(hit: number, miss: number): string;
/** "2m10s" / "45s" / "0s" countdown for a cooldown `until` ISO timestamp. */
export declare function formatCountdown(until: string | undefined, now: number): string;
export declare function isCoolingDown(until: string | undefined, now: number): boolean;
/** Trim a long model / provider id into a capsule-sized short name. */
export declare function shortName(value: string | undefined, max?: number): string;
export declare function providerIcon(id: string): string;
/** REQ-041 — friendly provider label (incl. WorkBuddy/Trae/Qoder source ids) for task rows/detail. */
export declare function providerDisplayLabel(id: string | undefined, fallback?: string): string;
export declare function providerShortLabel(id: string, label?: string): string;
/**
 * Contract UI v1 §1.2 — canonical ordering of preset providers that are
 * eligible for a floating dock button. Unconfigured presets are hidden and
 * non-preset providers never receive a dock button.
 */
export declare const PRESET_DOCK_PROVIDER_IDS: readonly ["deepseek", "google_gemini", "openai", "anthropic", "openrouter_free", "openrouter", "zhipu", "dashscope", "minimax", "workbuddy-cn", "workbuddy-intl", "workbuddy", "ollama"];
/** True when `id` is one of the preset dock-eligible providers. */
export declare function isPresetDockProvider(id: string): boolean;
/** Providers that have an official login / API key page (mirrors backend allowlist). */
export declare const PROVIDER_LOGIN_IDS: Set<string>;
export declare function hasProviderLoginUrl(providerId: string): boolean;
/**
 * Short monogram fallback shown while an online brand icon is loading (or if
 * it fails to resolve). Kept to 1–2 glyphs so it fits a 42px squircle.
 */
export declare function providerMonogram(id: string, label?: string): string;
/** Brand accent color used for the monogram fallback + status dot tinting. */
export declare function providerAccentColor(id: string): string;
//# sourceMappingURL=types.d.ts.map