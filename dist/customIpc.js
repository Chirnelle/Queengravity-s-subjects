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
exports.registerCustomModelHandlers = registerCustomModelHandlers;
/** Addon-owned channels only; vendor desktop APIs are left intact. */
const electron_1 = require("electron");
const node_child_process_1 = require("node:child_process");
const path = __importStar(require("node:path"));
const cryptoStore = __importStar(require("./cryptoStore"));
const modelManagement_1 = require("./modelManagement");
const modelActions_1 = require("./modelActions");
const iconResolver_1 = require("./hub/iconResolver");
const cliSubagent_1 = require("./hub/drivers/cliSubagent");
const qoderTraeCli_1 = require("./hub/drivers/qoderTraeCli");
const providerGroups_1 = require("./hub/providerGroups");
const workbuddyProfiles_1 = require("./hub/workbuddyProfiles");
const types_1 = require("./hub/providers/types");
const providerDelete_1 = require("./hub/providerDelete");
const providerDiscovery_1 = require("./hub/providerDiscovery");
const providerConnectionTest_1 = require("./hub/providerConnectionTest");
const agyOfficialCoordinator_1 = require("./hub/agyOfficialCoordinator");
const agyOfficialCatalog_1 = require("./hub/agyOfficialCatalog");
const providerPricing_1 = require("./hub/providerPricing");
const deepseekMonitor_1 = require("./proxy/deepseekMonitor");
function normalizeWorkbuddyEdition(value) {
    if (typeof value !== 'string')
        return 'cn';
    const trimmed = value.trim();
    if (trimmed === 'intl' || trimmed === 'external')
        return 'intl';
    if (trimmed === 'cloudhosted')
        return 'cloudhosted';
    if (trimmed === 'selfhosted')
        return 'selfhosted';
    if (trimmed === 'iOA' || trimmed.toLowerCase() === 'ioa')
        return 'iOA';
    return 'cn';
}
const WB_SOURCE_CN = 'workbuddy-cn';
const WB_SOURCE_INTL = 'workbuddy-intl';
function normalizeWbSourceId(value) {
    if (typeof value !== 'string')
        return null;
    const id = value.trim().toLowerCase();
    if (!id)
        return null;
    if (id === WB_SOURCE_CN ||
        id === 'wb-cn' ||
        id === 'cn' ||
        id === 'workbuddy' ||
        id === 'workbuddy_cli' ||
        id === 'workbuddy:active') {
        return WB_SOURCE_CN;
    }
    if (id === WB_SOURCE_INTL || id === 'wb-intl' || id === 'intl')
        return WB_SOURCE_INTL;
    return null;
}
function wbEditionForSource(sourceId) {
    return sourceId === WB_SOURCE_INTL ? 'intl' : 'cn';
}
function wbSourceMeta(sourceId) {
    return { sourceId, source: sourceId, edition: wbEditionForSource(sourceId) };
}
function activeWbSource(hub) {
    try {
        const direct = normalizeWbSourceId(hub?.store?.getWorkbuddyActiveSource?.());
        if (direct)
            return direct;
        const snapshot = hub?.store?.getPublicSnapshot?.();
        const fromSnapshot = normalizeWbSourceId(snapshot?.workbuddyActiveSource);
        if (fromSnapshot)
            return fromSnapshot;
    }
    catch {
        /* best-effort active source lookup */
    }
    return WB_SOURCE_CN;
}
function resolveWbSourceFromPayload(hub, payload) {
    const normalizedPayload = normalizeWbSourceId(payload);
    if (normalizedPayload)
        return { sourceId: normalizedPayload, explicit: true };
    if (payload && typeof payload === 'object') {
        const obj = payload;
        for (const candidate of [obj.sourceId, obj.providerId, obj.source]) {
            const normalized = normalizeWbSourceId(candidate);
            if (normalized)
                return { sourceId: normalized, explicit: true };
        }
    }
    return { sourceId: activeWbSource(hub), explicit: false };
}
function wbDriverFor(hub, sourceId) {
    try {
        if (typeof hub?.quota?.getOAuthCredits === 'function') {
            const driver = hub.quota.getOAuthCredits(sourceId);
            if (driver)
                return driver;
        }
    }
    catch {
        /* fall back to legacy driver */
    }
    return hub?.quota?.oauthCredits;
}
function wbModelsFor(hub, sourceId) {
    const map = hub?.workbuddyModelsBySource;
    if (map && typeof map === 'object') {
        if (map[sourceId])
            return map[sourceId];
        if (sourceId === WB_SOURCE_CN)
            return hub?.workbuddyModels ?? null;
        return null;
    }
    return hub?.workbuddyModels ?? null;
}
function wbProfileDirFor(hub, sourceId) {
    const hubDir = typeof hub?.hubDir === 'string' && hub.hubDir ? hub.hubDir : undefined;
    if (!hubDir)
        return undefined;
    return path.join(hubDir, 'profiles', sourceId === WB_SOURCE_INTL ? 'wb-intl' : 'wb-cn');
}
function safeHubCliReady(hub) {
    try {
        if (typeof hub?.store?.getPublicSnapshot === 'function') {
            return Boolean(hub.store.getPublicSnapshot().cliReady);
        }
    }
    catch {
        /* best-effort readiness lookup */
    }
    return false;
}
function wbSnapshotForHub(hub, sourceId, cliReady) {
    const driver = wbDriverFor(hub, sourceId);
    const models = wbModelsFor(hub, sourceId);
    const call = (fn, fallback) => {
        try {
            return typeof fn === 'function' ? fn() : fallback;
        }
        catch {
            return fallback;
        }
    };
    return {
        ...wbSourceMeta(sourceId),
        models: call(() => models?.getSnapshot?.(), null) ?? null,
        quad: call(() => driver?.getQuadState?.(), null) ?? null,
        credits: call(() => driver?.getData?.(), null) ?? null,
        freeQuota: call(() => driver?.getFreeQuota?.(), null) ?? null,
        freeQuotas: call(() => driver?.getFreeQuotas?.(), []) ?? [],
        freeQuotaAlerts: call(() => driver?.getFreeQuotaAlerts?.(), []) ?? [],
        cliReady,
    };
}
/** Contract UI v3.7 §2.2 — one-click standalone `@tencent-ai/codebuddy-code` install. */
function launchWorkbuddyCliInstall() {
    const installCmd = 'npm install -g @tencent-ai/codebuddy-code';
    try {
        if (process.platform === 'win32') {
            const args = ['/c', 'start', '"WorkBuddy CLI Install"', 'cmd.exe', '/k', installCmd];
            const child = (0, node_child_process_1.spawn)('cmd.exe', args, {
                detached: true,
                stdio: 'ignore',
                windowsHide: false,
                env: { ...process.env },
                windowsVerbatimArguments: true,
            });
            child?.unref?.();
        }
        else {
            const unixCmd = 'npm install -g @tencent-ai/codebuddy-code || npm install --prefix "$HOME/.local" -g @tencent-ai/codebuddy-code';
            const child = (0, node_child_process_1.spawn)('sh', ['-lc', unixCmd], {
                detached: true,
                stdio: 'ignore',
                env: process.env,
            });
            child.unref();
            return { launched: true, command: unixCmd };
        }
        return { launched: true, command: installCmd };
    }
    catch {
        return { launched: false };
    }
}
/** Contract UI v3.6 §2 — push monitor balance into hub state + quotas and broadcast. */
function syncDeepseekBalanceToHub(hub, refreshSnapshot) {
    if (!hub)
        return;
    const stats = (0, deepseekMonitor_1.getDeepseekStats)();
    const summaryFromSnapshot = (() => {
        if (!refreshSnapshot || typeof refreshSnapshot !== 'object')
            return undefined;
        const snap = refreshSnapshot;
        const primary = Array.isArray(snap.balances) && snap.balances[0] && typeof snap.balances[0] === 'object'
            ? snap.balances[0]
            : undefined;
        if (!primary)
            return undefined;
        return {
            isAvailable: snap.isAvailable !== false,
            currency: typeof primary.currency === 'string' ? primary.currency : 'CNY',
            totalBalance: primary.totalBalance ?? primary.total_balance,
        };
    })();
    const existingSummary = stats && typeof stats === 'object'
        ? stats.balance
        : undefined;
    const hasExistingBalance = existingSummary && existingSummary.totalBalance !== null && existingSummary.totalBalance !== undefined;
    const effectiveStats = hasExistingBalance || !summaryFromSnapshot ? stats : { balance: summaryFromSnapshot };
    let synced = false;
    try {
        if (typeof hub.syncDeepseekBalance === 'function') {
            const value = hub.syncDeepseekBalance(effectiveStats);
            synced = typeof value === 'number' && Number.isFinite(value);
        }
    }
    catch {
        /* fall through to manual store sync */
    }
    try {
        if (!synced) {
            const summary = effectiveStats && typeof effectiveStats === 'object'
                ? effectiveStats
                    .balance
                : undefined;
            const rawTotal = summary?.totalBalance;
            const bal = typeof rawTotal === 'number'
                ? rawTotal
                : typeof rawTotal === 'string' && rawTotal.trim() !== ''
                    ? Number(rawTotal)
                    : NaN;
            if (Number.isFinite(bal) && typeof hub.store?.updateQuota === 'function') {
                hub.store.updateQuota({
                    providerId: 'deepseek',
                    driver: 'balance_api',
                    status: summary?.isAvailable === false ? 'warn' : 'ok',
                    source: 'deepseek_monitor',
                    balance: bal,
                    currency: typeof summary?.currency === 'string' && summary.currency ? summary.currency : 'CNY',
                    updatedAt: new Date().toISOString(),
                });
            }
        }
        if (typeof hub.broadcastState === 'function')
            hub.broadcastState(true);
    }
    catch {
        /* balance sync must not break IPC responses */
    }
}
function registerCustomModelHandlers(hubOrGetter) {
    const getHub = () => (typeof hubOrGetter === 'function' ? hubOrGetter() : hubOrGetter);
    const manager = (0, modelManagement_1.createModelManager)(path.join(electron_1.app.getPath('home'), '.gemini', 'antigravity'), cryptoStore, (url) => electron_1.shell.openExternal(url));
    const handle = (channel, action) => {
        electron_1.ipcMain.handle(channel, async (_event, ...args) => {
            try {
                return await action(...args);
            }
            catch (error) {
                if (channel === 'storage:get-custom-models' || channel === 'storage:export-custom-models')
                    throw error;
                const status = error.status;
                const code = error.code;
                return {
                    success: false,
                    error: error.message,
                    ...(status ? { status } : {}),
                    ...(code ? { code } : {}),
                };
            }
        });
    };
    const extractIpcSessionId = (payload, allowString = false) => {
        const candidates = [];
        if (allowString && typeof payload === 'string') {
            candidates.push(payload);
        }
        else if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
            const obj = payload;
            candidates.push(obj.sessionId, obj.session_id, obj.conversationId, obj.conversation_id);
        }
        for (const candidate of candidates) {
            if (candidate === undefined || candidate === null)
                continue;
            if (typeof candidate === 'string') {
                const trimmed = candidate.trim();
                return { provided: true, sessionId: trimmed || null };
            }
            return { provided: true, sessionId: null };
        }
        return { provided: false, sessionId: null };
    };
    for (const [channel, action] of Object.entries((0, modelActions_1.createModelActions)(manager)))
        handle(channel, action);
    electron_1.ipcMain.handle('deepseek:get-stats', (event) => {
        try {
            if ((0, deepseekMonitor_1.consumeOverlayDumpRequest)())
                event.sender.send('deepseek:dump-overlays');
            return (0, deepseekMonitor_1.getDeepseekStats)();
        }
        catch (error) {
            return { success: false, error: error.message };
        }
    });
    electron_1.ipcMain.on('deepseek:overlays-result', (_event, payload) => (0, deepseekMonitor_1.recordOverlayDump)(payload));
    handle('deepseek:refresh-balance', async () => {
        const snapshot = await (0, deepseekMonitor_1.refreshDeepseekBalance)({ force: true });
        syncDeepseekBalanceToHub(getHub(), snapshot);
        return { success: true };
    });
    handle('deepseek:reset-session', () => (0, deepseekMonitor_1.resetDeepseekSession)());
    handle('deepseek:set-effort', (effort) => {
        (0, deepseekMonitor_1.setSessionReasoningEffort)(effort);
        return { success: true, effort };
    });
    handle('deepseek:set-orchestrator-effort', (effort) => {
        (0, deepseekMonitor_1.setReasoningEffort)('orchestrator', effort);
        return { success: true, role: 'orchestrator', effort };
    });
    handle('deepseek:set-subagent-effort', (effort) => {
        (0, deepseekMonitor_1.setReasoningEffort)('subagent', effort);
        return { success: true, role: 'subagent', effort };
    });
    handle('deepseek:get-subagent-config', () => {
        const models = manager.store
            .list()
            .filter((model) => model.enabled !== false && (0, deepseekMonitor_1.isDeepseekModel)(model))
            .map((model) => ({
            name: model.name,
            displayName: model.displayName || model.externalModelName || model.name,
            externalModelName: model.externalModelName || '',
        }));
        return {
            success: true,
            models,
            selected: (0, deepseekMonitor_1.getSubagentModel)(),
            efforts: {
                orchestrator: (0, deepseekMonitor_1.getReasoningEffort)('orchestrator'),
                subagent: (0, deepseekMonitor_1.getReasoningEffort)('subagent'),
            },
        };
    });
    handle('deepseek:set-subagent-model', (name) => {
        const value = typeof name === 'string' && name.trim() ? name.trim() : null;
        const valid = value === null ||
            manager.store
                .list()
                .some((model) => model.name === value && model.enabled !== false && (0, deepseekMonitor_1.isDeepseekModel)(model));
        if (!valid)
            return { success: false, error: 'Unknown or disabled DeepSeek model' };
        (0, deepseekMonitor_1.setSubagentModel)(value);
        return { success: true, selected: value };
    });
    // --- Hub channels (Contract v1 §5) ---
    const hubUnavailable = { success: false, error: 'Hub runtime not initialized' };
    const deriveFallbackVisualState = (snapshot) => {
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
            const mod = require('./hub/hudVisualState');
            return mod.deriveHudVisualTelemetry(snapshot, Date.now());
        }
        catch {
            return {
                phase: 'idle',
                activeCount: 0,
                anomalyLevel: 0,
                anomalyCount: 0,
                routingLocked: false,
                hasPendingTodo: false,
            };
        }
    };
    handle('hub:get-state', (payload) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const sessionLookup = extractIpcSessionId(payload, true);
        const scopedSession = sessionLookup.provided ? sessionLookup.sessionId : null;
        const snapshot = hub.getPublicSnapshot
            ? hub.getPublicSnapshot()
            : hub.store.getPublicSnapshot((0, deepseekMonitor_1.getDeepseekStats)());
        let result = snapshot;
        if (scopedSession && result && typeof result === 'object' && typeof hub.store.getEffectiveState === 'function') {
            const effective = hub.store.getEffectiveState(scopedSession);
            if (effective !== hub.store.getState()) {
                result = { ...result, state: effective };
            }
        }
        if (!result || typeof result !== 'object' || result.visualState)
            return result;
        return { ...result, visualState: deriveFallbackVisualState(result) };
    });
    handle('hub:set-routing', (patch) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        if (!patch || typeof patch !== 'object') {
            return { success: false, error: 'invalid_routing_patch', hint: 'Routing patch must be an object.' };
        }
        const routingPatch = {};
        if (Object.prototype.hasOwnProperty.call(patch, 'allowAgentPickEngine') && patch.allowAgentPickEngine !== undefined) {
            if (typeof patch.allowAgentPickEngine !== 'boolean') {
                return {
                    success: false,
                    error: 'invalid_allow_agent_pick_engine',
                    hint: 'allowAgentPickEngine must be a boolean.',
                };
            }
            routingPatch.allowAgentPickEngine = patch.allowAgentPickEngine;
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'lockedTarget') && patch.lockedTarget !== undefined) {
            if (patch.lockedTarget !== null && typeof patch.lockedTarget !== 'string') {
                return {
                    success: false,
                    error: 'invalid_locked_target',
                    hint: 'lockedTarget must be a string or null (null, "", and "auto" unlock routing).',
                };
            }
            routingPatch.lockedTarget = patch.lockedTarget;
        }
        if (patch.paidFamilyOrder === 'workbuddy_first' || patch.paidFamilyOrder === 'api_first') {
            routingPatch.paidFamilyOrder = patch.paidFamilyOrder;
        }
        if (patch.nativeTierFallbackMode === 'passthrough_with_warning' ||
            patch.nativeTierFallbackMode === 'block') {
            routingPatch.nativeTierFallbackMode = patch.nativeTierFallbackMode;
        }
        const sessionLookup = extractIpcSessionId(patch, false);
        if (sessionLookup.provided && !sessionLookup.sessionId) {
            return {
                success: false,
                error: 'invalid_session_id',
                hint: 'Provide a valid sessionId (1-128 chars).',
            };
        }
        try {
            if (sessionLookup.sessionId &&
                patch.clearSessionOverride === true &&
                typeof hub.store.clearSessionSettings === 'function') {
                const cleared = hub.store.clearSessionSettings(sessionLookup.sessionId);
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
                const state = hub.store.getState();
                return {
                    success: true,
                    cleared,
                    sessionId: sessionLookup.sessionId,
                    state,
                    routing: state.routing,
                };
            }
            if (sessionLookup.sessionId) {
                const state = hub.store.setSessionSettings(sessionLookup.sessionId, { routing: routingPatch });
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
                const effective = typeof hub.store.getEffectiveState === 'function'
                    ? hub.store.getEffectiveState(sessionLookup.sessionId)
                    : state;
                return {
                    success: true,
                    state,
                    sessionId: sessionLookup.sessionId,
                    routing: effective.routing,
                    sessionSettings: typeof hub.store.getSessionSettings === 'function'
                        ? hub.store.getSessionSettings(sessionLookup.sessionId) ?? null
                        : null,
                };
            }
            const state = hub.store.setRouting(routingPatch);
            return { success: true, state };
        }
        catch (error) {
            const routeError = error;
            return {
                success: false,
                error: routeError.code ?? 'invalid_locked_target',
                ...(routeError.hint ? { hint: routeError.hint } : {}),
                ...(routeError.message ? { message: routeError.message } : {}),
            };
        }
    });
    handle('hub:advisor-control', async (payload) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const obj = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
        const action = typeof obj.action === 'string' ? obj.action.trim().toLowerCase() : '';
        try {
            if (action === 'write-edits') {
                const res = hub.advisorCoordinator.setAllowWriteEdits(obj.allowWriteEdits === true);
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
                return { success: true, ...res };
            }
            if (action === 'poll-once') {
                const sid = typeof obj.sessionId === 'string' && obj.sessionId.trim() ? obj.sessionId.trim() : undefined;
                const res = await hub.advisorCoordinator.pollOnce(sid ? { sessionId: sid } : {});
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
                return { success: true, ...res };
            }
            if (action === 'emergency-stop') {
                const reason = typeof obj.reason === 'string' && obj.reason.trim() ? obj.reason.trim() : undefined;
                const res = hub.advisorCoordinator.emergencyStop(reason);
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
                return { success: true, ...res };
            }
            if (action === 'enable') {
                const ws = typeof obj.workspacePath === 'string' && obj.workspacePath.trim() ? obj.workspacePath.trim() : undefined;
                const res = hub.advisorCoordinator.enable(ws ? { workspacePath: ws } : {});
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
                return { success: true, ...res };
            }
            if (action === 'confirm-directive') {
                const directiveId = typeof obj.directiveId === 'string' ? obj.directiveId.trim() : '';
                if (!directiveId)
                    return { success: false, error: 'missing_directive_id' };
                const res = await hub.advisorCoordinator.confirmDirective(directiveId);
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
                return { success: res.ok, ...res };
            }
            if (action === 'reject-directive') {
                const directiveId = typeof obj.directiveId === 'string' ? obj.directiveId.trim() : '';
                if (!directiveId)
                    return { success: false, error: 'missing_directive_id' };
                const res = await hub.advisorCoordinator.rejectDirective(directiveId);
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
                return { success: res.ok, ...res };
            }
            return { success: false, error: 'invalid_advisor_action' };
        }
        catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
    handle('hub:set-architecture', (payload) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const sessionLookup = extractIpcSessionId(payload, false);
        if (sessionLookup.provided && !sessionLookup.sessionId) {
            return {
                success: false,
                error: 'invalid_session_id',
                hint: 'Provide a valid sessionId (1-128 chars).',
            };
        }
        let mode;
        let restorePrevious;
        let customRule;
        let autoLevel;
        let strictRestrictions;
        let setRuleOnly = false;
        if (typeof payload === 'string') {
            mode = payload;
        }
        else if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
            const obj = payload;
            if (obj.mode !== undefined && obj.mode !== null) {
                if (typeof obj.mode !== 'string') {
                    return { success: false, error: 'invalid_architecture_mode', hint: 'mode must be a string.' };
                }
                mode = obj.mode;
            }
            if (obj.restorePrevious !== undefined) {
                if (typeof obj.restorePrevious !== 'boolean') {
                    return { success: false, error: 'invalid_restore_previous', hint: 'restorePrevious must be a boolean.' };
                }
                restorePrevious = obj.restorePrevious;
            }
            if (obj.customRule !== undefined) {
                if (obj.customRule === null || typeof obj.customRule !== 'object' || Array.isArray(obj.customRule)) {
                    return { success: false, error: 'invalid_custom_rule', hint: 'customRule must be an object.' };
                }
                customRule = obj.customRule;
            }
            if (obj.autoLevel !== undefined) {
                if (typeof obj.autoLevel !== 'string' || !sessionLookup.sessionId) {
                    return { success: false, error: 'invalid_auto_level', hint: 'autoLevel (light|project) needs a sessionId.' };
                }
                autoLevel = obj.autoLevel;
            }
            if (obj.strictRestrictions !== undefined) {
                if (typeof obj.strictRestrictions !== 'boolean') {
                    return {
                        success: false,
                        error: 'invalid_strict_restrictions',
                        hint: 'strictRestrictions must be a boolean.',
                    };
                }
                strictRestrictions = obj.strictRestrictions;
            }
            setRuleOnly = !mode && restorePrevious !== true && customRule !== undefined;
        }
        else {
            return {
                success: false,
                error: 'invalid_architecture_payload',
                hint: 'Provide { mode, restorePrevious?, customRule? }.',
            };
        }
        try {
            if (sessionLookup.sessionId &&
                typeof payload === 'object' &&
                payload !== null &&
                payload.clearSessionOverride === true &&
                typeof hub.store.clearSessionSettings === 'function') {
                const cleared = hub.store.clearSessionSettings(sessionLookup.sessionId);
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
                const state = hub.store.getState();
                return {
                    success: true,
                    cleared,
                    sessionId: sessionLookup.sessionId,
                    state,
                    architecture: state.architecture,
                    peerReview: state.peerReview,
                };
            }
            if (sessionLookup.sessionId) {
                const architecturePatch = {};
                if (mode !== undefined)
                    architecturePatch.mode = mode;
                if (restorePrevious !== undefined)
                    architecturePatch.restorePrevious = restorePrevious;
                if (customRule !== undefined)
                    architecturePatch.customRule = customRule;
                if (autoLevel !== undefined)
                    architecturePatch.autoLevel = autoLevel;
                if (strictRestrictions !== undefined)
                    architecturePatch.strictRestrictions = strictRestrictions;
                const state = hub.store.setSessionSettings(sessionLookup.sessionId, {
                    architecture: architecturePatch,
                });
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
                const effective = typeof hub.store.getEffectiveState === 'function'
                    ? hub.store.getEffectiveState(sessionLookup.sessionId)
                    : state;
                return {
                    success: true,
                    state,
                    sessionId: sessionLookup.sessionId,
                    architecture: effective.architecture,
                    peerReview: effective.peerReview,
                    sessionSettings: typeof hub.store.getSessionSettings === 'function'
                        ? hub.store.getSessionSettings(sessionLookup.sessionId) ?? null
                        : null,
                };
            }
            const state = setRuleOnly && customRule
                ? hub.store.setCustomArchitectureRule(customRule)
                : hub.store.setArchitectureMode(mode, {
                    ...(restorePrevious !== undefined ? { restorePrevious } : {}),
                    ...(customRule !== undefined ? { customRule } : {}),
                    ...(strictRestrictions !== undefined ? { strictRestrictions } : {}),
                });
            if (typeof hub.broadcastState === 'function')
                hub.broadcastState(true);
            return { success: true, state, architecture: state.architecture, peerReview: state.peerReview };
        }
        catch (error) {
            const routeError = error;
            return {
                success: false,
                error: routeError.code ?? 'invalid_architecture',
                ...(routeError.hint ? { hint: routeError.hint } : {}),
                ...(routeError.message ? { message: routeError.message } : {}),
            };
        }
    });
    handle('hub:set-peer-review', (patch) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            return {
                success: false,
                error: 'invalid_peer_review_policy',
                hint: 'Provide a peerReview patch object.',
            };
        }
        const obj = patch;
        const cleanPatch = {};
        for (const key of [
            'enabled',
            'maxRounds',
            'reviewerStrategy',
            'maxReviewCostUsd',
            'stopOnPassOrNoDiff',
            'onExhausted',
        ]) {
            if (obj[key] !== undefined)
                cleanPatch[key] = obj[key];
        }
        try {
            const state = hub.store.setPeerReviewPolicy(cleanPatch);
            if (typeof hub.broadcastState === 'function')
                hub.broadcastState(true);
            return { success: true, state, architecture: state.architecture, peerReview: state.peerReview };
        }
        catch (error) {
            const routeError = error;
            return {
                success: false,
                error: routeError.code ?? 'invalid_peer_review_policy',
                ...(routeError.hint ? { hint: routeError.hint } : {}),
                ...(routeError.message ? { message: routeError.message } : {}),
            };
        }
    });
    handle('hub:set-workbuddy', (patch) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const patchObj = patch && typeof patch === 'object' ? patch : {};
        const explicitSource = normalizeWbSourceId(patchObj.sourceId) ??
            normalizeWbSourceId(patchObj.providerId) ??
            normalizeWbSourceId(patchObj.source);
        let targetSource = explicitSource;
        if (!targetSource && patchObj.edition !== undefined) {
            targetSource =
                normalizeWbSourceId(patchObj.edition) ??
                    (normalizeWorkbuddyEdition(patchObj.edition) === 'intl' ? WB_SOURCE_INTL : WB_SOURCE_CN);
        }
        let state;
        if (targetSource) {
            const finalPatch = { ...patchObj };
            if (finalPatch.edition === undefined && explicitSource) {
                finalPatch.edition = wbEditionForSource(explicitSource);
            }
            state = hub.store.setWorkbuddyConfig(finalPatch, { sourceId: targetSource, setActive: true });
        }
        else {
            state = hub.store.setWorkbuddyConfig(patchObj);
        }
        try {
            if (typeof hub.broadcastState === 'function')
                hub.broadcastState(true);
        }
        catch {
            /* best-effort broadcast */
        }
        return {
            success: true,
            state,
            workbuddyActiveSource: normalizeWbSourceId(state?.workbuddyActiveSource) ?? targetSource ?? activeWbSource(hub),
        };
    });
    handle('hub:set-provider-setting', (providerId, patch) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const state = hub.store.setProviderSetting(providerId, patch);
        return { success: true, state };
    });
    handle('hub:set-pinned-slots', (slots) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const state = hub.store.setPinnedSlots(slots);
        return { success: true, state };
    });
    handle('hub:set-capsule-metric', (metric) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const state = hub.store.setCapsuleMetric(metric);
        return { success: true, state };
    });
    handle('hub:refresh-quota', async (input) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const req = input && typeof input === 'object' ? input : null;
        if (req && req.checkAllConnections === true) {
            const visible = hub.store.getVisibleProviders();
            const targetIds = Array.isArray(req.providerIds)
                ? new Set(req.providerIds.filter((x) => typeof x === 'string'))
                : null;
            const targets = targetIds ? visible.filter((p) => targetIds.has(p.id)) : visible;
            const probeOne = async (p) => {
                const label = p.label ||
                    (p.id === 'trae-cn' ? 'Trae CN' : p.id === 'trae-global' ? 'Trae Global' : p.id);
                try {
                    if (p.id === 'workbuddy-cn' || p.id === 'workbuddy-intl' || p.id === 'workbuddy') {
                        const sid = normalizeWbSourceId(p.id) ?? 'workbuddy-cn';
                        const wbAuth = hub.workbuddyAuth;
                        if (typeof wbAuth?.probe === 'function') {
                            const res = await wbAuth.probe(sid);
                            const ok = Boolean(res?.authenticated || res?.cliReady || res?.ok);
                            return {
                                providerId: p.id,
                                label,
                                ok,
                                reason: ok ? 'Connected' : String(res?.error || res?.message || 'WorkBuddy CLI not ready or not logged in'),
                            };
                        }
                        const ok = Boolean(p.configured);
                        return { providerId: p.id, label, ok, reason: ok ? 'Connected' : 'WorkBuddy CLI not configured' };
                    }
                    const qtFamily = (0, qoderTraeCli_1.qoderTraeFamilyOf)(p.id);
                    if (qtFamily) {
                        const bin = (0, qoderTraeCli_1.resolveQoderTraeCliBinary)(qtFamily);
                        if (!bin.available) {
                            return { providerId: p.id, label, ok: false, reason: `${qtFamily} CLI binary not found` };
                        }
                        const accounts = hub.providerAccounts?.listAccounts?.()?.filter((a) => a.providerId === p.id) ?? [];
                        const checkin = hub.providerCheckinScheduler?.getSnapshot?.()?.[p.id];
                        const hasAuth = accounts.length > 0 || Boolean(checkin?.quota) || Boolean(p.configured);
                        return {
                            providerId: p.id,
                            label,
                            ok: hasAuth,
                            reason: hasAuth ? `CLI ready (${bin.command})` : `CLI found (${bin.command}) but no local login/account detected`,
                        };
                    }
                    if (!p.configured && p.category !== 'local') {
                        return { providerId: p.id, label, ok: false, reason: 'Not configured / missing API key' };
                    }
                    if (p.source === 'custom_models') {
                        return { providerId: p.id, label, ok: Boolean(p.configured), reason: p.configured ? 'Configured' : 'Not configured' };
                    }
                    const disc = await (0, providerDiscovery_1.discoverProviderModelsForHub)({ store: hub.store, providerId: p.id }, {
                        ...(hub.providerDiscoveryDeps ?? {}),
                        ...(hub.providerAccounts ? { providerAccounts: hub.providerAccounts } : {}),
                    });
                    if (disc.ok) {
                        return { providerId: p.id, label, ok: true, reason: `Connected (${disc.models.length} models)` };
                    }
                    return {
                        providerId: p.id,
                        label,
                        ok: false,
                        reason: disc.error?.message || disc.warnings[0] || 'Endpoint probe failed',
                    };
                }
                catch (err) {
                    return {
                        providerId: p.id,
                        label,
                        ok: false,
                        reason: err instanceof Error ? err.message : String(err || 'Connection probe failed'),
                    };
                }
            };
            const results = await Promise.all(targets.map((p) => probeOne(p)));
            return { success: true, ok: true, results };
        }
        let snapshot;
        try {
            snapshot = await (0, deepseekMonitor_1.refreshDeepseekBalance)({ force: true });
        }
        catch {
            /* fall through to hub quota refreshAll */
        }
        await hub.quota.refreshAll();
        syncDeepseekBalanceToHub(hub, snapshot);
        return { success: true };
    });
    handle('hub:reload-config', () => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        hub.store.reloadConfigs();
        return { success: true };
    });
    handle('hub:abort-task', (taskId) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const status = hub.tasks.abortTask(taskId);
        return { success: Boolean(status), ...(status ? { status } : {}) };
    });
    handle('hub:get-task', (taskId) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const detail = hub.tasks.getTaskDetail(String(taskId ?? ''));
        if (!detail)
            return { success: false, code: 'task_not_found', error: 'task_not_found' };
        return { success: true, ...detail };
    });
    handle('hub:send-task-message', (taskId, message) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        return hub.tasks.sendTaskMessage(String(taskId ?? ''), String(message ?? ''));
    });
    // --- Hub channels (Contract v2 §5) ---
    handle('hub:get-analytics', (providerId, range) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const series = hub.analytics.query(providerId || 'all', range || 'week');
        return { success: true, series };
    });
    handle('hub:abort-activity', (activityId) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        return { success: true, ...hub.telemetry.abortActivity(activityId) };
    });
    handle('hub:recover-activity', (activityId) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        return { success: true, ...hub.telemetry.recoverActivity(activityId) };
    });
    handle('hub:set-active-subagent', (input) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const { providerId, modelId, thinkingLevel, lockRouting, sessionId } = input ?? {};
        if (!providerId)
            return { success: false, error: 'providerId is required', hint: 'Pass a provider id to switch active subagent.' };
        if (lockRouting === false) {
            try {
                if (sessionId) {
                    hub.store.setSessionSettings(sessionId, {
                        routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
                    });
                }
                else {
                    hub.store.setRouting({ allowAgentPickEngine: true, lockedTarget: 'auto' });
                }
            }
            catch (error) {
                const routeError = error;
                return {
                    success: false,
                    error: routeError.code ?? 'invalid_locked_target',
                    ...(routeError.hint ? { hint: routeError.hint } : {}),
                    ...(routeError.message ? { message: routeError.message } : {}),
                };
            }
        }
        else if (lockRouting === true) {
            const lockedTarget = modelId ? `${providerId}:${modelId}` : providerId;
            try {
                if (sessionId) {
                    hub.store.setSessionSettings(sessionId, {
                        routing: { lockedTarget, allowAgentPickEngine: false },
                    });
                }
                else {
                    hub.store.setRouting({
                        lockedTarget,
                        allowAgentPickEngine: false,
                    });
                }
            }
            catch (error) {
                const routeError = error;
                return {
                    success: false,
                    error: routeError.code ?? 'invalid_locked_target',
                    ...(routeError.hint ? { hint: routeError.hint } : {}),
                    ...(routeError.message ? { message: routeError.message } : {}),
                };
            }
        }
        hub.store.setProviderSetting(providerId, {
            ...(modelId ? { selectedModel: modelId } : {}),
            ...(thinkingLevel ? { thinkingLevel } : {}),
        });
        if (providerId === 'deepseek') {
            if (modelId)
                (0, deepseekMonitor_1.setSubagentModel)(modelId);
            if (thinkingLevel)
                (0, deepseekMonitor_1.setReasoningEffort)('subagent', thinkingLevel);
        }
        const state = hub.store.getState();
        return { success: true, state };
    });
    handle('hub:set-subagent-override', (subagentKey, policy) => {
        const hub = getHub();
        if (!hub)
            return { success: false, error: 'Hub runtime not initialized' };
        const state = hub.store.setSubagentOverride(subagentKey, policy);
        return { success: true, state };
    });
    handle('hub:ack-provider-alerts', (providerIds) => {
        const hub = getHub();
        if (!hub)
            return { success: false, error: 'Hub runtime not initialized' };
        const result = hub.store.acknowledgeProviderAlerts(Array.isArray(providerIds) ? providerIds : undefined);
        return { success: true, ...result, snapshot: hub.store.getPublicSnapshot() };
    });
    handle('hub:recheck-provider', (providerId) => {
        const hub = getHub();
        if (!hub)
            return { success: false, error: 'Hub runtime not initialized' };
        if (typeof providerId !== 'string' || !providerId.trim()) {
            return { success: false, error: 'providerId is required' };
        }
        const result = hub.store.recheckProviderAvailability(providerId.trim());
        return { success: true, ...result, snapshot: hub.store.getPublicSnapshot() };
    });
    // --- Hub channels (Contract UI v1 §1.4, UI v3 §1.3): online brand icons & provider controls ---
    const getNativeAppIconDataUrl = async () => {
        try {
            const getFileIcon = electron_1.app.getFileIcon;
            if (typeof getFileIcon !== 'function')
                return null;
            const icon = await getFileIcon.call(electron_1.app, process.execPath, { size: 'large' });
            const dataUrl = icon && typeof icon.toDataURL === 'function' ? icon.toDataURL() : '';
            return dataUrl && dataUrl.startsWith('data:') ? dataUrl : null;
        }
        catch {
            return null;
        }
    };
    const iconResolver = (0, iconResolver_1.createIconResolver)({
        getAppIcon: getNativeAppIconDataUrl,
    });
    handle('hub:get-icon', async (providerId, endpoint, theme) => {
        const dataUrl = await iconResolver.resolve(providerId, endpoint, theme);
        return { success: true, providerId, dataUrl };
    });
    handle('hub:set-provider-disabled', (providerId, disabled, sessionId) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const targetProviderId = normalizeWbSourceId(providerId) ?? providerId;
        const sid = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : undefined;
        const state = hub.store.setProviderDisabled(targetProviderId, Boolean(disabled), sid);
        if (typeof hub.broadcastState === 'function')
            hub.broadcastState(true);
        return { success: true, state: sid ? hub.store.getEffectiveState(sid) : state };
    });
    handle('hub:set-low-privacy', (payload) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const raw = payload && typeof payload === 'object' && !Array.isArray(payload)
            ? payload
            : {};
        const sidRaw = typeof raw.sessionId === 'string' && raw.sessionId.trim() ? raw.sessionId.trim() : undefined;
        try {
            if (Array.isArray(raw.providerIds)) {
                const state = hub.store.setLowPrivacyProviders(raw.providerIds);
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
                const effective = sidRaw && typeof hub.store.getEffectiveState === 'function'
                    ? hub.store.getEffectiveState(sidRaw)
                    : state;
                return {
                    ok: true,
                    success: true,
                    lowPrivacyProviders: Array.isArray(state.lowPrivacyProviders) ? state.lowPrivacyProviders : [],
                    state: effective,
                };
            }
            if (typeof raw.disabled === 'boolean') {
                if (!sidRaw) {
                    return {
                        ok: false,
                        success: false,
                        error: 'invalid_session_id',
                        message: 'A valid sessionId is required to toggle low-privacy protection per conversation.',
                    };
                }
                hub.store.setLowPrivacyDisabled(raw.disabled, sidRaw);
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
                const effective = hub.store.getEffectiveState(sidRaw);
                return {
                    ok: true,
                    success: true,
                    disabled: raw.disabled,
                    lowPrivacyDisabledForSession: effective.lowPrivacyDisabledForSession === true,
                    lowPrivacyProviders: Array.isArray(effective.lowPrivacyProviders)
                        ? effective.lowPrivacyProviders
                        : [],
                    state: effective,
                };
            }
            return {
                ok: false,
                success: false,
                error: 'invalid_low_privacy_payload',
                message: 'Provide providerIds[] to edit the low-privacy group, or disabled + sessionId to toggle.',
            };
        }
        catch (err) {
            const shaped = err && typeof err === 'object'
                ? err
                : null;
            return {
                ok: false,
                success: false,
                error: shaped && typeof shaped.code === 'string' ? shaped.code : 'low_privacy_update_failed',
                ...(shaped && typeof shaped.hint === 'string' ? { hint: shaped.hint } : {}),
                ...(shaped && typeof shaped.message === 'string' ? { message: shaped.message } : {}),
            };
        }
    });
    handle('hub:set-provider-priority', async (payload) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const raw = payload && typeof payload === 'object' ? payload : {};
        if (typeof raw.groupAction === 'string') {
            const action = raw.groupAction.trim().toLowerCase().replace(/-/g, '_');
            const scheduler = hub.groupScheduler;
            const failFromScheduler = (err) => {
                const shaped = err && typeof err === 'object'
                    ? err
                    : null;
                if (shaped && typeof shaped.code === 'string' && typeof shaped.status === 'number') {
                    const details = shaped.details && typeof shaped.details === 'object' && !Array.isArray(shaped.details)
                        ? shaped.details
                        : {};
                    return {
                        ...details,
                        ok: false,
                        success: false,
                        error: shaped.code,
                        code: shaped.code,
                        message: typeof shaped.message === 'string' ? shaped.message : shaped.code,
                        status: shaped.status,
                    };
                }
                return {
                    ok: false,
                    success: false,
                    error: err instanceof Error ? err.message : 'group_action_failed',
                };
            };
            if (action === 'list') {
                if (scheduler)
                    return { ok: true, success: true, groups: scheduler.listGroups() };
                const mgr = new providerGroups_1.ProviderGroupManager(hub.store.getProviderGroups());
                return { ok: true, success: true, groups: mgr.listGroups() };
            }
            if (action === 'upsert') {
                const input = {
                    id: typeof raw.id === 'string' ? raw.id : 'free-pool',
                    name: typeof raw.name === 'string' ? raw.name : 'Free Pool',
                    providerIds: Array.isArray(raw.providerIds) ? raw.providerIds.filter((v) => typeof v === 'string') : [],
                    enabled: raw.enabled !== false,
                    maxConcurrencyPerProvider: typeof raw.maxConcurrencyPerProvider === 'number' ? raw.maxConcurrencyPerProvider : 2,
                    autoBalance: raw.autoBalance !== false,
                };
                if (scheduler) {
                    const group = scheduler.upsertGroup(input);
                    return {
                        ok: true,
                        success: true,
                        group,
                        groups: scheduler.listGroups(),
                        state: hub.store.getEffectiveState(),
                    };
                }
                const mgr = new providerGroups_1.ProviderGroupManager(hub.store.getProviderGroups());
                const group = mgr.upsertGroup(input);
                const state = hub.store.setProviderGroups(mgr.toRecord());
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
                return { ok: true, success: true, group, groups: mgr.listGroups(), state };
            }
            if (action === 'delete') {
                const groupId = typeof raw.id === 'string' ? raw.id : '';
                if (scheduler) {
                    const deleted = scheduler.deleteGroup(groupId);
                    return {
                        ok: true,
                        success: true,
                        deleted,
                        groups: scheduler.listGroups(),
                        state: hub.store.getEffectiveState(),
                    };
                }
                const mgr = new providerGroups_1.ProviderGroupManager(hub.store.getProviderGroups());
                const deleted = mgr.deleteGroup(groupId);
                const state = hub.store.setProviderGroups(mgr.toRecord());
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
                return { ok: true, success: true, deleted, groups: mgr.listGroups(), state };
            }
            if (action === 'probe') {
                const persistedGroupId = typeof raw.id === 'string' ? raw.id : '';
                const adHocIds = Array.isArray(raw.providerIds)
                    ? raw.providerIds.filter((v) => typeof v === 'string' && v.trim().length > 0)
                    : [];
                let groupId = persistedGroupId;
                const visibleList = hub.store.getVisibleProviders();
                const visibleById = new Map(visibleList.map((p) => [p.id, p]));
                const probeFn = async (pid) => {
                    const p = visibleById.get(pid);
                    if (!p)
                        return { ok: false, error: 'Provider not found' };
                    const qtFamily = (0, qoderTraeCli_1.qoderTraeFamilyOf)(pid);
                    if (qtFamily) {
                        const bin = (0, qoderTraeCli_1.resolveQoderTraeCliBinary)(qtFamily);
                        return bin.available ? { ok: true } : { ok: false, error: `${qtFamily} CLI not found` };
                    }
                    if (!p.configured && p.category !== 'local') {
                        return { ok: false, error: 'Not configured' };
                    }
                    try {
                        const disc = await (0, providerDiscovery_1.discoverProviderModelsForHub)({ store: hub.store, providerId: pid }, {
                            ...(hub.providerDiscoveryDeps ?? {}),
                            ...(hub.providerAccounts ? { providerAccounts: hub.providerAccounts } : {}),
                        });
                        return disc.ok
                            ? { ok: true }
                            : { ok: false, error: disc.error?.message || 'Probe failed' };
                    }
                    catch (err) {
                        return { ok: false, error: err instanceof Error ? err.message : 'Probe failed' };
                    }
                };
                let status;
                let groups;
                if (adHocIds.length > 0) {
                    groupId = '__adhoc__';
                    status = await (0, providerGroups_1.probeAdHocGroup)(adHocIds, probeFn, hub.store.getState());
                    groups = scheduler ? scheduler.listGroups() : new providerGroups_1.ProviderGroupManager(hub.store.getProviderGroups()).listGroups();
                }
                else if (scheduler) {
                    status = await scheduler.probeGroup(groupId, probeFn, hub.store.getState());
                    groups = scheduler.listGroups();
                }
                else {
                    const mgr = new providerGroups_1.ProviderGroupManager(hub.store.getProviderGroups());
                    status = await mgr.probeGroup(groupId, probeFn, hub.store.getState());
                    groups = mgr.listGroups();
                }
                const results = (status?.members ?? []).map((m) => ({
                    providerId: m.providerId,
                    ok: m.status === 'ok',
                    status: m.status,
                    error: m.lastError,
                }));
                return { ok: true, success: true, groupId, status, results, groups };
            }
            if (action === 'sync_eligible') {
                if (!scheduler)
                    return { ok: false, success: false, error: 'group_scheduler_unavailable' };
                try {
                    const result = scheduler.syncEligibleToGroup(typeof raw.groupId === 'string' ? raw.groupId : undefined);
                    return { ok: true, success: true, ...result };
                }
                catch (err) {
                    return failFromScheduler(err);
                }
            }
            if (action === 'dispatch') {
                if (!scheduler)
                    return { ok: false, success: false, error: 'group_scheduler_unavailable' };
                const request = {
                    tasks: Array.isArray(raw.tasks) ? raw.tasks : [],
                    ...(typeof raw.groupId === 'string' && raw.groupId.trim() ? { groupId: raw.groupId.trim() } : {}),
                    ...(typeof raw.sessionId === 'string' && raw.sessionId.trim() ? { sessionId: raw.sessionId.trim() } : {}),
                    ...(typeof raw.taskKind === 'string' ? { taskKind: raw.taskKind } : {}),
                    ...(typeof raw.maxTasks === 'number' ? { maxTasks: raw.maxTasks } : {}),
                    ...(typeof raw.maxWallTimeMs === 'number' ? { maxWallTimeMs: raw.maxWallTimeMs } : {}),
                    ...(typeof raw.maxRetriesPerTask === 'number' ? { maxRetriesPerTask: raw.maxRetriesPerTask } : {}),
                    ...(typeof raw.precheck === 'boolean' ? { precheck: raw.precheck } : {}),
                };
                try {
                    const result = scheduler.startDispatch(request);
                    return { ok: true, success: true, ...result };
                }
                catch (err) {
                    return failFromScheduler(err);
                }
            }
            if (action === 'cancel_job') {
                if (!scheduler)
                    return { ok: false, success: false, error: 'group_scheduler_unavailable' };
                const jobId = typeof raw.jobId === 'string' ? raw.jobId.trim() : '';
                const cancelled = jobId ? scheduler.cancelJob(jobId) : false;
                if (!cancelled) {
                    return { ok: false, success: false, error: 'JOB_NOT_FOUND', code: 'JOB_NOT_FOUND' };
                }
                return { ok: true, success: true, cancelled: true, jobId };
            }
            return { ok: false, success: false, error: 'invalid_group_action' };
        }
        const patch = {};
        if (typeof raw.enabled === 'boolean')
            patch.enabled = raw.enabled;
        if (Array.isArray(raw.order))
            patch.order = raw.order.filter((v) => typeof v === 'string');
        const sid = typeof raw.sessionId === 'string' && raw.sessionId.trim() ? raw.sessionId.trim() : undefined;
        const state = hub.store.setProviderPriority(patch, sid);
        const effective = sid ? hub.store.getEffectiveState(sid) : state;
        if (typeof hub.broadcastState === 'function')
            hub.broadcastState(true);
        return { ok: true, success: true, providerPriority: effective.providerPriority, state: effective };
    });
    handle('hub:update-provider-config', async (providerIdOrPayload, patchArg) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        let providerId = typeof providerIdOrPayload === 'string' ? providerIdOrPayload : '';
        let patch = patchArg;
        if (!providerId && providerIdOrPayload && typeof providerIdOrPayload === 'object') {
            const obj = providerIdOrPayload;
            providerId =
                typeof obj.providerId === 'string'
                    ? obj.providerId
                    : typeof obj.id === 'string'
                        ? obj.id
                        : typeof obj.sourceId === 'string'
                            ? obj.sourceId
                            : typeof obj.source === 'string'
                                ? obj.source
                                : '';
            patch = {
                ...(obj.apiKey !== undefined ? { apiKey: obj.apiKey } : {}),
                ...(obj.apiKeys !== undefined ? { apiKeys: obj.apiKeys } : {}),
                ...(obj.addApiKey !== undefined ? { addApiKey: obj.addApiKey } : {}),
                ...(obj.removeApiKeyId !== undefined ? { removeApiKeyId: obj.removeApiKeyId } : {}),
                ...(obj.setApiKeyEnabled !== undefined ? { setApiKeyEnabled: obj.setApiKeyEnabled } : {}),
                ...(obj.renameApiKey !== undefined ? { renameApiKey: obj.renameApiKey } : {}),
                ...(obj.baseUrl !== undefined ? { baseUrl: obj.baseUrl } : {}),
                ...(obj.apiFormat !== undefined ? { apiFormat: obj.apiFormat } : {}),
                ...(obj.models !== undefined ? { models: obj.models } : {}),
                ...(obj.mergeMode !== undefined ? { mergeMode: obj.mergeMode } : {}),
                ...(obj.pricing !== undefined ? { pricing: obj.pricing } : {}),
                ...(obj.thinkingLevel !== undefined ? { thinkingLevel: obj.thinkingLevel } : {}),
                ...(obj.thinkingMapping !== undefined ? { thinkingMapping: obj.thinkingMapping } : {}),
                ...(obj.billing !== undefined ? { billing: obj.billing } : {}),
            };
        }
        if (!providerId)
            return { success: false, error: 'provider_id_required' };
        providerId = normalizeWbSourceId(providerId) ?? providerId;
        const snapshot = hub.store.updateProviderConfig(providerId, patch ?? {});
        let pricingRefresh;
        if (patch && patch.models !== undefined && hub.hubDir && typeof providerPricing_1.autoRefreshProviderPricingForHub === 'function') {
            try {
                const auto = await (0, providerPricing_1.autoRefreshProviderPricingForHub)({ store: hub.store, hubDir: hub.hubDir, providerId, trigger: 'models_update' }, {
                    ...(hub.pricingCatalog ? { pricingCatalog: hub.pricingCatalog } : {}),
                    ...(hub.providerPricingDeps ?? {}),
                    ...(hub.providerDiscoveryDeps?.requestFn ? { requestFn: hub.providerDiscoveryDeps.requestFn } : {}),
                    ...(hub.providerDiscoveryDeps?.dnsLookup ? { dnsLookup: hub.providerDiscoveryDeps.dnsLookup } : {}),
                });
                if (auto.attempted)
                    pricingRefresh = auto;
                if (auto.updatedModels > 0 && typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
            }
            catch {
                /* best-effort pricing refresh must not fail config update */
            }
        }
        return {
            success: true,
            snapshot: typeof hub.getPublicSnapshot === 'function' ? hub.getPublicSnapshot() : snapshot,
            ...(pricingRefresh ? { pricingRefresh } : {}),
        };
    });
    handle('hub:add-provider', (input) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        if (input && (input.autoOnboardFreeProviders === true || input.onboardFreeProviders === true)) {
            return (async () => {
                let onboarding;
                try {
                    onboarding = require('./hub/freeProviderOnboarding');
                }
                catch {
                    return { success: false, ok: false, error: 'free_onboarding_unavailable' };
                }
                const rawIds = input.providerIds !== undefined ? input.providerIds : input.providerId;
                let providerIds;
                if (rawIds !== undefined) {
                    const list = Array.isArray(rawIds)
                        ? rawIds
                        : typeof rawIds === 'string'
                            ? rawIds.split(',')
                            : [];
                    providerIds = list
                        .filter((value) => typeof value === 'string')
                        .map((value) => value.trim())
                        .filter(Boolean);
                    if (providerIds.length === 0) {
                        return { success: false, ok: false, error: 'invalid_provider_ids' };
                    }
                }
                const rawInput = input.input;
                if (rawInput !== undefined && typeof rawInput !== 'string' && !Array.isArray(rawInput)) {
                    return { success: false, ok: false, error: 'invalid_input' };
                }
                const group = typeof input.group === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(input.group.trim())
                    ? input.group.trim()
                    : undefined;
                let addToGroup;
                if (typeof input.addToGroup === 'boolean')
                    addToGroup = input.addToGroup;
                else if (typeof input.addToGroup === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(input.addToGroup.trim())) {
                    addToGroup = input.addToGroup.trim();
                }
                const bool = (key) => typeof input[key] === 'boolean' ? input[key] : undefined;
                const startAuth = bool('startAuth') ?? bool('startOAuth');
                const hubAny = hub;
                try {
                    const report = await onboarding.runFreeProviderAutoOnboard({
                        ...(providerIds ? { providerIds } : {}),
                        ...(rawInput !== undefined
                            ? { input: rawInput }
                            : {}),
                        ...(bool('dryRun') !== undefined ? { dryRun: bool('dryRun') } : {}),
                        ...(bool('verify') !== undefined ? { verify: bool('verify') } : {}),
                        ...(startAuth !== undefined ? { startAuth } : {}),
                        ...(bool('useEnv') !== undefined ? { useEnv: bool('useEnv') } : {}),
                        ...(bool('useExisting') !== undefined ? { useExisting: bool('useExisting') } : {}),
                        ...(bool('enable') !== undefined ? { enable: bool('enable') } : {}),
                        ...(bool('clearCooldowns') !== undefined ? { clearCooldowns: bool('clearCooldowns') } : {}),
                        ...(addToGroup !== undefined ? { addToGroup } : {}),
                        ...(group ? { group } : {}),
                    }, {
                        store: hub.store,
                        ...(hubAny.env ? { env: hubAny.env } : { env: process.env }),
                        providerDiscoveryDeps: {
                            ...(hub.providerDiscoveryDeps ?? {}),
                            ...(hubAny.providerAccounts ? { providerAccounts: hubAny.providerAccounts } : {}),
                        },
                        ...(hubAny.freeProviderAuth !== undefined ? { freeProviderAuth: hubAny.freeProviderAuth } : {}),
                        ...(typeof hub.broadcastState === 'function'
                            ? { broadcastState: () => hub.broadcastState(true) }
                            : {}),
                    });
                    const importedIds = report.items
                        .filter((item) => item.status === 'enrolled' || item.status === 'updated')
                        .map((item) => item.configProviderId || item.existingProviderId || item.providerId);
                    const updatedIds = report.items
                        .filter((item) => item.status === 'updated')
                        .map((item) => item.configProviderId || item.existingProviderId || item.providerId);
                    const failed = report.items
                        .filter((item) => item.status === 'failed')
                        .map((item) => ({
                        id: item.configProviderId || item.existingProviderId || item.providerId,
                        reason: item.errorMessage || item.errorCode || 'failed',
                    }));
                    const snapshot = typeof hub.getPublicSnapshot === 'function'
                        ? hub.getPublicSnapshot()
                        : hub.store.getPublicSnapshot();
                    return {
                        success: report.ok,
                        ok: report.ok,
                        report,
                        summary: report.summary,
                        importedIds,
                        updatedIds,
                        failed,
                        snapshot,
                    };
                }
                catch {
                    return { success: false, ok: false, error: 'free_onboard_failed' };
                }
            })();
        }
        if (input && input.batchFreeImport === true && Array.isArray(input.items)) {
            const existingIds = new Set(hub.store.getVisibleProviders().map((p) => p.id));
            const importedIds = [];
            const updatedIds = [];
            const failed = [];
            for (const rawItem of input.items) {
                const id = typeof rawItem?.id === 'string' ? rawItem.id.trim() : '';
                const apiKey = typeof rawItem?.apiKey === 'string' ? rawItem.apiKey.trim() : '';
                if (!id || !apiKey)
                    continue;
                try {
                    if (existingIds.has(id)) {
                        hub.store.updateProviderConfig(id, { apiKey });
                        updatedIds.push(id);
                    }
                    else {
                        const defaultModel = typeof rawItem.defaultModel === 'string' ? rawItem.defaultModel.trim() : '';
                        hub.store.addProvider({
                            id,
                            label: typeof rawItem.label === 'string' && rawItem.label.trim() ? rawItem.label.trim() : id,
                            kind: 'api',
                            baseUrl: typeof rawItem.baseUrl === 'string' ? rawItem.baseUrl.trim() : '',
                            apiFormat: typeof rawItem.apiFormat === 'string' ? rawItem.apiFormat.trim() : 'openai',
                            defaultModel,
                            models: defaultModel ? [{ id: defaultModel, context_window: 131072, is_free: true }] : [],
                            apiKey,
                        });
                        existingIds.add(id);
                        importedIds.push(id);
                    }
                }
                catch (err) {
                    failed.push({
                        id,
                        reason: err instanceof Error ? err.message : String(err || 'Import failed'),
                    });
                }
            }
            const allSuccessIds = [...importedIds, ...updatedIds];
            if (input.addToFreePool !== false && allSuccessIds.length > 0) {
                try {
                    const mgr = new providerGroups_1.ProviderGroupManager(hub.store.getProviderGroups());
                    const existingGroup = mgr.getGroup('free-pool');
                    const mergedIds = Array.from(new Set([...(existingGroup?.providerIds ?? []), ...allSuccessIds]));
                    mgr.upsertGroup({
                        id: 'free-pool',
                        name: existingGroup?.name || 'Free Pool',
                        providerIds: mergedIds,
                        enabled: true,
                        autoBalance: true,
                        maxConcurrencyPerProvider: existingGroup?.maxConcurrencyPerProvider ?? 2,
                    });
                    hub.store.setProviderGroups(mgr.toRecord());
                }
                catch {
                    /* best-effort group assignment */
                }
            }
            if (typeof hub.broadcastState === 'function')
                hub.broadcastState(true);
            const snapshot = typeof hub.getPublicSnapshot === 'function' ? hub.getPublicSnapshot() : hub.store.getPublicSnapshot();
            return { success: true, importedIds, updatedIds, failed, snapshot };
        }
        const snapshot = hub.store.addProvider(input);
        return { success: true, snapshot: typeof hub.getPublicSnapshot === 'function' ? hub.getPublicSnapshot() : snapshot };
    });
    handle('hub:swarm-action', async (action, payload) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const swarm = hub.swarm;
        if (!swarm)
            return { success: false, ok: false, error: 'Swarm service unavailable' };
        const act = typeof action === 'string' ? action.trim() : '';
        const data = payload && typeof payload === 'object' && !Array.isArray(payload)
            ? payload
            : {};
        const broadcast = () => {
            try {
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
            }
            catch {
                /* best-effort */
            }
        };
        const sid = typeof data.sessionId === 'string' && data.sessionId.trim() ? data.sessionId.trim() : 'default';
        if (act === 'set-enabled') {
            const enabled = data.enabled === true;
            hub.store.setSessionSwarmSettings(sid, { enabled });
            broadcast();
            return {
                success: true,
                ok: true,
                capabilities: swarm.getCapabilities(sid),
                snapshot: typeof hub.getPublicSnapshot === 'function' ? hub.getPublicSnapshot() : undefined,
            };
        }
        if (act === 'set-policy') {
            const patch = {};
            if (typeof data.exclusiveWrite === 'boolean')
                patch.exclusiveWrite = data.exclusiveWrite;
            if (typeof data.allowWorkerSpawn === 'boolean')
                patch.allowWorkerSpawn = data.allowWorkerSpawn;
            hub.store.setSessionSwarmSettings(sid, patch);
            broadcast();
            return {
                success: true,
                ok: true,
                capabilities: swarm.getCapabilities(sid),
                snapshot: typeof hub.getPublicSnapshot === 'function' ? hub.getPublicSnapshot() : undefined,
            };
        }
        if (act === 'stop-run') {
            const runId = typeof data.runId === 'string' ? data.runId.trim() : '';
            if (!runId)
                return { success: false, ok: false, error: 'runId is required' };
            const run = swarm.stopRun(runId, typeof data.reason === 'string' ? data.reason : 'hud_stopped');
            broadcast();
            return {
                success: true,
                ok: true,
                run,
                snapshot: typeof hub.getPublicSnapshot === 'function' ? hub.getPublicSnapshot() : undefined,
            };
        }
        if (act === 'status') {
            return {
                success: true,
                ok: true,
                capabilities: swarm.getCapabilities(sid),
                swarm: swarm.getPublicSnapshot(typeof data.sessionId === 'string' ? sid : undefined),
            };
        }
        return { success: false, ok: false, error: `Unknown swarm action: ${act}` };
    });
    handle('hub:trae-worker-action', async (action, payload) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const worker = hub
            .traeWorker;
        if (!worker)
            return { success: false, ok: false, error: 'TRAE worker unavailable' };
        const act = typeof action === 'string' ? action.trim() : '';
        const data = payload && typeof payload === 'object' && !Array.isArray(payload)
            ? payload
            : {};
        const broadcast = () => {
            try {
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
            }
            catch {
                /* best-effort */
            }
        };
        if (act === 'status' || act === 'get') {
            return {
                success: true,
                ok: true,
                status: worker.getPublicStatus(),
                config: worker.getConfigPublic(),
            };
        }
        if (act === 'config' || act === 'update') {
            const raw = data.config && typeof data.config === 'object' && !Array.isArray(data.config)
                ? data.config
                : data;
            const patch = {};
            if (typeof raw.exePath === 'string')
                patch.exePath = raw.exePath;
            if (raw.cdpPort !== undefined)
                patch.cdpPort = Number(raw.cdpPort);
            if (raw.mcpPort !== undefined)
                patch.mcpPort = Number(raw.mcpPort);
            if (typeof raw.selectorsPath === 'string')
                patch.selectorsPath = raw.selectorsPath;
            if (raw.lightweightMode !== undefined)
                patch.lightweightMode = raw.lightweightMode;
            if (typeof raw.userDataDir === 'string')
                patch.userDataDir = raw.userDataDir;
            if (typeof raw.extensionsDir === 'string')
                patch.extensionsDir = raw.extensionsDir;
            if (typeof raw.lifecycleMode === 'string')
                patch.lifecycleMode = raw.lifecycleMode;
            if (raw.idleTtlMs !== undefined)
                patch.idleTtlMs = Number(raw.idleTtlMs);
            if (raw.offscreenWindow !== undefined)
                patch.offscreenWindow = raw.offscreenWindow;
            if (raw.slimProfile !== undefined)
                patch.slimProfile = raw.slimProfile;
            if (typeof raw.profileSeedDir === 'string')
                patch.profileSeedDir = raw.profileSeedDir;
            const status = await worker.updateConfig(patch);
            broadcast();
            return { success: true, ok: true, status, config: worker.getConfigPublic() };
        }
        if (act === 'selectors' || act === 'save-selectors') {
            const content = typeof payload === 'string'
                ? payload
                : data.content !== undefined
                    ? data.content
                    : data.json !== undefined
                        ? data.json
                        : data;
            const result = worker.saveSelectors(content);
            broadcast();
            return { success: true, ok: true, ...result };
        }
        if (act === 'rotate-token') {
            const status = worker.rotateToken();
            broadcast();
            return { success: true, ok: true, status, config: worker.getConfigPublic() };
        }
        if (act === 'clear-cooldown') {
            worker.clearCooldown();
            for (const provider of hub.store.getVisibleProviders()) {
                if (provider.driver === 'ide')
                    hub.store.clearCooldownsForProvider(provider.id);
            }
            broadcast();
            return { success: true, ok: true, status: worker.getPublicStatus() };
        }
        if (act === 'launch') {
            const launch = worker.launchTrae();
            broadcast();
            return { success: true, ok: true, ...launch, status: worker.getPublicStatus() };
        }
        if (act === 'self-check') {
            const result = await worker.selfCheck();
            return { success: true, ok: true, result, status: worker.getPublicStatus() };
        }
        if (act === 'mcp-config') {
            // Explicit copy action: only this authenticated response carries the
            // local MCP config with token; snapshots/broadcasts stay masked.
            return {
                success: true,
                ok: true,
                json: worker.getMcpConfigJson(),
                mcpConfig: worker.getMcpConfigTemplate(),
            };
        }
        return { success: false, ok: false, error: `Unknown TRAE worker action: ${act || '(empty)'}` };
    });
    handle('hub:delete-provider', (input) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const raw = typeof input === 'string'
            ? { providerId: input }
            : input && typeof input === 'object'
                ? input
                : {};
        const rawId = raw.providerId ?? raw.id ?? raw.sourceId ?? raw.source;
        const providerId = typeof rawId === 'string' ? rawId : '';
        const force = raw.force === true;
        const source = raw.source === 'builtin' || raw.source === 'custom_config' || raw.source === 'custom_models'
            ? raw.source
            : undefined;
        if (!providerId)
            return { success: false, error: 'provider_id_required' };
        const result = (0, providerDelete_1.deleteProviderForHub)({
            store: hub.store,
            ...(hub.tasks ? { tasks: hub.tasks } : {}),
            providerId,
            force,
            ...(source ? { source } : {}),
        });
        if (typeof hub.broadcastState === 'function')
            hub.broadcastState(true);
        return { success: true, ...result };
    });
    handle('hub:discover-provider-models', async (input) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const runAutoPricing = async (providerId) => {
            if (typeof providerPricing_1.autoRefreshProviderPricingForHub !== 'function' || !hub.hubDir)
                return undefined;
            try {
                return await (0, providerPricing_1.autoRefreshProviderPricingForHub)({ store: hub.store, hubDir: hub.hubDir, providerId, trigger: 'discovery' }, {
                    ...(hub.pricingCatalog ? { pricingCatalog: hub.pricingCatalog } : {}),
                    ...(hub.providerPricingDeps ?? {}),
                    ...(hub.providerDiscoveryDeps?.requestFn ? { requestFn: hub.providerDiscoveryDeps.requestFn } : {}),
                    ...(hub.providerDiscoveryDeps?.dnsLookup ? { dnsLookup: hub.providerDiscoveryDeps.dnsLookup } : {}),
                });
            }
            catch {
                return undefined;
            }
        };
        const raw = typeof input === 'string'
            ? { providerId: input }
            : input && typeof input === 'object'
                ? input
                : {};
        const rawId = raw.providerId ?? raw.id ?? raw.sourceId ?? raw.source;
        const providerId = typeof rawId === 'string' ? rawId : '';
        const result = await (0, providerDiscovery_1.discoverProviderModelsForHub)({
            store: hub.store,
            ...(providerId ? { providerId } : {}),
            ...(typeof raw.baseUrl === 'string' ? { baseUrl: raw.baseUrl } : {}),
            ...(typeof raw.apiFormat === 'string' ? { apiFormat: raw.apiFormat } : {}),
            ...(typeof raw.apiKey === 'string' ? { apiKey: raw.apiKey } : {}),
            ...(raw.kind === 'api' || raw.kind === 'local' ? { kind: raw.kind } : {}),
            ...(typeof raw.allowLan === 'boolean' ? { allowLan: raw.allowLan } : {}),
            ...(typeof raw.providerHint === 'string' ? { providerHint: raw.providerHint } : {}),
        }, { ...(hub.providerDiscoveryDeps ?? {}), ...(hub.providerAccounts ? { providerAccounts: hub.providerAccounts } : {}) });
        const autoPricing = providerId && result.ok ? await runAutoPricing(providerId) : undefined;
        if (autoPricing && autoPricing.updatedModels > 0 && typeof hub.broadcastState === 'function')
            hub.broadcastState(true);
        return { success: result.ok, ...result, ...(autoPricing?.attempted ? { pricingRefresh: autoPricing } : {}) };
    });
    handle('hub:test-provider-connection', async (input) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const raw = typeof input === 'string'
            ? { providerId: input }
            : input && typeof input === 'object'
                ? input
                : {};
        const rawId = raw.providerId ?? raw.id ?? raw.sourceId ?? raw.source;
        const providerId = typeof rawId === 'string' ? rawId.trim() : '';
        if (!providerId)
            return { success: false, ok: false, error: 'provider_id_required' };
        const result = await (0, providerConnectionTest_1.testProviderConnectionForHub)({
            store: hub.store,
            providerId,
            ...(typeof raw.baseUrl === 'string' && raw.baseUrl.trim() ? { baseUrl: raw.baseUrl.trim() } : {}),
            ...(typeof raw.apiKey === 'string' && raw.apiKey.trim() ? { apiKey: raw.apiKey.trim() } : {}),
            ...(typeof raw.modelId === 'string' && raw.modelId.trim() ? { modelId: raw.modelId.trim() } : {}),
            ...(typeof raw.keySlotId === 'string' && raw.keySlotId.trim() ? { keySlotId: raw.keySlotId.trim() } : {}),
        }, {
            ...(hub.workbuddyAuth ? { workbuddyAuth: hub.workbuddyAuth } : {}),
            ...(hub.providerCheckinScheduler ? { providerCheckinScheduler: hub.providerCheckinScheduler } : {}),
            ...(hub.providerAccounts ? { providerAccounts: hub.providerAccounts } : {}),
            ...(hub.traeWorker ? { traeWorker: hub.traeWorker } : {}),
        });
        return { success: result.ok, ...result };
    });
    handle('hub:agy-official-action', async (input) => {
        const raw = input && typeof input === 'object' ? input : {};
        const action = typeof raw.action === 'string' ? raw.action.trim() : '';
        if (action === 'toggle') {
            agyOfficialCoordinator_1.sharedAgyOfficialCoordinator.setEnabled(Boolean(raw.enabled));
        }
        else if (action === 'refresh') {
            await agyOfficialCatalog_1.sharedAgyOfficialCatalog.refresh({ force: true });
        }
        else if (action === 'select-model') {
            const slug = typeof raw.modelSlug === 'string' ? raw.modelSlug.trim() : '';
            agyOfficialCoordinator_1.sharedAgyOfficialCoordinator.updateSettings(slug ? { selectionMode: 'pinned', pinnedModelSlug: slug } : { selectionMode: 'auto_highest', pinnedModelSlug: undefined });
        }
        else if (action === 'revoke') {
            agyOfficialCoordinator_1.sharedAgyOfficialCoordinator.revokeActiveGrantAndStop({ emergencyStop: false });
        }
        else if (action === 'emergency-stop') {
            agyOfficialCoordinator_1.sharedAgyOfficialCoordinator.revokeActiveGrantAndStop({ emergencyStop: true });
        }
        else if (action === 'clear-emergency-stop') {
            agyOfficialCoordinator_1.sharedAgyOfficialCoordinator.clearEmergencyStop();
        }
        else {
            return { success: false, ok: false, error: 'unknown_agy_official_action' };
        }
        const hub = getHub();
        if (hub && typeof hub.broadcastState === 'function')
            hub.broadcastState(true);
        return { success: true, ok: true, status: agyOfficialCoordinator_1.sharedAgyOfficialCoordinator.getStatusSnapshot() };
    });
    handle('hub:refresh-provider-pricing', async (input) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const raw = typeof input === 'string'
            ? { providerId: input }
            : input && typeof input === 'object'
                ? input
                : {};
        const rawId = raw.providerId ?? raw.id ?? raw.sourceId ?? raw.source;
        const providerId = typeof rawId === 'string' ? rawId : '';
        const force = raw.force !== false;
        const result = await (0, providerPricing_1.refreshProviderPricingForHub)({ store: hub.store, hubDir: hub.hubDir, providerId, force }, {
            ...(hub.pricingCatalog ? { pricingCatalog: hub.pricingCatalog } : {}),
            ...(hub.providerDiscoveryDeps ?? {}),
        });
        if (result.updatedModels > 0 && typeof hub.broadcastState === 'function')
            hub.broadcastState(true);
        return { success: result.ok, ...result };
    });
    handle('hub:open-provider-login', async (providerIdOrPayload, optionsOrEdition) => {
        const payloadObj = providerIdOrPayload && typeof providerIdOrPayload === 'object'
            ? providerIdOrPayload
            : undefined;
        const rawProviderId = typeof providerIdOrPayload === 'string'
            ? providerIdOrPayload
            : typeof payloadObj?.providerId === 'string'
                ? payloadObj.providerId
                : typeof payloadObj?.id === 'string'
                    ? payloadObj.id
                    : typeof payloadObj?.sourceId === 'string'
                        ? payloadObj.sourceId
                        : typeof payloadObj?.source === 'string'
                            ? payloadObj.source
                            : '';
        const id = rawProviderId.trim().toLowerCase();
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const loginNewAccount = payloadObj?.loginNewAccount === true;
        const accountLabel = typeof payloadObj?.accountLabel === 'string' && payloadObj.accountLabel.trim()
            ? payloadObj.accountLabel.trim()
            : undefined;
        const requestedAccountKeyRaw = payloadObj?.requestedAccountKey ?? payloadObj?.accountKey;
        const requestedAccountKey = typeof requestedAccountKeyRaw === 'string' && requestedAccountKeyRaw.trim()
            ? requestedAccountKeyRaw.trim()
            : undefined;
        const requestedAccountIdRaw = payloadObj?.requestedAccountId ?? payloadObj?.accountId;
        const requestedAccountId = typeof requestedAccountIdRaw === 'string' && requestedAccountIdRaw.trim()
            ? requestedAccountIdRaw.trim()
            : undefined;
        const broadcastLoginAccountChange = () => {
            try {
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
            }
            catch {
                /* state broadcast is best-effort */
            }
        };
        const resolveCliLoginAccount = (hubRef, cliProviderId) => {
            const accounts = hubRef?.providerAccounts;
            if (!accounts)
                return { account: undefined, env: undefined };
            const envFor = (account) => {
                if (!account || typeof accounts.resolveAccountCliEnv !== 'function')
                    return undefined;
                try {
                    return accounts.resolveAccountCliEnv(cliProviderId, account.accountKey);
                }
                catch {
                    return undefined;
                }
            };
            try {
                if (loginNewAccount && typeof accounts.createIsolatedAccount === 'function') {
                    const created = accounts.createIsolatedAccount({
                        providerId: cliProviderId,
                        ...(accountLabel ? { label: accountLabel } : {}),
                        activate: true,
                    });
                    if (created) {
                        broadcastLoginAccountChange();
                        return { account: created, env: envFor(created) };
                    }
                }
                if (requestedAccountKey && typeof accounts.getAccount === 'function') {
                    const account = accounts.getAccount(requestedAccountKey);
                    if (account)
                        return { account, env: envFor(account) };
                }
                if (requestedAccountId && typeof accounts.listAccounts === 'function') {
                    const account = accounts
                        .listAccounts()
                        .find((a) => a.providerId === cliProviderId && a.accountId === requestedAccountId);
                    if (account)
                        return { account, env: envFor(account) };
                }
                if (typeof accounts.getActiveAccount === 'function') {
                    const active = accounts.getActiveAccount(cliProviderId);
                    if (active && active.accountId !== 'default') {
                        return { account: active, env: envFor(active) };
                    }
                }
            }
            catch {
                /* account resolution must not break login flows */
            }
            return { account: undefined, env: undefined };
        };
        if (payloadObj && payloadObj.mode === 'free_auth') {
            const p = payloadObj;
            const auth = hub.freeProviderAuth;
            if (!auth)
                return { ok: false, mode: 'free_auth', error: 'free_auth_unavailable' };
            const action = typeof p.action === 'string' ? p.action.trim().toLowerCase() : 'start';
            const broadcastFreeAuthChange = () => {
                try {
                    if (typeof hub.broadcastState === 'function')
                        hub.broadcastState(true);
                }
                catch {
                    /* state broadcast is best-effort */
                }
            };
            if (action === 'start') {
                const res = await auth.start(id || rawProviderId);
                if (res.ok && typeof res.openUrl === 'string') {
                    if (!res.openUrl.startsWith('https://')) {
                        return {
                            ok: false,
                            mode: 'free_auth',
                            action: 'start',
                            error: 'open_external_failed',
                            session: res.session ?? null,
                        };
                    }
                    try {
                        await electron_1.shell.openExternal(res.openUrl);
                    }
                    catch {
                        return {
                            ok: false,
                            mode: 'free_auth',
                            action: 'start',
                            error: 'open_external_failed',
                            session: res.session ?? null,
                        };
                    }
                }
                broadcastFreeAuthChange();
                return {
                    ok: res.ok,
                    mode: 'free_auth',
                    action: 'start',
                    ...(res.errorCode ? { error: res.errorCode } : {}),
                    session: res.session ?? null,
                };
            }
            if (action === 'reopen') {
                const url = auth.getOpenUrl(typeof p.sessionId === 'string' ? p.sessionId : undefined);
                if (typeof url !== 'string' || !url.startsWith('https://')) {
                    return { ok: false, mode: 'free_auth', action: 'reopen', error: 'no_login_url' };
                }
                try {
                    await electron_1.shell.openExternal(url);
                }
                catch {
                    return { ok: false, mode: 'free_auth', action: 'reopen', error: 'open_external_failed' };
                }
                return { ok: true, mode: 'free_auth', action: 'reopen' };
            }
            if (action === 'submit') {
                const res = await auth.submitManual(typeof p.sessionId === 'string' ? p.sessionId : '', { apiKey: p.apiKey, accountId: p.accountId });
                broadcastFreeAuthChange();
                return {
                    ok: res.ok,
                    mode: 'free_auth',
                    action: 'submit',
                    ...(res.errorCode ? { error: res.errorCode } : {}),
                    session: res.session ?? null,
                };
            }
            if (action === 'cancel') {
                const res = auth.cancel(typeof p.sessionId === 'string' ? p.sessionId : undefined);
                broadcastFreeAuthChange();
                return {
                    ok: res.ok,
                    mode: 'free_auth',
                    action: 'cancel',
                    ...(res.errorCode ? { error: res.errorCode } : {}),
                    session: res.session ?? null,
                };
            }
            return { ok: false, mode: 'free_auth', action, error: 'invalid_action' };
        }
        const requestedEdition = payloadObj?.edition !== undefined
            ? payloadObj.edition
            : typeof optionsOrEdition === 'string'
                ? optionsOrEdition
                : optionsOrEdition && typeof optionsOrEdition === 'object'
                    ? optionsOrEdition.edition
                    : undefined;
        let stateEdition;
        try {
            stateEdition =
                hub?.store?.getState?.()?.workbuddy?.edition ??
                    hub?.store?.getPublicSnapshot?.()?.state?.workbuddy?.edition ??
                    hub?.getState?.()?.workbuddy?.edition ??
                    hub?.getPublicSnapshot?.()?.state?.workbuddy?.edition;
        }
        catch {
            stateEdition = undefined;
        }
        const edition = normalizeWorkbuddyEdition(requestedEdition ?? stateEdition ?? 'cn');
        const explicitSource = normalizeWbSourceId(payloadObj?.sourceId) ?? normalizeWbSourceId(payloadObj?.source);
        const rawCanonical = normalizeWbSourceId(rawProviderId);
        const virtualSourceId = explicitSource ?? (rawCanonical && id !== 'workbuddy' ? rawCanonical : null);
        if (virtualSourceId) {
            const sourceId = virtualSourceId;
            const sourceEdition = wbEditionForSource(sourceId);
            const hubDir = typeof hub?.hubDir === 'string' && hub.hubDir ? hub.hubDir : undefined;
            const profileDir = wbProfileDirFor(hub, sourceId);
            if (typeof hub?.store?.setWorkbuddyConfig === 'function') {
                try {
                    hub.store.setWorkbuddyConfig({ edition: sourceEdition }, sourceId);
                }
                catch {
                    /* best-effort source edition persist */
                }
            }
            const emitSourceFlash = (flashPayload) => {
                if (!hub)
                    return;
                const flashEvent = {
                    kind: flashPayload.kind,
                    provider: 'workbuddy',
                    providerId: sourceId,
                    sourceId,
                    edition: sourceEdition,
                    status: flashPayload.status,
                    text: flashPayload.message,
                    message: flashPayload.message,
                };
                try {
                    if (typeof hub.store?.emitFlash === 'function') {
                        hub.store.emitFlash(flashEvent);
                    }
                    else if (typeof hub.emitFlash === 'function') {
                        hub.emitFlash(flashEvent);
                    }
                }
                catch {
                    /* flash broadcast errors must not break silent login */
                }
            };
            const refreshAfterSourceLogin = () => {
                if (!hub)
                    return;
                try {
                    const driver = wbDriverFor(hub, sourceId);
                    if (typeof driver?.resetCredentialHealth === 'function') {
                        try {
                            const recheck = typeof cliSubagent_1.resolveCliBinary === 'function' ? (0, cliSubagent_1.resolveCliBinary)() : undefined;
                            if (recheck) {
                                if (recheck.version) {
                                    driver.resetCredentialHealth(Boolean(recheck.available), recheck.version);
                                }
                                else {
                                    driver.resetCredentialHealth(Boolean(recheck.available));
                                }
                            }
                        }
                        catch {
                            /* best-effort CLI recheck for this source only */
                        }
                    }
                    const nextAuth = (0, workbuddyProfiles_1.reconcileWorkbuddyAuthForProfile)(profileDir ?? '');
                    if (typeof hub.store?.setWorkbuddyConfig === 'function') {
                        hub.store.setWorkbuddyConfig({ edition: sourceEdition, auth: nextAuth }, sourceId);
                    }
                    if (typeof hub.broadcastState === 'function')
                        hub.broadcastState(true);
                    emitSourceFlash((0, workbuddyProfiles_1.isWorkbuddyAuthLoggedIn)(nextAuth.state)
                        ? {
                            kind: 'login_success',
                            status: 'success',
                            message: '✓ WorkBuddy signed in',
                        }
                        : {
                            kind: 'login_status',
                            status: 'error',
                            message: 'Sign-in incomplete: no valid local credentials detected',
                        });
                }
                catch {
                    /* CLI/health re-probe must not break silent login */
                }
            };
            const wbAuthService = hub?.workbuddyAuth;
            if (wbAuthService && typeof wbAuthService.login === 'function') {
                const forceReauth = payloadObj?.forceReauth === true ||
                    Boolean(optionsOrEdition &&
                        typeof optionsOrEdition === 'object' &&
                        optionsOrEdition.forceReauth === true);
                const resolved = resolveCliLoginAccount(hub, sourceId);
                const loginProfileDir = resolved.env?.profileDir || profileDir;
                const loginForceReauth = loginNewAccount || forceReauth;
                emitSourceFlash({
                    kind: 'login_status',
                    status: 'pending',
                    message: 'Verifying WorkBuddy sign-in…',
                });
                let result;
                try {
                    result = await wbAuthService.login(sourceId, {
                        forceReauth: loginForceReauth,
                        ...(resolved.account?.accountId ? { accountId: resolved.account.accountId } : {}),
                        ...(loginProfileDir ? { profileDir: loginProfileDir } : {}),
                        openExternal: (u) => electron_1.shell.openExternal(u),
                    });
                }
                catch (error) {
                    const message = error instanceof Error ? error.message : 'login_failed';
                    emitSourceFlash({ kind: 'login_status', status: 'error', message });
                    return { ok: false, mode: 'failed', edition: sourceEdition, sourceId, error: message };
                }
                let auth;
                try {
                    auth = wbAuthService.getAuth?.(sourceId) ?? result?.auth;
                }
                catch {
                    auth = result?.auth;
                }
                if (typeof hub?.broadcastState === 'function')
                    hub.broadcastState(true);
                if (result?.ok === false) {
                    emitSourceFlash({
                        kind: 'login_status',
                        status: 'error',
                        message: result?.error || result?.message || 'WorkBuddy sign-in failed or was cancelled',
                    });
                }
                else {
                    emitSourceFlash({
                        kind: 'login_success',
                        status: 'success',
                        message: '✓ WorkBuddy signed in',
                    });
                }
                return {
                    ok: result?.ok !== false,
                    mode: result?.mode ?? 'failed',
                    edition: sourceEdition,
                    sourceId,
                    ...(loginProfileDir ? { profileDir: loginProfileDir } : {}),
                    ...(resolved.account ? { account: resolved.account } : {}),
                    ...(result?.loggedIn !== undefined ? { loggedIn: result.loggedIn } : {}),
                    ...(result?.alreadyLoggedIn !== undefined
                        ? { alreadyLoggedIn: result.alreadyLoggedIn }
                        : {}),
                    ...(result?.deduped !== undefined ? { deduped: result.deduped } : {}),
                    ...(result?.stagingCleaned !== undefined
                        ? { stagingCleaned: result.stagingCleaned }
                        : {}),
                    ...(result?.models !== undefined ? { models: result.models } : {}),
                    ...(result?.message ? { message: result.message } : {}),
                    ...(result?.error ? { error: result.error } : {}),
                    ...(auth !== undefined ? { auth } : {}),
                };
            }
            if (typeof cliSubagent_1.launchWorkbuddySilentLogin === 'function') {
                const resolved = resolveCliLoginAccount(hub, sourceId);
                const loginProfileDir = resolved.env?.profileDir || profileDir;
                const loginForceReauth = loginNewAccount ||
                    Boolean(payloadObj?.forceReauth);
                const silentLoginOpts = {
                    resolveBinary: cliSubagent_1.resolveCliBinary,
                    spawnImpl: node_child_process_1.spawn,
                    openExternal: (u) => electron_1.shell.openExternal(u),
                    sourceId,
                    ...(hubDir ? { hubDir } : {}),
                    ...(loginProfileDir ? { profileDir: loginProfileDir } : {}),
                    ...(resolved.account?.accountId ? { accountId: resolved.account.accountId } : {}),
                    ...(loginForceReauth ? { forceReauth: true } : {}),
                    onStatus: (info) => {
                        if (info.status === 'pending' || info.status === 'error') {
                            emitSourceFlash({
                                kind: 'login_status',
                                status: info.status,
                                message: info.message ||
                                    (info.status === 'pending' ? 'Redirecting to web sign-in…' : 'WorkBuddy sign-in failed or was cancelled'),
                            });
                        }
                    },
                    onComplete: (info) => {
                        if (info.loggedIn !== false) {
                            refreshAfterSourceLogin();
                        }
                    },
                };
                const result = (0, cliSubagent_1.launchWorkbuddySilentLogin)(sourceEdition, silentLoginOpts);
                return {
                    ok: result.ok,
                    mode: result.mode,
                    edition: sourceEdition,
                    sourceId,
                    ...(loginProfileDir ? { profileDir: loginProfileDir } : {}),
                    ...(resolved.account ? { account: resolved.account } : {}),
                    ...(result.loggedIn !== undefined ? { loggedIn: result.loggedIn } : {}),
                    ...(result.command ? { command: result.command } : {}),
                    ...(result.script ? { script: result.script } : {}),
                    ...(result.url ? { url: result.url } : {}),
                    ...(result.message ? { message: result.message } : {}),
                    ...(result.deduped ? { deduped: true } : {}),
                    ...(result.alreadyLoggedIn ? { alreadyLoggedIn: true } : {}),
                };
            }
            const virtualUrl = (0, iconResolver_1.getProviderLoginUrl)(sourceId, sourceEdition);
            if (!virtualUrl || !virtualUrl.startsWith('https://')) {
                return { ok: false, error: 'no_login_url' };
            }
            await electron_1.shell.openExternal(virtualUrl);
            return {
                ok: true,
                mode: 'browser_fallback',
                edition: sourceEdition,
                sourceId,
                ...(profileDir ? { profileDir } : {}),
                url: virtualUrl,
            };
        }
        if (id === 'workbuddy') {
            if (typeof hub?.store?.setWorkbuddyConfig === 'function') {
                try {
                    hub.store.setWorkbuddyConfig({ edition });
                }
                catch {
                    /* best-effort edition persist */
                }
            }
            const emitWorkbuddyFlash = (payload) => {
                if (!hub)
                    return;
                const flashEvent = {
                    kind: payload.kind,
                    provider: 'workbuddy',
                    providerId: 'workbuddy',
                    edition: payload.edition,
                    status: payload.status,
                    text: payload.message,
                    message: payload.message,
                };
                try {
                    if (typeof hub.store?.emitFlash === 'function') {
                        hub.store.emitFlash(flashEvent);
                    }
                    else if (typeof hub.emitFlash === 'function') {
                        hub.emitFlash(flashEvent);
                    }
                }
                catch {
                    /* flash broadcast errors must not break silent login */
                }
            };
            const refreshAfterLogin = (completedEdition) => {
                if (!hub)
                    return;
                try {
                    if (typeof hub.reprobeCli === 'function') {
                        hub.reprobeCli();
                    }
                    else if (typeof cliSubagent_1.resolveCliBinary === 'function') {
                        const recheck = (0, cliSubagent_1.resolveCliBinary)();
                        const health = hub.quota?.oauthCredits;
                        if (typeof health?.resetCredentialHealth === 'function') {
                            if (recheck?.version) {
                                health.resetCredentialHealth(Boolean(recheck?.available), recheck.version);
                            }
                            else {
                                health.resetCredentialHealth(Boolean(recheck?.available));
                            }
                        }
                    }
                    const legacySourceId = completedEdition === 'intl' ? WB_SOURCE_INTL : WB_SOURCE_CN;
                    const legacyProfileDir = wbProfileDirFor(hub, legacySourceId);
                    const nextAuth = (0, workbuddyProfiles_1.reconcileWorkbuddyAuthForProfile)(legacyProfileDir ?? '');
                    if (typeof hub.store?.setWorkbuddyConfig === 'function') {
                        hub.store.setWorkbuddyConfig({ edition: completedEdition, auth: nextAuth });
                    }
                    if (typeof hub.broadcastState === 'function')
                        hub.broadcastState(true);
                    emitWorkbuddyFlash((0, workbuddyProfiles_1.isWorkbuddyAuthLoggedIn)(nextAuth.state)
                        ? {
                            kind: 'login_success',
                            edition: completedEdition,
                            status: 'success',
                            message: '✓ WorkBuddy signed in',
                        }
                        : {
                            kind: 'login_status',
                            edition: completedEdition,
                            status: 'error',
                            message: 'Sign-in incomplete: no valid local credentials detected',
                        });
                }
                catch {
                    /* CLI/health re-probe must not break silent login */
                }
            };
            if (typeof cliSubagent_1.launchWorkbuddySilentLogin === 'function') {
                const result = (0, cliSubagent_1.launchWorkbuddySilentLogin)(edition, {
                    resolveBinary: cliSubagent_1.resolveCliBinary,
                    spawnImpl: node_child_process_1.spawn,
                    openExternal: (u) => electron_1.shell.openExternal(u),
                    onStatus: (info) => {
                        if (info.status === 'pending' || info.status === 'error') {
                            emitWorkbuddyFlash({
                                kind: 'login_status',
                                edition: info.edition,
                                status: info.status,
                                message: info.message ||
                                    (info.status === 'pending' ? 'Redirecting to web sign-in…' : 'WorkBuddy sign-in failed or was cancelled'),
                            });
                        }
                    },
                    onComplete: (info) => {
                        if (info.loggedIn !== false) {
                            refreshAfterLogin(info.edition);
                        }
                    },
                });
                return {
                    ok: result.ok,
                    mode: result.mode,
                    edition: result.edition,
                    ...(result.loggedIn !== undefined ? { loggedIn: result.loggedIn } : {}),
                    ...(result.deduped !== undefined ? { deduped: result.deduped } : {}),
                    ...(result.alreadyLoggedIn !== undefined ? { alreadyLoggedIn: result.alreadyLoggedIn } : {}),
                    ...(result.command ? { command: result.command } : {}),
                    ...(result.script ? { script: result.script } : {}),
                    ...(result.url ? { url: result.url } : {}),
                    ...(result.message ? { message: result.message } : {}),
                };
            }
        }
        const checkinProviderId = (0, types_1.parseProviderId)(rawProviderId);
        if (checkinProviderId === 'trae-cn' ||
            checkinProviderId === 'trae-global' ||
            checkinProviderId === 'qoder-cn' ||
            checkinProviderId === 'qoder-global') {
            const registry = hub.providerRegistry;
            const adapter = registry?.getCredentialAdapter(checkinProviderId) ?? null;
            const scheduler = hub.providerCheckinScheduler;
            const rawMode = payloadObj?.mode ??
                (optionsOrEdition && typeof optionsOrEdition === 'object'
                    ? optionsOrEdition.mode
                    : undefined);
            const mode = rawMode === 'cli' || rawMode === 'browser' ? rawMode : 'auto';
            const resolved = resolveCliLoginAccount(hub, checkinProviderId);
            const result = await (0, qoderTraeCli_1.launchQoderTraeOneClickAuth)({
                providerId: checkinProviderId,
                mode,
                accountKey: resolved.account?.accountKey,
                profileDir: resolved.env?.profileDir,
                configDir: resolved.env?.configDir,
                traeHome: resolved.env?.traeHome,
                accountLabel: resolved.account?.label,
            }, {
                env: process.env,
                resolveBinary: qoderTraeCli_1.resolveQoderTraeCliBinary,
                openExternal: (url) => electron_1.shell.openExternal(url),
                checkCredential: async () => {
                    if (!adapter)
                        return { loggedIn: false, status: 'missing' };
                    try {
                        if (typeof adapter.getCredentialStatus === 'function') {
                            const st = adapter.getCredentialStatus();
                            return {
                                loggedIn: st.loggedIn === true && st.status === 'logged_in',
                                status: st.status,
                            };
                        }
                        const cred = await adapter.getAccessCredential();
                        if (!cred)
                            return { loggedIn: false, status: 'missing' };
                        if (typeof cred.expiresAt === 'number' &&
                            Number.isFinite(cred.expiresAt) &&
                            cred.expiresAt <= Date.now()) {
                            return { loggedIn: false, status: 'expired' };
                        }
                        return { loggedIn: true, status: 'logged_in' };
                    }
                    catch {
                        return { loggedIn: false, status: 'missing' };
                    }
                },
                verifyLogin: async () => {
                    if (!scheduler || typeof scheduler.refreshQuota !== 'function') {
                        return { ok: false, error: 'probe_unavailable' };
                    }
                    try {
                        const refreshed = await scheduler.refreshQuota(checkinProviderId);
                        if (refreshed?.ok)
                            return { ok: true };
                        return { ok: false, error: refreshed?.code || 'probe_failed' };
                    }
                    catch {
                        return { ok: false, error: 'probe_failed' };
                    }
                },
            });
            if (result.ok) {
                try {
                    if (typeof hub.broadcastState === 'function')
                        hub.broadcastState(true);
                }
                catch {
                    /* state broadcast is best-effort */
                }
            }
            return { ...result, ...(resolved.account ? { account: resolved.account } : {}) };
        }
        const url = (0, iconResolver_1.getProviderLoginUrl)(rawProviderId, edition);
        if (!url || !url.startsWith('https://')) {
            return { ok: false, error: 'no_login_url' };
        }
        await electron_1.shell.openExternal(url);
        return {
            ok: true,
            ...(id === 'workbuddy' ? { mode: 'browser_fallback', edition } : {}),
            url,
        };
    });
    handle('hub:install-workbuddy-cli', async () => {
        const launch = launchWorkbuddyCliInstall();
        if (!launch.launched) {
            return { ok: false, success: false, error: 'spawn_failed' };
        }
        const hub = getHub();
        let cli;
        if (hub) {
            try {
                if (typeof hub.reprobeCli === 'function') {
                    cli = hub.reprobeCli();
                }
                else if (typeof cliSubagent_1.resolveCliBinary === 'function') {
                    cli = (0, cliSubagent_1.resolveCliBinary)();
                    const health = hub.quota?.oauthCredits;
                    if (typeof health?.resetCredentialHealth === 'function') {
                        health.resetCredentialHealth(Boolean(cli?.available), cli?.version);
                    }
                }
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
            }
            catch {
                /* CLI re-probe must not break one-click install */
            }
        }
        return { ok: true, success: true, launched: true, command: launch.command, ...(cli ? { cli } : {}) };
    });
    handle('hub:reconcile-workbuddy-credits', (input) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const payload = input && typeof input === 'object' ? input : {};
        const { sourceId, explicit } = resolveWbSourceFromPayload(hub, payload);
        const result = hub.quota.reconcileWorkbuddyCredits(payload, explicit ? sourceId : undefined);
        const driver = wbDriverFor(hub, sourceId);
        return {
            success: true,
            ...result,
            ...wbSourceMeta(sourceId),
            freeQuota: driver?.getFreeQuota?.(),
        };
    });
    handle('hub:workbuddy-snapshot', (selector) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const { sourceId } = resolveWbSourceFromPayload(hub, selector);
        const cliReady = safeHubCliReady(hub);
        const selected = wbSnapshotForHub(hub, sourceId, cliReady);
        const sources = {
            [WB_SOURCE_CN]: wbSnapshotForHub(hub, WB_SOURCE_CN, cliReady),
            [WB_SOURCE_INTL]: wbSnapshotForHub(hub, WB_SOURCE_INTL, cliReady),
        };
        return {
            success: true,
            ...selected,
            activeSource: activeWbSource(hub),
            sources,
        };
    });
    handle('hub:workbuddy-action', async (action, payload) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const body = payload && typeof payload === 'object' ? payload : {};
        const { sourceId, explicit: explicitSource } = resolveWbSourceFromPayload(hub, body);
        const meta = wbSourceMeta(sourceId);
        const cliReady = safeHubCliReady(hub);
        const driver = wbDriverFor(hub, sourceId);
        const modelsManager = wbModelsFor(hub, sourceId);
        const workbuddyAuth = hub?.workbuddyAuth;
        const readAuth = () => {
            try {
                const viaService = workbuddyAuth?.getAuth?.(sourceId);
                if (viaService !== undefined)
                    return viaService;
            }
            catch {
                /* fall through */
            }
            try {
                const state = hub?.store?.getState?.();
                return (state?.workbuddySources?.[sourceId]?.auth ??
                    (sourceId === 'workbuddy-cn' ? state?.workbuddy?.auth : undefined) ??
                    null);
            }
            catch {
                return null;
            }
        };
        const buildSuccess = () => {
            const call = (fn, fallback) => {
                try {
                    return typeof fn === 'function' ? fn() : fallback;
                }
                catch {
                    return fallback;
                }
            };
            return {
                success: true,
                ...meta,
                auth: call(() => readAuth(), null) ?? null,
                models: call(() => modelsManager?.getSnapshot?.(), null) ?? null,
                quad: call(() => driver?.getQuadState?.(), null) ?? null,
                credits: call(() => driver?.getData?.(), null) ?? null,
                freeQuota: call(() => driver?.getFreeQuota?.(), null) ?? null,
                freeQuotas: call(() => driver?.getFreeQuotas?.(), []) ?? [],
                freeQuotaAlerts: call(() => driver?.getFreeQuotaAlerts?.(), []) ?? [],
                cliReady,
            };
        };
        switch (action) {
            case 'login': {
                if (typeof workbuddyAuth?.login === 'function') {
                    const result = await workbuddyAuth.login(sourceId, {
                        forceReauth: body.forceReauth === true,
                        openExternal: (u) => electron_1.shell.openExternal(u),
                    });
                    try {
                        if (typeof hub?.broadcastState === 'function')
                            hub.broadcastState(true);
                    }
                    catch {
                        /* ignore */
                    }
                    const ok = result?.ok !== false;
                    return {
                        ...buildSuccess(),
                        success: ok,
                        ok,
                        result,
                        ...(result?.mode !== undefined ? { mode: result.mode } : {}),
                        ...(result?.loggedIn !== undefined ? { loggedIn: result.loggedIn } : {}),
                        ...(result?.alreadyLoggedIn !== undefined
                            ? { alreadyLoggedIn: result.alreadyLoggedIn }
                            : {}),
                        ...(result?.deduped !== undefined ? { deduped: result.deduped } : {}),
                        ...(result?.message ? { message: result.message } : {}),
                        ...(result?.error ? { error: result.error } : {}),
                    };
                }
                if (typeof cliSubagent_1.launchWorkbuddySilentLogin === 'function') {
                    const editionArg = (meta?.edition ?? 'cn');
                    const result = (0, cliSubagent_1.launchWorkbuddySilentLogin)(editionArg, {
                        resolveBinary: cliSubagent_1.resolveCliBinary,
                        spawnImpl: node_child_process_1.spawn,
                        openExternal: (u) => electron_1.shell.openExternal(u),
                        sourceId,
                        ...(hub?.hubDir ? { hubDir: hub.hubDir } : {}),
                        forceReauth: body.forceReauth === true,
                        onComplete: () => {
                            try {
                                if (typeof hub?.broadcastState === 'function')
                                    hub.broadcastState(true);
                            }
                            catch {
                                /* ignore */
                            }
                        },
                    });
                    return {
                        ...buildSuccess(),
                        success: result.ok,
                        ok: result.ok,
                        mode: result.mode,
                        ...(result.loggedIn !== undefined ? { loggedIn: result.loggedIn } : {}),
                        ...(result.alreadyLoggedIn !== undefined
                            ? { alreadyLoggedIn: result.alreadyLoggedIn }
                            : {}),
                        ...(result.deduped !== undefined ? { deduped: result.deduped } : {}),
                        ...(result.message ? { message: result.message } : {}),
                    };
                }
                return { ...buildSuccess(), success: false, error: 'workbuddy_auth_unavailable' };
            }
            case 'logout': {
                if (typeof workbuddyAuth?.logout !== 'function') {
                    return { ...buildSuccess(), success: false, error: 'workbuddy_auth_unavailable' };
                }
                const result = await workbuddyAuth.logout(sourceId);
                try {
                    if (typeof hub?.broadcastState === 'function')
                        hub.broadcastState(true);
                }
                catch {
                    /* ignore */
                }
                const ok = result?.ok !== false;
                return {
                    ...buildSuccess(),
                    success: ok,
                    ok,
                    result,
                    ...(result?.message ? { message: result.message } : {}),
                    ...(result?.error ? { error: result.error } : {}),
                };
            }
            case 'verify': {
                if (typeof workbuddyAuth?.probe !== 'function') {
                    return { ...buildSuccess(), success: false, error: 'workbuddy_auth_unavailable' };
                }
                const result = await workbuddyAuth.probe(sourceId);
                try {
                    if (typeof hub?.broadcastState === 'function')
                        hub.broadcastState(true);
                }
                catch {
                    /* ignore */
                }
                const ok = result?.ok !== false;
                return {
                    ...buildSuccess(),
                    success: ok,
                    ok,
                    result,
                    ...(result?.outcome ? { outcome: result.outcome } : {}),
                    ...(result?.error ? { error: result.error } : {}),
                };
            }
            case 'models-refresh':
                await modelsManager?.refresh?.();
                break;
            case 'models-select': {
                const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
                if (!modelId)
                    return { success: false, error: 'modelId is required' };
                modelsManager?.selectModel?.(modelId);
                if (typeof hub.store?.setWorkbuddyConfig === 'function') {
                    hub.store.setWorkbuddyConfig({ selectedModel: modelId }, sourceId);
                }
                break;
            }
            case 'models-override': {
                const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
                if (!modelId)
                    return { success: false, error: 'modelId is required' };
                const patch = body.patch && typeof body.patch === 'object' ? body.patch : body;
                modelsManager?.setOverride?.(modelId, patch);
                break;
            }
            case 'models-reset-override': {
                const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : undefined;
                modelsManager?.resetOverride?.(modelId);
                break;
            }
            case 'checkin-dismiss-today': {
                driver?.dismissCheckinToday?.();
                break;
            }
            case 'checkin-mark': {
                // Legacy action kept for safety: also dismisses locally (ignores claimSource).
                driver?.dismissCheckinToday?.();
                break;
            }
            case 'checkin-claim': {
                const scheduler = hub?.checkinScheduler;
                let res;
                if (!body.endpoint && typeof scheduler?.trigger === 'function') {
                    res = await scheduler.trigger(sourceId);
                    if (res?.ok) {
                        try {
                            driver?.dismissCheckinToday?.();
                        }
                        catch {
                            /* local marker is best-effort */
                        }
                    }
                }
                else {
                    res = await driver.claimViaApi(undefined, {
                        ...(typeof body.endpoint === 'string' ? { endpoint: body.endpoint } : {}),
                        ...(typeof body.token === 'string' ? { token: body.token } : {}),
                    });
                }
                return {
                    ...buildSuccess(),
                    success: Boolean(res?.ok),
                    ok: Boolean(res?.ok),
                    result: res,
                    ...(res?.outcome ? { outcome: res.outcome } : {}),
                    ...(res?.message ? { message: res.message } : {}),
                };
            }
            case 'health-reset': {
                const installed = typeof body.cliInstalled === 'boolean' ? body.cliInstalled : cliReady;
                const version = typeof body.cliVersion === 'string' ? body.cliVersion : undefined;
                driver?.resetCredentialHealth?.(installed, version);
                break;
            }
            case 'reconcile': {
                const remainingCredits = typeof body.remainingCredits === 'number' && Number.isFinite(body.remainingCredits) && body.remainingCredits >= 0
                    ? body.remainingCredits
                    : undefined;
                const expiringAmount = typeof body.expiringAmount === 'number' && Number.isFinite(body.expiringAmount) && body.expiringAmount >= 0
                    ? body.expiringAmount
                    : undefined;
                const expiresAt = typeof body.expiresAt === 'string' && body.expiresAt ? body.expiresAt : undefined;
                const note = typeof body.note === 'string' ? body.note : undefined;
                const freeQuotaPercent = body.freeQuotaPercent === null
                    ? null
                    : typeof body.freeQuotaPercent === 'number' && Number.isFinite(body.freeQuotaPercent)
                        ? body.freeQuotaPercent
                        : undefined;
                hub.quota.reconcileWorkbuddyCredits({
                    ...(remainingCredits !== undefined ? { remainingCredits } : {}),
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
                break;
            }
            case 'free-quota-reset-day': {
                const modelId = typeof body.modelId === 'string' && body.modelId.trim()
                    ? body.modelId.trim()
                    : typeof body.id === 'string' && body.id.trim()
                        ? body.id.trim()
                        : undefined;
                const freeQuotas = driver?.resetFreeQuotaDay?.(modelId);
                const base = buildSuccess();
                return {
                    ...base,
                    modelId: modelId ?? '*',
                    ...(freeQuotas !== undefined ? { freeQuotas } : {}),
                };
            }
            case 'free-quota-override': {
                const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
                if (!modelId)
                    return { success: false, error: 'modelId is required' };
                const wantsClear = body.clear === true ||
                    body.remove === true ||
                    body.value === null ||
                    body.value === undefined;
                if (wantsClear && body.clear !== false && body.remove !== false) {
                    const cleared = driver?.clearFreeQuotaOverride?.(modelId);
                    return {
                        ...buildSuccess(),
                        modelId,
                        cleared: true,
                        freeQuota: cleared ?? null,
                    };
                }
                const unit = typeof body.unit === 'string' && body.unit.trim() ? body.unit.trim() : 'billable_tokens';
                const value = typeof body.value === 'number' ? body.value : Number(body.value);
                if (!Number.isFinite(value) || value <= 0) {
                    return { success: false, error: 'value must be a positive number' };
                }
                let freeQuota;
                try {
                    freeQuota = driver.setFreeQuotaOverride(modelId, unit, value);
                }
                catch (error) {
                    return { success: false, error: error instanceof Error ? error.message : 'override_failed' };
                }
                const base = buildSuccess();
                return {
                    ...base,
                    modelId,
                    freeQuota,
                };
            }
            case 'free-quota-inspect': {
                const inspection = driver?.getFreeQuotaFieldInspection?.() ?? {};
                return {
                    ...buildSuccess(),
                    inspection,
                };
            }
            default:
                return { success: false, error: `Unknown workbuddy action: ${String(action)}` };
        }
        return buildSuccess();
    });
    handle('hub:provider-checkin-action', async (action, payload) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const accountAction = typeof action === 'string' ? action.trim().toLowerCase() : '';
        if (accountAction === 'accounts-list' ||
            accountAction === 'add-account' ||
            accountAction === 'switch-account' ||
            accountAction === 'remove-account' ||
            accountAction === 'rename-account' ||
            accountAction === 'create-isolated-account' ||
            accountAction === 'launch-info' ||
            accountAction === 'import-local' ||
            accountAction === 'cli-probe') {
            if (accountAction === 'cli-probe') {
                const p = payload && typeof payload === 'object' ? payload : {};
                const rawPid = typeof p.providerId === 'string' ? p.providerId : typeof p.family === 'string' ? p.family : '';
                const providerId = (0, types_1.parseProviderId)(rawPid);
                const family = (0, qoderTraeCli_1.qoderTraeFamilyOf)(providerId ?? rawPid);
                if (!family)
                    return { success: false, ok: false, error: 'invalid_provider' };
                const probeEnv = (0, qoderTraeCli_1.buildQoderTraeCliProbeEnv)(family, providerId ?? rawPid, hub.providerAccounts);
                const probe = (0, qoderTraeCli_1.probeQoderTraeCliModels)(family, probeEnv);
                if (!probe.available || probe.modelDetails.length === 0) {
                    return {
                        success: false,
                        ok: false,
                        family,
                        ...probe,
                        error: probe.error ?? `${family} CLI returned no models`,
                    };
                }
                const targetId = providerId ?? rawPid;
                if (targetId) {
                    try {
                        hub.store.updateProviderConfig(targetId, {
                            models: probe.modelDetails.map((m) => ({
                                id: m.id,
                                context_window: 200000,
                                available: m.available,
                                ...(m.unavailableReason ? { unavailableReason: m.unavailableReason } : {}),
                            })),
                            mergeMode: 'merge_preserve_manual',
                        });
                        if (typeof hub.broadcastState === 'function')
                            hub.broadcastState(true);
                    }
                    catch (err) {
                        return {
                            success: false,
                            ok: false,
                            family,
                            ...probe,
                            error: err instanceof Error ? err.message : String(err || 'config_update_failed'),
                        };
                    }
                }
                return { success: true, ok: true, family, ...probe };
            }
            const store = hub.providerAccounts;
            if (!store) {
                return { success: false, ok: false, error: 'provider_accounts_unavailable' };
            }
            const broadcast = () => {
                try {
                    if (typeof hub.broadcastState === 'function')
                        hub.broadcastState(true);
                }
                catch {
                    /* best-effort */
                }
            };
            const p = payload && typeof payload === 'object' ? payload : {};
            const publicOf = (a) => ({
                accountKey: a.accountKey,
                providerId: a.providerId,
                accountId: a.accountId,
                label: a.label,
                active: a.accountKey === store.getActiveAccount(a.providerId)?.accountKey,
            });
            const keyToIds = (raw) => {
                if (typeof raw !== 'string')
                    return null;
                const parts = raw.split(':').map((part) => part.trim());
                if (parts.length < 2)
                    return null;
                const family = parts[0];
                const region = parts[1] === 'intl' ? 'global' : parts[1];
                const accountId = (parts[2] || 'default') || 'default';
                if (family !== 'trae' && family !== 'qoder')
                    return null;
                if (region !== 'cn' && region !== 'global')
                    return null;
                return { providerId: `${family}-${region}`, accountId };
            };
            const buildKey = (providerId, accountId) => {
                const pid = (0, types_1.parseProviderId)(providerId);
                if (!pid)
                    return null;
                return `${pid.startsWith('qoder') ? 'qoder' : 'trae'}:${pid.endsWith('-cn') ? 'cn' : 'global'}:${accountId}`;
            };
            try {
                if (accountAction === 'import-local') {
                    const pid = (0, types_1.parseProviderId)(p.providerId);
                    if (!pid)
                        return { success: false, ok: false, error: 'invalid_provider' };
                    if (typeof store.importLocalLoginSnapshot !== 'function') {
                        return { success: false, ok: false, error: 'import_unsupported' };
                    }
                    const imported = store.importLocalLoginSnapshot(pid, {
                        ...(typeof p.accountId === 'string' && p.accountId.trim() ? { accountId: p.accountId.trim() } : {}),
                        ...(typeof p.label === 'string' && p.label.trim() ? { label: p.label.trim() } : {}),
                    });
                    broadcast();
                    return { success: true, ok: true, ...imported };
                }
                if (accountAction === 'accounts-list') {
                    const accounts = store.listAccounts().map(publicOf);
                    const activeByProvider = {};
                    for (const a of accounts)
                        if (a.active)
                            activeByProvider[a.providerId] = a.accountKey;
                    return { success: true, ok: true, accounts, activeByProvider };
                }
                if (accountAction === 'add-account') {
                    const providerId = (0, types_1.parseProviderId)(p.providerId ?? p.provider);
                    if (!providerId)
                        return { success: false, ok: false, error: 'invalid_provider' };
                    if (typeof p.accountId !== 'string' || !p.accountId.trim())
                        return { success: false, ok: false, error: 'invalid_account_id' };
                    const account = store.addAccount({
                        providerId,
                        accountId: p.accountId,
                        ...(typeof p.label === 'string' ? { label: p.label } : {}),
                    });
                    broadcast();
                    return { success: true, ok: true, account: publicOf(account) };
                }
                if (accountAction === 'rename-account') {
                    const accountKey = typeof p.accountKey === 'string' ? p.accountKey.trim() : '';
                    const providerId = (0, types_1.parseProviderId)(p.providerId ?? p.provider);
                    const accountId = typeof p.accountId === 'string' ? p.accountId.trim() : '';
                    if (!accountKey && (!providerId || !accountId)) {
                        return { success: false, ok: false, error: 'invalid_account' };
                    }
                    if (typeof store.renameAccount !== 'function') {
                        return { success: false, ok: false, error: 'rename_unsupported' };
                    }
                    const targetKey = accountKey || buildKey(providerId, accountId) || '';
                    const account = store.renameAccount({
                        accountKey: targetKey,
                        ...(providerId ? { providerId } : {}),
                        ...(accountId ? { accountId } : {}),
                        ...(typeof p.label === 'string' ? { label: p.label } : {}),
                    });
                    broadcast();
                    return {
                        success: true,
                        ok: true,
                        account: publicOf(account),
                        accounts: store.listAccounts().map(publicOf),
                    };
                }
                if (accountAction === 'create-isolated-account') {
                    const providerId = (0, types_1.parseProviderId)(p.providerId ?? p.provider);
                    if (!providerId)
                        return { success: false, ok: false, error: 'invalid_provider' };
                    if (typeof store.createIsolatedAccount !== 'function') {
                        return { success: false, ok: false, error: 'isolated_account_unsupported' };
                    }
                    const account = store.createIsolatedAccount({
                        providerId,
                        ...(typeof p.label === 'string' && p.label.trim() ? { label: p.label.trim() } : {}),
                        ...(typeof p.accountId === 'string' && p.accountId.trim() ? { accountId: p.accountId.trim() } : {}),
                        activate: p.activate !== false,
                    });
                    broadcast();
                    return {
                        success: true,
                        ok: true,
                        account: publicOf(account),
                        launch: store.getLaunchDescriptor(account.accountKey),
                    };
                }
                if (accountAction === 'switch-account') {
                    let providerId = (0, types_1.parseProviderId)(p.providerId ?? p.provider);
                    let accountId = typeof p.accountId === 'string' ? p.accountId : undefined;
                    const fromKey = keyToIds(p.accountKey);
                    if (!providerId && fromKey)
                        providerId = (0, types_1.parseProviderId)(fromKey.providerId);
                    if (!accountId && fromKey)
                        accountId = fromKey.accountId;
                    if (!providerId || !accountId)
                        return { success: false, ok: false, error: 'invalid_account' };
                    const account = store.setActive(providerId, accountId);
                    broadcast();
                    return { success: true, ok: true, account: publicOf(account) };
                }
                if (accountAction === 'launch-info') {
                    const key = typeof p.accountKey === 'string' ? p.accountKey.trim() : '';
                    if (!key)
                        return { success: false, ok: false, error: 'invalid_account' };
                    const launch = store.getLaunchDescriptor(key);
                    if (!launch)
                        return { success: false, ok: false, error: 'ACCOUNT_NOT_FOUND' };
                    return { success: true, ok: true, launch };
                }
                let accountKey = typeof p.accountKey === 'string' ? p.accountKey : undefined;
                if (!accountKey) {
                    const providerId = (0, types_1.parseProviderId)(p.providerId ?? p.provider);
                    if (providerId && typeof p.accountId === 'string') {
                        accountKey = buildKey(providerId, p.accountId) ?? undefined;
                    }
                }
                if (!accountKey)
                    return { success: false, ok: false, error: 'invalid_account' };
                store.removeAccount(accountKey);
                broadcast();
                return { success: true, ok: true };
            }
            catch (error) {
                const code = error.code;
                if (code)
                    return { success: false, ok: false, error: code, message: error.message };
                throw error;
            }
        }
        const scheduler = hub?.providerCheckinScheduler;
        if (!scheduler) {
            return { success: false, ok: false, error: 'provider_checkin_unavailable' };
        }
        const body = payload && typeof payload === 'object' ? payload : {};
        const rawId = body.providerId ?? body.provider ?? body.accountKey;
        const providerId = (0, types_1.parseProviderId)(rawId);
        const invalidHint = 'Use trae-cn, trae-global, qoder-cn, or qoder-global.';
        if (!providerId) {
            return { success: false, ok: false, error: 'invalid_provider', hint: invalidHint };
        }
        const findRecord = () => {
            const record = scheduler
                .getRecords()
                .find((rec) => rec.providerId === providerId);
            return record ? { ...record, running: scheduler.isRunning(providerId) } : null;
        };
        if (!findRecord()) {
            return { success: false, ok: false, error: 'invalid_provider', hint: invalidHint };
        }
        const actionName = typeof action === 'string' ? action.trim().toLowerCase() : '';
        if (actionName === 'status') {
            return {
                success: true,
                ok: true,
                providerId,
                records: scheduler.getRecords().map((rec) => ({
                    ...rec,
                    running: scheduler.isRunning(rec.providerId),
                })),
                record: findRecord(),
            };
        }
        if (actionName === 'claim') {
            const result = await scheduler.trigger(providerId);
            if (result?.ok) {
                try {
                    if (typeof hub.broadcastState === 'function')
                        hub.broadcastState(true);
                }
                catch {
                    /* state broadcast is best-effort */
                }
            }
            return {
                success: Boolean(result?.ok),
                ok: Boolean(result?.ok),
                providerId,
                result,
                record: findRecord(),
            };
        }
        if (actionName === 'refresh-quota' || actionName === 'quota') {
            const refreshed = await scheduler.refreshQuota(providerId);
            if (refreshed?.ok) {
                try {
                    if (typeof hub.broadcastState === 'function')
                        hub.broadcastState(true);
                }
                catch {
                    /* state broadcast is best-effort */
                }
            }
            return {
                success: Boolean(refreshed?.ok),
                ok: Boolean(refreshed?.ok),
                providerId,
                ...(refreshed?.quota ? { quota: refreshed.quota } : {}),
                ...(refreshed?.code ? { code: refreshed.code } : {}),
                record: findRecord(),
            };
        }
        return { success: false, ok: false, error: `Unknown provider checkin action: ${String(action)}` };
    });
    // --- REQ-011 local model idle shutdown controls ---
    handle('hub:set-local-model-idle', (payload) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        try {
            let patch = {};
            if (typeof payload === 'boolean') {
                patch = { enabled: payload };
            }
            else if (typeof payload === 'number') {
                if (!Number.isFinite(payload) || payload <= 0) {
                    return {
                        success: false,
                        ok: false,
                        error: 'invalid_idle_timeout',
                        hint: 'Provide a positive timeout in minutes.',
                    };
                }
                patch = { idleTimeoutMs: Math.round(payload * 60000) };
            }
            else if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
                const obj = payload;
                if (obj.enabled !== undefined) {
                    if (typeof obj.enabled !== 'boolean') {
                        return {
                            success: false,
                            ok: false,
                            error: 'invalid_enabled',
                            hint: 'enabled must be a boolean.',
                        };
                    }
                    patch.enabled = obj.enabled;
                }
                if (obj.idleTimeoutMinutes !== undefined) {
                    const minutes = Number(obj.idleTimeoutMinutes);
                    if (!Number.isFinite(minutes) || minutes <= 0) {
                        return {
                            success: false,
                            ok: false,
                            error: 'invalid_idle_timeout',
                            hint: 'idleTimeoutMinutes must be a positive number.',
                        };
                    }
                    patch.idleTimeoutMs = Math.round(minutes * 60000);
                }
                else if (obj.idleTimeoutMs !== undefined) {
                    const ms = Number(obj.idleTimeoutMs);
                    if (!Number.isFinite(ms) || ms <= 0) {
                        return {
                            success: false,
                            ok: false,
                            error: 'invalid_idle_timeout',
                            hint: 'idleTimeoutMs must be a positive number.',
                        };
                    }
                    patch.idleTimeoutMs = Math.round(ms);
                }
                for (const key of ['cliEnabled', 'ideEnabled']) {
                    if (obj[key] !== undefined) {
                        if (typeof obj[key] !== 'boolean') {
                            return {
                                success: false,
                                ok: false,
                                error: `invalid_${key}`,
                                hint: `${key} must be a boolean.`,
                            };
                        }
                        patch[key] = obj[key];
                    }
                }
                const categoryTimeouts = [
                    { minutesKey: 'cliIdleTimeoutMinutes', msKey: 'cliIdleTimeoutMs', patchKey: 'cliIdleTimeoutMs' },
                    { minutesKey: 'ideIdleTimeoutMinutes', msKey: 'ideIdleTimeoutMs', patchKey: 'ideIdleTimeoutMs' },
                ];
                for (const { minutesKey, msKey, patchKey } of categoryTimeouts) {
                    if (obj[minutesKey] !== undefined) {
                        const minutes = Number(obj[minutesKey]);
                        if (!Number.isFinite(minutes) || minutes <= 0) {
                            return {
                                success: false,
                                ok: false,
                                error: 'invalid_idle_timeout',
                                hint: `${minutesKey} must be a positive number.`,
                            };
                        }
                        patch[patchKey] = Math.round(minutes * 60000);
                    }
                    else if (obj[msKey] !== undefined) {
                        const ms = Number(obj[msKey]);
                        if (!Number.isFinite(ms) || ms <= 0) {
                            return {
                                success: false,
                                ok: false,
                                error: 'invalid_idle_timeout',
                                hint: `${msKey} must be a positive number.`,
                            };
                        }
                        patch[patchKey] = Math.round(ms);
                    }
                }
            }
            else {
                return {
                    success: false,
                    ok: false,
                    error: 'invalid_local_model_config',
                    hint: 'Provide { enabled?, idleTimeoutMs?, idleTimeoutMinutes? }.',
                };
            }
            const state = hub.store.setLocalModelLifecycleConfig(patch);
            const config = state.localModelLifecycle;
            if (hub.localModelLifecycle && typeof hub.localModelLifecycle.setConfig === 'function') {
                hub.localModelLifecycle.setConfig(config);
            }
            try {
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
            }
            catch {
                /* best-effort broadcast */
            }
            return {
                success: true,
                ok: true,
                config,
                localModelsStatus: hub.localModelLifecycle && typeof hub.localModelLifecycle.getStatus === 'function'
                    ? hub.localModelLifecycle.getStatus()
                    : undefined,
                state,
            };
        }
        catch (error) {
            const routeError = error;
            return {
                success: false,
                ok: false,
                error: routeError.code ?? 'invalid_local_model_config',
                ...(routeError.hint ? { hint: routeError.hint } : {}),
                ...(routeError.message ? { message: routeError.message } : {}),
            };
        }
    });
    handle('hub:auto-tune', (payload) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const obj = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
        const action = typeof obj.action === 'string' ? obj.action.trim().toLowerCase() : '';
        try {
            if (action === 'set-mode') {
                const mode = obj.mode === 'approve' || obj.mode === 'auto_safe' ? obj.mode : 'off';
                const state = hub.store.setAgentAutoTuneMode(mode);
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
                return { success: true, ok: true, agentAutoTune: state };
            }
            if (action === 'apply-proposal' || action === 'reject-proposal') {
                const proposalId = typeof obj.proposalId === 'string' ? obj.proposalId.trim() : '';
                if (!proposalId)
                    return { success: false, ok: false, error: 'missing_proposal_id' };
                const res = hub.store.reviewAutoTuneProposal(proposalId, action === 'apply-proposal' ? 'apply' : 'reject');
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
                return { success: res.ok, ...res };
            }
            if (action === 'rollback') {
                const snapshotId = typeof obj.snapshotId === 'string' && obj.snapshotId.trim() ? obj.snapshotId.trim() : undefined;
                const res = hub.store.rollbackAutoTune(snapshotId);
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
                return { success: res.ok, ...res };
            }
            return { success: false, ok: false, error: 'invalid_auto_tune_action' };
        }
        catch (error) {
            return { success: false, ok: false, error: error instanceof Error ? error.message : String(error) };
        }
    });
    handle('hub:set-web-access', (payload) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        try {
            let patch = {};
            if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
                const obj = payload;
                if (obj.enabled !== undefined) {
                    if (typeof obj.enabled !== 'boolean') {
                        return {
                            success: false,
                            ok: false,
                            error: 'invalid_enabled',
                            hint: 'enabled must be a boolean.',
                        };
                    }
                    patch.enabled = obj.enabled;
                }
                if (obj.allowLocalhost !== undefined) {
                    if (typeof obj.allowLocalhost !== 'boolean') {
                        return {
                            success: false,
                            ok: false,
                            error: 'invalid_allow_localhost',
                            hint: 'allowLocalhost must be a boolean.',
                        };
                    }
                    patch.allowLocalhost = obj.allowLocalhost;
                }
                if (obj.searchEngine !== undefined) {
                    if (obj.searchEngine !== 'auto' && obj.searchEngine !== 'google' && obj.searchEngine !== 'duckduckgo') {
                        return {
                            success: false,
                            ok: false,
                            error: 'invalid_search_engine',
                            hint: "searchEngine must be 'auto', 'google' or 'duckduckgo'.",
                        };
                    }
                    patch.searchEngine = obj.searchEngine;
                }
            }
            else if (payload !== undefined) {
                return {
                    success: false,
                    ok: false,
                    error: 'invalid_web_access',
                    hint: 'Provide { enabled?, allowLocalhost?, searchEngine? }.',
                };
            }
            hub.store.setWebAccessConfig(patch);
            try {
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
            }
            catch {
                /* best-effort broadcast */
            }
            return {
                success: true,
                webAccess: hub.store.getWebAccessConfig(),
            };
        }
        catch (error) {
            const routeError = error;
            return {
                success: false,
                ok: false,
                error: routeError.code ?? 'invalid_web_access',
                ...(routeError.hint ? { hint: routeError.hint } : {}),
                ...(routeError.message ? { message: routeError.message } : {}),
            };
        }
    });
    handle('hub:open-browser-login', async (payload) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        if (!hub.authBrowser || typeof hub.authBrowser.openLoginWindow !== 'function') {
            return {
                success: false,
                error: 'auth_browser_unavailable',
                hint: 'Authenticated browser is not available in this runtime.',
            };
        }
        const url = typeof payload === 'string'
            ? payload
            : payload && typeof payload === 'object' && !Array.isArray(payload) && typeof payload.url === 'string'
                ? payload.url
                : undefined;
        try {
            const result = await hub.authBrowser.openLoginWindow(url);
            return { success: true, ...result };
        }
        catch (error) {
            return {
                success: false,
                error: error instanceof Error ? error.message : String(error),
            };
        }
    });
    handle('hub:unload-local-model', async (payload) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const lifecycle = hub.localModelLifecycle;
        if (!lifecycle || typeof lifecycle.unloadNow !== 'function') {
            return {
                success: false,
                ok: false,
                error: 'local_model_lifecycle_unavailable',
                hint: 'Local model lifecycle manager is not available in this runtime.',
            };
        }
        let providerId;
        let modelId;
        if (typeof payload === 'string' && payload.trim()) {
            providerId = payload.trim();
        }
        else if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
            const obj = payload;
            const providerRaw = obj.providerId ?? obj.provider_id;
            const modelRaw = obj.modelId ?? obj.model_id;
            if (providerRaw !== undefined && (typeof providerRaw !== 'string' || !providerRaw.trim())) {
                return {
                    success: false,
                    ok: false,
                    error: 'invalid_provider_id',
                    hint: 'providerId must be a non-empty string.',
                };
            }
            if (modelRaw !== undefined && (typeof modelRaw !== 'string' || !modelRaw.trim())) {
                return {
                    success: false,
                    ok: false,
                    error: 'invalid_model_id',
                    hint: 'modelId must be a non-empty string.',
                };
            }
            providerId = typeof providerRaw === 'string' ? providerRaw.trim() : undefined;
            modelId = typeof modelRaw === 'string' ? modelRaw.trim() : undefined;
        }
        try {
            const results = await lifecycle.unloadNow(providerId, modelId);
            try {
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
            }
            catch {
                /* best-effort broadcast */
            }
            return {
                success: true,
                ok: true,
                results,
                localModelsStatus: typeof lifecycle.getStatus === 'function' ? lifecycle.getStatus() : undefined,
            };
        }
        catch (error) {
            const routeError = error;
            return {
                success: false,
                ok: false,
                error: routeError.code ?? 'local_model_unload_failed',
                ...(routeError.message ? { message: routeError.message } : {}),
            };
        }
    });
}
//# sourceMappingURL=customIpc.js.map