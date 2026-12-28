import { type WorkbuddyRoutingModelsInput } from '../costRouter';
import { type HubState, type ProviderConfig, type WorkbuddySourceId } from '../types';
import type { QuotaManager } from '../quota';
import type { WorkbuddyModelsManager } from '../workbuddyModels';
import type { HubStateStore } from '../stateStore';
import { type CandidateAttemptOutcome, type CandidateExecutionContext } from './fallbackGuard';
export declare function resolveWorkbuddyDriver(quota: QuotaManager, sourceId: WorkbuddySourceId): import("../quota").OAuthCreditsQuota;
export declare function getWorkbuddyModelsManager(workbuddyModelsBySource: Partial<Record<WorkbuddySourceId, WorkbuddyModelsManager>> | undefined, workbuddyModels: WorkbuddyModelsManager | undefined, sourceId: WorkbuddySourceId): WorkbuddyModelsManager | undefined;
export declare function getWorkbuddyRoutingModels(workbuddyModelsBySource: Partial<Record<WorkbuddySourceId, WorkbuddyModelsManager>> | undefined, workbuddyModels: WorkbuddyModelsManager | undefined, nowMs: number): WorkbuddyRoutingModelsInput | undefined;
export declare function resolveResetTimezone(sourceId: WorkbuddySourceId, state: HubState, provider: ProviderConfig | undefined, manager: WorkbuddyModelsManager | undefined): string;
export declare function isCliTarget(store: HubStateStore, target: string, tier?: string): boolean;
export declare function runWorkbuddyCliCandidate(ctx: CandidateExecutionContext): Promise<CandidateAttemptOutcome>;
//# sourceMappingURL=workbuddyExecutor.d.ts.map