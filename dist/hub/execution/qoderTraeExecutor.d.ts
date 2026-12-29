import { type WorkbuddyProfileLease } from '../workspaceLock';
import type { ProviderAccountStore } from '../providers/accounts';
import { type CandidateAttemptOutcome, type CandidateExecutionContext } from './fallbackGuard';
export declare function acquireIdleCliAccountSlot(params: {
    profileLock: CandidateExecutionContext['profileLock'];
    providerAccounts?: ProviderAccountStore;
    providerId: string;
    taskId: string;
    cooldowns?: Record<string, {
        until?: string;
    }>;
    nowMs?: number;
    excludeAccountKeys?: ReadonlySet<string>;
}): {
    ok: true;
    lease: WorkbuddyProfileLease;
    accountKey?: string;
    configDir?: string;
    traeHome?: string;
} | {
    ok: false;
    holderTaskId: string;
    retryAfterMs: number;
};
export declare function runQoderTraeCandidate(ctx: CandidateExecutionContext): Promise<CandidateAttemptOutcome>;
//# sourceMappingURL=qoderTraeExecutor.d.ts.map