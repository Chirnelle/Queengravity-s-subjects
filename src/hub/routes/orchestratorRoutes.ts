/**
 * Orchestrator, hub state, architecture/routing, session settings, local model and TRAE worker routes.
 */

import { normalizeLocalModelIdleConfig, type LocalModelLifecycleManager } from '../localModelLifecycle';
import type { AnalyticsRange, HubFlashEvent, HubPublicSnapshot, SessionArchitecturePatch, SessionRoutingPatch } from '../types';
import { normalizeSessionId, validateRoutingTargetInput } from '../types';
import {
  buildFailureDiagnosticsReport,
  evaluateProviderPreflight,
} from '../providerAvailability';
import {
  createDefaultCompactionConfig,
  sanitizeZeroBodyPayload,
  type ContextCompactionConfig,
  type ContextMessage,
} from '../contextCompactor';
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
import { AutoModeController, countDagWriteTasks } from '../autoMode';
import type { MemoryCandidateScorer } from '../routingPlan';
import { mapClassifierTaskType } from '../memory/middleware';
import type {
  OrchestratorService,
  CreateOrchestratorRunInput,
  OrchestratorCheckpointSaveInput,
  OrchestratorNonRoutableWorker,
} from '../orchestrator/adapters';
import type { ProviderBlockReason } from '../providerReadiness';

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

