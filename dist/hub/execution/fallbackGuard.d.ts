import { type ResolvedCliBinary, type runCliSubagentTask } from '../drivers/cliSubagent';
import { type runQoderTraeCliTask } from '../drivers/qoderTraeCli';
import type { LocalToolSwarmBridge, LocalToolWebBridge } from '../drivers/apiAgentTools';
import type { TraeWorkerManager } from '../ide/traeWorkerManager';
import { type Candidate } from '../fallbackRouter';
import { type WorkbuddyRoutingModelsInput } from '../costRouter';
import { type HubState, type HubToolName, type ProviderConfig, type ProviderModelSpec, type TaskChangedFileView, type TaskDetailView, type TaskFailedAttempt, type TaskSnapshot, type WorkbuddyAuthInfo, type WorkbuddySourceId } from '../types';
import type { HubStateStore } from '../stateStore';
import type { QuotaManager } from '../quota';
import type { WorkbuddyProfileLock } from '../workspaceLock';
import type { ProviderAccountStore } from '../providers/accounts';
import type { ResolveDeps } from '../config';
import type { ContextCompactionConfig, ContextMessage, SemanticSummarizer } from '../contextCompactor';
import type { SubagentTelemetry } from '../telemetry';
import type { HubAnalyticsStore } from '../analytics';
import type { WorkbuddyModelsManager } from '../workbuddyModels';
import type { TaskResult, TaskSendMessageResult } from '../taskManager';
export declare class TaskManagerError extends Error {
    readonly code: string;
    readonly status?: number;
    readonly details?: Record<string, unknown>;
    constructor(code: string, message: string, options?: {
        status?: number;
        details?: Record<string, unknown>;
    });
}
export declare const CLI_NOT_CONFIGURED = "CLI_NOT_CONFIGURED: WorkBuddy CLI is not available. Install the `workbuddy` CLI or pick an API provider.";
export declare function iso(ms: number): string;
export interface AllowedPathFingerprint {
    exists: boolean;
    size: number;
    sha256: string;
    /**
     * In-memory copy of the baseline content for regular files <= 2 MiB, so a
     * dirty write can be rolled back before falling back to the next candidate.
     */
    contentSnapshot?: Buffer;
}
export interface FingerprintOptions {
    /** Keep a `contentSnapshot` for restorable regular files (baseline capture). */
    captureContent?: boolean;
}
export declare function fingerprintAllowedPath(cwd: string, rawPath: string, options?: FingerprintOptions): AllowedPathFingerprint;
export declare function captureAllowedPathsBaseline(cwd: string, allowedPaths: readonly string[]): Map<string, AllowedPathFingerprint>;
export declare function computeDirtyPathDiff(cwd: string, allowedPaths: readonly string[], baseline: Map<string, AllowedPathFingerprint>): {
    actualChangedPaths: string[];
    actualDiffHash: string;
};
export interface DirtyRollbackOutcome {
    /** True only when every dirty path was restored and re-verified against the baseline. */
    ok: boolean;
    /** Paths written back to (or deleted for) their baseline state, in diff order. */
    rolledBackPaths: string[];
    /** Paths that could not be restored (missing/oversize snapshot, write failure, hash mismatch). */
    unrestorablePaths: string[];
    reason?: 'snapshot_unavailable' | 'write_failed' | 'sha256_mismatch';
}
/**
 * Restore every dirty allowed path to its pre-attempt baseline.
 *
 * - Baseline files with a `contentSnapshot` are rewritten atomically.
 * - Paths that did not exist before the attempt (created by the failed candidate) are deleted.
 * - Nothing is touched unless *all* dirty paths are restorable, so a failed rollback never
 *   leaves a mixed half-restored workspace (the caller keeps the 409 protection instead).
 * - After writing, each path is re-fingerprinted and compared with the baseline SHA-256.
 */
