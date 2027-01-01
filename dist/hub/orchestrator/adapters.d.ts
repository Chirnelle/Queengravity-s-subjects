import type { HubStateStore } from '../stateStore';
import type { TaskManager, TaskResult } from '../taskManager';
import { type HubState, type PeerReviewPolicy, type ProviderConfig, type VisibleProviderSummary } from '../types';
import { type ProviderBlockReason } from '../providerReadiness';
import type { OrchestratorSummary } from '../telemetry';
import type { RouterMemoryMiddleware } from '../memory/middleware';
import { WorkbuddyProfileLock } from '../workspaceLock';
import { type DagSpec, type DagTaskNode, type EscalationItem, type HandoffFields, type HandoffParseResult, type OrchestratorCheckpointMessage, type OrchestratorStore, type RunEvent, type RunOutcome, type RunStats, type RunVerification, type RunVerifier, type TaskManifest, type WorkerExecutor, type WorkerSlot, type WorkerTier } from './types';
export interface OrchestratorTaskBridge {
    runOffload(request: Record<string, unknown>): Promise<TaskResult>;
    runDelegate(request: Record<string, unknown>): Promise<TaskResult>;
}
export interface CreateWorkerExecutorOptions {
    tasks: OrchestratorTaskBridge | TaskManager;
    cwd?: string;
    onRawOutput?: (runId: string, taskId: string, rawText: string, summary: string) => void;
    /** Persists pre-task file fingerprints so evidence survives a Hub restart. */
    blobs?: Pick<OrchestratorStore, 'saveTaskBlob' | 'loadTaskBlob'>;
    /**
     * `<runId>/<taskId>` keys whose interrupted attempt left the TaskManager's
     * dirty-path guard armed. Share one set across executors so a resumed task
     * can continue its own partial writes; other tasks' dirty paths stay guarded.
     */
    dirtiedTasks?: Set<string>;
}
export declare function createTaskManagerWorkerExecutor(options: CreateWorkerExecutorOptions): WorkerExecutor;
export interface OrchestratorProviderAccountLike {
    accountKey: string;
    providerId: string;
    accountId?: string;
    label?: string;
}
export interface OrchestratorProviderAccountSource {
    listAccounts(): OrchestratorProviderAccountLike[];
}
export interface BuildWorkerSlotsOptions {
    store: HubStateStore;
    hubDir?: string;
    profileLock?: WorkbuddyProfileLock;
    cliReady?: boolean;
    now?: number;
    sessionId?: string;
    defaultMaxConcurrency?: number;
    providerAccounts?: OrchestratorProviderAccountSource;
    allowDeepseekWorker?: boolean;
    accountKeysByProvider?: Record<string, string[]>;
    /** Optional closed-loop router memory middleware for memory-aware worker ranking. */
    routerMemory?: RouterMemoryMiddleware;
}
export interface OrchestratorWorkerPool {
    workers: WorkerSlot[];
    nonRoutableWorkers: OrchestratorNonRoutableWorker[];
}
/**
 * Split live worker slots into routable workers and readiness-blocked workers,
 * using `evaluateProviderReadiness` as the single source of truth.
 */
export declare function partitionWorkerSlotsByReadiness(workers: readonly WorkerSlot[], input: {
    state: HubState;
    providers: readonly ProviderConfig[];
    providerCheckins?: Record<string, {
        loggedIn?: boolean;
        loginStatus?: string;
    }>;
    nowMs: number;
}): OrchestratorWorkerPool;
/**
 * Providers blocked by readiness that never produced worker slots because the
 * routing gate dropped them earlier (logged-out WorkBuddy, provider cooldown,
 * unavailable, disabled, missing API key or no usable models).
 */
export declare function nonRoutableWorkersFromProviders(input: {
    state: HubState;
    providers: readonly ProviderConfig[];
    visibleProviders: readonly VisibleProviderSummary[];
    providerCheckins?: Record<string, {
        loggedIn?: boolean;
        loginStatus?: string;
    }>;
    representedProviderIds?: ReadonlySet<string>;
    nowMs: number;
}): OrchestratorNonRoutableWorker[];
/**
 * Derive tiered worker slots from the live routing plan, preserving free_first
 * ordering and user provider priority. Configured Trae/Qoder CLI providers
 * are routable and enter the pool; unconfigured ones are filtered out.
 *
 * Plan A Step 5 multi-source extensions:
 *  - WorkBuddy CN/INTL map to `wb-cn:<account>` / `wb-intl:<account>` slots
 *    with per-profile concurrency 1.
 *  - API providers with multiple keys/accounts expand to independent slots.
 *  - Local Ollama/LocalAI slots always cap at maxConcurrency=1 (VRAM safety).
 *  - DeepSeek is opt-in only (default forbidden as a subagent provider).
 */
