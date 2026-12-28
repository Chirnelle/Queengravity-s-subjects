import type { AgentAutoTuneMode, AgentAutoTuneState, AutoTuneChanges } from './types';
import { createDefaultProvidersConfig, createDefaultTiersConfig, type AddProviderInput, type CustomModelLike, type DeleteProviderOptions, type ResolveDeps, type UpdateProviderConfigInput } from './config';
import { type LocalModelIdleConfig, type LocalModelLifecyclePublicSnapshot } from './localModelLifecycle';
import { type WebAccessConfig } from './webTools';
import type { AgentArchitectureMode, ArchitectureState, CapsuleMetricId, CooldownEntry, CustomArchitectureRule, HubFlashEvent, HubPublicSnapshot, HubRuntimeInfo, HubState, MainAgentPublicSnapshot, MainAgentState, PeerReviewPolicy, ProviderPriorityConfig, ProviderQuotaSnapshot, ProvidersConfigFile, SessionOverrideSettings, SessionSettingsPatch, SubagentDefaultPolicy, SubagentOverridePolicy, TaskSnapshot, ThinkingLevel, TiersConfigFile, VisibleProviderSummary, WorkbuddySourceId, WorkbuddySourceState } from './types';
import { type AutoLevelState } from './types';
import { type ContextCompactionConfig } from './contextCompactor';
import { type SubagentReport, type TaskPacket } from './contractV1';
import type { MainAgentCandidateView, MainAgentIdentity, MainAgentOperatingMode, MainAgentPermissions } from './types';
import type { EvaluateMainAgentPermissionInput, EvaluateMainAgentPermissionResult, ListMainAgentCandidatesInput, MainAgentCompactReturn, MainAgentHandoffPackage, MainAgentTakeoverInput, MainAgentTakeoverRequest, MainAgentTakeoverResult } from './mainAgent';
export declare const MAIN_AGENT_STATE_VERSION: 1;
export declare const DEFAULT_MAIN_AGENT_MAX_RETURN_TOKENS = 800;
export declare const MAIN_AGENT_MIN_RETURN_TOKENS = 64;
export declare const MAIN_AGENT_MAX_RETURN_TOKENS = 3200;
export declare function normalizeMainAgentMaxTokens(value: unknown, fallback?: number): number;
export declare function normalizeMainAgentOperatingMode(value: unknown): MainAgentOperatingMode | null;
export declare function normalizeMainAgentPath(value: unknown): string;
export declare function mainAgentOwnerKey(identity: Pick<MainAgentIdentity, 'providerId' | 'modelId'>): string;
export declare function createDefaultMainAgentPermissions(): MainAgentPermissions;
export declare function createDefaultMainAgentState(seed?: {
    modelId?: string;
    thinkingLevel?: ThinkingLevel;
    sessionId?: string;
    cwd?: string;
}): MainAgentState;
export declare function deriveDefaultMainAgentState(hubState: Pick<HubState, 'deepseek' | 'providerSettings' | 'workbuddySources'>): MainAgentState;
/** Normalize persisted MainAgent state; returns undefined when no state was persisted. */
export declare function normalizeMainAgentState(raw: unknown, fallback?: MainAgentState): MainAgentState | undefined;
export declare function collectMainAgentSelectedModels(hubState: Pick<HubState, 'providerSettings' | 'workbuddySources'>): Record<string, string>;
/** Every configured, non-DeepSeek subagent provider is a takeover candidate; availability is annotated. */
export declare function listMainAgentCandidates(input: ListMainAgentCandidatesInput): MainAgentCandidateView[];
export declare function buildMainAgentView(input: {
    state: HubState;
    providers: VisibleProviderSummary[];
    env?: NodeJS.ProcessEnv;
    now?: number;
}): MainAgentPublicSnapshot;
/**
 * Re-evaluate permissions during handoff. Never escalates permissions; bypassPermissions
 * must be explicitly re-authorized and is otherwise downgraded to acceptEdits.
 */
