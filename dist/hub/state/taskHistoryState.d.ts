/**
 * Policy epoch for startup self-healing of persisted providerAvailability / cooldowns.
 * Bump whenever failure-classification invariants tighten so stale lockouts from older
 * builds never survive a restart.
 */
export declare const AVAILABILITY_POLICY_VERSION = 2;
import type { AgentArchitectureMode, AgentAutoTuneMode, AgentAutoTuneState, ArchitectureState, AutoLevelState, AutoTuneChanges, CapsuleMetricId, CustomArchitectureRule, HubState, PeerReviewPolicy, ProviderPriorityConfig, SessionOverrideSettings, SessionSettingsPatch, SubagentDefaultPolicy, SubagentDefaultStrategy, SubagentOverridePolicy, TaskSnapshot, ThinkingLevel, VisibleProviderSummary } from '../types';
export declare const MAX_PINNED_SLOTS = 8;
export declare const MAX_TASKS = 50;
export declare const MAX_LOGS_PER_TASK = 40;
export declare const MAX_TASK_LOG_CHARS = 300;
export declare function iso(ms: number): string;
export declare function createDefaultState(now: number): HubState;
export declare function isObject(value: unknown): value is Record<string, unknown>;
export declare function normalizeCapsuleMetric(value: unknown): CapsuleMetricId;
export declare function throwStateError(code: string, message: string, hint?: string): never;
export declare function validateCustomArchitectureRulePatch(raw: unknown): Record<string, unknown>;
export declare function validatePeerReviewPatch(raw: unknown): Partial<PeerReviewPolicy>;
export declare function clampPinned(slots: unknown): string[];
export declare function isThinkingLevel(value: unknown): value is ThinkingLevel;
export declare function isSubagentDefaultStrategy(value: unknown): value is SubagentDefaultStrategy;
/** Sanitize a persisted subagentOverrides map into a clean record. */
export declare function sanitizeSubagentOverrides(raw: unknown): Record<string, SubagentOverridePolicy>;
/** Sanitize a persisted subagentDefaults map into a clean record. */
export declare function sanitizeSubagentDefaults(raw: unknown): Record<string, SubagentDefaultPolicy>;
export declare function sanitizeDisabledProviders(raw: unknown): string[];
export declare function sanitizeLowPrivacyProviders(raw: unknown): string[];
export declare function sanitizeProviderPriorityOrder(raw: unknown): string[];
export declare function sanitizeProviderPriority(raw: unknown): ProviderPriorityConfig;
/** Merge a persisted (possibly older) state document onto defaults. */
export declare function sanitizeSessionRouting(raw: unknown, base: HubState['routing'], targetCtx?: {
    providers: ReadonlyArray<{
        id: string;
    }>;
    tiers: Record<string, unknown>;
}): HubState['routing'] | undefined;
export declare function sanitizeSessionSettings(raw: unknown, now: number, targetCtx?: {
    providers: ReadonlyArray<{
        id: string;
    }>;
    tiers: Record<string, unknown>;
}, baseRouting?: HubState['routing']): Record<string, SessionOverrideSettings> | undefined;
export declare function migrateState(raw: unknown, now: number, targetCtx?: {
    providers: ReadonlyArray<{
        id: string;
    }>;
    tiers: Record<string, unknown>;
}): HubState;
export declare function boundTaskLogs(logs: unknown): string[];
export declare function writeJsonAtomic(file: string, value: unknown): void;
/** Canonical fingerprint of the schema-relevant slice of state. */
export declare function schemaFingerprint(state: HubState, providers: VisibleProviderSummary[]): string;
export declare function upsertTaskInState(state: HubState, task: TaskSnapshot, nowMs: number): void;
export declare function findTaskInState(state: HubState, taskId: string, nowMs: number): TaskSnapshot | undefined;
export declare function appendTaskLogToSnapshot(task: TaskSnapshot, line: string, nowMs: number): boolean;
export declare function listSessionSettingsFromState(state: HubState, nowMs: number): Array<{
    sessionId: string;
    settings: SessionOverrideSettings;
}>;
export declare function getSessionSettingsFromState(state: HubState, sessionIdInput?: string | null, nowMs?: number): SessionOverrideSettings | undefined;
export declare function clearSessionSettingsInState(state: HubState, sessionIdInput: string): void;
export declare function planSessionSettingsMutation(input: {
    sessionIdInput: string;
    patch: SessionSettingsPatch;
    existing?: SessionOverrideSettings;
    globalArchitecture: ArchitectureState;
    targetCtx: {
        providers: ReadonlyArray<{
            id: string;
        }>;
        tiers: Record<string, unknown>;
    };
    nowMs: number;
}): (state: HubState) => void;
export declare function setSessionAutoLevelInState(state: HubState, sessionIdInput: string, next: Omit<AutoLevelState, 'at'>, nowMs: number): void;
export declare function applySessionArchitectureOverrideToState(state: HubState, sessionIdInput: string, architectureInput: ArchitectureState | null | undefined, nowMs: number): void;
export declare function applyLowPrivacyDisabledToState(state: HubState, disabled: boolean, sessionIdInput: string, nowMs: number): void;
export declare function readSessionSwarmSettings(state: HubState, sessionIdInput?: string | null): {
    enabled: boolean;
    exclusiveWrite: boolean;
    allowWorkerSpawn: boolean;
};
export declare function applySessionSwarmSettingsToState(state: HubState, sessionId: string, patch: {
    enabled?: boolean;
    exclusiveWrite?: boolean;
    allowWorkerSpawn?: boolean;
}, nowMs: number): void;
export declare function swarmEnabledSessionIdsFromState(state: HubState): string[];
export interface AutoTuneStoreBridge {
    commit: (mutate: (state: HubState) => void) => unknown;
    nowMs: () => number;
    currentState: () => AgentAutoTuneState;
}
export declare function setAgentAutoTuneModeInState(state: HubState, mode: AgentAutoTuneMode, nowMs: number): void;
export declare function applyValidatedAutoTuneWithBridge(bridge: AutoTuneStoreBridge, changes: AutoTuneChanges, reason: string, actor: 'user' | 'agent', proposalId?: string): {
    snapshotId: string;
    summary: string;
};
export declare function proposeOrApplyAutoTuneWithBridge(bridge: AutoTuneStoreBridge, input: {
    reason?: unknown;
    changes?: unknown;
    dryRun?: unknown;
}): {
    ok: boolean;
    status: number;
    code?: string;
    error?: string;
    mode: AgentAutoTuneMode;
    outcome?: 'dry_run' | 'proposed' | 'applied';
    proposalId?: string;
    snapshotId?: string;
    summary?: string;
    changes?: AutoTuneChanges;
};
export declare function reviewAutoTuneProposalWithBridge(bridge: AutoTuneStoreBridge, proposalId: string, action: 'apply' | 'reject'): {
    ok: boolean;
    error?: string;
    snapshotId?: string;
    summary?: string;
};
export declare function rollbackAutoTuneWithBridge(bridge: AutoTuneStoreBridge, snapshotId?: string): {
    ok: boolean;
    error?: string;
    restoredSnapshotId?: string;
};
export declare function applyArchitectureModeToState(state: HubState, modeInput?: AgentArchitectureMode | string | null, opts?: {
    restorePrevious?: boolean;
    customRule?: Record<string, unknown>;
    strictRestrictions?: boolean;
}): void;
export declare function applyCustomArchitectureRuleToState(state: HubState, patch: Record<string, unknown> | Partial<CustomArchitectureRule>): void;
export declare function applyPeerReviewPolicyToState(state: HubState, patch: Partial<PeerReviewPolicy> | Record<string, unknown>): void;
//# sourceMappingURL=taskHistoryState.d.ts.map