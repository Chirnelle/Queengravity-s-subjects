/**
 * Plan A Step 1 — Deterministic orchestrator dispatcher.
 *
 * Features:
 *  - Kahn-validated DAG with write-domain overlap serialization (read-only tasks
 *    run concurrently; overlapping write tasks are deferred).
 *  - Tiered worker pool with cooldowns, worker switches (worker faults) and
 *    bounded logic failures (default 2 -> ESCALATED + downstream SKIPPED).
 *  - Fast-fail TIER_POOL_EXHAUSTED when no task is running and all eligible
 *    workers are terminally EXHAUSTED/ERROR; otherwise waits for earliest
 *    cooldown (abortable; respects maxWaitMs).
 *  - Atomic run.json + events.jsonl + manifests/<taskId>.json via OrchestratorStore.
 *  - Resume: DONE tasks are kept; interrupted, failed, skipped and canceled
 *    tasks run again with a fresh failure budget.
 *  - Full task replies are stored and handed to dependent tasks.
 *  - Optional REQ-023 PeerReviewGate between DONE and final completion for write
 *    tasks (bounded rounds/cost/shared-fix budget, distinct reviewer worker).
 *  - The project's verification command runs once every task is DONE, because
 *    tasks share one directory and the state between them may legitimately be
 *    broken. ALL_DONE requires it to pass; a failure sends the tasks it points
 *    at back for repair a bounded number of times, then escalates.
 */
import { randomUUID } from 'node:crypto';
import {
  createDefaultPeerReviewPolicy,
  normalizePeerReviewPolicy,
  type PeerReviewPolicy,
} from '../types';
import {
  ORCH_MANIFEST_INVALID,
  ORCH_RESUME_INVALID,
  ORCH_RUN_NOT_FOUND,
  ORCH_TIER_POOL_EXHAUSTED,
  TIER_POOL_EXHAUSTED,
  OrchestratorValidationError,
  OrchestratorKernelCrashError,
  createEmptyRunStats,
  type DagSpec,
  type DagTaskNode,
  type DagTaskStatus,
  type EscalationItem,
  type ExecutorContext,
  type FaultClassification,
  type HandoffFields,
  type HandoffSource,
  type OrchestratorStore,
  type PeerReviewReviewInput,
  type ResumeContextResult,
  type ResumeStrategy,
  type RunEvent,
  type RunRecord,
  type RunStatus,
  type RunVerifier,
  type RunWaitResult,
  type TaskManifest,
  type TaskManifestFailure,
  type TaskStateRecord,
  type UpstreamTaskResult,
  type WorkerExecutor,
  type WorkerSlot,
  type BlindControlProbeReport,
  type DispatcherBlindControlConfig,
  type DispatcherLeakGuardItem,
  type DispatcherStage,
  type DispatcherThinkingLevel,
} from './types';
import {
  cascadeSkipDownstream,
  isWriteTask,
  taskConflictsWithRunning,
  validateDagSpec,
  type NormalizedDagSpec,
} from './dag';
import { WorkerPool, type WorkerPoolOptions } from './workerPool';
import { classifyOrchestratorFault } from './faultClassifier';
import {
  buildRunWaitResult,
  checkManifestAgainstTask,
  enforceManifestQuantities,
  normalizeTaskManifest,
} from './manifest';
import {
  PeerReviewGate,
  selectReviewerWorker,
  type PeerReviewOutcome,
  type PeerReviewStopReason,
} from './peerReviewGate';
import { buildResumeContext, sanitizeCheckpointText } from './checkpoint';
import { FileBlackboardStore, getCheckpointStore } from './store';
import { VERIFY_NOT_CONFIGURED, type VerificationResult } from '../verify';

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

function formatCheckpointResumePrompt(result: ResumeContextResult): string {
  const lines: string[] = [
    `Checkpoint resume strategy: ${result.strategy}`,
    `Model family: ${result.sourceFamily || 'unknown'} -> ${result.targetFamily || 'unknown'}`,
    `Handoff source: ${result.handoffSource}`,
  ];
  if (result.handoff) {
    lines.push(
      `Handoff done: ${result.handoff.done}`,
      `Handoff blocker: ${result.handoff.blocker}`,
      `Handoff next: ${result.handoff.next}`,
    );
  }
  if (result.strategy === 'same_family_replay') {
    const recent = result.messages.slice(-12);
    if (recent.length > 0) {
      lines.push('Replayed checkpoint messages:');
      for (const message of recent) {
        const content =
          typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '');
        lines.push(`- ${message.role}: ${String(content).slice(0, 600)}`);
      }
    }
  } else {
    const bridgeUser = result.messages.find((message) => message.role === 'user');
    if (bridgeUser && typeof bridgeUser.content === 'string') lines.push(bridgeUser.content);
    if (result.logCompression?.prompt) lines.push(result.logCompression.prompt);
  }
  return sanitizeCheckpointText(lines.join('\n')).slice(0, 12000);
}

interface ActiveAttempt {
  taskId: string;
  workerId: string;
  controller: AbortController;
  cleanup: () => void;
}

type AttemptResult =
  | { kind: 'done'; manifest: unknown }
  | { kind: 'error'; error: unknown }
  | { kind: 'crash'; error: Error };