export declare function tryRollbackDirtyAllowedPaths(cwd: string, allowedPaths: readonly string[], baseline: Map<string, AllowedPathFingerprint>): DirtyRollbackOutcome;
export interface DirtyTargetEntry {
    taskId: string;
    dirtyPaths: string[];
    at: number;
}
export interface DirtyWriteGuardParams {
    /** Only write tasks (`delegate_heavy_subagent` && !readOnly) are guarded. */
    isWriteTask: boolean;
    cwd?: string;
    allowedPaths: readonly string[];
    /** Snapshot captured immediately before the candidate attempt. */
    baseline?: Map<string, AllowedPathFingerprint>;
    inflightKey?: string;
    taskId: string;
    nodeKey: string;
    dirtyTargets: Map<string, DirtyTargetEntry>;
    /**
     * Opt-in safe failover: try to restore the dirty paths to their baseline first.
     * Defaults to `false` so existing callers keep the hard 409 abort semantics.
     */
    autoRollback?: boolean;
    log: (line: string) => void;
    now: () => number;
}
/** Capture the pre-attempt target-file snapshot for a candidate attempt. */
export declare function captureCandidateBaseline(isWriteTask: boolean, cwd: string | undefined, allowedPaths: readonly string[]): Map<string, AllowedPathFingerprint> | undefined;
export interface DirtyWriteGuardOutcome {
    /** Dirty paths restored to their baseline content; the caller may fail over seamlessly. */
    rolledBackPaths?: string[];
}
/**
 * Intercept fallback after a failed write candidate.
 *
 * - 0 changed files: returns silently so the caller can cool down and fall back.
 * - `autoRollback` enabled and every dirty path restorable: restores the baseline
 *   (deleting files the candidate created) and returns `{ rolledBackPaths }` so the
 *   next candidate starts from a clean workspace — no `DIRTY_WRITE_ABORTED`.
 * - Otherwise throws `DIRTY_WRITE_ABORTED` (status 409) and locks `dirtyTargets`.
 */
