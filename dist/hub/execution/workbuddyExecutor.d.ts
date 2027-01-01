import { type WorkbuddyRoutingModelsInput } from '../costRouter';
import { type HubState, type ProviderConfig, type WorkbuddySourceId } from '../types';
import { type WorkbuddyProfileLease } from '../workspaceLock';
import type { QuotaManager } from '../quota';
import type { WorkbuddyModelsManager } from '../workbuddyModels';
import type { HubStateStore } from '../stateStore';
import { type CandidateAttemptOutcome, type CandidateExecutionContext } from './fallbackGuard';
export declare function resolveWorkbuddyDriver(quota: QuotaManager, sourceId: WorkbuddySourceId): import("../quota").OAuthCreditsQuota;
export declare function getWorkbuddyModelsManager(workbuddyModelsBySource: Partial<Record<WorkbuddySourceId, WorkbuddyModelsManager>> | undefined, workbuddyModels: WorkbuddyModelsManager | undefined, sourceId: WorkbuddySourceId): WorkbuddyModelsManager | undefined;
export declare function getWorkbuddyRoutingModels(workbuddyModelsBySource: Partial<Record<WorkbuddySourceId, WorkbuddyModelsManager>> | undefined, workbuddyModels: WorkbuddyModelsManager | undefined, nowMs: number): WorkbuddyRoutingModelsInput | undefined;
export declare function resolveResetTimezone(sourceId: WorkbuddySourceId, state: HubState, provider: ProviderConfig | undefined, manager: WorkbuddyModelsManager | undefined): string;
export declare function isCliTarget(store: HubStateStore, target: string, tier?: string): boolean;
type ProviderAccountsStore = NonNullable<CandidateExecutionContext['providerAccounts']>;
export type IdleWorkbuddyAccountSlotResult = {
    ok: true;
    lease: WorkbuddyProfileLease;
    profileDir?: string;
    accountKey?: string;
} | {
    ok: false;
    holderTaskId: string;
    retryAfterMs?: number;
};
/**
 * Acquire an idle per-profileDir WorkBuddy lock slot across managed provider accounts.
 * When `providerAccounts` is absent (or has no authenticated managed accounts for the
 * source), falls back to the single default slot keyed by the legacy effective profile
 * directory so existing behavior stays 100% backwards-compatible.
 */
export declare function acquireIdleWorkbuddyAccountSlot(params: {
    profileLock: CandidateExecutionContext['profileLock'];
    providerAccounts?: ProviderAccountsStore;
    sourceId: WorkbuddySourceId;
    edition: string;
    taskId: string;
    defaultProfileDir?: string;
    nowMs?: number;
}): IdleWorkbuddyAccountSlotResult;
export declare function runWorkbuddyCliCandidate(ctx: CandidateExecutionContext): Promise<CandidateAttemptOutcome>;
export {};
//# sourceMappingURL=workbuddyExecutor.d.ts.map