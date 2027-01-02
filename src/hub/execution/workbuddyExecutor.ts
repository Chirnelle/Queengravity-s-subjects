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
import {
  extractServerFreeQuotaFromText,
  isWorkBuddyDailyQuotaExhaustedError,
  parseWorkBuddyResetTimestamp,
} from '../workbuddyFreeQuota';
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

// ───────────────────────────── Account slot acquisition ─────────────────────────────

type ProviderAccountsStore = NonNullable<CandidateExecutionContext['providerAccounts']>;

export type IdleWorkbuddyAccountSlotResult =
  | { ok: true; lease: WorkbuddyProfileLease; profileDir?: string; accountKey?: string }
  | { ok: false; holderTaskId: string; retryAfterMs?: number };

/**
 * Acquire an idle per-profileDir WorkBuddy lock slot across managed provider accounts.
 * When `providerAccounts` is absent (or has no authenticated managed accounts for the
 * source), falls back to the single default slot keyed by the legacy effective profile
 * directory so existing behavior stays 100% backwards-compatible.
 */
export function acquireIdleWorkbuddyAccountSlot(params: {
  profileLock: CandidateExecutionContext['profileLock'];
  providerAccounts?: ProviderAccountsStore;
  sourceId: WorkbuddySourceId;
  edition: string;
  taskId: string;
  defaultProfileDir?: string;
  nowMs?: number;
}): IdleWorkbuddyAccountSlotResult {
  const { profileLock, providerAccounts, sourceId, edition, taskId, defaultProfileDir, nowMs } = params;
  type Slot = { profileDir?: string; lockProfileDir?: string; accountKey?: string };
  const slots: Slot[] = [];

  if (providerAccounts) {
    try {
      const pid = sourceId as unknown as Parameters<ProviderAccountsStore['getActiveAccount']>[0];
      const active = providerAccounts.getActiveAccount(pid);
      const all = providerAccounts.listAccounts().filter(
        (a) => String(a.providerId) === String(sourceId),
      );
      const ordered = active ? [active, ...all.filter((a) => a.accountKey !== active.accountKey)] : all;
      for (const acc of ordered) {
        try {
          const env = providerAccounts.resolveAccountCliEnv(pid, acc.accountKey) as unknown as {
            profileDir?: string;
            hasProfileAuth?: boolean;
            accountKey?: string;
          };
          if (env?.profileDir && env.hasProfileAuth === true) {
            slots.push({
              profileDir: env.profileDir,
              lockProfileDir: env.profileDir,
              accountKey: env.accountKey ?? acc.accountKey,
            });
          }
        } catch {
          /* skip individual account resolution errors */
        }
      }
    } catch {
      /* best-effort account discovery; fall back to the default slot */
    }
  }

  if (slots.length === 0) {
    const effectiveDefault =
      defaultProfileDir ??
      path.join(
        os.homedir(),
        '.workbuddy-hub',
        'profiles',
        edition === 'intl' ? 'wb-intl' : 'wb-cn',
      );
    slots.push({ profileDir: defaultProfileDir, lockProfileDir: effectiveDefault });
  }

  let firstBusy: { holderTaskId: string; retryAfterMs?: number } | undefined;
  for (const slot of slots) {
    const res = profileLock.tryAcquire(
      workbuddyProfileLockKey({ edition, profileDir: slot.lockProfileDir }),
      taskId,
      {
        retryAfterMs: 30_000,
        providerId: sourceId,
        ...(slot.accountKey ? { accountKey: slot.accountKey } : {}),
        ...(nowMs !== undefined ? { nowMs } : {}),
      },
    );
    if (res.ok) {
      return {
        ok: true,
        lease: res as WorkbuddyProfileLease,
        ...(slot.profileDir ? { profileDir: slot.profileDir } : {}),
        ...(slot.accountKey ? { accountKey: slot.accountKey } : {}),
      };
    }
    const busy = res as unknown as { holderTaskId: string; retryAfterMs?: number };
    if (!firstBusy) firstBusy = busy;
  }
  return { ok: false, ...(firstBusy ?? { holderTaskId: 'unknown' }) };
}

