/**
 * IDE worker candidate executor (REQ-056: TRAE desktop CDP + MCP callback),
 * split out of taskManager.ts (Strangler-Fig).
 */
import { randomUUID } from 'node:crypto';
import { TraeWorkerError } from '../ide/types';
import type { TaskResult } from '../taskManager';
import {
  TaskManagerError,
  captureCandidateBaseline,
  classifyFallbackError,
  guardDirtyWriteBeforeFallback,
  iso,
  metaFooter,
  shouldFallback,
  type AllowedPathFingerprint,
  type CandidateAttemptOutcome,
  type CandidateExecutionContext,
} from './fallbackGuard';

export async function runIdeCandidate(
  ctx: CandidateExecutionContext,
): Promise<CandidateAttemptOutcome> {
  const { task, request, candidate, freshProvider, nodeKey, controller } = ctx;
  const loop = ctx.loop;
  const signal = controller.signal;

  if (request.swarm || request.excludeIdeProviders) {
    const reason = `skipped: ${nodeKey} (swarm_ide_excluded)`;
    ctx.log(task.taskId, reason);
    loop.skippedReasons.push(reason);
    if (ctx.explicitSingleTarget) {
      throw new TaskManagerError(
        'SWARM_IDE_EXCLUDED',
        `Provider "${freshProvider.id}" is an IDE-type subagent and is excluded from Swarm mode.`,
        { status: 400, details: ctx.buildErrorDetails({ failed_candidate: nodeKey }) },
      );
    }
    return { type: 'continue' };
  }
  const ideWorker = ctx.traeWorker;
  if (!ideWorker) {
    const unavailable = new TaskManagerError(
      'TRAE_WORKER_UNAVAILABLE',
      'TRAE IDE worker manager is not available in this Hub runtime.',
      { status: 503 },
    );
    if (ctx.explicitSingleTarget) throw unavailable;
    loop.lastError = unavailable;
    loop.skippedReasons.push(`skipped: ${nodeKey} (trae_worker_unavailable)`);
    return { type: 'continue' };
  }
  if (ideWorker.isCoolingDown()) {
    const cooldownErr = new TraeWorkerError(
      'TRAE_WORKER_COOLDOWN',
      'TRAE IDE worker is cooling down; route to another provider.',
      { status: 429, errorCategory: 'rate_limit' },
    );
    if (ctx.explicitSingleTarget) {
      throw new TaskManagerError(
        'TRAE_WORKER_COOLDOWN',
        cooldownErr.message,
        {
          status: 429,
          details: ctx.buildErrorDetails({ failed_candidate: nodeKey, failure_kind: '429' }),
        },
      );
    }
    loop.lastError = cooldownErr;
    const reason = `skipped: ${nodeKey} (trae_cooldown)`;
    ctx.log(task.taskId, reason);
    loop.skippedReasons.push(reason);
    return { type: 'continue' };
  }
  loop.triedCandidates.push(nodeKey);
  ctx.log(task.taskId, `attempt: ${nodeKey} (ide/trae)`);
  loop.chosenProviderId = freshProvider.id;
  loop.chosenModelId = candidate.model.id;
  loop.chosenContextWindow = ctx.candidateWindow(candidate) || undefined;
  ctx.patchTask(task.taskId, { provider: freshProvider.id, model: candidate.model.id });
  ctx.beginTelemetry(freshProvider.id, candidate.model.id);
  let candidateBaseline: Map<string, AllowedPathFingerprint> | undefined;
  try {
    candidateBaseline = captureCandidateBaseline(ctx.isWriteTask, request.cwd, ctx.allowedPaths);
    const ideResult = await ideWorker.runTask({
      taskId: task.taskId,
      providerId: freshProvider.id,
      modelId: candidate.model.id,
      prompt: ctx.effectivePrompt,
      workspacePath: request.cwd ?? task.cwd ?? process.cwd(),
      allowedFiles: request.allowedPaths ?? request.files ?? [],
      ...(ctx.timeoutMs ? { timeoutMs: ctx.timeoutMs } : {}),
      signal,
      onProgress: (progress) => {
        ctx.log(
          task.taskId,
          `progress: ${progress.stage}${progress.note ? ` - ${progress.note}` : ''}`,
        );
        ctx.touchProgress();
      },
    });
    const usage = {
      input: ideResult.tokens?.input ?? 0,
      output: ideResult.tokens?.output ?? 0,
    };
    loop.lastUsage = usage;
    const spent = '0';
    const sessionId = request.session_id || randomUUID();
    ctx.telemetry?.updateActivity(ctx.activityId, {
      inputTokens: usage.input,
      outputTokens: usage.output,
    });
    const final: TaskResult = {
      taskId: task.taskId,
      text: ideResult.text || ideResult.summary || '',
      metaLine: '',
      provider: freshProvider.id,
      model: candidate.model.id,
      spent,
      tokens: usage,
      sessionId,
      compactionCount: 0,
      savedTokensEst: 0,
    };
    final.metaLine = metaFooter(final);
    ctx.patchTask(task.taskId, {
      status: 'completed',
      provider: freshProvider.id,
      model: candidate.model.id,
      spent,
      tokens: usage,
      sessionId,
      endedAt: iso(ctx.now()),
    });
    ctx.log(
      task.taskId,
      `completed: ${nodeKey} (ide/trae${ideResult.status === 'partial' ? ' partial' : ''})`,
    );
    return { type: 'result', result: final };
  } catch (error) {
    if (
      signal.aborted ||
      (error instanceof TraeWorkerError && error.code === 'ABORTED')
    ) {
      throw error;
    }
    guardDirtyWriteBeforeFallback({
      isWriteTask: ctx.isWriteTask,
      cwd: request.cwd,
      allowedPaths: ctx.allowedPaths,
      baseline: candidateBaseline,
      inflightKey: ctx.inflightKey,
      taskId: task.taskId,
      nodeKey,
      dirtyTargets: ctx.dirtyTargets,
      log: (line) => ctx.log(task.taskId, line),
      now: ctx.now,
    });
    const { kind, retryAfterSec } = classifyFallbackError(error);
    if (ctx.pinnedMode && ctx.noInternalFailover) {
      ctx.throwPinnedNoFailover(error, nodeKey, kind, retryAfterSec);
    }
    if (ctx.explicitSingleTarget || !shouldFallback(kind, ctx.fallbackOn)) throw error;
    loop.lastError = error;
    loop.fallbackFailuresInTask += 1;
    loop.lastFailedKey = nodeKey;
    const { cooldownSec, consecutiveFailures } = ctx.recordFailureCooldown(
      nodeKey,
      kind,
      retryAfterSec,
    );
    ctx.log(task.taskId, `cooldown: ${nodeKey} (${kind}, ${cooldownSec}s, streak=${consecutiveFailures})`);
    ctx.telemetry?.updateActivity(ctx.activityId, { retryIncrement: 1 });
    if (ctx.candidates[ctx.index + 1] && !signal.aborted) return { type: 'continue' };
    throw error;
  }
}
