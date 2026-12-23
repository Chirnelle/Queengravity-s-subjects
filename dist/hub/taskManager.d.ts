import { runQoderTraeCliTask } from './drivers/qoderTraeCli';
import { runCliSubagentTask, type ResolvedCliBinary } from './drivers/cliSubagent';
import { type ResolveDeps } from './config';
import { type WorkbuddySourceId } from './types';
import type { QuotaManager } from './quota';
import type { WorkbuddyModelsManager } from './workbuddyModels';
import type { HubStateStore } from './stateStore';
import { type HubAnalyticsStore } from './analytics';
import type { SubagentTelemetry } from './telemetry';
import type { TaskDetailView, TaskSnapshot, ThinkingLevel } from './types';
import { WorkspaceLock, WorkbuddyProfileLock, type BusyChannelInfo } from './workspaceLock';
import type { ProviderAccountStore } from './providers/accounts';
import { type ContextCompactionConfig, type ContextMessage, type SemanticSummarizer } from './contextCompactor';
export interface DeepseekUsageEvent {
    model: string;
    inputTokens: number;
    outputTokens: number;
    cacheHitTokens?: number;
    cacheMissTokens?: number;
    reasoningTokens?: number;
}
export interface LocalModelActivityEvent {
    phase: 'start' | 'end';
    key: string;
    providerId: string;
    modelId?: string;
    endpoint?: string;
}
export interface TaskManagerOptions {
    store: HubStateStore;
    quota: QuotaManager;
    workbuddyModels?: WorkbuddyModelsManager;
    workbuddyModelsBySource?: Partial<Record<WorkbuddySourceId, WorkbuddyModelsManager>>;
    hubDir?: string;
    lock?: WorkspaceLock;
    profileLock?: WorkbuddyProfileLock;
    providerAccounts?: ProviderAccountStore;
    resolveDeps?: ResolveDeps;
    cliReady?: boolean;
    cliBinary?: ResolvedCliBinary;
    runCliTask?: typeof runCliSubagentTask;
    runQoderTraeTask?: typeof runQoderTraeCliTask;
    fetch?: typeof fetch;
    now?: () => number;
    telemetry?: SubagentTelemetry;
    analytics?: HubAnalyticsStore;
    onDeepseekUsage?: (usage: DeepseekUsageEvent) => void;
    /** REQ-011 — notify the Hub when a local-model API request starts/ends. */
    onLocalModelActivity?: (event: LocalModelActivityEvent) => void;
    /** Contract UI v3.6 §1 — context compaction config overrides. */
    compaction?: Partial<ContextCompactionConfig>;
    summarize?: SemanticSummarizer;
}
export interface OffloadRequest {
    prompt: string;
    signal?: AbortSignal;
    context?: string;
    files?: string[];
    tier?: string;
    engine?: string;
    workbuddy_model?: string;
    session_id?: string;
    thinking_level?: ThinkingLevel;
    permission_mode?: string;
    cwd?: string;
    messages?: ContextMessage[];
    compaction?: Partial<ContextCompactionConfig>;
    /** Contract v1 / REQ-022 — effective max turns for CLI subagent execution. */
    maxTurns?: number;
    /** Internal: prompt already includes the Custom architecture prompt suffix. */
    architecturePromptApplied?: boolean;
}
export interface DelegateRequest {
    prompt: string;
    signal?: AbortSignal;
    context?: string;
    files?: string[];
    engine?: string;
    tier?: string;
    workbuddy_model?: string;
    session_id?: string;
    thinking_level?: ThinkingLevel;
    permission_mode?: string;
    cwd?: string;
    messages?: ContextMessage[];
    compaction?: Partial<ContextCompactionConfig>;
    /** Contract v1 / REQ-022 — effective max turns for CLI subagent execution. */
    maxTurns?: number;
    /** Internal: prompt already includes the Custom architecture prompt suffix. */
    architecturePromptApplied?: boolean;
}
export interface TaskResult {
    taskId: string;
    text: string;
    metaLine: string;
    provider: string;
    model: string;
    spent: string;
    tokens: {
        input: number;
        output: number;
        cached?: number;
        reasoning?: number;
    };
    sessionId: string;
    /** Set when an explicit HUD lock overrides an exhausted free-quota stoploss. */
    warning?: string;
    /** Contract UI v3.6 §1 — context compaction observability. */
    compactionCount?: number;
    savedTokensEst?: number;
    thinking?: string;
}
export interface TaskSendMessageResult {
    ok: boolean;
    httpStatus: number;
    taskId: string;
    code?: string;
    error?: string;
    accepted?: boolean;
    task?: TaskSnapshot;
    canMessage?: boolean;
    messageUnsupportedReason?: string;
}
export declare class TaskManagerError extends Error {
    readonly code: string;
    readonly status?: number;
    readonly details?: Record<string, unknown>;
    constructor(code: string, message: string, options?: {
        status?: number;
        details?: Record<string, unknown>;
    });
}
export declare class TaskManager {
    private readonly store;
    private readonly quota;
    private readonly workbuddyModels?;
    private readonly workbuddyModelsBySource?;
    private readonly hubDir?;
    private readonly lock;
    private readonly profileLock;
    private readonly providerAccounts?;
    private readonly resolveDeps;
    private cliReady;
    private cliBinary?;
    private readonly runCliTask;
    private readonly runQoderTraeTask;
    private readonly fetchImpl?;
    private readonly now;
    private readonly telemetry?;
    private readonly analytics?;
    private readonly onDeepseekUsage?;
    private readonly onLocalModelActivity?;
    private readonly compaction?;
    private readonly summarize?;
    private readonly controllers;
    constructor(options: TaskManagerOptions);
    /** Contract UI v3.6 §2 — update CLI readiness after a fresh login/re-probe. */
    setCliReady(ready: boolean): void;
    /** Contract UI v3.6 §2 — update the resolved CLI binary after a fresh re-probe. */
    setCliBinary(binary: ResolvedCliBinary | undefined): void;
    /** REQ-028: Read-only snapshot of busy non-concurrent CLI channels (zero secrets). */
    getBusyChannels(nowMs?: number): BusyChannelInfo[];
    /**
     * REQ-028: Pick the first idle isolated CLI account slot for a Qoder/Trae provider.
     * Distinct accounts with isolated `--config-dir` / `TRAE_HOME` can safely run in parallel;
     * two sessions targeting the same account profile are serialized/avoided.
     */
    private acquireIdleCliAccountSlot;
    private getEffectiveCompaction;
    private createTask;
    private patchTask;
    private log;
    /**
     * Contract P0 v1 §R2.3 — persist the failing source's auth state. The store
     * commit derives `loggedIn:false` and notifies state listeners (hub broadcast).
     */
    private recordWorkbuddyAuthFailure;
    /** Synchronously mark a task aborted in the store (before aborting its controller). */
    private markAborted;
    private isCliTarget;
    private getWorkbuddyDriver;
    private getWorkbuddyModelsManager;
    private getWorkbuddyRoutingModels;
    private resolveSourceIdForProvider;
    private findDecisionProvider;
    private resolveResetTimezone;
    private run;
    runOffload(request: OffloadRequest): Promise<TaskResult>;
    runDelegate(request: DelegateRequest): Promise<TaskResult>;
    private resolveResumeTarget;
    getTaskDetail(taskId: string): TaskDetailView | undefined;
    sendTaskMessage(taskId: string, rawMessage: string, options?: {
        wait?: boolean;
    }): Promise<TaskSendMessageResult>;
    abortTask(taskId: string): {
        ok: boolean;
        taskId: string;
        status: string;
    };
    abortAll(): void;
}
//# sourceMappingURL=taskManager.d.ts.map