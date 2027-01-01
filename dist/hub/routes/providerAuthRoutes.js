"use strict";
/**
 * Provider, account, free-pool, WorkBuddy auth/quota and provider-group routes.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.handleProviderAuthRoutes = handleProviderAuthRoutes;
exports.handleProviderAuthPostRoutes = handleProviderAuthPostRoutes;
const workbuddyFreeQuota_1 = require("../workbuddyFreeQuota");
const workbuddyCheckin_1 = require("../workbuddyCheckin");
const qoderTraeCli_1 = require("../drivers/qoderTraeCli");
const freeProviderCatalog_1 = require("../freeProviderCatalog");
const freeProviderOnboarding_1 = require("../freeProviderOnboarding");
const providerGroups_1 = require("../providerGroups");
const types_1 = require("../providers/types");
const providerDelete_1 = require("../providerDelete");
const providerDiscovery_1 = require("../providerDiscovery");
const providerConnectionTest_1 = require("../providerConnectionTest");
const config_1 = require("../config");
const capabilityProber_1 = require("../discovery/capabilityProber");
const freeModelCurator_1 = require("../discovery/freeModelCurator");
const poolAuditor_1 = require("../discovery/poolAuditor");
const providerPricing_1 = require("../providerPricing");
const workbuddyProfiles_1 = require("../workbuddyProfiles");
const accounts_1 = require("../providers/accounts");
const routeContext_1 = require("./routeContext");
function buildFreeProviderOnboardDeps(options) {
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
function handleProviderAuthRoutes(ctx) {
    const { req, res, options, url, pathname, method } = ctx;
    if (method === 'GET' && pathname === '/_hub/workbuddy/snapshot') {
        const { sourceId } = (0, routeContext_1.resolveWorkbuddyRequestSource)(options, undefined, url);
        const activeSource = (0, routeContext_1.getActiveWorkbuddySource)(options);
        const cliReady = options.cliReady ?? options.store.getPublicSnapshot().cliReady;
        const buildSourceSnapshot = (sid) => {
            const driver = (0, routeContext_1.pickWorkbuddyDriver)(options, sid);
            const manager = (0, routeContext_1.pickWorkbuddyModelsManager)(options, sid);
            return {
                ...(0, routeContext_1.workbuddySourceMeta)(sid),
                models: manager?.getSnapshot() ?? null,
                quad: driver?.getQuadState?.() ?? null,
                credits: driver?.getData?.() ?? null,
                freeQuota: driver?.getFreeQuota?.() ?? null,
                freeQuotas: driver?.getFreeQuotas?.() ?? [],
                freeQuotaAlerts: driver?.getFreeQuotaAlerts?.() ?? [],
                cliReady,
            };
        };
        const sources = {};
        for (const sid of workbuddyProfiles_1.WORKBUDDY_SOURCE_IDS) {
            sources[sid] = buildSourceSnapshot(sid);
        }
        const selected = buildSourceSnapshot(sourceId);
        (0, routeContext_1.sendJson)(res, 200, {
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
        (0, routeContext_1.sendJson)(res, 200, { ok: true, records });
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/provider-groups') {
        const scheduler = options.groupScheduler;
        if (scheduler) {
            const groups = scheduler.listGroups().map((g) => ({
                ...g,
                status: scheduler.getGroupStatus(g.id),
            }));
            (0, routeContext_1.sendJson)(res, 200, { ok: true, groups });
            return true;
        }
        const mgr = new providerGroups_1.ProviderGroupManager(options.store.getProviderGroups());
        const state = options.store.getState();
        const groups = mgr.listGroups().map((g) => ({
            ...g,
            status: mgr.getGroupStatus(g.id, state),
        }));
        (0, routeContext_1.sendJson)(res, 200, { ok: true, groups });
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/provider-groups/runtime') {
        const sessionLookup = (0, routeContext_1.extractSessionIdFromRequest)(req, url);
        if (sessionLookup.provided && !sessionLookup.sessionId) {
            (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_session_id', hint: 'Provide a valid sessionId (1-128 chars).' });
            return true;
        }
        const scheduler = options.groupScheduler;
        if (!scheduler) {
            (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'group_scheduler_unavailable' });
            return true;
        }
        try {
            const runtime = scheduler.getRuntimeSnapshot(sessionLookup.sessionId ?? undefined);
            (0, routeContext_1.sendJson)(res, 200, { ok: true, runtime });
        }
        catch (error) {
            if (!(0, routeContext_1.sendGroupSchedulerError)(res, error)) {
                (0, routeContext_1.sendJson)(res, 500, { ok: false, error: 'group_runtime_failed' });
            }
        }
        return true;
    }
    const groupJobMatch = /^\/_hub\/provider-groups\/jobs\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && groupJobMatch) {
        const scheduler = options.groupScheduler;
        if (!scheduler) {
            (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'group_scheduler_unavailable' });
            return true;
        }
        let jobId = '';
        try {
            jobId = decodeURIComponent(groupJobMatch[1]);
        }
        catch {
            jobId = '';
        }
        if (!jobId || jobId.includes('/')) {
            (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_job_id' });
            return true;
        }
        const job = scheduler.getJob(jobId);
        if (!job) {
            (0, routeContext_1.sendJson)(res, 404, { ok: false, error: 'JOB_NOT_FOUND', code: 'JOB_NOT_FOUND' });
            return true;
        }
        (0, routeContext_1.sendJson)(res, 200, { ok: true, job });
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/free-pool/blueprints') {
        (0, routeContext_1.sendJson)(res, 200, { ok: true, blueprints: freeProviderCatalog_1.FREE_PROVIDER_BLUEPRINTS });
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/free-pool/status') {
        const busyChannels = typeof options.tasks.getBusyChannels === 'function'
            ? options.tasks.getBusyChannels()
            : [];
        const summary = (0, freeProviderCatalog_1.buildSafePoolSummary)(options.store.getConfigs().providers.providers, options.store.getState(), Date.now(), busyChannels);
        (0, routeContext_1.sendJson)(res, 200, { ok: true, pool: summary });
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/pool/coverage') {
        try {
            const report = (0, poolAuditor_1.buildPoolCoverageReport)({
                providers: options.store.getConfigs().providers.providers,
                state: options.store.getState(),
                blueprints: freeProviderCatalog_1.FREE_PROVIDER_BLUEPRINTS,
            });
            (0, routeContext_1.sendJson)(res, 200, { ok: true, ...report });
        }
        catch {
            (0, routeContext_1.sendJson)(res, 500, { ok: false, error: 'pool_coverage_failed' });
        }
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/free-pool/onboard/plan') {
        void (async () => {
            try {
                const report = await (0, freeProviderOnboarding_1.runFreeProviderAutoOnboard)({ dryRun: true }, buildFreeProviderOnboardDeps(options));
                (0, routeContext_1.sendJson)(res, 200, report);
            }
            catch {
                (0, routeContext_1.sendJson)(res, 500, { ok: false, error: 'onboard_plan_failed' });
            }
        })();
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/free-pool/auth/status') {
        const manager = options.freeProviderAuth;
        if (!manager) {
            (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'free_auth_unavailable' });
            return true;
        }
        (0, routeContext_1.sendJson)(res, 200, { ok: true, session: manager.getPublicSession() });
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
        (0, routeContext_1.sendJson)(res, 200, { ok: true, records });
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/providers/accounts') {
        const store = options.providerAccounts;
        if (!store) {
            (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'provider_accounts_unavailable' });
            return true;
        }
        const accounts = store.listAccounts().map((account) => (0, accounts_1.toProviderAccountPublic)(account, store.getActiveAccount(account.providerId)?.accountKey));
        const activeByProvider = {};
        for (const account of accounts) {
            if (account.active)
                activeByProvider[account.providerId] = account.accountKey;
        }
        (0, routeContext_1.sendJson)(res, 200, { ok: true, accounts, activeByProvider });
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/workbuddy/free-quota/inspect-fields') {
        const { sourceId } = (0, routeContext_1.resolveWorkbuddyRequestSource)(options, undefined, url);
        const driver = (0, routeContext_1.pickWorkbuddyDriver)(options, sourceId);
        const inspection = driver?.getFreeQuotaFieldInspection?.() ?? {};
        (0, routeContext_1.sendJson)(res, 200, { ok: true, ...(0, routeContext_1.workbuddySourceMeta)(sourceId), ...inspection });
        return true;
    }
    if ((method === 'PUT' || method === 'DELETE') && pathname === '/_hub/workbuddy/models/override') {
        const controller = new AbortController();
        res.on('close', () => {
            if (!res.writableEnded)
                controller.abort();
        });
        void (async () => {
            try {
                if (!options.workbuddyModels && !options.workbuddyModelsBySource) {
                    return (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'workbuddy_models_unavailable' });
                }
                const body = await (0, routeContext_1.readJsonBody)(req, controller.signal);
                const { sourceId } = (0, routeContext_1.resolveWorkbuddyRequestSource)(options, body, url);
                const modelsManager = (0, routeContext_1.pickWorkbuddyModelsManager)(options, sourceId);
                if (!modelsManager) {
                    return (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'workbuddy_models_unavailable' });
                }
                if (method === 'PUT') {
                    const modelId = (0, routeContext_1.str)(body.modelId) ?? (0, routeContext_1.str)(body.id);
                    if (!modelId)
                        return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'model_id_required' });
                    const rawPatch = body.override && typeof body.override === 'object' && !Array.isArray(body.override)
                        ? body.override
                        : body.patch && typeof body.patch === 'object' && !Array.isArray(body.patch)
                            ? body.patch
                            : body;
                    const snapshot = modelsManager.setOverride(modelId, rawPatch);
                    (0, routeContext_1.sendJson)(res, 200, { ok: true, ...(0, routeContext_1.workbuddySourceMeta)(sourceId), snapshot });
                    return;
                }
                const modelId = url.searchParams.get('modelId') ?? (0, routeContext_1.str)(body.modelId) ?? (0, routeContext_1.str)(body.id);
                const snapshot = modelsManager.resetOverride(modelId);
                (0, routeContext_1.sendJson)(res, 200, { ok: true, ...(0, routeContext_1.workbuddySourceMeta)(sourceId), snapshot });
            }
            catch (error) {
                const message = error instanceof Error ? error.message : 'internal_error';
                (0, routeContext_1.sendJson)(res, 500, { ok: false, error: message });
            }
        })();
        return true;
    }
    if ((method === 'PUT' || method === 'DELETE') &&
        pathname === '/_hub/workbuddy/free-quota/override') {
        const controller = new AbortController();
        res.on('close', () => {
            if (!res.writableEnded)
                controller.abort();
        });
        void (async () => {
            try {
                const body = await (0, routeContext_1.readJsonBody)(req, controller.signal);
                const { sourceId } = (0, routeContext_1.resolveWorkbuddyRequestSource)(options, body, url);
                const driver = (0, routeContext_1.pickWorkbuddyDriver)(options, sourceId);
                if (!driver) {
                    return (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
                }
                const modelId = method === 'PUT'
                    ? (0, routeContext_1.str)(body.modelId) ?? (0, routeContext_1.str)(body.id) ?? ''
                    : url.searchParams.get('modelId') ?? (0, routeContext_1.str)(body.modelId) ?? (0, routeContext_1.str)(body.id) ?? '';
                if (!modelId)
                    return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'model_id_required' });
                if (method === 'PUT') {
                    const unitInput = body.unit === undefined ? 'billable_tokens' : body.unit;
                    const unit = (0, workbuddyFreeQuota_1.normalizeFreeQuotaUnit)(unitInput);
                    if (!unit)
                        return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_unit' });
                    const value = body.value;
                    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
                        return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_value' });
                    }
                    const freeQuota = driver.setFreeQuotaOverride(modelId, unit, value);
                    (0, routeContext_1.sendJson)(res, 200, {
                        ok: true,
                        ...(0, routeContext_1.workbuddySourceMeta)(sourceId),
                        modelId,
                        freeQuota,
                        freeQuotas: driver.getFreeQuotas(),
                        quad: driver.getQuadState(),
                    });
                    return;
                }
                const freeQuota = driver.clearFreeQuotaOverride(modelId);
                (0, routeContext_1.sendJson)(res, 200, {
                    ok: true,
                    ...(0, routeContext_1.workbuddySourceMeta)(sourceId),
                    modelId,
                    freeQuota: freeQuota ?? null,
                    freeQuotas: driver.getFreeQuotas(),
                    quad: driver.getQuadState(),
                });
            }
            catch (error) {
                const message = error instanceof Error ? error.message : 'internal_error';
                (0, routeContext_1.sendJson)(res, 400, { ok: false, error: message });
            }
        })();
        return true;
    }
    return false;
}
async function handleProviderAuthPostRoutes(ctx, body) {
    const { req, res, options, url, pathname, method } = ctx;
    if (pathname === '/_hub/free-pool/onboard') {
        const rawProviderIds = body.providerIds !== undefined ? body.providerIds : body.providerId;
        let providerIds;
        if (rawProviderIds !== undefined) {
            const list = Array.isArray(rawProviderIds)
                ? rawProviderIds
                : typeof rawProviderIds === 'string'
                    ? rawProviderIds.split(',')
                    : null;
            if (!list ||
                list.length === 0 ||
                list.some((value) => typeof value !== 'string' || !value.trim() || value.trim().length > 128)) {
                return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_provider_ids' });
            }
            providerIds = Array.from(new Set(list.map((value) => value.trim())));
            if (providerIds.length > 64) {
                return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_provider_ids' });
            }
        }
        const input = body.input;
        if (input !== undefined && typeof input !== 'string' && !Array.isArray(input)) {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_input' });
        }
        if (typeof input === 'string' && input.length > 256 * 1024) {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_input' });
        }
        const readBool = (key) => {
            const value = body[key];
            if (value === undefined)
                return { ok: true };
            if (typeof value !== 'boolean')
                return { ok: false };
            return { ok: true, value };
        };
        const dryRun = readBool('dryRun');
        const verify = readBool('verify');
        const startAuthRaw = body.startAuth !== undefined ? body.startAuth : body.startOAuth;
        if (startAuthRaw !== undefined && typeof startAuthRaw !== 'boolean') {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_request' });
        }
        const startAuth = typeof startAuthRaw === 'boolean' ? startAuthRaw : undefined;
        const useEnv = readBool('useEnv');
        const useExisting = readBool('useExisting');
        const enable = readBool('enable');
        const clearCooldowns = readBool('clearCooldowns');
        if (!dryRun.ok || !verify.ok || !useEnv.ok || !useExisting.ok || !enable.ok || !clearCooldowns.ok) {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_request' });
        }
        let group;
        if (body.group !== undefined) {
            if (typeof body.group !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(body.group.trim())) {
                return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_group' });
            }
            group = body.group.trim();
        }
        let addToGroup;
        if (body.addToGroup !== undefined) {
            if (typeof body.addToGroup === 'boolean')
                addToGroup = body.addToGroup;
            else if (typeof body.addToGroup === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(body.addToGroup.trim())) {
                addToGroup = body.addToGroup.trim();
            }
            else {
                return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_group' });
            }
        }
        const params = {
            ...(providerIds ? { providerIds } : {}),
            ...(input !== undefined ? { input: input } : {}),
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
        const report = await (0, freeProviderOnboarding_1.runFreeProviderAutoOnboard)(params, buildFreeProviderOnboardDeps(options));
        return (0, routeContext_1.sendJson)(res, 200, report);
    }
    if (pathname === '/_hub/free-pool/auth/start') {
        const manager = options.freeProviderAuth;
        if (!manager)
            return (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'free_auth_unavailable' });
        const rawProviderId = body.providerId;
        if (typeof rawProviderId !== 'string' ||
            !rawProviderId.trim() ||
            rawProviderId.trim().length > 128) {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_provider_id' });
        }
        const result = await manager.start(rawProviderId.trim());
        if (!result.ok) {
            const status = result.errorCode === 'auth_busy' ? 409 : 400;
            return (0, routeContext_1.sendJson)(res, status, { ok: false, error: result.errorCode || 'start_failed' });
        }
        return (0, routeContext_1.sendJson)(res, 200, {
            ok: true,
            session: result.session,
            ...(result.openUrl?.startsWith('https://') ? { openUrl: result.openUrl } : {}),
        });
    }
    if (pathname === '/_hub/free-pool/auth/submit') {
        const manager = options.freeProviderAuth;
        if (!manager)
            return (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'free_auth_unavailable' });
        const rawSessionId = body.sessionId;
        if (typeof rawSessionId !== 'string' || !rawSessionId.trim()) {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_request' });
        }
        if (body.apiKey !== undefined && typeof body.apiKey !== 'string') {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_request' });
        }
        if (body.accountId !== undefined &&
            body.accountId !== null &&
            typeof body.accountId !== 'string') {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_request' });
        }
        const result = await manager.submitManual(rawSessionId.trim(), {
            apiKey: body.apiKey,
            accountId: body.accountId,
        });
        if (result.ok) {
            return (0, routeContext_1.sendJson)(res, 200, { ok: true, session: result.session });
        }
        const code = result.errorCode || 'submit_failed';
        const status = code === 'session_not_found'
            ? 404
            : code === 'invalid_state'
                ? 409
                : code === 'api_key_required' || code === 'account_id_invalid'
                    ? 400
                    : code === 'verify_failed' || code === 'enroll_failed'
                        ? 422
                        : 400;
        return (0, routeContext_1.sendJson)(res, status, {
            ok: false,
            error: code,
            ...(result.session ? { session: result.session } : {}),
        });
    }
    if (pathname === '/_hub/free-pool/auth/cancel') {
        const manager = options.freeProviderAuth;
        if (!manager)
            return (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'free_auth_unavailable' });
        if (body.sessionId !== undefined && typeof body.sessionId !== 'string') {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_request' });
        }
        const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim()
            ? body.sessionId.trim()
            : undefined;
        const result = manager.cancel(sessionId);
        if (!result.ok && result.errorCode === 'session_not_found') {
            return (0, routeContext_1.sendJson)(res, 404, { ok: false, error: 'session_not_found' });
        }
        return (0, routeContext_1.sendJson)(res, 200, { ok: true, session: result.session });
    }
    if (pathname === '/_hub/providers/accounts') {
        const store = options.providerAccounts;
        if (!store) {
            (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'provider_accounts_unavailable' });
            return;
        }
        const actionName = typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
        const buildKey = (providerId, accountId) => {
            const pid = (0, types_1.parseProviderId)(providerId);
            if (!pid)
                return null;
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
            }
            catch {
                /* best-effort */
            }
        };
        try {
            if (actionName === 'add') {
                const providerId = (0, types_1.parseProviderId)(body.providerId ?? body.provider);
                if (!providerId) {
                    (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_provider' });
                    return;
                }
                const accountId = body.accountId;
                if (typeof accountId !== 'string' || !accountId.trim()) {
                    (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_account_id' });
                    return;
                }
                const account = store.addAccount({
                    providerId,
                    accountId,
                    ...(typeof body.label === 'string' ? { label: body.label } : {}),
                });
                broadcast();
                (0, routeContext_1.sendJson)(res, 200, {
                    ok: true,
                    account: (0, accounts_1.toProviderAccountPublic)(account, store.getActiveAccount(providerId)?.accountKey),
                });
                return;
            }
            if (actionName === 'activate') {
                let providerId = (0, types_1.parseProviderId)(body.providerId ?? body.provider);
                let accountId = typeof body.accountId === 'string' ? body.accountId : undefined;
                const fromKey = (0, accounts_1.parseProviderAccountKey)(body.accountKey);
                if (!providerId && fromKey)
                    providerId = (0, types_1.parseProviderId)(fromKey.providerId);
                if (!accountId && fromKey)
                    accountId = fromKey.accountId;
                if (!providerId || !accountId) {
                    (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_account' });
                    return;
                }
                const account = store.setActive(providerId, accountId);
                broadcast();
                (0, routeContext_1.sendJson)(res, 200, {
                    ok: true,
                    account: (0, accounts_1.toProviderAccountPublic)(account, store.getActiveAccount(providerId)?.accountKey),
                });
                return;
            }
            if (actionName === 'remove') {
                let accountKey = typeof body.accountKey === 'string' ? body.accountKey : undefined;
                if (!accountKey) {
                    const providerId = (0, types_1.parseProviderId)(body.providerId ?? body.provider);
                    if (providerId && typeof body.accountId === 'string') {
                        accountKey = buildKey(providerId, body.accountId) ?? undefined;
                    }
                }
                if (!accountKey) {
                    (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_account' });
                    return;
                }
                store.removeAccount(accountKey);
                broadcast();
                (0, routeContext_1.sendJson)(res, 200, { ok: true });
                return;
            }
            if (actionName === 'launch-info') {
                const key = typeof body.accountKey === 'string' ? body.accountKey.trim() : '';
                if (!key) {
                    (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_account' });
                    return;
                }
                const launch = store.getLaunchDescriptor(key);
                if (!launch) {
                    (0, routeContext_1.sendJson)(res, 404, { ok: false, error: 'ACCOUNT_NOT_FOUND' });
                    return;
                }
                (0, routeContext_1.sendJson)(res, 200, { ok: true, launch });
                return;
            }
            (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'unknown_action' });
            return;
        }
        catch (error) {
            if (error instanceof accounts_1.ProviderAccountError) {
                const status = error.code === 'ACCOUNT_NOT_FOUND' ? 404 : 400;
                (0, routeContext_1.sendJson)(res, status, { ok: false, error: error.code, message: error.message });
                return;
            }
            throw error;
        }
    }
    if (pathname === '/_hub/provider-groups') {
        const action = (0, routeContext_1.str)(body.action) || 'upsert';
        const scheduler = options.groupScheduler;
        if (action === 'delete') {
            const groupId = (0, routeContext_1.str)(body.id) || (0, routeContext_1.str)(body.groupId);
            if (!groupId)
                return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'missing_group_id' });
            if (scheduler) {
                const deleted = scheduler.deleteGroup(groupId);
                return (0, routeContext_1.sendJson)(res, 200, { ok: true, deleted, groups: scheduler.listGroups() });
            }
            const mgr = new providerGroups_1.ProviderGroupManager(options.store.getProviderGroups());
            const deleted = mgr.deleteGroup(groupId);
            options.store.setProviderGroups(mgr.toRecord());
            try {
                options.broadcastState?.();
            }
            catch { /* best-effort */ }
            return (0, routeContext_1.sendJson)(res, 200, { ok: true, deleted, groups: mgr.listGroups() });
        }
        const id = (0, routeContext_1.str)(body.id) || (0, routeContext_1.str)(body.groupId) || 'free-pool';
        const providerIds = Array.isArray(body.providerIds)
            ? body.providerIds.filter((x) => typeof x === 'string' && x.trim().length > 0)
            : [];
        const input = {
            id,
            ...(typeof body.name === 'string' && body.name.trim() ? { name: body.name.trim() } : {}),
            ...(providerIds.length > 0 ? { providerIds } : {}),
            ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
            ...(typeof body.taskScope === 'string' ? { taskScope: body.taskScope } : {}),
            ...(typeof body.maxConcurrencyPerProvider === 'number' ? { maxConcurrencyPerProvider: body.maxConcurrencyPerProvider } : {}),
            ...(typeof body.maxGroupConcurrency === 'number' ? { maxGroupConcurrency: body.maxGroupConcurrency } : {}),
            ...(typeof body.autoBalance === 'boolean' ? { autoBalance: body.autoBalance } : {}),
        };
        if (scheduler) {
            const group = scheduler.upsertGroup(input);
            return (0, routeContext_1.sendJson)(res, 200, {
                ok: true,
                group,
                status: scheduler.getGroupStatus(group.id),
            });
        }
        const mgr = new providerGroups_1.ProviderGroupManager(options.store.getProviderGroups());
        const group = mgr.upsertGroup(input);
        options.store.setProviderGroups(mgr.toRecord());
        try {
            options.broadcastState?.();
        }
        catch { /* best-effort */ }
        return (0, routeContext_1.sendJson)(res, 200, {
            ok: true,
            group,
            status: mgr.getGroupStatus(group.id, options.store.getState()),
        });
    }
    if (pathname === '/_hub/provider-groups/sync-eligible') {
        const scheduler = options.groupScheduler;
        if (!scheduler)
            return (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'group_scheduler_unavailable' });
        try {
            const result = scheduler.syncEligibleToGroup((0, routeContext_1.str)(body.groupId));
            return (0, routeContext_1.sendJson)(res, 200, { ok: true, ...result });
        }
        catch (error) {
            if ((0, routeContext_1.sendGroupSchedulerError)(res, error))
                return;
            throw error;
        }
    }
    if (pathname === '/_hub/provider-groups/dispatch') {
        const scheduler = options.groupScheduler;
        if (!scheduler)
            return (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'group_scheduler_unavailable' });
        const request = {
            tasks: Array.isArray(body.tasks) ? body.tasks : [],
            ...(typeof body.groupId === 'string' && body.groupId.trim() ? { groupId: body.groupId.trim() } : {}),
            ...(typeof body.sessionId === 'string' && body.sessionId.trim() ? { sessionId: body.sessionId.trim() } : {}),
            ...(typeof body.taskKind === 'string' ? { taskKind: body.taskKind } : {}),
            ...(typeof body.maxTasks === 'number' ? { maxTasks: body.maxTasks } : {}),
            ...(typeof body.maxWallTimeMs === 'number' ? { maxWallTimeMs: body.maxWallTimeMs } : {}),
            ...(typeof body.maxRetriesPerTask === 'number' ? { maxRetriesPerTask: body.maxRetriesPerTask } : {}),
            ...(typeof body.precheck === 'boolean' ? { precheck: body.precheck } : {}),
        };
        try {
            const result = scheduler.startDispatch(request);
            return (0, routeContext_1.sendJson)(res, 202, { ok: true, ...result });
        }
        catch (error) {
            if ((0, routeContext_1.sendGroupSchedulerError)(res, error))
                return;
            throw error;
        }
    }
    const groupJobCancelMatch = /^\/_hub\/provider-groups\/jobs\/([^/]+)\/cancel$/.exec(pathname);
    if (groupJobCancelMatch) {
        const scheduler = options.groupScheduler;
        if (!scheduler)
            return (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'group_scheduler_unavailable' });
        let jobId = '';
        try {
            jobId = decodeURIComponent(groupJobCancelMatch[1]);
        }
        catch {
            jobId = '';
        }
        if (!jobId || jobId.includes('/')) {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_job_id' });
        }
        const cancelled = scheduler.cancelJob(jobId);
        if (!cancelled) {
            return (0, routeContext_1.sendJson)(res, 404, { ok: false, error: 'JOB_NOT_FOUND', code: 'JOB_NOT_FOUND' });
        }
        return (0, routeContext_1.sendJson)(res, 200, { ok: true, cancelled: true, jobId });
    }
    if (pathname === '/_hub/free-pool/batch') {
        const action = (0, routeContext_1.str)(body.action);
        const allProviders = options.store.getConfigs().providers.providers;
        const summaryBefore = (0, freeProviderCatalog_1.buildSafePoolSummary)(allProviders, options.store.getState());
        const group = (0, routeContext_1.str)(body.group);
        const targetIds = Array.isArray(body.providerIds)
            ? body.providerIds.filter((x) => typeof x === 'string' && x.trim().length > 0)
            : group
                ? (summaryBefore.groups[group] ?? [])
                : [];
        if (action === 'enable' || action === 'disable') {
            const disable = action === 'disable';
            for (const pid of targetIds) {
                options.store.setProviderDisabled(pid, disable);
            }
            try {
                options.broadcastState?.();
            }
            catch { /* best-effort */ }
            const pool = (0, freeProviderCatalog_1.buildSafePoolSummary)(allProviders, options.store.getState());
            return (0, routeContext_1.sendJson)(res, 200, { ok: true, action, affected: targetIds, pool });
        }
        if (action === 'clear_cooldown') {
            const state = options.store.getState();
            const keys = Object.keys(state.cooldowns || {}).filter((k) => targetIds.length === 0 || targetIds.some((pid) => k === pid || k.startsWith(`${pid}:`)));
            for (const key of keys) {
                options.store.setCooldown(key, { until: new Date(0).toISOString(), reason: 'manual_clear' });
            }
            try {
                options.broadcastState?.();
            }
            catch { /* best-effort */ }
            const pool = (0, freeProviderCatalog_1.buildSafePoolSummary)(allProviders, options.store.getState());
            return (0, routeContext_1.sendJson)(res, 200, { ok: true, action, cleared: keys, pool });
        }
        if (action === 'set_priority') {
            const order = Array.isArray(body.order)
                ? body.order.filter((x) => typeof x === 'string' && x.trim().length > 0)
                : targetIds;
            const enabled = typeof body.enabled === 'boolean' ? body.enabled : true;
            options.store.setProviderPriority({ enabled, order });
            try {
                options.broadcastState?.();
            }
            catch { /* best-effort */ }
            return (0, routeContext_1.sendJson)(res, 200, { ok: true, action, order, enabled });
        }
        if (action === 'import') {
            if (typeof body.input !== 'string' && !Array.isArray(body.input)) {
                return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_input' });
            }
            const rawInput = body.input;
            const preview = (0, freeProviderOnboarding_1.parseFreeProviderOnboardingInput)(rawInput);
            const dryRun = body.dryRun === true;
            const hasInput = typeof rawInput === 'string' ? rawInput.trim().length > 0 : rawInput.length > 0;
            if (preview.rows.length === 0) {
                return (0, routeContext_1.sendJson)(res, 200, {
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
            const report = await (0, freeProviderOnboarding_1.runFreeProviderAutoOnboard)({
                providerIds: targetIds,
                input: rawInput,
                dryRun,
                verify: body.verify === true,
                useEnv: false,
                startAuth: false,
                enable: body.enable === true,
                clearCooldowns: body.clearCooldowns === true,
                addToGroup: typeof body.group === 'string' ? body.group : true,
            }, buildFreeProviderOnboardDeps(options));
            const enrolledIds = report.items
                .filter((item) => item.status === 'enrolled' || item.status === 'updated')
                .map((item) => item.configProviderId || item.existingProviderId || item.providerId);
            return (0, routeContext_1.sendJson)(res, 200, {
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
        return (0, routeContext_1.sendJson)(res, 400, {
            ok: false,
            error: 'invalid_batch_action',
            hint: 'Use enable, disable, clear_cooldown, set_priority, or import.',
        });
    }
    if (pathname === '/_hub/providers/accounts/import-local') {
        if (!options.providerAccounts) {
            return (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'provider_accounts_unavailable' });
        }
        const pid = (0, routeContext_1.str)(body.providerId);
        if (pid !== 'qoder-cn' && pid !== 'qoder-global' && pid !== 'trae-cn' && pid !== 'trae-global') {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_provider', hint: 'Use qoder-cn, qoder-global, trae-cn, or trae-global.' });
        }
        const imported = options.providerAccounts.importLocalLoginSnapshot(pid, {
            ...((0, routeContext_1.str)(body.accountId) ? { accountId: (0, routeContext_1.str)(body.accountId) } : {}),
            ...((0, routeContext_1.str)(body.label) ? { label: (0, routeContext_1.str)(body.label) } : {}),
        });
        try {
            options.broadcastState?.();
        }
        catch { /* best-effort */ }
        return (0, routeContext_1.sendJson)(res, 200, { ok: true, ...imported });
    }
    if (pathname === '/_hub/providers/cli/probe') {
        const rawId = (0, routeContext_1.str)(body.providerId) || (0, routeContext_1.str)(body.family);
        const providerId = (0, types_1.parseProviderId)(rawId);
        const family = (0, qoderTraeCli_1.qoderTraeFamilyOf)(providerId ?? rawId);
        if (!family) {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_provider', hint: 'Use qoder or trae.' });
        }
        const probeEnv = (0, qoderTraeCli_1.buildQoderTraeCliProbeEnv)(family, providerId ?? rawId, options.providerAccounts, options.env ?? process.env);
        const probe = (0, qoderTraeCli_1.probeQoderTraeCliModels)(family, probeEnv);
        const ok = probe.available && probe.models.length > 0 && !probe.helpOnlyFallback;
        return (0, routeContext_1.sendJson)(res, 200, {
            ...probe,
            ok,
            family,
            ...(ok
                ? {}
                : {
                    error: probe.helpOnlyFallback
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
        ].find((candidate) => candidate !== undefined &&
            candidate !== null &&
            (typeof candidate !== 'string' || candidate.trim() !== ''));
        const providerId = (0, types_1.parseProviderId)(rawId);
        const invalidHint = 'Use trae-cn, trae-global, qoder-cn, or qoder-global.';
        if (!providerId) {
            (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_provider', hint: invalidHint });
            return;
        }
        const scheduler = options.providerCheckinScheduler;
        if (!scheduler) {
            (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'provider_checkin_unavailable' });
            return;
        }
        if (!scheduler.getRecords().some((rec) => rec.providerId === providerId)) {
            (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_provider', hint: invalidHint });
            return;
        }
        if (providerCheckinRoute) {
            try {
                const result = await scheduler.trigger(providerId);
                const record = scheduler.getRecords().find((rec) => rec.providerId === providerId);
                (0, routeContext_1.sendJson)(res, 200, {
                    ok: result.ok,
                    providerId,
                    result,
                    ...(record
                        ? { record: { ...record, running: scheduler.isRunning(providerId) } }
                        : {}),
                });
            }
            catch {
                (0, routeContext_1.sendJson)(res, 500, { ok: false, error: 'provider_checkin_failed' });
            }
            return;
        }
        try {
            const refreshed = await scheduler.refreshQuota(providerId);
            (0, routeContext_1.sendJson)(res, 200, {
                ok: refreshed.ok,
                providerId,
                ...(refreshed.quota ? { quota: refreshed.quota } : {}),
                ...(refreshed.code ? { code: refreshed.code } : {}),
            });
        }
        catch {
            (0, routeContext_1.sendJson)(res, 500, { ok: false, error: 'provider_quota_failed' });
        }
        return;
    }
    const wbAuthMatch = /^\/_hub\/workbuddy(?:\/([^/]+))?\/(login|logout|verify)$/.exec(pathname);
    if (wbAuthMatch) {
        const action = wbAuthMatch[2];
        let sourceId;
        if (wbAuthMatch[1] !== undefined) {
            const normalizedPath = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(wbAuthMatch[1]);
            if (!normalizedPath)
                return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_source' });
            sourceId = normalizedPath;
        }
        else {
            const rawCandidates = [
                body.sourceId,
                body.providerId,
                body.source,
                url.searchParams.get('sourceId'),
                url.searchParams.get('providerId'),
                url.searchParams.get('source'),
            ];
            for (const candidate of rawCandidates) {
                if (candidate === undefined || candidate === null)
                    continue;
                if (typeof candidate === 'string' && !candidate.trim())
                    continue;
                const normalized = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(candidate);
                if (!normalized)
                    return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_source' });
                sourceId = normalized;
                break;
            }
            if (!sourceId)
                sourceId = (0, routeContext_1.getActiveWorkbuddySource)(options);
        }
        const authService = options.workbuddyAuth;
        if (!authService) {
            return (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'workbuddy_auth_unavailable' });
        }
        const meta = (0, routeContext_1.workbuddySourceMeta)(sourceId);
        const readAuth = () => {
            try {
                const fromService = authService.getAuth?.(sourceId);
                if (fromService)
                    return fromService;
            }
            catch {
                /* fall through */
            }
            try {
                const state = options.store.getState();
                return (state.workbuddySources?.[sourceId]?.auth ??
                    (sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN ? state.workbuddy?.auth : undefined));
            }
            catch {
                return undefined;
            }
        };
        const readQuad = () => {
            try {
                return (0, routeContext_1.pickWorkbuddyDriver)(options, sourceId)?.getQuadState?.();
            }
            catch {
                return undefined;
            }
        };
        if (action === 'login') {
            const result = await authService.login(sourceId, {
                forceReauth: body.forceReauth === true,
                ...(options.openExternal
                    ? {
                        openExternal: options.openExternal,
                    }
                    : {}),
            });
            return (0, routeContext_1.sendJson)(res, 200, {
                ...result,
                ok: result.ok,
                ...meta,
                auth: readAuth(),
                quad: readQuad(),
            });
        }
        if (action === 'logout') {
            const result = await authService.logout(sourceId);
            return (0, routeContext_1.sendJson)(res, 200, {
                ...result,
                ok: result.ok,
                ...meta,
                auth: readAuth(),
                quad: readQuad(),
            });
        }
        const result = await authService.probe(sourceId);
        return (0, routeContext_1.sendJson)(res, 200, {
            ok: result.ok,
            ...meta,
            result,
            auth: readAuth(),
            quad: readQuad(),
        });
    }
    if (pathname === '/_hub/provider/config') {
        const rawProviderId = (0, routeContext_1.str)(body.providerId) ?? (0, routeContext_1.str)(body.id) ?? (0, routeContext_1.str)(body.sourceId) ?? (0, routeContext_1.str)(body.source);
        const providerId = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(rawProviderId) ?? rawProviderId;
        if (!providerId)
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'provider_id_required' });
        const patch = {};
        if (body.apiKey !== undefined) {
            if (typeof body.apiKey !== 'string') {
                return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_api_key' });
            }
            patch.apiKey = body.apiKey;
        }
        if (body.addApiKey && typeof body.addApiKey === 'object') {
            patch.addApiKey = body.addApiKey;
        }
        if (typeof body.removeApiKeyId === 'string' && body.removeApiKeyId.trim()) {
            patch.removeApiKeyId = body.removeApiKeyId.trim();
        }
        if (body.setApiKeyEnabled && typeof body.setApiKeyEnabled === 'object') {
            patch.setApiKeyEnabled = body.setApiKeyEnabled;
        }
        if (body.renameApiKey && typeof body.renameApiKey === 'object') {
            patch.renameApiKey = body.renameApiKey;
        }
        if (body.baseUrl !== undefined) {
            if (typeof body.baseUrl !== 'string') {
                return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_base_url' });
            }
            patch.baseUrl = body.baseUrl;
        }
        if (body.apiFormat !== undefined) {
            if (typeof body.apiFormat !== 'string')
                return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_api_format' });
            patch.apiFormat = body.apiFormat;
        }
        if (body.models !== undefined) {
            if (!Array.isArray(body.models))
                return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_models' });
            patch.models = body.models;
        }
        if (body.mergeMode !== undefined) {
            if (body.mergeMode !== 'replace' && body.mergeMode !== 'merge_preserve_manual')
                return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_merge_mode' });
            patch.mergeMode = body.mergeMode;
        }
        if (body.pricing !== undefined) {
            if (typeof body.pricing !== 'object' || body.pricing === null || Array.isArray(body.pricing))
                return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_pricing' });
            patch.pricing = body.pricing;
        }
        if (body.billing !== undefined) {
            if (body.billing !== null && (typeof body.billing !== 'object' || Array.isArray(body.billing))) {
                return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_billing' });
            }
            patch.billing = body.billing;
        }
        if (Object.keys(patch).length === 0) {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'patch_required' });
        }
        let snapshot = options.store.updateProviderConfig(providerId, patch);
        const autoPricing = patch.models !== undefined && options.hubDir
            ? await (0, providerPricing_1.autoRefreshProviderPricingForHub)({ store: options.store, hubDir: options.hubDir, providerId, trigger: 'models_update' }, { ...(options.env ? { env: options.env } : {}), ...(options.providerPricingDeps ?? {}), ...(options.pricingCatalog ? { pricingCatalog: options.pricingCatalog } : {}) })
            : undefined;
        if (autoPricing && autoPricing.updatedModels > 0)
            snapshot = options.store.getPublicSnapshot();
        (0, routeContext_1.sendJson)(res, 200, { ok: true, snapshot: (0, routeContext_1.enrichSnapshot)(snapshot, options), ...(autoPricing?.attempted ? { pricingRefresh: autoPricing } : {}) });
        return;
    }
    if (pathname === '/_hub/provider/add') {
        const input = {
            label: typeof body.label === 'string' ? body.label : '',
            kind: body.kind,
            baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : '',
            ...(body.id !== undefined ? { id: body.id } : {}),
            ...(body.apiKey !== undefined ? { apiKey: body.apiKey } : {}),
            ...(body.defaultModel !== undefined ? { defaultModel: body.defaultModel } : {}),
            ...(typeof body.apiFormat === 'string' ? { apiFormat: body.apiFormat } : {}),
            ...(typeof body.ideType === 'string' ? { ideType: body.ideType } : {}),
            ...(Array.isArray(body.models) ? { models: body.models } : {}),
            ...(typeof body.pricing === 'object' && body.pricing !== null && !Array.isArray(body.pricing) ? { pricing: body.pricing } : {}),
        };
        const snapshot = options.store.addProvider(input);
        (0, routeContext_1.sendJson)(res, 200, { ok: true, snapshot: (0, routeContext_1.enrichSnapshot)(snapshot, options) });
        return;
    }
    if (pathname === '/_hub/provider/disabled') {
        const rawProviderId = (0, routeContext_1.str)(body.providerId) ?? (0, routeContext_1.str)(body.sourceId) ?? (0, routeContext_1.str)(body.source);
        const providerId = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(rawProviderId) ?? rawProviderId;
        if (!providerId)
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'provider_id_required' });
        if (typeof body.disabled !== 'boolean') {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'disabled_boolean_required' });
        }
        const sessionId = (0, routeContext_1.str)(body.sessionId);
        const state = options.store.setProviderDisabled(providerId, body.disabled, sessionId);
        const effective = sessionId ? options.store.getEffectiveState(sessionId) : state;
        const wbSource = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(providerId);
        (0, routeContext_1.sendJson)(res, 200, {
            ok: true,
            providerId,
            ...(sessionId ? { sessionId } : {}),
            ...(wbSource ? (0, routeContext_1.workbuddySourceMeta)(wbSource) : {}),
            state: effective,
        });
        return;
    }
    if (pathname === '/_hub/provider/delete') {
        const rawId = (0, routeContext_1.str)(body.providerId) ?? (0, routeContext_1.str)(body.id) ?? (0, routeContext_1.str)(body.sourceId) ?? (0, routeContext_1.str)(body.source);
        if (!rawId)
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'provider_id_required' });
        const source = body.source === 'builtin' || body.source === 'custom_config' || body.source === 'custom_models' ? body.source : undefined;
        const result = (0, providerDelete_1.deleteProviderForHub)({ store: options.store, tasks: options.tasks, providerId: rawId, force: body.force === true, ...(source ? { source } : {}) });
        options.broadcastState?.();
        (0, routeContext_1.sendJson)(res, 200, { ok: true, providerId: result.providerId, abortedTaskIds: result.abortedTaskIds, snapshot: (0, routeContext_1.enrichSnapshot)(result.snapshot, options) });
        return;
    }
    if (pathname === '/_hub/provider/test-connection') {
        const providerId = (0, routeContext_1.str)(body.providerId) ?? (0, routeContext_1.str)(body.id) ?? (0, routeContext_1.str)(body.sourceId) ?? (0, routeContext_1.str)(body.source);
        if (!providerId) {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'provider_id_required' });
        }
        const result = await (0, providerConnectionTest_1.testProviderConnectionForHub)({
            store: options.store,
            providerId,
            ...((0, routeContext_1.str)(body.baseUrl) ? { baseUrl: (0, routeContext_1.str)(body.baseUrl) } : {}),
            ...((0, routeContext_1.str)(body.apiKey) ? { apiKey: (0, routeContext_1.str)(body.apiKey) } : {}),
            ...((0, routeContext_1.str)(body.modelId) ? { modelId: (0, routeContext_1.str)(body.modelId) } : {}),
            ...((0, routeContext_1.str)(body.keySlotId) ? { keySlotId: (0, routeContext_1.str)(body.keySlotId) } : {}),
            ...(typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs)
                ? { timeoutMs: body.timeoutMs }
                : {}),
        }, {
            ...(options.env ? { env: options.env } : {}),
            ...(options.workbuddyAuth ? { workbuddyAuth: options.workbuddyAuth } : {}),
            ...(options.providerCheckinScheduler
                ? { providerCheckinScheduler: options.providerCheckinScheduler }
                : {}),
            ...(options.providerAccounts ? { providerAccounts: options.providerAccounts } : {}),
        });
        return (0, routeContext_1.sendJson)(res, 200, result);
    }
    if (pathname === '/_hub/provider/discover-models') {
        const params = { kind: body.kind === 'local' ? 'local' : 'api', allowLan: body.allowLan === true };
        const rawId = (0, routeContext_1.str)(body.providerId) ?? (0, routeContext_1.str)(body.id) ?? (0, routeContext_1.str)(body.sourceId) ?? (0, routeContext_1.str)(body.source);
        if (rawId)
            params.providerId = rawId;
        if ((0, routeContext_1.str)(body.baseUrl))
            params.baseUrl = (0, routeContext_1.str)(body.baseUrl);
        if ((0, routeContext_1.str)(body.apiFormat))
            params.apiFormat = (0, routeContext_1.str)(body.apiFormat);
        if ((0, routeContext_1.str)(body.apiKey))
            params.apiKey = (0, routeContext_1.str)(body.apiKey);
        const hint = (0, routeContext_1.str)(body.providerHint) ?? (0, routeContext_1.str)(body.provider);
        if (hint)
            params.providerHint = hint;
        const result = await (0, providerDiscovery_1.discoverProviderModelsForHub)({ store: options.store, ...params }, {
            ...(options.env ? { env: options.env } : {}),
            ...(options.providerAccounts ? { providerAccounts: options.providerAccounts } : {}),
            ...(options.providerDiscoveryDeps ?? {}),
        });
        if (!result.ok) {
            const status = result.error?.code === 'blocked_target' ? 403 : (typeof result.error?.status === 'number' && result.error.status >= 400 && result.error.status < 500 ? result.error.status : 400);
            return (0, routeContext_1.sendJson)(res, status, { ok: false, error: result.error?.code ?? 'discovery_failed', code: result.error?.code ?? 'discovery_failed', message: result.error?.message ?? 'Model discovery failed', ...(result.warnings.length ? { warnings: result.warnings } : {}) });
        }
        const autoPricing = rawId && options.hubDir
            ? await (0, providerPricing_1.autoRefreshProviderPricingForHub)({ store: options.store, hubDir: options.hubDir, providerId: rawId, trigger: 'discovery' }, { ...(options.env ? { env: options.env } : {}), ...(options.providerPricingDeps ?? {}), ...(options.pricingCatalog ? { pricingCatalog: options.pricingCatalog } : {}) })
            : undefined;
        if (autoPricing && autoPricing.updatedModels > 0)
            options.broadcastState?.();
        (0, routeContext_1.sendJson)(res, 200, { ...result, ...(autoPricing?.attempted ? { pricingRefresh: autoPricing } : {}) });
        return;
    }
    if (pathname === '/_hub/provider/refresh-pricing') {
        if (!options.hubDir)
            return (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'hub_dir_unavailable' });
        const rawId = (0, routeContext_1.str)(body.providerId) ?? (0, routeContext_1.str)(body.id) ?? (0, routeContext_1.str)(body.sourceId) ?? (0, routeContext_1.str)(body.source);
        if (!rawId)
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'provider_id_required' });
        const result = await (0, providerPricing_1.refreshProviderPricingForHub)({ store: options.store, hubDir: options.hubDir, providerId: rawId, force: body.force !== false }, { ...(options.env ? { env: options.env } : {}), ...(options.providerPricingDeps ?? {}), ...(options.pricingCatalog ? { pricingCatalog: options.pricingCatalog } : {}) });
        if (result.updatedModels > 0)
            options.broadcastState?.();
        (0, routeContext_1.sendJson)(res, 200, { ...result, snapshot: (0, routeContext_1.enrichSnapshot)(result.snapshot, options) });
        return;
    }
    if (pathname === '/_hub/quota/refresh') {
        await options.quota.refreshAll();
        (0, routeContext_1.sendJson)(res, 200, { ok: true });
        return;
    }
    if (pathname === '/_hub/workbuddy/models/refresh') {
        const { sourceId } = (0, routeContext_1.resolveWorkbuddyRequestSource)(options, body, url);
        const modelsManager = (0, routeContext_1.pickWorkbuddyModelsManager)(options, sourceId);
        if (!modelsManager) {
            return (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'workbuddy_models_unavailable' });
        }
        const snapshot = await modelsManager.refresh();
        (0, routeContext_1.sendJson)(res, 200, {
            ok: true,
            ...(0, routeContext_1.workbuddySourceMeta)(sourceId),
            source: snapshot.syncSource,
            lastSyncedAt: snapshot.lastSyncedAt,
            stale: snapshot.stale === true,
            models: snapshot.models,
            snapshot,
        });
        return;
    }
    if (pathname === '/_hub/workbuddy/models/select') {
        const modelId = (0, routeContext_1.str)(body.modelId);
        if (!modelId)
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'model_id_required' });
        const { sourceId } = (0, routeContext_1.resolveWorkbuddyRequestSource)(options, body, url);
        const modelsManager = (0, routeContext_1.pickWorkbuddyModelsManager)(options, sourceId);
        const snapshot = modelsManager ? modelsManager.selectModel(modelId) : null;
        options.store.setWorkbuddyConfig({ selectedModel: modelId }, sourceId);
        (0, routeContext_1.sendJson)(res, 200, { ok: true, ...(0, routeContext_1.workbuddySourceMeta)(sourceId), snapshot });
        return;
    }
    if (pathname === '/_hub/workbuddy/free-quota/reset-day') {
        const rawModelId = body.modelId ?? body.id;
        if (rawModelId !== undefined && typeof rawModelId !== 'string') {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_model_id' });
        }
        const modelId = typeof rawModelId === 'string' && rawModelId.trim() ? rawModelId.trim() : undefined;
        const { sourceId } = (0, routeContext_1.resolveWorkbuddyRequestSource)(options, body, url);
        const driver = (0, routeContext_1.pickWorkbuddyDriver)(options, sourceId);
        if (!driver)
            return (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
        const freeQuotas = driver.resetFreeQuotaDay(modelId);
        (0, routeContext_1.sendJson)(res, 200, {
            ok: true,
            ...(0, routeContext_1.workbuddySourceMeta)(sourceId),
            modelId: modelId ?? '*',
            freeQuotas,
            freeQuotaAlerts: driver.getFreeQuotaAlerts(),
            quad: driver.getQuadState(),
        });
        return;
    }
    if (pathname === '/_hub/workbuddy/checkin/dismiss-today') {
        const { sourceId } = (0, routeContext_1.resolveWorkbuddyRequestSource)(options, body, url);
        const driver = (0, routeContext_1.pickWorkbuddyDriver)(options, sourceId);
        if (!driver)
            return (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
        const checkin = driver.dismissCheckinToday();
        (0, routeContext_1.sendJson)(res, 200, {
            ok: true,
            ...(0, routeContext_1.workbuddySourceMeta)(sourceId),
            checkin,
            quad: driver.getQuadState(),
        });
        return;
    }
    if (pathname === '/_hub/workbuddy/checkin/mark') {
        // Legacy route kept for safety: also dismisses locally (ignores claimSource).
        const { sourceId } = (0, routeContext_1.resolveWorkbuddyRequestSource)(options, body, url);
        const driver = (0, routeContext_1.pickWorkbuddyDriver)(options, sourceId);
        if (!driver)
            return (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
        const checkin = driver.dismissCheckinToday();
        (0, routeContext_1.sendJson)(res, 200, {
            ok: true,
            ...(0, routeContext_1.workbuddySourceMeta)(sourceId),
            checkin,
            quad: driver.getQuadState(),
        });
        return;
    }
    if (pathname === '/_hub/workbuddy/checkin/claim') {
        const { sourceId } = (0, routeContext_1.resolveWorkbuddyRequestSource)(options, body, url);
        const driver = (0, routeContext_1.pickWorkbuddyDriver)(options, sourceId);
        if (!driver)
            return (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
        if (!(0, routeContext_1.str)(body.endpoint) && (options.checkinScheduler || options.hubDir)) {
            const checkinResult = options.checkinScheduler
                ? await options.checkinScheduler.trigger(sourceId)
                : await (0, workbuddyCheckin_1.checkinWorkbuddySource)(options.hubDir, sourceId);
            const checkin = checkinResult.ok && checkinResult.outcome !== 'unsupported'
                ? driver.dismissCheckinToday()
                : undefined;
            (0, routeContext_1.sendJson)(res, 200, {
                ok: checkinResult.ok,
                ...(0, routeContext_1.workbuddySourceMeta)(sourceId),
                result: checkinResult,
                ...(checkin ? { checkin } : {}),
                quad: driver.getQuadState(),
            });
            return;
        }
        const result = await driver.claimViaApi(undefined, {
            ...((0, routeContext_1.str)(body.endpoint) ? { endpoint: (0, routeContext_1.str)(body.endpoint) } : {}),
            ...((0, routeContext_1.str)(body.token) ? { token: (0, routeContext_1.str)(body.token) } : {}),
        });
        (0, routeContext_1.sendJson)(res, 200, {
            ok: result.ok,
            ...(0, routeContext_1.workbuddySourceMeta)(sourceId),
            result,
            quad: driver.getQuadState(),
        });
        return;
    }
    if (pathname === '/_hub/workbuddy/health/reset') {
        const { sourceId } = (0, routeContext_1.resolveWorkbuddyRequestSource)(options, body, url);
        const driver = (0, routeContext_1.pickWorkbuddyDriver)(options, sourceId);
        if (!driver)
            return (0, routeContext_1.sendJson)(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
        const cliInstalled = typeof body.cliInstalled === 'boolean'
            ? body.cliInstalled
            : (options.cliReady ?? options.store.getPublicSnapshot().cliReady);
        const cliVersion = (0, routeContext_1.str)(body.cliVersion);
        const credentialHealth = driver.resetCredentialHealth(cliInstalled, cliVersion);
        (0, routeContext_1.sendJson)(res, 200, {
            ok: true,
            ...(0, routeContext_1.workbuddySourceMeta)(sourceId),
            credentialHealth,
            quad: driver.getQuadState(),
        });
        return;
    }
    if (pathname === '/_hub/workbuddy/reconcile') {
        let remainingCredits;
        if (body.remainingCredits !== undefined) {
            if (typeof body.remainingCredits !== 'number' || !Number.isFinite(body.remainingCredits) || body.remainingCredits < 0) {
                return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_remaining_credits' });
            }
            remainingCredits = body.remainingCredits;
        }
        let expiringSoon;
        if (body.expiringSoon !== undefined) {
            if (!Array.isArray(body.expiringSoon)) {
                return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_expiring_soon' });
            }
            const parsedList = [];
            for (const entry of body.expiringSoon) {
                if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                    return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_expiring_soon' });
                }
                const obj = entry;
                if (typeof obj.amount !== 'number' ||
                    !Number.isFinite(obj.amount) ||
                    obj.amount < 0 ||
                    typeof obj.daysLeft !== 'number' ||
                    !Number.isFinite(obj.daysLeft) ||
                    obj.daysLeft < 0) {
                    return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_expiring_soon' });
                }
                parsedList.push({ amount: obj.amount, daysLeft: obj.daysLeft });
            }
            expiringSoon = parsedList;
        }
        const expiringAmount = typeof body.expiringAmount === 'number' && Number.isFinite(body.expiringAmount) && body.expiringAmount >= 0
            ? body.expiringAmount
            : undefined;
        let freeQuotaPercent;
        if (body.freeQuotaPercent !== undefined) {
            if (body.freeQuotaPercent === null) {
                freeQuotaPercent = null;
            }
            else if (typeof body.freeQuotaPercent !== 'number' ||
                !Number.isFinite(body.freeQuotaPercent) ||
                body.freeQuotaPercent < 0 ||
                body.freeQuotaPercent > 100) {
                return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'invalid_free_quota_percent' });
            }
            else {
                freeQuotaPercent = body.freeQuotaPercent;
            }
        }
        const expiresAt = (0, routeContext_1.str)(body.expiresAt);
        if (remainingCredits === undefined &&
            expiringSoon === undefined &&
            expiringAmount === undefined &&
            freeQuotaPercent === undefined) {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'reconcile_fields_required' });
        }
        const note = typeof body.note === 'string' ? body.note : undefined;
        const { sourceId, explicit: explicitSource } = (0, routeContext_1.resolveWorkbuddyRequestSource)(options, body, url);
        const driver = (0, routeContext_1.pickWorkbuddyDriver)(options, sourceId);
        const result = options.quota.reconcileWorkbuddyCredits({
            ...(remainingCredits !== undefined ? { remainingCredits } : {}),
            ...(expiringSoon !== undefined ? { expiringSoon } : {}),
            ...(freeQuotaPercent !== undefined ? { freeQuotaPercent } : {}),
            ...(note !== undefined ? { note } : {}),
        }, explicitSource ? sourceId : undefined);
        if (expiringAmount !== undefined && expiresAt) {
            const packages = [
                { id: 'expiring', label: 'Expiring', remaining: expiringAmount, expiresAt },
                ...(remainingCredits !== undefined && remainingCredits > expiringAmount
                    ? [{ id: 'base', label: 'Base', remaining: Number((remainingCredits - expiringAmount).toFixed(6)) }]
                    : []),
            ];
            driver?.setPackages?.(packages);
        }
        else if (remainingCredits !== undefined) {
            driver?.setPackages?.([{ id: 'base', label: 'Base', remaining: remainingCredits }]);
        }
        (0, routeContext_1.sendJson)(res, 200, {
            ok: true,
            ...(0, routeContext_1.workbuddySourceMeta)(sourceId),
            data: result.data,
            snapshot: result.snapshot,
            quad: driver?.getQuadState?.(),
            freeQuota: driver?.getFreeQuota?.(),
        });
        return;
    }
    if (pathname === '/_hub/provider-priority') {
        const patch = {};
        if (typeof body.enabled === 'boolean')
            patch.enabled = body.enabled;
        if (Array.isArray(body.order)) {
            patch.order = body.order.filter((v) => typeof v === 'string');
        }
        const sessionId = (0, routeContext_1.str)(body.sessionId);
        const state = options.store.setProviderPriority(patch, sessionId);
        const effective = sessionId ? options.store.getEffectiveState(sessionId) : state;
        (0, routeContext_1.sendJson)(res, 200, {
            ok: true,
            ...(sessionId ? { sessionId } : {}),
            providerPriority: effective.providerPriority,
            state: effective,
        });
        return;
    }
    if (pathname === '/_hub/provider-availability/ack') {
        const ids = Array.isArray(body?.providerIds) ? body.providerIds.filter((x) => typeof x === 'string') : undefined;
        const result = options.store.acknowledgeProviderAlerts(ids);
        return (0, routeContext_1.sendJson)(res, 200, result);
    }
    if (pathname === '/_hub/provider-availability/recheck') {
        const pid = typeof body?.providerId === 'string' ? body.providerId.trim() : '';
        if (!pid) {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, code: 'INVALID_PROVIDER', error: 'providerId is required.' });
        }
        const result = options.store.recheckProviderAvailability(pid);
        return (0, routeContext_1.sendJson)(res, 200, result);
    }
    const probeModelsMatch = /^\/_hub\/providers\/([^/]+)\/probe-models$/.exec(pathname);
    if (probeModelsMatch) {
        let providerId = '';
        try {
            providerId = decodeURIComponent(probeModelsMatch[1]);
        }
        catch {
            providerId = '';
        }
        if (!providerId || providerId.includes('/')) {
            return (0, routeContext_1.sendJson)(res, 400, { ok: false, error: 'INVALID_PROVIDER', code: 'INVALID_PROVIDER' });
        }
        const providers = options.store.getConfigs().providers.providers;
        const provider = providers.find((entry) => entry.id === providerId);
        if (!provider) {
            return (0, routeContext_1.sendJson)(res, 404, {
                ok: false,
                error: 'PROVIDER_NOT_FOUND',
                code: 'PROVIDER_NOT_FOUND',
            });
        }
        const apiKey = (0, config_1.resolveProviderApiKey)(provider, options.env ? { env: options.env } : {});
        const modelIds = (Array.isArray(provider.models) ? provider.models : [])
            .map((model) => typeof model === 'string'
            ? model
            : String(model.id ??
                model.name ??
                ''))
            .filter((id) => id.length > 0);
        const concurrency = typeof body.concurrency === 'number' && Number.isFinite(body.concurrency)
            ? Math.max(1, Math.min(Math.floor(body.concurrency), 8))
            : undefined;
        const totalBudgetMs = typeof body.totalBudgetMs === 'number' && Number.isFinite(body.totalBudgetMs)
            ? Math.max(1000, Math.min(body.totalBudgetMs, 120000))
            : undefined;
        const probeFormat = provider.api_format === 'anthropic'
            ? 'anthropic'
            : provider.api_format === 'google'
                ? 'google'
                : 'openai';
        const batch = await (0, capabilityProber_1.probeProviderModelsBatch)({
            baseUrl: provider.base_url || '',
            apiFormat: probeFormat,
            ...(apiKey ? { apiKey } : {}),
            models: modelIds,
            ...(concurrency !== undefined ? { concurrency } : {}),
            ...(totalBudgetMs !== undefined ? { totalBudgetMs } : {}),
        });
        const curated = (0, freeModelCurator_1.curateSubagentModels)({
            providerId,
            models: modelIds,
            freeOnly: body.freeOnly === true,
        });
        const curatedIds = (Array.isArray(curated.recommended)
            ? curated.recommended
            : [])
            .map((entry) => typeof entry === 'string'
            ? entry
            : String(entry.id ??
                entry.modelId ??
                ''))
            .filter((id) => id.length > 0);
        const existingWhitelistRaw = provider.modelWhitelist ??
            provider.whitelist ??
            body.existingWhitelist;
        const existingWhitelist = Array.isArray(existingWhitelistRaw)
            ? existingWhitelistRaw.filter((value) => typeof value === 'string')
            : [];
        const failedIds = (Array.isArray(batch.failedModels)
            ? batch.failedModels
            : [])
            .map((entry) => typeof entry === 'string'
            ? entry
            : String(entry.modelId ??
                entry.model ??
                ''))
            .filter((id) => id.length > 0);
        const whitelistDiff = (0, poolAuditor_1.diffCuratedWhitelist)(existingWhitelist, curatedIds, { failedIds });
        return (0, routeContext_1.sendJson)(res, 200, {
            ok: true,
            providerId,
            probe: batch,
            curated,
            whitelistDiff,
        });
    }
    return false;
}
//# sourceMappingURL=providerAuthRoutes.js.map