export declare function guardDirtyWriteBeforeFallback(params: DirtyWriteGuardParams): DirtyWriteGuardOutcome | undefined;
export declare function pickThinking(source: unknown): string | undefined;
export declare function metaFooter(result: TaskResult): string;
export declare function formatSpent(provider: string, model: ProviderModelSpec, input: number, output: number): string;
export declare function errorStatus(error: unknown): number | undefined;
export declare function isFatalError(error: unknown): boolean;
export declare const DEFAULT_FALLBACK_ON: string[];
export declare const MAX_RELAY_CANDIDATES = 12;
export interface FallbackClassification {
    kind: string;
    retryAfterSec?: number;
}
export declare function classifyFallbackError(error: unknown): FallbackClassification;
export declare const UPSTREAM_ERROR_HINT = "Upstream provider error (not a Hub route error); do not retry immediately; check provider cooldown/model or switch provider.";
export declare function upstreamStatusOf(error: unknown, details: Record<string, unknown>): number | undefined;
export declare function isUpstreamProviderError(error: unknown, details: Record<string, unknown>, rawCode: unknown): boolean;
export interface TerminalTaskFailure {
    code: 'MAX_TURNS_EXCEEDED' | 'APPROVAL_REQUIRED';
    kind: 'max_turns' | 'permission_required';
    message: string;
}
export declare function classifyTerminalTaskError(error: unknown): TerminalTaskFailure | null;
export declare function canonicalFallbackToken(token: string): string;
export declare function shouldFallback(kind: string, fallbackOn: string[]): boolean;
export declare function defaultCooldownSec(kind: string): number;
export declare const FAILURE_STREAK_DECAY_MS: number;
export declare const MAX_FALLBACK_FAILURES_PER_TASK = 4;
export declare const MIN_FALLBACK_REMAINING_MS = 15000;
export declare function computeExponentialCooldownSec(kind: string, consecutiveFailures: number): number;
export declare const DISPATCH_GUARD_CODES: Set<string>;
export declare function collectAvailableProviders(params: {
    store: HubStateStore;
    cliReady: boolean;
    resolveSourceIdForProvider: (provider: ProviderConfig | undefined, providerId?: string) => WorkbuddySourceId | undefined;
}): string[];
export declare function dedupeAndInterleaveCandidates(selected: Candidate[], resolveSourceIdForProvider: (provider: ProviderConfig | undefined, providerId?: string) => WorkbuddySourceId | undefined): Candidate[];
export declare function applyFailureCooldown(params: {
    store: HubStateStore;
    failureStreaks: Map<string, {
        count: number;
        lastFailedAt: number;
    }>;
    now: () => number;
    taskId: string;
    getLastError: () => unknown;
    key: string;
    kind: string;
    overrideRetryAfterSec?: number;
    providerScopeId?: string;
}): {
    cooldownSec: number;
    consecutiveFailures: number;
    until: string;
};
export interface PinnedNoFailoverParams {
    store: HubStateStore;
    log: (taskId: string, line: string) => void;
    telemetry?: SubagentTelemetry;
    taskId: string;
    activityId: string;
    now: () => number;
    buildErrorDetails: (extra?: Record<string, unknown>) => Record<string, unknown>;
    error: unknown;
    nodeKey: string;
    kind: string;
    overrideRetryAfterSec?: number;
    overrideCode?: string;
    extraDetails?: Record<string, unknown>;
}
export declare function throwPinnedNoFailover(params: PinnedNoFailoverParams): never;
export interface PlanDecisionLike {
    rejectedCode?: string;
    reason?: string;
    hint?: string;
    target?: string;
    providerId?: string;
    modelId?: string;
}
export declare function throwPlanRejected(params: {
    decision: PlanDecisionLike;
    buildErrorDetails: (extra?: Record<string, unknown>) => Record<string, unknown>;
}): never;
export interface FinalizeRunFailureParams {
    error: unknown;
    store: HubStateStore;
    telemetry?: SubagentTelemetry;
    task: TaskSnapshot;
    patchTask: (taskId: string, patch: Partial<TaskSnapshot>) => void;
    log: (taskId: string, line: string) => void;
    now: () => number;
    aborted: boolean;
    watchdogReason?: 'DEADLINE_EXCEEDED' | 'STALL_TIMEOUT';
    effectiveDeadlineMs?: number;
    effectiveStallTimeoutMs?: number;
    allowedPathsBaseline?: Map<string, AllowedPathFingerprint>;
    trackedAllowedPaths: string[];
    requestCwd?: string;
    pathLockLease?: unknown;
    inflightKey?: string;
    dirtyTargets: Map<string, DirtyTargetEntry>;
    activityStarted: boolean;
    activityId: string;
    lastUsage?: {
        input: number;
        output: number;
        cached?: number;
        reasoning?: number;
    };
    chosenContextWindow?: number;
    lastFailedKey?: string;
    demiurgeMode: boolean;
    sessionKey: string;
    recordDemiurgeFailure: (sessionId: string) => void;
    recordDemiurgeMetric: (metric: 'stallAborts', delta?: number) => void;
    buildErrorDetails: (extra?: Record<string, unknown>) => Record<string, unknown>;
}
/** Map a run failure into its final TaskManagerError and persist task failure state. */
export declare function finalizeRunFailure(params: FinalizeRunFailureParams): never;
export interface RunRequest {
    prompt: string;
    context?: string;
    files?: string[];
    tier?: string;
    engine?: string;
    thinking_level?: import('../types').ThinkingLevel;
    permission_mode?: string;
    cwd?: string;
    workbuddy_model?: string;
    session_id?: string;
    routing_session_id?: string;
    messages?: ContextMessage[];
    compaction?: Partial<ContextCompactionConfig>;
    maxTurns?: number;
    architecturePromptApplied?: boolean;
    signal?: AbortSignal;
    resumeTaskId?: string;
    allowedPaths?: string[];
    deadlineMs?: number;
    stallTimeoutMs?: number;
    acknowledgeDirty?: boolean;
    pinnedProviderId?: string;
    disableInternalFailover?: boolean;
    swarm?: LocalToolSwarmBridge;
    excludeIdeProviders?: boolean;
    webAccess?: boolean;
    webMode?: 'fetch' | 'browser' | 'auth_browser';
    readOnly?: boolean;
    writeDomain?: string;
}
export interface CandidateLoopState {
    triedCandidates: string[];
    skippedReasons: string[];
    contextWindowFloor?: number;
    contextFailure?: {
        nodeKey: string;
        contextWindow: number;
    };
    lastError: unknown;
    failedProvidersInTask: Set<string>;
    fallbackFailuresInTask: number;
    /** Per-candidate failures recorded when the loop falls back to a next candidate. */
    failedAttempts?: TaskFailedAttempt[];
    lastFailedKey?: string;
    lastUsage?: {
        input: number;
        output: number;
        cached?: number;
        reasoning?: number;
    };
    lastThinking?: string;
    lastCostUsd?: number;
    lastCostCny?: number;
    lastCreditsSpent?: number;
    chosenProviderId?: string;
    chosenModelId?: string;
    chosenContextWindow?: number;
    /** Detailed execution telemetry captured from apiAgent/CLI for RouterMemoryMiddleware. */
    initialInputTokens?: number;
    peakContextTokens?: number;
    turnsUsed?: number;
    toolCallsCount?: number;
    toolErrorCount?: number;
    toolSchemaErrorCount?: number;
    emptySearchCount?: number;
    repeatedCallCount?: number;
    compactionCount?: number;
    toolTruncationCount?: number;
    modifiedFilesCount?: number;
}
export interface DecisionLike {
    modelId?: string;
    warning?: string;
    tier?: string;
    providerId?: string;
    target?: string;
    reason?: string;
}
export type CandidateAttemptOutcome = {
    type: 'result';
    result: TaskResult;
} | {
    type: 'continue';
};
export interface ExecutorSharedContext {
    store: HubStateStore;
    quota: QuotaManager;
    profileLock: WorkbuddyProfileLock;
    hubDir?: string;
    cliReady: boolean;
    cliBinary?: ResolvedCliBinary;
    runCliTask: typeof runCliSubagentTask;
    runQoderTraeTask: typeof runQoderTraeCliTask;
    traeWorker?: TraeWorkerManager;
    providerAccounts?: ProviderAccountStore;
    resolveDeps: ResolveDeps;
    fetchImpl?: typeof fetch;
    summarize?: SemanticSummarizer;
    compaction?: Partial<ContextCompactionConfig>;
    telemetry?: SubagentTelemetry;
    now: () => number;
    workbuddyModels?: WorkbuddyModelsManager;
    workbuddyModelsBySource?: Partial<Record<WorkbuddySourceId, WorkbuddyModelsManager>>;
    failureStreaks: Map<string, {
        count: number;
        lastFailedAt: number;
    }>;
    dirtyTargets: Map<string, DirtyTargetEntry>;
    getEffectiveCompaction: (override?: Partial<ContextCompactionConfig>) => ContextCompactionConfig;
    log: (taskId: string, line: string) => void;
    patchTask: (taskId: string, patch: Partial<TaskSnapshot>) => void;
    recordWorkbuddyAuthFailure: (sourceId: WorkbuddySourceId, auth: WorkbuddyAuthInfo) => void;
    onLocalModelActivity?: (event: {
        phase: 'start' | 'end';
        key: string;
        providerId: string;
        modelId?: string;
        endpoint?: string;
    }) => void;
    resolveSourceIdForProvider: (provider: ProviderConfig | undefined, providerId?: string) => WorkbuddySourceId | undefined;
    tool: HubToolName;
    task: TaskSnapshot;
    request: RunRequest;
    effectivePrompt: string;
    context?: string;
    effectiveMaxTurns?: number;
    maxToolOutputChars?: number;
    timeoutMs?: number;
    fallbackOn: string[];
    pinnedMode: boolean;
    noInternalFailover: boolean;
    explicitSingleTarget: boolean;
    explicitLock: boolean;
    cliSingleLock: boolean;
    controller: AbortController;
    decision: DecisionLike;
    activityId: string;
    beginTelemetry: (providerId: string, modelId: string) => void;
    touchProgress: () => void;
    candidateWindow: (candidate: Candidate) => number;
    buildErrorDetails: (extra?: Record<string, unknown>) => Record<string, unknown>;
    contextTooLargeError: (failure: {
        nodeKey: string;
        contextWindow: number;
    }) => TaskManagerError;
    throwPinnedNoFailover: (error: unknown, nodeKey: string, kind: string, overrideRetryAfterSec?: number, overrideCode?: string, extraDetails?: Record<string, unknown>) => never;
    recordFailureCooldown: (key: string, kind: string, overrideRetryAfterSec?: number, providerScopeId?: string) => {
        cooldownSec: number;
        consecutiveFailures: number;
        until: string;
    };
    loop: CandidateLoopState;
    isWriteTask: boolean;
    inflightKey?: string;
    allowedPaths: string[];
    webBridge?: LocalToolWebBridge;
}
export interface CandidateExecutionContext extends ExecutorSharedContext {
    candidates: Candidate[];
    candidate: Candidate;
    index: number;
    freshProvider: ProviderConfig;
    freshState: HubState;
    nodeKey: string;
    effectiveSourceId?: WorkbuddySourceId;
}
export interface CandidateLoopDeps {
    shared: ExecutorSharedContext;
    candidates: Candidate[];
    target: string;
    effectiveDeadlineMs?: number;
    initialNow: number;
    findDecisionProvider: (providers: readonly ProviderConfig[], providerId: string) => ProviderConfig | undefined;
    getRoutingModels: (nowMs: number) => WorkbuddyRoutingModelsInput | undefined;
    getDriver: (sourceId: WorkbuddySourceId) => unknown;
    runWorkbuddyCli: (ctx: CandidateExecutionContext) => Promise<CandidateAttemptOutcome>;
    runQoderTrae: (ctx: CandidateExecutionContext) => Promise<CandidateAttemptOutcome>;
    runIde: (ctx: CandidateExecutionContext) => Promise<CandidateAttemptOutcome>;
    runApi: (ctx: CandidateExecutionContext) => Promise<CandidateAttemptOutcome>;
}
/**
 * Shared candidate loop: pre-filters candidates, dispatches each attempt to the
 * matching driver executor, and handles exhaustion/context failures. Each driver
 * executor owns its own error/fallback/dirty-guard logic.
 */
