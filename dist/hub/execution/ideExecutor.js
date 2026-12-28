"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.runIdeCandidate = runIdeCandidate;
/**
 * IDE worker candidate executor (REQ-056: TRAE desktop CDP + MCP callback),
 * split out of taskManager.ts (Strangler-Fig).
 */
const node_crypto_1 = require("node:crypto");
const types_1 = require("../ide/types");
const fallbackGuard_1 = require("./fallbackGuard");
async function runIdeCandidate(ctx) {
    const { task, request, candidate, freshProvider, nodeKey, controller } = ctx;
    const loop = ctx.loop;
    const signal = controller.signal;
    if (request.swarm || request.excludeIdeProviders) {
        const reason = `skipped: ${nodeKey} (swarm_ide_excluded)`;
        ctx.log(task.taskId, reason);
        loop.skippedReasons.push(reason);
        if (ctx.explicitSingleTarget) {
            throw new fallbackGuard_1.TaskManagerError('SWARM_IDE_EXCLUDED', `Provider "${freshProvider.id}" is an IDE-type subagent and is excluded from Swarm mode.`, { status: 400, details: ctx.buildErrorDetails({ failed_candidate: nodeKey }) });
        }
        return { type: 'continue' };
    }
    const ideWorker = ctx.traeWorker;
    if (!ideWorker) {
        const unavailable = new fallbackGuard_1.TaskManagerError('TRAE_WORKER_UNAVAILABLE', 'TRAE IDE worker manager is not available in this Hub runtime.', { status: 503 });
        if (ctx.explicitSingleTarget)
            throw unavailable;
        loop.lastError = unavailable;
        loop.skippedReasons.push(`skipped: ${nodeKey} (trae_worker_unavailable)`);
        return { type: 'continue' };
    }
    if (ideWorker.isCoolingDown()) {
        const cooldownErr = new types_1.TraeWorkerError('TRAE_WORKER_COOLDOWN', 'TRAE IDE worker is cooling down; route to another provider.', { status: 429, errorCategory: 'rate_limit' });
        if (ctx.explicitSingleTarget) {
            throw new fallbackGuard_1.TaskManagerError('TRAE_WORKER_COOLDOWN', cooldownErr.message, {
                status: 429,
                details: ctx.buildErrorDetails({ failed_candidate: nodeKey, failure_kind: '429' }),
            });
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
    let candidateBaseline;
    try {
        candidateBaseline = (0, fallbackGuard_1.captureCandidateBaseline)(ctx.isWriteTask, request.cwd, ctx.allowedPaths);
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
                ctx.log(task.taskId, `progress: ${progress.stage}${progress.note ? ` - ${progress.note}` : ''}`);
                ctx.touchProgress();
            },
        });
        const usage = {
            input: ideResult.tokens?.input ?? 0,
            output: ideResult.tokens?.output ?? 0,
        };
        loop.lastUsage = usage;
        const spent = '0';
        const sessionId = request.session_id || (0, node_crypto_1.randomUUID)();
        ctx.telemetry?.updateActivity(ctx.activityId, {
            inputTokens: usage.input,
            outputTokens: usage.output,
        });
        const final = {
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
        final.metaLine = (0, fallbackGuard_1.metaFooter)(final);
        ctx.patchTask(task.taskId, {
            status: 'completed',
            provider: freshProvider.id,
            model: candidate.model.id,
            spent,
            tokens: usage,
            sessionId,
            endedAt: (0, fallbackGuard_1.iso)(ctx.now()),
        });
        ctx.log(task.taskId, `completed: ${nodeKey} (ide/trae${ideResult.status === 'partial' ? ' partial' : ''})`);
        return { type: 'result', result: final };
    }
    catch (error) {
        if (signal.aborted ||
            (error instanceof types_1.TraeWorkerError && error.code === 'ABORTED')) {
            throw error;
        }
        (0, fallbackGuard_1.guardDirtyWriteBeforeFallback)({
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
        const { kind, retryAfterSec } = (0, fallbackGuard_1.classifyFallbackError)(error);
        if (ctx.pinnedMode && ctx.noInternalFailover) {
            ctx.throwPinnedNoFailover(error, nodeKey, kind, retryAfterSec);
        }
        if (ctx.explicitSingleTarget || !(0, fallbackGuard_1.shouldFallback)(kind, ctx.fallbackOn))
            throw error;
        loop.lastError = error;
        loop.fallbackFailuresInTask += 1;
        loop.lastFailedKey = nodeKey;
        const { cooldownSec, consecutiveFailures } = ctx.recordFailureCooldown(nodeKey, kind, retryAfterSec);
        ctx.log(task.taskId, `cooldown: ${nodeKey} (${kind}, ${cooldownSec}s, streak=${consecutiveFailures})`);
        ctx.telemetry?.updateActivity(ctx.activityId, { retryIncrement: 1 });
        if (ctx.candidates[ctx.index + 1] && !signal.aborted)
            return { type: 'continue' };
        throw error;
    }
}
//# sourceMappingURL=ideExecutor.js.map