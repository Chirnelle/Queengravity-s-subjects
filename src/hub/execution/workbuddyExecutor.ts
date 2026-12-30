/**
 * WorkBuddy CLI candidate executor (Strangler-Fig split from taskManager.ts).
 * Handles the WorkBuddy CLI attempt branch: profile lease, CLI invocation,
 * quota/ledger accounting, error classification and dirty-write fallback guard.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  CliSubagentError,
  normalizeWorkbuddyPermissionMode,
} from '../drivers/cliSubagent';
import { extractServerFreeQuotaFromText } from '../workbuddyFreeQuota';
import {
  findWorkbuddyRoutingModel,
  resolveWorkbuddySourceState,
  type WorkbuddyRoutingModelsBySource,
  type WorkbuddyRoutingModelsInput,
} from '../costRouter';
import {
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
  WORKBUDDY_SOURCE_IDS,
  normalizeLockedTarget,
  type HubState,
  type ProviderConfig,
  type WorkbuddySourceId,
} from '../types';
import {
  editionForSourceId,
  getWorkbuddyProfileDir,
  normalizeWorkbuddySourceId,
} from '../workbuddyProfiles';
import {
  DEFAULT_RESET_TIMEZONE_CN,
  DEFAULT_RESET_TIMEZONE_INTL,
  normalizeResetTimezone,
} from '../timezone';
import {
  workbuddyProfileLockKey,
  type WorkbuddyProfileLease,
} from '../workspaceLock';
import type { QuotaManager } from '../quota';
import type { WorkbuddyModelsManager } from '../workbuddyModels';
import type { HubStateStore } from '../stateStore';
import type { TaskResult } from '../taskManager';
import {
  TaskManagerError,
  captureCandidateBaseline,
  classifyFallbackError,
  classifyTerminalTaskError,
  errorStatus,
  guardDirtyWriteBeforeFallback,
  isFatalError,
  iso,
  metaFooter,
  pickThinking,
  shouldFallback,
  type AllowedPathFingerprint,
  type CandidateAttemptOutcome,
  type CandidateExecutionContext,
} from './fallbackGuard';

// ───────────────────────────── WorkBuddy helpers ─────────────────────────────

export function resolveWorkbuddyDriver(quota: QuotaManager, sourceId: WorkbuddySourceId) {
  const q = quota as unknown as {
    oauthCreditsBySource?: Partial<Record<WorkbuddySourceId, QuotaManager['oauthCredits']>>;
    getOAuthCredits?: (selector?: string) => QuotaManager['oauthCredits'];
  };
  const fromMap = q.oauthCreditsBySource?.[sourceId];
  if (fromMap) return fromMap;
  if (typeof q.getOAuthCredits === 'function') {
    try {
      const driver = q.getOAuthCredits(sourceId);
      if (driver) return driver;
    } catch {
      /* fall back to legacy CN driver */
    }
  }
  return quota.oauthCredits;
}

export function getWorkbuddyModelsManager(
  workbuddyModelsBySource: Partial<Record<WorkbuddySourceId, WorkbuddyModelsManager>> | undefined,
  workbuddyModels: WorkbuddyModelsManager | undefined,
  sourceId: WorkbuddySourceId,
): WorkbuddyModelsManager | undefined {
  const map = workbuddyModelsBySource as
    | Partial<Record<WorkbuddySourceId, WorkbuddyModelsManager>>
    | Map<WorkbuddySourceId, WorkbuddyModelsManager>
    | undefined;
  if (map) {
    if (typeof (map as Map<WorkbuddySourceId, WorkbuddyModelsManager>).get === 'function') {
      const found = (map as Map<WorkbuddySourceId, WorkbuddyModelsManager>).get(sourceId);
      if (found) return found;
    } else {
      const found = (map as Partial<Record<WorkbuddySourceId, WorkbuddyModelsManager>>)[sourceId];
      if (found) return found;
    }
  }
  if (sourceId === WORKBUDDY_SOURCE_CN && workbuddyModels) return workbuddyModels;
  return undefined;
}

