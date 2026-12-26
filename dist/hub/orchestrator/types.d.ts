/**
 * Plan A Step 1 — Pure-code orchestrator contracts (frozen).
 *
 * Zero Electron / network / filesystem dependencies beyond pure types.
 * All modules under `src/hub/orchestrator/` are deterministic and injectable.
 */
import type { VerificationResult } from '../verify';
export type WorkerTier = 'tier_reasoning' | 'tier_standard' | 'tier_fast';
export declare const WORKER_TIERS: readonly WorkerTier[];
/** Higher number = stronger tier. Never downgrade a task to a lower rank. */
export declare function workerTierRank(tier: WorkerTier): number;
export declare function isWorkerTier(value: unknown): value is WorkerTier;
export type WorkerState = 'IDLE' | 'BUSY' | 'COOLDOWN_429' | 'EXHAUSTED' | 'ERROR';
export type DagTaskStatus = 'PENDING' | 'READY' | 'RUNNING' | 'DONE' | 'FAILED_LOGIC' | 'ESCALATED' | 'CANCELED' | 'SKIPPED';
export interface DagTaskNode {
    taskId: string;
    title: string;
    objective: string;
    dependsOn: string[];
    tier: WorkerTier;
    allowUpgrade?: boolean;
    mode: 'batch_idempotent' | 'long_tool';
    writeDomain: string;
    allowedPaths: string[];
    inputUris: string[];
    outputUri: string;
    acceptanceCriteria: string[];
    maxLogicFailures?: number;
    /** Write tasks only: accept a completed report even when no file changed. */
    allowNoChanges?: boolean;
}
export interface DagSpec {
    runId?: string;
    goal: string;
    tasks: DagTaskNode[];
    maxParallel?: number;
    maxWaitMs?: number;
}
export interface FaultClassification {
    faultClass: 'worker_fault' | 'task_fault';
    code: string;
    nextWorkerState?: 'COOLDOWN_429' | 'EXHAUSTED' | 'ERROR';
    retryAfterSec?: number;
}
export interface WorkerSlot {
    workerId: string;
    providerId: string;
    accountKey: string;
    tier: WorkerTier;
    maxConcurrency: number;
    inFlight: number;
    state: WorkerState;
    cooldownUntilMs?: number;
    lastErrorCode?: string;
    routable: boolean;
}
export interface TaskManifestMetrics {
    tokensUsed: number;
    workerId: string;
    durationMs: number;
    attempts: number;
}
export interface TaskManifestFailure {
    code: string;
    class: 'worker_fault' | 'task_fault';
    message: string;
}
export interface TaskManifest {
    taskId: string;
    status: DagTaskStatus;
    outputUri?: string;
    diffHash?: string;
    summary: string;
    changedPaths: string[];
    metrics: TaskManifestMetrics;
    failure?: TaskManifestFailure;
}
export type RunOutcome = 'ALL_DONE' | 'ESCALATION' | 'ABORTED' | 'RUNNING';
export type RunStatus = RunOutcome;
export interface EscalationItem {
    taskId?: string;
    code: string;
    message: string;
    tier?: WorkerTier;
    attempts?: number;
    detail?: string;
}
export interface RunStats {
    total: number;
    done: number;
    escalated: number;
    skipped: number;
    workerSwitches: number;
    logicFailures: number;
    reviewRejects: number;
    workerFaults: number;
    mainWakeups: number;
    rpcRounds: number;
    bytesReturnedToMain: number;
    savedTokensEst: number;
}
export declare function createEmptyRunStats(total?: number): RunStats;
export interface TaskStateRecord {
    taskId: string;
    status: DagTaskStatus;
    attempts: number;
    logicFailures: number;
    reviewRejects: number;
    workerSwitches: number;
    assignedWorkerId?: string;
    lastWorkerId?: string;
    preferDifferentWorker?: boolean;
    outputUri?: string;
    diffHash?: string;
    summary?: string;
    changedPaths?: string[];
    tokensUsed?: number;
    startedAt?: number;
    completedAt?: number;
    updatedAt?: number;
    failure?: TaskManifestFailure;
    /** REQ-023 bounded peer-review bookkeeping persisted for crash resume. */
    reviewRounds?: number;
    reviewCostUsd?: number;
    reviewLastDiffHash?: string;
    reviewVerdict?: string;
    reviewBlockers?: string[];
    reviewSummary?: string;
    reviewPassed?: boolean;
    repairFeedback?: {
        blockers: string[];
        summary?: string;
    };
    /** Why the project's verification command failed, for the attempt that has to fix it. */
    verifyFeedback?: string;
}
export interface RunEvent {
    seq: number;
    ts: number;
    type: string;
    taskId?: string;
    workerId?: string;
    detail?: string;
}
export interface RunRecord {
    version: 1;
    runId: string;
    status: RunStatus;
    seq: number;
    createdAt: number;
    updatedAt: number;
    dag: DagSpec;
    taskStates: Record<string, TaskStateRecord>;
    workerSnapshots: WorkerSlot[];
    escalations: EscalationItem[];
    stats: RunStats;
    verification?: RunVerification;
}
/**
 * Outcome of the project's verification command after the last write task.
 * `not_configured` means nobody checked the result: DONE then rests on worker
 * reports and changed files alone.
 */
