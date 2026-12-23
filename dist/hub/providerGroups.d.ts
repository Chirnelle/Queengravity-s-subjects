/**
 * REQ-036 — AI Provider Group Manager & Free-Quota Concurrent Dispatch Engine.
 *
 * Reuses existing Hub state/cooldowns/Solo guardrails with zero idle polling
 * (REQ-007 compliant: probes only on demand or before dispatch).
 * Never stores or exposes plaintext API keys.
 */
import { type HubState } from './types';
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
export declare function normalizeProviderGroupConfig(raw: Partial<ProviderGroupConfig> & {
    id: string;
}): ProviderGroupConfig;
export declare function isTaskAllowedForGroupScope(scope: ProviderGroupTaskScope, taskKind?: 'readonly' | 'simple' | 'complex'): boolean;
export declare class ProviderGroupManager {
    private readonly groups;
    private readonly health;
    private readonly now;
    private roundRobinCursor;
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
    /** Selects the next eligible provider in `groupId` obeying Solo, cooldowns, and concurrency caps. */
    selectCandidate(groupId: string, options: {
        hubState: HubState;
        sessionId?: string;
        taskKind?: 'readonly' | 'simple' | 'complex';
        excludeProviderIds?: Set<string>;
    }): string | null;
    /**
     * Concurrently dispatches a batch of simple/read-only tasks across healthy group members,
     * strictly enforcing `maxConcurrencyPerProvider` and `maxGroupConcurrency`, with failover.
     */
    dispatchBatch<TInput, TOutput>(groupId: string, tasks: GroupBatchTask<TInput>[], executor: (providerId: string, task: GroupBatchTask<TInput>) => Promise<{
        ok: boolean;
        output?: TOutput;
        error?: string;
        retryAfterSec?: number;
    }>, options: {
        hubState: HubState;
        sessionId?: string;
    }): Promise<GroupBatchResult<TOutput>[]>;
}
/** REQ-046 — probe an ad-hoc checked provider set without persisting a new group. */
export declare function probeAdHocGroup(providerIds: string[], probeFn: (providerId: string) => Promise<{
    ok: boolean;
    error?: string;
    retryAfterSec?: number;
}>, hubState?: HubState, sessionId?: string): Promise<ProviderGroupStatus | null>;
//# sourceMappingURL=providerGroups.d.ts.map