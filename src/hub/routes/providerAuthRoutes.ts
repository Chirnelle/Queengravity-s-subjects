/**
 * Provider, account, free-pool, WorkBuddy auth/quota and provider-group routes.
 */

import type { WorkbuddyModelsManager, WorkbuddyModelOverride } from '../workbuddyModels';
import type {
  AddProviderInput,
  UpdateProviderConfigInput,
} from '../config';
import { normalizeFreeQuotaUnit } from '../workbuddyFreeQuota';
import { checkinWorkbuddySource } from '../workbuddyCheckin';
import {
  buildQoderTraeCliProbeEnv,
  probeQoderTraeCliModels,
  qoderTraeFamilyOf,
} from '../drivers/qoderTraeCli';
import {
  buildSafePoolSummary,
  FREE_PROVIDER_BLUEPRINTS,
} from '../freeProviderCatalog';
import {
  parseFreeProviderOnboardingInput,
  runFreeProviderAutoOnboard,
  type FreeProviderAutoOnboardParams,
  type FreeProviderOnboardingInputRow,
  type FreeProviderOnboardDeps,
} from '../freeProviderOnboarding';
import { ProviderGroupManager } from '../providerGroups';
import { ProviderGroupSchedulerError, type GroupDispatchRequest } from '../providerGroupScheduler';
import { parseProviderId, type ProviderId, type ProviderRegistry } from '../providers/types';
import { deleteProviderForHub } from '../providerDelete';
import { discoverProviderModelsForHub } from '../providerDiscovery';
import { testProviderConnectionForHub } from '../providerConnectionTest';
import { resolveProviderApiKey } from '../config';
import { probeProviderModelsBatch } from '../discovery/capabilityProber';
import { curateSubagentModels } from '../discovery/freeModelCurator';
import { buildPoolCoverageReport, diffCuratedWhitelist } from '../discovery/poolAuditor';
import { autoRefreshProviderPricingForHub, refreshProviderPricingForHub } from '../providerPricing';
import {
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
  WORKBUDDY_SOURCE_IDS,
  editionForSourceId,
  getWorkbuddyProfileDir,
  labelForWorkbuddySource,
  normalizeWorkbuddySourceId,
  isWorkbuddyAuthLoggedIn,
  normalizeWorkbuddyAuthInfo,
  reconcileWorkbuddyAuthForProfile,
  type WorkbuddySourceId,
} from '../workbuddyProfiles';
import {
  ProviderAccountError,
  parseProviderAccountKey,
  toProviderAccountPublic,
  type ProviderAccountRecord,
} from '../providers/accounts';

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

function buildFreeProviderOnboardDeps(options: HubRoutesOptions): FreeProviderOnboardDeps {
  return {
    store: options.store,
    ...(options.env ? { env: options.env } : {}),
    ...(typeof options.now === 'function' ? { now: options.now } : {}),
    providerDiscoveryDeps: {
      ...(options.providerDiscoveryDeps ?? {}),
      ...(options.providerAccounts ? { providerAccounts: options.providerAccounts } : {}),
    },
    ...(options.freeProviderAuth !== undefined ? { freeProviderAuth: options.freeProviderAuth } : {}),
    ...(options.broadcastState ? { broadcastState: options.broadcastState } : {}),
  };
}

