import { runQoderTraeCliTask } from './drivers/qoderTraeCli';
import { runCliSubagentTask, type ResolvedCliBinary } from './drivers/cliSubagent';
import type { TraeWorkerManager } from './ide/traeWorkerManager';
import { type ResolveDeps } from './config';
import { type CdpBrowserManager } from './browser/cdpBrowser';
import { type AuthBrowserManager } from './browser/authBrowserManager';
import { type WorkbuddySourceId } from './types';
import type { QuotaManager } from './quota';
import type { WorkbuddyModelsManager } from './workbuddyModels';
import type { HubStateStore } from './stateStore';
import { type HubAnalyticsStore } from './analytics';
import type { SubagentTelemetry } from './telemetry';
import type { TaskDetailView, TaskSnapshot, ThinkingLevel } from './types';
import { WorkspaceLock, WorkbuddyProfileLock, PathWriteLock, type BusyChannelInfo } from './workspaceLock';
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
    /** REQ-056 — TRAE desktop IDE worker (CDP dispatch + local MCP callback). */
    traeWorker?: TraeWorkerManager;
    /** Shared CDP browser manager for interactive browser tools in web-enabled subagents. */
    cdpBrowser?: CdpBrowserManager;
    /** Authenticated browser manager used when webMode === 'auth_browser'. */
    authBrowser?: AuthBrowserManager;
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
    pathLock?: PathWriteLock;
    demiurgeScheduler?: DemiurgeAdmissionTracker;
    maxConcurrentTasks?: number;
    maxConcurrentPerSession?: number;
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
    allowedPaths?: string[];
    deadlineMs?: number;
    stallTimeoutMs?: number;
    routing_session_id?: string;
    acknowledgeDirty?: boolean;
    /** REQ-054 — internal: pin this dispatch to a single provider/source. */
    pinnedProviderId?: string;
    /** REQ-054 — internal: prevent cross-provider failover inside TaskManager. */
    disableInternalFailover?: boolean;
    /** REQ-059 — internal: Swarm board bridge injected into API/CLI workers. */
    swarm?: import('./drivers/apiAgentTools').LocalToolSwarmBridge;
    /** REQ-059 — internal: exclude IDE-type providers from candidate routing. */
    excludeIdeProviders?: boolean;
    /** Enable L1 web search/fetch tools for API-agent workers. */
    webAccess?: boolean;
    webMode?: 'fetch' | 'browser' | 'auth_browser';
    readOnly?: boolean;
    writeDomain?: string;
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
    allowedPaths?: string[];
    deadlineMs?: number;
    stallTimeoutMs?: number;
    routing_session_id?: string;
    acknowledgeDirty?: boolean;
    /** REQ-054 — internal: pin this dispatch to a single provider/source. */
    pinnedProviderId?: string;
    /** REQ-054 — internal: prevent cross-provider failover inside TaskManager. */
    disableInternalFailover?: boolean;
    /** REQ-059 — internal: Swarm board bridge injected into API/CLI workers. */
    swarm?: import('./drivers/apiAgentTools').LocalToolSwarmBridge;
    /** REQ-059 — internal: exclude IDE-type providers from candidate routing. */
    excludeIdeProviders?: boolean;
    /** Enable L1 web search/fetch tools for API-agent workers. */
    webAccess?: boolean;
    webMode?: 'fetch' | 'browser' | 'auth_browser';
    readOnly?: boolean;
    writeDomain?: string;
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
    /** Workspace files written through the Hub's own file tools (API providers only). */
    modifiedFiles?: string[];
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
export declare function computeExponentialCooldownSec(kind: string, consecutiveFailures: number): number;
export interface DemiurgeMetrics {
    rejectedTooBroad: number;
    rejectedPathLocked: number;
    rejectedSaturated: number;
    stallAborts: number;
    circuitOpens: number;
    soloFallbacks: number;
}
export interface DemiurgeCircuitSnapshot {
    open: boolean;
    openUntil?: number;
    openUntilIso?: string;
    consecutiveFailures: number;
    failuresInWindow: number;
    totalInWindow: number;
    failureRate: number;
}
export interface DemiurgeAdmissionTrackerOptions {
    maxConcurrent?: number;
    maxPerSession?: number;
    circuitOpenMs?: number;
    failureWindowMs?: number;
    now?: () => number;
}
export type DemiurgeAdmissionDecision = {
    ok: true;
} | {
    ok: false;
    code: 'HUB_SATURATED' | 'SESSION_CIRCUIT_OPEN';
    status: 503;
    details: Record<string, unknown>;
};
/**
 * Demiurge fairness admission + per-session circuit breaker. Pure in-memory
 * bookkeeping with injectable clock for deterministic tests.
 */
