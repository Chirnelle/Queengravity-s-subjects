"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.resolveWorkbuddyDriver = resolveWorkbuddyDriver;
exports.getWorkbuddyModelsManager = getWorkbuddyModelsManager;
exports.getWorkbuddyRoutingModels = getWorkbuddyRoutingModels;
exports.resolveResetTimezone = resolveResetTimezone;
exports.isCliTarget = isCliTarget;
exports.acquireIdleWorkbuddyAccountSlot = acquireIdleWorkbuddyAccountSlot;
exports.runWorkbuddyCliCandidate = runWorkbuddyCliCandidate;
/**
 * WorkBuddy CLI candidate executor (Strangler-Fig split from taskManager.ts).
 * Handles the WorkBuddy CLI attempt branch: profile lease, CLI invocation,
 * quota/ledger accounting, error classification and dirty-write fallback guard.
 */
const os = __importStar(require("node:os"));
const path = __importStar(require("node:path"));
const node_crypto_1 = require("node:crypto");
const cliSubagent_1 = require("../drivers/cliSubagent");
const workbuddyFreeQuota_1 = require("../workbuddyFreeQuota");
const costRouter_1 = require("../costRouter");
const types_1 = require("../types");
const workbuddyProfiles_1 = require("../workbuddyProfiles");
const timezone_1 = require("../timezone");
const workspaceLock_1 = require("../workspaceLock");
const fallbackGuard_1 = require("./fallbackGuard");
// ───────────────────────────── WorkBuddy helpers ─────────────────────────────
function resolveWorkbuddyDriver(quota, sourceId) {
    const q = quota;
    const fromMap = q.oauthCreditsBySource?.[sourceId];
    if (fromMap)
        return fromMap;
    if (typeof q.getOAuthCredits === 'function') {
        try {
            const driver = q.getOAuthCredits(sourceId);
            if (driver)
                return driver;
        }
        catch {
            /* fall back to legacy CN driver */
        }
    }
    return quota.oauthCredits;
}
function getWorkbuddyModelsManager(workbuddyModelsBySource, workbuddyModels, sourceId) {
    const map = workbuddyModelsBySource;
    if (map) {
        if (typeof map.get === 'function') {
            const found = map.get(sourceId);
            if (found)
                return found;
        }
        else {
            const found = map[sourceId];
            if (found)
                return found;
        }
    }
    if (sourceId === types_1.WORKBUDDY_SOURCE_CN && workbuddyModels)
        return workbuddyModels;
    return undefined;
}
function getWorkbuddyRoutingModels(workbuddyModelsBySource, workbuddyModels, nowMs) {
    const bySource = {};
    let hasAny = false;
    for (const sourceId of types_1.WORKBUDDY_SOURCE_IDS) {
        const manager = getWorkbuddyModelsManager(workbuddyModelsBySource, workbuddyModels, sourceId);
        if (!manager)
            continue;
        try {
            const snapshot = manager.getSnapshot(nowMs);
            if (snapshot?.models?.length) {
                bySource[sourceId] = snapshot.models;
                hasAny = true;
            }
        }
        catch {
            /* best-effort snapshot lookup */
        }
    }
    return hasAny ? bySource : undefined;
}
function resolveResetTimezone(sourceId, state, provider, manager) {
    const fallback = sourceId === types_1.WORKBUDDY_SOURCE_INTL
        ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL
        : timezone_1.DEFAULT_RESET_TIMEZONE_CN;
    const sourceState = (0, costRouter_1.resolveWorkbuddySourceState)(state, sourceId);
    const candidate = sourceState?.resetTimezone ??
        provider?.resetTimezone ??
        (typeof manager?.getResetTimezone === 'function' ? manager.getResetTimezone() : undefined);
    return (0, timezone_1.normalizeResetTimezone)(candidate, fallback);
}
function isCliTarget(store, target, tier) {
    const normalized = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(target);
    if (normalized ||
        target === 'workbuddy_cli' ||
        target.startsWith('workbuddy:') ||
        target.startsWith('wb-cn:') ||
        target.startsWith('wb-intl:') ||
        target.startsWith('cn:') ||
        target.startsWith('intl:')) {
        return true;
    }
    if (!tier)
        return false;
    const tiers = store.getConfigs().tiers.tiers;
    const tierConfig = tiers[tier] ?? tiers[(0, types_1.normalizeLockedTarget)(tier)];
    return (tierConfig?.chain.some((entry) => entry === 'workbuddy_cli' ||
        entry.startsWith('workbuddy:') ||
        entry.startsWith('wb-cn:') ||
        entry.startsWith('wb-intl:') ||
        (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(entry.split(':')[0]) !== null) === true);
}
/**
 * Acquire an idle per-profileDir WorkBuddy lock slot across managed provider accounts.
 * When `providerAccounts` is absent (or has no authenticated managed accounts for the
 * source), falls back to the single default slot keyed by the legacy effective profile
 * directory so existing behavior stays 100% backwards-compatible.
 */
function acquireIdleWorkbuddyAccountSlot(params) {
    const { profileLock, providerAccounts, sourceId, edition, taskId, defaultProfileDir, nowMs } = params;
    const slots = [];
    if (providerAccounts) {
        try {
            const pid = sourceId;
            const active = providerAccounts.getActiveAccount(pid);
            const all = providerAccounts.listAccounts().filter((a) => String(a.providerId) === String(sourceId));
            const ordered = active ? [active, ...all.filter((a) => a.accountKey !== active.accountKey)] : all;
            for (const acc of ordered) {
                try {
                    const env = providerAccounts.resolveAccountCliEnv(pid, acc.accountKey);
                    if (env?.profileDir && env.hasProfileAuth === true) {
                        slots.push({
                            profileDir: env.profileDir,
                            lockProfileDir: env.profileDir,
                            accountKey: env.accountKey ?? acc.accountKey,
                        });
                    }
                }
                catch {
                    /* skip individual account resolution errors */
                }
            }
        }
        catch {
            /* best-effort account discovery; fall back to the default slot */
        }
    }
    if (slots.length === 0) {
        const effectiveDefault = defaultProfileDir ??
            path.join(os.homedir(), '.workbuddy-hub', 'profiles', edition === 'intl' ? 'wb-intl' : 'wb-cn');
        slots.push({ profileDir: defaultProfileDir, lockProfileDir: effectiveDefault });
    }
    let firstBusy;
    for (const slot of slots) {
        const res = profileLock.tryAcquire((0, workspaceLock_1.workbuddyProfileLockKey)({ edition, profileDir: slot.lockProfileDir }), taskId, {
            retryAfterMs: 30000,
            providerId: sourceId,
            ...(slot.accountKey ? { accountKey: slot.accountKey } : {}),
            ...(nowMs !== undefined ? { nowMs } : {}),
        });
        if (res.ok) {
            return {
                ok: true,
                lease: res,
                ...(slot.profileDir ? { profileDir: slot.profileDir } : {}),
                ...(slot.accountKey ? { accountKey: slot.accountKey } : {}),
            };
        }
        const busy = res;
        if (!firstBusy)
            firstBusy = busy;
    }
    return { ok: false, ...(firstBusy ?? { holderTaskId: 'unknown' }) };
}
// ───────────────────────────── CLI candidate execution ─────────────────────────────
const WORKBUDDY_CREDITS_DEEPSEEK_FALLBACKS = [
    'deepseek-v4.1-flash',
    'deepseek-v4-flash',
    'deepseek-v4-pro',
];
/** Returns false only when `wb` explicitly reports zero (or negative) credits. */
function hasWorkBuddyCreditsRemaining(wb) {
    if (!wb)
        return true;
    for (const field of ['officialCredits', 'creditsRemaining']) {
        const value = wb[field];
        if (typeof value === 'number' && Number.isFinite(value) && value <= 0)
            return false;
    }
    return true;
}
function pickWorkBuddyDeepSeekCreditsModel(wb, driver, nowMs) {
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
async function runWorkbuddyCliCandidate(ctx) {
    const sourceId = ctx.effectiveSourceId;
    if (!sourceId)
        return { type: 'continue' };
    const { task, request, candidate, freshProvider, freshState, nodeKey, controller } = ctx;
    const loop = ctx.loop;
    const signal = controller.signal;
    const wb = (0, costRouter_1.resolveWorkbuddySourceState)(freshState, sourceId) ?? freshState.workbuddy;
    const driver = resolveWorkbuddyDriver(ctx.quota, sourceId);
    const manager = getWorkbuddyModelsManager(ctx.workbuddyModelsBySource, ctx.workbuddyModels, sourceId);
    const edition = (0, workbuddyProfiles_1.editionForSourceId)(sourceId);
    const resetTimezone = resolveResetTimezone(sourceId, freshState, freshProvider, manager);
    const profileDir = ctx.hubDir ? (0, workbuddyProfiles_1.getWorkbuddyProfileDir)(ctx.hubDir, sourceId) : undefined;
    let cliModel = candidate.model.id || ctx.decision.modelId || request.workbuddy_model || wb.selectedModel || 'workbuddy-default';
    const permissionMode = (0, cliSubagent_1.normalizeWorkbuddyPermissionMode)(request.permission_mode) ??
        (0, cliSubagent_1.normalizeWorkbuddyPermissionMode)(wb.permissionMode) ??
        'acceptEdits';
    const attemptNow = ctx.now();
    const attemptRoutingModels = getWorkbuddyRoutingModels(ctx.workbuddyModelsBySource, ctx.workbuddyModels, attemptNow);
    const wbModelMeta = (0, costRouter_1.findWorkbuddyRoutingModel)(cliModel, attemptRoutingModels, sourceId);
    let isFreeModel = wbModelMeta
        ? wbModelMeta.multiplier === 0 ||
            wbModelMeta.badge === 'free_now' ||
            Boolean(wbModelMeta?.freeQuota) ||
            wbModelMeta.freeQuotaMode !== undefined
        : sourceId === types_1.WORKBUDDY_SOURCE_CN
            ? cliModel === 'Hy4 flash' || cliModel === 'hy4flash-free'
            : false;
    const explicitWorkbuddyLock = !freshState.routing.allowAgentPickEngine ||
        ctx.explicitLock ||
        ctx.explicitSingleTarget ||
        ctx.cliSingleLock ||
        Boolean(request.workbuddy_model) ||
        Boolean(request.engine && isCliTarget(ctx.store, request.engine));
    const modelExhaustedNow = wbModelMeta?.exhaustedToday === true &&
        (!wbModelMeta.resetAt ||
            !Number.isFinite(Date.parse(wbModelMeta.resetAt)) ||
            attemptNow < Date.parse(wbModelMeta.resetAt));
    if (isFreeModel &&
        (modelExhaustedNow || driver?.isModelCoolingDown?.(cliModel, ctx.now()) === true) &&
        hasWorkBuddyCreditsRemaining(wb)) {
        const dsFallback = pickWorkBuddyDeepSeekCreditsModel(wb, driver, ctx.now());
        if (dsFallback && dsFallback !== cliModel) {
            ctx.log(task.taskId, `workbuddy free daily quota exhausted -> auto-switching to credits model ${dsFallback}`);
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
        const busy = slotAcquire;
        const busyError = new fallbackGuard_1.TaskManagerError('WORKBUDDY_PROFILE_BUSY', `WorkBuddy profile is busy (held by task ${busy.holderTaskId}); wait, switch edition/account, or run directly.`, {
            status: 409,
            details: ctx.buildErrorDetails({
                holderTaskId: busy.holderTaskId,
                retryAfterMs: busy.retryAfterMs ?? 30000,
                hint: 'Wait for the active WorkBuddy task to finish, or switch WorkBuddy edition/account.',
                edition,
                sourceId,
                busyChannels: ctx.profileLock.listBusy(ctx.now()),
            }),
        });
        if (ctx.pinnedMode && ctx.noInternalFailover) {
            ctx.log(task.taskId, `blocked: WORKBUDDY_PROFILE_BUSY (${sourceId}, holder=${busy.holderTaskId})`);
            ctx.throwPinnedNoFailover(busyError, `${sourceId}:${cliModel}`, 'profile_busy', Math.max(1, Math.ceil((busy.retryAfterMs ?? 30000) / 1000)), 'WORKBUDDY_PROFILE_BUSY', { provider: sourceId, holderTaskId: busy.holderTaskId });
        }
        if (!ctx.explicitSingleTarget) {
            const reason = `skipped: ${sourceId}:${cliModel} (profile_busy_avoided, holder=${busy.holderTaskId})`;
            ctx.log(task.taskId, reason);
            loop.skippedReasons.push(reason);
            loop.lastError = busyError;
            return { type: 'continue' };
        }
        ctx.log(task.taskId, `blocked: WORKBUDDY_PROFILE_BUSY (${sourceId}, holder=${busy.holderTaskId})`);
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
    let attemptSessionId = request.session_id;
    let profileLease = slotAcquire.ok
        ? slotAcquire.lease
        : undefined;
    let candidateBaseline;
    try {
        let progressPrev = { input: 0, output: 0, cached: 0 };
        const wbMaxTurns = typeof wb.maxTurns === 'number' && Number.isFinite(wb.maxTurns) && wb.maxTurns > 0
            ? Math.floor(wb.maxTurns)
            : undefined;
        const cliTurnCandidates = [ctx.effectiveMaxTurns, wbMaxTurns].filter((value) => typeof value === 'number' && value >= 1);
        const cliMaxTurns = cliTurnCandidates.length > 0 ? Math.min(...cliTurnCandidates) : undefined;
        candidateBaseline = (0, fallbackGuard_1.captureCandidateBaseline)(ctx.isWriteTask, request.cwd, ctx.allowedPaths);
        const runCliOnce = async (modelForRun) => ctx.runCliTask({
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
                const reset = cur.input < progressPrev.input ||
                    cur.output < progressPrev.output ||
                    cur.cached < progressPrev.cached;
                const base = reset ? { input: 0, output: 0, cached: 0 } : progressPrev;
                const dInput = Math.max(0, cur.input - base.input);
                const dOutput = Math.max(0, cur.output - base.output);
                const dCached = Math.max(0, cur.cached - base.cached);
                const dMiss = Math.max(0, Math.max(0, cur.input - cur.cached) - Math.max(0, base.input - base.cached));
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
            }
            catch (firstError) {
                if (firstError instanceof cliSubagent_1.CliSubagentError) {
                    const errText = firstError.message ?? '';
                    const category = firstError.errorCategory;
                    const quotaLike = category === 'model_rate_limited' ||
                        category === 'quota_exhausted' ||
                        (0, workbuddyFreeQuota_1.isWorkBuddyDailyQuotaExhaustedError)(errText);
                    if (quotaLike && !/deepseek/i.test(cliModel) && hasWorkBuddyCreditsRemaining(wb)) {
                        const retryNow = ctx.now();
                        const resetMs = (0, workbuddyFreeQuota_1.parseWorkBuddyResetTimestamp)(errText);
                        const cooldownMs = resetMs !== undefined && resetMs > retryNow
                            ? Math.min(24 * 3600000, Math.max(60000, resetMs - retryNow))
                            : 30 * 60000;
                        const exhaustedModel = cliModel;
                        driver.setModelCooldown(exhaustedModel, cooldownMs, 'workbuddy_daily_quota_exhausted');
                        try {
                            const errExtraction = (0, workbuddyFreeQuota_1.extractServerFreeQuotaFromText)(errText, {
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
                        }
                        catch {
                            /* best-effort free-quota exhaustion record */
                        }
                        const dsFallback = pickWorkBuddyDeepSeekCreditsModel(wb, driver, retryNow);
                        if (dsFallback) {
                            ctx.log(task.taskId, `workbuddy quota/rate-limit on ${exhaustedModel} -> retry once with credits model ${dsFallback} (cooldown ${Math.round(cooldownMs / 1000)}s)`);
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
        loop.lastThinking = (0, fallbackGuard_1.pickThinking)(cliResult);
        const creditsUsed = cliResult.usage.creditsUsed;
        const quotaWithLedger = ctx.quota;
        const ledgerSessionId = cliResult.sessionId || attemptSessionId || request.session_id;
        if (ledgerSessionId)
            attemptSessionId = ledgerSessionId;
        const ledgerOutcome = profileDir && typeof quotaWithLedger.recordWorkbuddyJsonlUsage === 'function'
            ? quotaWithLedger.recordWorkbuddyJsonlUsage(profileDir, ledgerSessionId, sourceId)
            : undefined;
        const ledgerUsed = ledgerOutcome?.result.creditSource === 'jsonl_ledger';
        const effectiveCreditsUsed = ledgerUsed
            ? (ledgerOutcome?.summary.totals.actualCredits ?? 0)
            : creditsUsed;
        if (effectiveCreditsUsed > 0) {
            loop.lastCreditsSpent = effectiveCreditsUsed;
        }
        else if (cliResult.usage.costUsd > 0) {
            loop.lastCostUsd = cliResult.usage.costUsd;
        }
        const resolvedModel = cliModel || cliResult.model;
        try {
            const observedModel = cliResult.model || cliModel;
            if (observedModel) {
                manager?.recordObservedModel(observedModel);
            }
        }
        catch {
            /* model observation is best-effort */
        }
        if (!ledgerUsed) {
            ctx.quota.recordWorkbuddyCredits(creditsUsed, cliResult.freeQuota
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
                : undefined, sourceId);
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
        const freeQuotaRun = driver.recordFreeQuotaRun(resolvedModel, {
            creditsUsed,
            requests: 1,
            inputTokens: cliResult.usage.input,
            cacheReadTokens: cliResult.usage.cached,
            outputTokens: cliResult.usage.output,
            isFreeModel,
        }, ctx.now());
        if (cliResult.serverFreeQuota) {
            driver.applyFreeQuotaServerExtraction(resolvedModel, cliResult.serverFreeQuota, ctx.now());
        }
        const spent = effectiveCreditsUsed > 0
            ? `${Number.isInteger(effectiveCreditsUsed) ? effectiveCreditsUsed : effectiveCreditsUsed.toFixed(2)} credits`
            : cliResult.usage.costUsd > 0
                ? `$${cliResult.usage.costUsd.toFixed(4)}`
                : '0 credits';
        const sessionId = cliResult.sessionId || attemptSessionId || request.session_id || (0, node_crypto_1.randomUUID)();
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
        }
        else if (freeQuotaRun?.signal === 'multiplier_drift') {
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
        const final = {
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
        final.metaLine = (0, fallbackGuard_1.metaFooter)(final);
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
            endedAt: (0, fallbackGuard_1.iso)(ctx.now()),
        });
        ctx.log(task.taskId, `completed: ${sourceId}:${resolvedModel} spent=${spent}`);
        return { type: 'result', result: final };
    }
    catch (error) {
        if (error instanceof fallbackGuard_1.TaskManagerError && error.code === 'WORKBUDDY_PROFILE_BUSY')
            throw error;
        if (error instanceof cliSubagent_1.CliSubagentError) {
            const quotaWithLedger = ctx.quota;
            const errSessionId = error.sessionId || attemptSessionId || request.session_id;
            if (errSessionId)
                attemptSessionId = errSessionId;
            const ledgerOutcomeErr = profileDir && typeof quotaWithLedger.recordWorkbuddyJsonlUsage === 'function'
                ? quotaWithLedger.recordWorkbuddyJsonlUsage(profileDir, errSessionId, sourceId)
                : undefined;
            const ledgerUsedErr = ledgerOutcomeErr?.result.creditSource === 'jsonl_ledger';
            if (!ledgerUsedErr && error.usage && error.usage.creditsUsed > 0) {
                ctx.quota.recordWorkbuddyCredits(error.usage.creditsUsed, undefined, sourceId);
            }
            if (ledgerUsedErr) {
                const ledgerErrCredits = ledgerOutcomeErr?.summary.totals.actualCredits ?? 0;
                if (ledgerErrCredits > 0)
                    loop.lastCreditsSpent = ledgerErrCredits;
                ctx.patchTask(task.taskId, {
                    ...(errSessionId ? { sessionId: errSessionId } : {}),
                    creditSource: 'jsonl_ledger',
                    spentCredits: ledgerErrCredits,
                    spent: `${Number.isInteger(ledgerErrCredits) ? ledgerErrCredits : ledgerErrCredits.toFixed(2)} credits`,
                });
            }
            else {
                ctx.patchTask(task.taskId, {
                    ...(errSessionId ? { sessionId: errSessionId } : {}),
                    creditSource: 'jsonl_missing',
                });
            }
            const errNow = ctx.now();
            const errExtraction = error.freeQuotaExtraction ??
                (0, workbuddyFreeQuota_1.extractServerFreeQuotaFromText)(error.message || '', {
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
            }
            else if (error.errorCategory === 'account_restricted' ||
                error.code === 'ACCOUNT_RESTRICTED') {
                const restrictedCode = /\b11140\b/.test(error.message ?? '') || String(error.code) === '11140'
                    ? 11140
                    : error.code;
                ctx.recordWorkbuddyAuthFailure(sourceId, {
                    state: 'account_restricted',
                    verifiedAt: null,
                    lastAuthError: error.message,
                    lastErrorCode: restrictedCode,
                });
                driver.pauseCredentialHealth(error.message, restrictedCode);
            }
            else if (error.errorCategory === 'pro_required') {
                driver.setModelCooldown(cliModel, 24 * 3600000, 'pro_required');
            }
            else if (error.errorCategory === 'model_rate_limited') {
                driver.setModelCooldown(cliModel, 10 * 60000, 'model_rate_limited');
            }
            else if (error.errorCategory === 'quota_exhausted' ||
                error.code === 'QUOTA_EXHAUSTED') {
                driver.setModelCooldown(cliModel, 10 * 60000, 'quota_exhausted');
            }
        }
        if (!signal.aborted) {
            const status = (0, fallbackGuard_1.errorStatus)(error);
            ctx.telemetry?.recordProviderError(ctx.activityId, {
                ...(status !== undefined ? { status } : {}),
                message: error instanceof Error ? error.message : String(error),
                ...((0, fallbackGuard_1.isFatalError)(error) ? { fatal: true } : {}),
            });
        }
        if (signal.aborted ||
            (error instanceof cliSubagent_1.CliSubagentError &&
                (error.code === 'ABORTED' || error.code === 'CREDIT_FUSE_TRIPPED'))) {
            throw error;
        }
        const terminal = (0, fallbackGuard_1.classifyTerminalTaskError)(error);
        const { kind, retryAfterSec } = (0, fallbackGuard_1.classifyFallbackError)(error);
        const nextCandidate = ctx.candidates[ctx.index + 1];
        const failedWindow = ctx.candidateWindow(candidate);
        const contextWindowFloor = Math.max(loop.contextWindowFloor ?? 0, failedWindow);
        const hasLargerWindow = kind === 'context' &&
            ctx.candidates
                .slice(ctx.index + 1)
                .some((next) => ctx.candidateWindow(next) > contextWindowFloor);
        const willMaxTurnsFallback = terminal?.kind === 'max_turns' &&
            !ctx.pinnedMode &&
            !signal.aborted &&
            Boolean(nextCandidate);
        const willContextEscalation = !terminal && kind === 'context' && hasLargerWindow;
        const willGenericFallback = !terminal &&
            kind !== 'context' &&
            !(ctx.pinnedMode && ctx.noInternalFailover) &&
            !ctx.explicitSingleTarget &&
            (0, fallbackGuard_1.shouldFallback)(kind, ctx.fallbackOn) &&
            !signal.aborted &&
            Boolean(nextCandidate);
        // P0 dirty-write guard: never blind-fallback to the next provider when this
        // failed write candidate already changed allowed files on disk. When a
        // fallback is eligible, first try safe auto-rollback so the next candidate
        // starts from a clean workspace; otherwise keep the hard 409 abort.
        (0, fallbackGuard_1.guardDirtyWriteBeforeFallback)({
            isWriteTask: ctx.isWriteTask,
            cwd: request.cwd,
            allowedPaths: ctx.allowedPaths,
            baseline: candidateBaseline,
            inflightKey: ctx.inflightKey,
            taskId: task.taskId,
            nodeKey,
            dirtyTargets: ctx.dirtyTargets,
            autoRollback: willMaxTurnsFallback || willContextEscalation || willGenericFallback,
            log: (line) => ctx.log(task.taskId, line),
            now: ctx.now,
        });
        if (terminal) {
            if (terminal.kind === 'max_turns' && !ctx.pinnedMode && !signal.aborted) {
                const next = nextCandidate;
                if (next) {
                    const nextSource = (next.workbuddySource ? (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(next.workbuddySource) : undefined) ??
                        ctx.resolveSourceIdForProvider(next.provider, next.provider.id);
                    loop.lastError = error;
                    ctx.log(task.taskId, `max-turns fallback: ${nodeKey} -> ${next.nodeKey} (no cooldown)`);
                    ctx.store.emitFlash({
                        kind: 'fallback',
                        text: `Fallback ${nodeKey} -> ${next.nodeKey} (max_turns)`,
                        provider: nextSource ?? next.provider.id,
                        ...(nextSource
                            ? {
                                providerId: nextSource,
                                sourceId: nextSource,
                                edition: (0, workbuddyProfiles_1.editionForSourceId)(nextSource),
                            }
                            : {}),
                        model: next.model.id,
                    });
                    ctx.telemetry?.updateActivity(ctx.activityId, { retryIncrement: 1 });
                    return { type: 'continue' };
                }
            }
            ctx.log(task.taskId, `fail-fast: ${terminal.kind} (${nodeKey})`);
            throw new fallbackGuard_1.TaskManagerError(terminal.code, terminal.message, {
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
            ctx.log(task.taskId, `context escalation: ${nodeKey} (window=${failedWindow}) -> larger window only`);
            ctx.telemetry?.updateActivity(ctx.activityId, { retryIncrement: 1 });
            return { type: 'continue' };
        }
        if (ctx.pinnedMode && ctx.noInternalFailover) {
            ctx.throwPinnedNoFailover(error, nodeKey, kind, retryAfterSec);
        }
        if (ctx.explicitSingleTarget || !(0, fallbackGuard_1.shouldFallback)(kind, ctx.fallbackOn))
            throw error;
        loop.lastError = error;
        loop.fallbackFailuresInTask += 1;
        const cooldownKey = nodeKey;
        const { cooldownSec, consecutiveFailures } = ctx.recordFailureCooldown(cooldownKey, kind, retryAfterSec);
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
            const nextSource = (next.workbuddySource ? (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(next.workbuddySource) : undefined) ??
                ctx.resolveSourceIdForProvider(next.provider, next.provider.id);
            ctx.store.emitFlash({
                kind: 'fallback',
                text: `Fallback ${cooldownKey} -> ${next.nodeKey} (${kind})`,
                provider: nextSource ?? next.provider.id,
                ...(nextSource
                    ? {
                        providerId: nextSource,
                        sourceId: nextSource,
                        edition: (0, workbuddyProfiles_1.editionForSourceId)(nextSource),
                    }
                    : {}),
                model: next.model.id,
            });
            ctx.log(task.taskId, `fallback: ${cooldownKey} -> ${next.nodeKey} (${kind})`);
            ctx.telemetry?.updateActivity(ctx.activityId, { retryIncrement: 1 });
            return { type: 'continue' };
        }
        throw error;
    }
    finally {
        profileLease?.release();
    }
}
//# sourceMappingURL=workbuddyExecutor.js.map