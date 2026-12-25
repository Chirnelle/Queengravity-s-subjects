/**
 * REQ-036 — AI Provider Group Manager & Free-Quota Concurrent Dispatch Engine.
 * REQ-054 Ticket 01 — eligibility evaluation, autoBalance scoring, CLI single-account clamp,
 * and event-driven (AbortSignal-aware) batch dispatch.
 *
 * Reuses existing Hub state/cooldowns/Solo guardrails with zero idle polling
 * (REQ-007 compliant: probes only on demand or before dispatch; no fixed-interval waits).
 * Never stores or exposes plaintext API keys.
 */
import { type HubState, type ProviderEligibility } from './types';
export type ProviderGroupTaskScope = 'simple_only' | 'readonly_and_simple' | 'all_non_critical';
export interface ProviderGroupConfig {
    id: string;
    name: string;
    providerIds: string[];
    enabled: boolean;
    taskScope: ProviderGroupTaskScope;
    /** Default 1 (anti-ban safe), clamped to 1..3. */
    maxConcurrencyPerProvider: number;
    /** Default 4, clamped to 1..16. */
    maxGroupConcurrency: number;
    autoBalance: boolean;
    reconnectBackoffSec: number[];
    updatedAt: number;
}
export interface ProviderMemberHealth {
    providerId: string;
    status: 'idle' | 'ok' | 'cooldown' | 'paused' | 'disabled';
    inFlight: number;
    consecutiveFailures: number;
    cooldownUntil?: number;
    lastError?: string;
    lastCheckedAt?: number;
}
export interface ProviderGroupStatus {
    id: string;
    name: string;
    enabled: boolean;
    taskScope: ProviderGroupTaskScope;
    totalMembers: number;
    healthyCount: number;
    cooldownCount: number;
    pausedCount: number;
    members: ProviderMemberHealth[];
}
export interface GroupBatchTask<TInput = string> {
    id: string;
    input: TInput;
    taskKind?: 'readonly' | 'simple' | 'complex';
}
export interface GroupBatchResult<TOutput = string> {
    id: string;
    ok: boolean;
    providerId?: string;
    output?: TOutput;
    error?: string;
}
/**
 * REQ-054 — sanitized, caller-supplied facts used for eligibility. Never carries secrets:
 * `hasApiKey` is a boolean, quota values are plain numbers.
 */
export interface ProviderEligibilityFacts {
    /** API-type providers: whether a key is configured (boolean only). */
    hasApiKey?: boolean;
    /** CLI-type providers: login/credential state. */
    authState?: 'ok' | 'auth_required' | 'no_credential';
    /** Balance in the provider's currency; negative => exhausted. */
    balance?: number | null;
    /** Remaining quota units; <= 0 => exhausted. */
    remaining?: number | null;
    /** Daily/period limit used to derive remainingRatio when remainingRatio is not given. */
    limit?: number | null;
    /** Optional precomputed remaining ratio in [0,1]. */
    remainingRatio?: number;
    /** True when credits expire soon and should be consumed first. */
    expiringCredit?: boolean;
    /** Available login slots for a CLI source (single-account sources => 1). */
    accountSlots?: number;
}
export interface EligibilityContext {
    hubState: HubState;
    sessionId?: string;
    now?: number;
    facts?: ProviderEligibilityFacts;
    health?: Pick<ProviderMemberHealth, 'status' | 'cooldownUntil'>;
    /** Group-level per-provider cap (before CLI clamp). Default 1. */
    groupMaxConcurrencyPerProvider?: number;
}
export interface EligibleSyncResult {
    added: string[];
    skipped: Array<{
        id: string;
        reason: string;
    }>;
}
/** REQ-054 — DeepSeek is never part of the free sub-agent pool (rule + negative balance). */
export declare function isDeepseekProviderId(providerId: string): boolean;
/** REQ-054 — CLI single-account sources (WorkBuddy / Trae / Qoder). */
export declare function isCliSingleAccountProvider(providerId: string): boolean;
/**
 * REQ-054 — effective single-source concurrency cap.
 * CLI single-account sources: min(groupMax, availableAccountSlots), floor 1.
 */
export declare function effectiveMaxConcurrencyFor(providerId: string, groupMaxConcurrencyPerProvider: number, facts?: ProviderEligibilityFacts): number;
/** Remaining ratio in [0,1] from explicit ratio or remaining/limit; undefined when unknown. */
export declare function computeRemainingRatio(facts?: ProviderEligibilityFacts): number | undefined;
/**
 * REQ-054 — deterministic autoBalance score (higher = preferred).
 * score = expiringCreditBonus + remainingQuotaScore - inFlight*25 - consecutiveFailures*10
 */
