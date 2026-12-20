import { type PeerReviewPolicy } from '../types';
import { type DagSpec, type HandoffFields, type HandoffSource, type OrchestratorStore, type ResumeStrategy, type RunEvent, type RunWaitResult, type WorkerExecutor, type WorkerSlot, type BlindControlProbeReport, type DispatcherBlindControlConfig, type DispatcherLeakGuardItem, type DispatcherStage, type DispatcherThinkingLevel } from './types';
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
    constructor(options: OrchestratorDispatcherOptions);
    /**
     * Execute a fresh DAG run. Validates the full DAG before mutating the store.
     */
    run(dag: DagSpec, options?: DispatcherRunOptions): Promise<RunWaitResult>;
    /**
     * Resume an interrupted/crashed run from the persistent blackboard.
     * Persisted RUNNING tasks are reset to READY and BUSY workers to IDLE.
     */
    resume(runId?: string, options?: DispatcherRunOptions): Promise<RunWaitResult>;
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
export declare const DISPATCHER_DESCRIPTION = "\u65E0\u72B6\u6001\u4F4EToken\u8C03\u5EA6\u4E3B\u63A7\uFF1A\u62C6\u89E3DAG\u3001\u8C03\u7528submit_and_wait\u3001\u4EF2\u88C1Escalation\u5E76\u6C47\u603BManifest\u3002";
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