export declare function executeCandidateLoop(deps: CandidateLoopDeps): Promise<TaskResult>;
export interface FinalizeRunSuccessParams {
    result: TaskResult;
    store: HubStateStore;
    telemetry?: SubagentTelemetry;
    analytics?: HubAnalyticsStore;
    onDeepseekUsage?: (usage: {
        model: string;
        inputTokens: number;
        outputTokens: number;
        cacheHitTokens?: number;
        cacheMissTokens?: number;
        reasoningTokens?: number;
    }) => void;
    failureStreaks: Map<string, {
        count: number;
        lastFailedAt: number;
    }>;
    patchTask: (taskId: string, patch: Partial<TaskSnapshot>) => void;
    now: () => number;
    task: TaskSnapshot;
    loop: CandidateLoopState;
    activityId: string;
}
export declare function finalizeRunSuccess(params: FinalizeRunSuccessParams): void;
export declare function resolveResumeTargetForTask(store: HubStateStore, task: TaskSnapshot): {
    ok: true;
    sessionId: string;
} | {
    ok: false;
    reason: string;
};
/**
 * Bounded per-file change summary for a task's git worktree.
 *
 * Best-effort only: returns an already-populated `task.changedFiles`, or `[]`
 * whenever the task is not a cwd-scoped `delegate_heavy_subagent` run or git
 * cannot be invoked. Numeric stats come from `git diff --numstat` (narrowed to
 * the report's `changedPaths` when the worker reported any), and each file gets
 * a capped diff snippet while a shared character budget lasts.
 */