export declare function buildOrchestratorWorkerSlots(options: BuildWorkerSlotsOptions): WorkerSlot[];
export interface OrchestratorServiceError extends Error {
    code: string;
    status?: number;
    details?: Record<string, unknown>;
}
export interface OrchestratorWaitResponse {
    ok: true;
    runId: string;
    status: RunOutcome;
    outcome: RunOutcome;
    done: boolean;
    seq: number;
    nextSinceSeq: number;
    sinceSeq: number;
    timedOut: boolean;
    events: RunEvent[];
    stats: RunStats;
    manifests: TaskManifest[];
    escalations: EscalationItem[];
    verification?: RunVerification;
    overflowUri?: string;
}
export interface OrchestratorRunCreated {
    ok: true;
    runId: string;
    status: RunOutcome;
    workers: number;
}
export interface OrchestratorWaitOptions {
    sinceSeq?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
}
export interface OrchestratorNonRoutableWorker {
    workerId: string;
    providerId: string;
    accountKey: string;
    label?: string;
    routable: false;
    /** Machine-readable block reason (same value as `blockReason` when known). */
    reason: string;
    /** Provider readiness block reason from `evaluateProviderReadiness`. */
    blockReason?: ProviderBlockReason;
    /** Human-readable readiness detail for diagnostics/HUD. */
    detail?: string;
}
export interface OrchestratorCapabilities {
    ok: true;
    architecture: {
        mode: string;
        blocked: boolean;
        reason?: string;
    };
    peerReview: PeerReviewPolicy | null;
    routing: {
        allowAgentPickEngine: boolean;
        lockedTarget: string;
        providerPriority?: {
            enabled: boolean;
            order: string[];
        };
    };
    workers: WorkerSlot[];
    /** Workers blocked by provider readiness (disabled / disconnected / missing key / cooldown / unavailable). */
    nonRoutableWorkers: OrchestratorNonRoutableWorker[];
    tiers: Record<WorkerTier, number>;
    workerCount: number;
    /** Compact <=180-token live routing card with EMA scores, safe input limits, and active pitfalls. */
    routingCard?: string;
}
export interface CreateOrchestratorRunInput {
    dag?: DagSpec;
    goal?: string;
    tasks?: DagTaskNode[];
    maxParallel?: number;
    maxWaitMs?: number;
    runId?: string;
}
export interface OrchestratorCheckpointSaveInput {
    messages?: unknown[];
    append?: boolean;
    handoff?: Partial<HandoffFields>;
    handoffText?: string;
}
export interface OrchestratorCheckpointView {
    ok: true;
    runId: string;
    taskId: string;
    handoff: HandoffFields | null;
    handoffText: string | null;
    handoffIssues: HandoffParseResult['issues'];
    messages: OrchestratorCheckpointMessage[];
}
export interface CreateOrchestratorServiceOptions {
    store: HubStateStore;
    tasks: OrchestratorTaskBridge | TaskManager;
    hubDir?: string;
    profileLock?: WorkbuddyProfileLock;
    fileStore?: OrchestratorStore;
    workerSlots?: WorkerSlot[] | (() => WorkerSlot[]);
    executor?: WorkerExecutor;
    cliReady?: boolean | (() => boolean | undefined);
    now?: () => number;
    longPollMaxMs?: number;
    longPollDefaultMs?: number;
    maxParallel?: number;
    maxWaitMs?: number;
    providerAccounts?: OrchestratorProviderAccountSource;
    providerCheckins?: () => Record<string, {
        loggedIn?: boolean;
        loginStatus?: string;
    }> | undefined;
    allowDeepseekWorker?: boolean;
    accountKeysByProvider?: Record<string, string[]>;
    /** Optional closed-loop router memory middleware for memory-aware worker ranking. */
    routerMemory?: RouterMemoryMiddleware;
    /** Defaults to the user's `<hubDir>/verify.json`. */
    verify?: RunVerifier;
    telemetry?: {
        recordOrchestratorRun(stats: Partial<RunStats>): void;
        registerAbortHandler?(handler: (runId: string) => boolean | void): () => void;
        registerOrchestratorSummaryProvider?(provider: () => OrchestratorSummary | undefined): () => void;
    };
}
export declare class OrchestratorService {
    private readonly hubStore;
    private readonly tasks;
    private readonly hubDir?;
    private readonly profileLock?;
    private readonly backingStore;
    private readonly store;
    private readonly now;
    private readonly cliReady?;
    private readonly longPollMaxMs;
    private readonly longPollDefaultMs;
    private readonly maxParallel?;
    private readonly maxWaitMs?;
    private readonly workerSlotsOption?;
    private readonly executorOption?;
    private readonly providerAccounts?;
    private readonly providerCheckins?;
    private readonly allowDeepseekWorker?;
    private readonly accountKeysByProvider?;
    private readonly routerMemory?;
    private readonly telemetry?;
    private readonly verify;
    private readonly runs;
    private readonly dirtiedTasks;
    constructor(options: CreateOrchestratorServiceOptions);
    private notifyWaiters;
    private waitForChange;
    private assertArchitectureAllowsDispatch;
    private currentWorkerSlots;
    private checkpointStore;
    private requireRunTask;
    createRun(input: CreateOrchestratorRunInput, sessionId?: string): Promise<OrchestratorRunCreated>;
    /** Start a dispatcher for `runId` in the background and register it as the live run. */
    private launch;
    /**
     * Continue a run that crashed, failed or was aborted. Finished tasks are kept;
     * everything else runs again. Only a run that is still executing is refused.
     */
    resumeRun(runId: string): Promise<OrchestratorRunCreated & {
        resumed: true;
    }>;
    readCheckpoint(runId: string, taskId: string): OrchestratorCheckpointView;
    saveCheckpoint(runId: string, taskId: string, input: OrchestratorCheckpointSaveInput): OrchestratorCheckpointView;
    private manifestsForRecord;
    private buildWaitResponse;
    waitForRun(runId: string, options?: OrchestratorWaitOptions): Promise<OrchestratorWaitResponse>;
    private handleControlAbort;
    abortRun(runId: string): Promise<{
        ok: true;
        runId: string;
        status: string;
        outcome: string;
    }>;
    private nonRoutableWorkerMetadata;
    /** Plan A Step 5 — bounded read-only summary for HUD/telemetry snapshots. */
    getSummary(): OrchestratorSummary;
    getCapabilities(sessionId?: string): OrchestratorCapabilities;
    readManifest(runId: string, taskId: string): {
        ok: true;
        runId: string;
        taskId: string;
        manifest: TaskManifest;
    };
}
export declare function createOrchestratorService(options: CreateOrchestratorServiceOptions): OrchestratorService;
//# sourceMappingURL=adapters.d.ts.map