export declare function evaluateMainAgentPermissions(input: EvaluateMainAgentPermissionInput): EvaluateMainAgentPermissionResult;
/** Flexible parser for HTTP/IPC takeover payloads (nested target/sessionSnapshot or flat aliases). */
export declare function parseMainAgentTakeoverRequest(raw: unknown): MainAgentTakeoverRequest;
/**
 * Promote any available subagent to unified MainAgent role with lossless continuity:
 * task IDs/packet IDs, session snapshot, non-escalated permissions, and write-domain
 * lock ownership transfer. Solo/DeepSeek guards are re-evaluated on every handoff.
 */
export declare function planMainAgentTakeover(input: MainAgentTakeoverInput): MainAgentTakeoverResult;
/** Re-assert Solo/DeepSeek dispatch guards with MainAgent write-domain context. */
export declare function assertMainAgentPacketDispatchAllowed(packet: TaskPacket, ctx?: {
    env?: NodeJS.ProcessEnv;
    dirs?: string[];
    lockedTarget?: string | null;
    mainModel?: string;
    architectureMode?: AgentArchitectureMode | string | null;
    architectureState?: ArchitectureState | null;
    soloMode?: boolean;
    mainAgentState?: MainAgentState;
}): void;
/** Build the bounded, sanitized packet-only return handed back to the Main Agent. */
export declare function buildMainAgentCompactReturn(input: {
    report: SubagentReport;
    acceptance?: {
        accepted: boolean;
        reasons: string[];
    };
    maxTokens?: number;
    rawText?: string;
    decisions?: string[];
    blind?: boolean;
}): MainAgentCompactReturn;
/** Contract UI v3.4 §2.3 — maximum pinned favorite providers (excluding Hub keystone). */
export declare const MAX_PINNED_SLOTS = 8;
export interface HubStateStoreOptions {
    dataDir: string;
    now?: () => number;
    loadCustomModels?: () => CustomModelLike[];
    env?: NodeJS.ProcessEnv;
    cliReady?: boolean;
    /** Profile-aware CLI capability projection (Trae/Qoder binary readiness). */
    resolveAccountCliEnv?: ResolveDeps['resolveAccountCliEnv'];
    resolveCliBinary?: ResolveDeps['resolveCliBinary'];
    watch?: boolean;
    /** Contract UI v3.6 §1 — optional runtime compaction overrides. */
    compaction?: Partial<ContextCompactionConfig>;
}
/** Read per-source WorkBuddy state (legacy aliases and omitted ids resolve to CN). */
export declare function getWorkbuddySourceState(state: HubState, sourceId?: WorkbuddySourceId | string | null): WorkbuddySourceState;
/** Result of a provider-state cleanup, surfaced for UI hints (Contract v1 §2.4). */
export interface ProviderStateCleanupResult {
    /** Subagent override keys whose provider target was cleared (reset to inherit). */
    clearedOverrides: string[];
    /** True when an explicit routing lock on the deleted provider was unlocked. */
    unlockedRouting: boolean;
    /** True when the active WorkBuddy source pointed at the deleted id and was reset. */
    switchedWorkbuddyActiveSource: boolean;
}
/**
 * Remove every reference to `providerId` from a HubState in place (Contract v1 §2.4).
 * Pure state mutation only — no config/IO — so it is safe inside `HubStateStore.commit`.
 * WorkBuddy virtual sources / `deepseek` are built-in and never reference a deletable
 * provider id, so they are intentionally left intact.
 */