export declare class DemiurgeAdmissionTracker {
    private readonly maxConcurrent;
    private readonly maxPerSession;
    private readonly circuitOpenMs;
    private readonly failureWindowMs;
    private readonly now;
    private readonly active;
    private readonly outcomes;
    constructor(options?: DemiurgeAdmissionTrackerOptions);
    private prune;
    private evictStaleOutcomes;
    getCircuit(sessionId: string, nowMs?: number): DemiurgeCircuitSnapshot;
    check(sessionId: string, architectureMode: string | null | undefined, nowMs?: number, busyChannels?: BusyChannelInfo[]): DemiurgeAdmissionDecision;
    start(sessionId: string, taskId: string): void;
    finish(sessionId: string, taskId: string): void;
    recordOutcome(sessionId: string, ok: boolean, nowMs?: number): {
        circuitOpened: boolean;
    };
    reset(sessionId: string): void;
    activeCount(sessionId?: string): number;
}
export declare class TaskManager {
    private readonly store;
    private readonly quota;
    private readonly workbuddyModels?;
    private readonly workbuddyModelsBySource?;
    private readonly hubDir?;
    private readonly lock;
    private readonly profileLock;
    private readonly pathLock;
    private readonly demiurgeScheduler;
    private readonly inflightTargets;
    private readonly dirtyTargets;
    private readonly demiurgeMetrics;
    private readonly providerAccounts?;
    private readonly resolveDeps;
    private cliReady;
    private cliBinary?;
    private readonly runCliTask;
    private readonly runQoderTraeTask;
    private readonly traeWorker?;
    private readonly cdpBrowser?;
    private readonly authBrowser?;
    private readonly fetchImpl?;
    private readonly now;
    private readonly telemetry?;
    private readonly analytics?;
    private readonly onDeepseekUsage?;
    private readonly onLocalModelActivity?;
    private readonly compaction?;
    private readonly summarize?;
    private readonly controllers;
    private readonly failureStreaks;
    constructor(options: TaskManagerOptions);
    /** Contract UI v3.6 §2 — update CLI readiness after a fresh login/re-probe. */
    setCliReady(ready: boolean): void;
    /** Contract UI v3.6 §2 — update the resolved CLI binary after a fresh re-probe. */
    setCliBinary(binary: ResolvedCliBinary | undefined): void;
    /** REQ-028: Read-only snapshot of busy non-concurrent CLI channels (zero secrets). */
    getBusyChannels(nowMs?: number): BusyChannelInfo[];
    getDemiurgeMetrics(): DemiurgeMetrics;
    recordDemiurgeMetric(metric: keyof DemiurgeMetrics, delta?: number): void;
    checkDemiurgeAdmission(options?: {
        sessionId?: string;
        architectureMode?: string | null;
        nowMs?: number;
    }): DemiurgeAdmissionDecision;
    getSessionCircuit(sessionId: string, nowMs?: number): DemiurgeCircuitSnapshot;
    resetSessionCircuit(sessionId: string): void;
    /**
     * An open circuit tells the main agent to work solo, but `.agents/hooks.json`
     * blocks its direct I/O in Demiurge mode. Publish the open window next to
     * runtime.json so that hook lets the session through until the circuit closes.
     */
    private publishSoloFallback;
    /** Record a failed Demiurge dispatch and open the Solo window when it trips the circuit. */
    private recordDemiurgeFailure;
    /**
     * REQ-028: Pick the first idle isolated CLI account slot for a Qoder/Trae provider.
     * Distinct accounts with isolated `--config-dir` / `TRAE_HOME` can safely run in parallel;
     * two sessions targeting the same account profile are serialized/avoided.
     */
    private acquireIdleCliAccountSlot;
    private getEffectiveCompaction;
    private createTask;
    private patchTask;
    /** Record how the project's verification of a finished task is going. */
    setTaskVerification(taskId: string, verification: NonNullable<TaskSnapshot['verification']>): void;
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