export type RunVerification = (VerificationResult & {
    rounds: number;
}) | {
    status: 'not_configured';
    message: string;
};
/** Runs the project's verification command and names the tasks a failure points at. */
export type RunVerifier = (finished: Array<{
    task: DagTaskNode;
    changedPaths: string[];
}>, signal?: AbortSignal) => Promise<{
    result: VerificationResult;
    culprits: string[];
} | null>;
export interface RunWaitResult {
    runId: string;
    outcome: RunOutcome;
    stats: RunStats;
    manifests: TaskManifest[];
    escalations: EscalationItem[];
    verification?: RunVerification;
    overflowUri?: string;
}
/** Result of a finished upstream task, handed to the tasks that depend on it. */
export interface UpstreamTaskResult {
    taskId: string;
    title: string;
    outputUri: string;
    changedPaths: string[];
    summary: string;
    /** Full stored reply; absent only when it could not be loaded. */
    output?: string;
}
export interface ExecutorContext {
    runId: string;
    attempt: number;
    signal: AbortSignal;
    upstream?: UpstreamTaskResult[];
    /** Present on repair attempts triggered by a REJECT peer review verdict. */
    reviewFeedback?: {
        blockers: string[];
        summary?: string;
    };
    /** Present on repair attempts after the project's verification command failed. */
    verifyFeedback?: string;
}
export interface PeerReviewVerdict {
    verdict: 'PASS' | 'REJECT' | string;
    blockers?: string[];
    summary?: string;
    costUsd?: number;
}
export interface PeerReviewReviewInput {
    task: DagTaskNode;
    executorWorkerId: string;
    round: number;
    diffHash?: string;
    changedPaths: string[];
    outputUri: string;
    summary: string;
    acceptanceCriteria: string[];
}
/** Manifest plus the full reply, which the dispatcher stores for dependent tasks. */
export interface WorkerRunResult extends TaskManifest {
    output?: string;
}
/**
 * Executor adapter contract. `review` is optional; when REQ-023 is enabled and
 * a distinct reviewer worker is available, the dispatcher invokes it with the
 * isolated manifest blackboard fields only (no executor transcript).
 */