export function getWorkbuddyRoutingModels(
  workbuddyModelsBySource: Partial<Record<WorkbuddySourceId, WorkbuddyModelsManager>> | undefined,
  workbuddyModels: WorkbuddyModelsManager | undefined,
  nowMs: number,
): WorkbuddyRoutingModelsInput | undefined {
  const bySource: WorkbuddyRoutingModelsBySource = {};
  let hasAny = false;
  for (const sourceId of WORKBUDDY_SOURCE_IDS) {
    const manager = getWorkbuddyModelsManager(workbuddyModelsBySource, workbuddyModels, sourceId);
    if (!manager) continue;
    try {
      const snapshot = manager.getSnapshot(nowMs);
      if (snapshot?.models?.length) {
        bySource[sourceId] = snapshot.models as unknown as WorkbuddyRoutingModelsBySource[string];
        hasAny = true;
      }
    } catch {
      /* best-effort snapshot lookup */
    }
  }
  return hasAny ? bySource : undefined;
}

export function resolveResetTimezone(
  sourceId: WorkbuddySourceId,
  state: HubState,
  provider: ProviderConfig | undefined,
  manager: WorkbuddyModelsManager | undefined,
): string {
  const fallback =
    sourceId === WORKBUDDY_SOURCE_INTL
      ? DEFAULT_RESET_TIMEZONE_INTL
      : DEFAULT_RESET_TIMEZONE_CN;
  const sourceState = resolveWorkbuddySourceState(state, sourceId);
  const candidate =
    sourceState?.resetTimezone ??
    provider?.resetTimezone ??
    (typeof manager?.getResetTimezone === 'function' ? manager.getResetTimezone() : undefined);
  return normalizeResetTimezone(candidate, fallback);
}

export function isCliTarget(store: HubStateStore, target: string, tier?: string): boolean {
  const normalized = normalizeWorkbuddySourceId(target);
  if (
    normalized ||
    target === 'workbuddy_cli' ||
    target.startsWith('workbuddy:') ||
    target.startsWith('wb-cn:') ||
    target.startsWith('wb-intl:') ||
    target.startsWith('cn:') ||
    target.startsWith('intl:')
  ) {
    return true;
  }
  if (!tier) return false;
  const tiers = store.getConfigs().tiers.tiers;
  const tierConfig = tiers[tier] ?? tiers[normalizeLockedTarget(tier)];
  return (
    tierConfig?.chain.some(
      (entry) =>
        entry === 'workbuddy_cli' ||
        entry.startsWith('workbuddy:') ||
        entry.startsWith('wb-cn:') ||
        entry.startsWith('wb-intl:') ||
        normalizeWorkbuddySourceId(entry.split(':')[0]) !== null,
    ) === true
  );
}

// ───────────────────────────── CLI candidate execution ─────────────────────────────