// ───────────────────────────── CLI candidate execution ─────────────────────────────

const WORKBUDDY_CREDITS_DEEPSEEK_FALLBACKS = [
  'deepseek-v4.1-flash',
  'deepseek-v4-flash',
  'deepseek-v4-pro',
] as const;

/** Returns false only when `wb` explicitly reports zero (or negative) credits. */
function hasWorkBuddyCreditsRemaining(wb: any): boolean {
  if (!wb) return true;
  for (const field of ['officialCredits', 'creditsRemaining'] as const) {
    const value = (wb as Record<string, unknown>)[field];
    if (typeof value === 'number' && Number.isFinite(value) && value <= 0) return false;
  }
  return true;
}

function pickWorkBuddyDeepSeekCreditsModel(wb: any, driver: any, nowMs: number): string | undefined {
  void wb;
  let cooled = 0;
  for (const model of WORKBUDDY_CREDITS_DEEPSEEK_FALLBACKS) {
    if (driver?.isModelCoolingDown?.(model, nowMs) === true) {
      cooled += 1;
      continue;
    }
    return model;
  }
  return cooled >= WORKBUDDY_CREDITS_DEEPSEEK_FALLBACKS.length
    ? undefined
    : WORKBUDDY_CREDITS_DEEPSEEK_FALLBACKS[0];
}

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
  let cliModel =
    candidate.model.id || ctx.decision.modelId || request.workbuddy_model || wb.selectedModel || 'workbuddy-default';
  const permissionMode =
    normalizeWorkbuddyPermissionMode(request.permission_mode) ??
    normalizeWorkbuddyPermissionMode(wb.permissionMode) ??
    'acceptEdits';
  const attemptNow = ctx.now();
  const attemptRoutingModels = getWorkbuddyRoutingModels(ctx.workbuddyModelsBySource, ctx.workbuddyModels, attemptNow);
  const wbModelMeta = findWorkbuddyRoutingModel(cliModel, attemptRoutingModels, sourceId);
  let isFreeModel = wbModelMeta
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
  if (
    isFreeModel &&
    (modelExhaustedNow || driver?.isModelCoolingDown?.(cliModel, ctx.now()) === true) &&
    hasWorkBuddyCreditsRemaining(wb)
  ) {
    const dsFallback = pickWorkBuddyDeepSeekCreditsModel(wb, driver, ctx.now());
    if (dsFallback && dsFallback !== cliModel) {
      ctx.log(
        task.taskId,
        `workbuddy free daily quota exhausted -> auto-switching to credits model ${dsFallback}`,
      );
      cliModel = dsFallback;
      isFreeModel = false;
    }
  }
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

  const slotAcquire = acquireIdleWorkbuddyAccountSlot({
    profileLock: ctx.profileLock,
    providerAccounts: ctx.providerAccounts,
    sourceId,
    edition,
    taskId: task.taskId,
    defaultProfileDir: profileDir,
    nowMs: ctx.now(),
  });
  const acquiredProfileDir = slotAcquire.ok ? slotAcquire.profileDir : profileDir;
  if (!slotAcquire.ok) {
    const busy = slotAcquire as { holderTaskId: string; retryAfterMs?: number };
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
  let profileLease: WorkbuddyProfileLease | undefined = slotAcquire.ok
    ? slotAcquire.lease
    : undefined;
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
    const runCliOnce = async (modelForRun: string) =>
      ctx.runCliTask({
      prompt: ctx.effectivePrompt,
      ...(ctx.context ? { context: ctx.context } : {}),
      ...(request.cwd ? { cwd: request.cwd } : {}),
      ...(modelForRun ? { model: modelForRun } : {}),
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
      ...(acquiredProfileDir ? { profileDir: acquiredProfileDir } : {}),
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

    const cliResult = await (async () => {
      try {
        return await runCliOnce(cliModel);
      } catch (firstError) {
        if (firstError instanceof CliSubagentError) {
          const errText = firstError.message ?? '';
          const category = firstError.errorCategory;
          const quotaLike =
            category === 'model_rate_limited' ||
            category === 'quota_exhausted' ||
            isWorkBuddyDailyQuotaExhaustedError(errText);
          if (quotaLike && !/deepseek/i.test(cliModel) && hasWorkBuddyCreditsRemaining(wb)) {
            const retryNow = ctx.now();
            const resetMs = parseWorkBuddyResetTimestamp(errText);
            const cooldownMs =
              resetMs !== undefined && resetMs > retryNow
                ? Math.min(24 * 3600_000, Math.max(60_000, resetMs - retryNow))
                : 30 * 60_000;
            const exhaustedModel = cliModel;
            driver.setModelCooldown(exhaustedModel, cooldownMs, 'workbuddy_daily_quota_exhausted');
            try {
              const errExtraction = extractServerFreeQuotaFromText(errText, {
                source: 'error_text',
                modelId: exhaustedModel,
                nowMs: retryNow,
                resetTimezone,
              });
              if (errExtraction) {
                driver.recordFreeQuotaHardLimit(exhaustedModel, errExtraction, {
                  nowMs: retryNow,
                  isFreeModel,
                });
              }
            } catch {
              /* best-effort free-quota exhaustion record */
            }
            const dsFallback = pickWorkBuddyDeepSeekCreditsModel(wb, driver, retryNow);
            if (dsFallback) {
              ctx.log(
                task.taskId,
                `workbuddy quota/rate-limit on ${exhaustedModel} -> retry once with credits model ${dsFallback} (cooldown ${Math.round(cooldownMs / 1000)}s)`,
              );
              cliModel = dsFallback;
              isFreeModel = false;
              loop.chosenModelId = dsFallback;
              return await runCliOnce(dsFallback);
            }
          }
        }
        throw firstError;
      }
    })();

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
    const terminal = classifyTerminalTaskError(error);
    const { kind, retryAfterSec } = classifyFallbackError(error);
    const nextCandidate = ctx.candidates[ctx.index + 1];
    const failedWindow = ctx.candidateWindow(candidate);
    const contextWindowFloor = Math.max(loop.contextWindowFloor ?? 0, failedWindow);
    const hasLargerWindow =
      kind === 'context' &&
      ctx.candidates
        .slice(ctx.index + 1)
        .some((next) => ctx.candidateWindow(next) > contextWindowFloor);
    const willMaxTurnsFallback =
      terminal?.kind === 'max_turns' &&
      !ctx.pinnedMode &&
      !signal.aborted &&
      Boolean(nextCandidate);
    const willContextEscalation = !terminal && kind === 'context' && hasLargerWindow;
    const willGenericFallback =
      !terminal &&
      kind !== 'context' &&
      !(ctx.pinnedMode && ctx.noInternalFailover) &&
      !ctx.explicitSingleTarget &&
      shouldFallback(kind, ctx.fallbackOn) &&
      !signal.aborted &&
      Boolean(nextCandidate);
    // P0 dirty-write guard: never blind-fallback to the next provider when this
    // failed write candidate already changed allowed files on disk. When a
    // fallback is eligible, first try safe auto-rollback so the next candidate
    // starts from a clean workspace; otherwise keep the hard 409 abort.
    guardDirtyWriteBeforeFallback({
      isWriteTask: ctx.isWriteTask,
      cwd: request.cwd,
      allowedPaths: ctx.allowedPaths,
      baseline: candidateBaseline,
      inflightKey: ctx.inflightKey,
      taskId: task.taskId,
      nodeKey,
      dirtyTargets: ctx.dirtyTargets,
      autoRollback:
        willMaxTurnsFallback || willContextEscalation || willGenericFallback,
      log: (line) => ctx.log(task.taskId, line),
      now: ctx.now,
    });
    if (terminal) {
      if (terminal.kind === 'max_turns' && !ctx.pinnedMode && !signal.aborted) {
        const next = nextCandidate;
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
    if (kind === 'context') {
      loop.contextWindowFloor = contextWindowFloor;
      loop.contextFailure = { nodeKey, contextWindow: failedWindow };
      loop.lastError = error;
      const hasLarger = hasLargerWindow;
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
