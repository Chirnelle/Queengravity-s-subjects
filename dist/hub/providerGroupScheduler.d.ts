import type { HubState, GroupJobSnapshot, ProviderEligibilityReason, ProviderGroupRuntimeSnapshot } from './types';
import type { HubStateStore } from './stateStore';
import type { TaskManager } from './taskManager';
import { type ProviderEligibilityFacts, type ProviderGroupConfig, type ProviderGroupStatus } from './providerGroups';
export type GroupTaskKind = 'readonly' | 'simple' | 'complex';
export interface GroupDispatchTaskSpec {
    id?: string;
    prompt?: string;
    /** Defaults to 'offload' (readonly) unless a packet/kind requests delegate write work. */
    mode?: 'offload' | 'delegate';
    taskKind?: GroupTaskKind;
    context?: string;
    allowedPaths?: string[];
    permission_mode?: string;
    cwd?: string;
    tier?: string;
    engine?: string;
    /** Contract v1 TaskPacket — required in BOSS mode and for Demiurge write tasks. */
    packet?: unknown;
}
export interface GroupDispatchRequest {
    groupId?: string;
    sessionId?: string;
    tasks: Array<string | GroupDispatchTaskSpec>;
    /** Default task kind for plain string tasks (defaults to 'readonly'). */
    taskKind?: GroupTaskKind;
    maxTasks?: number;
    maxWallTimeMs?: number;
    maxRetriesPerTask?: number;
    /** Reserved: on-demand precheck flag (default false; avoids burning free RPM/RPD). */
    precheck?: boolean;
}
export interface GroupDispatchStartResult {
    jobId: string;
    acceptedTasks: number;
    eligibleProviders: string[];
    skippedProviders: Array<{
        id: string;
        reason: string;
    }>;
}
export interface EligibleSyncResult {
    added: string[];
    skipped: Array<{
        id: string;
        reason: string;
    }>;
}
export interface ProviderGroupSchedulerOptions {
    store: HubStateStore;
    tasks: TaskManager;
    /** Sanitized provider check-in projection (login + quota). */
    providerCheckins?: () => Record<string, {
        loggedIn?: boolean;
        loginStatus?: string;
        quota?: {
            remaining?: number;
            total?: number;
            used?: number;
        } | null;
    }> | undefined;
    /** Optional per-provider facts override (merged over derived facts). */
    providerFacts?: (providerId: string, state: HubState, now: number) => ProviderEligibilityFacts | undefined;
    /** Called when job/group state changes so the Hub can broadcast. */
    onChange?: () => void;
    now?: () => number;
}
export declare class ProviderGroupSchedulerError extends Error {
    readonly code: string;
    readonly status: number;
    readonly details?: Record<string, unknown>;
    constructor(code: string, message: string, status: number, details?: Record<string, unknown>);
}
declare function iso(ms: number): string;
export declare class ProviderGroupScheduler {
    private readonly store;
    private readonly tasks;
    private readonly manager;
    private readonly now;
    private readonly onChange?;
    private readonly providerCheckins?;
    private readonly providerFacts?;
    private readonly activeJobs;
    private readonly recentJobs;
    private disposed;
    constructor(options: ProviderGroupSchedulerOptions);
    /** Sync group definitions from the persisted store while preserving health/cursor. */
    syncGroupsFromStore(): void;
    /** List persisted groups (synced into the shared manager). */
    listGroups(): ProviderGroupConfig[];
    /** Current group status using the shared manager's health/in-flight state. */
    getGroupStatus(groupId: string, sessionId?: string): ProviderGroupStatus | null;
    /** Upsert a group through the shared manager, persist, and notify listeners. */
    upsertGroup(input: Partial<ProviderGroupConfig> & {
        id: string;
    }): ProviderGroupConfig;
    /** Delete a group through the shared manager, persist, and notify listeners. */
    deleteGroup(groupId: string): boolean;
    /** Probe a group via the shared manager so health/cooldown results are shared. */
    probeGroup(groupId: string, probeFn: (providerId: string) => Promise<{
        ok: boolean;
        error?: string;
        retryAfterSec?: number;
    }>, hubState?: HubState, sessionId?: string): Promise<ProviderGroupStatus | null>;
    private emitChange;
    private ensureDefaultGroupIfAllowed;
    private knownProviderIds;
    /** Derive sanitized eligibility facts from local state/quotas (no secrets). */
    private factsFor;
    private evaluateGroupMember;
    /** On-demand sync: add eligible missing providers to the target group. */
    syncEligibleToGroup(groupId?: string): EligibleSyncResult;
    private normalizeTasks;
    startDispatch(req: GroupDispatchRequest): GroupDispatchStartResult;
    private executeJob;
    cancelJob(jobId: string): boolean;
    /** Abort all active group jobs (used on architecture switch to Solo or dispose). */
    abortActiveJobs(): number;
    getJob(jobId: string): GroupJobSnapshot | null;
    /** Sanitized runtime projection for HUD/IPC/HTTP snapshots. */
    getRuntimeSnapshot(sessionId?: string): ProviderGroupRuntimeSnapshot;
    /** Abort active jobs and release per-job timers; leaves the module idle with zero timers. */
    dispose(): void;
}
/** Expose reason labels for UI/debug without leaking secrets. */
export declare function describeEligibilityReason(reason: ProviderEligibilityReason): string;
export { iso as formatGroupJobTimestamp };
//# sourceMappingURL=providerGroupScheduler.d.ts.map