export async function runWorkbuddyCliCandidate(
  ctx: CandidateExecutionContext,
): Promise<CandidateAttemptOutcome> {
  const sourceId = ctx.effectiveSourceId;
  if (!sourceId) return { type: 'continue' };
  const { task, request, candidate, freshProvider, freshState, nodeKey, controller } = ctx;
  const loop = ctx.loop;
  const signal = controller.signal;

  const wb = resolveWorkbuddySourceState(freshState, sourceId) ?? freshState.workbuddy;
  const driver = resolveWorkbuddyDriver(ctx.quota, sourceId);
  const manager = getWorkbuddyModelsManager(ctx.workbuddyModelsBySource, ctx.workbuddyModels, sourceId);
  const edition = editionForSourceId(sourceId);
  const resetTimezone = resolveResetTimezone(sourceId, freshState, freshProvider, manager);
  const profileDir = ctx.hubDir ? getWorkbuddyProfileDir(ctx.hubDir, sourceId) : undefined;
  const cliModel =
    candidate.model.id || ctx.decision.modelId || request.workbuddy_model || wb.selectedModel || 'workbuddy-default';
  const permissionMode =
    normalizeWorkbuddyPermissionMode(request.permission_mode) ??
    normalizeWorkbuddyPermissionMode(wb.permissionMode) ??
    'acceptEdits';
  const attemptNow = ctx.now();
  const attemptRoutingModels = getWorkbuddyRoutingModels(ctx.workbuddyModelsBySource, ctx.workbuddyModels, attemptNow);
  const wbModelMeta = findWorkbuddyRoutingModel(cliModel, attemptRoutingModels, sourceId);
  const isFreeModel = wbModelMeta
    ? wbModelMeta.multiplier === 0 ||
      wbModelMeta.badge === 'free_now' ||
      Boolean((wbModelMeta as { freeQuota?: unknown } | undefined)?.freeQuota) ||
      wbModelMeta.freeQuotaMode !== undefined
    : sourceId === WORKBUDDY_SOURCE_CN
      ? cliModel === 'Hy4 flash' || cliModel === 'hy4flash-free'
      : false;
  const explicitWorkbuddyLock =
    !freshState.routing.allowAgentPickEngine ||
    ctx.explicitLock ||
    ctx.explicitSingleTarget ||
    ctx.cliSingleLock ||
    Boolean(request.workbuddy_model) ||
    Boolean(request.engine && isCliTarget(ctx.store, request.engine));
  const modelExhaustedNow =
    wbModelMeta?.exhaustedToday === true &&
    (!wbModelMeta.resetAt ||
      !Number.isFinite(Date.parse(wbModelMeta.resetAt)) ||
      attemptNow < Date.parse(wbModelMeta.resetAt));
  const lockWarning = ctx.explicitSingleTarget
    ? ctx.decision.warning ??
      candidate.warning ??
      (modelExhaustedNow && explicitWorkbuddyLock ? 'free_quota_exhausted_override' : undefined)
    : candidate.warning ??
      (modelExhaustedNow && explicitWorkbuddyLock ? 'free_quota_exhausted_override' : undefined);

  if (lockWarning) {
    ctx.log(task.taskId, `warning: ${lockWarning} ${sourceId}:${cliModel}`);
    ctx.store.emitFlash({
      kind: 'warning',
      text: `WorkBuddy explicit lock warning (${lockWarning}) for ${sourceId}:${cliModel}`,
      provider: 'workbuddy',
      providerId: sourceId,
      sourceId,
      edition,
      model: cliModel,
    });
  }

  const effectiveProfileDir =
    profileDir ??
    path.join(
      os.homedir(),
      '.workbuddy-hub',
      'profiles',
      edition === 'intl' ? 'wb-intl' : 'wb-cn',
    );
  const profileLockKey = workbuddyProfileLockKey({
    edition,
    profileDir: effectiveProfileDir,
  });
  const preLease = ctx.profileLock.tryAcquire(profileLockKey, task.taskId, {
    retryAfterMs: 30_000,
    providerId: sourceId,
  });
  if (!preLease.ok) {
    const busy = preLease as unknown as { holderTaskId: string; retryAfterMs?: number };
    const busyError = new TaskManagerError(
      'WORKBUDDY_PROFILE_BUSY',
      `WorkBuddy profile is busy (held by task ${busy.holderTaskId}); wait, switch edition/account, or run directly.`,
      {
        status: 409,
        details: ctx.buildErrorDetails({
          holderTaskId: busy.holderTaskId,
          retryAfterMs: busy.retryAfterMs ?? 30_000,
          hint: 'Wait for the active WorkBuddy task to finish, or switch WorkBuddy edition/account.',
          edition,
          sourceId,
          busyChannels: ctx.profileLock.listBusy(ctx.now()),
        }),
      },
    );
    if (ctx.pinnedMode && ctx.noInternalFailover) {
      ctx.log(
        task.taskId,
        `blocked: WORKBUDDY_PROFILE_BUSY (${sourceId}, holder=${busy.holderTaskId})`,
      );
      ctx.throwPinnedNoFailover(
        busyError,
        `${sourceId}:${cliModel}`,
        'profile_busy',
        Math.max(1, Math.ceil((busy.retryAfterMs ?? 30_000) / 1000)),
        'WORKBUDDY_PROFILE_BUSY',
        { provider: sourceId, holderTaskId: busy.holderTaskId },
      );
    }
    if (!ctx.explicitSingleTarget) {
      const reason = `skipped: ${sourceId}:${cliModel} (profile_busy_avoided, holder=${busy.holderTaskId})`;
      ctx.log(task.taskId, reason);
      loop.skippedReasons.push(reason);
      loop.lastError = busyError;
      return { type: 'continue' };
    }
    ctx.log(
      task.taskId,
      `blocked: WORKBUDDY_PROFILE_BUSY (${sourceId}, holder=${busy.holderTaskId})`,
    );
    throw busyError;
  }

  loop.chosenProviderId = sourceId;
  loop.chosenModelId = cliModel;
  loop.chosenContextWindow = ctx.candidateWindow(candidate) || undefined;
  ctx.patchTask(task.taskId, { provider: sourceId, ...(cliModel ? { model: cliModel } : {}) });
  ctx.beginTelemetry(sourceId, cliModel);
  loop.triedCandidates.push(nodeKey);
  ctx.log(task.taskId, `attempt: ${sourceId}:${cliModel} (cli)`);
  const compactionConfig = ctx.getEffectiveCompaction(request.compaction);

  let attemptSessionId: string | undefined = request.session_id;
  let profileLease: WorkbuddyProfileLease | undefined = preLease as WorkbuddyProfileLease;
  let candidateBaseline: Map<string, AllowedPathFingerprint> | undefined;
  try {
    let progressPrev = { input: 0, output: 0, cached: 0 };
    const wbMaxTurns =
      typeof wb.maxTurns === 'number' && Number.isFinite(wb.maxTurns) && wb.maxTurns > 0
        ? Math.floor(wb.maxTurns)
        : undefined;
    const cliTurnCandidates = [ctx.effectiveMaxTurns, wbMaxTurns].filter(
      (value): value is number => typeof value === 'number' && value >= 1,
    );
    const cliMaxTurns = cliTurnCandidates.length > 0 ? Math.min(...cliTurnCandidates) : undefined;
    candidateBaseline = captureCandidateBaseline(ctx.isWriteTask, request.cwd, ctx.allowedPaths);
    const cliResult = await ctx.runCliTask({
      prompt: ctx.effectivePrompt,
      ...(ctx.context ? { context: ctx.context } : {}),
      ...(request.cwd ? { cwd: request.cwd } : {}),
      ...(cliModel ? { model: cliModel } : {}),
      permissionMode,
      ...(cliMaxTurns !== undefined ? { maxTurns: cliMaxTurns } : {}),
      ...(request.session_id ? { resumeSessionId: request.session_id } : {}),
      ...(wb.creditFuseLimit > 0 ? { creditFuseLimit: wb.creditFuseLimit } : {}),
      ...(ctx.timeoutMs ? { timeoutMs: ctx.timeoutMs } : {}),
      compaction: compactionConfig,
      signal,
      ...(ctx.cliBinary ? { binary: ctx.cliBinary } : {}),
      sourceId,
      edition,
      resetTimezone,
      ...(profileDir ? { profileDir } : {}),
      ...(ctx.hubDir ? { hubDir: ctx.hubDir } : {}),
      onProgress: (info) => {
        ctx.touchProgress();
        const t = info.totals;
        const cur = {
          input: Math.max(0, t.input),
          output: Math.max(0, t.output),
          cached: Math.max(0, t.cached),
        };
        const reset =
          cur.input < progressPrev.input ||
          cur.output < progressPrev.output ||
          cur.cached < progressPrev.cached;
        const base = reset ? { input: 0, output: 0, cached: 0 } : progressPrev;
        const dInput = Math.max(0, cur.input - base.input);
        const dOutput = Math.max(0, cur.output - base.output);
        const dCached = Math.max(0, cur.cached - base.cached);
        const dMiss = Math.max(
          0,
          Math.max(0, cur.input - cur.cached) - Math.max(0, base.input - base.cached),
        );
        progressPrev = cur;
        ctx.telemetry?.updateActivity(ctx.activityId, {
          ...(dInput > 0 ? { inputTokens: dInput } : {}),
          ...(dOutput > 0 ? { outputTokens: dOutput } : {}),
          ...(dCached > 0 ? { cacheHitTokens: dCached } : {}),
          ...(dMiss > 0 ? { cacheMissTokens: dMiss } : {}),
          ...(dInput + dOutput > 0 ? { totalTokens: dInput + dOutput } : {}),
        });
        if (info.sessionId) {
          attemptSessionId = info.sessionId;
          ctx.patchTask(task.taskId, { sessionId: info.sessionId });
        }
      },
    });

    const usage = {
      input: cliResult.usage.input,
      output: cliResult.usage.output,
      ...(cliResult.usage.cached > 0 ? { cached: cliResult.usage.cached } : {}),
      ...(cliResult.usage.reasoning > 0 ? { reasoning: cliResult.usage.reasoning } : {}),
    };
    loop.lastUsage = usage;
    loop.lastThinking = pickThinking(cliResult);

    const creditsUsed = cliResult.usage.creditsUsed;
    const quotaWithLedger = ctx.quota as unknown as {
      recordWorkbuddyJsonlUsage?: (
        profileDir: string,
        sessionId: string | undefined,
        sourceId?: string,
      ) => {
        summary: { totals: { actualCredits: number } };
        result: { creditSource: string };
      };
    };
    const ledgerSessionId = cliResult.sessionId || attemptSessionId || request.session_id;
    if (ledgerSessionId) attemptSessionId = ledgerSessionId;
    const ledgerOutcome =
      profileDir && typeof quotaWithLedger.recordWorkbuddyJsonlUsage === 'function'
        ? quotaWithLedger.recordWorkbuddyJsonlUsage(profileDir, ledgerSessionId, sourceId)
        : undefined;
    const ledgerUsed = ledgerOutcome?.result.creditSource === 'jsonl_ledger';
    const effectiveCreditsUsed = ledgerUsed
      ? (ledgerOutcome?.summary.totals.actualCredits ?? 0)
      : creditsUsed;
    if (effectiveCreditsUsed > 0) {
      loop.lastCreditsSpent = effectiveCreditsUsed;
    } else if (cliResult.usage.costUsd > 0) {
      loop.lastCostUsd = cliResult.usage.costUsd;
    }
    const resolvedModel = cliModel || cliResult.model;
    try {
      const observedModel = cliResult.model || cliModel;
      if (observedModel) {
        manager?.recordObservedModel(observedModel);
      }
    } catch {
      /* model observation is best-effort */
    }
    if (!ledgerUsed) {
      ctx.quota.recordWorkbuddyCredits(
        creditsUsed,
        cliResult.freeQuota
          ? {
              freeQuota: {
                remainingPercent: cliResult.freeQuota.remainingPercent,
                ...(cliResult.freeQuota.used !== undefined
                  ? { used: cliResult.freeQuota.used }
                  : {}),
                ...(cliResult.freeQuota.limit !== undefined
                  ? { limit: cliResult.freeQuota.limit }
                  : {}),
              },
            }
          : undefined,
        sourceId,
      );
      if (creditsUsed > 0) {
        driver.deductPackageCredits(creditsUsed);
      }
    }
    driver.recordDailyUsage({
      inputTokens: cliResult.usage.input,
      cacheReadTokens: cliResult.usage.cached,
      cacheWriteTokens: cliResult.usage.cacheWrite ?? 0,
      outputTokens: cliResult.usage.output,
      estimatedCreditsSpent: ledgerUsed ? 0 : creditsUsed,
    });
    driver.healCredentialHealth();

    // Contract UI v3.4 §1 — dual-signal decoupled free-quota accounting.
    if (cliResult.freeQuotaFieldEntries?.length) {
      driver.recordFreeQuotaFieldEntries('stream_json', cliResult.freeQuotaFieldEntries);
    }
    const freeQuotaRun = driver.recordFreeQuotaRun(
      resolvedModel,
      {
        creditsUsed,
        requests: 1,
        inputTokens: cliResult.usage.input,
        cacheReadTokens: cliResult.usage.cached,
        outputTokens: cliResult.usage.output,
        isFreeModel,
      },
      ctx.now(),
    );
    if (cliResult.serverFreeQuota) {
      driver.applyFreeQuotaServerExtraction(
        resolvedModel,
        cliResult.serverFreeQuota,
        ctx.now(),
      );
    }

    const spent =
      effectiveCreditsUsed > 0
        ? `${Number.isInteger(effectiveCreditsUsed) ? effectiveCreditsUsed : effectiveCreditsUsed.toFixed(2)} credits`
        : cliResult.usage.costUsd > 0
          ? `$${cliResult.usage.costUsd.toFixed(4)}`
          : '0 credits';
    const sessionId = cliResult.sessionId || attemptSessionId || request.session_id || randomUUID();
    const compactionCount = Math.max(0, Math.floor(cliResult.compactionCount ?? 0));
    const savedTokensEst = Math.max(0, Math.floor(cliResult.savedTokensEst ?? 0));
    if (compactionCount > 0) {
      ctx.log(task.taskId, `compaction: count=${compactionCount} saved~${savedTokensEst} tokens`);
    }

    if (freeQuotaRun?.signal === 'credit_fallback_detected') {
      // Temporary daily fallback: kick out of today's free_first, never strip free_now.
      ctx.log(task.taskId, `free-quota: credit_fallback_detected (${resolvedModel})`);
      ctx.store.emitFlash({
        kind: 'fallback',
        text: `free_quota_exhausted_fallback (${resolvedModel})`,
        provider: 'workbuddy',
        providerId: sourceId,
        sourceId,
        edition,
        model: resolvedModel,
      });
    } else if (freeQuotaRun?.signal === 'multiplier_drift') {
      const drift = manager?.verifyMultiplierDrift(resolvedModel, creditsUsed);
      if (drift?.drifted) {
        ctx.store.emitFlash({
          kind: 'warning',
          text: drift.reason ?? `Multiplier drift detected for ${resolvedModel}`,
          provider: 'workbuddy',
          providerId: sourceId,
          sourceId,
          edition,
          model: resolvedModel,
        });
      }
    }

    const final: TaskResult = {
      taskId: task.taskId,
      text: cliResult.text,
      metaLine: '',
      provider: sourceId,
      model: resolvedModel,
      spent,
      tokens: usage,
      sessionId,
      ...(lockWarning ? { warning: lockWarning } : {}),
      compactionCount,
      savedTokensEst,
    };
    final.metaLine = metaFooter(final);
    ctx.patchTask(task.taskId, {
      status: 'completed',
      provider: sourceId,
      model: resolvedModel,
      spent,
      spentCredits: effectiveCreditsUsed,
      creditSource: ledgerUsed ? 'jsonl_ledger' : 'jsonl_missing',
      tokens: usage,
      sessionId,
      compactionCount,
      savedTokensEst,
      endedAt: iso(ctx.now()),
    });
    ctx.log(task.taskId, `completed: ${sourceId}:${resolvedModel} spent=${spent}`);
    return { type: 'result', result: final };
  } catch (error) {
    if (error instanceof TaskManagerError && error.code === 'WORKBUDDY_PROFILE_BUSY') throw error;
    if (error instanceof CliSubagentError) {
      const quotaWithLedger = ctx.quota as unknown as {
        recordWorkbuddyJsonlUsage?: (
          profileDir: string,
          sessionId: string | undefined,
          sourceId?: string,
        ) => {
          summary: { totals: { actualCredits: number } };
          result: { creditSource: string };
        };
      };
      const errSessionId = error.sessionId || attemptSessionId || request.session_id;
      if (errSessionId) attemptSessionId = errSessionId;
      const ledgerOutcomeErr =
        profileDir && typeof quotaWithLedger.recordWorkbuddyJsonlUsage === 'function'
          ? quotaWithLedger.recordWorkbuddyJsonlUsage(profileDir, errSessionId, sourceId)
          : undefined;
      const ledgerUsedErr = ledgerOutcomeErr?.result.creditSource === 'jsonl_ledger';
      if (!ledgerUsedErr && error.usage && error.usage.creditsUsed > 0) {
        ctx.quota.recordWorkbuddyCredits(error.usage.creditsUsed, undefined, sourceId);
      }
      if (ledgerUsedErr) {
        const ledgerErrCredits = ledgerOutcomeErr?.summary.totals.actualCredits ?? 0;
        if (ledgerErrCredits > 0) loop.lastCreditsSpent = ledgerErrCredits;
        ctx.patchTask(task.taskId, {
          ...(errSessionId ? { sessionId: errSessionId } : {}),
          creditSource: 'jsonl_ledger',
          spentCredits: ledgerErrCredits,
          spent: `${Number.isInteger(ledgerErrCredits) ? ledgerErrCredits : ledgerErrCredits.toFixed(2)} credits`,
        });
      } else {
        ctx.patchTask(task.taskId, {
          ...(errSessionId ? { sessionId: errSessionId } : {}),
          creditSource: 'jsonl_missing',
        });
      }
      const errNow = ctx.now();
      const errExtraction =
        error.freeQuotaExtraction ??
        extractServerFreeQuotaFromText(error.message || '', {
          source: 'error_text',
          modelId: cliModel,
          nowMs: errNow,
          resetTimezone,
        });
      if (error.freeQuotaFieldEntries?.length) {
        driver.recordFreeQuotaFieldEntries('error_text', error.freeQuotaFieldEntries);
      }
      if (errExtraction) {
        const hardLimitRun = driver.recordFreeQuotaHardLimit(cliModel, errExtraction, {
          nowMs: errNow,
          isFreeModel,
          ...(error.usage
            ? {
                usage: {
                  requests: 1,
                  inputTokens: error.usage.input,
                  cacheReadTokens: error.usage.cached,
                  outputTokens: error.usage.output,
                },
              }
            : {}),
        });
        if (hardLimitRun?.signal === 'hard_limit_error') {
          ctx.log(task.taskId, `free-quota: hard_limit_error (${cliModel})`);
          ctx.store.emitFlash({
            kind: 'warning',
            text: `free-quota hard_limit_error (${cliModel})`,
            provider: 'workbuddy',
            providerId: sourceId,
            sourceId,
            edition,
            model: cliModel,
          });
        }
      }
      if (error.usage) {
        loop.lastUsage = {
          input: error.usage.input,
          output: error.usage.output,
          ...(error.usage.cached > 0 ? { cached: error.usage.cached } : {}),
          ...(error.usage.reasoning > 0 ? { reasoning: error.usage.reasoning } : {}),
        };
      }
      if (error.code === 'CREDIT_FUSE_TRIPPED') {
        ctx.store.emitFlash({
          kind: 'fuse',
          text: error.message,
          provider: 'workbuddy',
          providerId: sourceId,
          sourceId,
          edition,
          model: cliModel,
        });
      }
      if (error.errorCategory === 'auth_expired' || error.code === 'AUTH_ERROR') {
        ctx.recordWorkbuddyAuthFailure(sourceId, {
          state: 'auth_expired',
          verifiedAt: null,
          lastAuthError: error.message,
          lastErrorCode: error.code,
        });
        driver.pauseCredentialHealth(error.message, error.code);
      } else if (
        error.errorCategory === 'account_restricted' ||
        error.code === 'ACCOUNT_RESTRICTED'
      ) {
        const restrictedCode: string | number =
          /\b11140\b/.test(error.message ?? '') || String(error.code) === '11140'
            ? 11140
            : error.code;
        ctx.recordWorkbuddyAuthFailure(sourceId, {
          state: 'account_restricted',
          verifiedAt: null,
          lastAuthError: error.message,
          lastErrorCode: restrictedCode,
        });
        driver.pauseCredentialHealth(error.message, restrictedCode);
      } else if (error.errorCategory === 'pro_required') {
        driver.setModelCooldown(cliModel, 24 * 3600_000, 'pro_required');
      } else if (error.errorCategory === 'model_rate_limited') {
        driver.setModelCooldown(cliModel, 10 * 60_000, 'model_rate_limited');
      } else if (
        error.errorCategory === 'quota_exhausted' ||
        error.code === 'QUOTA_EXHAUSTED'
      ) {
        driver.setModelCooldown(cliModel, 10 * 60_000, 'quota_exhausted');
      }
    }
    if (!signal.aborted) {
      const status = errorStatus(error);
      ctx.telemetry?.recordProviderError(ctx.activityId, {
        ...(status !== undefined ? { status } : {}),
        message: error instanceof Error ? error.message : String(error),
        ...(isFatalError(error) ? { fatal: true } : {}),
      });
    }
    if (
      signal.aborted ||
      (error instanceof CliSubagentError &&
        (error.code === 'ABORTED' || error.code === 'CREDIT_FUSE_TRIPPED'))
    ) {
      throw error;
    }
    // P0 dirty-write guard: never blind-fallback to the next provider when this
    // failed write candidate already changed allowed files on disk.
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
    const terminal = classifyTerminalTaskError(error);
    if (terminal) {
      if (
        terminal.kind === 'max_turns' &&
        !ctx.explicitSingleTarget &&
        !ctx.pinnedMode &&
        !signal.aborted
      ) {
        const next = ctx.candidates[ctx.index + 1];
        if (next) {
          const nextSource =
            (next.workbuddySource ? normalizeWorkbuddySourceId(next.workbuddySource) : undefined) ??
            ctx.resolveSourceIdForProvider(next.provider, next.provider.id);
          loop.lastError = error;
          ctx.log(
            task.taskId,
            `max-turns fallback: ${nodeKey} -> ${next.nodeKey} (no cooldown)`,
          );
          ctx.store.emitFlash({
            kind: 'fallback',
            text: `Fallback ${nodeKey} -> ${next.nodeKey} (max_turns)`,
            provider: nextSource ?? next.provider.id,
            ...(nextSource
              ? {
                  providerId: nextSource,
                  sourceId: nextSource,
                  edition: editionForSourceId(nextSource),
                }
              : {}),
            model: next.model.id,
          });
          ctx.telemetry?.updateActivity(ctx.activityId, { retryIncrement: 1 });
          return { type: 'continue' };
        }
      }
      ctx.log(task.taskId, `fail-fast: ${terminal.kind} (${nodeKey})`);
      throw new TaskManagerError(terminal.code, terminal.message, {
        status: 422,
        details: ctx.buildErrorDetails({
          failed_candidate: nodeKey,
          failure_kind: terminal.kind,
        }),
      });
    }
    const { kind, retryAfterSec } = classifyFallbackError(error);
    if (kind === 'context') {
      const failedWindow = ctx.candidateWindow(candidate);
      loop.contextWindowFloor = Math.max(loop.contextWindowFloor ?? 0, failedWindow);
      loop.contextFailure = { nodeKey, contextWindow: failedWindow };
      loop.lastError = error;
      const hasLarger = ctx.candidates
        .slice(ctx.index + 1)
        .some((next) => ctx.candidateWindow(next) > loop.contextWindowFloor!);
      if (!hasLarger) {
        ctx.log(task.taskId, `fail-fast: context_too_large (${nodeKey}, window=${failedWindow})`);
        throw ctx.contextTooLargeError(loop.contextFailure);
      }
      ctx.log(
        task.taskId,
        `context escalation: ${nodeKey} (window=${failedWindow}) -> larger window only`,
      );
      ctx.telemetry?.updateActivity(ctx.activityId, { retryIncrement: 1 });
      return { type: 'continue' };
    }
    if (ctx.pinnedMode && ctx.noInternalFailover) {
      ctx.throwPinnedNoFailover(error, nodeKey, kind, retryAfterSec);
    }
    if (ctx.explicitSingleTarget || !shouldFallback(kind, ctx.fallbackOn)) throw error;
    loop.lastError = error;
    loop.fallbackFailuresInTask += 1;
    const cooldownKey = nodeKey;
    const { cooldownSec, consecutiveFailures } = ctx.recordFailureCooldown(
      cooldownKey,
      kind,
      retryAfterSec,
    );
    ctx.store.emitFlash({
      kind: 'fallback',
      text: `Cooling down ${cooldownKey} (${kind}, ${cooldownSec}s, #${consecutiveFailures})`,
      provider: cooldownKey.split(':')[0],
      providerId: sourceId,
      sourceId,
      edition,
    });
    ctx.log(task.taskId, `cooldown: ${cooldownKey} (${kind}, ${cooldownSec}s, streak=${consecutiveFailures})`);
    ctx.telemetry?.updateActivity(ctx.activityId, { retryIncrement: 1 });
    const next = ctx.candidates[ctx.index + 1];
    if (next && !signal.aborted) {
      const nextSource =
        (next.workbuddySource ? normalizeWorkbuddySourceId(next.workbuddySource) : undefined) ??
        ctx.resolveSourceIdForProvider(next.provider, next.provider.id);
      ctx.store.emitFlash({
        kind: 'fallback',
        text: `Fallback ${cooldownKey} -> ${next.nodeKey} (${kind})`,
        provider: nextSource ?? next.provider.id,
        ...(nextSource
          ? {
              providerId: nextSource,
              sourceId: nextSource,
              edition: editionForSourceId(nextSource),
            }
          : {}),
        model: next.model.id,
      });
      ctx.log(task.taskId, `fallback: ${cooldownKey} -> ${next.nodeKey} (${kind})`);
      ctx.telemetry?.updateActivity(ctx.activityId, { retryIncrement: 1 });
      return { type: 'continue' };
    }
    throw error;
  } finally {
    profileLease?.release();
  }
}
