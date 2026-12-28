/**
 * WorkBuddy dual-source state slice — workbuddySources / legacy workbuddy
 * normalization, migration and config-patch helpers.
 */
import type { HubState, ProviderConfig, WorkbuddySourceId, WorkbuddySourcePublicSnapshot, WorkbuddySourceState } from '../types';
export declare function createDefaultWorkbuddySourceState(sourceId: WorkbuddySourceId): WorkbuddySourceState;
export declare function ensureWorkbuddySources(state: HubState): Record<WorkbuddySourceId, WorkbuddySourceState>;
/** Read per-source WorkBuddy state (legacy aliases and omitted ids resolve to CN). */
export declare function getWorkbuddySourceState(state: HubState, sourceId?: WorkbuddySourceId | string | null): WorkbuddySourceState;
/** Migrate the persisted dual-source WorkBuddy slice onto a fresh HubState. */
export declare function applyMigratedWorkbuddyState(state: HubState, raw: Record<string, unknown>): void;
/** Build the public snapshot for one WorkBuddy source without leaking credentials. */
export declare function buildWorkbuddySourceSnapshotFor(input: {
    hubDir: string;
    state: HubState;
    sourceId: WorkbuddySourceId;
    provider?: ProviderConfig;
}): WorkbuddySourcePublicSnapshot;
/** Apply a validated WorkBuddy config patch onto the target source (in place). */
export declare function applyWorkbuddyConfigPatch(state: HubState, patch: Partial<WorkbuddySourceState> & {
    sourceId?: string;
    providerId?: string;
    source?: string;
}, sourceIdOrOptions?: string | {
    sourceId?: string;
    providerId?: string;
    source?: string;
    edition?: string;
    setActive?: boolean;
}): void;
//# sourceMappingURL=workbuddyState.d.ts.map