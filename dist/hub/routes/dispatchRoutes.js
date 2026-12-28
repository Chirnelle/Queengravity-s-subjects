"use strict";
/**
 * Task dispatch routes: /delegate, /offload, /file-analysis, task messages and abort.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.handleDispatchRoutes = handleDispatchRoutes;
exports.handleDispatchPostRoutes = handleDispatchPostRoutes;
const contractV1_1 = require("../contractV1");
const stateStore_1 = require("../stateStore");
const verify_1 = require("../verify");
const fileAnalysisRouter_1 = require("../fileAnalysisRouter");
const routeContext_1 = require("./routeContext");
/**
 * Force the persisted task snapshot to `failed` after a rejected write contract.
 * Prefers an optional `store.patchTask` hook when present, otherwise patches via
 * the HubStateStore task APIs so `get_task_status` no longer reports `completed`.
 */
function markTaskFailed(store, taskId, error) {
    if (!taskId)
        return;
    try {
        const patchable = store;
        if (typeof patchable.patchTask === 'function') {
            patchable.patchTask(taskId, { status: 'failed', error });
            return;
        }
        const current = typeof patchable.findTask === 'function' ? patchable.findTask(taskId) : undefined;
        if (!current)
            return;
        const now = new Date().toISOString();
        store.upsertTask({
            ...current,
            status: 'failed',
            error,
            updatedAt: now,
            endedAt: current.endedAt ?? now,
        });
    }
    catch {
        // Best-effort status sync; the HTTP response still carries the rejected contract.
    }
}
function handleDispatchRoutes(ctx) {
    const { req, res, options, url, pathname, method } = ctx;
    if (method === 'GET' && pathname.startsWith('/_hub/tasks/')) {
        const rawId = pathname.slice('/_hub/tasks/'.length);
        let taskId = '';
        try {
            taskId = decodeURIComponent(rawId);
        }
        catch {
            taskId = '';
        }
        if (!taskId || taskId.includes('/')) {
            (0, routeContext_1.sendJson)(res, 404, { ok: false, error: 'task_not_found', code: 'task_not_found' });
            return true;
        }
        const detail = options.tasks.getTaskDetail(taskId);
        if (!detail) {
            (0, routeContext_1.sendJson)(res, 404, { ok: false, error: 'task_not_found', code: 'task_not_found' });
            return true;
        }
        (0, routeContext_1.sendJson)(res, 200, { ok: true, ...detail });
        return true;
    }
    return false;
}
async function handleDispatchPostRoutes(ctx, body) {
    const { req, res, options, url, pathname, method } = ctx;
    if (pathname === '/_hub/file-analysis') {
        const rawRoutingSession = typeof body.routing_session_id === 'string' ? body.routing_session_id.trim() : '';
        const routingSessionId = rawRoutingSession || undefined;
        const effectiveState = options.store.getEffectiveState(routingSessionId);
        const archPolicy = (0, contractV1_1.resolveArchitecturePolicy)(effectiveState.architecture);
        if (archPolicy.mode === 'solo' || (0, contractV1_1.isSoloModeActive)({ env: options.env ?? process.env, dirs: [] })) {
            (0, routeContext_1.sendJson)(res, 409, {
                ok: false,
                error: 'SOLO_MODE_ACTIVE',
                code: 'SOLO_MODE_ACTIVE',
                hint: 'Solo mode is active; file analysis offload dispatch is disabled.',
            });
            return;
        }
        if (!archPolicy.allowSubagents) {
            (0, routeContext_1.sendJson)(res, 409, {
                ok: false,
                error: 'ARCHITECTURE_MODE_BLOCKED',
                code: 'ARCHITECTURE_MODE_BLOCKED',
                hint: 'Custom architecture rule disables subagent dispatch (allowSubagents=false).',
            });
            return;
        }
        try {
            const analysisRequest = {
                analysis_id: typeof body.analysis_id === 'string' ? body.analysis_id : '',
                chunks: Array.isArray(body.chunks) ? body.chunks : [],
                ...(typeof body.max_parallel === 'number' ? { max_parallel: body.max_parallel } : {}),
                ...(typeof body.timeout_ms === 'number' ? { timeout_ms: body.timeout_ms } : {}),
                ...(Array.isArray(body.preferred_tiers)
                    ? { preferred_tiers: body.preferred_tiers }
                    : {}),
                ...(routingSessionId ? { routing_session_id: routingSessionId } : {}),
            };
            const result = await (0, fileAnalysisRouter_1.fanOutAndReduce)(analysisRequest, {
                store: options.store,
                tasks: options.tasks,
                env: options.env,
            });
            (0, routeContext_1.sendJson)(res, 200, result);
        }
        catch (error) {
            if (error instanceof fileAnalysisRouter_1.FileAnalysisRoutingError) {
                (0, routeContext_1.sendJson)(res, error.status && error.status >= 400 ? error.status : 400, {
                    ok: false,
                    error: error.code,
                    code: error.code,
                    message: error.message,
                });
                return;
            }
            (0, routeContext_1.sendJson)(res, 500, {
                ok: false,
                error: 'FILE_ANALYSIS_ROUTE_ERROR',
                code: 'FILE_ANALYSIS_ROUTE_ERROR',
                message: 'file analysis routing failed',
            });
        }
        return;
    }
    if (pathname === '/_hub/offload' || pathname === '/_hub/delegate') {
        const sessionLookup = (0, routeContext_1.extractSessionIdFromRequest)(req, url, body);
        if (sessionLookup.provided && !sessionLookup.sessionId) {
            (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
            return;
        }
        const routingSessionId = sessionLookup.sessionId ?? undefined;
        const effectiveDispatchState = options.store.getEffectiveState(routingSessionId);
        const isOffload = pathname === '/_hub/offload';
        const packetRaw = body.packet;
        const packetObj = packetRaw !== null && typeof packetRaw === 'object' && !Array.isArray(packetRaw)
            ? packetRaw
            : undefined;
        const soloDirs = [(0, routeContext_1.str)(body.cwd), (0, routeContext_1.str)(packetObj?.writeDomain)].filter(Boolean);
        const archState = effectiveDispatchState.architecture;
        const archPolicy = (0, contractV1_1.resolveArchitecturePolicy)(archState);
        const architectureMode = archPolicy.mode;
        if (architectureMode === 'solo' || (0, contractV1_1.isSoloModeActive)({ env: options.env ?? process.env, dirs: soloDirs })) {
            (0, routeContext_1.sendJson)(res, 409, {
                ok: false,
                error: 'SOLO_MODE_ACTIVE',
                code: 'SOLO_MODE_ACTIVE',
                hint: architectureMode === 'solo'
                    ? 'Solo mode is active in Subject Harness; switch architecture away from Solo to dispatch subagents.'
                    : 'Solo mode is active; the main agent must implement directly without dispatching subagents.',
            });
            return;
        }
        if (!archPolicy.allowSubagents) {
            (0, routeContext_1.sendJson)(res, 409, {
                ok: false,
                error: 'ARCHITECTURE_MODE_BLOCKED',
                code: 'ARCHITECTURE_MODE_BLOCKED',
                hint: 'Custom architecture rule disables subagent dispatch (allowSubagents=false).',
                architecturePolicy: archPolicy,
            });
            return;
        }
        if (architectureMode === 'boss' && !options.advisorCoordinator?.hasClaimedManagerDirective(routingSessionId)) {
            (0, routeContext_1.sendJson)(res, 409, {
                ok: false,
                error: 'BOSS_DIRECTIVE_REQUIRED',
                code: 'BOSS_DIRECTIVE_REQUIRED',
                hint: 'In Gemini lead mode, you must first call boss_manager_inbox and claim a user-confirmed Gemini directive via boss_manager_claim; do not dispatch any subagent without a claimed directive.',
            });
            return;
        }
        const mainAgentView = options.store.getMainAgentView();
        if (archPolicy.mode === 'demiurge' && typeof options.tasks.checkDemiurgeAdmission === 'function') {
            const admission = options.tasks.checkDemiurgeAdmission({
                sessionId: routingSessionId ?? 'default',
                architectureMode,
            });
            if (!admission.ok) {
                const denied = admission;
                (0, routeContext_1.sendJson)(res, denied.status, {
                    ok: false,
                    error: denied.code === 'SESSION_CIRCUIT_OPEN'
                        ? 'Demiurge session circuit is open after repeated failures; fall back to Solo immediately (do not sleep/schedule waiting for cooldown).'
                        : 'Subagent slots are saturated for Demiurge dispatch; wait or fall back to Solo.',
                    code: denied.code,
                    ...denied.details,
                });
                return;
            }
        }
        const packetOnly = mainAgentView.state.operatingMode === 'packet_only';
        if (packetOnly && packetRaw === undefined) {
            const bossRequired = archPolicy.requiresPacket && archPolicy.dispatchOnly;
            (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: bossRequired ? 'BOSS_PACKET_REQUIRED' : 'MAIN_AGENT_PACKET_REQUIRED',
                code: bossRequired ? 'BOSS_PACKET_REQUIRED' : 'MAIN_AGENT_PACKET_REQUIRED',
                ...(bossRequired ? { mainAgentCode: 'MAIN_AGENT_PACKET_REQUIRED' } : {}),
                hint: bossRequired
                    ? 'BOSS architecture dispatches Contract v1 packets only; direct/legacy implementation is forbidden.'
                    : 'MainAgent is in packet_only mode; provide a Contract v1 packet for dispatch.',
            });
            return;
        }
        if (packetRaw !== undefined) {
            const effectivePacketInput = packetRaw && typeof packetRaw === 'object' && !Array.isArray(packetRaw)
                ? {
                    ...packetRaw,
                    ...(!packetRaw.cwd && (0, routeContext_1.str)(body.cwd)
                        ? { cwd: (0, routeContext_1.str)(body.cwd) }
                        : {}),
                    ...(!packetRaw.engine && (0, routeContext_1.str)(body.engine)
                        ? { engine: (0, routeContext_1.str)(body.engine) }
                        : {}),
                    ...(!packetRaw.tier && (0, routeContext_1.str)(body.tier)
                        ? { tier: (0, routeContext_1.str)(body.tier) }
                        : {}),
                    ...(!packetRaw.thinkingLevel && (0, routeContext_1.str)(body.thinking_level)
                        ? { thinkingLevel: (0, routeContext_1.str)(body.thinking_level) }
                        : {}),
                }
                : packetRaw;
            let packet;
            try {
                packet = (0, contractV1_1.validateTaskPacket)(effectivePacketInput, { architectureState: archState });
            }
            catch (error) {
                const violationCode = error?.code;
                if (violationCode === 'PACKET_TOO_BROAD' ||
                    violationCode === 'WILDCARD_WRITE_FORBIDDEN' ||
                    violationCode === 'MISSING_ALLOWED_PATHS') {
                    options.tasks.recordDemiurgeMetric?.('rejectedTooBroad');
                }
                throw error;
            }
            const requiredTool = isOffload ? 'offload_fast_task' : 'delegate_heavy_subagent';
            if (packet.tool !== requiredTool) {
                throw new contractV1_1.ContractViolationError('TOOL_ROUTE_MISMATCH', `${pathname} requires packet.tool === "${requiredTool}" (got "${packet.tool}")`, 400);
            }
            (0, stateStore_1.assertMainAgentPacketDispatchAllowed)(packet, {
                env: options.env ?? process.env,
                lockedTarget: effectiveDispatchState.routing?.lockedTarget,
                architectureMode,
                architectureState: archState,
                mainAgentState: mainAgentView.state,
            });
            const envelope = (0, contractV1_1.buildDispatchEnvelope)(packet, {
                compaction: options.getCompactionConfig?.(),
                architectureState: archState,
            });
            const effectivePacket = envelope.packet;
            if (routingSessionId) {
                envelope.request.routing_session_id = routingSessionId;
            }
            const rawPacket = body.packet && typeof body.packet === 'object' ? body.packet : null;
            if (body.acknowledgeDirty === true ||
                body.acknowledge_dirty === true ||
                rawPacket?.acknowledgeDirty === true ||
                rawPacket?.acknowledge_dirty === true) {
                envelope.request.acknowledgeDirty = true;
            }
            if (body.webAccess === true || body.web_access === true) {
                envelope.request.webAccess = true;
            }
            const rawWebMode = body.webMode ?? body.web_mode;
            if (rawWebMode === 'fetch' || rawWebMode === 'browser' || rawWebMode === 'auth_browser') {
                envelope.request.webMode = rawWebMode;
            }
            if ((0, routeContext_1.str)(body.workbuddy_model) && !envelope.request.workbuddy_model) {
                envelope.request.workbuddy_model = (0, routeContext_1.str)(body.workbuddy_model);
            }
            const reportOpts = options.hubDir ? { hubDir: options.hubDir } : {};
            const verifyChanges = isOffload
                ? null
                : await (0, routeContext_1.trackDelegatedChanges)(options, envelope.request.cwd || effectivePacket.writeDomain);
            try {
                const result = isOffload
                    ? await options.tasks.runOffload(envelope.request)
                    : await options.tasks.runDelegate(envelope.request);
                const verification = verifyChanges ? await verifyChanges(result.taskId) : null;
                const rejected = Boolean(verification && verification.status !== 'passed');
                const workerReport = (0, contractV1_1.buildSubagentReportFromTaskResult)(effectivePacket, result, reportOpts);
                let report = verification && rejected ? (0, routeContext_1.withFailedVerification)(workerReport, verification) : workerReport;
                const acceptance = (0, contractV1_1.acceptSubagentReport)(effectivePacket, report, reportOpts);
                // Contract v1 write gate failures are terminal for this attempt: a write task that
                // changed nothing (or wrote outside allowedPaths) must not be reported as `ok: true`.
                // Verified runs keep their own verification outcome (VERIFY_FAILED / passed) instead.
                let writeContractFailure = null;
                if (!isOffload && !acceptance.accepted && !verification) {
                    const outOfScopeReason = acceptance.reasons.find((reason) => reason.includes('changedPath not allowed'));
                    const noChangesReason = acceptance.reasons.find((reason) => reason.includes('NO_CHANGES_WRITTEN'));
                    if (outOfScopeReason || noChangesReason) {
                        const code = outOfScopeReason ? 'OUT_OF_SCOPE_WRITE' : 'NO_CHANGES_WRITTEN';
                        const message = (outOfScopeReason ?? noChangesReason);
                        report = {
                            ...report,
                            status: 'failed',
                            failure: { code, kind: 'app-logic', terminal: false, retryable: true },
                        };
                        writeContractFailure = { code, message };
                        markTaskFailed(options.store, result.taskId, message);
                    }
                }
                const contract = {
                    version: contractV1_1.CONTRACT_VERSION,
                    accepted: acceptance.accepted,
                    reasons: acceptance.reasons,
                    ...(isOffload ? {} : { verification: verification ?? (verifyChanges ? routeContext_1.VERIFY_NOTHING_CHANGED : verify_1.VERIFY_NOT_CONFIGURED) }),
                };
                const headline = verification && rejected ? `${(0, routeContext_1.verificationHeadline)(verification)}\n` : '';
                const blind = archPolicy.blindMainAgent === true;
                if (writeContractFailure) {
                    (0, routeContext_1.sendJson)(res, 422, {
                        ok: false,
                        ...result,
                        ...(headline ? { text: `${headline}${result.text}` } : {}),
                        error: writeContractFailure.message,
                        code: writeContractFailure.code,
                        report,
                        contract,
                        architecturePolicy: archPolicy,
                    });
                    return;
                }
                if (packetOnly || blind) {
                    const compact = (0, stateStore_1.buildMainAgentCompactReturn)({
                        report,
                        acceptance,
                        maxTokens: mainAgentView.state.maxReturnTokens,
                        blind,
                        ...(typeof result.text === 'string' ? { rawText: result.text } : {}),
                        ...(archPolicy.dispatchOnly
                            ? { decisions: ['BOSS: dispatch + verify only; implementation delegated.'] }
                            : {}),
                    });
                    const bossVerification = archPolicy.dispatchOnly
                        ? {
                            dispatchOnly: true,
                            canImplement: false,
                            verificationRequired: true,
                            verified: acceptance.accepted,
                            requirementsImplemented: acceptance.accepted,
                            reasons: acceptance.reasons,
                            nextAction: compact.nextAction,
                        }
                        : undefined;
                    (0, routeContext_1.sendJson)(res, 200, {
                        ok: true,
                        taskId: result.taskId,
                        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
                        provider: result.provider,
                        model: result.model,
                        spent: result.spent,
                        tokens: result.tokens,
                        ...(result.metaLine ? { metaLine: result.metaLine } : {}),
                        text: `${headline}${compact.summary}`,
                        contract,
                        mainAgent: compact,
                        architecturePolicy: archPolicy,
                        ...(blind ? { blind: true } : {}),
                        ...(bossVerification ? { bossVerification } : {}),
                    });
                    return;
                }
                if (archPolicy.mode === 'demiurge') {
                    const rawText = typeof result.text === 'string' ? result.text : '';
                    const maxChars = 1500;
                    if (rawText.length > maxChars) {
                        const suffix = `\n...[truncated ${rawText.length - maxChars} chars; see report artifacts]`;
                        const clipped = `${rawText.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
                        (0, routeContext_1.sendJson)(res, 200, {
                            ok: true,
                            ...result,
                            text: `${headline}${clipped}`,
                            returnTruncated: true,
                            originalChars: rawText.length,
                            report,
                            contract,
                            architecturePolicy: archPolicy,
                        });
                        return;
                    }
                }
                (0, routeContext_1.sendJson)(res, 200, {
                    ok: true,
                    ...result,
                    ...(headline ? { text: `${headline}${result.text}` } : {}),
                    report,
                    contract,
                    architecturePolicy: archPolicy,
                });
                return;
            }
            catch (error) {
                const classified = (0, contractV1_1.classifyContractFailure)(error);
                const message = error instanceof Error ? error.message : String(error);
                const errObj = error !== null && typeof error === 'object'
                    ? error
                    : {};
                const details = errObj.details && typeof errObj.details === 'object' && !Array.isArray(errObj.details)
                    ? errObj.details
                    : {};
                const rawCode = (0, routeContext_1.str)(errObj.code) || (0, routeContext_1.str)(details.code) || classified.code;
                const rawStatus = typeof errObj.status === 'number'
                    ? errObj.status
                    : typeof errObj.statusCode === 'number'
                        ? errObj.statusCode
                        : typeof details.status === 'number'
                            ? details.status
                            : typeof details.statusCode === 'number'
                                ? details.statusCode
                                : undefined;
                const rawUpstream = details.upstream_status ?? errObj.upstream_status;
                const upstreamStatus = typeof rawUpstream === 'number'
                    ? rawUpstream
                    : typeof rawUpstream === 'string' && rawUpstream.trim() !== '' && Number.isFinite(Number(rawUpstream))
                        ? Number(rawUpstream)
                        : undefined;
                const effectiveUpstream = upstreamStatus ??
                    ((rawCode === 'http' || rawCode === 'rate_limit') && typeof rawStatus === 'number'
                        ? rawStatus
                        : undefined);
                const isUpstream = rawCode.startsWith('UPSTREAM_') ||
                    rawCode === 'CLI_FAILED' ||
                    ((rawCode === 'http' || rawCode === 'rate_limit') && typeof effectiveUpstream === 'number') ||
                    typeof upstreamStatus === 'number';
                const normalizedCode = rawCode === 'http' && typeof effectiveUpstream === 'number'
                    ? `UPSTREAM_HTTP_${effectiveUpstream}`
                    : rawCode;
                const isDirtyWriteAbort = rawCode === 'DIRTY_WRITE_ABORTED' ||
                    normalizedCode === 'DIRTY_WRITE_ABORTED' ||
                    classified.code === 'DIRTY_WRITE_ABORTED' ||
                    message.includes('DIRTY_WRITE_ABORTED');
                const failure = isUpstream
                    ? {
                        ...classified,
                        code: normalizedCode,
                        kind: 'api/network',
                        terminal: false,
                        retryable: true,
                    }
                    : classified;
                const pickField = (key) => details[key] ?? errObj[key];
                const rawActualChangedPaths = pickField('actualChangedPaths');
                const actualChangedPaths = Array.isArray(rawActualChangedPaths)
                    ? rawActualChangedPaths.filter((p) => typeof p === 'string' && p.trim().length > 0)
                    : [];
                const rawActualDiffHash = pickField('actualDiffHash');
                const actualDiffHash = typeof rawActualDiffHash === 'string' && rawActualDiffHash.trim().length > 0
                    ? rawActualDiffHash.trim()
                    : '';
                const failureReport = (0, contractV1_1.buildSubagentReport)({
                    packet: effectivePacket,
                    taskId: (0, routeContext_1.str)(errObj.taskId) || (0, routeContext_1.str)(errObj.task_id),
                    status: 'failed',
                    summary: message,
                    failure,
                    ...(actualChangedPaths.length > 0 ? { changedPaths: actualChangedPaths } : {}),
                    ...(actualDiffHash ? { diffHash: actualDiffHash } : {}),
                    ...reportOpts,
                });
                const hint = pickField('hint');
                const errStatus = isUpstream
                    ? effectiveUpstream === 429 ||
                        effectiveUpstream === 503 ||
                        /rate_limit|RATE_LIMITED_429|quota|quota_exhausted|timeout|TIMEOUT/.test(normalizedCode)
                        ? 503
                        : 502
                    : typeof errObj.status === 'number' && errObj.status >= 400 && errObj.status < 600
                        ? errObj.status
                        : 500;
                (0, routeContext_1.sendJson)(res, errStatus, {
                    ok: false,
                    error: message,
                    code: isDirtyWriteAbort ? 'DIRTY_WRITE_ABORTED' : normalizedCode,
                    ...(pickField('holderTaskId') !== undefined ? { holderTaskId: pickField('holderTaskId') } : {}),
                    ...(pickField('conflictPath') !== undefined ? { conflictPath: pickField('conflictPath') } : {}),
                    ...(pickField('elapsedMs') !== undefined ? { elapsedMs: pickField('elapsedMs') } : {}),
                    ...(pickField('dirtyPaths') !== undefined ? { dirtyPaths: pickField('dirtyPaths') } : {}),
                    ...(actualDiffHash ? { actualDiffHash } : {}),
                    ...(pickField('partialWriteState') !== undefined
                        ? { partialWriteState: pickField('partialWriteState') }
                        : {}),
                    ...(pickField('suggestedAction') !== undefined
                        ? { suggestedAction: pickField('suggestedAction') }
                        : {}),
                    ...(pickField('retryAfterMs') !== undefined ? { retryAfterMs: pickField('retryAfterMs') } : {}),
                    ...(pickField('deadlineMs') !== undefined ? { deadlineMs: pickField('deadlineMs') } : {}),
                    ...(pickField('stallTimeoutMs') !== undefined ? { stallTimeoutMs: pickField('stallTimeoutMs') } : {}),
                    ...(typeof hint === 'string' && hint.trim() ? { hint } : {}),
                    ...(isUpstream
                        ? {
                            failure_kind: 'api/network',
                            ...(typeof effectiveUpstream === 'number' ? { upstream_status: effectiveUpstream } : {}),
                            ...(pickField('failed_candidate') !== undefined
                                ? { failed_candidate: pickField('failed_candidate') }
                                : {}),
                            ...(pickField('tried_candidates') !== undefined
                                ? { tried_candidates: pickField('tried_candidates') }
                                : {}),
                            ...(pickField('available_providers') !== undefined
                                ? { available_providers: pickField('available_providers') }
                                : {}),
                            hint: typeof hint === 'string' && hint.trim()
                                ? hint
                                : 'Upstream provider error; do not retry immediately; check cooldown/model or switch provider.',
                        }
                        : {}),
                    report: failureReport,
                    contract: { version: contractV1_1.CONTRACT_VERSION, accepted: false, reasons: [failure.kind] },
                });
                return;
            }
        }
        // Legacy path (no contract packet): exact original mapping, plus BOSS/blind guards.
        if (archPolicy.requiresPacket) {
            (0, routeContext_1.sendJson)(res, 400, {
                ok: false,
                error: 'BOSS_PACKET_REQUIRED',
                code: 'BOSS_PACKET_REQUIRED',
                mainAgentCode: 'MAIN_AGENT_PACKET_REQUIRED',
                hint: 'BOSS architecture dispatches Contract v1 packets only; direct/legacy implementation is forbidden.',
            });
            return;
        }
        // Legacy project-verification flows (a registered verify project watching the target
        // cwd) remain dispatchable without a packet so Hub verification still guards writes.
        const legacyVerifyCwd = (0, routeContext_1.str)(body.cwd);
        const legacyVerifyAllowed = !isOffload &&
            Boolean(options.hubDir) &&
            Boolean(legacyVerifyCwd) &&
            new verify_1.ProjectVerifier(options.hubDir).watches(legacyVerifyCwd);
        if (!isOffload && archPolicy.requiresPacketForWrite === true && !legacyVerifyAllowed) {
            options.tasks.recordDemiurgeMetric?.('rejectedTooBroad');
            (0, routeContext_1.sendJson)(res, 422, {
                ok: false,
                error: 'DEMIURGE_PACKET_REQUIRED',
                code: 'DEMIURGE_PACKET_REQUIRED',
                hint: 'Demiurge write dispatches require a Contract v1 TaskPacket; read-only offload_fast_task may remain packet-less.',
                splitHint: 'Provide a delegate packet with <=3 allowedPaths, explicit acceptanceCriteria/verify, maxTurns<=10 and deadlineMs<=180000.',
            });
            return;
        }
        const prompt = (0, routeContext_1.str)(body.prompt);
        if (!prompt)
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'prompt_required' });
        const rawWebMode = body.webMode ?? body.web_mode;
        const webMode = rawWebMode === 'fetch' || rawWebMode === 'browser' || rawWebMode === 'auth_browser'
            ? rawWebMode
            : undefined;
        const request = {
            prompt,
            ...((0, routeContext_1.str)(body.context) ? { context: (0, routeContext_1.str)(body.context) } : {}),
            ...((0, routeContext_1.strArray)(body.files) ? { files: (0, routeContext_1.strArray)(body.files) } : {}),
            ...((0, routeContext_1.str)(body.tier) ? { tier: (0, routeContext_1.str)(body.tier) } : {}),
            ...((0, routeContext_1.str)(body.engine) ? { engine: (0, routeContext_1.str)(body.engine) } : {}),
            ...((0, routeContext_1.str)(body.workbuddy_model) ? { workbuddy_model: (0, routeContext_1.str)(body.workbuddy_model) } : {}),
            ...((0, routeContext_1.str)(body.session_id) ? { session_id: (0, routeContext_1.str)(body.session_id) } : {}),
            ...(routingSessionId ? { routing_session_id: routingSessionId } : {}),
            ...((0, routeContext_1.str)(body.thinking_level) ? { thinking_level: body.thinking_level } : {}),
            ...(typeof body.permission_mode === 'string' ? { permission_mode: body.permission_mode } : {}),
            ...((0, routeContext_1.str)(body.cwd) ? { cwd: (0, routeContext_1.str)(body.cwd) } : {}),
            ...(Array.isArray(body.messages) ? { messages: body.messages } : {}),
            ...(body.webAccess === true || body.web_access === true ? { webAccess: true } : {}),
            ...(webMode ? { webMode } : {}),
        };
        const verifyChanges = isOffload || !request.cwd ? null : await (0, routeContext_1.trackDelegatedChanges)(options, request.cwd);
        const rawResult = isOffload
            ? await options.tasks.runOffload(request)
            : await options.tasks.runDelegate(request);
        const verification = verifyChanges ? await verifyChanges(rawResult.taskId) : null;
        const verified = verification
            ? `${(0, routeContext_1.verificationHeadline)(verification)}\n${verification.output ? `${verification.output}\n\n` : ''}`
            : '';
        const result = verification ? { ...rawResult, text: `${verified}${rawResult.text}`, verification } : rawResult;
        if (archPolicy.blindMainAgent) {
            const outputChars = typeof result.text === 'string' ? result.text.length : 0;
            const manifestSummary = `[manifests-only] task=${result.taskId} status=completed provider=${result.provider} ` +
                `model=${result.model} changedPaths=0 artifacts=0 outputChars=${outputChars}`;
            const { text: _rawText, ...rest } = result;
            (0, routeContext_1.sendJson)(res, 200, {
                ok: true,
                ...rest,
                text: verification ? `${(0, routeContext_1.verificationHeadline)(verification)}\n${manifestSummary}` : manifestSummary,
                blind: true,
                architecturePolicy: archPolicy,
                manifest: {
                    taskId: result.taskId,
                    ...(result.sessionId ? { sessionId: result.sessionId } : {}),
                    provider: result.provider,
                    model: result.model,
                    spent: result.spent,
                    tokens: result.tokens,
                    outputChars,
                },
            });
            return;
        }
        let legacyResult = result;
        if (archPolicy.mode === 'demiurge') {
            const rawText = typeof result.text === 'string' ? result.text : '';
            const maxChars = 1500;
            if (rawText.length > maxChars) {
                const suffix = `\n...[truncated ${rawText.length - maxChars} chars; see report artifacts]`;
                const clipped = `${rawText.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
                legacyResult = {
                    ...result,
                    text: clipped,
                    returnTruncated: true,
                    originalChars: rawText.length,
                };
            }
        }
        (0, routeContext_1.sendJson)(res, 200, { ok: true, ...legacyResult });
        return;
    }
    if (pathname.startsWith('/_hub/tasks/') && pathname.endsWith('/message')) {
        const rawId = pathname.slice('/_hub/tasks/'.length, -'/message'.length);
        let taskId = '';
        try {
            taskId = decodeURIComponent(rawId);
        }
        catch {
            taskId = '';
        }
        if (!taskId || taskId.includes('/')) {
            (0, routeContext_1.sendJson)(res, 404, { ok: false, error: 'task_not_found', code: 'task_not_found' });
            return;
        }
        const message = (0, routeContext_1.str)(body.message) ?? (0, routeContext_1.str)(body.text) ?? '';
        const result = await options.tasks.sendTaskMessage(taskId, message);
        (0, routeContext_1.sendJson)(res, result.httpStatus, result);
        return;
    }
    if (pathname === '/_hub/abort') {
        const taskId = (0, routeContext_1.str)(body.task_id);
        if (!taskId)
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'task_id_required' });
        const result = options.tasks.abortTask(taskId);
        (0, routeContext_1.sendJson)(res, 200, result);
        return;
    }
    return false;
}
//# sourceMappingURL=dispatchRoutes.js.map