export declare function cleanupProviderState(state: HubState, providerId: string): ProviderStateCleanupResult;
export declare class HubStateStore {
    private readonly hubDir;
    private readonly statePath;
    private readonly now;
    private readonly loadCustomModels?;
    private readonly env?;
    private readonly resolveAccountCliEnv?;
    private readonly resolveCliBinary?;
    private cliReady;
    private state;
    private configs;
    private compaction;
    private readonly compactionOverride?;
    private visible;
    private fingerprint;
    private revision;
    private stateListeners;
    private schemaListeners;
    private flashListeners;
    private localModelStatusProvider?;
    private watcher;
    private persistTimer;
    private persistDirty;
    private disposed;
    private lastActiveSessionId;
    constructor(options: HubStateStoreOptions);
    private loadState;
    private persist;
    /** Coalesce bursty per-line task log writes into a single atomic disk flush. */
    private schedulePersist;
    private flushPendingPersist;
    private computeVisible;
    private commit;
    /** Emit state + schema-dirty notifications synchronously to all listeners. */
    private flush;
    getState(): HubState;
    /** REQ-029 — list non-expired session override entries (newest first). */
    listSessionSettings(nowMs?: number): Array<{
        sessionId: string;
        settings: SessionOverrideSettings;
    }>;
    getSessionSettings(sessionIdInput?: string | null, nowMs?: number): SessionOverrideSettings | undefined;
    /** REQ-029 — effective state for a session (global values remain fallback). */
    getEffectiveState(sessionIdInput?: string | null): HubState;
    /** REQ-029 — update per-session architecture and/or routing overrides. */
    setSessionSettings(sessionIdInput: string, patch: SessionSettingsPatch): HubState;
    /** Record the Auto level of one conversation without touching its other overrides. */
    setSessionAutoLevel(sessionIdInput: string, next: Omit<AutoLevelState, 'at'>): HubState;
    /** REQ-029 — drop one session's overrides so it falls back to global defaults. */
    getProviderGroups(): NonNullable<HubState['providerGroups']>;
    setProviderGroups(groups: NonNullable<HubState['providerGroups']>): HubState;
    clearSessionSettings(sessionIdInput: string): HubState;
    /**
     * REQ-010 — set or clear ONLY one session's architecture override.
     * Preserves routing/disabledProviders/providerPriority overrides and never touches global state.
     */
    setSessionArchitectureOverride(sessionIdInput: string, architectureInput?: ArchitectureState | null): HubState;
    getConfigs(): {
        providers: ProvidersConfigFile;
        tiers: TiersConfigFile;
        compaction: ContextCompactionConfig;
    };
    getCompactionConfig(): ContextCompactionConfig;
    setCompactionConfig(patch: Partial<ContextCompactionConfig>): ContextCompactionConfig;
    getVisibleProviders(): VisibleProviderSummary[];
    /** Contract UI v3.6 §2 — refresh CLI readiness after login/re-probe. */
    setCliReady(ready: boolean): boolean;
    private buildWorkbuddySourceSnapshot;
    getPublicSnapshot(deepseekStats?: unknown): HubPublicSnapshot;
    setRouting(patch: Partial<Omit<HubState['routing'], 'lockedTarget'>> & {
        lockedTarget?: string | null;
    }): HubState;
    /** Single source of truth for explicit lock/unlock: null/""/"auto" unlock and clear stale targets. */
    setLockedTarget(rawTarget: string | null | undefined): HubState;
    getWorkbuddyActiveSource(): WorkbuddySourceId;
    getWorkbuddySourceState(sourceId?: WorkbuddySourceId | string | null): WorkbuddySourceState;
    setWorkbuddyActiveSource(sourceId: string): HubState;
    setWorkbuddyConfig(patch: Partial<WorkbuddySourceState> & {
        sourceId?: string;
        providerId?: string;
        source?: string;
    }, sourceIdOrOptions?: string | {
        sourceId?: string;
        providerId?: string;
        source?: string;
        edition?: string;
        setActive?: boolean;
    }): HubState;
    setProviderSetting(providerId: string, patch: {
        selectedModel?: string;
        thinkingLevel?: ThinkingLevel;
        enabledFreeModels?: string[];
    }): HubState;
    setPinnedSlots(slots: string[]): HubState;
    setCapsuleMetric(metric: CapsuleMetricId | string): HubState;
    getLocalModelLifecycleConfig(): LocalModelIdleConfig;
    setLocalModelLifecycleConfig(patch: Partial<LocalModelIdleConfig> | Record<string, unknown>): HubState;
    getWebAccessConfig(): WebAccessConfig;
    setWebAccessConfig(patch: Partial<WebAccessConfig>): HubState;
    getAgentAutoTuneState(): AgentAutoTuneState;
    /** Local HUD-only mode setter (never exposed to Agent MCP/HTTP). */
    setAgentAutoTuneMode(mode: AgentAutoTuneMode): AgentAutoTuneState;
    private applyValidatedAutoTune;
    proposeOrApplyAutoTune(input: {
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
    reviewAutoTuneProposal(proposalId: string, action: 'apply' | 'reject'): {
        ok: boolean;
        error?: string;
        snapshotId?: string;
        summary?: string;
    };
    rollbackAutoTune(snapshotId?: string): {
        ok: boolean;
        error?: string;
        restoredSnapshotId?: string;
    };
    setLocalModelStatusProvider(provider: (() => LocalModelLifecyclePublicSnapshot | undefined) | undefined): void;
    /** REQ-022 — switch main-agent architecture; Solo remembers the previous non-solo mode for one-click restore. */
    setArchitectureMode(modeInput?: AgentArchitectureMode | string | null, opts?: {
        restorePrevious?: boolean;
        customRule?: Record<string, unknown>;
        strictRestrictions?: boolean;
    }): HubState;
    /** REQ-022 — update the persisted Custom architecture rule without changing mode. */
    setCustomArchitectureRule(patch: Record<string, unknown> | Partial<CustomArchitectureRule>): HubState;
    /** REQ-023 — bounded peer-review policy switch (placeholder wired in Batch 1). */
    setPeerReviewPolicy(patch: Partial<PeerReviewPolicy> | Record<string, unknown>): HubState;
    /** REQ-015 MVP2+ — normalized MainAgent state (derived lazily when not yet persisted). */
    getMainAgentState(): MainAgentState;
    /** REQ-015 MVP2+ — public MainAgent view + takeover candidates + guard telemetry. */
    getMainAgentView(): MainAgentPublicSnapshot;
    /** REQ-015 MVP2+ — switch operating mode (direct | packet_only) and clamp return-token cap. */
    setMainAgentOperatingMode(modeInput: unknown, opts?: {
        maxReturnTokens?: number;
    }): {
        state: HubState;
        mainAgent: MainAgentPublicSnapshot;
    };
    /** REQ-015 MVP2+ — lossless promote/switch takeover with Solo/DeepSeek guards re-checked. */
    takeoverMainAgent(payload: unknown, opts?: {
        env?: NodeJS.ProcessEnv;
    }): {
        state: HubState;
        action: 'promote' | 'switch';
        handoff: MainAgentHandoffPackage;
        mainAgent: MainAgentPublicSnapshot;
    };
    /** Atomically update a provider's credential/endpoint, reload configs, and return the public snapshot. */
    updateProviderConfig(providerId: string, patch: UpdateProviderConfigInput): HubPublicSnapshot;
    /** Record a classified provider failure into the auto-recovering availability ledger. */
    recordProviderFailure(providerId: string, error: unknown, opts?: {
        fallbackKind?: string;
        retryAfterSec?: number;
        taskId?: string;
    }): import('./types').ProviderAvailabilityRecord | null;
    /** Mark a provider available again (called on task success, login recovery, or recheck). */
    markProviderAvailable(providerId: string): boolean;
    /** Acknowledge unavailable-provider HUD alerts (clears capsule badge + yellow banner, keeps provider detail notice). */
    acknowledgeProviderAlerts(providerIds?: string[]): {
        ok: true;
        acknowledged: number;
    };
    /** Re-evaluate a provider's local login/credit preflight and restore it if clear. */
    recheckProviderAvailability(providerId: string): {
        ok: true;
        providerId: string;
        available: boolean;
        record: import('./types').ProviderAvailabilityRecord | null;
    };
    /** Atomically append a new custom provider, reload configs, and return the public snapshot. */
    addProvider(input: AddProviderInput): HubPublicSnapshot;
    /**
     * Phase 2B — hard-delete a user-created provider and purge all of its references
     * from HubState. Built-in / custom_models / not-found ids are rejected with the
     * coded errors raised by `deleteProviderFromConfigFile` before any state mutation.
     */
    deleteProvider(providerId: string, opts?: DeleteProviderOptions): HubPublicSnapshot;
    /** Enable or disable a provider (globally or scoped to a single session per REQ-039). */
    setProviderDisabled(providerId: string, disabled: boolean, sessionIdInput?: string | null): HubState;
    /** REQ-055 — replace the user-defined low-privacy provider group (global list of provider IDs). */
    setLowPrivacyProviders(providerIds: unknown): HubState;
    /**
     * REQ-055 — one-click disable/enable all low-privacy providers for one session only.
     * Never touches global disabledProviders or other sessions; effective resolution unions
     * the session's disabled list with global lowPrivacyProviders while the flag is true.
     */
    setLowPrivacyDisabled(disabled: boolean, sessionIdInput: string): HubState;
    /** REQ-059 — Read per-session Swarm settings (defaults: enabled=false, exclusiveWrite=true, allowWorkerSpawn=false). */
    getSessionSwarmSettings(sessionIdInput?: string | null): {
        enabled: boolean;
        exclusiveWrite: boolean;
        allowWorkerSpawn: boolean;
    };
    /** REQ-059 — Update per-session Swarm toggle / policy switches (HUD / IPC only). */
    setSessionSwarmSettings(sessionIdInput: string | null | undefined, patch: {
        enabled?: boolean;
        exclusiveWrite?: boolean;
        allowWorkerSpawn?: boolean;
    }): HubState;
    /** REQ-059 — Return the most recently touched Swarm session id (in-memory). */
    getLastActiveSessionId(): string | null;
    /** REQ-059 — Return all session ids that currently have Swarm enabled. */
    getSwarmEnabledSessions(): string[];
    /** Update the user-defined subagent provider priority order and enabled flag (global or per-session REQ-039). */
    setProviderPriority(patch: Partial<ProviderPriorityConfig>, sessionIdInput?: string | null): HubState;
    /** Set or clear a per-subagent model override policy. */
    setSubagentOverride(subagentKey: string, policy: SubagentOverridePolicy | null): HubState;
    /** Set or clear a per-subagent default routing strategy. */
    setSubagentDefault(subagentKey: string, policy: SubagentDefaultPolicy | null): HubState;
    setCooldown(nodeKey: string, entry: CooldownEntry): HubState;
    /** REQ-056 — clear all active cooldowns for a provider / IDE worker node keys. */
    clearCooldownsForProvider(providerId: string): boolean;
    clearExpiredCooldowns(): boolean;
    isCoolingDown(nodeKey: string): boolean;
    updateQuota(snapshot: ProviderQuotaSnapshot): HubState;
    /** Contract UI v3.6 §2 — atomically sync live DeepSeek balance into state + quotas. */
    syncDeepseekBalance(balanceCny: number | null, patch?: Partial<ProviderQuotaSnapshot>): HubState;
    upsertTask(task: TaskSnapshot): HubState;
    findTask(taskId: string): TaskSnapshot | undefined;
    appendTaskLog(taskId: string, line: string): void;
    emitFlash(event: Omit<HubFlashEvent, 'timestamp'>): HubFlashEvent;
    /** Reload config files from disk into memory without emitting events. */
    private refreshConfigs;
    reloadConfigs(): void;
    onStateChange(fn: (snapshot: HubPublicSnapshot) => void): () => void;
    onSchemaDirty(fn: (reason: string, snapshot: HubPublicSnapshot) => void): () => void;
    onFlash(fn: (event: HubFlashEvent) => void): () => void;
    dispose(): void;
}
/** Read runtime.json safely (returns null if missing, symlink, or invalid). */
export declare function readRuntimeFile(hubDir: string): HubRuntimeInfo | null;
/** Atomically write runtime.json (mode 0o600). Rejects symlinked targets. */
export declare function writeRuntimeFile(hubDir: string, info: HubRuntimeInfo): string;
/** Remove runtime.json only when it belongs to `instance` (or when no instance is given). */
export declare function removeRuntimeFile(hubDir: string, instance?: string): void;
export { createDefaultProvidersConfig, createDefaultTiersConfig };
export { isProviderDisabled } from './types';
//# sourceMappingURL=stateStore.d.ts.map