interface CompletedAttempt {
  taskId: string;
  workerId: string;
  startedAt: number;
  result: AttemptResult;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function makeRunId(): string {
  return `run-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}

function safeStatusFailure(
  code: string,
  faultClass: 'worker_fault' | 'task_fault',
  message: string,
): TaskManifestFailure {
  return {
    code: (code || 'FAILED').slice(0, 64),
    class: faultClass === 'worker_fault' ? 'worker_fault' : 'task_fault',
    message: String(message ?? '').slice(0, 300),
  };
}

const ESCALATION_HANDOFF_NEXT = 'escalate for main-agent review';

/** How often one execution may send tasks back after a failed verification. */
const MAX_VERIFY_REPAIRS = 2;

const REQUEUED_ON_RESUME: ReadonlySet<DagTaskStatus> = new Set<DagTaskStatus>([
  'ESCALATED',
  'FAILED_LOGIC',
  'SKIPPED',
  'CANCELED',
]);

/**
 * The current worker list decides who exists: accounts may have been added,
 * removed or topped up since the run stopped. Only a rate limit that is still
 * running is carried over; an explicit resume retries every other worker.
 */
function mergeResumeWorkers(current: WorkerSlot[], persisted: WorkerSlot[], now: number): WorkerSlot[] {
  if (!Array.isArray(current) || current.length === 0) return persisted;
  const previous = new Map(persisted.map((slot) => [slot.workerId, slot]));
  return current.map((slot) => {
    const old = previous.get(slot.workerId);
    const stillLimited = old?.state === 'COOLDOWN_429' && (old.cooldownUntilMs ?? 0) > now;
    if (!stillLimited || slot.state !== 'IDLE') return slot;
    return {
      ...slot,
      state: old.state,
      cooldownUntilMs: old.cooldownUntilMs,
      ...(old.lastErrorCode ? { lastErrorCode: old.lastErrorCode } : {}),
    };
  });
}

export class OrchestratorDispatcher {
  private readonly opts: OrchestratorDispatcherOptions;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private lastRunId: string | null = null;
  /** Full replies of this process's finished attempts, keyed `<runId>/<taskId>`. */
  private readonly outputs = new Map<string, string>();

  constructor(options: OrchestratorDispatcherOptions) {
    if (!options || !options.executor || typeof options.executor.run !== 'function') {
      throw new OrchestratorValidationError('ORCH_TASK_SPEC_INVALID', 'OrchestratorDispatcher requires an executor');
    }
    this.opts = options;
    this.nowFn = options.now ?? (() => Date.now());
    this.sleepFn = options.sleep ?? defaultSleep;
  }

  /**
   * Execute a fresh DAG run. Validates the full DAG before mutating the store.
   */
  async run(dag: DagSpec, options: DispatcherRunOptions = {}): Promise<RunWaitResult> {
    const normalized = validateDagSpec(dag);
    const runId = options.runId ?? dag.runId ?? makeRunId();
    const now = this.nowFn();
    const taskStates: Record<string, TaskStateRecord> = {};
    for (const task of normalized.tasks) {
      taskStates[task.taskId] = {
        taskId: task.taskId,
        status: 'PENDING',
        attempts: 0,
        logicFailures: 0,
        reviewRejects: 0,
        workerSwitches: 0,
        updatedAt: now,
      };
    }
    const initialWorkers = options.workers ?? this.opts.workers;
    const pool = new WorkerPool(initialWorkers, this.opts.workerPoolOptions);
    pool.refresh(now);
    const record: RunRecord = {
      version: 1,
      runId,
      status: 'RUNNING',
      seq: 0,
      createdAt: now,
      updatedAt: now,
      dag: normalized,
      taskStates,
      workerSnapshots: pool.snapshot(),
      escalations: [],
      stats: createEmptyRunStats(normalized.tasks.length),
    };
    const store = this.opts.store;
    store?.initRun(record);
    this.lastRunId = runId;
    return this.execute(record, normalized, pool, {
      architectureMode: options.architectureMode ?? this.opts.architectureMode ?? null,
      peerReview: options.peerReview ?? this.opts.peerReview ?? null,
      signal: options.signal,
      maxParallel: options.maxParallel ?? this.opts.maxParallel ?? dag.maxParallel,
      maxWaitMs: options.maxWaitMs ?? this.opts.maxWaitMs ?? dag.maxWaitMs,
    });
  }

  /**
   * Resume a crashed, failed or aborted run from the persistent blackboard.
   * DONE tasks are kept. Persisted RUNNING tasks go back to READY; escalated,
   * skipped and canceled tasks are re-queued with a fresh failure budget.
   */
  async resume(runId?: string, options: DispatcherRunOptions = {}): Promise<RunWaitResult> {
    const store = this.opts.store;
    if (!store) {
      throw new OrchestratorValidationError(ORCH_RESUME_INVALID, 'resume() requires an OrchestratorStore');
    }
    const targetRunId = runId ?? this.lastRunId;
    if (!targetRunId) {
      throw new OrchestratorValidationError(ORCH_RESUME_INVALID, 'resume() requires a runId');
    }
    const record = store.loadRun(targetRunId);
    if (!record) {
      throw new OrchestratorValidationError(ORCH_RUN_NOT_FOUND, `Run not found: ${targetRunId}`, { runId: targetRunId });
    }
    const normalized = validateDagSpec(record.dag);
    record.dag = normalized;
    const now = this.nowFn();
    this.lastRunId = record.runId;
    for (const task of normalized.tasks) {
      if (!record.taskStates[task.taskId]) {
        record.taskStates[task.taskId] = {
          taskId: task.taskId,
          status: 'PENDING',
          attempts: 0,
          logicFailures: 0,
          reviewRejects: 0,
          workerSwitches: 0,
          updatedAt: now,
        };
      }
      const state = record.taskStates[task.taskId];
      if (state.status === 'RUNNING') {
        state.status = 'READY';
        state.assignedWorkerId = undefined;
        state.updatedAt = now;
      } else if (REQUEUED_ON_RESUME.has(state.status)) {
        this.requeueTask(record, store, state, now);
      }
    }
    // Everything unfinished is queued again, so earlier escalations are history
    // (kept in events.jsonl) rather than open problems.
    record.escalations = [];
    delete record.verification;
    const workers = mergeResumeWorkers(
      options.workers ?? this.opts.workers,
      Array.isArray(record.workerSnapshots) ? record.workerSnapshots : [],
      now,
    );
    const pool = new WorkerPool(workers, this.opts.workerPoolOptions);
    pool.prepareForResume(now);
    record.status = 'RUNNING';
    record.stats = {
      ...createEmptyRunStats(normalized.tasks.length),
      ...(record.stats ?? {}),
    };
    this.recomputeTerminalStats(record, pool);
    this.emit(record, store, {
      type: 'run_resumed',
      detail: `Resumed with ${normalized.tasks.length} tasks`,
    });
    this.persist(record, pool, store);
    return this.execute(record, normalized, pool, {
      architectureMode: options.architectureMode ?? this.opts.architectureMode ?? null,
      peerReview: options.peerReview ?? this.opts.peerReview ?? null,
      signal: options.signal,
      maxParallel: options.maxParallel ?? this.opts.maxParallel ?? normalized.maxParallel,
      maxWaitMs: options.maxWaitMs ?? this.opts.maxWaitMs ?? normalized.maxWaitMs,
    });
  }

  private requeueTask(
    record: RunRecord,
    store: OrchestratorStore,
    state: TaskStateRecord,
    now: number,
  ): void {
    const previous = state.failure?.code ?? state.status;
    const wasEscalated = state.status === 'ESCALATED' || state.status === 'FAILED_LOGIC';
    // Hand the last review blockers to the retry; otherwise they would be lost.
    if (wasEscalated && state.reviewBlockers?.length) {
      state.repairFeedback = {
        blockers: [...state.reviewBlockers],
        ...(state.reviewSummary ? { summary: state.reviewSummary } : {}),
      };
    }
    Object.assign(state, {
      status: 'PENDING',
      logicFailures: 0,
      reviewRejects: 0,
      preferDifferentWorker: wasEscalated,
      updatedAt: now,
    });
    delete state.assignedWorkerId;
    delete state.startedAt;
    delete state.completedAt;
    delete state.failure;
    delete state.summary;
    delete state.changedPaths;
    delete state.diffHash;
    delete state.reviewRounds;
    delete state.reviewCostUsd;
    delete state.reviewLastDiffHash;
    delete state.reviewVerdict;
    delete state.reviewBlockers;
    delete state.reviewSummary;
    delete state.reviewPassed;
    const checkpointStore = getCheckpointStore(store);
    try {
      const handoff = checkpointStore?.loadHandoff(record.runId, state.taskId)?.handoff;
      // The stored next step was written for the main agent, not for the retrying worker.
      if (checkpointStore && handoff?.next === ESCALATION_HANDOFF_NEXT) {
        checkpointStore.saveHandoff(record.runId, state.taskId, {
          ...handoff,
          next: 'resolve the blocker above, then finish the task',
        });
      }
    } catch {
      /* checkpoint persistence is best-effort */
    }
    this.emit(record, store, {
      type: 'task_requeued',
      taskId: state.taskId,
      detail: `resume after ${previous}`,
    });
  }

  private saveTaskOutput(
    record: RunRecord,
    store: OrchestratorStore | undefined,
    taskId: string,
    output: string,
  ): void {
    this.outputs.set(`${record.runId}/${taskId}`, output);
    try {
      store?.saveTaskBlob?.(record.runId, taskId, 'output.md', output);
    } catch (error) {
      this.emit(record, store, {
        type: 'task_output_save_failed',
        taskId,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Results of direct dependencies, plus any finished task whose output is listed in `inputUris`. */
  private collectUpstream(
    record: RunRecord,
    store: OrchestratorStore | undefined,
    tasks: DagTaskNode[],
    task: DagTaskNode,
  ): UpstreamTaskResult[] {
    const out: UpstreamTaskResult[] = [];
    for (const candidate of tasks) {
      if (candidate.taskId === task.taskId) continue;
      const wanted =
        task.dependsOn.includes(candidate.taskId) || task.inputUris.includes(candidate.outputUri);
      const state = record.taskStates[candidate.taskId];
      if (!wanted || state?.status !== 'DONE') continue;
      let output = this.outputs.get(`${record.runId}/${candidate.taskId}`);
      if (output === undefined) {
        try {
          output = store?.loadTaskBlob?.(record.runId, candidate.taskId, 'output.md') ?? undefined;
        } catch {
          output = undefined;
        }
      }
      out.push({
        taskId: candidate.taskId,
        title: candidate.title,
        outputUri: state.outputUri ?? candidate.outputUri,
        changedPaths: [...(state.changedPaths ?? [])],
        summary: state.summary ?? '',
        ...(output !== undefined ? { output } : {}),
      });
    }
    return out;
  }

  private emit(
    record: RunRecord,
    store: OrchestratorStore | undefined,
    ev: { type: string; taskId?: string; workerId?: string; detail?: string },
  ): void {
    record.seq += 1;
    const ts = this.nowFn();
    record.updatedAt = ts;
    const full: RunEvent = {
      seq: record.seq,
      ts,
      type: ev.type,
      ...(ev.taskId ? { taskId: ev.taskId } : {}),
      ...(ev.workerId ? { workerId: ev.workerId } : {}),
      ...(ev.detail !== undefined ? { detail: ev.detail } : {}),
    };
    try {
      store?.appendEvent(record.runId, full);
    } catch {
      /* event log failure is non-fatal; run.json remains authoritative */
    }
    try {
      this.opts.onEvent?.(full);
    } catch {
      /* observer errors ignored */
    }
  }

  private persist(record: RunRecord, pool: WorkerPool, store: OrchestratorStore | undefined): void {
    record.workerSnapshots = pool.snapshot();
    record.updatedAt = this.nowFn();
    try {
      store?.saveRun(record);
    } catch {
      /* best-effort persistence; caller still gets in-memory result */
    }
  }

  private recomputeTerminalStats(record: RunRecord, pool: WorkerPool): void {
    const states = Object.values(record.taskStates);
    record.stats.total = states.length;
    record.stats.done = states.filter((s) => s.status === 'DONE').length;
    record.stats.escalated = states.filter((s) => s.status === 'ESCALATED').length;
    record.stats.skipped = states.filter((s) => s.status === 'SKIPPED').length;
    record.workerSnapshots = pool.snapshot();
  }

  private buildManifestFromState(task: DagTaskNode, state: TaskStateRecord): TaskManifest {
    const status: DagTaskStatus = state.status;
    const summary =
      state.summary ??
      (status === 'SKIPPED'
        ? `Skipped: upstream dependency did not complete`
        : status === 'CANCELED'
          ? 'Canceled before completion'
          : state.failure?.message ?? `${status}`);
    const manifest: TaskManifest = {
      taskId: task.taskId,
      status,
      ...(state.outputUri ? { outputUri: state.outputUri } : { outputUri: task.outputUri }),
      ...(state.diffHash ? { diffHash: state.diffHash } : {}),
      summary,
      changedPaths: [...(state.changedPaths ?? [])],
      metrics: {
        tokensUsed: state.tokensUsed ?? 0,
        workerId: state.lastWorkerId ?? state.assignedWorkerId ?? '',
        durationMs:
          state.startedAt && state.completedAt ? Math.max(0, state.completedAt - state.startedAt) : 0,
        attempts: Math.max(1, state.attempts),
      },
      ...(state.failure
        ? {
            failure: {
              code: state.failure.code,
              class: state.failure.class === 'worker_fault' ? 'worker_fault' : 'task_fault',
              message: state.failure.message,
            },
          }
        : {}),
    };
    return enforceManifestQuantities(manifest);
  }

  private allManifests(
    record: RunRecord,
    tasks: DagTaskNode[],
    manifests: Map<string, TaskManifest>,
    store: OrchestratorStore | undefined,
  ): TaskManifest[] {
    const out: TaskManifest[] = [];
    for (const task of tasks) {
      const state = record.taskStates[task.taskId];
      let manifest = manifests.get(task.taskId);
      if (!manifest && state) {
        if (state.status === 'DONE' && store?.loadManifest) {
          try {
            manifest = store.loadManifest(record.runId, task.taskId) ?? undefined;
          } catch {
            manifest = undefined;
          }
        }
        if (!manifest) manifest = this.buildManifestFromState(task, state);
        manifests.set(task.taskId, manifest);
      }
      if (manifest) out.push(manifest);
    }
    return out;
  }

  private finishRun(
    record: RunRecord,
    pool: WorkerPool,
    store: OrchestratorStore | undefined,
    tasks: DagTaskNode[],
    manifests: Map<string, TaskManifest>,
    outcome: RunStatus,
  ): RunWaitResult {
    record.status = outcome;
    this.recomputeTerminalStats(record, pool);
    if (outcome === 'ALL_DONE' || outcome === 'ESCALATION') {
      this.emit(record, store, {
        type: 'run_completed',
        detail: `outcome=${outcome} done=${record.stats.done} escalated=${record.stats.escalated} skipped=${record.stats.skipped}`,
      });
    } else if (outcome === 'ABORTED') {
      this.emit(record, store, { type: 'run_aborted', detail: 'Run aborted' });
    }
    this.persist(record, pool, store);
    const all = this.allManifests(record, tasks, manifests, store);
    return buildRunWaitResult(record, all, {
      overflowWriter: store?.saveOverflow
        ? (data) => {
            try {
              return store.saveOverflow ? store.saveOverflow(record.runId, data) : undefined;
            } catch {
              return undefined;
            }
          }
        : undefined,
    });
  }

  private markDownstreamSkipped(
    record: RunRecord,
    pool: WorkerPool,
    store: OrchestratorStore | undefined,
    tasks: DagTaskNode[],
    manifests: Map<string, TaskManifest>,
    taskId: string,
    now: number,
  ): void {
    const skipped = cascadeSkipDownstream(taskId, tasks, record.taskStates, now);
    for (const skippedId of skipped) {
      const node = tasks.find((t) => t.taskId === skippedId);
      this.emit(record, store, {
        type: 'task_skipped',
        taskId: skippedId,
        detail: `Dependency ${taskId} did not complete`,
      });
      if (node) {
        const state = record.taskStates[skippedId];
        const m = this.buildManifestFromState(node, state);
        manifests.set(skippedId, m);
        try {
          store?.saveManifest(record.runId, m);
        } catch {
          /* ignore */
        }
      }
    }
    record.stats.skipped += skipped.length;
    this.persist(record, pool, store);
  }

  private escalateTask(
    record: RunRecord,
    pool: WorkerPool,
    store: OrchestratorStore | undefined,
    tasks: DagTaskNode[],
    manifests: Map<string, TaskManifest>,
    task: DagTaskNode,
    code: string,
    message: string,
    now: number,
    options: { manifest?: TaskManifest; detail?: string; failureClass?: 'worker_fault' | 'task_fault' } = {},
  ): void {
    const state = record.taskStates[task.taskId];
    state.status = 'ESCALATED';
    state.assignedWorkerId = undefined;
    state.completedAt = now;
    state.updatedAt = now;
    const failure = safeStatusFailure(code, options.failureClass ?? 'task_fault', message);
    state.failure = failure;
    const escalation: EscalationItem = {
      taskId: task.taskId,
      code,
      message: message.slice(0, 500),
      tier: task.tier,
      attempts: state.attempts,
      ...(options.detail ? { detail: options.detail.slice(0, 500) } : {}),
    };
    record.escalations.push(escalation);
    record.stats.escalated += 1;
    const manifest: TaskManifest = options.manifest
      ? normalizeTaskManifest(
          {
            ...options.manifest,
            status: 'ESCALATED',
            taskId: task.taskId,
            summary: options.manifest.summary || message,
            failure,
          },
          { taskId: task.taskId, workerId: state.lastWorkerId ?? '', attempts: Math.max(1, state.attempts) },
        )
      : normalizeTaskManifest(
          {
            taskId: task.taskId,
            status: 'ESCALATED',
            outputUri: task.outputUri,
            summary: message,
            changedPaths: [],
            metrics: {
              tokensUsed: state.tokensUsed ?? 0,
              workerId: state.lastWorkerId ?? '',
              durationMs: state.startedAt ? Math.max(0, now - state.startedAt) : 0,
              attempts: Math.max(1, state.attempts),
            },
            failure,
          },
          { taskId: task.taskId },
        );
    manifests.set(task.taskId, manifest);
    try {
      store?.saveManifest(record.runId, manifest);
    } catch {
      /* ignore */
    }
    this.emit(record, store, {
      type: 'task_escalated',
      taskId: task.taskId,
      detail: `${code}: ${message}`,
    });
    this.markDownstreamSkipped(record, pool, store, tasks, manifests, task.taskId, now);
  }

  private persistTaskCheckpoint(
    record: RunRecord,
    store: OrchestratorStore | undefined,
    task: DagTaskNode,
    fields: { done: string; blocker: string; next: string },
    message: string,
  ): void {
    const checkpointStore = getCheckpointStore(store);
    if (!checkpointStore) return;
    try {
      checkpointStore.appendCheckpoint(record.runId, task.taskId, [{ role: 'assistant', content: message }]);
      checkpointStore.saveHandoff(record.runId, task.taskId, fields);
    } catch {
      /* checkpoint persistence is best-effort and must not break scheduling */
    }
  }

  private markTaskDone(
    record: RunRecord,
    pool: WorkerPool,
    store: OrchestratorStore | undefined,
    task: DagTaskNode,
    manifest: TaskManifest,
    workerId: string,
    now: number,
  ): void {
    const state = record.taskStates[task.taskId];
    state.status = 'DONE';
    state.assignedWorkerId = undefined;
    state.lastWorkerId = workerId;
    state.completedAt = now;
    state.updatedAt = now;
    state.outputUri = manifest.outputUri ?? task.outputUri;
    state.diffHash = manifest.diffHash;
    state.summary = manifest.summary;
    state.changedPaths = [...manifest.changedPaths];
    state.tokensUsed = manifest.metrics.tokensUsed;
    state.failure = manifest.failure;
    state.repairFeedback = undefined;
    state.verifyFeedback = undefined;
    record.stats.done += 1;
    try {
      store?.saveManifest(record.runId, manifest);
    } catch {
      /* ignore */
    }
    this.persistTaskCheckpoint(
      record,
      store,
      task,
      { done: manifest.summary || 'Task completed', blocker: 'none', next: 'none' },
      `Attempt ${Math.max(1, state.attempts)} completed: ${manifest.summary || 'Task completed'}`,
    );
    this.emit(record, store, {
      type: 'task_done',
      taskId: task.taskId,
      workerId,
      detail: manifest.summary,
    });
    this.persist(record, pool, store);
  }

  private recordGateExhausted(
    record: RunRecord,
    pool: WorkerPool,
    store: OrchestratorStore | undefined,
    tasks: DagTaskNode[],
    manifests: Map<string, TaskManifest>,
    task: DagTaskNode,
    manifest: TaskManifest,
    outcome: PeerReviewOutcome,
    reason: PeerReviewStopReason,
    message: string,
    now: number,
  ): void {
    const state = record.taskStates[task.taskId];
    state.reviewPassed = false;
    state.reviewVerdict = outcome;
    if (outcome === 'EXHAUSTED_ACCEPT_WARN') {
      this.emit(record, store, {
        type: 'peer_review_accepted_with_warning',
        taskId: task.taskId,
        detail: `${reason}: ${message}`,
      });
      this.markTaskDone(record, pool, store, task, manifest, state.lastWorkerId ?? '', now);
      return;
    }
    const code = outcome === 'EXHAUSTED_FAIL' ? 'PEER_REVIEW_FAILED' : 'PEER_REVIEW_EXHAUSTED';
    this.escalateTask(
      record,
      pool,
      store,
      tasks,
      manifests,
      task,
      code,
      `Peer review exhausted (${reason}): ${message}`,
      now,
      { manifest, detail: reason },
    );
    this.persist(record, pool, store);
  }

  private async execute(
    record: RunRecord,
    dag: NormalizedDagSpec,
    pool: WorkerPool,
    runtime: {
      architectureMode: string | null;
      peerReview: Partial<PeerReviewPolicy> | null;
      signal?: AbortSignal;
      maxParallel?: number;
      maxWaitMs?: number;
    },
  ): Promise<RunWaitResult> {
    const store = this.opts.store;
    const executor = this.opts.executor;
    const tasks = dag.tasks;
    const taskById = new Map(tasks.map((t) => [t.taskId, t]));
    const manifests = new Map<string, TaskManifest>();
    const running = new Map<string, ActiveAttempt>();
    const completed: CompletedAttempt[] = [];
    let wake: (() => void) | null = null;
    const notify = () => {
      const fn = wake;
      wake = null;
      fn?.();
    };
    const waitForWake = () =>
      new Promise<void>((resolve) => {
        wake = resolve;
      });
    const signal = runtime.signal;
    const onParentAbort = () => {
      for (const active of running.values()) {
        try {
          active.controller.abort();
        } catch {
          /* ignore */
        }
      }
      notify();
    };
    if (signal) {
      if (signal.aborted) {
        return this.finalizeAbort(record, pool, running, tasks, manifests);
      }
      signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const runStartedAt = this.nowFn();
    const maxParallel = Math.max(
      1,
      Math.floor(runtime.maxParallel ?? dag.maxParallel ?? 1_000_000),
    );
    const maxWaitMs =
      runtime.maxWaitMs !== undefined && runtime.maxWaitMs >= 0 ? runtime.maxWaitMs : undefined;
    const policy: PeerReviewPolicy = normalizePeerReviewPolicy(
      runtime.peerReview ?? createDefaultPeerReviewPolicy(),
    );

    const checkAbort = (): RunWaitResult | null => {
      if (!signal?.aborted) return null;
      return this.finalizeAbort(record, pool, running, tasks, manifests);
    };

    const checkMaxWait = (): RunWaitResult | null => {
      if (maxWaitMs === undefined) return null;
      if (this.nowFn() - runStartedAt < maxWaitMs) return null;
      for (const active of running.values()) {
        try {
          active.controller.abort();
        } catch {
          /* ignore */
        }
      }
      const now = this.nowFn();
      for (const task of tasks) {
        const state = record.taskStates[task.taskId];
        if (state.status === 'PENDING' || state.status === 'READY' || state.status === 'RUNNING') {
          state.status = 'CANCELED';
          state.assignedWorkerId = undefined;
          state.updatedAt = now;
          state.summary = 'Canceled: maxWaitMs exceeded';
        }
      }
      record.escalations.push({
        code: 'ORCH_MAX_WAIT_EXCEEDED',
        message: `Orchestrator run exceeded maxWaitMs=${maxWaitMs}`,
      });
      return this.finishRun(record, pool, store, tasks, manifests, 'ABORTED');
    };

    // Hydrate manifests for already-DONE tasks (resume path).
    for (const task of tasks) {
      const state = record.taskStates[task.taskId];
      if (!state) continue;
      if (state.status === 'DONE' && store?.loadManifest) {
        try {
          const persisted = store.loadManifest(record.runId, task.taskId);
          if (persisted) manifests.set(task.taskId, persisted);
        } catch {
          /* ignore */
        }
      }
    }

    const launchAttempt = (task: DagTaskNode, worker: WorkerSlot, attemptNumber: number): void => {
      const controller = new AbortController();
      const linkAbort = () => {
        try {
          controller.abort();
        } catch {
          /* ignore */
        }
      };
      if (signal) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener('abort', linkAbort, { once: true });
      }
      const state = record.taskStates[task.taskId];
      const startedAt = this.nowFn();
      const checkpointStore = getCheckpointStore(store);
      let checkpointResume: CheckpointResumeInfo | undefined;
      if (checkpointStore) {
        try {
          const priorMessages = checkpointStore.loadCheckpoint(record.runId, task.taskId);
          const priorHandoffResult = checkpointStore.loadHandoff(record.runId, task.taskId);
          const priorHandoff = priorHandoffResult?.ok ? priorHandoffResult.handoff ?? null : null;
          if (priorMessages.length > 0 || priorHandoff) {
            const previousWorker = state.lastWorkerId
              ? record.workerSnapshots.find((slot) => slot.workerId === state.lastWorkerId)
              : undefined;
            const previousProvider = previousWorker?.providerId ?? state.lastWorkerId ?? worker.providerId;
            const sourceIdentity = {
              providerId: previousProvider,
              accountKey: previousWorker?.accountKey ?? '',
              modelFamily: previousProvider,
            };
            const targetIdentity = {
              providerId: worker.providerId,
              accountKey: worker.accountKey,
              modelFamily: worker.providerId,
            };
            const resume = buildResumeContext({
              originalTask: `${task.title}\n${task.objective}`,
              messages: priorMessages,
              fromModel: sourceIdentity,
              toModel: targetIdentity,
              handoffFields: priorHandoff,
              diskTree: task.allowedPaths,
            });
            checkpointResume = {
              strategy: resume.strategy,
              sourceFamily: resume.sourceFamily,
              targetFamily: resume.targetFamily,
              handoff: resume.handoff,
              handoffSource: resume.handoffSource,
              needsLogCompression: resume.needsLogCompression,
              messageCount: priorMessages.length,
              prompt: formatCheckpointResumePrompt(resume),
            };
          }
          const startMessage =
            priorMessages.length === 0
              ? `Task: ${task.title}\nObjective: ${task.objective}`
              : `Resume attempt ${attemptNumber} on worker ${worker.workerId}.`;
          checkpointStore.appendCheckpoint(record.runId, task.taskId, [
            { role: 'user', content: startMessage },
          ]);
        } catch {
          /* checkpoint I/O is best-effort and must not break task launch */
        }
      }
      const upstream = this.collectUpstream(record, store, tasks, task);
      const ctx = {
        runId: record.runId,
        attempt: attemptNumber,
        signal: controller.signal,
        ...(upstream.length > 0 ? { upstream } : {}),
        ...(state.repairFeedback ? { reviewFeedback: { ...state.repairFeedback } } : {}),
        ...(state.verifyFeedback ? { verifyFeedback: state.verifyFeedback } : {}),
        ...(checkpointResume ? { checkpointResume } : {}),
      } as ExecutorContext & { checkpointResume?: CheckpointResumeInfo };
      state.status = 'RUNNING';
      state.assignedWorkerId = worker.workerId;
      state.lastWorkerId = worker.workerId;
      state.startedAt = startedAt;
      state.updatedAt = startedAt;
      state.preferDifferentWorker = false;
      this.emit(record, store, {
        type: 'task_started',
        taskId: task.taskId,
        workerId: worker.workerId,
        detail: `attempt=${attemptNumber} tier=${worker.tier}`,
      });
      this.persist(record, pool, store);
      const active: ActiveAttempt = {
        taskId: task.taskId,
        workerId: worker.workerId,
        controller,
        cleanup: () => {
          if (signal) signal.removeEventListener('abort', linkAbort);
        },
      };
      running.set(task.taskId, active);
      Promise.resolve()
        .then(() => executor.run(task, worker, ctx))
        .then(
          (manifest): AttemptResult => {
            if (controller.signal.aborted) return { kind: 'error', error: new Error('ABORTED') };
            return { kind: 'done', manifest };
          },
          (error): AttemptResult => {
            if (error instanceof OrchestratorKernelCrashError || (error as { isSimulatedCrash?: boolean })?.isSimulatedCrash === true) {
              return { kind: 'crash', error: error as Error };
            }
            if (controller.signal.aborted) return { kind: 'error', error: new Error('ABORTED') };
            return { kind: 'error', error };
          },
        )
        .then((result) => {
          active.cleanup();
          completed.push({ taskId: task.taskId, workerId: worker.workerId, startedAt, result });
          notify();
        });
    };

    loop: while (true) {
      const abortedResult = checkAbort();
      if (abortedResult) {
        if (signal) signal.removeEventListener('abort', onParentAbort);
        return abortedResult;
      }
      const maxWaitResult = checkMaxWait();
      if (maxWaitResult) {
        if (signal) signal.removeEventListener('abort', onParentAbort);
        return maxWaitResult;
      }

      if (completed.length > 0) {
        const done = completed.shift() as CompletedAttempt;
        const active = running.get(done.taskId);
        if (active) {
          active.cleanup();
          running.delete(done.taskId);
        }
        const task = taskById.get(done.taskId);
        if (!task) continue;
        const state = record.taskStates[task.taskId];
        if (done.result.kind === 'crash') {
          // Simulated abrupt process crash: leave RUNNING state + BUSY worker persisted.
          for (const other of running.values()) {
            other.cleanup();
          }
          running.clear();
          if (signal) signal.removeEventListener('abort', onParentAbort);
          throw done.result.error;
        }
        pool.release(done.workerId);
        try {
          await this.handleAttemptCompletion({
            record,
            pool,
            store,
            tasks,
            manifests,
            task,
            state,
            workerId: done.workerId,
            startedAt: done.startedAt,
            result: done.result,
            policy,
            architectureMode: runtime.architectureMode,
            executor,
            now: this.nowFn(),
            signal,
          });
        } catch (error) {
          if (error instanceof OrchestratorKernelCrashError || (error as { isSimulatedCrash?: boolean })?.isSimulatedCrash === true) {
            if (signal) signal.removeEventListener('abort', onParentAbort);
            throw error;
          }
          throw error;
        }
        if (signal?.aborted) {
          const res = this.finalizeAbort(record, pool, running, tasks, manifests);
          if (signal) signal.removeEventListener('abort', onParentAbort);
          return res;
        }
        this.persist(record, pool, store);
        continue;
      }

      // Promote PENDING tasks whose dependencies are DONE.
      const now = this.nowFn();
      let promoted = false;
      for (const task of tasks) {
        const state = record.taskStates[task.taskId];
        if (state.status !== 'PENDING') continue;
        if (task.dependsOn.every((dep) => record.taskStates[dep]?.status === 'DONE')) {
          state.status = 'READY';
          state.updatedAt = now;
          promoted = true;
          this.emit(record, store, { type: 'task_ready', taskId: task.taskId });
        }
      }
      if (promoted) this.persist(record, pool, store);

      // Dispatch READY tasks respecting maxParallel and write-domain conflicts.
      const runningTasks = [...running.keys()]
        .map((id) => taskById.get(id))
        .filter((t): t is DagTaskNode => Boolean(t));
      let dispatchedAny = false;
      for (const task of tasks) {
        if (running.size >= maxParallel) break;
        const state = record.taskStates[task.taskId];
        if (state.status !== 'READY') continue;
        if (taskConflictsWithRunning(task, runningTasks)) continue;
        const avoidWorkers =
          state.preferDifferentWorker && state.lastWorkerId ? [state.lastWorkerId] : [];
        const worker = pool.selectWorker(task, {
          now: this.nowFn(),
          preferDifferentWorkerIds: avoidWorkers,
        });
        if (!worker) continue;
        pool.acquire(worker.workerId);
        state.attempts += 1;
        launchAttempt(task, worker, state.attempts);
        runningTasks.push(task);
        dispatchedAny = true;
      }
      if (dispatchedAny) {
        // Launch persisted state; loop will process new completions / scheduling.
        continue;
      }

      if (running.size > 0) {
        // Wait for at least one completion or abort notification.
        const waitPromise = waitForWake();
        if (signal?.aborted) {
          notify();
        }
        await waitPromise;
        continue;
      }

      // No running tasks: inspect READY tasks for fast-fail or cooldown wait.
      const readyTasks = tasks.filter((t) => record.taskStates[t.taskId]?.status === 'READY');
      if (readyTasks.length === 0) {
        const pendingTasks = tasks.filter((t) => record.taskStates[t.taskId]?.status === 'PENDING');
        if (pendingTasks.length === 0) {
          // All tasks terminal.
          const hasProblem = tasks.some((t) => {
            const s = record.taskStates[t.taskId]?.status;
            return s === 'ESCALATED' || s === 'FAILED_LOGIC' || s === 'CANCELED';
          });
          const verdict = hasProblem ? 'rejected' : await this.verifyRun(record, pool, store, tasks, manifests, signal);
          if (verdict === 'repair' || signal?.aborted) continue;
          if (signal) signal.removeEventListener('abort', onParentAbort);
          return this.finishRun(record, pool, store, tasks, manifests, verdict === 'accepted' ? 'ALL_DONE' : 'ESCALATION');
        }
        // Defensive deadlock recovery: pending tasks whose dependencies can never finish are skipped.
        for (const task of pendingTasks) {
          const state = record.taskStates[task.taskId];
          state.status = 'SKIPPED';
          state.updatedAt = this.nowFn();
          state.summary = 'Skipped: unresolved dependencies';
          this.emit(record, store, { type: 'task_skipped', taskId: task.taskId, detail: 'unresolved dependencies' });
        }
        this.persist(record, pool, store);
        continue;
      }

      // Evaluate pool availability across ready tasks.
      const nowAvail = this.nowFn();
      const fastFail: DagTaskNode[] = [];
      let minWait: number | undefined;
      for (const task of readyTasks) {
        const availability = pool.evaluateAvailability(task, nowAvail);
        if (availability.available) {
          // Worker exists but selectWorker failed (e.g. saturated); wait for running tasks.
          minWait = 0;
        } else if (availability.fastFailExhausted) {
          fastFail.push(task);
        } else if (typeof availability.waitMs === 'number') {
          minWait = minWait === undefined ? availability.waitMs : Math.min(minWait, availability.waitMs);
        }
      }
      if (fastFail.length > 0) {
        for (const task of fastFail) {
          this.emit(record, store, {
            type: 'tier_pool_exhausted',
            taskId: task.taskId,
            detail: `${ORCH_TIER_POOL_EXHAUSTED}: no available ${task.tier} worker (allowUpgrade=${task.allowUpgrade === true})`,
          });
          this.escalateTask(
            record,
            pool,
            store,
            tasks,
            manifests,
            task,
            ORCH_TIER_POOL_EXHAUSTED,
            `${ORCH_TIER_POOL_EXHAUSTED}: no available ${task.tier} worker`,
            nowAvail,
            { detail: TIER_POOL_EXHAUSTED },
          );
        }
        // Tasks waiting on cooldown can still be awaited next iteration.
        if (minWait === undefined) {
          this.persist(record, pool, store);
          continue;
        }
      }
      if (minWait === undefined) {
        // Should not happen if readyTasks non-empty; avoid busy spin by yielding once.
        await Promise.resolve();
        continue;
      }
      // Wait earliest cooldown (or yield for saturated worker).
      if (minWait <= 0) {
        await Promise.resolve();
        continue;
      }
      const remainingMaxWait =
        maxWaitMs !== undefined ? Math.max(0, maxWaitMs - (this.nowFn() - runStartedAt)) : undefined;
      const waitMs = remainingMaxWait !== undefined ? Math.min(minWait, remainingMaxWait) : minWait;
      const sleepPromise = this.sleepFn(waitMs, signal).catch(() => undefined);
      const raceAbort = signal
        ? new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener('abort', () => resolve(), { once: true });
          })
        : new Promise<void>(() => undefined);
      await Promise.race([sleepPromise, raceAbort]);
      pool.refresh(this.nowFn());
      continue;
    }
  }

  /** Every task is DONE: let the project's own checks decide whether the run is. */
  private async verifyRun(
    record: RunRecord,
    pool: WorkerPool,
    store: OrchestratorStore | undefined,
    tasks: DagTaskNode[],
    manifests: Map<string, TaskManifest>,
    signal?: AbortSignal,
  ): Promise<'accepted' | 'repair' | 'rejected'> {
    const finished = tasks
      .filter((task) => isWriteTask(task) && record.taskStates[task.taskId]?.status === 'DONE')
      .map((task) => ({ task, changedPaths: record.taskStates[task.taskId].changedPaths ?? [] }));
    if (!this.opts.verify || finished.length === 0) return 'accepted';
    const previous = record.verification;
    const rounds = (previous && 'rounds' in previous ? previous.rounds : 0) + 1;
    this.emit(record, store, { type: 'verification_started', detail: `round=${rounds}` });
    this.persist(record, pool, store);
    // Another run may be using the project's verification turn; an abort must not wait for it.
    const aborted = new Promise<null>((resolve) => {
      if (signal?.aborted) resolve(null);
      else signal?.addEventListener('abort', () => resolve(null), { once: true });
    });
    const outcome = await Promise.race([this.opts.verify(finished, signal), aborted]);
    if (signal?.aborted) return 'rejected';
    if (!outcome) {
      record.verification = { ...VERIFY_NOT_CONFIGURED };
      return 'accepted';
    }
    const { result } = outcome;
    record.verification = { ...result, rounds };
    this.emit(record, store, { type: `verification_${result.status}`, detail: `${result.command}: ${result.message}` });
    if (result.status === 'passed') return 'accepted';
    const culprits = finished.filter(({ task }) => outcome.culprits.includes(task.taskId));
    if (result.status === 'failed' && culprits.length > 0 && rounds <= MAX_VERIFY_REPAIRS) {
      for (const { task } of culprits) this.sendBackForRepair(record, store, manifests, task, result);
      this.persist(record, pool, store);
      return 'repair';
    }
    record.escalations.push({
      code: `VERIFY_${result.status.toUpperCase()}`,
      message: `The project's verification command did not pass, so this run is not done. ${result.command}: ${result.message}`.slice(0, 500),
    });
    return 'rejected';
  }

  private sendBackForRepair(
    record: RunRecord,
    store: OrchestratorStore | undefined,
    manifests: Map<string, TaskManifest>,
    task: DagTaskNode,
    result: VerificationResult,
  ): void {
    const state = record.taskStates[task.taskId];
    state.status = 'READY';
    state.preferDifferentWorker = true;
    state.updatedAt = this.nowFn();
    state.verifyFeedback = [`Command: ${result.command}`, result.message, result.output ?? ''].join('\n').trim();
    delete state.completedAt;
    // The repaired version is new work for the reviewer; only the money already spent carries over.
    delete state.reviewRounds;
    delete state.reviewLastDiffHash;
    delete state.reviewVerdict;
    delete state.reviewBlockers;
    delete state.reviewSummary;
    delete state.reviewPassed;
    record.stats.done -= 1;
    manifests.delete(task.taskId);
    this.persistTaskCheckpoint(
      record,
      store,
      task,
      {
        done: `Attempt ${Math.max(1, state.attempts)} finished, but the project's verification failed`,
        blocker: result.message,
        next: 'fix the cause of the verification failure',
      },
      `Project verification failed after attempt ${Math.max(1, state.attempts)}: ${result.message}`,
    );
    this.emit(record, store, { type: 'task_retry', taskId: task.taskId, detail: `VERIFY_FAILED: ${result.message}` });
  }

  private finalizeAbort(
    record: RunRecord,
    pool: WorkerPool,
    running: Map<string, ActiveAttempt>,
    tasks: DagTaskNode[],
    manifests: Map<string, TaskManifest>,
  ): RunWaitResult {
    for (const active of running.values()) {
      try {
        active.controller.abort();
      } catch {
        /* ignore */
      }
      active.cleanup();
    }
    running.clear();
    const now = this.nowFn();
    for (const task of tasks) {
      const state = record.taskStates[task.taskId];
      if (!state) continue;
      if (state.status === 'PENDING' || state.status === 'READY' || state.status === 'RUNNING') {
        state.status = 'CANCELED';
        state.assignedWorkerId = undefined;
        state.updatedAt = now;
        state.completedAt = now;
        state.summary = state.summary ?? 'Canceled: run aborted';
      }
    }
    return this.finishRun(record, pool, this.opts.store, tasks, manifests, 'ABORTED');
  }

  private handleLogicFailure(
    record: RunRecord,
    pool: WorkerPool,
    store: OrchestratorStore | undefined,
    tasks: DagTaskNode[],
    manifests: Map<string, TaskManifest>,
    task: DagTaskNode,
    workerId: string,
    code: string,
    message: string,
    now: number,
  ): void {
    const state = record.taskStates[task.taskId];
    state.logicFailures += 1;
    record.stats.logicFailures += 1;
    const failure: TaskManifestFailure = safeStatusFailure(code, 'task_fault', message);
    state.failure = failure;
    state.assignedWorkerId = undefined;
    state.lastWorkerId = workerId;
    state.preferDifferentWorker = true;
    state.updatedAt = now;
    const maxLogicFailures =
      typeof task.maxLogicFailures === 'number' && task.maxLogicFailures >= 1
        ? Math.floor(task.maxLogicFailures)
        : 2;
    this.persistTaskCheckpoint(
      record,
      store,
      task,
      {
        done: `Attempt ${Math.max(1, state.attempts)} failed with ${code || 'TASK_FAILED'}`,
        blocker: message,
        next: state.logicFailures >= maxLogicFailures ? ESCALATION_HANDOFF_NEXT : 'retry from checkpoint',
      },
      `Attempt ${Math.max(1, state.attempts)} failed: ${message}`,
    );
    if (state.logicFailures >= maxLogicFailures) {
      this.escalateTask(
        record,
        pool,
        store,
        tasks,
        manifests,
        task,
        code || 'TASK_ESCALATED',
        `Logic failure limit (${maxLogicFailures}) reached: ${message}`,
        now,
      );
      return;
    }
    state.status = 'READY';
    this.emit(record, store, {
      type: 'task_retry',
      taskId: task.taskId,
      workerId,
      detail: `task_fault ${code} (${state.logicFailures}/${maxLogicFailures}): ${message}`,
    });
    this.persist(record, pool, store);
  }

  private handleWorkerFault(
    record: RunRecord,
    pool: WorkerPool,
    store: OrchestratorStore | undefined,
    task: DagTaskNode,
    workerId: string,
    classification: FaultClassification,
    message: string,
    now: number,
  ): void {
    const state = record.taskStates[task.taskId];
    state.workerSwitches += 1;
    record.stats.workerSwitches += 1;
    record.stats.workerFaults += 1;
    state.status = 'READY';
    state.assignedWorkerId = undefined;
    state.lastWorkerId = workerId;
    state.preferDifferentWorker = true;
    state.updatedAt = now;
    state.failure = safeStatusFailure(classification.code, 'worker_fault', message);
    this.persistTaskCheckpoint(
      record,
      store,
      task,
      {
        done: `Attempt ${Math.max(1, state.attempts)} worker fault ${classification.code}`,
        blocker: message,
        next: 'retry on a different worker from checkpoint',
      },
      `Attempt ${Math.max(1, state.attempts)} worker fault: ${message}`,
    );
    try {
      pool.markWorkerFault(workerId, classification, now);
    } catch {
      /* ignore unknown worker */
    }
    this.emit(record, store, {
      type: 'worker_fault',
      taskId: task.taskId,
      workerId,
      detail: `${classification.code} -> ${classification.nextWorkerState ?? 'ERROR'}: ${message}`,
    });
    this.persist(record, pool, store);
  }

  private async handleAttemptCompletion(input: {
    record: RunRecord;
    pool: WorkerPool;
    store: OrchestratorStore | undefined;
    tasks: DagTaskNode[];
    manifests: Map<string, TaskManifest>;
    task: DagTaskNode;
    state: TaskStateRecord;
    workerId: string;
    startedAt: number;
    result: AttemptResult;
    policy: PeerReviewPolicy;
    architectureMode: string | null;
    executor: WorkerExecutor;
    now: number;
    signal?: AbortSignal;
  }): Promise<void> {
    const {
      record,
      pool,
      store,
      tasks,
      manifests,
      task,
      state,
      workerId,
      startedAt,
      result,
      policy,
      architectureMode,
      executor,
      now,
      signal,
    } = input;

    if (result.kind === 'crash') {
      throw result.error;
    }
    if (result.kind === 'error') {
      const err = result.error;
      const message = err instanceof Error ? err.message : String(err ?? '');
      if (message === 'ABORTED' && signal?.aborted) return;
      const classification = classifyOrchestratorFault(err);
      if (classification.faultClass === 'worker_fault') {
        this.handleWorkerFault(record, pool, store, task, workerId, classification, message, now);
      } else {
        pool.markSuccess(workerId);
        this.handleLogicFailure(
          record,
          pool,
          store,
          tasks,
          manifests,
          task,
          workerId,
          classification.code,
          message,
          now,
        );
      }
      return;
    }

    // result.kind === 'done': validate + normalize manifest.
    let manifest: TaskManifest;
    try {
      manifest = normalizeTaskManifest(result.manifest, {
        taskId: task.taskId,
        workerId,
        durationMs: Math.max(0, now - startedAt),
        attempts: Math.max(1, state.attempts),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      pool.markSuccess(workerId);
      this.handleLogicFailure(
        record,
        pool,
        store,
        tasks,
        manifests,
        task,
        workerId,
        ORCH_MANIFEST_INVALID,
        message,
        now,
      );
      return;
    }
    // Trust actual assignment metrics while preserving executor token counts.
    manifest.metrics = {
      tokensUsed: manifest.metrics.tokensUsed,
      workerId,
      durationMs: Math.max(0, now - startedAt),
      attempts: Math.max(1, state.attempts),
    };
    if (!manifest.outputUri) manifest.outputUri = task.outputUri;
    manifest = enforceManifestQuantities(manifest);
    const violation = checkManifestAgainstTask(manifest, task);
    if (violation) {
      pool.markSuccess(workerId);
      this.handleLogicFailure(
        record,
        pool,
        store,
        tasks,
        manifests,
        task,
        workerId,
        violation.code,
        violation.message,
        now,
      );
      return;
    }

    if (manifest.status !== 'DONE') {
      const failure = manifest.failure;
      const message = failure?.message || manifest.summary || `Task reported ${manifest.status}`;
      if (failure?.class === 'worker_fault') {
        const classification = classifyOrchestratorFault(
          { code: failure.code, message, faultClass: 'worker_fault' },
          { faultClass: 'worker_fault', code: failure.code, message },
        );
        this.handleWorkerFault(record, pool, store, task, workerId, classification, message, now);
      } else {
        pool.markSuccess(workerId);
        this.handleLogicFailure(
          record,
          pool,
          store,
          tasks,
          manifests,
          task,
          workerId,
          failure?.code ?? 'TASK_FAILED',
          message,
          now,
        );
      }
      return;
    }

    if (manifest.summary.trim() === '') {
      pool.markSuccess(workerId);
      this.handleLogicFailure(
        record,
        pool,
        store,
        tasks,
        manifests,
        task,
        workerId,
        'EMPTY_OUTPUT',
        'Task returned empty manifest summary',
        now,
      );
      return;
    }

    pool.markSuccess(workerId);
    const output = (result.manifest as { output?: unknown } | null)?.output;
    if (typeof output === 'string') this.saveTaskOutput(record, store, task.taskId, output);

    // REQ-023: peer review gate before a write task is marked DONE.
    const gateActiveForTask = policy.enabled && architectureMode !== 'solo' && isWriteTask(task);
    if (!gateActiveForTask) {
      if (policy.enabled && architectureMode === 'solo' && isWriteTask(task)) {
        this.emit(record, store, {
          type: 'peer_review_skipped',
          taskId: task.taskId,
          detail: 'SOLO_DISABLED',
        });
      }
      this.markTaskDone(record, pool, store, task, manifest, workerId, now);
      return;
    }

    const gate = new PeerReviewGate(policy, {
      architectureMode,
      sharedFixBudget: this.opts.sharedFixBudget,
      initial: {
        rounds: state.reviewRounds ?? 0,
        rejects: state.reviewRejects ?? 0,
        costUsd: state.reviewCostUsd ?? 0,
        ...(state.reviewLastDiffHash ? { lastRejectedDiffHash: state.reviewLastDiffHash } : {}),
        ...(state.reviewVerdict === 'PASS' || state.reviewVerdict === 'REJECT'
          ? { lastVerdict: state.reviewVerdict }
          : {}),
        blockers: state.reviewBlockers ?? [],
        ...(state.reviewSummary ? { summary: state.reviewSummary } : {}),
        passed: Boolean(state.reviewPassed),
      },
    });

    const syncGateState = (): void => {
      state.reviewRounds = gate.rounds;
      state.reviewRejects = gate.rejects;
      state.reviewCostUsd = gate.costUsd;
      state.reviewLastDiffHash = gate.lastRejectedDiffHash;
      state.reviewBlockers = [...gate.blockers];
      state.reviewSummary = gate.summary;
      state.reviewPassed = gate.passed;
    };

    const begin = gate.beginReviewCycle({
      diffHash: manifest.diffHash,
      logicFailures: state.logicFailures,
    });
    if (begin.action === 'skip') {
      syncGateState();
      state.reviewVerdict = begin.outcome;
      this.emit(record, store, {
        type: 'peer_review_skipped',
        taskId: task.taskId,
        detail: begin.reason,
      });
      this.markTaskDone(record, pool, store, task, manifest, workerId, now);
      return;
    }
    if (begin.action === 'stop') {
      syncGateState();
      if (begin.outcome === 'PASS') {
        state.reviewVerdict = 'PASS';
        state.reviewPassed = true;
        this.markTaskDone(record, pool, store, task, manifest, workerId, now);
        return;
      }
      this.recordGateExhausted(
        record,
        pool,
        store,
        tasks,
        manifests,
        task,
        manifest,
        begin.outcome as PeerReviewOutcome,
        begin.reason,
        begin.message ?? begin.reason,
        now,
      );
      return;
    }

    // begin.action === 'review'
    if (typeof executor.review !== 'function') {
      const noReviewer = gate.noReviewerDecision();
      syncGateState();
      state.reviewVerdict = noReviewer.outcome;
      this.emit(record, store, {
        type: 'peer_review_skipped',
        taskId: task.taskId,
        detail: 'SKIPPED_NO_REVIEWER: executor has no review adapter',
      });
      this.markTaskDone(record, pool, store, task, manifest, workerId, now);
      return;
    }

    const executorWorker = pool.get(workerId) ?? {
      workerId,
      providerId: '',
      accountKey: '',
      tier: task.tier,
    } as WorkerSlot;

    const buildInput = (): PeerReviewReviewInput => ({
      task,
      executorWorkerId: workerId,
      round: gate.rounds + 1,
      diffHash: manifest.diffHash,
      changedPaths: [...manifest.changedPaths],
      outputUri: manifest.outputUri ?? task.outputUri,
      summary: manifest.summary,
      acceptanceCriteria: [...(task.acceptanceCriteria ?? [])],
    });

    let reviewerDecisionPersisted = false;
    while (true) {
      pool.refresh(this.nowFn());
      const availableReviewers = pool
        .snapshot()
        .filter(
          (w) =>
            w.routable !== false &&
            w.workerId !== workerId &&
            !gate.reviewersTried.includes(w.workerId) &&
            (w.state === 'IDLE' || w.state === 'BUSY') &&
            w.inFlight < w.maxConcurrency,
        );
      const reviewer = selectReviewerWorker(
        availableReviewers,
        executorWorker,
        policy.reviewerStrategy,
      );
      if (!reviewer) {
        // No distinct reviewer available: mark SKIPPED_NO_REVIEWER and finish task (never wait).
        const noReviewer = gate.noReviewerDecision();
        syncGateState();
        state.reviewVerdict = noReviewer.outcome;
        this.emit(record, store, {
          type: 'peer_review_skipped',
          taskId: task.taskId,
          detail: 'SKIPPED_NO_REVIEWER',
        });
        this.markTaskDone(record, pool, store, task, manifest, workerId, now);
        reviewerDecisionPersisted = true;
        return;
      }
      gate.recordReviewerAttempt(reviewer.workerId);
      let acquiredReviewer: WorkerSlot;
      try {
        acquiredReviewer = pool.acquire(reviewer.workerId);
      } catch {
        continue;
      }
      const reviewController = new AbortController();
      const linkReviewAbort = () => reviewController.abort();
      if (signal) {
        if (signal.aborted) reviewController.abort();
        else signal.addEventListener('abort', linkReviewAbort, { once: true });
      }
      const reviewCtx: ExecutorContext = {
        runId: record.runId,
        attempt: state.attempts,
        signal: reviewController.signal,
      };
      let verdictRaw: unknown;
      let reviewerThrew: unknown = null;
      try {
        const reviewPromise = Promise.resolve(executor.review(buildInput(), acquiredReviewer, reviewCtx));
        const abortPromise = new Promise<never>((_, reject) => {
          if (reviewController.signal.aborted) {
            reject(new Error('ABORTED'));
            return;
          }
          reviewController.signal.addEventListener('abort', () => reject(new Error('ABORTED')), {
            once: true,
          });
        });
        verdictRaw = await Promise.race([reviewPromise, abortPromise]);
      } catch (error) {
        reviewerThrew = error;
      } finally {
        if (signal) signal.removeEventListener('abort', linkReviewAbort);
        if (acquiredReviewer) {
          pool.release(acquiredReviewer.workerId);
        }
      }
      if (signal?.aborted) {
        return;
      }
      if (reviewerThrew) {
        if (
          reviewerThrew instanceof OrchestratorKernelCrashError ||
          (reviewerThrew as { isSimulatedCrash?: boolean })?.isSimulatedCrash === true
        ) {
          throw reviewerThrew;
        }
        const message = reviewerThrew instanceof Error ? reviewerThrew.message : String(reviewerThrew);
        if (message === 'ABORTED') return;
        const classification = classifyOrchestratorFault(reviewerThrew);
        if (classification.faultClass === 'worker_fault') {
          try {
            pool.markWorkerFault(acquiredReviewer.workerId, classification, this.nowFn());
          } catch {
            /* ignore */
          }
          this.emit(record, store, {
            type: 'peer_review_worker_fault',
            taskId: task.taskId,
            workerId: acquiredReviewer.workerId,
            detail: `${classification.code}: ${message}`,
          });
          // Try another distinct reviewer if available; otherwise loop will skip cleanly.
          continue;
        }
        // Invalid/non-worker reviewer failure: fail closed into exhaustion policy.
        const decision = gate.failClosed('INVALID_VERDICT', message);
        syncGateState();
        state.reviewVerdict = decision.verdict ?? decision.outcome;
        state.reviewBlockers = [...decision.blockers];
        state.reviewSummary = decision.summary;
        this.emit(record, store, {
          type: 'peer_review_exhausted',
          taskId: task.taskId,
          workerId: acquiredReviewer.workerId,
          detail: `${decision.reason}: ${decision.summary}`,
        });
        this.persist(record, pool, store);
        this.recordGateExhausted(
          record,
          pool,
          store,
          tasks,
          manifests,
          task,
          manifest,
          decision.outcome,
          decision.reason,
          decision.summary,
          this.nowFn(),
        );
        reviewerDecisionPersisted = true;
        return;
      }

      pool.markSuccess(acquiredReviewer.workerId);
      const decision = gate.completeReview({
        rawVerdict: verdictRaw,
        diffHash: manifest.diffHash,
        logicFailures: state.logicFailures,
        reviewerWorkerId: acquiredReviewer.workerId,
        executorWorkerId: workerId,
      });
      syncGateState();
      state.reviewVerdict = decision.verdict ?? (decision.reason === 'INVALID_VERDICT' ? 'INVALID_VERDICT' : decision.reason);
      state.reviewBlockers = [...decision.blockers];
      state.reviewSummary = decision.summary;
      if (decision.verdict === 'REJECT') {
        record.stats.reviewRejects += 1;
      }
      this.emit(record, store, {
        type:
          decision.action === 'pass'
            ? 'peer_review_pass'
            : decision.action === 'repair'
              ? 'peer_review_reject'
              : 'peer_review_exhausted',
        taskId: task.taskId,
        workerId: acquiredReviewer.workerId,
        detail: `round=${gate.rounds} rejects=${gate.rejects} cost=$${gate.costUsd.toFixed(4)} ${decision.reason}${decision.blockers.length ? ` blockers=${decision.blockers.join('; ')}` : ''}`,
      });
      if (decision.action === 'pass') {
        state.reviewPassed = true;
        state.reviewVerdict = 'PASS';
        this.markTaskDone(record, pool, store, task, manifest, workerId, this.nowFn());
        reviewerDecisionPersisted = true;
        return;
      }
      if (decision.action === 'repair') {
        state.repairFeedback = {
          blockers: decision.blockers,
          ...(decision.summary ? { summary: decision.summary } : {}),
        };
        state.preferDifferentWorker = false;
        state.assignedWorkerId = undefined;
        state.status = 'READY';
        state.updatedAt = this.nowFn();
        state.summary = manifest.summary;
        state.diffHash = manifest.diffHash;
        state.changedPaths = [...manifest.changedPaths];
        state.outputUri = manifest.outputUri ?? task.outputUri;
        this.persist(record, pool, store);
        reviewerDecisionPersisted = true;
        return;
      }
      // decision.action === 'exhausted'
      this.persist(record, pool, store);
      this.recordGateExhausted(
        record,
        pool,
        store,
        tasks,
        manifests,
        task,
        manifest,
        decision.outcome,
        decision.reason,
        decision.summary || decision.reason,
        this.nowFn(),
      );
      reviewerDecisionPersisted = true;
      return;
    }
    if (!reviewerDecisionPersisted) {
      // Defensive: loop exits only via returns above.
      this.markTaskDone(record, pool, store, task, manifest, workerId, now);
    }
  }
}

export function createOrchestratorDispatcher(
  options: OrchestratorDispatcherOptions,
): OrchestratorDispatcher {
  return new OrchestratorDispatcher(options);
}

export { FileBlackboardStore };

/**
 * Plan A Step 4 — Antigravity blind-control Dispatcher prompt & 2.41.x–2.42.x probe.
 *
 * The prompt body must stay identical (LF-normalized) to
 * `.agents/agents/dispatcher.md` after its frontmatter; tests enforce both the
 * sync and the <400 token budget.
 */
export const DISPATCHER_PROMPT_BUDGET_TOKENS = 400;

export const DISPATCHER_STAGES: readonly DispatcherStage[] = [
  'plan',
  'escalation',
  'final_reduce',
];

export const DISPATCHER_DESCRIPTION =
  'Stateless low-token Dispatcher main agent: decompose DAG, call submit_and_wait, arbitrate Escalation, and reduce Manifests.';

export const DISPATCHER_ALLOWED_TOOLS = [
  'call_mcp_tool',
  'mcp__orchestrator__submit_and_wait',
  'mcp__orchestrator__get_worker_capabilities',
  'mcp__orchestrator__read_manifest',
] as const;

export const DISPATCHER_THINKING_LEVEL: DispatcherThinkingLevel = 'low';

export const DISPATCHER_SYSTEM_PROMPT = [
  'You are a stateless low-token Dispatcher main agent. Work only in three stages:',
  'Plan -> Escalation -> Final Reduce.',
  '- Plan: split the goal into a minimal DAG with tier, writeDomain, acceptance.',
  '- Escalation: call submit_and_wait; resolve escalations; never do worker I/O.',
  '- Final Reduce: summarize manifests, diffs, tests, and remaining risks.',
  'Use only orchestrator MCP tools; never call file or shell tools; never downgrade a tier.',
  '',
  'Antigravity >=2.41 capability probe (shared-ls-http-spread): agent frontmatter keys',
  'mainAgent, subagent, excludeDefaultComponents, and tools exist; .agents/hooks.json',
  'PreToolUse deny and PostToolUse overwriteResult (cmd /c node) are supported; stdin',
  'result is present in PostToolHookArgs proto but runtime population is unproven;',
  'timeoutSeconds exists in McpServerConfig, but -1 unlimited is unproven -> fallback',
  'to concise prompt + hooks + <=25s long-poll with progress heartbeats.',
  '',
  'Blind-control leak guard checklist (5 guards):',
  '1) /context: check Rules/MCP ratio; dispatcher sessions mount only 4 declared tools (3 orchestrator MCP tools).',
  '2) Never inject state tables via injectSteps in PreInvocation.',
  '3) Use /btw for ad-hoc detail lookups.',
  '4) Use /compact or /clear at batch boundaries.',
  '5) Keep dispatcher thinking level fixed at low or medium.',
].join('\n');

export const DISPATCHER_LEAK_GUARDS: readonly DispatcherLeakGuardItem[] = [
  {
    id: 'context_ratio',
    keyword: '/context',
    label: '/context Rules/MCP ratio',
    rule: 'Check the Rules/MCP ratio in /context; dispatcher sessions mount only 4 declared tools (call_mcp_tool + 3 orchestrator MCP tools).',
  },
  {
    id: 'no_preinvocation_inject',
    keyword: 'injectSteps',
    label: 'No PreInvocation.injectSteps state tables',
    rule: 'Do not inject state tables with injectSteps in PreInvocation hooks.',
  },
  {
    id: 'use_btw',
    keyword: '/btw',
    label: 'Use /btw for ad-hoc details',
    rule: 'Use /btw for ad-hoc detail lookups to reduce main dispatcher context pollution.',
  },
  {
    id: 'compact_or_clear',
    keyword: '/compact',
    label: '/compact or /clear at batch boundaries',
    rule: 'Use /compact or /clear at every batch boundary.',
  },
  {
    id: 'fixed_thinking_level',
    keyword: 'low',
    label: 'Fixed thinking level low/medium',
    rule: 'Keep dispatcher thinking level fixed at low or medium.',
  },
];

export const ANTIGRAVITY_241_PROBE: BlindControlProbeReport = {
  targetVersion: '2.41.3',
  probeMode: 'read-only',
  probedAt: '2026-12-20',
  findings: [
    {
      feature: 'agent frontmatter (mainAgent/subagent/excludeDefaultComponents/tools)',
      evidencePath: 'resources/bin/language_server.exe',
      verdict: 'supported',
      detail:
        'Static binary inspection shows CodingAgentConfig fields exclude_default_components/agent_path/hooks_config and YAML tags mainAgent/subagent; agent docs list tools with native tool names.',
      fallback: 'If later versions stop parsing these fields, fall back to concise instructions plus .agents/hooks.json hard guards.',
    },
    {
      feature: '.agents/hooks.json PreToolUse/PostToolUse on Windows',
      evidencePath: 'resources/bin/language_server.exe',
      verdict: 'supported',
      detail:
        'Embedded hooks docs specify cmd /c on Windows (sh -c on Unix), cwd = hooks.json directory, strict protojson stdout; workspace PreToolUse honors explicit decision deny while malformed/unknown output fails open.',
      fallback: 'If hook configuration is ignored, keep concise prompts and manually verify tool list and invocation path.',
    },
    {
      feature: 'PostToolUse stdin result for overflow truncation',
      evidencePath: 'resources/bin/language_server.exe',
      verdict: 'unverified',
      detail:
        'Embedded docs state the hook does not receive the original result, but PostToolHookArgs proto contains a result string and PostToolHookResult contains overwriteResult; runtime population is unproven by read-only probe.',
      fallback: 'If runtime result is empty, hooks output {} without overwriting the result; use bounded read_manifest summaries and tool-layer limits.',
    },
    {
      feature: 'McpServerConfig timeoutSeconds: -1 unlimited',
      evidencePath: 'resources/bin/language_server.exe',
      verdict: 'unverified',
      detail:
        'McpServerConfig proto contains timeout_seconds, but -1 unlimited semantics are not proven end-to-end by static read-only probe.',
      fallback: 'Fall back to <=25s long-poll plus MCP progress heartbeats (existing scripts/hub-mcp-server.mjs implementation).',
    },
  ],
  degradationPlan: [
    'Keep workspace-level .agents/agents/dispatcher.md concise prompt (<400 tokens, Plan -> Escalation -> Final Reduce only).',
    'Keep .agents/hooks.json dual guards: PreToolUse deny_direct_io (AGY_DISPATCHER_GUARD=1 toggle) and PostToolUse truncate_result (over 3000 chars redact to .orchestrator/overflow with first 500 chars returned, always exit 0).',
    'While timeoutSeconds=-1 is unverified, use <=25s long-poll + progress heartbeats; modify only workspace-level .agents, never global ~/.gemini/config.',
  ],
};

export const ANTIGRAVITY_242_PROBE: BlindControlProbeReport = {
  targetVersion: '2.42.0',
  probeMode: 'read-only',
  probedAt: '2026-12-20',
  findings: [
    ...ANTIGRAVITY_241_PROBE.findings,
    {
      feature: 'app.asar dist/preload.js & dist/scriptJailLockdown.js runtime patch compatibility',
      evidencePath: 'resources/app.asar',
      verdict: 'supported',
      detail:
        'Static 2.42.0 diff vs 2.41.3 confirms dist/languageServer.js, dist/lsDefaults.js, dist/utils.js, and dist/authBootstrap.js are byte-identical; dist/preload.js adds computer-preview/fg-stage helpers and dist/scriptJailLockdown.js isolates dedicated script-jail workers without altering Hub contextBridge APIs, theme/WCV hooks, or language_server.exe CloudCode endpoint patching.',
      fallback: 'If later versions change dist/main.js or dist/preload.js injection anchors, deploy.mjs --check blocks before writing and requires updating runtime-patch.mjs first.',
    },
  ],
  degradationPlan: [...ANTIGRAVITY_241_PROBE.degradationPlan],
};

export const ANTIGRAVITY_CAPABILITY_PROBE: BlindControlProbeReport = {
  targetVersion: '>=2.41',
  probeMode: 'read-only',
  probedAt: '2026-12-20',
  findings: [...ANTIGRAVITY_242_PROBE.findings],
  degradationPlan: [...ANTIGRAVITY_242_PROBE.degradationPlan],
};

export const ANTIGRAVITY_CURRENT_PROBE: BlindControlProbeReport = ANTIGRAVITY_242_PROBE;

export const DISPATCHER_BLIND_CONTROL_CONFIG: DispatcherBlindControlConfig = {
  description: DISPATCHER_DESCRIPTION,
  mainAgent: true,
  subagent: false,
  excludeDefaultComponents: true,
  tools: DISPATCHER_ALLOWED_TOOLS,
  promptBudgetTokens: DISPATCHER_PROMPT_BUDGET_TOKENS,
  stages: DISPATCHER_STAGES,
  thinkingLevel: DISPATCHER_THINKING_LEVEL,
  leakGuards: DISPATCHER_LEAK_GUARDS,
};

/** Conservative mixed CJK/Latin estimate matching the collaboration metrics script. */
export function estimateDispatcherPromptTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[\u3000-\u9fff\uf900-\ufaff]/.test(ch)) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk + other / 3.8);
}

export function buildDispatcherSystemPrompt(): string {
  return DISPATCHER_SYSTEM_PROMPT;
}

export function isDispatcherToolAllowed(toolName: string): boolean {
  return (DISPATCHER_ALLOWED_TOOLS as readonly string[]).includes(toolName);
}
