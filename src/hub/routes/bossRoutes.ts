/**
 * BOSS / Gemini lead mode routes: advisor coordinator and main-agent control.
 */

import {
  CONTRACT_VERSION,
  validateTaskPacket,
  ContractViolationError,
  isSoloModeActive,
  resolveArchitecturePolicy,
  buildDispatchEnvelope,
  buildSubagentReport,
  buildSubagentReportFromTaskResult,
  acceptSubagentReport,
  classifyContractFailure,
  type SubagentReport,
} from '../contractV1';
import { assertMainAgentPacketDispatchAllowed, buildMainAgentCompactReturn } from '../stateStore';
import type {
  OrchestratorService,
  CreateOrchestratorRunInput,
  OrchestratorCheckpointSaveInput,
} from '../orchestrator/adapters';

import {
  ANALYTICS_RANGES,
  HEARTBEAT_MS,
  MAX_SSE_BUFFERED_BYTES,
  TELEMETRY_PHASES,
  VERIFY_NOTHING_CHANGED,
  enrichSnapshot,
  extractSessionIdFromRequest,
  getActiveWorkbuddySource,
  getAutoMode,
  getHarnessLedger,
  getOrchestratorService,
  harnessHubDir,
  isSameOriginLoopback,
  pickWorkbuddyDriver,
  pickWorkbuddyModelsManager,
  readJsonBody,
  resolveCompactionConfig,
  resolveWorkbuddyRequestSource,
  sendGroupSchedulerError,
  sendHtml,
  sendJson,
  sendOrchestratorRouteError,
  str,
  strArray,
  trackDelegatedChanges,
  verificationHeadline,
  withFailedVerification,
  workbuddySourceMeta,
} from './routeContext';
import type { HubRouteContext, HubRoutesOptions } from './routeContext';

