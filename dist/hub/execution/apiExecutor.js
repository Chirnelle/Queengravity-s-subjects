"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.LOCAL_NO_AUTH_PLACEHOLDER = void 0;
exports.resolveRunWebBridge = resolveRunWebBridge;
exports.runApiCandidate = runApiCandidate;
/**
 * API provider candidate executor (Strangler-Fig split from taskManager.ts).
 * Also hosts the web-bridge factory used by API-agent workers.
 * Preserves API_MAX_TURNS_NO_CHANGES / TOOLS_UNSUPPORTED error codes so 0-change
 * write runs fall back safely (when the dirty guard is clean) or fail explicitly.
 */
const node_crypto_1 = require("node:crypto");
const apiAgent_1 = require("../drivers/apiAgent");
const config_1 = require("../config");
const types_1 = require("../types");
const cdpBrowser_1 = require("../browser/cdpBrowser");
const authBrowserManager_1 = require("../browser/authBrowserManager");
const webTools_1 = require("../webTools");
const fallbackRouter_1 = require("../fallbackRouter");
const analytics_1 = require("../analytics");
const fallbackGuard_1 = require("./fallbackGuard");
/** Placeholder API key used for local no-auth providers (no key required). */
exports.LOCAL_NO_AUTH_PLACEHOLDER = 'local';
// ───────────────────────────── Web bridge factory ─────────────────────────────
function resolveRunWebBridge(params) {
    const { webAccess, webMode: requestedWebMode, store, resolveDeps, cdpBrowser, authBrowser } = params;
    if (webAccess !== true)
        return undefined;
    const webConfig = store.getWebAccessConfig();
    if (!webConfig.enabled) {
        throw new fallbackGuard_1.TaskManagerError('WEB_ACCESS_DISABLED', 'Web access for subagents is disabled in Subject Harness HUD.', { status: 403 });
    }
    let googleApiKey;
    try {
        const state = store.getState();
        const providers = store.getConfigs().providers.providers || [];
        for (const id of ['google_ai_studio', 'google_gemini']) {
            if ((0, types_1.isProviderDisabled)(state, id))
                continue;
            const provider = providers.find((p) => p.id === id);
            if (!provider)
                continue;
            try {
                const key = (0, config_1.resolveProviderApiKey)(provider, resolveDeps);
                if (key) {
                    googleApiKey = key;
                    break;
                }
            }
            catch {
                /* provider unconfigured */
            }
        }
    }
    catch {
        googleApiKey = undefined;
    }
    const baseWebBridge = (0, webTools_1.createLocalWebBridge)({ config: webConfig, googleApiKey });
    const webMode = requestedWebMode ?? 'browser';
    let browserBridge;
    if (webMode === 'auth_browser' && authBrowser) {
        browserBridge = (0, authBrowserManager_1.createAuthBrowserBridge)(authBrowser, {
            allowLocalhost: webConfig.allowLocalhost,
        });
    }
    else if (webMode !== 'fetch' && cdpBrowser) {
        browserBridge = (0, cdpBrowser_1.createLocalBrowserBridge)(cdpBrowser, {
            allowLocalhost: webConfig.allowLocalhost,
        });
    }
    if (browserBridge) {
        const activeBridge = browserBridge;
        return {
            ...baseWebBridge,
            ...activeBridge,
            browserAct: (input) => activeBridge.browserAct({
                action: input.action,
                ...(input.ref !== undefined ? { ref: input.ref } : {}),
                ...(input.value !== undefined ? { value: input.value } : {}),
            }),
            browserExtract: (selector, maxChars, format) => activeBridge.browserExtract({
                ...(selector ? { selector } : {}),
                ...(maxChars !== undefined ? { maxChars } : {}),
                ...(format !== undefined ? { format } : {}),
            }),
        };
    }
    return baseWebBridge;
}
// ───────────────────────────── API candidate execution ─────────────────────────────
// Round-robin cursor per provider so multi-API key pools distribute load evenly.
const apiKeyRoundRobinCursor = new Map();
function isKeySlotCoolingDown(cooldowns, providerId, slotId, nowMs) {
    if (!cooldowns)
        return false;
    const entry = cooldowns[`${providerId}:key:${slotId}`];
    if (!entry || typeof entry.until !== 'string')
        return false;
    const untilMs = Date.parse(entry.until);
    return Number.isFinite(untilMs) && untilMs > nowMs;
}
function orderAvailableApiKeySlots(slots, providerId, cooldowns, nowMs) {
    if (slots.length <= 1)
        return slots;
    const ready = slots.filter((s) => !isKeySlotCoolingDown(cooldowns, providerId, s.id, nowMs));
    const pool = ready.length > 0 ? ready : slots;
    const cursor = apiKeyRoundRobinCursor.get(providerId) ?? 0;
    apiKeyRoundRobinCursor.set(providerId, (cursor + 1) % pool.length);
    const start = cursor % pool.length;
    return [...pool.slice(start), ...pool.slice(0, start)];
}
async function runApiCandidate(ctx) {
    const { task, request, candidate, freshProvider, freshState, nodeKey, controller } = ctx;
    const loop = ctx.loop;
    const signal = controller.signal;
    loop.triedCandidates.push(nodeKey);
    ctx.log(task.taskId, `attempt: ${nodeKey}`);
    loop.chosenProviderId = freshProvider.id;
    loop.chosenModelId = candidate.model.id;
    loop.chosenContextWindow = ctx.candidateWindow(candidate) || undefined;
    ctx.patchTask(task.taskId, { provider: freshProvider.id, model: candidate.model.id });
    if (candidate.warning) {
        ctx.log(task.taskId, `warning: ${candidate.warning} ${nodeKey}`);
        ctx.store.emitFlash({
            kind: 'warning',
            text: `WorkBuddy explicit lock warning (${candidate.warning}) for ${nodeKey}`,
            provider: freshProvider.id,
            model: candidate.model.id,
        });
    }
    ctx.beginTelemetry(freshProvider.id, candidate.model.id);
    const compactionConfig = ctx.getEffectiveCompaction(request.compaction);
    const localActivityKey = `task:${task.taskId}:${ctx.index}:${freshProvider.id}`;
    const notifyLocalModelActivity = (phase) => {
        try {
            ctx.onLocalModelActivity?.({
                phase,
                key: localActivityKey,
                providerId: freshProvider.id,
                ...(candidate.model.id ? { modelId: candidate.model.id } : {}),
                ...(freshProvider.base_url ? { endpoint: freshProvider.base_url } : {}),
            });
        }
        catch {
            /* local lifecycle notifications must not break task dispatch */
        }
    };
    notifyLocalModelActivity('start');
    let candidateBaseline;
    try {
        const allKeySlots = (0, config_1.resolveProviderApiKeys)(freshProvider, ctx.resolveDeps);
        const isLocalNoKey = allKeySlots.length === 0 &&
            (freshProvider.category === 'local' ||
                /^(?:https?:\/\/)?(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[?::1\]?)(?::|\/|$)/i.test(String(freshProvider.base_url || '').trim()));
        if (allKeySlots.length === 0 && !isLocalNoKey) {
            const missingKeyErr = new apiAgent_1.ApiAgentError('config', `Provider ${freshProvider.id} has no API key.`);
            try {
                ctx.store.recordProviderFailure(freshProvider.id, missingKeyErr, {
                    fallbackKind: 'auth',
                    taskId: task.taskId,
                });
            }
            catch {
                /* best-effort availability ledger update */
            }
            throw missingKeyErr;
        }
        const localPlaceholder = 'local';
        const effectiveKeySlots = allKeySlots.length > 0
            ? allKeySlots
            : [
                {
                    id: exports.LOCAL_NO_AUTH_PLACEHOLDER,
                    label: 'Local',
                    apiKey: localPlaceholder,
                },
            ];
        const orderedSlots = orderAvailableApiKeySlots(effectiveKeySlots, freshProvider.id, freshState.cooldowns, ctx.now());
        let apiResult;
        let lastSlotError;
        for (let slotIdx = 0; slotIdx < orderedSlots.length; slotIdx += 1) {
            const slot = orderedSlots[slotIdx];
            if (orderedSlots.length > 1) {
                ctx.log(task.taskId, `api_key_slot: ${freshProvider.id} slot=${slot.id} (${slotIdx + 1}/${orderedSlots.length})`);
            }
            candidateBaseline = (0, fallbackGuard_1.captureCandidateBaseline)(ctx.isWriteTask, request.cwd, ctx.allowedPaths);
            try {
                apiResult = await (0, apiAgent_1.runApiAgentTask)({
                    provider: freshProvider,
                    model: candidate.model,
                    apiKey: slot.apiKey,
                    prompt: ctx.effectivePrompt,
                    ...(ctx.context ? { context: ctx.context } : {}),
                    ...(request.messages ? { messages: request.messages } : {}),
                    compaction: compactionConfig,
                    ...(ctx.summarize ? { summarize: ctx.summarize } : {}),
                    injectReturnDirective: true,
                    ...(() => {
                        const resolved = request.thinking_level ??
                            freshState.providerSettings?.[freshProvider.id]?.thinkingLevel ??
                            freshProvider.thinking_level;
                        return resolved ? { thinkingLevel: resolved } : {};
                    })(),
                    ...((ctx.tool === 'delegate_heavy_subagent' && request.cwd) || request.swarm
                        ? {
                            enableLocalTools: true,
                            cwd: request.cwd ?? process.cwd(),
                            permissionMode: request.permission_mode ?? 'acceptEdits',
                            ...(request.readOnly ? { readOnly: true } : {}),
                            ...(request.writeDomain ? { writeDomain: request.writeDomain } : {}),
                            ...(request.allowedPaths?.length ? { allowedWritePaths: request.allowedPaths } : {}),
                            ...(request.swarm ? { swarm: request.swarm } : {}),
                            ...(ctx.effectiveMaxTurns !== undefined ? { maxTurns: ctx.effectiveMaxTurns } : {}),
                        }
                        : {}),
                    signal,
                    ...(ctx.timeoutMs ? { timeoutMs: ctx.timeoutMs } : {}),
                    ...(ctx.webBridge ? { web: ctx.webBridge, readOnly: true } : {}),
                    fetch: ((...args) => {
                        ctx.touchProgress();
                        return (ctx.fetchImpl ?? fetch)(...args);
                    }),
                });
                break;
            }
            catch (slotError) {
                lastSlotError = slotError;
                if (signal.aborted || slotIdx >= orderedSlots.length - 1) {
                    throw slotError;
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
                const { kind: slotKind, retryAfterSec: slotRetryAfter } = (0, fallbackGuard_1.classifyFallbackError)(slotError);
                const slotFailoverEligible = slotKind === '429' ||
                    slotKind === 'rate_limit' ||
                    slotKind === 'quota_exhausted' ||
                    slotKind === 'auth' ||
                    slotKind === '5xx' ||
                    slotKind === 'timeout' ||
                    (0, fallbackRouter_1.isProviderScopedFailure)(slotError, slotKind);
                if (!slotFailoverEligible) {
                    throw slotError;
                }
                const keyCooldownNode = `${freshProvider.id}:key:${slot.id}`;
                const { cooldownSec: slotCdSec } = ctx.recordFailureCooldown(keyCooldownNode, slotKind, slotRetryAfter ?? 300);
                ctx.log(task.taskId, `api_key_failover: ${keyCooldownNode} (${slotKind}, ${slotCdSec}s) -> ${orderedSlots[slotIdx + 1].id}`);
            }
        }
        if (!apiResult) {
            throw lastSlotError ?? new apiAgent_1.ApiAgentError('config', `Provider ${freshProvider.id} failed across all API keys.`);
        }
        if (apiResult.modifiedFiles?.length) {
            ctx.log(task.taskId, `modified_files: ${apiResult.modifiedFiles.join(', ')}`);
        }
        const usage = apiResult.usage ?? { input: 0, output: 0 };
        loop.lastUsage = usage;
        loop.lastThinking = (0, fallbackGuard_1.pickThinking)(apiResult);
        const spent = (0, fallbackGuard_1.formatSpent)(freshProvider.id, candidate.model, usage.input, usage.output);
        const rawCostUsd = ((candidate.model.price_per_1m_in ?? 0) * usage.input +
            (candidate.model.price_per_1m_out ?? 0) * usage.output) /
            1000000;
        if (Number.isFinite(rawCostUsd) && rawCostUsd > 0 && candidate.model.is_free !== true) {
            const quotaCurrency = freshState.quotas[freshProvider.id]?.currency?.toUpperCase();
            const providerIdLower = freshProvider.id.toLowerCase();
            const isCny = quotaCurrency === 'CNY' || quotaCurrency === 'RMB'
                ? true
                : quotaCurrency === 'USD'
                    ? false
                    : providerIdLower === 'deepseek' || providerIdLower.startsWith('deepseek');
            if (isCny)
                loop.lastCostCny = rawCostUsd * analytics_1.USD_TO_CNY;
            else
                loop.lastCostUsd = rawCostUsd;
        }
        ctx.quota.recordUsage(freshProvider.id, candidate.model, usage.input, usage.output);
        const cacheHit = typeof usage.cached === 'number' ? usage.cached : undefined;
        const cacheMiss = cacheHit !== undefined ? Math.max(0, usage.input - cacheHit) : undefined;
        ctx.telemetry?.updateActivity(ctx.activityId, {
            inputTokens: usage.input,
            outputTokens: usage.output,
            ...(cacheHit !== undefined ? { cacheHitTokens: cacheHit } : {}),
            ...(cacheMiss !== undefined ? { cacheMissTokens: cacheMiss } : {}),
        });
        const sessionId = request.session_id ?? (0, node_crypto_1.randomUUID)();
        const compactionCount = Math.max(0, Math.floor(apiResult.compactionCount ?? 0));
        const savedTokensEst = Math.max(0, Math.floor(apiResult.savedTokensEst ?? 0));
        if (compactionCount > 0) {
            ctx.log(task.taskId, `compaction: count=${compactionCount} saved~${savedTokensEst} tokens`);
        }
        const final = {
            taskId: task.taskId,
            text: apiResult.text,
            metaLine: '',
            provider: freshProvider.id,
            model: apiResult.model,
            spent,
            tokens: usage,
            sessionId,
            compactionCount,
            savedTokensEst,
            ...(apiResult.modifiedFiles?.length ? { modifiedFiles: [...apiResult.modifiedFiles] } : {}),
        };
        final.metaLine = (0, fallbackGuard_1.metaFooter)(final);
        ctx.patchTask(task.taskId, {
            status: 'completed',
            provider: freshProvider.id,
            model: apiResult.model,
            spent,
            tokens: usage,
            sessionId,
            compactionCount,
            savedTokensEst,
            endedAt: (0, fallbackGuard_1.iso)(ctx.now()),
        });
        try {
            ctx.store.recordProviderConcurrencySuccess?.(freshProvider.id);
        }
        catch {
            /* best-effort concurrency memory update */
        }
        ctx.log(task.taskId, `completed: ${nodeKey} spent=${spent}`);
        return { type: 'result', result: final };
    }
    catch (error) {
        loop.lastFailedKey = nodeKey;
        const status = (0, fallbackGuard_1.errorStatus)(error);
        ctx.telemetry?.recordProviderError(ctx.activityId, {
            ...(status !== undefined ? { status } : {}),
            message: error instanceof Error ? error.message : String(error),
            ...((0, fallbackGuard_1.isFatalError)(error) ? { fatal: true } : {}),
        });
        if (signal.aborted)
            throw error;
        // P0 dirty-write guard: zero-change failures fall back normally; any real
        // on-disk change aborts fallback immediately (DIRTY_WRITE_ABORTED, 409).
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
        const terminal = (0, fallbackGuard_1.classifyTerminalTaskError)(error);
        if (terminal) {
            ctx.log(task.taskId, `fail-fast: ${terminal.kind} (${nodeKey})`);
            throw new fallbackGuard_1.TaskManagerError(terminal.code, terminal.message, {
                status: 422,
                details: ctx.buildErrorDetails({
                    failed_candidate: nodeKey,
                    failure_kind: terminal.kind,
                }),
            });
        }
        const { kind, retryAfterSec } = (0, fallbackGuard_1.classifyFallbackError)(error);
        const concurrencySensitiveError = kind === '429' ||
            kind === 'rate_limit' ||
            kind === '5xx' ||
            kind === 'timeout' ||
            kind === 'busy';
        if (concurrencySensitiveError) {
            const normPid = freshProvider.id.trim().toLowerCase();
            const activeForProvider = (freshState.tasks ?? []).filter((t) => t &&
                (t.status === 'running' || t.status === 'queued') &&
                String(t.provider || '').trim().toLowerCase() === normPid).length;
            if (activeForProvider > 1) {
                try {
                    const reducedCap = ctx.store.recordProviderConcurrencyError?.(freshProvider.id, activeForProvider, kind);
                    if (reducedCap !== undefined) {
                        ctx.log(task.taskId, `concurrency_memory: reduced ${freshProvider.id} maxConcurrency to ${reducedCap} (inFlight=${activeForProvider}, kind=${kind})`);
                    }
                }
                catch {
                    /* best-effort concurrency memory update */
                }
            }
        }
        if (kind === 'context') {
            const failedWindow = ctx.candidateWindow(candidate);
            loop.contextWindowFloor = Math.max(loop.contextWindowFloor ?? 0, failedWindow);
            loop.contextFailure = { nodeKey, contextWindow: failedWindow };
            loop.lastError = error;
            const hasLarger = ctx.candidates
                .slice(ctx.index + 1)
                .some((next) => ctx.candidateWindow(next) > loop.contextWindowFloor);
            if (!hasLarger) {
                ctx.log(task.taskId, `fail-fast: context_too_large (${nodeKey}, window=${failedWindow})`);
                throw ctx.contextTooLargeError(loop.contextFailure);
            }
            ctx.log(task.taskId, `context escalation: ${nodeKey} (window=${failedWindow}) -> larger window only`);
            ctx.telemetry?.updateActivity(ctx.activityId, { retryIncrement: 1 });
            return { type: 'continue' };
        }
        if (ctx.pinnedMode && ctx.noInternalFailover) {
            const pinStatus = error?.status;
            ctx.throwPinnedNoFailover(error, nodeKey, kind, retryAfterSec, typeof pinStatus === 'number' && pinStatus >= 400 ? `UPSTREAM_HTTP_${pinStatus}` : undefined);
        }
        // Wave 1 API write-convergence codes: preserve them and allow a safe fallback
        // (dirty guard already verified 0 on-disk changes) to the next tool-capable candidate.
        const rawCode = typeof error?.code === 'string'
            ? error.code.trim()
            : '';
        const apiWriteConvergence = rawCode === 'API_MAX_TURNS_NO_CHANGES' || rawCode === 'TOOLS_UNSUPPORTED';
        const authOrMissingKey = kind === 'auth' ||
            (error instanceof apiAgent_1.ApiAgentError && error.code === 'config' && /no API key/i.test(error.message));
        if (!apiWriteConvergence && !authOrMissingKey && !(0, fallbackGuard_1.shouldFallback)(kind, ctx.fallbackOn))
            throw error;
        loop.lastError = error;
        loop.fallbackFailuresInTask += 1;
        const providerScoped = (0, fallbackRouter_1.isProviderScopedFailure)(error, kind);
        const explicitOverrideSec = providerScoped
            ? (retryAfterSec ?? ((0, fallbackRouter_1.isTransientInFlightBudgetError)(error) ? undefined : 900))
            : retryAfterSec;
        const { cooldownSec: effectiveCooldownSec, consecutiveFailures } = ctx.recordFailureCooldown(nodeKey, kind, explicitOverrideSec, providerScoped ? freshProvider.id : undefined);
        const cooldownKey = providerScoped ? `${freshProvider.id}:*` : nodeKey;
        if (providerScoped) {
            loop.failedProvidersInTask.add(freshProvider.id);
        }
        ctx.store.emitFlash({
            kind: 'fallback',
            text: `Cooling down ${cooldownKey} (${kind}, ${effectiveCooldownSec}s, #${consecutiveFailures})`,
            provider: freshProvider.id,
        });
        ctx.log(task.taskId, `cooldown: ${cooldownKey} (${kind}, ${effectiveCooldownSec}s, streak=${consecutiveFailures})`);
        ctx.telemetry?.updateActivity(ctx.activityId, { retryIncrement: 1 });
        const next = ctx.candidates.slice(ctx.index + 1).find((c) => !loop.failedProvidersInTask.has(c.provider.id));
        if (next && !signal.aborted) {
            ctx.store.emitFlash({
                kind: 'fallback',
                text: `Fallback ${cooldownKey} -> ${next.nodeKey} (${kind})`,
                provider: next.provider.id,
                model: next.model.id,
            });
            ctx.log(task.taskId, `fallback: ${cooldownKey} -> ${next.nodeKey} (${kind})`);
            ctx.telemetry?.updateActivity(ctx.activityId, { retryIncrement: 1 });
            return { type: 'continue' };
        }
        throw error;
    }
    finally {
        notifyLocalModelActivity('end');
    }
}
//# sourceMappingURL=apiExecutor.js.map