export declare function collectTaskChangedFiles(task: TaskSnapshot): TaskChangedFileView[];
export declare function buildTaskDetailView(params: {
    store: HubStateStore;
    taskId: string;
    now: () => number;
    isActive: (taskId: string) => boolean;
}): TaskDetailView | undefined;
export declare function sendTaskMessageImpl(params: {
    store: HubStateStore;
    taskId: string;
    rawMessage: string;
    options?: {
        wait?: boolean;
    };
    now: () => number;
    isActive: (taskId: string) => boolean;
    patchTask: (taskId: string, patch: Partial<TaskSnapshot>) => void;
    runTask: (tool: HubToolName, request: RunRequest) => Promise<TaskResult>;
    getDetail: (taskId: string) => TaskDetailView | undefined;
}): Promise<TaskSendMessageResult>;
export declare function resolveSourceIdForProvider(provider: ProviderConfig | undefined, providerId?: string): WorkbuddySourceId | undefined;
export declare function findDecisionProvider(providers: readonly ProviderConfig[], providerId: string): ProviderConfig | undefined;
/**
 * Managed CLI accounts (Qoder/Trae) live in ProviderAccountStore, which the state
 * store may not know about yet. Treat providers with configured accounts as visible
 * when the CLI bridge is ready so explicit locks and account-isolated concurrency
 * can route to them.
 */
export declare function augmentVisibleProviderIdsWithManagedCliAccounts(params: {
    visibleProviderIds: Set<string>;
    providers: readonly ProviderConfig[];
    providerAccounts?: ProviderAccountStore;
    cliReady: boolean;
}): Set<string>;
/**
 * Multi-account Qoder/Trae providers isolate concurrent sessions per CLI account
 * (enforced by acquireIdleCliAccountSlot). Do not let a running task on one account
 * make the whole provider look busy to the routing plan.
 */
export declare function buildMultiAccountCliPlanState(initialState: HubState, providers: readonly ProviderConfig[], providerAccounts?: ProviderAccountStore): HubState;
//# sourceMappingURL=fallbackGuard.d.ts.map