export function handleBossRoutes(ctx: HubRouteContext): boolean {
  const { req, res, options, url, pathname, method } = ctx;
  if (method === 'GET' && pathname.startsWith('/_hub/advisor/')) {
    const coordinator = options.advisorCoordinator;
    if (!coordinator) {
      sendJson(res, 503, { ok: false, error: 'advisor_not_configured' });
      return true;
    }
    if (pathname === '/_hub/advisor/status') {
      sendJson(res, 200, { ok: true, advisor: coordinator.getStatus() });
      return true;
    }
    if (pathname === '/_hub/advisor/lead/workers') {
      const sessionLookup = extractSessionIdFromRequest(req, url);
      if (sessionLookup.provided && !sessionLookup.sessionId) {
        sendJson(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
        return true;
      }
      try {
        const caps = getOrchestratorService(options).getCapabilities(sessionLookup.sessionId ?? undefined);
        const busyChannels = typeof options.tasks.getBusyChannels === 'function' ? options.tasks.getBusyChannels() : [];
        sendJson(res, 200, { ok: true, ...caps, busyChannels });
      } catch (error) {
        sendOrchestratorRouteError(res, error);
      }
      return true;
    }
    if (pathname === '/_hub/advisor/facts' || pathname === '/_hub/advisor/manager/inbox') {
      const sessionLookup = extractSessionIdFromRequest(req, url);
      if (sessionLookup.provided && !sessionLookup.sessionId) {
        sendJson(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
        return true;
      }
      try {
        if (pathname === '/_hub/advisor/facts') {
          const facts = coordinator.getFacts(sessionLookup.sessionId ? { sessionId: sessionLookup.sessionId } : {});
          sendJson(res, 200, { ok: true, facts });
          return true;
        }
        const inbox = coordinator.getManagerInbox({ sessionId: sessionLookup.sessionId ?? undefined });
        sendJson(res, 200, inbox);
        return true;
      } catch (error) {
        const code = (error as { code?: string }).code;
        const statusMap: Record<string, number> = {
          ADVISOR_NOT_INITIALIZED: 409,
          SESSION_REQUIRED: 400,
          INVALID_SESSION: 400,
          SESSION_OUT_OF_SCOPE: 403,
          SOLO_MODE_ACTIVE: 409,
        };
        const status = typeof code === 'string' ? (statusMap[code] ?? 500) : 500;
        sendJson(res, status, {
          ok: false,
          error: error instanceof Error ? error.message : 'internal_error',
          ...(code ? { code } : {}),
        });
        return true;
      }
    }
    sendJson(res, 404, {
      ok: false,
      error: 'not_found',
      code: 'HUB_ROUTE_NOT_FOUND',
      hint: 'This Hub build may be stale; rebuild/restart the standalone Hub so /_hub/advisor/* routes are served.',
    });
    return true;
  }

  if (method === 'GET' && (pathname === '/_hub/main-agent' || pathname === '/_hub/main-agent/status')) {
    const state = options.store.getState();
    sendJson(res, 200, {
      ok: true,
      mainAgent: options.store.getMainAgentView(),
      architecturePolicy: resolveArchitecturePolicy(state.architecture),
    });
    return true;
  }
  return false;
}

export async function handleBossPostRoutes(
  ctx: HubRouteContext,
  body: Record<string, unknown>,
): Promise<boolean | void> {
  const { req, res, options, url, pathname, method } = ctx;
        if (pathname.startsWith('/_hub/advisor/')) {
          const coordinator = options.advisorCoordinator;
          if (!coordinator) {
            sendJson(res, 503, { ok: false, error: 'advisor_not_configured' });
            return;
          }
          if (pathname === '/_hub/advisor/poll-once') {
            const workspacePath = str(body.workspacePath);
            const sessionId = str(body.sessionId);
            const result = await coordinator.pollOnce({
              ...(workspacePath ? { workspacePath } : {}),
              ...(sessionId ? { sessionId } : {}),
            });
            sendJson(res, 200, result);
            return;
          }
          if (pathname === '/_hub/advisor/wake') {
            const directiveId = str(body.directiveId);
            const workspacePath = str(body.workspacePath);
            const result = coordinator.wake({
              ...(directiveId ? { directiveId } : {}),
              ...(workspacePath ? { workspacePath } : {}),
            });
            sendJson(res, 200, result);
            return;
          }
          if (pathname === '/_hub/advisor/enable') {
            const workspacePath = str(body.workspacePath);
            sendJson(res, 200, coordinator.enable(workspacePath ? { workspacePath } : {}));
            return;
          }
          if (pathname === '/_hub/advisor/disable') {
            sendJson(res, 200, coordinator.disable());
            return;
          }
          if (pathname === '/_hub/advisor/emergency-stop') {
            const reason = str(body.reason);
            sendJson(res, 200, coordinator.emergencyStop(reason || undefined));
            return;
          }
          if (pathname === '/_hub/advisor/write-edits') {
            if (typeof body.allowWriteEdits !== 'boolean') {
              sendJson(res, 400, { ok: false, error: 'allowWriteEdits (boolean) is required', code: 'INVALID_REQUEST' });
              return;
            }
            sendJson(res, 200, coordinator.setAllowWriteEdits(body.allowWriteEdits));
            return;
          }
          if (pathname === '/_hub/advisor/lead/abort') {
            const taskId = str(body.taskId) || str(body.task_id);
            const runId = str(body.runId) || str(body.run_id);
            if (!taskId && !runId) {
              sendJson(res, 400, { ok: false, error: 'taskId or runId is required', code: 'INVALID_REQUEST' });
              return;
            }
            if (runId) {
              const aborted = await getOrchestratorService(options).abortRun(runId);
              sendJson(res, 200, aborted);
              return;
            }
            const aborted = options.tasks.abortTask(taskId!);
            sendJson(res, 200, aborted);
            return;
          }
          if (pathname === '/_hub/advisor/lead/dispatch') {
            const leadCommandId = str(body.leadCommandId) || str(body.lead_command_id);
            const action = (str(body.action) || '').toLowerCase();
            if (!leadCommandId) {
              sendJson(res, 400, { ok: false, error: 'leadCommandId is required', code: 'LEAD_COMMAND_ID_REQUIRED' });
              return;
            }
            if (!['offload', 'delegate', 'dag'].includes(action)) {
              sendJson(res, 400, { ok: false, error: 'action must be offload, delegate, or dag', code: 'INVALID_ACTION' });
              return;
            }
            if (coordinator.getStatus().state === 'paused_kill_switch') {
              sendJson(res, 403, { ok: false, error: 'Advisor bridge is paused by Kill Switch.', code: 'WRITE_PAUSED' });
              return;
            }
            const sessionLookup = extractSessionIdFromRequest(req, url, body);
            const dispatchSessionId = sessionLookup.sessionId ?? undefined;
            const effArch = options.store.getEffectiveState(dispatchSessionId).architecture;
            if (resolveArchitecturePolicy(effArch).mode === 'solo') {
              sendJson(res, 409, { ok: false, error: 'Solo mode is active; Gemini direct dispatch is blocked.', code: 'SOLO_MODE_ACTIVE' });
              return;
            }
            if (action === 'dag') {
              const dagSpec = (body.dag && typeof body.dag === 'object' ? body.dag : body) as unknown as CreateOrchestratorRunInput;
              const created = await getOrchestratorService(options).createRun(dagSpec);
              sendJson(res, 200, { ok: true, leadCommandId, action, ...created });
              return;
            }
            const prompt = str(body.prompt);
            if (!prompt) {
              sendJson(res, 400, { ok: false, error: 'prompt is required', code: 'INVALID_REQUEST' });
              return;
            }
            const reqPayload = {
              prompt,
              ...(str(body.cwd) ? { cwd: str(body.cwd) } : {}),
              ...(str(body.context) ? { context: str(body.context) } : {}),
              ...(Array.isArray(body.files) ? { files: body.files.filter((x): x is string => typeof x === 'string') } : {}),
              ...(str(body.permissionMode) || str(body.permission_mode)
                ? { permission_mode: str(body.permissionMode) || str(body.permission_mode) }
                : {}),
              ...(str(body.engine) ? { engine: str(body.engine) } : {}),
              ...(str(body.tier) ? { tier: str(body.tier) } : {}),
              ...(str(body.thinkingLevel) || str(body.thinking_level)
                ? { thinking_level: str(body.thinkingLevel) || str(body.thinking_level) }
                : {}),
              ...(str(body.sessionId) || str(body.session_id)
                ? { session_id: str(body.sessionId) || str(body.session_id) }
                : {}),
              ...(str(body.workbuddyModel) || str(body.workbuddy_model)
                ? { workbuddy_model: str(body.workbuddyModel) || str(body.workbuddy_model) }
                : {}),
              ...(dispatchSessionId ? { routing_session_id: dispatchSessionId } : {}),
            };
            const result =
              action === 'offload'
                ? await options.tasks.runOffload(reqPayload as Parameters<typeof options.tasks.runOffload>[0])
                : await options.tasks.runDelegate(reqPayload as Parameters<typeof options.tasks.runDelegate>[0]);
            sendJson(res, 200, { ok: true, leadCommandId, action, ...result });
            return;
          }
          if (pathname === '/_hub/advisor/push-facts') {
            const sessionId = str(body.sessionId);
            const result = await coordinator.pushFacts(sessionId ? { sessionId } : {});
            if (!result.ok) {
              sendJson(res, result.code === 'ADVISOR_UNAVAILABLE' ? 503 : 502, result);
              return;
            }
            sendJson(res, 200, result);
            return;
          }
          if (pathname === '/_hub/advisor/lead/enter') {
            const result = await coordinator.leadEnter({
              sessionId: body.sessionId,
              workspacePath: body.workspacePath,
            });
            sendJson(res, 200, result);
            return;
          }
          if (pathname === '/_hub/advisor/lead/exit') {
            const result = await coordinator.leadExit({
              sessionId: body.sessionId,
              workspacePath: body.workspacePath,
              restoreArchitecture: body.restoreArchitecture,
              previousArchitecture: body.previousArchitecture,
            });
            sendJson(res, 200, result);
            return;
          }
          if (pathname === '/_hub/advisor/lead/register-fork') {
            const result = coordinator.leadRegisterFork({
              parentSessionId: body.parentSessionId,
              forkSessionId: body.forkSessionId,
              workspacePath: body.workspacePath,
            });
            sendJson(res, 200, result);
            return;
          }
          if (pathname === '/_hub/advisor/manager/claim') {
            const sessionLookup = extractSessionIdFromRequest(req, url, body);
            if (sessionLookup.provided && !sessionLookup.sessionId) {
              sendJson(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
              return;
            }
            const result = coordinator.claimManagerItem({
              directiveId: body.directiveId,
              sessionId: body.sessionId ?? sessionLookup.sessionId ?? undefined,
            });
            sendJson(res, 200, result);
            return;
          }
          if (pathname === '/_hub/advisor/manager/report') {
            const sessionLookup = extractSessionIdFromRequest(req, url, body);
            if (sessionLookup.provided && !sessionLookup.sessionId) {
              sendJson(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
              return;
            }
            const reportSessionId =
              typeof body.sessionId === 'string' && body.sessionId.trim()
                ? body.sessionId.trim()
                : sessionLookup.sessionId;
            if (body.status === 'COMPLETED') {
              const reportArch = options.store.getEffectiveState(reportSessionId).architecture;
              if (reportArch?.mode === 'boss' && reportArch.strictRestrictions === true) {
                const rawPaths = body.modifiedPaths ?? (body as Record<string, unknown>).modified_paths;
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
                  .filter((v): v is NonNullable<typeof v> => Boolean(v));
                const orchestratorSummary = (options.orchestrator as
                  | {
                      getSummary?: () => {
                        runs?: Array<{ sessionId?: string; verification?: { status?: string } }>;
                      };
                    }
                  | undefined)?.getSummary?.();
                if (Array.isArray(orchestratorSummary?.runs)) {
                  for (const run of orchestratorSummary.runs) {
                    if (!run?.verification || typeof run.verification.status !== 'string') continue;
                    if (reportSessionId && run.sessionId && run.sessionId !== reportSessionId) continue;
                    verifications.push(run.verification as NonNullable<(typeof recentTasks)[number]['verification']>);
                  }
                }
                const hasFailedVerification = verifications.some((v) => v.status !== 'passed');
                const hasPassedVerification = verifications.some((v) => v.status === 'passed');
                if (hasFailedVerification || (modifiedPaths.length > 0 && !hasPassedVerification)) {
                  sendJson(res, 409, {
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
            sendJson(res, 200, result);
            return;
          }
          sendJson(res, 404, { ok: false, error: 'not_found' });
          return;
        }

        if (pathname === '/_hub/main-agent/mode') {
          const modeRaw = body.operatingMode ?? body.mode;
          if (typeof modeRaw !== 'string' || !modeRaw.trim()) {
            return sendJson(res, 400, {
              ok: false, error: 'invalid_main_agent_mode', code: 'invalid_main_agent_mode',
              hint: 'Provide operatingMode: "direct" or "packet_only".',
            });
          }
          const maxTokensRaw = body.maxReturnTokens;
          if (maxTokensRaw !== undefined && (typeof maxTokensRaw !== 'number' || !Number.isFinite(maxTokensRaw))) {
            return sendJson(res, 400, {
              ok: false, error: 'invalid_max_return_tokens', code: 'invalid_max_return_tokens',
              hint: 'maxReturnTokens must be a finite number.',
            });
          }
          try {
            const archPolicy = resolveArchitecturePolicy(options.store.getState().architecture);
            const normalizedRequested = typeof modeRaw === 'string' ? modeRaw.trim().toLowerCase() : '';
            if (normalizedRequested === 'direct' && (archPolicy.dispatchOnly || !archPolicy.canImplement)) {
              return sendJson(res, 409, {
                ok: false,
                error: 'BOSS_IMPLEMENTATION_FORBIDDEN',
                code: 'BOSS_IMPLEMENTATION_FORBIDDEN',
                hint: 'BOSS architecture is dispatch-and-verify only; direct implementation is forbidden.',
              });
            }
            const maxReturnTokens = typeof maxTokensRaw === 'number' && Number.isFinite(maxTokensRaw) ? maxTokensRaw : undefined;
            const result = options.store.setMainAgentOperatingMode(modeRaw, maxReturnTokens !== undefined ? { maxReturnTokens } : {});
            try { options.broadcastState?.(); } catch { /* best-effort */ }
            sendJson(res, 200, { ok: true, operatingMode: result.state.mainAgent?.operatingMode ?? 'direct', mainAgent: result.mainAgent, state: result.state });
          } catch (error) {
            const routeError = error as { code?: string; hint?: string; message?: string; status?: number };
            const status = typeof routeError.status === 'number' && routeError.status >= 400 && routeError.status < 500 ? routeError.status : 400;
            sendJson(res, status, {
              ok: false, error: routeError.code ?? 'invalid_main_agent_mode', code: routeError.code ?? 'invalid_main_agent_mode',
              ...(routeError.hint ? { hint: routeError.hint } : {}), ...(routeError.message ? { message: routeError.message } : {}),
            });
          }
          return;
        }

        if (pathname === '/_hub/main-agent/takeover') {
          try {
            const result = options.store.takeoverMainAgent(body, { env: options.env ?? process.env });
            try { options.broadcastState?.(); } catch { /* best-effort */ }
            sendJson(res, 200, { ok: true, action: result.action, handoff: result.handoff, mainAgent: result.mainAgent, state: result.state });
          } catch (error) {
            const routeError = error as { code?: string; hint?: string; message?: string; status?: number; details?: unknown };
            const status = typeof routeError.status === 'number' && routeError.status >= 400 && routeError.status < 500 ? routeError.status : 400;
            sendJson(res, status, {
              ok: false, error: routeError.code ?? 'main_agent_takeover_failed',
              ...(routeError.hint ? { hint: routeError.hint } : {}), ...(routeError.message ? { message: routeError.message } : {}),
              ...(routeError.details !== undefined ? { details: routeError.details } : {}),
            });
          }
          return;
        }

        if (pathname === '/_hub/main-agent/compact-return') {
          if (!body.report || typeof body.report !== 'object' || Array.isArray(body.report)) {
            return sendJson(res, 400, {
              ok: false, error: 'invalid_subagent_report', code: 'invalid_subagent_report',
              hint: 'Provide a Contract v1 SubagentReport object in report.',
            });
          }
          const compactPolicy = resolveArchitecturePolicy(options.store.getState().architecture);
          const compactBlind = compactPolicy.blindMainAgent || body.blind === true;
          try {
            const compact = buildMainAgentCompactReturn({
              report: body.report as Parameters<typeof buildMainAgentCompactReturn>[0]['report'],
              ...(body.acceptance && typeof body.acceptance === 'object' && !Array.isArray(body.acceptance)
                ? { acceptance: body.acceptance as { accepted: boolean; reasons: string[] } } : {}),
              ...(typeof body.maxTokens === 'number' && Number.isFinite(body.maxTokens) ? { maxTokens: body.maxTokens } : {}),
              ...(typeof body.rawText === 'string' ? { rawText: body.rawText } : {}),
              ...(Array.isArray(body.decisions) ? { decisions: body.decisions.filter((d): d is string => typeof d === 'string') } : {}),
              blind: compactBlind,
            });
            sendJson(res, 200, { ok: true, mainAgent: compact, ...(compactBlind ? { blind: true } : {}) });
          } catch (error) {
            const routeError = error as { code?: string; hint?: string; message?: string };
            sendJson(res, 400, {
              ok: false, error: routeError.code ?? 'invalid_compact_return',
              ...(routeError.hint ? { hint: routeError.hint } : {}), ...(routeError.message ? { message: routeError.message } : {}),
            });
          }
          return;
        }
  return false;
}