export declare function computeAutoBalanceScore(input: {
    remainingRatio?: number;
    expiringCredit?: boolean;
    inFlight: number;
    consecutiveFailures: number;
}): number;
/**
 * REQ-054 — pure eligibility classifier for one provider.
 * Check order: DISABLED → DEEPSEEK_FORBIDDEN → AUTH_REQUIRED → UNCONFIGURED →
 * QUOTA_EXHAUSTED → COOLDOWN_ACTIVE → PAUSED → READY.
 */
export declare function evaluateGroupProviderEligibility(providerId: string, ctx: EligibilityContext): ProviderEligibility;
export declare function normalizeProviderGroupConfig(raw: Partial<ProviderGroupConfig> & {
    id: string;
}): ProviderGroupConfig;
export declare function isTaskAllowedForGroupScope(scope: ProviderGroupTaskScope, taskKind?: 'readonly' | 'simple' | 'complex'): boolean;
export declare class ProviderGroupManager {
    private readonly groups;
    private readonly health;
    private readonly now;
    private roundRobinCursor;
    /** Event-driven slot waiters: woken on every slot release or abort (no polling). */
    private readonly slotWaiters;
    constructor(initialGroups?: Record<string, ProviderGroupConfig>, now?: () => number);
    upsertGroup(input: Partial<ProviderGroupConfig> & {
        id: string;
    }): ProviderGroupConfig;
    deleteGroup(groupId: string): boolean;
    getGroup(groupId: string): ProviderGroupConfig | undefined;
    listGroups(): ProviderGroupConfig[];
    toRecord(): Record<string, ProviderGroupConfig>;
    private getOrInitHealth;
    recordSuccess(providerId: string): void;
    recordFailure(providerId: string, group: ProviderGroupConfig, reason: string, retryAfterSec?: number): void;
    /** On-demand connectivity probe for all members of a group (zero idle polling). */
    probeGroup(groupId: string, probeFn: (providerId: string) => Promise<{
        ok: boolean;
        error?: string;
        retryAfterSec?: number;
    }>, hubState?: HubState, sessionId?: string): Promise<ProviderGroupStatus | null>;
    getGroupStatus(groupId: string, hubState?: HubState, sessionId?: string): ProviderGroupStatus | null;
    /**
     * REQ-054 — on-demand sync: adds eligible (READY) providers that are not yet members.
     * Existing members are kept (never removed); ineligible candidates are reported with reasons.
     */
    syncEligibleToGroup(groupId: string, candidates: Array<{
        providerId: string;
        facts?: ProviderEligibilityFacts;
    }>, hubState: HubState, sessionId?: string): EligibleSyncResult;
    private balanceScoreFor;
    /**
     * Selects the next eligible provider in `groupId` obeying Solo, cooldowns, eligibility facts
     * (when supplied per provider), and effective concurrency caps.
     * autoBalance=true: highest deterministic score wins; ties keep round-robin rotation order,
     * so with no facts the default first candidate is unchanged (req036 behavior).
     */
    selectCandidate(groupId: string, options: {
        hubState: HubState;
        sessionId?: string;
        taskKind?: 'readonly' | 'simple' | 'complex';
        excludeProviderIds?: Set<string>;
        facts?: Record<string, ProviderEligibilityFacts>;
    }): string | null;
    /** Wakes waiting dispatch workers (called on every slot release). */
    private notifySlotReleased;
    /** Resolves on next slot release or on abort; no timers. */
    private waitForSlotRelease;
    /**
     * Concurrently dispatches a batch of simple/read-only tasks across healthy group members,
     * strictly enforcing `maxConcurrencyPerProvider` and `maxGroupConcurrency`, with failover.
     * Waiting for a slot is event-driven (woken by releases); AbortSignal cancels pending
     * tasks and races in-flight executors so cancellation takes effect immediately.
     */
    dispatchBatch<TInput, TOutput>(groupId: string, tasks: GroupBatchTask<TInput>[], executor: (providerId: string, task: GroupBatchTask<TInput>, signal?: AbortSignal) => Promise<{
        ok: boolean;
        output?: TOutput;
        error?: string;
        retryAfterSec?: number;
    }>, options: {
        hubState: HubState;
        sessionId?: string;
        facts?: Record<string, ProviderEligibilityFacts>;
        signal?: AbortSignal;
    }): Promise<GroupBatchResult<TOutput>[]>;
}
/** REQ-046 — probe an ad-hoc checked provider set without persisting a new group. */
export declare function probeAdHocGroup(providerIds: string[], probeFn: (providerId: string) => Promise<{
    ok: boolean;
    error?: string;
    retryAfterSec?: number;
}>, hubState?: HubState, sessionId?: string): Promise<ProviderGroupStatus | null>;
//# sourceMappingURL=providerGroups.d.ts.map