export function handleProviderAuthRoutes(ctx: HubRouteContext): boolean {
  const { req, res, options, url, pathname, method } = ctx;
  if (method === 'GET' && pathname === '/_hub/workbuddy/snapshot') {
    const { sourceId } = resolveWorkbuddyRequestSource(options, undefined, url);
    const activeSource = getActiveWorkbuddySource(options);
    const cliReady = options.cliReady ?? options.store.getPublicSnapshot().cliReady;
    const buildSourceSnapshot = (sid: WorkbuddySourceId) => {
      const driver = pickWorkbuddyDriver(options, sid);
      const manager = pickWorkbuddyModelsManager(options, sid);
      return {
        ...workbuddySourceMeta(sid),
        models: manager?.getSnapshot() ?? null,
        quad: driver?.getQuadState?.() ?? null,
        credits: driver?.getData?.() ?? null,
        freeQuota: driver?.getFreeQuota?.() ?? null,
        freeQuotas: driver?.getFreeQuotas?.() ?? [],
        freeQuotaAlerts: driver?.getFreeQuotaAlerts?.() ?? [],
        cliReady,
      };
    };
    const sources: Record<string, unknown> = {};
    for (const sid of WORKBUDDY_SOURCE_IDS) {
      sources[sid] = buildSourceSnapshot(sid);
    }
    const selected = buildSourceSnapshot(sourceId);
    sendJson(res, 200, {
      ok: true,
      ...selected,
      activeSource,
      sources,
    });
    return true;
  }

  if (method === 'GET' && pathname === '/_hub/workbuddy/checkin/status') {
    const scheduler = options.checkinScheduler;
    const records = scheduler
      ? scheduler.getRecords().map((rec) => ({
          ...rec,
          running: scheduler.isRunning(rec.sourceId),
        }))
      : [];
    sendJson(res, 200, { ok: true, records });
    return true;
  }

  if (method === 'GET' && pathname === '/_hub/provider-groups') {
    const scheduler = options.groupScheduler;
    if (scheduler) {
      const groups = scheduler.listGroups().map((g) => ({
        ...g,
        status: scheduler.getGroupStatus(g.id),
      }));
      sendJson(res, 200, { ok: true, groups });
      return true;
    }
    const mgr = new ProviderGroupManager(options.store.getProviderGroups());
    const state = options.store.getState();
    const groups = mgr.listGroups().map((g) => ({
      ...g,
      status: mgr.getGroupStatus(g.id, state),
    }));
    sendJson(res, 200, { ok: true, groups });
    return true;
  }

  if (method === 'GET' && pathname === '/_hub/provider-groups/runtime') {
    const sessionLookup = extractSessionIdFromRequest(req, url);
    if (sessionLookup.provided && !sessionLookup.sessionId) {
      sendJson(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
      return true;
    }
    const scheduler = options.groupScheduler;
    if (!scheduler) {
      sendJson(res, 503, { ok: false, error: 'group_scheduler_unavailable' });
      return true;
    }
    try {
      const runtime = scheduler.getRuntimeSnapshot(sessionLookup.sessionId ?? undefined);
      sendJson(res, 200, { ok: true, runtime });
    } catch (error) {
      if (!sendGroupSchedulerError(res, error)) {
        sendJson(res, 500, { ok: false, error: 'group_runtime_failed' });
      }
    }
    return true;
  }

  const groupJobMatch = /^\/_hub\/provider-groups\/jobs\/([^/]+)$/.exec(pathname);
  if (method === 'GET' && groupJobMatch) {
    const scheduler = options.groupScheduler;
    if (!scheduler) {
      sendJson(res, 503, { ok: false, error: 'group_scheduler_unavailable' });
      return true;
    }
    let jobId = '';
    try {
      jobId = decodeURIComponent(groupJobMatch[1]);
    } catch {
      jobId = '';
    }
    if (!jobId || jobId.includes('/')) {
      sendJson(res, 400, { ok: false, error: 'invalid_job_id' });
      return true;
    }
    const job = scheduler.getJob(jobId);
    if (!job) {
      sendJson(res, 404, { ok: false, error: 'JOB_NOT_FOUND', code: 'JOB_NOT_FOUND' });
      return true;
    }
    sendJson(res, 200, { ok: true, job });
    return true;
  }

  if (method === 'GET' && pathname === '/_hub/free-pool/blueprints') {
    sendJson(res, 200, { ok: true, blueprints: FREE_PROVIDER_BLUEPRINTS });
    return true;
  }

  if (method === 'GET' && pathname === '/_hub/free-pool/status') {
    const busyChannels = typeof options.tasks.getBusyChannels === 'function'
      ? options.tasks.getBusyChannels()
      : [];
    const summary = buildSafePoolSummary(
      options.store.getConfigs().providers.providers,
      options.store.getState(),
      Date.now(),
      busyChannels,
    );
    sendJson(res, 200, { ok: true, pool: summary });
    return true;
  }

  if (method === 'GET' && pathname === '/_hub/pool/coverage') {
    try {
      const report = buildPoolCoverageReport({
        providers: options.store.getConfigs().providers.providers,
        state: options.store.getState(),
        blueprints: FREE_PROVIDER_BLUEPRINTS,
      });
      sendJson(res, 200, { ok: true, ...report });
    } catch {
      sendJson(res, 500, { ok: false, error: 'pool_coverage_failed' });
    }
    return true;
  }

  if (method === 'GET' && pathname === '/_hub/free-pool/onboard/plan') {
    void (async () => {
      try {
        const report = await runFreeProviderAutoOnboard({ dryRun: true }, buildFreeProviderOnboardDeps(options));
        sendJson(res, 200, report);
      } catch {
        sendJson(res, 500, { ok: false, error: 'onboard_plan_failed' });
      }
    })();
    return true;
  }

  if (method === 'GET' && pathname === '/_hub/free-pool/auth/status') {
    const manager = options.freeProviderAuth;
    if (!manager) {
      sendJson(res, 503, { ok: false, error: 'free_auth_unavailable' });
      return true;
    }
    sendJson(res, 200, { ok: true, session: manager.getPublicSession() });
    return true;
  }

  if (method === 'GET' && pathname === '/_hub/providers/checkin/status') {
    const scheduler = options.providerCheckinScheduler;
    const records = scheduler
      ? scheduler.getRecords().map((rec) => ({
          ...rec,
          running: scheduler.isRunning(rec.providerId),
        }))
      : [];
    sendJson(res, 200, { ok: true, records });
    return true;
  }

  if (method === 'GET' && pathname === '/_hub/providers/accounts') {
    const store = options.providerAccounts;
    if (!store) {
      sendJson(res, 503, { ok: false, error: 'provider_accounts_unavailable' });
      return true;
    }
    const accounts = store.listAccounts().map((account) =>
      toProviderAccountPublic(account, store.getActiveAccount(account.providerId)?.accountKey),
    );
    const activeByProvider: Record<string, string> = {};
    for (const account of accounts) {
      if (account.active) activeByProvider[account.providerId] = account.accountKey;
    }
    sendJson(res, 200, { ok: true, accounts, activeByProvider });
    return true;
  }

  if (method === 'GET' && pathname === '/_hub/workbuddy/free-quota/inspect-fields') {
    const { sourceId } = resolveWorkbuddyRequestSource(options, undefined, url);
    const driver = pickWorkbuddyDriver(options, sourceId);
    const inspection = driver?.getFreeQuotaFieldInspection?.() ?? {};
    sendJson(res, 200, { ok: true, ...workbuddySourceMeta(sourceId), ...inspection });
    return true;
  }

  if ((method === 'PUT' || method === 'DELETE') && pathname === '/_hub/workbuddy/models/override') {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    void (async () => {
      try {
        if (!options.workbuddyModels && !options.workbuddyModelsBySource) {
          return sendJson(res, 503, { ok: false, error: 'workbuddy_models_unavailable' });
        }
        const body = await readJsonBody(req, controller.signal);
        const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
        const modelsManager = pickWorkbuddyModelsManager(options, sourceId);
        if (!modelsManager) {
          return sendJson(res, 503, { ok: false, error: 'workbuddy_models_unavailable' });
        }
        if (method === 'PUT') {
          const modelId = str(body.modelId) ?? str(body.id);
          if (!modelId) return sendJson(res, 400, { ok: false, error: 'model_id_required' });
          const rawPatch =
            body.override && typeof body.override === 'object' && !Array.isArray(body.override)
              ? (body.override as WorkbuddyModelOverride)
              : body.patch && typeof body.patch === 'object' && !Array.isArray(body.patch)
                ? (body.patch as WorkbuddyModelOverride)
                : (body as WorkbuddyModelOverride);
          const snapshot = modelsManager.setOverride(modelId, rawPatch);
          sendJson(res, 200, { ok: true, ...workbuddySourceMeta(sourceId), snapshot });
          return;
        }
        const modelId = url.searchParams.get('modelId') ?? str(body.modelId) ?? str(body.id);
        const snapshot = modelsManager.resetOverride(modelId);
        sendJson(res, 200, { ok: true, ...workbuddySourceMeta(sourceId), snapshot });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'internal_error';
        sendJson(res, 500, { ok: false, error: message });
      }
    })();
    return true;
  }

  if (
    (method === 'PUT' || method === 'DELETE') &&
    pathname === '/_hub/workbuddy/free-quota/override'
  ) {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    void (async () => {
      try {
        const body = await readJsonBody(req, controller.signal);
        const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
        const driver = pickWorkbuddyDriver(options, sourceId);
        if (!driver) {
          return sendJson(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
        }
        const modelId =
          method === 'PUT'
            ? str(body.modelId) ?? str(body.id) ?? ''
            : url.searchParams.get('modelId') ?? str(body.modelId) ?? str(body.id) ?? '';
        if (!modelId) return sendJson(res, 400, { ok: false, error: 'model_id_required' });
        if (method === 'PUT') {
          const unitInput = body.unit === undefined ? 'billable_tokens' : body.unit;
          const unit = normalizeFreeQuotaUnit(unitInput);
          if (!unit) return sendJson(res, 400, { ok: false, error: 'invalid_unit' });
          const value = body.value;
          if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
            return sendJson(res, 400, { ok: false, error: 'invalid_value' });
          }
          const freeQuota = driver.setFreeQuotaOverride(modelId, unit, value);
          sendJson(res, 200, {
            ok: true,
            ...workbuddySourceMeta(sourceId),
            modelId,
            freeQuota,
            freeQuotas: driver.getFreeQuotas(),
            quad: driver.getQuadState(),
          });
          return;
        }
        const freeQuota = driver.clearFreeQuotaOverride(modelId);
        sendJson(res, 200, {
          ok: true,
          ...workbuddySourceMeta(sourceId),
          modelId,
          freeQuota: freeQuota ?? null,
          freeQuotas: driver.getFreeQuotas(),
          quad: driver.getQuadState(),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'internal_error';
        sendJson(res, 400, { ok: false, error: message });
      }
    })();
    return true;
  }
  return false;
}

export async function handleProviderAuthPostRoutes(
  ctx: HubRouteContext,
  body: Record<string, unknown>,
): Promise<boolean | void> {
  const { req, res, options, url, pathname, method } = ctx;
        if (pathname === '/_hub/free-pool/onboard') {
          const rawProviderIds = body.providerIds !== undefined ? body.providerIds : body.providerId;
          let providerIds: string[] | undefined;
          if (rawProviderIds !== undefined) {
            const list = Array.isArray(rawProviderIds)
              ? rawProviderIds
              : typeof rawProviderIds === 'string'
                ? rawProviderIds.split(',')
                : null;
            if (
              !list ||
              list.length === 0 ||
              list.some((value) => typeof value !== 'string' || !value.trim() || value.trim().length > 128)
            ) {
              return sendJson(res, 400, { ok: false, error: 'invalid_provider_ids' });
            }
            providerIds = Array.from(new Set(list.map((value) => (value as string).trim())));
            if (providerIds.length > 64) {
              return sendJson(res, 400, { ok: false, error: 'invalid_provider_ids' });
            }
          }
          const input = body.input;
          if (input !== undefined && typeof input !== 'string' && !Array.isArray(input)) {
            return sendJson(res, 400, { ok: false, error: 'invalid_input' });
          }
          if (typeof input === 'string' && input.length > 256 * 1024) {
            return sendJson(res, 400, { ok: false, error: 'invalid_input' });
          }
          const readBool = (key: string): { ok: true; value?: boolean } | { ok: false } => {
            const value = body[key];
            if (value === undefined) return { ok: true };
            if (typeof value !== 'boolean') return { ok: false };
            return { ok: true, value };
          };
          const dryRun = readBool('dryRun');
          const verify = readBool('verify');
          const startAuthRaw = body.startAuth !== undefined ? body.startAuth : body.startOAuth;
          if (startAuthRaw !== undefined && typeof startAuthRaw !== 'boolean') {
            return sendJson(res, 400, { ok: false, error: 'invalid_request' });
          }
          const startAuth = typeof startAuthRaw === 'boolean' ? startAuthRaw : undefined;
          const useEnv = readBool('useEnv');
          const useExisting = readBool('useExisting');
          const enable = readBool('enable');
          const clearCooldowns = readBool('clearCooldowns');
          if (!dryRun.ok || !verify.ok || !useEnv.ok || !useExisting.ok || !enable.ok || !clearCooldowns.ok) {
            return sendJson(res, 400, { ok: false, error: 'invalid_request' });
          }
          let group: string | undefined;
          if (body.group !== undefined) {
            if (typeof body.group !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(body.group.trim())) {
              return sendJson(res, 400, { ok: false, error: 'invalid_group' });
            }
            group = body.group.trim();
          }
          let addToGroup: boolean | string | undefined;
          if (body.addToGroup !== undefined) {
            if (typeof body.addToGroup === 'boolean') addToGroup = body.addToGroup;
            else if (typeof body.addToGroup === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(body.addToGroup.trim())) {
              addToGroup = body.addToGroup.trim();
            } else {
              return sendJson(res, 400, { ok: false, error: 'invalid_group' });
            }
          }
          const params: FreeProviderAutoOnboardParams = {
            ...(providerIds ? { providerIds } : {}),
            ...(input !== undefined ? { input: input as string | FreeProviderOnboardingInputRow[] } : {}),
            ...(dryRun.value !== undefined ? { dryRun: dryRun.value } : {}),
            ...(verify.value !== undefined ? { verify: verify.value } : {}),
            ...(startAuth !== undefined ? { startAuth } : {}),
            ...(useEnv.value !== undefined ? { useEnv: useEnv.value } : {}),
            ...(useExisting.value !== undefined ? { useExisting: useExisting.value } : {}),
            ...(enable.value !== undefined ? { enable: enable.value } : {}),
            ...(clearCooldowns.value !== undefined ? { clearCooldowns: clearCooldowns.value } : {}),
            ...(group !== undefined ? { group } : {}),
            ...(addToGroup !== undefined ? { addToGroup } : {}),
          };
          const report = await runFreeProviderAutoOnboard(params, buildFreeProviderOnboardDeps(options));
          return sendJson(res, 200, report);
        }

        if (pathname === '/_hub/free-pool/auth/start') {
          const manager = options.freeProviderAuth;
          if (!manager) return sendJson(res, 503, { ok: false, error: 'free_auth_unavailable' });
          const rawProviderId = body.providerId;
          if (
            typeof rawProviderId !== 'string' ||
            !rawProviderId.trim() ||
            rawProviderId.trim().length > 128
          ) {
            return sendJson(res, 400, { ok: false, error: 'invalid_provider_id' });
          }
          const result = await manager.start(rawProviderId.trim());
          if (!result.ok) {
            const status = result.errorCode === 'auth_busy' ? 409 : 400;
            return sendJson(res, status, { ok: false, error: result.errorCode || 'start_failed' });
          }
          return sendJson(res, 200, {
            ok: true,
            session: result.session,
            ...(result.openUrl?.startsWith('https://') ? { openUrl: result.openUrl } : {}),
          });
        }

        if (pathname === '/_hub/free-pool/auth/submit') {
          const manager = options.freeProviderAuth;
          if (!manager) return sendJson(res, 503, { ok: false, error: 'free_auth_unavailable' });
          const rawSessionId = body.sessionId;
          if (typeof rawSessionId !== 'string' || !rawSessionId.trim()) {
            return sendJson(res, 400, { ok: false, error: 'invalid_request' });
          }
          if (body.apiKey !== undefined && typeof body.apiKey !== 'string') {
            return sendJson(res, 400, { ok: false, error: 'invalid_request' });
          }
          if (
            body.accountId !== undefined &&
            body.accountId !== null &&
            typeof body.accountId !== 'string'
          ) {
            return sendJson(res, 400, { ok: false, error: 'invalid_request' });
          }
          const result = await manager.submitManual(rawSessionId.trim(), {
            apiKey: body.apiKey,
            accountId: body.accountId,
          });
          if (result.ok) {
            return sendJson(res, 200, { ok: true, session: result.session });
          }
          const code = result.errorCode || 'submit_failed';
          const status =
            code === 'session_not_found'
              ? 404
              : code === 'invalid_state'
                ? 409
                : code === 'api_key_required' || code === 'account_id_invalid'
                  ? 400
                  : code === 'verify_failed' || code === 'enroll_failed'
                    ? 422
                    : 400;
          return sendJson(res, status, {
            ok: false,
            error: code,
            ...(result.session ? { session: result.session } : {}),
          });
        }

        if (pathname === '/_hub/free-pool/auth/cancel') {
          const manager = options.freeProviderAuth;
          if (!manager) return sendJson(res, 503, { ok: false, error: 'free_auth_unavailable' });
          if (body.sessionId !== undefined && typeof body.sessionId !== 'string') {
            return sendJson(res, 400, { ok: false, error: 'invalid_request' });
          }
          const sessionId =
            typeof body.sessionId === 'string' && body.sessionId.trim()
              ? body.sessionId.trim()
              : undefined;
          const result = manager.cancel(sessionId);
          if (!result.ok && result.errorCode === 'session_not_found') {
            return sendJson(res, 404, { ok: false, error: 'session_not_found' });
          }
          return sendJson(res, 200, { ok: true, session: result.session });
        }

        if (pathname === '/_hub/providers/accounts') {
          const store = options.providerAccounts;
          if (!store) {
            sendJson(res, 503, { ok: false, error: 'provider_accounts_unavailable' });
            return;
          }
          const actionName = typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
          const buildKey = (providerId: string, accountId: string): string | null => {
            const pid = parseProviderId(providerId);
            if (!pid) return null;
            const family = pid.startsWith('workbuddy')
              ? 'workbuddy'
              : pid.startsWith('qoder')
                ? 'qoder'
                : 'trae';
            const region = pid === 'workbuddy-intl' ? 'intl' : pid.endsWith('-cn') ? 'cn' : 'global';
            return `${family}:${region}:${accountId}`;
          };
          const broadcast = () => {
            try {
              options.broadcastState?.();
            } catch {
              /* best-effort */
            }
          };
          try {
            if (actionName === 'add') {
              const providerId = parseProviderId(body.providerId ?? body.provider);
              if (!providerId) {
                sendJson(res, 400, { ok: false, error: 'invalid_provider' });
                return;
              }
              const accountId = body.accountId;
              if (typeof accountId !== 'string' || !accountId.trim()) {
                sendJson(res, 400, { ok: false, error: 'invalid_account_id' });
                return;
              }
              const account = store.addAccount({
                providerId,
                accountId,
                ...(typeof body.label === 'string' ? { label: body.label } : {}),
              });
              broadcast();
              sendJson(res, 200, {
                ok: true,
                account: toProviderAccountPublic(account, store.getActiveAccount(providerId)?.accountKey),
              });
              return;
            }
            if (actionName === 'activate') {
              let providerId = parseProviderId(body.providerId ?? body.provider);
              let accountId = typeof body.accountId === 'string' ? body.accountId : undefined;
              const fromKey = parseProviderAccountKey(body.accountKey);
              if (!providerId && fromKey) providerId = parseProviderId(fromKey.providerId);
              if (!accountId && fromKey) accountId = fromKey.accountId;
              if (!providerId || !accountId) {
                sendJson(res, 400, { ok: false, error: 'invalid_account' });
                return;
              }
              const account = store.setActive(providerId, accountId);
              broadcast();
              sendJson(res, 200, {
                ok: true,
                account: toProviderAccountPublic(account, store.getActiveAccount(providerId)?.accountKey),
              });
              return;
            }
            if (actionName === 'remove') {
              let accountKey = typeof body.accountKey === 'string' ? body.accountKey : undefined;
              if (!accountKey) {
                const providerId = parseProviderId(body.providerId ?? body.provider);
                if (providerId && typeof body.accountId === 'string') {
                  accountKey = buildKey(providerId, body.accountId) ?? undefined;
                }
              }
              if (!accountKey) {
                sendJson(res, 400, { ok: false, error: 'invalid_account' });
                return;
              }
              store.removeAccount(accountKey);
              broadcast();
              sendJson(res, 200, { ok: true });
              return;
            }
            if (actionName === 'launch-info') {
              const key = typeof body.accountKey === 'string' ? body.accountKey.trim() : '';
              if (!key) {
                sendJson(res, 400, { ok: false, error: 'invalid_account' });
                return;
              }
              const launch = store.getLaunchDescriptor(key);
              if (!launch) {
                sendJson(res, 404, { ok: false, error: 'ACCOUNT_NOT_FOUND' });
                return;
              }
              sendJson(res, 200, { ok: true, launch });
              return;
            }
            sendJson(res, 400, { ok: false, error: 'unknown_action' });
            return;
          } catch (error) {
            if (error instanceof ProviderAccountError) {
              const status = error.code === 'ACCOUNT_NOT_FOUND' ? 404 : 400;
              sendJson(res, status, { ok: false, error: error.code, message: error.message });
              return;
            }
            throw error;
          }
        }

        if (pathname === '/_hub/provider-groups') {
          const action = str(body.action) || 'upsert';
          const scheduler = options.groupScheduler;
          if (action === 'delete') {
            const groupId = str(body.id) || str(body.groupId);
            if (!groupId) return sendJson(res, 400, { ok: false, error: 'missing_group_id' });
            if (scheduler) {
              const deleted = scheduler.deleteGroup(groupId);
              return sendJson(res, 200, { ok: true, deleted, groups: scheduler.listGroups() });
            }
            const mgr = new ProviderGroupManager(options.store.getProviderGroups());
            const deleted = mgr.deleteGroup(groupId);
            options.store.setProviderGroups(mgr.toRecord());
            try { options.broadcastState?.(); } catch { /* best-effort */ }
            return sendJson(res, 200, { ok: true, deleted, groups: mgr.listGroups() });
          }
          const id = str(body.id) || str(body.groupId) || 'free-pool';
          const providerIds = Array.isArray(body.providerIds)
            ? body.providerIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            : [];
          const input = {
            id,
            ...(typeof body.name === 'string' && body.name.trim() ? { name: body.name.trim() } : {}),
            ...(providerIds.length > 0 ? { providerIds } : {}),
            ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
            ...(typeof body.taskScope === 'string' ? { taskScope: body.taskScope as any } : {}),
            ...(typeof body.maxConcurrencyPerProvider === 'number' ? { maxConcurrencyPerProvider: body.maxConcurrencyPerProvider } : {}),
            ...(typeof body.maxGroupConcurrency === 'number' ? { maxGroupConcurrency: body.maxGroupConcurrency } : {}),
            ...(typeof body.autoBalance === 'boolean' ? { autoBalance: body.autoBalance } : {}),
          };
          if (scheduler) {
            const group = scheduler.upsertGroup(input);
            return sendJson(res, 200, {
              ok: true,
              group,
              status: scheduler.getGroupStatus(group.id),
            });
          }
          const mgr = new ProviderGroupManager(options.store.getProviderGroups());
          const group = mgr.upsertGroup(input);
          options.store.setProviderGroups(mgr.toRecord());
          try { options.broadcastState?.(); } catch { /* best-effort */ }
          return sendJson(res, 200, {
            ok: true,
            group,
            status: mgr.getGroupStatus(group.id, options.store.getState()),
          });
        }

        if (pathname === '/_hub/provider-groups/sync-eligible') {
          const scheduler = options.groupScheduler;
          if (!scheduler) return sendJson(res, 503, { ok: false, error: 'group_scheduler_unavailable' });
          try {
            const result = scheduler.syncEligibleToGroup(str(body.groupId));
            return sendJson(res, 200, { ok: true, ...result });
          } catch (error) {
            if (sendGroupSchedulerError(res, error)) return;
            throw error;
          }
        }

        if (pathname === '/_hub/provider-groups/dispatch') {
          const scheduler = options.groupScheduler;
          if (!scheduler) return sendJson(res, 503, { ok: false, error: 'group_scheduler_unavailable' });
          const request: GroupDispatchRequest = {
            tasks: Array.isArray(body.tasks) ? (body.tasks as GroupDispatchRequest['tasks']) : [],
            ...(typeof body.groupId === 'string' && body.groupId.trim() ? { groupId: body.groupId.trim() } : {}),
            ...(typeof body.sessionId === 'string' && body.sessionId.trim() ? { sessionId: body.sessionId.trim() } : {}),
            ...(typeof body.taskKind === 'string' ? { taskKind: body.taskKind as GroupDispatchRequest['taskKind'] } : {}),
            ...(typeof body.maxTasks === 'number' ? { maxTasks: body.maxTasks } : {}),
            ...(typeof body.maxWallTimeMs === 'number' ? { maxWallTimeMs: body.maxWallTimeMs } : {}),
            ...(typeof body.maxRetriesPerTask === 'number' ? { maxRetriesPerTask: body.maxRetriesPerTask } : {}),
            ...(typeof body.precheck === 'boolean' ? { precheck: body.precheck } : {}),
          };
          try {
            const result = scheduler.startDispatch(request);
            return sendJson(res, 202, { ok: true, ...result });
          } catch (error) {
            if (sendGroupSchedulerError(res, error)) return;
            throw error;
          }
        }

        const groupJobCancelMatch = /^\/_hub\/provider-groups\/jobs\/([^/]+)\/cancel$/.exec(pathname);
        if (groupJobCancelMatch) {
          const scheduler = options.groupScheduler;
          if (!scheduler) return sendJson(res, 503, { ok: false, error: 'group_scheduler_unavailable' });
          let jobId = '';
          try {
            jobId = decodeURIComponent(groupJobCancelMatch[1]);
          } catch {
            jobId = '';
          }
          if (!jobId || jobId.includes('/')) {
            return sendJson(res, 400, { ok: false, error: 'invalid_job_id' });
          }
          const cancelled = scheduler.cancelJob(jobId);
          if (!cancelled) {
            return sendJson(res, 404, { ok: false, error: 'JOB_NOT_FOUND', code: 'JOB_NOT_FOUND' });
          }
          return sendJson(res, 200, { ok: true, cancelled: true, jobId });
        }

        if (pathname === '/_hub/free-pool/batch') {
          const action = str(body.action);
          const allProviders = options.store.getConfigs().providers.providers;
          const summaryBefore = buildSafePoolSummary(allProviders, options.store.getState());
          const group = str(body.group);
          const targetIds: string[] = Array.isArray(body.providerIds)
            ? body.providerIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            : group
              ? (summaryBefore.groups[group] ?? [])
              : [];

          if (action === 'enable' || action === 'disable') {
            const disable = action === 'disable';
            for (const pid of targetIds) {
              options.store.setProviderDisabled(pid, disable);
            }
            try { options.broadcastState?.(); } catch { /* best-effort */ }
            const pool = buildSafePoolSummary(allProviders, options.store.getState());
            return sendJson(res, 200, { ok: true, action, affected: targetIds, pool });
          }
          if (action === 'clear_cooldown') {
            const state = options.store.getState();
            const keys = Object.keys(state.cooldowns || {}).filter((k) =>
              targetIds.length === 0 || targetIds.some((pid) => k === pid || k.startsWith(`${pid}:`)),
            );
            for (const key of keys) {
              options.store.setCooldown(key, { until: new Date(0).toISOString(), reason: 'manual_clear' });
            }
            try { options.broadcastState?.(); } catch { /* best-effort */ }
            const pool = buildSafePoolSummary(allProviders, options.store.getState());
            return sendJson(res, 200, { ok: true, action, cleared: keys, pool });
          }
          if (action === 'set_priority') {
            const order = Array.isArray(body.order)
              ? body.order.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
              : targetIds;
            const enabled = typeof body.enabled === 'boolean' ? body.enabled : true;
            options.store.setProviderPriority({ enabled, order });
            try { options.broadcastState?.(); } catch { /* best-effort */ }
            return sendJson(res, 200, { ok: true, action, order, enabled });
          }
          if (action === 'import') {
            if (typeof body.input !== 'string' && !Array.isArray(body.input)) {
              return sendJson(res, 400, { ok: false, error: 'invalid_input' });
            }
            const rawInput = body.input as string | FreeProviderOnboardingInputRow[];
            const preview = parseFreeProviderOnboardingInput(rawInput);
            const dryRun = body.dryRun === true;
            const hasInput = typeof rawInput === 'string' ? rawInput.trim().length > 0 : rawInput.length > 0;
            if (preview.rows.length === 0) {
              return sendJson(res, 200, {
                ok: preview.errors.length === 0,
                action,
                dryRun,
                importedCount: 0,
                providerIds: [],
                errors: preview.errors,
                ...(hasInput ? {} : { hint: 'Provide provider=API_KEY rows.' }),
              });
            }
            const targetIds = Array.from(new Set(preview.rows.map((row) => row.blueprintId)));
            const report = await runFreeProviderAutoOnboard(
              {
                providerIds: targetIds,
                input: rawInput,
                dryRun,
                verify: body.verify === true,
                useEnv: false,
                startAuth: false,
                enable: body.enable === true,
                clearCooldowns: body.clearCooldowns === true,
                addToGroup: typeof body.group === 'string' ? body.group : true,
              },
              buildFreeProviderOnboardDeps(options),
            );
            const enrolledIds = report.items
              .filter((item) => item.status === 'enrolled' || item.status === 'updated')
              .map((item) => item.configProviderId || item.existingProviderId || item.providerId);
            return sendJson(res, 200, {
              ok: report.ok && preview.errors.length === 0,
              action,
              dryRun: report.dryRun,
              importedCount: enrolledIds.length,
              providerIds: enrolledIds,
              errors: [...preview.errors, ...report.errors],
              summary: report.summary,
              report,
            });
          }
          return sendJson(res, 400, {
            ok: false,
            error: 'invalid_batch_action',
            hint: 'Use enable, disable, clear_cooldown, set_priority, or import.',
          });
        }

        if (pathname === '/_hub/providers/accounts/import-local') {
          if (!options.providerAccounts) {
            return sendJson(res, 503, { ok: false, error: 'provider_accounts_unavailable' });
          }
          const pid = str(body.providerId);
          if (pid !== 'qoder-cn' && pid !== 'qoder-global' && pid !== 'trae-cn' && pid !== 'trae-global') {
            return sendJson(res, 400, { ok: false, error: 'invalid_provider', hint: 'Use qoder-cn, qoder-global, trae-cn, or trae-global.' });
          }
          const imported = options.providerAccounts.importLocalLoginSnapshot(pid, {
            ...(str(body.accountId) ? { accountId: str(body.accountId) } : {}),
            ...(str(body.label) ? { label: str(body.label) } : {}),
          });
          try { options.broadcastState?.(); } catch { /* best-effort */ }
          return sendJson(res, 200, { ok: true, ...imported });
        }

        if (pathname === '/_hub/providers/cli/probe') {
          const rawId = str(body.providerId) || str(body.family);
          const providerId = parseProviderId(rawId);
          const family = qoderTraeFamilyOf(providerId ?? rawId);
          if (!family) {
            return sendJson(res, 400, { ok: false, error: 'invalid_provider', hint: 'Use qoder or trae.' });
          }
          const probeEnv = buildQoderTraeCliProbeEnv(
            family,
            providerId ?? rawId,
            options.providerAccounts,
            options.env ?? process.env,
          );
          const probe = probeQoderTraeCliModels(family, probeEnv);
          const ok = probe.available && probe.models.length > 0 && !probe.helpOnlyFallback;
          return sendJson(res, 200, {
            ...probe,
            ok,
            family,
            ...(ok
              ? {}
              : {
                  error:
                    probe.helpOnlyFallback
                      ? `${family} CLI binary exists, but live model probe failed (only --help responded)`
                      : probe.error ?? `${family} CLI returned no models`,
                }),
          });
        }

        const providerCheckinRoute = /^\/_hub\/providers\/checkin\/(claim|trigger)$/.test(pathname);
        const providerQuotaRoute = pathname === '/_hub/providers/quota/refresh';
        if (providerCheckinRoute || providerQuotaRoute) {
          const rawId = [
            body.providerId,
            body.provider,
            body.accountKey,
            url.searchParams.get('providerId'),
            url.searchParams.get('provider'),
          ].find(
            (candidate) =>
              candidate !== undefined &&
              candidate !== null &&
              (typeof candidate !== 'string' || candidate.trim() !== ''),
          );
          const providerId = parseProviderId(rawId);
          const invalidHint = 'Use trae-cn, trae-global, qoder-cn, or qoder-global.';
          if (!providerId) {
            sendJson(res, 400, { ok: false, error: 'invalid_provider', hint: invalidHint });
            return;
          }
          const scheduler = options.providerCheckinScheduler;
          if (!scheduler) {
            sendJson(res, 503, { ok: false, error: 'provider_checkin_unavailable' });
            return;
          }
          if (!scheduler.getRecords().some((rec) => rec.providerId === providerId)) {
            sendJson(res, 400, { ok: false, error: 'invalid_provider', hint: invalidHint });
            return;
          }
          if (providerCheckinRoute) {
            try {
              const result = await scheduler.trigger(providerId);
              const record = scheduler.getRecords().find((rec) => rec.providerId === providerId);
              sendJson(res, 200, {
                ok: result.ok,
                providerId,
                result,
                ...(record
                  ? { record: { ...record, running: scheduler.isRunning(providerId) } }
                  : {}),
              });
            } catch {
              sendJson(res, 500, { ok: false, error: 'provider_checkin_failed' });
            }
            return;
          }
          try {
            const refreshed = await scheduler.refreshQuota(providerId);
            sendJson(res, 200, {
              ok: refreshed.ok,
              providerId,
              ...(refreshed.quota ? { quota: refreshed.quota } : {}),
              ...(refreshed.code ? { code: refreshed.code } : {}),
            });
          } catch {
            sendJson(res, 500, { ok: false, error: 'provider_quota_failed' });
          }
          return;
        }

        const wbAuthMatch = /^\/_hub\/workbuddy(?:\/([^/]+))?\/(login|logout|verify)$/.exec(pathname);
        if (wbAuthMatch) {
          const action = wbAuthMatch[2] as 'login' | 'logout' | 'verify';
          let sourceId: WorkbuddySourceId | undefined;
          if (wbAuthMatch[1] !== undefined) {
            const normalizedPath = normalizeWorkbuddySourceId(wbAuthMatch[1]);
            if (!normalizedPath) return sendJson(res, 400, { ok: false, error: 'invalid_source' });
            sourceId = normalizedPath;
          } else {
            const rawCandidates: unknown[] = [
              body.sourceId,
              body.providerId,
              body.source,
              url.searchParams.get('sourceId'),
              url.searchParams.get('providerId'),
              url.searchParams.get('source'),
            ];
            for (const candidate of rawCandidates) {
              if (candidate === undefined || candidate === null) continue;
              if (typeof candidate === 'string' && !candidate.trim()) continue;
              const normalized = normalizeWorkbuddySourceId(candidate);
              if (!normalized) return sendJson(res, 400, { ok: false, error: 'invalid_source' });
              sourceId = normalized;
              break;
            }
            if (!sourceId) sourceId = getActiveWorkbuddySource(options);
          }
          const authService = options.workbuddyAuth;
          if (!authService) {
            return sendJson(res, 503, { ok: false, error: 'workbuddy_auth_unavailable' });
          }
          const meta = workbuddySourceMeta(sourceId);
          const readAuth = () => {
            try {
              const fromService = authService.getAuth?.(sourceId);
              if (fromService) return fromService;
            } catch {
              /* fall through */
            }
            try {
              const state = options.store.getState() as unknown as {
                workbuddySources?: Partial<Record<WorkbuddySourceId, { auth?: unknown }>>;
                workbuddy?: { auth?: unknown };
              };
              return (
                state.workbuddySources?.[sourceId]?.auth ??
                (sourceId === WORKBUDDY_SOURCE_CN ? state.workbuddy?.auth : undefined)
              );
            } catch {
              return undefined;
            }
          };
          const readQuad = () => {
            try {
              return pickWorkbuddyDriver(options, sourceId)?.getQuadState?.();
            } catch {
              return undefined;
            }
          };
          if (action === 'login') {
            const result = await authService.login(sourceId, {
              forceReauth: body.forceReauth === true,
              ...(options.openExternal
                ? {
                    openExternal: options.openExternal as (
                      url: string,
                    ) => void | Promise<unknown>,
                  }
                : {}),
            });
            return sendJson(res, 200, {
              ...result,
              ok: result.ok,
              ...meta,
              auth: readAuth(),
              quad: readQuad(),
            });
          }
          if (action === 'logout') {
            const result = await authService.logout(sourceId);
            return sendJson(res, 200, {
              ...result,
              ok: result.ok,
              ...meta,
              auth: readAuth(),
              quad: readQuad(),
            });
          }
          const result = await authService.probe(sourceId);
          return sendJson(res, 200, {
            ok: result.ok,
            ...meta,
            result,
            auth: readAuth(),
            quad: readQuad(),
          });
        }

        if (pathname === '/_hub/provider/config') {
          const rawProviderId =
            str(body.providerId) ?? str(body.id) ?? str(body.sourceId) ?? str(body.source);
          const providerId = normalizeWorkbuddySourceId(rawProviderId) ?? rawProviderId;
          if (!providerId) return sendJson(res, 400, { ok: false, error: 'provider_id_required' });
          const patch: UpdateProviderConfigInput = {};
          if (body.apiKey !== undefined) {
            if (typeof body.apiKey !== 'string') {
              return sendJson(res, 400, { ok: false, error: 'invalid_api_key' });
            }
            patch.apiKey = body.apiKey;
          }
          if (body.addApiKey && typeof body.addApiKey === 'object') {
            patch.addApiKey = body.addApiKey as UpdateProviderConfigInput['addApiKey'];
          }
          if (typeof body.removeApiKeyId === 'string' && body.removeApiKeyId.trim()) {
            patch.removeApiKeyId = body.removeApiKeyId.trim();
          }
          if (body.setApiKeyEnabled && typeof body.setApiKeyEnabled === 'object') {
            patch.setApiKeyEnabled = body.setApiKeyEnabled as UpdateProviderConfigInput['setApiKeyEnabled'];
          }
          if (body.renameApiKey && typeof body.renameApiKey === 'object') {
            patch.renameApiKey = body.renameApiKey as UpdateProviderConfigInput['renameApiKey'];
          }
          if (body.baseUrl !== undefined) {
            if (typeof body.baseUrl !== 'string') {
              return sendJson(res, 400, { ok: false, error: 'invalid_base_url' });
            }
            patch.baseUrl = body.baseUrl;
          }
          if (body.apiFormat !== undefined) {
            if (typeof body.apiFormat !== 'string') return sendJson(res, 400, { ok: false, error: 'invalid_api_format' });
            patch.apiFormat = body.apiFormat as UpdateProviderConfigInput['apiFormat'];
          }
          if (body.models !== undefined) {
            if (!Array.isArray(body.models)) return sendJson(res, 400, { ok: false, error: 'invalid_models' });
            patch.models = body.models as UpdateProviderConfigInput['models'];
          }
          if (body.mergeMode !== undefined) {
            if (body.mergeMode !== 'replace' && body.mergeMode !== 'merge_preserve_manual') return sendJson(res, 400, { ok: false, error: 'invalid_merge_mode' });
            patch.mergeMode = body.mergeMode;
          }
          if (body.pricing !== undefined) {
            if (typeof body.pricing !== 'object' || body.pricing === null || Array.isArray(body.pricing)) return sendJson(res, 400, { ok: false, error: 'invalid_pricing' });
            patch.pricing = body.pricing as UpdateProviderConfigInput['pricing'];
          }
          if (body.billing !== undefined) {
            if (body.billing !== null && (typeof body.billing !== 'object' || Array.isArray(body.billing))) {
              return sendJson(res, 400, { ok: false, error: 'invalid_billing' });
            }
            patch.billing = body.billing as UpdateProviderConfigInput['billing'];
          }
          if (Object.keys(patch).length === 0) {
            return sendJson(res, 400, { ok: false, error: 'patch_required' });
          }
          let snapshot = options.store.updateProviderConfig(providerId, patch);
          const autoPricing = patch.models !== undefined && options.hubDir
            ? await autoRefreshProviderPricingForHub(
                { store: options.store, hubDir: options.hubDir, providerId, trigger: 'models_update' },
                { ...(options.env ? { env: options.env } : {}), ...(options.providerPricingDeps ?? {}), ...(options.pricingCatalog ? { pricingCatalog: options.pricingCatalog } : {}) },
              )
            : undefined;
          if (autoPricing && autoPricing.updatedModels > 0) snapshot = options.store.getPublicSnapshot();
          sendJson(res, 200, { ok: true, snapshot: enrichSnapshot(snapshot, options), ...(autoPricing?.attempted ? { pricingRefresh: autoPricing } : {}) });
          return;
        }

        if (pathname === '/_hub/provider/add') {
          const input: AddProviderInput = {
            label: typeof body.label === 'string' ? body.label : '',
            kind: body.kind as AddProviderInput['kind'],
            baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : '',
            ...(body.id !== undefined ? { id: body.id as string } : {}),
            ...(body.apiKey !== undefined ? { apiKey: body.apiKey as string } : {}),
            ...(body.defaultModel !== undefined ? { defaultModel: body.defaultModel as string } : {}),
            ...(typeof body.apiFormat === 'string' ? { apiFormat: body.apiFormat as AddProviderInput['apiFormat'] } : {}),
            ...(typeof body.ideType === 'string' ? { ideType: body.ideType as string } : {}),
            ...(Array.isArray(body.models) ? { models: body.models as AddProviderInput['models'] } : {}),
            ...(typeof body.pricing === 'object' && body.pricing !== null && !Array.isArray(body.pricing) ? { pricing: body.pricing as AddProviderInput['pricing'] } : {}),
          };
          const snapshot = options.store.addProvider(input);
          sendJson(res, 200, { ok: true, snapshot: enrichSnapshot(snapshot, options) });
          return;
        }

        if (pathname === '/_hub/provider/disabled') {
          const rawProviderId =
            str(body.providerId) ?? str(body.sourceId) ?? str(body.source);
          const providerId = normalizeWorkbuddySourceId(rawProviderId) ?? rawProviderId;
          if (!providerId) return sendJson(res, 400, { ok: false, error: 'provider_id_required' });
          if (typeof body.disabled !== 'boolean') {
            return sendJson(res, 400, { ok: false, error: 'disabled_boolean_required' });
          }
          const sessionId = str(body.sessionId);
          const state = options.store.setProviderDisabled(providerId, body.disabled, sessionId);
          const effective = sessionId ? options.store.getEffectiveState(sessionId) : state;
          const wbSource = normalizeWorkbuddySourceId(providerId);
          sendJson(res, 200, {
            ok: true,
            providerId,
            ...(sessionId ? { sessionId } : {}),
            ...(wbSource ? workbuddySourceMeta(wbSource) : {}),
            state: effective,
          });
          return;
        }

        if (pathname === '/_hub/provider/delete') {
          const rawId = str(body.providerId) ?? str(body.id) ?? str(body.sourceId) ?? str(body.source);
          if (!rawId) return sendJson(res, 400, { ok: false, error: 'provider_id_required' });
          const source = body.source === 'builtin' || body.source === 'custom_config' || body.source === 'custom_models' ? body.source : undefined;
          const result = deleteProviderForHub({ store: options.store, tasks: options.tasks, providerId: rawId, force: body.force === true, ...(source ? { source } : {}) });
          options.broadcastState?.();
          sendJson(res, 200, { ok: true, providerId: result.providerId, abortedTaskIds: result.abortedTaskIds, snapshot: enrichSnapshot(result.snapshot, options) });
          return;
        }

        if (pathname === '/_hub/provider/test-connection') {
          const providerId = str(body.providerId) ?? str(body.id) ?? str(body.sourceId) ?? str(body.source);
          if (!providerId) {
            return sendJson(res, 400, { ok: false, error: 'provider_id_required' });
          }
          const result = await testProviderConnectionForHub(
            {
              store: options.store,
              providerId,
              ...(str(body.baseUrl) ? { baseUrl: str(body.baseUrl)! } : {}),
              ...(str(body.apiKey) ? { apiKey: str(body.apiKey)! } : {}),
              ...(str(body.modelId) ? { modelId: str(body.modelId)! } : {}),
              ...(str(body.keySlotId) ? { keySlotId: str(body.keySlotId)! } : {}),
              ...(typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs)
                ? { timeoutMs: body.timeoutMs }
                : {}),
            },
            {
              ...(options.env ? { env: options.env } : {}),
              ...(options.workbuddyAuth ? { workbuddyAuth: options.workbuddyAuth } : {}),
              ...(options.providerCheckinScheduler
                ? { providerCheckinScheduler: options.providerCheckinScheduler }
                : {}),
              ...(options.providerAccounts ? { providerAccounts: options.providerAccounts } : {}),
            },
          );
          return sendJson(res, 200, result);
        }

        if (pathname === '/_hub/provider/discover-models') {
          const params: import('../providerDiscovery').DiscoverProviderModelsParams = { kind: body.kind === 'local' ? 'local' : 'api', allowLan: body.allowLan === true };
          const rawId = str(body.providerId) ?? str(body.id) ?? str(body.sourceId) ?? str(body.source);
          if (rawId) params.providerId = rawId;
          if (str(body.baseUrl)) params.baseUrl = str(body.baseUrl);
          if (str(body.apiFormat)) params.apiFormat = str(body.apiFormat);
          if (str(body.apiKey)) params.apiKey = str(body.apiKey);
          const hint = str(body.providerHint) ?? str(body.provider);
          if (hint) params.providerHint = hint;
          const result = await discoverProviderModelsForHub({ store: options.store, ...params }, {
            ...(options.env ? { env: options.env } : {}),
            ...(options.providerAccounts ? { providerAccounts: options.providerAccounts } : {}),
            ...(options.providerDiscoveryDeps ?? {}),
          });
          if (!result.ok) {
            const status = result.error?.code === 'blocked_target' ? 403 : (typeof result.error?.status === 'number' && result.error.status >= 400 && result.error.status < 500 ? result.error.status : 400);
            return sendJson(res, status, { ok: false, error: result.error?.code ?? 'discovery_failed', code: result.error?.code ?? 'discovery_failed', message: result.error?.message ?? 'Model discovery failed', ...(result.warnings.length ? { warnings: result.warnings } : {}) });
          }
          const autoPricing = rawId && options.hubDir
            ? await autoRefreshProviderPricingForHub(
                { store: options.store, hubDir: options.hubDir, providerId: rawId, trigger: 'discovery' },
                { ...(options.env ? { env: options.env } : {}), ...(options.providerPricingDeps ?? {}), ...(options.pricingCatalog ? { pricingCatalog: options.pricingCatalog } : {}) },
              )
            : undefined;
          if (autoPricing && autoPricing.updatedModels > 0) options.broadcastState?.();
          sendJson(res, 200, { ...result, ...(autoPricing?.attempted ? { pricingRefresh: autoPricing } : {}) });
          return;
        }

        if (pathname === '/_hub/provider/refresh-pricing') {
          if (!options.hubDir) return sendJson(res, 503, { ok: false, error: 'hub_dir_unavailable' });
          const rawId = str(body.providerId) ?? str(body.id) ?? str(body.sourceId) ?? str(body.source);
          if (!rawId) return sendJson(res, 400, { ok: false, error: 'provider_id_required' });
          const result = await refreshProviderPricingForHub({ store: options.store, hubDir: options.hubDir, providerId: rawId, force: body.force !== false }, { ...(options.env ? { env: options.env } : {}), ...(options.providerPricingDeps ?? {}), ...(options.pricingCatalog ? { pricingCatalog: options.pricingCatalog } : {}) });
          if (result.updatedModels > 0) options.broadcastState?.();
          sendJson(res, 200, { ...result, snapshot: enrichSnapshot(result.snapshot, options) });
          return;
        }

        if (pathname === '/_hub/quota/refresh') {
          await options.quota.refreshAll();
          sendJson(res, 200, { ok: true });
          return;
        }

        if (pathname === '/_hub/workbuddy/models/refresh') {
          const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
          const modelsManager = pickWorkbuddyModelsManager(options, sourceId);
          if (!modelsManager) {
            return sendJson(res, 503, { ok: false, error: 'workbuddy_models_unavailable' });
          }
          const snapshot = await modelsManager.refresh();
          sendJson(res, 200, {
            ok: true,
            ...workbuddySourceMeta(sourceId),
            source: snapshot.syncSource,
            lastSyncedAt: snapshot.lastSyncedAt,
            stale: snapshot.stale === true,
            models: snapshot.models,
            snapshot,
          });
          return;
        }

        if (pathname === '/_hub/workbuddy/models/select') {
          const modelId = str(body.modelId);
          if (!modelId) return sendJson(res, 400, { ok: false, error: 'model_id_required' });
          const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
          const modelsManager = pickWorkbuddyModelsManager(options, sourceId);
          const snapshot = modelsManager ? modelsManager.selectModel(modelId) : null;
          options.store.setWorkbuddyConfig({ selectedModel: modelId }, sourceId);
          sendJson(res, 200, { ok: true, ...workbuddySourceMeta(sourceId), snapshot });
          return;
        }

        if (pathname === '/_hub/workbuddy/free-quota/reset-day') {
          const rawModelId = body.modelId ?? body.id;
          if (rawModelId !== undefined && typeof rawModelId !== 'string') {
            return sendJson(res, 400, { ok: false, error: 'invalid_model_id' });
          }
          const modelId = typeof rawModelId === 'string' && rawModelId.trim() ? rawModelId.trim() : undefined;
          const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
          const driver = pickWorkbuddyDriver(options, sourceId);
          if (!driver) return sendJson(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
          const freeQuotas = driver.resetFreeQuotaDay(modelId);
          sendJson(res, 200, {
            ok: true,
            ...workbuddySourceMeta(sourceId),
            modelId: modelId ?? '*',
            freeQuotas,
            freeQuotaAlerts: driver.getFreeQuotaAlerts(),
            quad: driver.getQuadState(),
          });
          return;
        }

        if (pathname === '/_hub/workbuddy/checkin/dismiss-today') {
          const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
          const driver = pickWorkbuddyDriver(options, sourceId);
          if (!driver) return sendJson(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
          const checkin = driver.dismissCheckinToday();
          sendJson(res, 200, {
            ok: true,
            ...workbuddySourceMeta(sourceId),
            checkin,
            quad: driver.getQuadState(),
          });
          return;
        }

        if (pathname === '/_hub/workbuddy/checkin/mark') {
          // Legacy route kept for safety: also dismisses locally (ignores claimSource).
          const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
          const driver = pickWorkbuddyDriver(options, sourceId);
          if (!driver) return sendJson(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
          const checkin = driver.dismissCheckinToday();
          sendJson(res, 200, {
            ok: true,
            ...workbuddySourceMeta(sourceId),
            checkin,
            quad: driver.getQuadState(),
          });
          return;
        }

        if (pathname === '/_hub/workbuddy/checkin/claim') {
          const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
          const driver = pickWorkbuddyDriver(options, sourceId);
          if (!driver) return sendJson(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
          if (!str(body.endpoint) && (options.checkinScheduler || options.hubDir)) {
            const checkinResult = options.checkinScheduler
              ? await options.checkinScheduler.trigger(sourceId)
              : await checkinWorkbuddySource(options.hubDir!, sourceId);
            const checkin =
              checkinResult.ok && checkinResult.outcome !== 'unsupported'
                ? driver.dismissCheckinToday()
                : undefined;
            sendJson(res, 200, {
              ok: checkinResult.ok,
              ...workbuddySourceMeta(sourceId),
              result: checkinResult,
              ...(checkin ? { checkin } : {}),
              quad: driver.getQuadState(),
            });
            return;
          }
          const result = await driver.claimViaApi(undefined, {
            ...(str(body.endpoint) ? { endpoint: str(body.endpoint)! } : {}),
            ...(str(body.token) ? { token: str(body.token)! } : {}),
          });
          sendJson(res, 200, {
            ok: result.ok,
            ...workbuddySourceMeta(sourceId),
            result,
            quad: driver.getQuadState(),
          });
          return;
        }

        if (pathname === '/_hub/workbuddy/health/reset') {
          const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
          const driver = pickWorkbuddyDriver(options, sourceId);
          if (!driver) return sendJson(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
          const cliInstalled =
            typeof body.cliInstalled === 'boolean'
              ? body.cliInstalled
              : (options.cliReady ?? options.store.getPublicSnapshot().cliReady);
          const cliVersion = str(body.cliVersion);
          const credentialHealth = driver.resetCredentialHealth(cliInstalled, cliVersion);
          sendJson(res, 200, {
            ok: true,
            ...workbuddySourceMeta(sourceId),
            credentialHealth,
            quad: driver.getQuadState(),
          });
          return;
        }

        if (pathname === '/_hub/workbuddy/reconcile') {
          let remainingCredits: number | undefined;
          if (body.remainingCredits !== undefined) {
            if (typeof body.remainingCredits !== 'number' || !Number.isFinite(body.remainingCredits) || body.remainingCredits < 0) {
              return sendJson(res, 400, { ok: false, error: 'invalid_remaining_credits' });
            }
            remainingCredits = body.remainingCredits;
          }
          let expiringSoon: Array<{ amount: number; daysLeft: number }> | undefined;
          if (body.expiringSoon !== undefined) {
            if (!Array.isArray(body.expiringSoon)) {
              return sendJson(res, 400, { ok: false, error: 'invalid_expiring_soon' });
            }
            const parsedList: Array<{ amount: number; daysLeft: number }> = [];
            for (const entry of body.expiringSoon) {
              if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                return sendJson(res, 400, { ok: false, error: 'invalid_expiring_soon' });
              }
              const obj = entry as Record<string, unknown>;
              if (
                typeof obj.amount !== 'number' ||
                !Number.isFinite(obj.amount) ||
                obj.amount < 0 ||
                typeof obj.daysLeft !== 'number' ||
                !Number.isFinite(obj.daysLeft) ||
                obj.daysLeft < 0
              ) {
                return sendJson(res, 400, { ok: false, error: 'invalid_expiring_soon' });
              }
              parsedList.push({ amount: obj.amount, daysLeft: obj.daysLeft });
            }
            expiringSoon = parsedList;
          }
          const expiringAmount =
            typeof body.expiringAmount === 'number' && Number.isFinite(body.expiringAmount) && body.expiringAmount >= 0
              ? body.expiringAmount
              : undefined;
          let freeQuotaPercent: number | null | undefined;
          if (body.freeQuotaPercent !== undefined) {
            if (body.freeQuotaPercent === null) {
              freeQuotaPercent = null;
            } else if (
              typeof body.freeQuotaPercent !== 'number' ||
              !Number.isFinite(body.freeQuotaPercent) ||
              body.freeQuotaPercent < 0 ||
              body.freeQuotaPercent > 100
            ) {
              return sendJson(res, 400, { ok: false, error: 'invalid_free_quota_percent' });
            } else {
              freeQuotaPercent = body.freeQuotaPercent;
            }
          }
          const expiresAt = str(body.expiresAt);
          if (
            remainingCredits === undefined &&
            expiringSoon === undefined &&
            expiringAmount === undefined &&
            freeQuotaPercent === undefined
          ) {
            return sendJson(res, 400, { ok: false, error: 'reconcile_fields_required' });
          }
          const note = typeof body.note === 'string' ? body.note : undefined;
          const { sourceId, explicit: explicitSource } = resolveWorkbuddyRequestSource(options, body, url);
          const driver = pickWorkbuddyDriver(options, sourceId);
          const result = options.quota.reconcileWorkbuddyCredits(
            {
              ...(remainingCredits !== undefined ? { remainingCredits } : {}),
              ...(expiringSoon !== undefined ? { expiringSoon } : {}),
              ...(freeQuotaPercent !== undefined ? { freeQuotaPercent } : {}),
              ...(note !== undefined ? { note } : {}),
            },
            explicitSource ? sourceId : undefined,
          );
          if (expiringAmount !== undefined && expiresAt) {
            const packages = [
              { id: 'expiring', label: 'Expiring', remaining: expiringAmount, expiresAt },
              ...(remainingCredits !== undefined && remainingCredits > expiringAmount
                ? [{ id: 'base', label: 'Base', remaining: Number((remainingCredits - expiringAmount).toFixed(6)) }]
                : []),
            ];
            driver?.setPackages?.(packages);
          } else if (remainingCredits !== undefined) {
            driver?.setPackages?.([{ id: 'base', label: 'Base', remaining: remainingCredits }]);
          }
          sendJson(res, 200, {
            ok: true,
            ...workbuddySourceMeta(sourceId),
            data: result.data,
            snapshot: result.snapshot,
            quad: driver?.getQuadState?.(),
            freeQuota: driver?.getFreeQuota?.(),
          });
          return;
        }

        if (pathname === '/_hub/provider-priority') {
          const patch: { enabled?: boolean; order?: string[] } = {};
          if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
          if (Array.isArray(body.order)) {
            patch.order = body.order.filter((v): v is string => typeof v === 'string');
          }
          const sessionId = str(body.sessionId);
          const state = options.store.setProviderPriority(patch, sessionId);
          const effective = sessionId ? options.store.getEffectiveState(sessionId) : state;
          sendJson(res, 200, {
            ok: true,
            ...(sessionId ? { sessionId } : {}),
            providerPriority: effective.providerPriority,
            state: effective,
          });
          return;
        }

        if (pathname === '/_hub/provider-availability/ack') {
          const ids = Array.isArray(body?.providerIds) ? body.providerIds.filter((x: unknown) => typeof x === 'string') : undefined;
          const result = options.store.acknowledgeProviderAlerts(ids);
          return sendJson(res, 200, result);
        }

        if (pathname === '/_hub/provider-availability/recheck') {
          const pid = typeof body?.providerId === 'string' ? body.providerId.trim() : '';
          if (!pid) {
            return sendJson(res, 400, { ok: false, code: 'INVALID_PROVIDER', error: 'providerId is required.' });
          }
          const result = options.store.recheckProviderAvailability(pid);
          return sendJson(res, 200, result);
        }

        const probeModelsMatch = /^\/_hub\/providers\/([^/]+)\/probe-models$/.exec(pathname);
        if (probeModelsMatch) {
          let providerId = '';
          try {
            providerId = decodeURIComponent(probeModelsMatch[1]);
          } catch {
            providerId = '';
          }
          if (!providerId || providerId.includes('/')) {
            return sendJson(res, 400, { ok: false, error: 'INVALID_PROVIDER', code: 'INVALID_PROVIDER' });
          }
          const providers = options.store.getConfigs().providers.providers;
          const provider = providers.find((entry) => entry.id === providerId);
          if (!provider) {
            return sendJson(res, 404, {
              ok: false,
              error: 'PROVIDER_NOT_FOUND',
              code: 'PROVIDER_NOT_FOUND',
            });
          }
          const apiKey = resolveProviderApiKey(provider, options.env ? { env: options.env } : {});
          const modelIds = (Array.isArray(provider.models) ? provider.models : [])
            .map((model) =>
              typeof model === 'string'
                ? model
                : String(
                    (model as { id?: unknown }).id ??
                      (model as { name?: unknown }).name ??
                      '',
                  ),
            )
            .filter((id) => id.length > 0);
          const concurrency =
            typeof body.concurrency === 'number' && Number.isFinite(body.concurrency)
              ? Math.max(1, Math.min(Math.floor(body.concurrency), 8))
              : undefined;
          const totalBudgetMs =
            typeof body.totalBudgetMs === 'number' && Number.isFinite(body.totalBudgetMs)
              ? Math.max(1000, Math.min(body.totalBudgetMs, 120_000))
              : undefined;
          const probeFormat =
            provider.api_format === 'anthropic'
              ? 'anthropic'
              : provider.api_format === 'google'
                ? 'google'
                : 'openai';
          const batch = await probeProviderModelsBatch({
            baseUrl: provider.base_url || '',
            apiFormat: probeFormat,
            ...(apiKey ? { apiKey } : {}),
            models: modelIds,
            ...(concurrency !== undefined ? { concurrency } : {}),
            ...(totalBudgetMs !== undefined ? { totalBudgetMs } : {}),
          });
          const curated = curateSubagentModels({
            providerId,
            models: modelIds,
            freeOnly: body.freeOnly === true,
          } as unknown as Parameters<typeof curateSubagentModels>[0]);
          const curatedIds = (
            Array.isArray((curated as { recommended?: unknown }).recommended)
              ? (curated as { recommended: Array<unknown> }).recommended
              : []
          )
            .map((entry) =>
              typeof entry === 'string'
                ? entry
                : String(
                    (entry as { id?: unknown }).id ??
                      (entry as { modelId?: unknown }).modelId ??
                      '',
                  ),
            )
            .filter((id) => id.length > 0);
          const existingWhitelistRaw =
            (provider as { modelWhitelist?: unknown }).modelWhitelist ??
            (provider as { whitelist?: unknown }).whitelist ??
            body.existingWhitelist;
          const existingWhitelist = Array.isArray(existingWhitelistRaw)
            ? existingWhitelistRaw.filter((value): value is string => typeof value === 'string')
            : [];
          const failedIds = (
            Array.isArray((batch as { failedModels?: unknown }).failedModels)
              ? (batch as { failedModels: Array<unknown> }).failedModels
              : []
          )
            .map((entry) =>
              typeof entry === 'string'
                ? entry
                : String(
                    (entry as { modelId?: unknown }).modelId ??
                      (entry as { model?: unknown }).model ??
                      '',
                  ),
            )
            .filter((id) => id.length > 0);
          const whitelistDiff = diffCuratedWhitelist(existingWhitelist, curatedIds, { failedIds });
          return sendJson(res, 200, {
            ok: true,
            providerId,
            probe: batch,
            curated,
            whitelistDiff,
          });
        }
  return false;
}