export function handleOrchestratorRoutes(ctx: HubRouteContext): boolean {
  const { req, res, options, url, pathname, method } = ctx;
  if (method === 'GET' && pathname === '/_hub/state') {
    const sessionLookup = extractSessionIdFromRequest(req, url);
    if (sessionLookup.provided && !sessionLookup.sessionId) {
      sendJson(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
      return true;
    }
    let snapshot = options.routerMemory
      ? (() => {
          const memoryScorer: MemoryCandidateScorer = (node, taskProfile) => {
            try {
              const profile = taskProfile as { taskType?: string; complexity?: string } | null;
              return options.routerMemory!.scoreCandidate({
                provider: node.provider as never,
                model: node.model as never,
                taskType: mapClassifierTaskType(profile?.taskType),
                complexity: (profile?.complexity ?? 'medium') as never,
                estInputTokens: 2000,
                strategy:
                  options.store.getState().routing?.lockedTarget === 'free_first' ? 'free_first' : 'balanced',
              });
            } catch {
              return null;
            }
          };
          return options.store.getPublicSnapshot(options.getDeepseekStats?.(), { memoryScorer });
        })()
      : options.store.getPublicSnapshot(options.getDeepseekStats?.());
    if (options.groupScheduler) {
      try {
        snapshot = { ...snapshot, providerGroupRuntime: options.groupScheduler.getRuntimeSnapshot(sessionLookup.sessionId ?? undefined) };
      } catch {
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
    if (advisorSummary) snapshot = { ...snapshot, advisor: advisorSummary };
    const freeAuthSession = options.freeProviderAuth?.getPublicSession();
    if (freeAuthSession) snapshot = { ...snapshot, freeAuthSession };
    sendJson(res, 200, sanitizeZeroBodyPayload(enrichSnapshot(snapshot, options)));
    return true;
  }

  if (method === 'GET' && pathname === '/_hub/architecture') {
    const sessionLookup = extractSessionIdFromRequest(req, url);
    if (sessionLookup.provided && !sessionLookup.sessionId) {
      sendJson(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
      return true;
    }
    const state = options.store.getEffectiveState(sessionLookup.sessionId);
    const arch = state.architecture;
    sendJson(res, 200, {
      ok: true,
      architecture: { ...arch, strictRestrictions: Boolean(arch?.strictRestrictions) },
      policy: resolveArchitecturePolicy(state.architecture),
      peerReview: state.peerReview,
      ...(sessionLookup.sessionId ? { sessionId: sessionLookup.sessionId } : {}),
    });
    return true;
  }

  if (method === 'GET' && pathname === '/_hub/session-settings') {
    const sessionLookup = extractSessionIdFromRequest(req, url);
    if (sessionLookup.provided && !sessionLookup.sessionId) {
      sendJson(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
      return true;
    }
    const globalState = options.store.getState();
    if (!sessionLookup.sessionId) {
      const sessions = options.store
        .listSessionSettings()
        .map(({ sessionId, settings }) => ({ sessionId, settings }));
      sendJson(res, 200, {
        ok: true,
        sessions,
        defaults: { architecture: globalState.architecture, routing: globalState.routing },
      });
      return true;
    }
    const settings = options.store.getSessionSettings(sessionLookup.sessionId) ?? null;
    const effective = options.store.getEffectiveState(sessionLookup.sessionId);
    sendJson(res, 200, {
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
    const config = normalizeLocalModelIdleConfig(options.store.getLocalModelLifecycleConfig());
    const localModelsStatus =
      options.localModelLifecycle?.getStatus() ?? options.store.getPublicSnapshot().localModelsStatus;
    sendJson(res, 200, { ok: true, config, localModelsStatus });
    return true;
  }

  if (method === 'GET' && pathname === '/_hub/compaction') {
    const compaction = resolveCompactionConfig(options);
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
      if (Number.isFinite(s) && s > 0) savedTokensEst += Math.floor(s);
    }
    sendJson(res, 200, {
      ok: true,
      compaction,
      stats: { totalCompactions, savedTokensEst, tasksWithCompaction },
    });
    return true;
  }

  if (method === 'GET' && pathname === '/_hub/analytics') {
    if (!options.analytics) {
      sendJson(res, 503, { ok: false, error: 'analytics_unavailable' });
      return true;
    }
    const provider = url.searchParams.get('provider') ?? 'all';
    const rangeParam = url.searchParams.get('range') ?? 'hour';
    if (!(ANALYTICS_RANGES as readonly string[]).includes(rangeParam)) {
      sendJson(res, 400, { ok: false, error: 'invalid_range' });
      return true;
    }
    const series = options.analytics.query(provider, rangeParam as AnalyticsRange);
    sendJson(res, 200, { ok: true, series });
    return true;
  }

  if (method === 'GET' && pathname === '/_hub/orchestrator/capabilities') {
    const sessionLookup = extractSessionIdFromRequest(req, url);
    if (sessionLookup.provided && !sessionLookup.sessionId) {
      sendJson(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
      return true;
    }
    try {
      const caps = getOrchestratorService(options).getCapabilities(sessionLookup.sessionId ?? undefined);
      const liveState = options.store.getState();
      const nowMs = Date.now();
      const normalizeWorkerProvider = (pid: string): string => {
        const lower = String(pid || '').toLowerCase();
        if (lower.startsWith('wb-cn')) return 'workbuddy-cn';
        if (lower.startsWith('wb-intl')) return 'workbuddy-intl';
        return lower.split(':')[0] || lower;
      };
      const preflightBlocked: OrchestratorNonRoutableWorker[] = [];
      const filteredWorkers = Array.isArray(caps.workers)
        ? caps.workers.filter((w) => {
            const preflight = evaluateProviderPreflight(
              normalizeWorkerProvider(w.providerId),
              liveState,
              nowMs,
            );
            if (!preflight.unavailable) return true;
            const reason = preflight.reason ?? 'unavailable';
            const blockReason: ProviderBlockReason =
              reason === 'not_logged_in' ? 'not_logged_in' : 'unavailable';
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
      const tiers = { ...(caps.tiers ?? {}) } as Record<string, number>;
      if (Array.isArray(filteredWorkers) && Array.isArray(caps.workers)) {
        for (const tier of Object.keys(tiers)) tiers[tier] = 0;
        for (const worker of filteredWorkers) tiers[worker.tier] = (tiers[worker.tier] ?? 0) + 1;
      }
      const effectiveArch = options.store.getEffectiveState(sessionLookup.sessionId).architecture;
      const busyChannels = typeof options.tasks.getBusyChannels === 'function'
        ? options.tasks.getBusyChannels()
        : [];
      const swarmEnabledSessions =
        typeof options.store.getSwarmEnabledSessions === 'function'
          ? options.store.getSwarmEnabledSessions()
          : [];
      const resolvedSwarmSessionId =
        sessionLookup.sessionId ??
        (typeof options.store.getLastActiveSessionId === 'function'
          ? options.store.getLastActiveSessionId()
          : null) ??
        (swarmEnabledSessions.length === 1 ? swarmEnabledSessions[0] : 'default');
      sendJson(res, 200, {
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
    } catch (error) {
      sendOrchestratorRouteError(res, error);
    }
    return true;
  }

  const orchManifestMatch =
    method === 'GET' ? /^\/_hub\/orchestrator\/runs\/([^/]+)\/manifests\/([^/]+)$/.exec(pathname) : null;
  if (orchManifestMatch) {
    try {
      let runId: string;
      let taskId: string;
      try {
        runId = decodeURIComponent(orchManifestMatch[1]);
        taskId = decodeURIComponent(orchManifestMatch[2]);
      } catch {
        sendJson(res, 400, { ok: false, error: 'invalid_path_id' });
        return true;
      }
      sendJson(res, 200, getOrchestratorService(options).readManifest(runId, taskId));
    } catch (error) {
      sendOrchestratorRouteError(res, error);
    }
    return true;
  }

  const orchCheckpointMatch =
    method === 'GET'
      ? /^\/_hub\/orchestrator\/runs\/([^/]+)\/checkpoints\/([^/]+)$/.exec(pathname)
      : null;
  if (orchCheckpointMatch) {
    try {
      let runId: string;
      let taskId: string;
      try {
        runId = decodeURIComponent(orchCheckpointMatch[1]);
        taskId = decodeURIComponent(orchCheckpointMatch[2]);
      } catch {
        sendJson(res, 400, { ok: false, error: 'invalid_path_id' });
        return true;
      }
      sendJson(res, 200, getOrchestratorService(options).readCheckpoint(runId, taskId));
    } catch (error) {
      sendOrchestratorRouteError(res, error);
    }
    return true;
  }

  const orchWaitMatch =
    method === 'GET' ? /^\/_hub\/orchestrator\/runs\/([^/]+)\/wait$/.exec(pathname) : null;
  if (orchWaitMatch) {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    void (async () => {
      try {
        let runId: string;
        try {
          runId = decodeURIComponent(orchWaitMatch[1]);
        } catch {
          sendJson(res, 400, { ok: false, error: 'invalid_run_id' });
          return;
        }
        const sinceRaw = url.searchParams.get('sinceSeq');
        const timeoutRaw = url.searchParams.get('timeoutMs');
        const sinceSeq = sinceRaw !== null && sinceRaw !== '' ? Number(sinceRaw) : undefined;
        if (sinceRaw !== null && sinceRaw !== '' && (typeof sinceSeq !== 'number' || !Number.isFinite(sinceSeq) || sinceSeq < 0)) {
          sendJson(res, 400, { ok: false, error: 'invalid_sinceSeq' });
          return;
        }
        const timeoutMs = timeoutRaw !== null && timeoutRaw !== '' ? Number(timeoutRaw) : undefined;
        if (timeoutRaw !== null && timeoutRaw !== '' && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0)) {
          sendJson(res, 400, { ok: false, error: 'invalid_timeoutMs' });
          return;
        }
        const response = await getOrchestratorService(options).waitForRun(runId, {
          ...(sinceSeq !== undefined ? { sinceSeq } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          signal: controller.signal,
        });
        sendJson(res, 200, response);
      } catch (error) {
        if (controller.signal.aborted) return;
        sendOrchestratorRouteError(res, error);
      }
    })();
    return true;
  }
  return false;
}

export async function handleOrchestratorPostRoutes(
  ctx: HubRouteContext,
  body: Record<string, unknown>,
): Promise<boolean | void> {
  const { req, res, options, url, pathname, method } = ctx;
        if (pathname === '/_hub/orchestrator/runs') {
          const sessionLookup = extractSessionIdFromRequest(req, url, body);
          if (sessionLookup.provided && !sessionLookup.sessionId) {
            sendJson(res, 400, {
              ok: false,
              error: 'invalid_session_id',
              hint: 'Provide a valid sessionId (1-128 chars).',
            });
            return;
          }
          const routingSessionId = sessionLookup.sessionId ?? undefined;
          const orchArchitecture = options.store.getEffectiveState(routingSessionId).architecture;
          const orchArchitectureMode = resolveArchitecturePolicy(orchArchitecture).mode;
          if (
            orchArchitectureMode === 'boss' &&
            !options.advisorCoordinator?.hasClaimedManagerDirective(routingSessionId)
          ) {
            sendJson(res, 409, {
              ok: false,
              error: 'BOSS_DIRECTIVE_REQUIRED',
              code: 'BOSS_DIRECTIVE_REQUIRED',
              hint: 'In Gemini lead mode, you must first call boss_manager_inbox and claim a user-confirmed Gemini directive via boss_manager_claim; do not dispatch any subagent without a claimed directive.',
            });
            return;
          }
          const created = await getOrchestratorService(options).createRun(
            body as unknown as CreateOrchestratorRunInput,
            routingSessionId,
          );
          getAutoMode(options).noteDag(routingSessionId, countDagWriteTasks(body));
          sendJson(res, 200, created);
          return;
        }

        const orchAbortMatch = /^\/_hub\/orchestrator\/runs\/([^/]+)\/abort$/.exec(pathname);
        if (orchAbortMatch) {
          let runId: string;
          try {
            runId = decodeURIComponent(orchAbortMatch[1]);
          } catch {
            sendJson(res, 400, { ok: false, error: 'invalid_run_id' });
            return;
          }
          const result = await getOrchestratorService(options).abortRun(runId);
          sendJson(res, 200, result);
          return;
        }

        const orchCheckpointSaveMatch =
          /^\/_hub\/orchestrator\/runs\/([^/]+)\/checkpoints\/([^/]+)$/.exec(pathname);
        if (orchCheckpointSaveMatch) {
          let runId: string;
          let taskId: string;
          try {
            runId = decodeURIComponent(orchCheckpointSaveMatch[1]);
            taskId = decodeURIComponent(orchCheckpointSaveMatch[2]);
          } catch {
            sendJson(res, 400, { ok: false, error: 'invalid_path_id' });
            return;
          }
          const result = getOrchestratorService(options).saveCheckpoint(
            runId,
            taskId,
            body as unknown as OrchestratorCheckpointSaveInput,
          );
          sendJson(res, 200, result);
          return;
        }

        const orchResumeMatch = /^\/_hub\/orchestrator\/runs\/([^/]+)\/resume$/.exec(pathname);
        if (orchResumeMatch) {
          let runId: string;
          try {
            runId = decodeURIComponent(orchResumeMatch[1]);
          } catch {
            sendJson(res, 400, { ok: false, error: 'invalid_run_id' });
            return;
          }
          const result = await getOrchestratorService(options).resumeRun(runId);
          sendJson(res, 200, result);
          return;
        }

        if (pathname === '/_hub/config/reload') {
          options.store.reloadConfigs();
          sendJson(res, 200, { ok: true });
          return;
        }

        if (pathname === '/_hub/routing') {
          const sessionLookup = extractSessionIdFromRequest(req, url, body);
          if (sessionLookup.provided && !sessionLookup.sessionId) {
            return sendJson(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
          }
          const patch: { allowAgentPickEngine?: boolean; lockedTarget?: string | null } = {};
          if (body.allowAgentPickEngine !== undefined) {
            if (typeof body.allowAgentPickEngine !== 'boolean') {
              return sendJson(res, 400, {
                ok: false,
                error: 'invalid_allow_agent_pick_engine',
                hint: 'allowAgentPickEngine must be a boolean.',
              });
            }
            patch.allowAgentPickEngine = body.allowAgentPickEngine;
          }
          if (body.lockedTarget !== undefined) {
            const parsed = validateRoutingTargetInput(body.lockedTarget);
            if (!parsed.ok) {
              return sendJson(res, 400, {
                ok: false,
                error: parsed.error ?? 'invalid_locked_target',
                ...(parsed.hint ? { hint: parsed.hint } : {}),
              });
            }
            patch.lockedTarget = parsed.canonical;
          }
          if (patch.allowAgentPickEngine === undefined && patch.lockedTarget === undefined) {
            return sendJson(res, 400, {
              ok: false,
              error: 'routing_fields_required',
              hint: 'Provide allowAgentPickEngine and/or lockedTarget (null, "", or "auto" to unlock).',
            });
          }
          try {
            if (sessionLookup.sessionId) {
              const state = options.store.setSessionSettings(sessionLookup.sessionId, {
                routing: patch as SessionRoutingPatch,
              });
              try {
                options.broadcastState?.();
              } catch {
                /* best-effort */
              }
              const effective = options.store.getEffectiveState(sessionLookup.sessionId);
              sendJson(res, 200, {
                ok: true,
                sessionId: sessionLookup.sessionId,
                routing: effective.routing,
                sessionSettings: options.store.getSessionSettings(sessionLookup.sessionId) ?? null,
                state,
              });
            } else {
              const state = options.store.setRouting(patch);
              sendJson(res, 200, { ok: true, routing: state.routing, state });
            }
          } catch (error) {
            const routeError = error as { code?: string; hint?: string; message?: string };
            sendJson(res, 400, {
              ok: false,
              error: routeError.code ?? 'invalid_locked_target',
              ...(routeError.hint ? { hint: routeError.hint } : {}),
              ...(routeError.message ? { message: routeError.message } : {}),
            });
          }
          return;
        }

        if (pathname === '/_hub/routing/temporary-boost' || pathname === '/api/routing/temporary-boost') {
          const sessionLookup = extractSessionIdFromRequest(req, url, body);
          if (sessionLookup.provided && !sessionLookup.sessionId) {
            return sendJson(res, 400, {
              ok: false,
              error: 'invalid_session_id',
              hint: 'Provide a valid sessionId (1-128 chars).',
            });
          }
          const sessionId = sessionLookup.sessionId ?? undefined;
          const broadcast = () => {
            try {
              options.broadcastState?.();
            } catch {
              /* best-effort */
            }
          };
          const providerRaw = body.providerId ?? body.provider;
          if (providerRaw !== undefined && (typeof providerRaw !== 'string' || !providerRaw.trim())) {
            return sendJson(res, 400, {
              ok: false,
              error: 'invalid_provider_id',
              hint: 'providerId must be a non-empty string.',
            });
          }
          const providerId = typeof providerRaw === 'string' ? providerRaw.trim() : undefined;
          if (body.clear !== undefined && typeof body.clear !== 'boolean') {
            return sendJson(res, 400, {
              ok: false,
              error: 'invalid_clear',
              hint: 'clear must be a boolean.',
            });
          }
          const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
          const clearRequested = body.clear === true || action === 'clear';
          const levelRaw = body.level;
          if (levelRaw !== undefined && levelRaw !== 'high' && levelRaw !== 'max') {
            return sendJson(res, 400, {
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
              return sendJson(res, 400, {
                ok: false,
                error: 'invalid_boost',
                hint: 'boost must be a finite number.',
              });
            }
          }
          const boost = boostRaw !== undefined ? Number(boostRaw) : undefined;
          const ttlRaw = body.ttlMs ?? body.durationMs;
          let ttlMs: number | undefined;
          if (ttlRaw !== undefined) {
            ttlMs = typeof ttlRaw === 'number' ? ttlRaw : Number(ttlRaw);
            if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
              return sendJson(res, 400, {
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
            } else {
              if (!providerId) {
                return sendJson(res, 400, {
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
            return sendJson(res, 200, { ok: true, temporaryBoosts });
          } catch (error) {
            const routeError = error as { code?: string; hint?: string; message?: string };
            return sendJson(res, 400, {
              ok: false,
              error: routeError.code ?? 'invalid_temporary_boost',
              ...(routeError.hint ? { hint: routeError.hint } : {}),
              ...(routeError.message ? { message: routeError.message } : {}),
            });
          }
        }

        if (pathname === '/_hub/architecture') {
          const sessionLookup = extractSessionIdFromRequest(req, url, body);
          if (sessionLookup.provided && !sessionLookup.sessionId) {
            return sendJson(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
          }
          if (body.restorePrevious !== undefined && typeof body.restorePrevious !== 'boolean') {
            return sendJson(res, 400, {
              ok: false,
              error: 'invalid_restore_previous',
              hint: 'restorePrevious must be a boolean.',
            });
          }
          const restorePrevious = body.restorePrevious === true;
          const hasStrictRestrictions = body.strictRestrictions !== undefined;
          if (hasStrictRestrictions && typeof body.strictRestrictions !== 'boolean') {
            return sendJson(res, 400, {
              ok: false,
              error: 'invalid_strict_restrictions',
              hint: 'strictRestrictions must be a boolean.',
            });
          }
          const strictRestrictions = hasStrictRestrictions ? (body.strictRestrictions as boolean) : undefined;
          const hasMode = body.mode !== undefined && body.mode !== null && String(body.mode).trim() !== '';
          const hasCustomRule = body.customRule !== undefined;
          const hasAutoLevel = body.autoLevel !== undefined && Boolean(sessionLookup.sessionId);
          if (!restorePrevious && !hasMode && !hasCustomRule && !hasStrictRestrictions && !hasAutoLevel) {
            return sendJson(res, 400, {
              ok: false,
              error: 'mode_required',
              hint: 'Provide mode (solo|auto|demiurge|orchestrator|boss|custom), restorePrevious: true, customRule, strictRestrictions, or autoLevel with a sessionId.',
            });
          }
          if (hasCustomRule && (body.customRule === null || typeof body.customRule !== 'object' || Array.isArray(body.customRule))) {
            return sendJson(res, 400, {
              ok: false,
              error: 'invalid_custom_rule',
              hint: 'customRule must be an object.',
            });
          }
          try {
            if (sessionLookup.sessionId) {
              const architecturePatch: SessionArchitecturePatch = {};
              if (hasMode) architecturePatch.mode = body.mode as string;
              if (restorePrevious) architecturePatch.restorePrevious = true;
              if (hasCustomRule) architecturePatch.customRule = body.customRule as Record<string, unknown>;
              if (hasAutoLevel) architecturePatch.autoLevel = String(body.autoLevel);
              if (hasStrictRestrictions) architecturePatch.strictRestrictions = strictRestrictions;
              const state = options.store.setSessionSettings(sessionLookup.sessionId, {
                architecture: architecturePatch,
              });
              try {
                options.broadcastState?.();
              } catch {
                /* best-effort */
              }
              const effective = options.store.getEffectiveState(sessionLookup.sessionId);
              sendJson(res, 200, {
                ok: true,
                sessionId: sessionLookup.sessionId,
                architecture: effective.architecture,
                policy: resolveArchitecturePolicy(effective.architecture),
                peerReview: effective.peerReview,
                sessionSettings: options.store.getSessionSettings(sessionLookup.sessionId) ?? null,
                effective: { architecture: effective.architecture, routing: effective.routing },
                state,
              });
            } else {
              let state;
              if (!hasMode && !restorePrevious && hasCustomRule && !hasStrictRestrictions) {
                state = options.store.setCustomArchitectureRule(body.customRule as Record<string, unknown>);
              } else {
                const opts: {
                  restorePrevious?: boolean;
                  customRule?: Record<string, unknown>;
                  strictRestrictions?: boolean;
                } = {};
                if (restorePrevious) opts.restorePrevious = true;
                if (hasCustomRule) opts.customRule = body.customRule as Record<string, unknown>;
                if (hasStrictRestrictions) opts.strictRestrictions = strictRestrictions;
                state = options.store.setArchitectureMode(hasMode ? (body.mode as string) : undefined, opts);
              }
              try {
                options.broadcastState?.();
              } catch {
                /* best-effort */
              }
              sendJson(res, 200, {
                ok: true,
                architecture: state.architecture,
                policy: resolveArchitecturePolicy(state.architecture),
                peerReview: state.peerReview,
                state,
              });
            }
          } catch (error) {
            const routeError = error as { code?: string; hint?: string; message?: string };
            const statusMap: Record<string, number> = { strict_restrictions_not_allowed: 400 };
            const status = typeof routeError.code === 'string' ? (statusMap[routeError.code] ?? 400) : 400;
            sendJson(res, status, {
              ok: false,
              error: routeError.code ?? 'invalid_architecture',
              ...(routeError.hint ? { hint: routeError.hint } : {}),
              ...(routeError.message ? { message: routeError.message } : {}),
            });
          }
          return;
        }

        if (pathname === '/_hub/auto/activity') {
          sendJson(res, 200, { ok: true, ...getAutoMode(options).observe(body) });
          return;
        }

        if (pathname === '/_hub/session-settings') {
          const sessionLookup = extractSessionIdFromRequest(req, url, body);
          if (!sessionLookup.provided || !sessionLookup.sessionId) {
            return sendJson(res, 400, {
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
              } catch {
                /* best-effort */
              }
              const effective = options.store.getEffectiveState(sessionId);
              sendJson(res, 200, {
                ok: true,
                sessionId,
                cleared: true,
                settings: null,
                effective: { architecture: effective.architecture, routing: effective.routing },
                state,
              });
              return;
            }
            const patch: { architecture?: SessionArchitecturePatch; routing?: SessionRoutingPatch } = {};
            if (body.architecture !== undefined) {
              if (body.architecture === null || typeof body.architecture !== 'object' || Array.isArray(body.architecture)) {
                return sendJson(res, 400, { ok: false, error: 'invalid_architecture', hint: 'architecture must be an object.' });
              }
              patch.architecture = body.architecture as SessionArchitecturePatch;
            }
            if (body.routing !== undefined) {
              if (body.routing === null || typeof body.routing !== 'object' || Array.isArray(body.routing)) {
                return sendJson(res, 400, { ok: false, error: 'invalid_routing', hint: 'routing must be an object.' });
              }
              patch.routing = body.routing as SessionRoutingPatch;
            }
            if (!patch.architecture && !patch.routing) {
              return sendJson(res, 400, {
                ok: false,
                error: 'session_settings_fields_required',
                hint: 'Provide architecture and/or routing overrides, or clear: true.',
              });
            }
            const state = options.store.setSessionSettings(sessionId, patch);
            try {
              options.broadcastState?.();
            } catch {
              /* best-effort */
            }
            const effective = options.store.getEffectiveState(sessionId);
            sendJson(res, 200, {
              ok: true,
              sessionId,
              settings: options.store.getSessionSettings(sessionId) ?? null,
              architecture: effective.architecture,
              routing: effective.routing,
              policy: resolveArchitecturePolicy(effective.architecture),
              peerReview: effective.peerReview,
              effective: { architecture: effective.architecture, routing: effective.routing },
              state,
            });
            return;
          } catch (error) {
            const routeError = error as { code?: string; hint?: string; message?: string };
            sendJson(res, 400, {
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
            return sendJson(res, 400, {
              ok: false,
              error: 'invalid_peer_review_policy',
              hint: 'Provide a peerReview patch object.',
            });
          }
          const patch: Record<string, unknown> = {};
          for (const key of [
            'enabled',
            'maxRounds',
            'reviewerStrategy',
            'maxReviewCostUsd',
            'stopOnPassOrNoDiff',
            'onExhausted',
          ] as const) {
            if (body[key] !== undefined) patch[key] = body[key];
          }
          try {
            const state = options.store.setPeerReviewPolicy(patch);
            try {
              options.broadcastState?.();
            } catch {
              /* best-effort */
            }
            sendJson(res, 200, {
              ok: true,
              architecture: state.architecture,
              peerReview: state.peerReview,
              state,
            });
          } catch (error) {
            const routeError = error as { code?: string; hint?: string; message?: string };
            sendJson(res, 400, {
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
            return sendJson(res, 400, { ok: false, code: 'INVALID_CHANGES', error: 'Provide a JSON object with reason and changes.' });
          }
          const result = options.store.proposeOrApplyAutoTune({
            reason: body.reason,
            changes: body.changes,
            dryRun: body.dryRun,
          });
          return sendJson(res, result.status, result);
        }

        if (pathname === '/_hub/web-access') {
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return sendJson(res, 400, {
              ok: false,
              error: 'invalid_web_access',
              hint: 'Provide a JSON object with enabled, allowLocalhost and/or searchEngine.',
            });
          }
          const patch: { enabled?: boolean; allowLocalhost?: boolean; searchEngine?: 'auto' | 'google' | 'duckduckgo' } = {};
          if (body.enabled !== undefined) {
            if (typeof body.enabled !== 'boolean') {
              return sendJson(res, 400, {
                ok: false,
                error: 'invalid_enabled',
                hint: 'enabled must be a boolean.',
              });
            }
            patch.enabled = body.enabled;
          }
          if (body.allowLocalhost !== undefined) {
            if (typeof body.allowLocalhost !== 'boolean') {
              return sendJson(res, 400, {
                ok: false,
                error: 'invalid_allow_localhost',
                hint: 'allowLocalhost must be a boolean.',
              });
            }
            patch.allowLocalhost = body.allowLocalhost;
          }
          if (body.searchEngine !== undefined) {
            if (body.searchEngine !== 'auto' && body.searchEngine !== 'google' && body.searchEngine !== 'duckduckgo') {
              return sendJson(res, 400, {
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
          } catch {
            /* best-effort */
          }
          sendJson(res, 200, { ok: true, webAccess: options.store.getWebAccessConfig() });
          return;
        }

        if (pathname === '/_hub/browser/login-window') {
          if (!options.authBrowser || typeof options.authBrowser.openLoginWindow !== 'function') {
            return sendJson(res, 503, {
              ok: false,
              error: 'auth_browser_unavailable',
              hint: 'Authenticated browser is not available in this runtime.',
            });
          }
          try {
            const result = await options.authBrowser.openLoginWindow(
              typeof body?.url === 'string' ? body.url : undefined,
            );
            sendJson(res, 200, { ok: true, ...result });
          } catch (error) {
            sendJson(res, 400, {
              ok: false,
              error: 'invalid_login_url',
              message: error instanceof Error ? error.message : String(error),
            });
          }
          return;
        }

        if (pathname === '/_hub/local-model/config') {
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return sendJson(res, 400, {
              ok: false,
              error: 'invalid_local_model_config',
              hint: 'Provide a JSON object with enabled and/or idleTimeoutMs/idleTimeoutMinutes.',
            });
          }
          const patch: { enabled?: boolean; idleTimeoutMs?: number } = {};
          if (body.enabled !== undefined) {
            if (typeof body.enabled !== 'boolean') {
              return sendJson(res, 400, {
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
              return sendJson(res, 400, {
                ok: false,
                error: 'invalid_idle_timeout',
                hint: 'idleTimeoutMinutes must be a positive number.',
              });
            }
            patch.idleTimeoutMs = Math.round(minutes * 60_000);
          } else if (body.idleTimeoutMs !== undefined) {
            const ms = Number(body.idleTimeoutMs);
            if (!Number.isFinite(ms) || ms <= 0) {
              return sendJson(res, 400, {
                ok: false,
                error: 'invalid_idle_timeout',
                hint: 'idleTimeoutMs must be a positive number.',
              });
            }
            patch.idleTimeoutMs = Math.round(ms);
          }
          try {
            const state = options.store.setLocalModelLifecycleConfig(patch);
            const config = normalizeLocalModelIdleConfig(state.localModelLifecycle);
            options.localModelLifecycle?.setConfig(config);
            try {
              options.broadcastState?.();
            } catch {
              /* best-effort */
            }
            sendJson(res, 200, {
              ok: true,
              config,
              ...(options.localModelLifecycle ? { localModelsStatus: options.localModelLifecycle.getStatus() } : {}),
            });
          } catch (error) {
            const routeError = error as { code?: string; hint?: string; message?: string };
            sendJson(res, 400, {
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
            ? (body as Record<string, unknown>)
            : {};
          const providerRaw = raw.providerId ?? raw.provider_id;
          const modelRaw = raw.modelId ?? raw.model_id;
          if (providerRaw !== undefined && (typeof providerRaw !== 'string' || !providerRaw.trim())) {
            return sendJson(res, 400, {
              ok: false,
              error: 'invalid_provider_id',
              hint: 'providerId must be a non-empty string.',
            });
          }
          if (modelRaw !== undefined && (typeof modelRaw !== 'string' || !modelRaw.trim())) {
            return sendJson(res, 400, {
              ok: false,
              error: 'invalid_model_id',
              hint: 'modelId must be a non-empty string.',
            });
          }
          if (!options.localModelLifecycle) {
            return sendJson(res, 503, {
              ok: false,
              error: 'local_model_lifecycle_unavailable',
              hint: 'Local model lifecycle manager is not available in this runtime.',
            });
          }
          const results = await options.localModelLifecycle.unloadNow(
            typeof providerRaw === 'string' ? providerRaw.trim() : undefined,
            typeof modelRaw === 'string' ? modelRaw.trim() : undefined,
          );
          try {
            options.broadcastState?.();
          } catch {
            /* best-effort */
          }
          sendJson(res, 200, {
            ok: true,
            results,
            localModelsStatus: options.localModelLifecycle.getStatus(),
          });
          return;
        }

        if (pathname.startsWith('/_hub/trae-worker/')) {
          const worker = options.traeWorker;
          if (!worker) {
            return sendJson(res, 503, { ok: false, error: 'trae_worker_unavailable' });
          }
          const action = pathname.slice('/_hub/trae-worker/'.length);
          const broadcast = () => {
            try {
              options.broadcastState?.();
            } catch {
              /* best-effort */
            }
          };
          if (action === 'config') {
            const patch: import('../ide/types').TraeWorkerConfigPatch = {};
            if (typeof body.exePath === 'string') patch.exePath = body.exePath;
            if (body.cdpPort !== undefined) patch.cdpPort = Number(body.cdpPort);
            if (body.mcpPort !== undefined) patch.mcpPort = Number(body.mcpPort);
            if (typeof body.selectorsPath === 'string') patch.selectorsPath = body.selectorsPath;
            if (body.lightweightMode !== undefined) patch.lightweightMode = body.lightweightMode as boolean;
            if (typeof body.userDataDir === 'string') patch.userDataDir = body.userDataDir;
            if (typeof body.extensionsDir === 'string') patch.extensionsDir = body.extensionsDir;
            if (typeof body.lifecycleMode === 'string') patch.lifecycleMode = body.lifecycleMode as import('../ide/types').TraeLifecycleMode;
            if (body.idleTtlMs !== undefined) patch.idleTtlMs = Number(body.idleTtlMs);
            if (body.offscreenWindow !== undefined) patch.offscreenWindow = body.offscreenWindow as boolean;
            if (body.slimProfile !== undefined) patch.slimProfile = body.slimProfile as boolean;
            if (typeof body.profileSeedDir === 'string') patch.profileSeedDir = body.profileSeedDir;
            const status = await worker.updateConfig(patch);
            broadcast();
            return sendJson(res, 200, { ok: true, status, config: worker.getConfigPublic() });
          }
          if (action === 'selectors') {
            const content =
              body.content !== undefined
                ? body.content
                : body.json !== undefined
                  ? body.json
                  : body.selectors;
            if (
              typeof content !== 'string' &&
              (!content || typeof content !== 'object' || Array.isArray(content))
            ) {
              return sendJson(res, 400, {
                ok: false,
                error: 'selectors_content_required',
                code: 'INVALID_SELECTORS',
              });
            }
            const result = worker.saveSelectors(content as string | Record<string, unknown>);
            broadcast();
            return sendJson(res, 200, { ok: true, status: result.status, selectors: result.selectors });
          }
          if (action === 'rotate-token') {
            const status = worker.rotateToken();
            broadcast();
            return sendJson(res, 200, { ok: true, status, config: worker.getConfigPublic() });
          }
          if (action === 'clear-cooldown') {
            worker.clearCooldown();
            for (const provider of options.store.getVisibleProviders()) {
              if (provider.driver === 'ide') options.store.clearCooldownsForProvider(provider.id);
            }
            broadcast();
            return sendJson(res, 200, { ok: true, status: worker.getPublicStatus() });
          }
          if (action === 'launch') {
            const launch = worker.launchTrae();
            broadcast();
            return sendJson(res, 200, {
              ok: true,
              ...launch,
              status: worker.getPublicStatus(),
            });
          }
          if (action === 'self-check') {
            const result = await worker.selfCheck();
            broadcast();
            return sendJson(res, 200, { ok: true, result, status: worker.getPublicStatus() });
          }
          if (action === 'mcp-config') {
            // Explicit copy action: only this authenticated response carries the
            // local MCP config with token; snapshots/broadcasts stay masked.
            return sendJson(res, 200, {
              ok: true,
              json: worker.getMcpConfigJson(),
              mcpConfig: worker.getMcpConfigTemplate(),
            });
          }
          if (action === 'status') {
            return sendJson(res, 200, {
              ok: true,
              status: worker.getPublicStatus(),
              config: worker.getConfigPublic(),
            });
          }
          return sendJson(res, 404, { ok: false, error: 'unknown_trae_worker_action' });
        }
  return false;
}
