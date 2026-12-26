import { type PeerReviewPolicy } from '../types';
import { type DagSpec, type HandoffFields, type HandoffSource, type OrchestratorStore, type ResumeStrategy, type RunEvent, type RunVerifier, type RunWaitResult, type WorkerExecutor, type WorkerSlot, type BlindControlProbeReport, type DispatcherBlindControlConfig, type DispatcherLeakGuardItem, type DispatcherStage, type DispatcherThinkingLevel } from './types';
import { type WorkerPoolOptions } from './workerPool';
import { FileBlackboardStore } from './store';
export interface OrchestratorDispatcherOptions {
    executor: WorkerExecutor;
    workers: WorkerSlot[];
    store?: OrchestratorStore;
    now?: () => number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    maxParallel?: number;
    maxWaitMs?: number;
    workerPoolOptions?: WorkerPoolOptions;
    architectureMode?: string | null;
    peerReview?: Partial<PeerReviewPolicy> | null;
    sharedFixBudget?: number;
    /** Checks the finished work; without it a run completes on worker reports alone. */
    verify?: RunVerifier;
    onEvent?: (ev: RunEvent) => void;
}
export interface DispatcherRunOptions {
    runId?: string;
    signal?: AbortSignal;
    maxParallel?: number;
    maxWaitMs?: number;
    workers?: WorkerSlot[];
    architectureMode?: string | null;
    peerReview?: Partial<PeerReviewPolicy> | null;
}
export interface CheckpointResumeInfo {
    strategy: ResumeStrategy;
    sourceFamily: string;
    targetFamily: string;
    handoff: HandoffFields | null;
    handoffSource: HandoffSource;
    needsLogCompression: boolean;
    messageCount: number;
    prompt: string;
}
export declare class OrchestratorDispatcher {
    private readonly opts;
    private readonly nowFn;
    private readonly sleepFn;
    private lastRunId;
    /** Full replies of this process's finished attempts, keyed `<runId>/<taskId>`. */
    private readonly outputs;
    constructor(options: OrchestratorDispatcherOptions);
    /**
     * Execute a fresh DAG run. Validates the full DAG before mutating the store.
     */
    run(dag: DagSpec, options?: DispatcherRunOptions): Promise<RunWaitResult>;
    /**
     * Resume a crashed, failed or aborted run from the persistent blackboard.
     * DONE tasks are kept. Persisted RUNNING tasks go back to READY; escalated,
     * skipped and canceled tasks are re-queued with a fresh failure budget.
     */
    resume(runId?: string, options?: DispatcherRunOptions): Promise<RunWaitResult>;
    private requeueTask;
    private saveTaskOutput;
    /** Results of direct dependencies, plus any finished task whose output is listed in `inputUris`. */
    private collectUpstream;
    private emit;
    private persist;
    private recomputeTerminalStats;
    private buildManifestFromState;
    private allManifests;
    private finishRun;
    private markDownstreamSkipped;
    private escalateTask;
    private persistTaskCheckpoint;
    private markTaskDone;
    private recordGateExhausted;
    private execute;
    /** Every task is DONE: let the project's own checks decide whether the run is. */
    private verifyRun;
    private sendBackForRepair;
    private finalizeAbort;
    private handleLogicFailure;
    private handleWorkerFault;
    private handleAttemptCompletion;
}
export declare function createOrchestratorDispatcher(options: OrchestratorDispatcherOptions): OrchestratorDispatcher;
export { FileBlackboardStore };
/**
 * Plan A Step 4 — Antigravity blind-control Dispatcher prompt & 2.41.x–2.42.x probe.
 *
 * The prompt body must stay identical (LF-normalized) to
 * `.agents/agents/dispatcher.md` after its frontmatter; tests enforce both the
 * sync and the <400 token budget.
 */
export declare const DISPATCHER_PROMPT_BUDGET_TOKENS = 400;
export declare const DISPATCHER_STAGES: readonly DispatcherStage[];
export declare const DISPATCHER_DESCRIPTION = "Stateless low-token Dispatcher main agent: decompose DAG, call submit_and_wait, arbitrate Escalation, and reduce Manifests.";
export declare const DISPATCHER_ALLOWED_TOOLS: readonly ["call_mcp_tool", "mcp__orchestrator__submit_and_wait", "mcp__orchestrator__get_worker_capabilities", "mcp__orchestrator__read_manifest"];
export declare const DISPATCHER_THINKING_LEVEL: DispatcherThinkingLevel;
export declare const DISPATCHER_SYSTEM_PROMPT: string;
export declare const DISPATCHER_LEAK_GUARDS: readonly DispatcherLeakGuardItem[];
export declare const ANTIGRAVITY_241_PROBE: BlindControlProbeReport;
export declare const ANTIGRAVITY_242_PROBE: BlindControlProbeReport;
export declare const ANTIGRAVITY_CAPABILITY_PROBE: BlindControlProbeReport;
export declare const ANTIGRAVITY_CURRENT_PROBE: BlindControlProbeReport;
export declare const DISPATCHER_BLIND_CONTROL_CONFIG: DispatcherBlindControlConfig;
/** Conservative mixed CJK/Latin estimate matching the collaboration metrics script. */
export declare function estimateDispatcherPromptTokens(text: string): number;
export declare function buildDispatcherSystemPrompt(): string;
export declare function isDispatcherToolAllowed(toolName: string): boolean;
//# sourceMappingURL=dispatcher.d.ts.map