export interface WorkerExecutor {
    run(task: DagTaskNode, worker: WorkerSlot, ctx: ExecutorContext): Promise<WorkerRunResult>;
    review?(input: PeerReviewReviewInput, worker: WorkerSlot, ctx: ExecutorContext): Promise<PeerReviewVerdict>;
}
export interface OrchestratorStore {
    initRun(state: RunRecord): void;
    saveRun(state: RunRecord): void;
    appendEvent(runId: string, ev: RunEvent): void;
    saveManifest(runId: string, m: TaskManifest): void;
    loadRun(runId: string): RunRecord | null;
    loadManifest?(runId: string, taskId: string): TaskManifest | null;
    loadEvents?(runId: string): RunEvent[];
    saveOverflow?(runId: string, data: unknown): string;
    saveTaskBlob?(runId: string, taskId: string, name: TaskBlobName, content: string): void;
    loadTaskBlob?(runId: string, taskId: string, name: TaskBlobName): string | null;
}
/** Per-task files kept next to the checkpoint: full reply and pre-task file fingerprints. */
export type TaskBlobName = 'output.md' | 'baseline.json';
export type NeutralMessageRole = 'system' | 'user' | 'assistant' | 'tool';
export interface OrchestratorCheckpointMessage {
    role: NeutralMessageRole;
    content?: unknown;
    tool_calls?: unknown[];
    tool_call_id?: string;
    name?: string;
}
export interface HandoffFields {
    done: string;
    blocker: string;
    next: string;
}
export interface HandoffIssue {
    code: string;
    message: string;
}
export interface HandoffParseResult {
    ok: boolean;
    handoff?: HandoffFields;
    issues: HandoffIssue[];
}
export interface ModelIdentity {
    providerId?: string;
    accountKey?: string;
    modelId?: string;
    modelFamily?: string;
}
export interface CheckpointPaths {
    taskDir: string;
    handoffFile: string;
    checkpointFile: string;
}
export interface LogCompressionRequest {
    originalTask: string;
    prompt: string;
    messages: OrchestratorCheckpointMessage[];
    sourceMessageCount: number;
    truncated: boolean;
}
export type ResumeStrategy = 'same_family_replay' | 'cross_family_bridge' | 'cross_family_compress_logs';
export type HandoffSource = 'provided' | 'compressed' | 'mechanical_fallback' | 'missing';
export interface ResumeContextInput {
    originalTask: string;
    messages: unknown[];
    fromModel: string | ModelIdentity;
    toModel: string | ModelIdentity;
    handoffText?: string | null;
    handoffFields?: Partial<HandoffFields> | null;
    compressionHandoffText?: string | null;
    diskTree?: string[] | string | null;
    recentToolResultLimit?: number;
    maxFileTreeEntries?: number;
    maxPromptChars?: number;
}
export interface ResumeContextResult {
    strategy: ResumeStrategy;
    sameModelFamily: boolean;
    sourceFamily: string;
    targetFamily: string;
    originalTask: string;
    handoff: HandoffFields | null;
    handoffSource: HandoffSource;
    needsLogCompression: boolean;
    logCompression?: LogCompressionRequest;
    compressionAttempted?: boolean;
    compressionError?: string;
    messages: OrchestratorCheckpointMessage[];
    recentToolResults: OrchestratorCheckpointMessage[];
    fileTree: string[];
}
export type LogCompressionOutput = string | Partial<HandoffFields> | {
    handoffText?: string;
    handoff?: Partial<HandoffFields>;
    summary?: string;
} | null | undefined;
export declare const ORCH_DAG_CYCLE = "ORCH_DAG_CYCLE";
export declare const ORCH_UNKNOWN_DEP = "ORCH_UNKNOWN_DEP";
export declare const ORCH_DUPLICATE_TASK = "ORCH_DUPLICATE_TASK";
export declare const ORCH_WRITE_DOMAIN_INVALID = "ORCH_WRITE_DOMAIN_INVALID";
export declare const ORCH_INVALID_TASK_ID = "ORCH_INVALID_TASK_ID";
export declare const ORCH_TASK_SPEC_INVALID = "ORCH_TASK_SPEC_INVALID";
export declare const ORCH_TIER_POOL_EXHAUSTED = "ORCH_TIER_POOL_EXHAUSTED";
export declare const ORCH_MANIFEST_INVALID = "ORCH_MANIFEST_INVALID";
export declare const ORCH_RUN_NOT_FOUND = "ORCH_RUN_NOT_FOUND";
export declare const ORCH_RESUME_INVALID = "ORCH_RESUME_INVALID";
export declare const TIER_POOL_EXHAUSTED = "TIER_POOL_EXHAUSTED";
export type OrchestratorErrorCode = typeof ORCH_DAG_CYCLE | typeof ORCH_UNKNOWN_DEP | typeof ORCH_DUPLICATE_TASK | typeof ORCH_WRITE_DOMAIN_INVALID | typeof ORCH_INVALID_TASK_ID | typeof ORCH_TASK_SPEC_INVALID | typeof ORCH_TIER_POOL_EXHAUSTED | typeof ORCH_MANIFEST_INVALID | typeof ORCH_RUN_NOT_FOUND | typeof ORCH_RESUME_INVALID | typeof TIER_POOL_EXHAUSTED;
export declare class OrchestratorError extends Error {
    readonly code: string;
    readonly details?: Record<string, unknown>;
    constructor(code: string, message: string, details?: Record<string, unknown>);
}
export declare class OrchestratorValidationError extends OrchestratorError {
    constructor(code: string, message: string, details?: Record<string, unknown>);
}
/** Test-only hook to simulate an abrupt process crash between persist points. */
export declare class OrchestratorKernelCrashError extends Error {
    readonly isSimulatedCrash = true;
    constructor(message?: string);
}
/**
 * Plan A Step 4 — Antigravity blind-control dispatcher contracts.
 * Pure data only: no filesystem/network dependencies.
 */
export type DispatcherStage = 'plan' | 'escalation' | 'final_reduce';
export type DispatcherThinkingLevel = 'low' | 'medium';
export interface DispatcherLeakGuardItem {
    id: string;
    keyword: string;
    label: string;
    rule: string;
}
export type BlindControlProbeVerdict = 'supported' | 'partial' | 'unverified';
export interface BlindControlProbeFinding {
    feature: string;
    evidencePath: string;
    verdict: BlindControlProbeVerdict;
    detail: string;
    fallback: string;
}
export interface BlindControlProbeReport {
    targetVersion: string;
    probeMode: 'read-only';
    probedAt: string;
    findings: BlindControlProbeFinding[];
    degradationPlan: string[];
}
export interface DispatcherBlindControlConfig {
    description: string;
    mainAgent: true;
    subagent: false;
    excludeDefaultComponents: true;
    tools: readonly string[];
    promptBudgetTokens: number;
    stages: readonly DispatcherStage[];
    thinkingLevel: DispatcherThinkingLevel;
    leakGuards: readonly DispatcherLeakGuardItem[];
}
//# sourceMappingURL=types.d.ts.map