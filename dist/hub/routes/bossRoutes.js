"use strict";
/**
 * BOSS / Gemini lead mode routes: advisor coordinator and main-agent control.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.handleBossRoutes = handleBossRoutes;
exports.handleBossPostRoutes = handleBossPostRoutes;
const contractV1_1 = require("../contractV1");
const stateStore_1 = require("../stateStore");
const routeContext_1 = require("./routeContext");
function handleBossRoutes(ctx) {
    const { req, res, options, url, pathname, method } = ctx;
    if (method === 'GET' && pathname.startsWith('/_hub/advisor/')) {
        const coordinator = options.advisorCoordinator;
        if (!coordinator) {
            (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'advisor_not_configured' });
            return true;
        }
        if (pathname === '/_hub/advisor/status') {
            (0, routeContext_1.sendJson)(res, 200, { ok: true, advisor: coordinator.getStatus() });
            return true;
        }
        if (pathname === '/_hub/advisor/lead/workers') {
            const sessionLookup = (0, routeContext_1.extractSessionIdFromRequest)(req, url);
            if (sessionLookup.provided && !sessionLookup.sessionId) {
                (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
                return true;
            }
            try {
                const caps = (0, routeContext_1.getOrchestratorService)(options).getCapabilities(sessionLookup.sessionId ?? undefined);
                const busyChannels = typeof options.tasks.getBusyChannels === 'function' ? options.tasks.getBusyChannels() : [];
                (0, routeContext_1.sendJson)(res, 200, { ok: true, ...caps, busyChannels });
            }
            catch (error) {
                (0, routeContext_1.sendOrchestratorRouteError)(res, error);
            }
            return true;
        }
        if (pathname === '/_hub/advisor/facts' || pathname === '/_hub/advisor/manager/inbox') {
            const sessionLookup = (0, routeContext_1.extractSessionIdFromRequest)(req, url);
            if (sessionLookup.provided && !sessionLookup.sessionId) {
                (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
                return true;
            }
            try {
                if (pathname === '/_hub/advisor/facts') {
                    const facts = coordinator.getFacts(sessionLookup.sessionId ? { sessionId: sessionLookup.sessionId } : {});
                    (0, routeContext_1.sendJson)(res, 200, { ok: true, facts });
                    return true;
                }
                const inbox = coordinator.getManagerInbox({ sessionId: sessionLookup.sessionId ?? undefined });
                (0, routeContext_1.sendJson)(res, 200, inbox);
                return true;
            }
            catch (error) {
                const code = error.code;
                const statusMap = {
                    ADVISOR_NOT_INITIALIZED: 409,
                    SESSION_REQUIRED: 400,
                    INVALID_SESSION: 400,
                    SESSION_OUT_OF_SCOPE: 403,
                    SOLO_MODE_ACTIVE: 409,
                };
                const status = typeof code === 'string' ? (statusMap[code] ?? 500) : 500;
                (0, routeContext_1.sendJson)(res, status, {
                    ok: false,
                    error: error instanceof Error ? error.message : 'internal_error',
                    ...(code ? { code } : {}),
                });
                return true;
            }
        }
        (0, routeContext_1.sendJson)(res, 404, {
            ok: false,
            error: 'not_found',
            code: 'HUB_ROUTE_NOT_FOUND',
            hint: 'This Hub build may be stale; rebuild/restart the standalone Hub so /_hub/advisor/* routes are served.',
        });
        return true;
    }
    if (method === 'GET' && (pathname === '/_hub/main-agent' || pathname === '/_hub/main-agent/status')) {
        const state = options.store.getState();
        (0, routeContext_1.sendJson)(res, 200, {
            ok: true,
            mainAgent: options.store.getMainAgentView(),
            architecturePolicy: (0, contractV1_1.resolveArchitecturePolicy)(state.architecture),
        });
        return true;
    }
    return false;
}
async function handleBossPostRoutes(ctx, body) {
    const { req, res, options, url, pathname, method } = ctx;
    if (pathname.startsWith('/_hub/advisor/')) {
        const coordinator = options.advisorCoordinator;
        if (!coordinator) {
            (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'advisor_not_configured' });
            return;
        }
        if (pathname === '/_hub/advisor/poll-once') {
            const workspacePath = (0, routeContext_1.str)(body.workspacePath);
            const sessionId = (0, routeContext_1.str)(body.sessionId);
            const result = await coordinator.pollOnce({
                ...(workspacePath ? { workspacePath } : {}),
                ...(sessionId ? { sessionId } : {}),
            });
            (0, routeContext_1.sendJson)(res, 200, result);
            return;
        }
        if (pathname === '/_hub/advisor/wake') {
            const directiveId = (0, routeContext_1.str)(body.directiveId);
            const workspacePath = (0, routeContext_1.str)(body.workspacePath);
            const result = coordinator.wake({
                ...(directiveId ? { directiveId } : {}),
                ...(workspacePath ? { workspacePath } : {}),
            });
            (0, routeContext_1.sendJson)(res, 200, result);
            return;
        }
        if (pathname === '/_hub/advisor/enable') {
            const workspacePath = (0, routeContext_1.str)(body.workspacePath);
            (0, routeContext_1.sendJson)(res, 200, coordinator.enable(workspacePath ? { workspacePath } : {}));
            return;
        }
        if (pathname === '/_hub/advisor/disable') {
            (0, routeContext_1.sendJson)(res, 200, coordinator.disable());
            return;
        }
        if (pathname === '/_hub/advisor/emergency-stop') {
            const reason = (0, routeContext_1.str)(body.reason);
            (0, routeContext_1.sendJson)(res, 200, coordinator.emergencyStop(reason || undefined));
            return;
        }
        if (pathname === '/_hub/advisor/write-edits') {
            if (typeof body.allowWriteEdits !== 'boolean') {
                (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'allowWriteEdits (boolean) is required', code: 'INVALID_REQUEST' });
                return;
            }
            (0, routeContext_1.sendJson)(res, 200, coordinator.setAllowWriteEdits(body.allowWriteEdits));
            return;
        }
        if (pathname === '/_hub/advisor/lead/abort') {
            const taskId = (0, routeContext_1.str)(body.taskId) || (0, routeContext_1.str)(body.task_id);
            const runId = (0, routeContext_1.str)(body.runId) || (0, routeContext_1.str)(body.run_id);
            if (!taskId && !runId) {
                (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'taskId or runId is required', code: 'INVALID_REQUEST' });
                return;
            }
            if (runId) {
                const aborted = await (0, routeContext_1.getOrchestratorService)(options).abortRun(runId);
                (0, routeContext_1.sendJson)(res, 200, aborted);
                return;
            }
            const aborted = options.tasks.abortTask(taskId);
            (0, routeContext_1.sendJson)(res, 200, aborted);
            return;
        }
        if (pathname === '/_hub/advisor/lead/dispatch') {
            const leadCommandId = (0, routeContext_1.str)(body.leadCommandId) || (0, routeContext_1.str)(body.lead_command_id);
            const action = ((0, routeContext_1.str)(body.action) || '').toLowerCase();
            if (!leadCommandId) {
                (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'leadCommandId is required', code: 'LEAD_COMMAND_ID_REQUIRED' });
                return;
            }
            if (!['offload', 'delegate', 'dag'].includes(action)) {
                (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'action must be offload, delegate, or dag', code: 'INVALID_ACTION' });
                return;
            }
            if (coordinator.getStatus().state === 'paused_kill_switch') {
                (0, routeContext_1.sendJson)(res, 403, { ok: false, error: 'Advisor bridge is paused by Kill Switch.', code: 'WRITE_PAUSED' });
                return;
            }
            const sessionLookup = (0, routeContext_1.extractSessionIdFromRequest)(req, url, body);
            const dispatchSessionId = sessionLookup.sessionId ?? undefined;
            const effArch = options.store.getEffectiveState(dispatchSessionId).architecture;
            if ((0, contractV1_1.resolveArchitecturePolicy)(effArch).mode === 'solo') {
                (0, routeContext_1.sendJson)(res, 409, { ok: false, error: 'Solo mode is active; Gemini direct dispatch is blocked.', code: 'SOLO_MODE_ACTIVE' });
                return;
            }
            if (action === 'dag') {
                const dagSpec = (body.dag && typeof body.dag === 'object' ? body.dag : body);
                const created = await (0, routeContext_1.getOrchestratorService)(options).createRun(dagSpec);
                (0, routeContext_1.sendJson)(res, 200, { ok: true, leadCommandId, action, ...created });
                return;
            }
            const prompt = (0, routeContext_1.str)(body.prompt);
            if (!prompt) {
                (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'prompt is required', code: 'INVALID_REQUEST' });
                return;
            }
            const reqPayload = {
                prompt,
                ...((0, routeContext_1.str)(body.cwd) ? { cwd: (0, routeContext_1.str)(body.cwd) } : {}),
                ...((0, routeContext_1.str)(body.context) ? { context: (0, routeContext_1.str)(body.context) } : {}),
                ...(Array.isArray(body.files) ? { files: body.files.filter((x) => typeof x === 'string') } : {}),
                ...((0, routeContext_1.str)(body.permissionMode) || (0, routeContext_1.str)(body.permission_mode)
                    ? { permission_mode: (0, routeContext_1.str)(body.permissionMode) || (0, routeContext_1.str)(body.permission_mode) }
                    : {}),
                ...((0, routeContext_1.str)(body.engine) ? { engine: (0, routeContext_1.str)(body.engine) } : {}),
                ...((0, routeContext_1.str)(body.tier) ? { tier: (0, routeContext_1.str)(body.tier) } : {}),
                ...((0, routeContext_1.str)(body.thinkingLevel) || (0, routeContext_1.str)(body.thinking_level)
                    ? { thinking_level: (0, routeContext_1.str)(body.thinkingLevel) || (0, routeContext_1.str)(body.thinking_level) }
                    : {}),
                ...((0, routeContext_1.str)(body.sessionId) || (0, routeContext_1.str)(body.session_id)
                    ? { session_id: (0, routeContext_1.str)(body.sessionId) || (0, routeContext_1.str)(body.session_id) }
                    : {}),
                ...((0, routeContext_1.str)(body.workbuddyModel) || (0, routeContext_1.str)(body.workbuddy_model)
                    ? { workbuddy_model: (0, routeContext_1.str)(body.workbuddyModel) || (0, routeContext_1.str)(body.workbuddy_model) }
                    : {}),
                ...(dispatchSessionId ? { routing_session_id: dispatchSessionId } : {}),
            };
            const result = action === 'offload'
                ? await options.tasks.runOffload(reqPayload)
                : await options.tasks.runDelegate(reqPayload);
            (0, routeContext_1.sendJson)(res, 200, { ok: true, leadCommandId, action, ...result });
            return;
        }
        if (pathname === '/_hub/advisor/push-facts') {
            const sessionId = (0, routeContext_1.str)(body.sessionId);
            const result = await coordinator.pushFacts(sessionId ? { sessionId } : {});
            if (!result.ok) {
                (0, routeContext_1.sendJson)(res, result.code === 'ADVISOR_UNAVAILABLE' ? 503 : 502, result);
                return;
            }
            (0, routeContext_1.sendJson)(res, 200, result);
            return;
        }
        if (pathname === '/_hub/advisor/lead/enter') {
            const result = await coordinator.leadEnter({
                sessionId: body.sessionId,
                workspacePath: body.workspacePath,
            });
            (0, routeContext_1.sendJson)(res, 200, result);
            return;
        }
        if (pathname === '/_hub/advisor/lead/exit') {
            const result = await coordinator.leadExit({
                sessionId: body.sessionId,
                workspacePath: body.workspacePath,
                restoreArchitecture: body.restoreArchitecture,
                previousArchitecture: body.previousArchitecture,
            });
            (0, routeContext_1.sendJson)(res, 200, result);
            return;
        }
        if (pathname === '/_hub/advisor/lead/register-fork') {
            const result = coordinator.leadRegisterFork({
                parentSessionId: body.parentSessionId,
                forkSessionId: body.forkSessionId,
                workspacePath: body.workspacePath,
            });
            (0, routeContext_1.sendJson)(res, 200, result);
            return;
        }
        if (pathname === '/_hub/advisor/manager/claim') {
            const sessionLookup = (0, routeContext_1.extractSessionIdFromRequest)(req, url, body);
            if (sessionLookup.provided && !sessionLookup.sessionId) {
                (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
                return;
            }
            const result = coordinator.claimManagerItem({
                directiveId: body.directiveId,
                sessionId: body.sessionId ?? sessionLookup.sessionId ?? undefined,
            });
            (0, routeContext_1.sendJson)(res, 200, result);
            return;
        }
        if (pathname === '/_hub/advisor/manager/report') {
            const sessionLookup = (0, routeContext_1.extractSessionIdFromRequest)(req, url, body);
            if (sessionLookup.provided && !sessionLookup.sessionId) {
                (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
                return;
            }
            const reportSessionId = typeof body.sessionId === 'string' && body.sessionId.trim()
                ? body.sessionId.trim()
                : sessionLookup.sessionId;
            if (body.status === 'COMPLETED') {
                const reportArch = options.store.getEffectiveState(reportSessionId).architecture;
                if (reportArch?.mode === 'boss' && reportArch.strictRestrictions === true) {
                    const rawPaths = body.modifiedPaths ?? body.modified_paths;
                    const modifiedPaths = Array.isArray(rawPaths) ? rawPaths : [];
                    const recentTasks = (options.store.getState().tasks ?? [])
                        .filter((task) => !reportSessionId || task.sessionId === reportSessionId)
                        .slice()
                        .sort((a, b) => {
                        const ta = Date.parse(a.updatedAt || a.startedAt || '') || 0;
                        const tb = Date.parse(b.updatedAt || b.startedAt || '') || 0;
                        return tb - ta;
                    })
                        .slice(0, 20);
                    const verifications = recentTasks
                        .map((task) => task.verification)
                        .filter((v) => Boolean(v));
                    const orchestratorSummary = options.orchestrator?.getSummary?.();
                    if (Array.isArray(orchestratorSummary?.runs)) {
                        for (const run of orchestratorSummary.runs) {
                            if (!run?.verification || typeof run.verification.status !== 'string')
                                continue;
                            if (reportSessionId && run.sessionId && run.sessionId !== reportSessionId)
                                continue;
                            verifications.push(run.verification);
                        }
                    }
                    const hasFailedVerification = verifications.some((v) => v.status !== 'passed');
                    const hasPassedVerification = verifications.some((v) => v.status === 'passed');
                    if (hasFailedVerification || (modifiedPaths.length > 0 && !hasPassedVerification)) {
                        (0, routeContext_1.sendJson)(res, 409, {
                            ok: false,
                            error: 'BOSS_VERIFICATION_REQUIRED',
                            code: 'BOSS_VERIFICATION_REQUIRED',
                            message: 'BOSS strict mode requires project verification to pass before completing a directive.',
                        });
                        return;
                    }
                }
            }
            const result = await coordinator.reportManagerItem({
                directiveId: body.directiveId,
                sessionId: body.sessionId ?? sessionLookup.sessionId ?? undefined,
                status: body.status,
                summary: body.summary,
                modifiedPaths: body.modifiedPaths,
                code: body.code,
            });
            (0, routeContext_1.sendJson)(res, 200, result);
            return;
        }
        (0, routeContext_1.sendJson)(res, 404, { ok: false, error: 'not_found' });
        return;
    }
    if (pathname === '/_hub/main-agent/mode') {
        const modeRaw = body.operatingMode ?? body.mode;
        if (typeof modeRaw !== 'string' || !modeRaw.trim()) {
            return (0, routeContext_1.sendJson)(res, 400, {
                ok: false, error: 'invalid_main_agent_mode', code: 'invalid_main_agent_mode',
                hint: 'Provide operatingMode: "direct" or "packet_only".',
            });
        }
        const maxTokensRaw = body.maxReturnTokens;
        if (maxTokensRaw !== undefined && (typeof maxTokensRaw !== 'number' || !Number.isFinite(maxTokensRaw))) {
            return (0, routeContext_1.sendJson)(res, 400, {
                ok: false, error: 'invalid_max_return_tokens', code: 'invalid_max_return_tokens',
                hint: 'maxReturnTokens must be a finite number.',
            });
        }
        try {
            const archPolicy = (0, contractV1_1.resolveArchitecturePolicy)(options.store.getState().architecture);
            const normalizedRequested = typeof modeRaw === 'string' ? modeRaw.trim().toLowerCase() : '';
            if (normalizedRequested === 'direct' && (archPolicy.dispatchOnly || !archPolicy.canImplement)) {
                return (0, routeContext_1.sendJson)(res, 409, {
                    ok: false,
                    error: 'BOSS_IMPLEMENTATION_FORBIDDEN',
                    code: 'BOSS_IMPLEMENTATION_FORBIDDEN',
                    hint: 'BOSS architecture is dispatch-and-verify only; direct implementation is forbidden.',
                });
            }
            const maxReturnTokens = typeof maxTokensRaw === 'number' && Number.isFinite(maxTokensRaw) ? maxTokensRaw : undefined;
            const result = options.store.setMainAgentOperatingMode(modeRaw, maxReturnTokens !== undefined ? { maxReturnTokens } : {});
            try {
                options.broadcastState?.();
            }
            catch { /* best-effort */ }
            (0, routeContext_1.sendJson)(res, 200, { ok: true, operatingMode: result.state.mainAgent?.operatingMode ?? 'direct', mainAgent: result.mainAgent, state: result.state });
        }
        catch (error) {
            const routeError = error;
            const status = typeof routeError.status === 'number' && routeError.status >= 400 && routeError.status < 500 ? routeError.status : 400;
            (0, routeContext_1.sendJson)(res, status, {
                ok: false, error: routeError.code ?? 'invalid_main_agent_mode', code: routeError.code ?? 'invalid_main_agent_mode',
                ...(routeError.hint ? { hint: routeError.hint } : {}), ...(routeError.message ? { message: routeError.message } : {}),
            });
        }
        return;
    }
    if (pathname === '/_hub/main-agent/takeover') {
        try {
            const result = options.store.takeoverMainAgent(body, { env: options.env ?? process.env });
            try {
                options.broadcastState?.();
            }
            catch { /* best-effort */ }
            (0, routeContext_1.sendJson)(res, 200, { ok: true, action: result.action, handoff: result.handoff, mainAgent: result.mainAgent, state: result.state });
        }
        catch (error) {
            const routeError = error;
            const status = typeof routeError.status === 'number' && routeError.status >= 400 && routeError.status < 500 ? routeError.status : 400;
            (0, routeContext_1.sendJson)(res, status, {
                ok: false, error: routeError.code ?? 'main_agent_takeover_failed',
                ...(routeError.hint ? { hint: routeError.hint } : {}), ...(routeError.message ? { message: routeError.message } : {}),
                ...(routeError.details !== undefined ? { details: routeError.details } : {}),
            });
        }
        return;
    }
    if (pathname === '/_hub/main-agent/compact-return') {
        if (!body.report || typeof body.report !== 'object' || Array.isArray(body.report)) {
            return (0, routeContext_1.sendJson)(res, 400, {
                ok: false, error: 'invalid_subagent_report', code: 'invalid_subagent_report',
                hint: 'Provide a Contract v1 SubagentReport object in report.',
            });
        }
        const compactPolicy = (0, contractV1_1.resolveArchitecturePolicy)(options.store.getState().architecture);
        const compactBlind = compactPolicy.blindMainAgent || body.blind === true;
        try {
            const compact = (0, stateStore_1.buildMainAgentCompactReturn)({
                report: body.report,
                ...(body.acceptance && typeof body.acceptance === 'object' && !Array.isArray(body.acceptance)
                    ? { acceptance: body.acceptance } : {}),
                ...(typeof body.maxTokens === 'number' && Number.isFinite(body.maxTokens) ? { maxTokens: body.maxTokens } : {}),
                ...(typeof body.rawText === 'string' ? { rawText: body.rawText } : {}),
                ...(Array.isArray(body.decisions) ? { decisions: body.decisions.filter((d) => typeof d === 'string') } : {}),
                blind: compactBlind,
            });
            (0, routeContext_1.sendJson)(res, 200, { ok: true, mainAgent: compact, ...(compactBlind ? { blind: true } : {}) });
        }
        catch (error) {
            const routeError = error;
            (0, routeContext_1.sendJson)(res, 400, {
                ok: false, error: routeError.code ?? 'invalid_compact_return',
                ...(routeError.hint ? { hint: routeError.hint } : {}), ...(routeError.message ? { message: routeError.message } : {}),
            });
        }
        return;
    }
    return false;
}
//# sourceMappingURL=bossRoutes.js.map