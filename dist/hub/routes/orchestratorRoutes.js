"use strict";
/**
 * Orchestrator, hub state, architecture/routing, session settings, local model and TRAE worker routes.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.handleOrchestratorRoutes = handleOrchestratorRoutes;
exports.handleOrchestratorPostRoutes = handleOrchestratorPostRoutes;
const localModelLifecycle_1 = require("../localModelLifecycle");
const types_1 = require("../types");
const providerAvailability_1 = require("../providerAvailability");
const contextCompactor_1 = require("../contextCompactor");
const contractV1_1 = require("../contractV1");
const autoMode_1 = require("../autoMode");
const middleware_1 = require("../memory/middleware");
const routeContext_1 = require("./routeContext");
function handleOrchestratorRoutes(ctx) {
    const { req, res, options, url, pathname, method } = ctx;
    if (method === 'GET' && pathname === '/_hub/state') {
        const sessionLookup = (0, routeContext_1.extractSessionIdFromRequest)(req, url);
        if (sessionLookup.provided && !sessionLookup.sessionId) {
            (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
            return true;
        }
        let snapshot = options.routerMemory
            ? (() => {
                const memoryScorer = (node, taskProfile) => {
                    try {
                        const profile = taskProfile;
                        return options.routerMemory.scoreCandidate({
                            provider: node.provider,
                            model: node.model,
                            taskType: (0, middleware_1.mapClassifierTaskType)(profile?.taskType),
                            complexity: (profile?.complexity ?? 'medium'),
                            estInputTokens: 2000,
                            strategy: options.store.getState().routing?.lockedTarget === 'free_first' ? 'free_first' : 'balanced',
                        });
                    }
                    catch {
                        return null;
                    }
                };
                return options.store.getPublicSnapshot(options.getDeepseekStats?.(), { memoryScorer });
            })()
            : options.store.getPublicSnapshot(options.getDeepseekStats?.());
        if (options.groupScheduler) {
            try {
                snapshot = { ...snapshot, providerGroupRuntime: options.groupScheduler.getRuntimeSnapshot(sessionLookup.sessionId ?? undefined) };
            }
            catch {
                /* scheduler projection is best-effort for /state */
            }
        }
        if (sessionLookup.sessionId) {
            const effective = options.store.getEffectiveState(sessionLookup.sessionId);
            if (effective !== options.store.getState()) {
                snapshot = { ...snapshot, state: effective };
            }
        }
        const advisorSummary = options.advisorCoordinator?.getSnapshotSummary();
        if (advisorSummary)
            snapshot = { ...snapshot, advisor: advisorSummary };
        const freeAuthSession = options.freeProviderAuth?.getPublicSession();
        if (freeAuthSession)
            snapshot = { ...snapshot, freeAuthSession };
        (0, routeContext_1.sendJson)(res, 200, (0, contextCompactor_1.sanitizeZeroBodyPayload)((0, routeContext_1.enrichSnapshot)(snapshot, options)));
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/architecture') {
        const sessionLookup = (0, routeContext_1.extractSessionIdFromRequest)(req, url);
        if (sessionLookup.provided && !sessionLookup.sessionId) {
            (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
            return true;
        }
        const state = options.store.getEffectiveState(sessionLookup.sessionId);
        const arch = state.architecture;
        (0, routeContext_1.sendJson)(res, 200, {
            ok: true,
            architecture: { ...arch, strictRestrictions: Boolean(arch?.strictRestrictions) },
            policy: (0, contractV1_1.resolveArchitecturePolicy)(state.architecture),
            peerReview: state.peerReview,
            ...(sessionLookup.sessionId ? { sessionId: sessionLookup.sessionId } : {}),
        });
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/session-settings') {
        const sessionLookup = (0, routeContext_1.extractSessionIdFromRequest)(req, url);
        if (sessionLookup.provided && !sessionLookup.sessionId) {
            (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
            return true;
        }
        const globalState = options.store.getState();
        if (!sessionLookup.sessionId) {
            const sessions = options.store
                .listSessionSettings()
                .map(({ sessionId, settings }) => ({ sessionId, settings }));
            (0, routeContext_1.sendJson)(res, 200, {
                ok: true,
                sessions,
                defaults: { architecture: globalState.architecture, routing: globalState.routing },
            });
            return true;
        }
        const settings = options.store.getSessionSettings(sessionLookup.sessionId) ?? null;
        const effective = options.store.getEffectiveState(sessionLookup.sessionId);
        (0, routeContext_1.sendJson)(res, 200, {
            ok: true,
            sessionId: sessionLookup.sessionId,
            settings,
            inherited: !settings,
            effective: { architecture: effective.architecture, routing: effective.routing },
            defaults: { architecture: globalState.architecture, routing: globalState.routing },
        });
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/local-model') {
        const config = (0, localModelLifecycle_1.normalizeLocalModelIdleConfig)(options.store.getLocalModelLifecycleConfig());
        const localModelsStatus = options.localModelLifecycle?.getStatus() ?? options.store.getPublicSnapshot().localModelsStatus;
        (0, routeContext_1.sendJson)(res, 200, { ok: true, config, localModelsStatus });
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/compaction') {
        const compaction = (0, routeContext_1.resolveCompactionConfig)(options);
        const tasks = options.store.getState().tasks ?? [];
        let totalCompactions = 0;
        let savedTokensEst = 0;
        let tasksWithCompaction = 0;
        for (const task of tasks) {
            const c = Number(task.compactionCount ?? 0);
            const s = Number(task.savedTokensEst ?? 0);
            if (Number.isFinite(c) && c > 0) {
                totalCompactions += Math.floor(c);
                tasksWithCompaction += 1;
            }
            if (Number.isFinite(s) && s > 0)
                savedTokensEst += Math.floor(s);
        }
        (0, routeContext_1.sendJson)(res, 200, {
            ok: true,
            compaction,
            stats: { totalCompactions, savedTokensEst, tasksWithCompaction },
        });
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/analytics') {
        if (!options.analytics) {
            (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'analytics_unavailable' });
            return true;
        }
        const provider = url.searchParams.get('provider') ?? 'all';
        const rangeParam = url.searchParams.get('range') ?? 'hour';
        if (!routeContext_1.ANALYTICS_RANGES.includes(rangeParam)) {
            (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_range' });
            return true;
        }
        const series = options.analytics.query(provider, rangeParam);
        (0, routeContext_1.sendJson)(res, 200, { ok: true, series });
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/orchestrator/capabilities') {
        const sessionLookup = (0, routeContext_1.extractSessionIdFromRequest)(req, url);
        if (sessionLookup.provided && !sessionLookup.sessionId) {
            (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
            return true;
        }
        try {
            const caps = (0, routeContext_1.getOrchestratorService)(options).getCapabilities(sessionLookup.sessionId ?? undefined);
            const liveState = options.store.getState();
            const nowMs = Date.now();
            const normalizeWorkerProvider = (pid) => {
                const lower = String(pid || '').toLowerCase();
                if (lower.startsWith('wb-cn'))
                    return 'workbuddy-cn';
                if (lower.startsWith('wb-intl'))
                    return 'workbuddy-intl';
                return lower.split(':')[0] || lower;
            };
            const preflightBlocked = [];
            const filteredWorkers = Array.isArray(caps.workers)
                ? caps.workers.filter((w) => {
                    const preflight = (0, providerAvailability_1.evaluateProviderPreflight)(normalizeWorkerProvider(w.providerId), liveState, nowMs);
                    if (!preflight.unavailable)
                        return true;
                    const reason = preflight.reason ?? 'unavailable';
                    const blockReason = reason === 'not_logged_in' ? 'not_logged_in' : 'unavailable';
                    preflightBlocked.push({
                        workerId: w.workerId,
                        providerId: w.providerId,
                        accountKey: w.accountKey,
                        routable: false,
                        reason,
                        blockReason,
                        ...(preflight.detail ? { detail: preflight.detail } : {}),
                    });
                    return false;
                })
                : caps.workers;
            const nonRoutableWorkers = [
                ...(Array.isArray(caps.nonRoutableWorkers) ? caps.nonRoutableWorkers : []),
                ...preflightBlocked,
            ];
            const tiers = { ...(caps.tiers ?? {}) };
            if (Array.isArray(filteredWorkers) && Array.isArray(caps.workers)) {
                for (const tier of Object.keys(tiers))
                    tiers[tier] = 0;
                for (const worker of filteredWorkers)
                    tiers[worker.tier] = (tiers[worker.tier] ?? 0) + 1;
            }
            const effectiveArch = options.store.getEffectiveState(sessionLookup.sessionId).architecture;
            const busyChannels = typeof options.tasks.getBusyChannels === 'function'
                ? options.tasks.getBusyChannels()
                : [];
            const swarmEnabledSessions = typeof options.store.getSwarmEnabledSessions === 'function'
                ? options.store.getSwarmEnabledSessions()
                : [];
            const resolvedSwarmSessionId = sessionLookup.sessionId ??
                (typeof options.store.getLastActiveSessionId === 'function'
                    ? options.store.getLastActiveSessionId()
                    : null) ??
                (swarmEnabledSessions.length === 1 ? swarmEnabledSessions[0] : 'default');
            (0, routeContext_1.sendJson)(res, 200, {
                ...caps,
                workers: filteredWorkers,
                nonRoutableWorkers,
                tiers,
                workerCount: Array.isArray(filteredWorkers) ? filteredWorkers.length : caps.workerCount,
                architecture: {
                    ...caps.architecture,
                    strictRestrictions: Boolean(effectiveArch?.strictRestrictions),
                },
                ...(sessionLookup.sessionId ? { sessionId: sessionLookup.sessionId } : {}),
                busyChannels,
                ...(typeof options.tasks.getDemiurgeMetrics === 'function'
                    ? { demiurgeMetrics: options.tasks.getDemiurgeMetrics() }
                    : {}),
                ...(sessionLookup.sessionId && typeof options.tasks.getSessionCircuit === 'function'
                    ? { sessionCircuit: options.tasks.getSessionCircuit(sessionLookup.sessionId) }
                    : {}),
                ...(options.swarm
                    ? {
                        swarm: {
                            ...options.swarm.getCapabilities(resolvedSwarmSessionId),
                            resolvedSessionId: resolvedSwarmSessionId,
                            swarmEnabledSessions,
                        },
                    }
                    : {}),
            });
        }
        catch (error) {
            (0, routeContext_1.sendOrchestratorRouteError)(res, error);
        }
        return true;
    }
    const orchManifestMatch = method === 'GET' ? /^\/_hub\/orchestrator\/runs\/([^/]+)\/manifests\/([^/]+)$/.exec(pathname) : null;
    if (orchManifestMatch) {
        try {
            let runId;
            let taskId;
            try {
                runId = decodeURIComponent(orchManifestMatch[1]);
                taskId = decodeURIComponent(orchManifestMatch[2]);
            }
            catch {
                (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_path_id' });
                return true;
            }
            (0, routeContext_1.sendJson)(res, 200, (0, routeContext_1.getOrchestratorService)(options).readManifest(runId, taskId));
        }
        catch (error) {
            (0, routeContext_1.sendOrchestratorRouteError)(res, error);
        }
        return true;
    }
    const orchCheckpointMatch = method === 'GET'
        ? /^\/_hub\/orchestrator\/runs\/([^/]+)\/checkpoints\/([^/]+)$/.exec(pathname)
        : null;
    if (orchCheckpointMatch) {
        try {
            let runId;
            let taskId;
            try {
                runId = decodeURIComponent(orchCheckpointMatch[1]);
                taskId = decodeURIComponent(orchCheckpointMatch[2]);
            }
            catch {
                (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_path_id' });
                return true;
            }
            (0, routeContext_1.sendJson)(res, 200, (0, routeContext_1.getOrchestratorService)(options).readCheckpoint(runId, taskId));
        }
        catch (error) {
            (0, routeContext_1.sendOrchestratorRouteError)(res, error);
        }
        return true;
    }
    const orchWaitMatch = method === 'GET' ? /^\/_hub\/orchestrator\/runs\/([^/]+)\/wait$/.exec(pathname) : null;
    if (orchWaitMatch) {
        const controller = new AbortController();
        res.on('close', () => {
            if (!res.writableEnded)
                controller.abort();
        });
        void (async () => {
            try {
                let runId;
                try {
                    runId = decodeURIComponent(orchWaitMatch[1]);
                }
                catch {
                    (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_run_id' });
                    return;
                }
                const sinceRaw = url.searchParams.get('sinceSeq');
                const timeoutRaw = url.searchParams.get('timeoutMs');
                const sinceSeq = sinceRaw !== null && sinceRaw !== '' ? Number(sinceRaw) : undefined;
                if (sinceRaw !== null && sinceRaw !== '' && (typeof sinceSeq !== 'number' || !Number.isFinite(sinceSeq) || sinceSeq < 0)) {
                    (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_sinceSeq' });
                    return;
                }
                const timeoutMs = timeoutRaw !== null && timeoutRaw !== '' ? Number(timeoutRaw) : undefined;
                if (timeoutRaw !== null && timeoutRaw !== '' && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0)) {
                    (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_timeoutMs' });
                    return;
                }
                const response = await (0, routeContext_1.getOrchestratorService)(options).waitForRun(runId, {
                    ...(sinceSeq !== undefined ? { sinceSeq } : {}),
                    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                    signal: controller.signal,
                });
                (0, routeContext_1.sendJson)(res, 200, response);
            }
            catch (error) {
                if (controller.signal.aborted)
                    return;
                (0, routeContext_1.sendOrchestratorRouteError)(res, error);
            }
        })();
        return true;
    }
    return false;
}
async function handleOrchestratorPostRoutes(ctx, body) {
    const { req, res, options, url, pathname, method } = ctx;
    if (pathname === '/_hub/orchestrator/runs') {
        const sessionLookup = (0, routeContext_1.extractSessionIdFromRequest)(req, url, body);
        if (sessionLookup.provided && !sessionLookup.sessionId) {
            (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: 'invalid_session_id',
                hint: 'Provide a valid sessionId (1-128 chars).',
            });
            return;
        }
        const routingSessionId = sessionLookup.sessionId ?? undefined;
        const orchArchitecture = options.store.getEffectiveState(routingSessionId).architecture;
        const orchArchitectureMode = (0, contractV1_1.resolveArchitecturePolicy)(orchArchitecture).mode;
        if (orchArchitectureMode === 'boss' &&
            !options.advisorCoordinator?.hasClaimedManagerDirective(routingSessionId)) {
            (0, routeContext_1.sendJson)(res, 409, {
                ok: false,
                error: 'BOSS_DIRECTIVE_REQUIRED',
                code: 'BOSS_DIRECTIVE_REQUIRED',
                hint: 'In Gemini lead mode, you must first call boss_manager_inbox and claim a user-confirmed Gemini directive via boss_manager_claim; do not dispatch any subagent without a claimed directive.',
            });
            return;
        }
        const created = await (0, routeContext_1.getOrchestratorService)(options).createRun(body, routingSessionId);
        (0, routeContext_1.getAutoMode)(options).noteDag(routingSessionId, (0, autoMode_1.countDagWriteTasks)(body));
        (0, routeContext_1.sendJson)(res, 200, created);
        return;
    }
    const orchAbortMatch = /^\/_hub\/orchestrator\/runs\/([^/]+)\/abort$/.exec(pathname);
    if (orchAbortMatch) {
        let runId;
        try {
            runId = decodeURIComponent(orchAbortMatch[1]);
        }
        catch {
            (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_run_id' });
            return;
        }
        const result = await (0, routeContext_1.getOrchestratorService)(options).abortRun(runId);
        (0, routeContext_1.sendJson)(res, 200, result);
        return;
    }
    const orchCheckpointSaveMatch = /^\/_hub\/orchestrator\/runs\/([^/]+)\/checkpoints\/([^/]+)$/.exec(pathname);
    if (orchCheckpointSaveMatch) {
        let runId;
        let taskId;
        try {
            runId = decodeURIComponent(orchCheckpointSaveMatch[1]);
            taskId = decodeURIComponent(orchCheckpointSaveMatch[2]);
        }
        catch {
            (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_path_id' });
            return;
        }
        const result = (0, routeContext_1.getOrchestratorService)(options).saveCheckpoint(runId, taskId, body);
        (0, routeContext_1.sendJson)(res, 200, result);
        return;
    }
    const orchResumeMatch = /^\/_hub\/orchestrator\/runs\/([^/]+)\/resume$/.exec(pathname);
    if (orchResumeMatch) {
        let runId;
        try {
            runId = decodeURIComponent(orchResumeMatch[1]);
        }
        catch {
            (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_run_id' });
            return;
        }
        const result = await (0, routeContext_1.getOrchestratorService)(options).resumeRun(runId);
        (0, routeContext_1.sendJson)(res, 200, result);
        return;
    }
    if (pathname === '/_hub/config/reload') {
        options.store.reloadConfigs();
        (0, routeContext_1.sendJson)(res, 200, { ok: true });
        return;
    }
    if (pathname === '/_hub/routing') {
        const sessionLookup = (0, routeContext_1.extractSessionIdFromRequest)(req, url, body);
        if (sessionLookup.provided && !sessionLookup.sessionId) {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
        }
        const patch = {};
        if (body.allowAgentPickEngine !== undefined) {
            if (typeof body.allowAgentPickEngine !== 'boolean') {
                return (0, routeContext_1.sendJson)(res, 400, {
                    ok: false,
                    error: 'invalid_allow_agent_pick_engine',
                    hint: 'allowAgentPickEngine must be a boolean.',
                });
            }
            patch.allowAgentPickEngine = body.allowAgentPickEngine;
        }
        if (body.lockedTarget !== undefined) {
            const parsed = (0, types_1.validateRoutingTargetInput)(body.lockedTarget);
            if (!parsed.ok) {
                return (0, routeContext_1.sendJson)(res, 400, {
                    ok: false,
                    error: parsed.error ?? 'invalid_locked_target',
                    ...(parsed.hint ? { hint: parsed.hint } : {}),
                });
            }
            patch.lockedTarget = parsed.canonical;
        }
        if (patch.allowAgentPickEngine === undefined && patch.lockedTarget === undefined) {
            return (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: 'routing_fields_required',
                hint: 'Provide allowAgentPickEngine and/or lockedTarget (null, "", or "auto" to unlock).',
            });
        }
        try {
            if (sessionLookup.sessionId) {
                const state = options.store.setSessionSettings(sessionLookup.sessionId, {
                    routing: patch,
                });
                try {
                    options.broadcastState?.();
                }
                catch {
                    /* best-effort */
                }
                const effective = options.store.getEffectiveState(sessionLookup.sessionId);
                (0, routeContext_1.sendJson)(res, 200, {
                    ok: true,
                    sessionId: sessionLookup.sessionId,
                    routing: effective.routing,
                    sessionSettings: options.store.getSessionSettings(sessionLookup.sessionId) ?? null,
                    state,
                });
            }
            else {
                const state = options.store.setRouting(patch);
                (0, routeContext_1.sendJson)(res, 200, { ok: true, routing: state.routing, state });
            }
        }
        catch (error) {
            const routeError = error;
            (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: routeError.code ?? 'invalid_locked_target',
                ...(routeError.hint ? { hint: routeError.hint } : {}),
                ...(routeError.message ? { message: routeError.message } : {}),
            });
        }
        return;
    }
    if (pathname === '/_hub/routing/temporary-boost' || pathname === '/api/routing/temporary-boost') {
        const sessionLookup = (0, routeContext_1.extractSessionIdFromRequest)(req, url, body);
        if (sessionLookup.provided && !sessionLookup.sessionId) {
            return (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: 'invalid_session_id',
                hint: 'Provide a valid sessionId (1-128 chars).',
            });
        }
        const sessionId = sessionLookup.sessionId ?? undefined;
        const broadcast = () => {
            try {
                options.broadcastState?.();
            }
            catch {
                /* best-effort */
            }
        };
        const providerRaw = body.providerId ?? body.provider;
        if (providerRaw !== undefined && (typeof providerRaw !== 'string' || !providerRaw.trim())) {
            return (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: 'invalid_provider_id',
                hint: 'providerId must be a non-empty string.',
            });
        }
        const providerId = typeof providerRaw === 'string' ? providerRaw.trim() : undefined;
        if (body.clear !== undefined && typeof body.clear !== 'boolean') {
            return (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: 'invalid_clear',
                hint: 'clear must be a boolean.',
            });
        }
        const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
        const clearRequested = body.clear === true || action === 'clear';
        const levelRaw = body.level;
        if (levelRaw !== undefined && levelRaw !== 'high' && levelRaw !== 'max') {
            return (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: 'invalid_level',
                hint: "level must be 'high' or 'max'.",
            });
        }
        const level = levelRaw === 'high' || levelRaw === 'max' ? levelRaw : undefined;
        const boostRaw = body.boost;
        if (boostRaw !== undefined) {
            const boostNum = typeof boostRaw === 'number' ? boostRaw : Number(boostRaw);
            if (!Number.isFinite(boostNum)) {
                return (0, routeContext_1.sendJson)(res, 400, {
                    ok: false,
                    error: 'invalid_boost',
                    hint: 'boost must be a finite number.',
                });
            }
        }
        const boost = boostRaw !== undefined ? Number(boostRaw) : undefined;
        const ttlRaw = body.ttlMs ?? body.durationMs;
        let ttlMs;
        if (ttlRaw !== undefined) {
            ttlMs = typeof ttlRaw === 'number' ? ttlRaw : Number(ttlRaw);
            if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
                return (0, routeContext_1.sendJson)(res, 400, {
                    ok: false,
                    error: 'invalid_ttl_ms',
                    hint: 'ttlMs (or durationMs) must be a positive number.',
                });
            }
        }
        const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined;
        try {
            let temporaryBoosts;
            if (clearRequested) {
                temporaryBoosts = options.store.clearTemporaryBoost(providerId, sessionId);
            }
            else {
                if (!providerId) {
                    return (0, routeContext_1.sendJson)(res, 400, {
                        ok: false,
                        error: 'invalid_provider_id',
                        hint: 'providerId is required to set a temporary boost.',
                    });
                }
                temporaryBoosts = options.store.setTemporaryBoost({
                    providerId,
                    ...(level ? { level } : {}),
                    ...(boost !== undefined ? { boost } : {}),
                    ...(ttlMs !== undefined ? { ttlMs } : {}),
                    ...(reason ? { reason } : {}),
                    ...(sessionId ? { sessionId } : {}),
                });
            }
            broadcast();
            return (0, routeContext_1.sendJson)(res, 200, { ok: true, temporaryBoosts });
        }
        catch (error) {
            const routeError = error;
            return (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: routeError.code ?? 'invalid_temporary_boost',
                ...(routeError.hint ? { hint: routeError.hint } : {}),
                ...(routeError.message ? { message: routeError.message } : {}),
            });
        }
    }
    if (pathname === '/_hub/architecture') {
        const sessionLookup = (0, routeContext_1.extractSessionIdFromRequest)(req, url, body);
        if (sessionLookup.provided && !sessionLookup.sessionId) {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
        }
        if (body.restorePrevious !== undefined && typeof body.restorePrevious !== 'boolean') {
            return (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: 'invalid_restore_previous',
                hint: 'restorePrevious must be a boolean.',
            });
        }
        const restorePrevious = body.restorePrevious === true;
        const hasStrictRestrictions = body.strictRestrictions !== undefined;
        if (hasStrictRestrictions && typeof body.strictRestrictions !== 'boolean') {
            return (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: 'invalid_strict_restrictions',
                hint: 'strictRestrictions must be a boolean.',
            });
        }
        const strictRestrictions = hasStrictRestrictions ? body.strictRestrictions : undefined;
        const hasMode = body.mode !== undefined && body.mode !== null && String(body.mode).trim() !== '';
        const hasCustomRule = body.customRule !== undefined;
        const hasAutoLevel = body.autoLevel !== undefined && Boolean(sessionLookup.sessionId);
        if (!restorePrevious && !hasMode && !hasCustomRule && !hasStrictRestrictions && !hasAutoLevel) {
            return (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: 'mode_required',
                hint: 'Provide mode (solo|auto|demiurge|orchestrator|boss|custom), restorePrevious: true, customRule, strictRestrictions, or autoLevel with a sessionId.',
            });
        }
        if (hasCustomRule && (body.customRule === null || typeof body.customRule !== 'object' || Array.isArray(body.customRule))) {
            return (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: 'invalid_custom_rule',
                hint: 'customRule must be an object.',
            });
        }
        try {
            if (sessionLookup.sessionId) {
                const architecturePatch = {};
                if (hasMode)
                    architecturePatch.mode = body.mode;
                if (restorePrevious)
                    architecturePatch.restorePrevious = true;
                if (hasCustomRule)
                    architecturePatch.customRule = body.customRule;
                if (hasAutoLevel)
                    architecturePatch.autoLevel = String(body.autoLevel);
                if (hasStrictRestrictions)
                    architecturePatch.strictRestrictions = strictRestrictions;
                const state = options.store.setSessionSettings(sessionLookup.sessionId, {
                    architecture: architecturePatch,
                });
                try {
                    options.broadcastState?.();
                }
                catch {
                    /* best-effort */
                }
                const effective = options.store.getEffectiveState(sessionLookup.sessionId);
                (0, routeContext_1.sendJson)(res, 200, {
                    ok: true,
                    sessionId: sessionLookup.sessionId,
                    architecture: effective.architecture,
                    policy: (0, contractV1_1.resolveArchitecturePolicy)(effective.architecture),
                    peerReview: effective.peerReview,
                    sessionSettings: options.store.getSessionSettings(sessionLookup.sessionId) ?? null,
                    effective: { architecture: effective.architecture, routing: effective.routing },
                    state,
                });
            }
            else {
                let state;
                if (!hasMode && !restorePrevious && hasCustomRule && !hasStrictRestrictions) {
                    state = options.store.setCustomArchitectureRule(body.customRule);
                }
                else {
                    const opts = {};
                    if (restorePrevious)
                        opts.restorePrevious = true;
                    if (hasCustomRule)
                        opts.customRule = body.customRule;
                    if (hasStrictRestrictions)
                        opts.strictRestrictions = strictRestrictions;
                    state = options.store.setArchitectureMode(hasMode ? body.mode : undefined, opts);
                }
                try {
                    options.broadcastState?.();
                }
                catch {
                    /* best-effort */
                }
                (0, routeContext_1.sendJson)(res, 200, {
                    ok: true,
                    architecture: state.architecture,
                    policy: (0, contractV1_1.resolveArchitecturePolicy)(state.architecture),
                    peerReview: state.peerReview,
                    state,
                });
            }
        }
        catch (error) {
            const routeError = error;
            const statusMap = { strict_restrictions_not_allowed: 400 };
            const status = typeof routeError.code === 'string' ? (statusMap[routeError.code] ?? 400) : 400;
            (0, routeContext_1.sendJson)(res, status, {
                ok: false,
                error: routeError.code ?? 'invalid_architecture',
                ...(routeError.hint ? { hint: routeError.hint } : {}),
                ...(routeError.message ? { message: routeError.message } : {}),
            });
        }
        return;
    }
    if (pathname === '/_hub/auto/activity') {
        (0, routeContext_1.sendJson)(res, 200, { ok: true, ...(0, routeContext_1.getAutoMode)(options).observe(body) });
        return;
    }
    if (pathname === '/_hub/session-settings') {
        const sessionLookup = (0, routeContext_1.extractSessionIdFromRequest)(req, url, body);
        if (!sessionLookup.provided || !sessionLookup.sessionId) {
            return (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: 'invalid_session_id',
                hint: 'Provide a valid sessionId (body.sessionId/session_id, header, or query).',
            });
        }
        const sessionId = sessionLookup.sessionId;
        try {
            if (body.clear === true || body.action === 'clear') {
                const state = options.store.clearSessionSettings(sessionId);
                try {
                    options.broadcastState?.();
                }
                catch {
                    /* best-effort */
                }
                const effective = options.store.getEffectiveState(sessionId);
                (0, routeContext_1.sendJson)(res, 200, {
                    ok: true,
                    sessionId,
                    cleared: true,
                    settings: null,
                    effective: { architecture: effective.architecture, routing: effective.routing },
                    state,
                });
                return;
            }
            const patch = {};
            if (body.architecture !== undefined) {
                if (body.architecture === null || typeof body.architecture !== 'object' || Array.isArray(body.architecture)) {
                    return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_architecture', hint: 'architecture must be an object.' });
                }
                patch.architecture = body.architecture;
            }
            if (body.routing !== undefined) {
                if (body.routing === null || typeof body.routing !== 'object' || Array.isArray(body.routing)) {
                    return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_routing', hint: 'routing must be an object.' });
                }
                patch.routing = body.routing;
            }
            if (!patch.architecture && !patch.routing) {
                return (0, routeContext_1.sendJson)(res, 400, {
                    ok: false,
                    error: 'session_settings_fields_required',
                    hint: 'Provide architecture and/or routing overrides, or clear: true.',
                });
            }
            const state = options.store.setSessionSettings(sessionId, patch);
            try {
                options.broadcastState?.();
            }
            catch {
                /* best-effort */
            }
            const effective = options.store.getEffectiveState(sessionId);
            (0, routeContext_1.sendJson)(res, 200, {
                ok: true,
                sessionId,
                settings: options.store.getSessionSettings(sessionId) ?? null,
                architecture: effective.architecture,
                routing: effective.routing,
                policy: (0, contractV1_1.resolveArchitecturePolicy)(effective.architecture),
                peerReview: effective.peerReview,
                effective: { architecture: effective.architecture, routing: effective.routing },
                state,
            });
            return;
        }
        catch (error) {
            const routeError = error;
            (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: routeError.code ?? 'invalid_session_settings',
                ...(routeError.hint ? { hint: routeError.hint } : {}),
                ...(routeError.message ? { message: routeError.message } : {}),
            });
            return;
        }
    }
    if (pathname === '/_hub/peer-review') {
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: 'invalid_peer_review_policy',
                hint: 'Provide a peerReview patch object.',
            });
        }
        const patch = {};
        for (const key of [
            'enabled',
            'maxRounds',
            'reviewerStrategy',
            'maxReviewCostUsd',
            'stopOnPassOrNoDiff',
            'onExhausted',
        ]) {
            if (body[key] !== undefined)
                patch[key] = body[key];
        }
        try {
            const state = options.store.setPeerReviewPolicy(patch);
            try {
                options.broadcastState?.();
            }
            catch {
                /* best-effort */
            }
            (0, routeContext_1.sendJson)(res, 200, {
                ok: true,
                architecture: state.architecture,
                peerReview: state.peerReview,
                state,
            });
        }
        catch (error) {
            const routeError = error;
            (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: routeError.code ?? 'invalid_peer_review_policy',
                ...(routeError.hint ? { hint: routeError.hint } : {}),
                ...(routeError.message ? { message: routeError.message } : {}),
            });
        }
        return;
    }
    if (pathname === '/_hub/auto-tune') {
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, code: 'INVALID_CHANGES', error: 'Provide a JSON object with reason and changes.' });
        }
        const result = options.store.proposeOrApplyAutoTune({
            reason: body.reason,
            changes: body.changes,
            dryRun: body.dryRun,
        });
        return (0, routeContext_1.sendJson)(res, result.status, result);
    }
    if (pathname === '/_hub/web-access') {
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: 'invalid_web_access',
                hint: 'Provide a JSON object with enabled, allowLocalhost and/or searchEngine.',
            });
        }
        const patch = {};
        if (body.enabled !== undefined) {
            if (typeof body.enabled !== 'boolean') {
                return (0, routeContext_1.sendJson)(res, 400, {
                    ok: false,
                    error: 'invalid_enabled',
                    hint: 'enabled must be a boolean.',
                });
            }
            patch.enabled = body.enabled;
        }
        if (body.allowLocalhost !== undefined) {
            if (typeof body.allowLocalhost !== 'boolean') {
                return (0, routeContext_1.sendJson)(res, 400, {
                    ok: false,
                    error: 'invalid_allow_localhost',
                    hint: 'allowLocalhost must be a boolean.',
                });
            }
            patch.allowLocalhost = body.allowLocalhost;
        }
        if (body.searchEngine !== undefined) {
            if (body.searchEngine !== 'auto' && body.searchEngine !== 'google' && body.searchEngine !== 'duckduckgo') {
                return (0, routeContext_1.sendJson)(res, 400, {
                    ok: false,
                    error: 'invalid_search_engine',
                    hint: "searchEngine must be 'auto', 'google' or 'duckduckgo'.",
                });
            }
            patch.searchEngine = body.searchEngine;
        }
        options.store.setWebAccessConfig(patch);
        try {
            options.broadcastState?.();
        }
        catch {
            /* best-effort */
        }
        (0, routeContext_1.sendJson)(res, 200, { ok: true, webAccess: options.store.getWebAccessConfig() });
        return;
    }
    if (pathname === '/_hub/browser/login-window') {
        if (!options.authBrowser || typeof options.authBrowser.openLoginWindow !== 'function') {
            return (0, routeContext_1.sendJson)(res, 503, {
                ok: false,
                error: 'auth_browser_unavailable',
                hint: 'Authenticated browser is not available in this runtime.',
            });
        }
        try {
            const result = await options.authBrowser.openLoginWindow(typeof body?.url === 'string' ? body.url : undefined);
            (0, routeContext_1.sendJson)(res, 200, { ok: true, ...result });
        }
        catch (error) {
            (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: 'invalid_login_url',
                message: error instanceof Error ? error.message : String(error),
            });
        }
        return;
    }
    if (pathname === '/_hub/local-model/config') {
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: 'invalid_local_model_config',
                hint: 'Provide a JSON object with enabled and/or idleTimeoutMs/idleTimeoutMinutes.',
            });
        }
        const patch = {};
        if (body.enabled !== undefined) {
            if (typeof body.enabled !== 'boolean') {
                return (0, routeContext_1.sendJson)(res, 400, {
                    ok: false,
                    error: 'invalid_enabled',
                    hint: 'enabled must be a boolean.',
                });
            }
            patch.enabled = body.enabled;
        }
        if (body.idleTimeoutMinutes !== undefined) {
            const minutes = Number(body.idleTimeoutMinutes);
            if (!Number.isFinite(minutes) || minutes <= 0) {
                return (0, routeContext_1.sendJson)(res, 400, {
                    ok: false,
                    error: 'invalid_idle_timeout',
                    hint: 'idleTimeoutMinutes must be a positive number.',
                });
            }
            patch.idleTimeoutMs = Math.round(minutes * 60000);
        }
        else if (body.idleTimeoutMs !== undefined) {
            const ms = Number(body.idleTimeoutMs);
            if (!Number.isFinite(ms) || ms <= 0) {
                return (0, routeContext_1.sendJson)(res, 400, {
                    ok: false,
                    error: 'invalid_idle_timeout',
                    hint: 'idleTimeoutMs must be a positive number.',
                });
            }
            patch.idleTimeoutMs = Math.round(ms);
        }
        try {
            const state = options.store.setLocalModelLifecycleConfig(patch);
            const config = (0, localModelLifecycle_1.normalizeLocalModelIdleConfig)(state.localModelLifecycle);
            options.localModelLifecycle?.setConfig(config);
            try {
                options.broadcastState?.();
            }
            catch {
                /* best-effort */
            }
            (0, routeContext_1.sendJson)(res, 200, {
                ok: true,
                config,
                ...(options.localModelLifecycle ? { localModelsStatus: options.localModelLifecycle.getStatus() } : {}),
            });
        }
        catch (error) {
            const routeError = error;
            (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: routeError.code ?? 'invalid_local_model_config',
                ...(routeError.hint ? { hint: routeError.hint } : {}),
                ...(routeError.message ? { message: routeError.message } : {}),
            });
        }
        return;
    }
    if (pathname === '/_hub/local-model/unload') {
        const raw = body && typeof body === 'object' && !Array.isArray(body)
            ? body
            : {};
        const providerRaw = raw.providerId ?? raw.provider_id;
        const modelRaw = raw.modelId ?? raw.model_id;
        if (providerRaw !== undefined && (typeof providerRaw !== 'string' || !providerRaw.trim())) {
            return (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: 'invalid_provider_id',
                hint: 'providerId must be a non-empty string.',
            });
        }
        if (modelRaw !== undefined && (typeof modelRaw !== 'string' || !modelRaw.trim())) {
            return (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: 'invalid_model_id',
                hint: 'modelId must be a non-empty string.',
            });
        }
        if (!options.localModelLifecycle) {
            return (0, routeContext_1.sendJson)(res, 503, {
                ok: false,
                error: 'local_model_lifecycle_unavailable',
                hint: 'Local model lifecycle manager is not available in this runtime.',
            });
        }
        const results = await options.localModelLifecycle.unloadNow(typeof providerRaw === 'string' ? providerRaw.trim() : undefined, typeof modelRaw === 'string' ? modelRaw.trim() : undefined);
        try {
            options.broadcastState?.();
        }
        catch {
            /* best-effort */
        }
        (0, routeContext_1.sendJson)(res, 200, {
            ok: true,
            results,
            localModelsStatus: options.localModelLifecycle.getStatus(),
        });
        return;
    }
    if (pathname.startsWith('/_hub/trae-worker/')) {
        const worker = options.traeWorker;
        if (!worker) {
            return (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'trae_worker_unavailable' });
        }
        const action = pathname.slice('/_hub/trae-worker/'.length);
        const broadcast = () => {
            try {
                options.broadcastState?.();
            }
            catch {
                /* best-effort */
            }
        };
        if (action === 'config') {
            const patch = {};
            if (typeof body.exePath === 'string')
                patch.exePath = body.exePath;
            if (body.cdpPort !== undefined)
                patch.cdpPort = Number(body.cdpPort);
            if (body.mcpPort !== undefined)
                patch.mcpPort = Number(body.mcpPort);
            if (typeof body.selectorsPath === 'string')
                patch.selectorsPath = body.selectorsPath;
            if (body.lightweightMode !== undefined)
                patch.lightweightMode = body.lightweightMode;
            if (typeof body.userDataDir === 'string')
                patch.userDataDir = body.userDataDir;
            if (typeof body.extensionsDir === 'string')
                patch.extensionsDir = body.extensionsDir;
            if (typeof body.lifecycleMode === 'string')
                patch.lifecycleMode = body.lifecycleMode;
            if (body.idleTtlMs !== undefined)
                patch.idleTtlMs = Number(body.idleTtlMs);
            if (body.offscreenWindow !== undefined)
                patch.offscreenWindow = body.offscreenWindow;
            if (body.slimProfile !== undefined)
                patch.slimProfile = body.slimProfile;
            if (typeof body.profileSeedDir === 'string')
                patch.profileSeedDir = body.profileSeedDir;
            const status = await worker.updateConfig(patch);
            broadcast();
            return (0, routeContext_1.sendJson)(res, 200, { ok: true, status, config: worker.getConfigPublic() });
        }
        if (action === 'selectors') {
            const content = body.content !== undefined
                ? body.content
                : body.json !== undefined
                    ? body.json
                    : body.selectors;
            if (typeof content !== 'string' &&
                (!content || typeof content !== 'object' || Array.isArray(content))) {
                return (0, routeContext_1.sendJson)(res, 400, {
                    ok: false,
                    error: 'selectors_content_required',
                    code: 'INVALID_SELECTORS',
                });
            }
            const result = worker.saveSelectors(content);
            broadcast();
            return (0, routeContext_1.sendJson)(res, 200, { ok: true, status: result.status, selectors: result.selectors });
        }
        if (action === 'rotate-token') {
            const status = worker.rotateToken();
            broadcast();
            return (0, routeContext_1.sendJson)(res, 200, { ok: true, status, config: worker.getConfigPublic() });
        }
        if (action === 'clear-cooldown') {
            worker.clearCooldown();
            for (const provider of options.store.getVisibleProviders()) {
                if (provider.driver === 'ide')
                    options.store.clearCooldownsForProvider(provider.id);
            }
            broadcast();
            return (0, routeContext_1.sendJson)(res, 200, { ok: true, status: worker.getPublicStatus() });
        }
        if (action === 'launch') {
            const launch = worker.launchTrae();
            broadcast();
            return (0, routeContext_1.sendJson)(res, 200, {
                ok: true,
                ...launch,
                status: worker.getPublicStatus(),
            });
        }
        if (action === 'self-check') {
            const result = await worker.selfCheck();
            broadcast();
            return (0, routeContext_1.sendJson)(res, 200, { ok: true, result, status: worker.getPublicStatus() });
        }
        if (action === 'mcp-config') {
            // Explicit copy action: only this authenticated response carries the
            // local MCP config with token; snapshots/broadcasts stay masked.
            return (0, routeContext_1.sendJson)(res, 200, {
                ok: true,
                json: worker.getMcpConfigJson(),
                mcpConfig: worker.getMcpConfigTemplate(),
            });
        }
        if (action === 'status') {
            return (0, routeContext_1.sendJson)(res, 200, {
                ok: true,
                status: worker.getPublicStatus(),
                config: worker.getConfigPublic(),
            });
        }
        return (0, routeContext_1.sendJson)(res, 404, { ok: false, error: 'unknown_trae_worker_action' });
    }
    return false;
}
//# sourceMappingURL=orchestratorRoutes.js.map