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
exports.AdvisorCoordinator = exports.ADVISOR_FACTS_PUSH_TIMEOUT_MS = void 0;
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const contractV1_1 = require("../contractV1");
const types_1 = require("../types");
const advisorDirectiveBridge_1 = require("./advisorDirectiveBridge");
const advisorExecutor_1 = require("./advisorExecutor");
const advisorFacts_1 = require("./advisorFacts");
const advisorManager_1 = require("./advisorManager");
const advisorSnapshot_1 = require("./advisorSnapshot");
exports.ADVISOR_FACTS_PUSH_TIMEOUT_MS = 1500;
const MAX_RECENT_EXECUTIONS = 10;
const MAX_REPORT_SUMMARY_CHARS = 10000;
const LEAD_STATE_FILE_NAME = 'advisor-lead-state.json';
const LEAD_STATE_VERSION = 1;
const MAX_LEAD_STATE_BYTES = 256 * 1024;
function makeErr(code, message, status) {
    const err = new Error(message);
    err.code = code;
    err.status = status;
    return err;
}
function comparePaths(a, b) {
    const na = process.platform === 'win32' ? path.resolve(a).toLowerCase() : path.resolve(a);
    const nb = process.platform === 'win32' ? path.resolve(b).toLowerCase() : path.resolve(b);
    return na === nb ? 0 : na < nb ? -1 : 1;
}
function isPathInsideWorkspace(resolved, workspaceRoot) {
    const r = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    const w = process.platform === 'win32' ? workspaceRoot.toLowerCase() : workspaceRoot;
    return r === w || r.startsWith(w + path.sep);
}
function cloneArchitecture(arch) {
    if (!arch)
        return undefined;
    return JSON.parse(JSON.stringify(arch));
}
function defaultBridgeStatus(allowWriteEdits) {
    return {
        enabled: false,
        state: 'off',
        connected: false,
        consecutiveFailures: 0,
        processedCount: 0,
        activeDirectiveId: null,
        lastError: null,
        allowWriteEdits,
        maxHops: advisorDirectiveBridge_1.ADVISOR_BRIDGE_MAX_HOPS,
        lastSnapshotDriftWarning: null,
        lastReport: null,
    };
}
class AdvisorCoordinator {
    constructor(options) {
        this.workspacePath = null;
        this.bridge = null;
        this.managerQueue = null;
        this.leadScopes = new Map();
        this.previousGlobalArchitectureMode = null;
        this.recentExecutions = [];
        this.lastFacts = null;
        this.lastFactsPushAt = null;
        this.lastFactsPushError = null;
        this.pendingConfirmationItems = [];
        this.wakeInFlight = null;
        this.store = options.store;
        this.hubDir = options.hubDir;
        this.instance = options.instance;
        this.env = options.env;
        this.fetchImpl = options.fetch;
        this.now = options.now ?? (() => Date.now());
        this.allowWriteEditsExplicit = typeof options.allowWriteEdits === 'boolean';
        this.allowWriteEdits = options.allowWriteEdits === true;
        this.allowUnattendedExecutor = options.allowUnattendedExecutor === true;
        this.allowDirectSimpleTasks = options.allowDirectSimpleTasks === true;
        this.runtimeFilePath = options.runtimeFilePath;
        this.lock = options.lock;
        this.resolveDeps = options.resolveDeps;
        this.managerStoreFilePath = options.managerStoreFilePath;
        this.processedFilePath = options.processedFilePath;
        if (options.workspacePath && options.workspacePath.trim()) {
            try {
                this.ensureBridge(options.workspacePath);
            }
            catch {
                // Invalid configured workspace is reported lazily when an advisor call is made.
            }
        }
        else {
            this.restorePersistedLeadState();
        }
    }
    leadStateFilePath() {
        return path.join(this.hubDir, LEAD_STATE_FILE_NAME);
    }
    persistLeadState() {
        try {
            const file = this.leadStateFilePath();
            if (this.leadScopes.size === 0 || !this.workspacePath) {
                try {
                    fs.rmSync(file, { force: true });
                }
                catch {
                    /* best-effort cleanup */
                }
                return;
            }
            const scopes = Array.from(this.leadScopes.values()).map((scope) => ({
                primarySessionId: scope.primarySessionId,
                sessionIds: Array.from(scope.sessionIds),
                enteredAt: scope.enteredAt,
                previousBySession: Array.from(scope.previousBySession.entries()).map(([sessionId, record]) => ({
                    sessionId,
                    hadOverride: record.hadOverride,
                    ...(record.previousArchitecture ? { previousArchitecture: record.previousArchitecture } : {}),
                    ...(record.effectiveArchitecture ? { effectiveArchitecture: record.effectiveArchitecture } : {}),
                })),
            }));
            const payload = JSON.stringify({
                version: LEAD_STATE_VERSION,
                workspacePath: this.workspacePath,
                previousGlobalArchitectureMode: this.previousGlobalArchitectureMode,
                allowWriteEdits: this.allowWriteEdits,
                allowWriteEditsExplicit: this.allowWriteEditsExplicit,
                scopes,
            });
            if (Buffer.byteLength(payload, 'utf8') > MAX_LEAD_STATE_BYTES)
                return;
            fs.mkdirSync(this.hubDir, { recursive: true });
            try {
                if (fs.lstatSync(file).isSymbolicLink())
                    return;
            }
            catch {
                /* does not exist yet */
            }
            const tmpPath = `${file}.${process.pid}.${this.now()}.tmp`;
            fs.writeFileSync(tmpPath, payload, 'utf8');
            fs.renameSync(tmpPath, file);
        }
        catch {
            // Best-effort persistence; in-memory scopes remain authoritative.
        }
    }
    restorePersistedLeadState() {
        try {
            const file = this.leadStateFilePath();
            let stat;
            try {
                stat = fs.lstatSync(file);
            }
            catch {
                return;
            }
            if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_LEAD_STATE_BYTES)
                return;
            let parsed;
            try {
                parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
            }
            catch {
                return;
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
                return;
            const data = parsed;
            if (data.version !== LEAD_STATE_VERSION)
                return;
            const rawWorkspace = data.workspacePath;
            if (typeof rawWorkspace !== 'string' || !rawWorkspace.trim())
                return;
            try {
                if (!fs.statSync(rawWorkspace).isDirectory())
                    return;
            }
            catch {
                return;
            }
            let ws;
            try {
                ws = this.ensureBridge(rawWorkspace);
            }
            catch {
                return;
            }
            const rawScopes = Array.isArray(data.scopes) ? data.scopes : [];
            for (const rawScope of rawScopes) {
                if (!rawScope || typeof rawScope !== 'object' || Array.isArray(rawScope))
                    continue;
                const s = rawScope;
                const primarySessionId = (0, types_1.normalizeSessionId)(s.primarySessionId);
                if (!primarySessionId || this.leadScopes.has(primarySessionId))
                    continue;
                const rawSessionIds = Array.isArray(s.sessionIds) ? s.sessionIds : [];
                const persistedIds = new Set();
                for (const rawSid of rawSessionIds) {
                    const sid = (0, types_1.normalizeSessionId)(rawSid);
                    if (sid)
                        persistedIds.add(sid);
                }
                if (!persistedIds.has(primarySessionId))
                    continue;
                const bossIds = new Set();
                for (const sid of persistedIds) {
                    try {
                        if (this.store.getEffectiveState(sid).architecture?.mode === 'boss')
                            bossIds.add(sid);
                    }
                    catch {
                        /* skip session that cannot be resolved */
                    }
                }
                if (!bossIds.has(primarySessionId) || bossIds.size === 0)
                    continue;
                const previousBySession = new Map();
                const rawPrev = Array.isArray(s.previousBySession) ? s.previousBySession : [];
                for (const rawEntry of rawPrev) {
                    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry))
                        continue;
                    const entry = rawEntry;
                    const sid = (0, types_1.normalizeSessionId)(entry.sessionId);
                    if (!sid || !bossIds.has(sid) || previousBySession.has(sid))
                        continue;
                    const prevArch = entry.previousArchitecture && typeof entry.previousArchitecture === 'object'
                        ? cloneArchitecture(entry.previousArchitecture)
                        : undefined;
                    const effArch = entry.effectiveArchitecture && typeof entry.effectiveArchitecture === 'object'
                        ? cloneArchitecture(entry.effectiveArchitecture)
                        : undefined;
                    previousBySession.set(sid, {
                        hadOverride: entry.hadOverride === true,
                        ...(prevArch ? { previousArchitecture: prevArch } : {}),
                        ...(effArch ? { effectiveArchitecture: effArch } : {}),
                    });
                }
                for (const sid of bossIds) {
                    if (!previousBySession.has(sid))
                        previousBySession.set(sid, { hadOverride: false });
                }
                const enteredAt = typeof s.enteredAt === 'number' && Number.isFinite(s.enteredAt) ? s.enteredAt : this.now();
                this.leadScopes.set(primarySessionId, {
                    primarySessionId,
                    sessionIds: bossIds,
                    workspacePath: ws,
                    enteredAt,
                    previousBySession,
                });
            }
            const rawPrevGlobal = data.previousGlobalArchitectureMode;
            if (typeof rawPrevGlobal === 'string') {
                const normalized = (0, types_1.normalizeAgentArchitectureMode)(rawPrevGlobal);
                if (normalized)
                    this.previousGlobalArchitectureMode = normalized;
            }
            if (!this.allowWriteEditsExplicit && typeof data.allowWriteEdits === 'boolean') {
                this.allowWriteEdits = data.allowWriteEdits;
                this.allowWriteEditsExplicit = data.allowWriteEditsExplicit === true;
                this.bridge?.setAllowWriteEdits(this.allowWriteEdits);
            }
            if (this.leadScopes.size > 0) {
                this.bridge?.enable();
            }
            this.persistLeadState();
        }
        catch {
            // Corrupt or unreadable lead state is ignored safely; never crash Hub startup.
        }
    }
    getManagerMode() {
        return this.allowUnattendedExecutor ? 'unattended_executor' : 'main_agent_required';
    }
    normalizeWorkspaceInput(workspacePathInput) {
        if (typeof workspacePathInput !== 'string' || !workspacePathInput.trim()) {
            throw makeErr('INVALID_WORKSPACE', 'workspacePath is required.', 400);
        }
        const resolved = path.resolve(workspacePathInput.trim());
        let canonical = resolved;
        try {
            const stat = fs.statSync(resolved);
            if (!stat.isDirectory()) {
                throw makeErr('INVALID_WORKSPACE', 'workspacePath must be an existing directory.', 400);
            }
            canonical = fs.realpathSync(resolved);
        }
        catch (err) {
            if (err.code && err.status === 400)
                throw err;
            throw makeErr('INVALID_WORKSPACE', 'workspacePath does not exist or is inaccessible.', 400);
        }
        return canonical;
    }
    ensureBridge(workspacePathInput) {
        const canonical = this.normalizeWorkspaceInput(workspacePathInput);
        let wasEnabled = false;
        if (this.workspacePath) {
            if (comparePaths(this.workspacePath, canonical) === 0) {
                return this.workspacePath;
            }
            const bridgeActive = Boolean(this.bridge?.getStatus().activeDirectiveId);
            const pendingOrClaimed = this.managerQueue
                ? this.managerQueue.list().filter((i) => i.status === 'pending' || i.status === 'claimed').length
                : 0;
            if (bridgeActive || pendingOrClaimed > 0) {
                throw makeErr('WORKSPACE_CONFLICT', 'Advisor coordinator has an active or pending directive in another workspace.', 409);
            }
            wasEnabled = Boolean(this.bridge?.getStatus().enabled);
            this.bridge?.disable();
            this.bridge = null;
            this.managerQueue = null;
            this.workspacePath = null;
            for (const scope of this.leadScopes.values()) {
                scope.workspacePath = canonical;
            }
        }
        const wsPath = canonical;
        const executor = (0, advisorExecutor_1.createAdvisorDirectiveExecutor)({
            store: this.store,
            workspacePath: wsPath,
            allowWriteEdits: () => this.allowWriteEdits,
            ...(this.env ? { env: this.env } : {}),
            ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
            ...(this.lock ? { lock: this.lock } : {}),
            ...(this.resolveDeps ? { resolveDeps: this.resolveDeps } : {}),
            now: this.now,
        });
        this.managerQueue = new advisorManager_1.AdvisorManagerQueue({
            workspacePath: wsPath,
            storeFilePath: this.managerStoreFilePath ?? path.join(this.hubDir, 'advisor-manager-queue.json'),
            now: this.now,
        });
        this.bridge = new advisorDirectiveBridge_1.AdvisorDirectiveBridge({
            workspacePath: wsPath,
            getHubState: () => this.store.getState(),
            getCurrentSnapshotHash: () => (0, advisorSnapshot_1.computeWorkspaceSnapshotHash)(wsPath),
            executeDirective: async (input) => {
                try {
                    const out = await executor(input);
                    this.recordExecution({
                        id: input.directive.directiveId,
                        status: out.ok ? 'COMPLETED' : 'FAILED',
                        ...(out.modifiedPaths && out.modifiedPaths.length > 0 ? { changedPaths: out.modifiedPaths } : {}),
                        ...(out.errorCode ? { failureCode: out.errorCode } : {}),
                        summary: (0, advisorFacts_1.redactAdvisorText)(out.summary ?? '', { workspacePath: wsPath, maxChars: 1000 }),
                        at: new Date(this.now()).toISOString(),
                    });
                    return out;
                }
                catch (err) {
                    this.recordExecution({
                        id: input.directive.directiveId,
                        status: 'FAILED',
                        failureCode: 'EXECUTION_EXCEPTION',
                        summary: (0, advisorFacts_1.redactAdvisorText)(err instanceof Error ? err.message : String(err), {
                            workspacePath: wsPath,
                            maxChars: 1000,
                        }),
                        at: new Date(this.now()).toISOString(),
                    });
                    throw err;
                }
            },
            ...(this.runtimeFilePath ? { runtimeFilePath: this.runtimeFilePath } : {}),
            ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
            now: this.now,
            allowWriteEdits: this.allowWriteEdits,
            processedFilePath: this.processedFilePath ?? path.join(this.hubDir, 'advisor-bridge-processed.json'),
            allowedSessionIds: () => this.getAllowedLeadSessionIdsOrNull(),
            shouldQueueDirective: (directive) => {
                if (this.allowUnattendedExecutor === true)
                    return false;
                if (this.allowDirectSimpleTasks === true && directive) {
                    const perm = String(directive.permissionMode || '').toLowerCase();
                    const chain = String(directive.chainId || '').toLowerCase();
                    const paths = Array.isArray(directive.allowedPaths) ? directive.allowedPaths : [];
                    const isReadOnlyPlan = perm === 'plan' && directive.allowShell !== true;
                    const isExplicitDirectSimple = chain.startsWith('hub-direct-') && directive.allowShell !== true && paths.length <= 2;
                    if (isReadOnlyPlan || isExplicitDirectSimple) {
                        return false;
                    }
                }
                return true;
            },
            queueDirective: async (input) => {
                try {
                    if (!this.managerQueue) {
                        return { ok: false, reason: 'Manager queue not initialized.' };
                    }
                    const item = this.managerQueue.enqueue(input.directive, {
                        factsSha256: this.lastFacts?.meta.factsSha256 ?? null,
                    });
                    return { ok: true, itemId: item.directiveId };
                }
                catch (err) {
                    return {
                        ok: false,
                        reason: (0, advisorFacts_1.redactAdvisorText)(err instanceof Error ? err.message : String(err), {
                            workspacePath: wsPath,
                            maxChars: 500,
                        }),
                    };
                }
            },
        });
        this.workspacePath = wsPath;
        if (wasEnabled && this.bridge) {
            this.bridge.enable();
            this.persistLeadState();
        }
        return wsPath;
    }
    requireInitialized() {
        if (!this.workspacePath || !this.bridge || !this.managerQueue) {
            throw makeErr('ADVISOR_NOT_INITIALIZED', 'Advisor coordinator is not initialized. Call lead/enter or enable with workspacePath first.', 409);
        }
        return { wsPath: this.workspacePath, bridge: this.bridge, queue: this.managerQueue };
    }
    recordExecution(entry) {
        this.recentExecutions.unshift(entry);
        if (this.recentExecutions.length > MAX_RECENT_EXECUTIONS) {
            this.recentExecutions.length = MAX_RECENT_EXECUTIONS;
        }
    }
    recordExecutionIfMissing(entry) {
        const exists = this.recentExecutions.some((item) => item.id === entry.id && item.status === entry.status);
        if (!exists)
            this.recordExecution(entry);
    }
    requireValidSessionId(raw) {
        if (typeof raw !== 'string' || !raw.trim()) {
            throw makeErr('SESSION_REQUIRED', 'sessionId is required.', 400);
        }
        const normalized = (0, types_1.normalizeSessionId)(raw);
        if (!normalized) {
            throw makeErr('INVALID_SESSION', 'Invalid sessionId.', 400);
        }
        return normalized;
    }
    findScopeForSession(sessionId) {
        for (const scope of this.leadScopes.values()) {
            if (scope.sessionIds.has(sessionId))
                return scope;
        }
        return undefined;
    }
    getAllowedLeadSessionIdsOrNull() {
        if (this.leadScopes.size === 0)
            return null;
        const out = new Set();
        for (const scope of this.leadScopes.values()) {
            for (const sid of scope.sessionIds)
                out.add(sid);
        }
        return Array.from(out);
    }
    isSessionInAnyLeadScope(sessionId) {
        return this.findScopeForSession(sessionId) !== undefined;
    }
    defaultLeadSessionId() {
        if (this.leadScopes.size !== 1)
            return undefined;
        return this.leadScopes.values().next().value?.primarySessionId;
    }
    resolveSessionForFacts(sessionIdInput) {
        if (sessionIdInput !== undefined && sessionIdInput !== null && sessionIdInput !== '') {
            const normalized = this.requireValidSessionId(sessionIdInput);
            if (this.leadScopes.size > 0 && !this.isSessionInAnyLeadScope(normalized)) {
                throw makeErr('SESSION_OUT_OF_SCOPE', 'Session is outside the active Gemini-lead scope.', 403);
            }
            return normalized;
        }
        if (this.leadScopes.size > 0) {
            const fallback = this.defaultLeadSessionId();
            if (fallback)
                return fallback;
            throw makeErr('SESSION_REQUIRED', 'sessionId is required while multiple lead scopes are active.', 400);
        }
        return undefined;
    }
    assertWorkspaceArgMatches(workspacePathInput, expected) {
        if (workspacePathInput === undefined || workspacePathInput === null || workspacePathInput === '')
            return;
        if (typeof workspacePathInput !== 'string') {
            throw makeErr('INVALID_WORKSPACE', 'workspacePath must be a string.', 400);
        }
        const resolved = path.resolve(workspacePathInput.trim());
        let canonical = resolved;
        try {
            canonical = fs.realpathSync(resolved);
        }
        catch {
            // Keep resolved path if directory was removed.
        }
        if (comparePaths(canonical, expected) !== 0) {
            throw makeErr('WORKSPACE_CONFLICT', 'workspacePath does not match the active advisor workspace.', 409);
        }
    }
    getGlobalArchitectureMode() {
        return (0, types_1.normalizeAgentArchitectureMode)(this.store.getPublicSnapshot().state.architecture?.mode);
    }
    /** Gemini Lead is orthogonal to execution architecture: never overwrite global architecture mode. */
    ensureGlobalBossMode() {
        /* intentionally no-op: Gemini Lead overlays directives without mutating global architecture */
    }
    capturePreviousArchitecture(sessionId) {
        const settings = this.store.getSessionSettings(sessionId);
        const arch = settings?.architecture;
        const effective = cloneArchitecture(this.store.getEffectiveState(sessionId).architecture);
        if (arch === undefined || arch === null) {
            return {
                hadOverride: false,
                ...(effective ? { effectiveArchitecture: effective } : {}),
            };
        }
        const cloned = cloneArchitecture(arch);
        return {
            hadOverride: true,
            ...(cloned ? { previousArchitecture: cloned } : {}),
            ...(effective ? { effectiveArchitecture: effective } : {}),
        };
    }
    previousPayload(sessionId, record) {
        const effective = record.effectiveArchitecture ??
            cloneArchitecture(this.store.getEffectiveState(sessionId).architecture) ??
            { mode: 'demiurge' };
        return {
            sessionId,
            hadOverride: record.hadOverride,
            sessionArchitecture: record.previousArchitecture ? cloneArchitecture(record.previousArchitecture) : null,
            effectiveArchitecture: effective,
        };
    }
    publicScope(scope) {
        return {
            primarySessionId: scope.primarySessionId,
            allowedSessionIds: Array.from(scope.sessionIds),
            enteredAt: new Date(scope.enteredAt).toISOString(),
            workspaceId: (0, advisorSnapshot_1.computeWorkspaceId)(scope.workspacePath),
        };
    }
    ensureSoloPermits(sessionId, workspacePath) {
        const effective = this.store.getEffectiveState(sessionId);
        const dirs = [workspacePath];
        if (effective.architecture?.mode === 'solo' ||
            (0, contractV1_1.isSoloModeActive)({ env: this.env ?? process.env, dirs })) {
            throw makeErr('SOLO_MODE_ACTIVE', 'Solo mode is active; Gemini lead mode cannot be entered.', 409);
        }
    }
    // ---------------------------------------------------------------------------
    // Status / facts / polling
    // ---------------------------------------------------------------------------
    getStatus() {
        return this.getSnapshotSummary();
    }
    getSnapshotSummary() {
        const ws = this.workspacePath;
        const bridgeStatus = this.bridge ? this.bridge.getStatus() : defaultBridgeStatus(this.allowWriteEdits);
        const counts = this.managerQueue ? this.managerQueue.counts() : { pending: 0, claimed: 0, terminal: 0 };
        let pendingItems = [];
        if (this.managerQueue) {
            const allowed = this.getAllowedLeadSessionIdsOrNull();
            const filter = allowed ? new Set(allowed) : null;
            try {
                pendingItems = this.managerQueue.list({ sessionIds: filter, includeTerminal: false, limit: 5 });
            }
            catch {
                pendingItems = [];
            }
        }
        const leadScopes = Array.from(this.leadScopes.values()).map((scope) => this.publicScope(scope));
        return {
            initialized: Boolean(ws && this.bridge),
            enabled: bridgeStatus.enabled,
            connected: bridgeStatus.connected,
            state: bridgeStatus.state,
            workspaceId: ws ? (0, advisorSnapshot_1.computeWorkspaceId)(ws) : null,
            allowWriteEdits: bridgeStatus.allowWriteEdits,
            maxHops: bridgeStatus.maxHops,
            allowUnattendedExecutor: this.allowUnattendedExecutor,
            managerMode: this.getManagerMode(),
            consecutiveFailures: bridgeStatus.consecutiveFailures,
            processedCount: bridgeStatus.processedCount,
            activeDirectiveId: bridgeStatus.activeDirectiveId,
            lastError: bridgeStatus.lastError
                ? (0, advisorFacts_1.redactAdvisorText)(bridgeStatus.lastError, { workspacePath: ws ?? undefined, maxChars: 400 })
                : null,
            lastSnapshotDriftWarning: bridgeStatus.lastSnapshotDriftWarning
                ? (0, advisorFacts_1.redactAdvisorText)(bridgeStatus.lastSnapshotDriftWarning, {
                    workspacePath: ws ?? undefined,
                    maxChars: 400,
                })
                : null,
            lastReport: bridgeStatus.lastReport
                ? {
                    directiveId: bridgeStatus.lastReport.directiveId,
                    status: bridgeStatus.lastReport.status,
                    at: bridgeStatus.lastReport.at,
                }
                : null,
            lastFactsPushAt: this.lastFactsPushAt ? new Date(this.lastFactsPushAt).toISOString() : null,
            lastFactsPushError: this.lastFactsPushError,
            facts: this.lastFacts
                ? {
                    factsId: this.lastFacts.meta.factsId,
                    factsSha256: this.lastFacts.meta.factsSha256,
                    generatedAt: this.lastFacts.meta.generatedAt,
                    ttlSec: this.lastFacts.meta.ttlSec,
                }
                : null,
            leadActive: this.leadScopes.size > 0,
            leadScopes,
            manager: counts,
            pendingManagerItems: pendingItems,
            pendingManagerCount: counts.pending + counts.claimed,
            pendingConfirmationItems: this.pendingConfirmationItems.slice(0, 10),
        };
    }
    getFacts(opts = {}) {
        const { wsPath, bridge } = this.requireInitialized();
        const sessionId = this.resolveSessionForFacts(opts.sessionId);
        const facts = (0, advisorFacts_1.buildBossFacts)({
            workspacePath: wsPath,
            ...(sessionId ? { sessionId } : {}),
            store: this.store,
            bridgeStatus: bridge.getStatus(),
            instance: this.instance,
            recentExecutions: this.recentExecutions.slice(0, MAX_RECENT_EXECUTIONS),
            now: this.now(),
            ...(this.env ? { env: this.env } : {}),
            allowUnattendedExecutor: this.allowUnattendedExecutor,
            managerMode: this.getManagerMode(),
        });
        this.lastFacts = facts;
        return facts;
    }
    async pushFacts(opts = {}) {
        const facts = opts.facts ?? this.getFacts(opts.sessionId ? { sessionId: opts.sessionId } : {});
        const runtime = (0, advisorDirectiveBridge_1.discoverAdvisorRuntime)(this.runtimeFilePath);
        if (!runtime) {
            this.bridge?.markConnected(false);
            this.lastFactsPushError = 'Advisor daemon runtime unavailable.';
            return {
                ok: false,
                factsId: facts.meta.factsId,
                factsSha256: facts.meta.factsSha256,
                code: 'ADVISOR_UNAVAILABLE',
            };
        }
        const fetchImpl = this.fetchImpl ?? fetch;
        let reachedDaemon = false;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), exports.ADVISOR_FACTS_PUSH_TIMEOUT_MS);
        try {
            const resp = await fetchImpl(`${runtime.baseUrl}/api/v1/directives/facts`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${runtime.localToken}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify(facts),
                signal: controller.signal,
            });
            reachedDaemon = true;
            this.bridge?.markConnected(true);
            if (resp.ok !== true) {
                throw new Error(`HTTP ${resp.status}`);
            }
            this.lastFactsPushAt = this.now();
            this.lastFactsPushError = null;
            return {
                ok: true,
                factsId: facts.meta.factsId,
                factsSha256: facts.meta.factsSha256,
                status: resp.status,
            };
        }
        catch (err) {
            if (!reachedDaemon)
                this.bridge?.markConnected(false);
            const message = (0, advisorFacts_1.redactAdvisorText)(err instanceof Error ? err.message : String(err), {
                workspacePath: this.workspacePath ?? undefined,
                maxChars: 300,
            });
            this.lastFactsPushError = message;
            return {
                ok: false,
                factsId: facts.meta.factsId,
                factsSha256: facts.meta.factsSha256,
                code: 'FACTS_PUSH_FAILED',
                error: message,
            };
        }
        finally {
            clearTimeout(timer);
        }
    }
    async pollOnce(opts = {}) {
        if (opts.workspacePath)
            this.ensureBridge(opts.workspacePath);
        if (!this.bridge) {
            throw makeErr('ADVISOR_NOT_INITIALIZED', 'Advisor coordinator is not initialized. Call lead/enter or enable with workspacePath first.', 409);
        }
        const result = await this.bridge.pollOnce();
        try {
            const inboxRes = await this.bridge.listPendingConfirmationDirectives();
            if (inboxRes.ok) {
                this.pendingConfirmationItems = inboxRes.items;
            }
        }
        catch {
            /* best-effort pending proposal refresh */
        }
        let factsPushed;
        const terminalHandled = Boolean(result.handled &&
            result.directiveId &&
            (result.status === 'COMPLETED' || result.status === 'FAILED' || result.status === 'ABORTED'));
        if (terminalHandled && result.directiveId) {
            this.recordExecutionIfMissing({
                id: result.directiveId,
                status: result.status ?? 'FAILED',
                ...(result.code ? { failureCode: result.code } : {}),
                at: new Date(this.now()).toISOString(),
            });
        }
        const factsStale = !this.lastFactsPushAt ||
            this.now() - this.lastFactsPushAt >= Math.floor((advisorFacts_1.ADVISOR_FACTS_TTL_SEC * 1000) / 2);
        if (terminalHandled || factsStale) {
            const resolvedSession = opts.sessionId
                ? this.resolveSessionForFacts(opts.sessionId)
                : this.defaultLeadSessionId();
            const shouldPush = terminalHandled
                ? this.leadScopes.size === 0 || Boolean(resolvedSession) || !opts.sessionId
                : true;
            if (shouldPush) {
                try {
                    const pushed = await this.pushFacts(resolvedSession ? { sessionId: resolvedSession } : {});
                    factsPushed = pushed.ok;
                }
                catch {
                    factsPushed = false;
                }
            }
        }
        return {
            ok: true,
            handled: result.handled,
            directiveId: result.directiveId ?? null,
            status: result.status ?? 'NOOP',
            code: result.code ?? null,
            ...(factsPushed !== undefined ? { factsPushed } : {}),
        };
    }
    /** REQ-047 — local HUD one-click user confirmation & release, followed by immediate pollOnce. */
    async confirmDirective(directiveId) {
        if (!this.bridge) {
            return { ok: false, directiveId, code: 'BRIDGE_NOT_INITIALIZED', error: 'Advisor bridge is not initialized.' };
        }
        const res = await this.bridge.confirmDirective(directiveId);
        if (res.ok) {
            this.pendingConfirmationItems = this.pendingConfirmationItems.filter((item) => item.directiveId !== directiveId);
            try {
                await this.pollOnce();
            }
            catch {
                /* best-effort immediate poll after release */
            }
        }
        return {
            ok: res.ok,
            directiveId,
            ...(res.status ? { status: res.status } : {}),
            ...(res.code ? { code: res.code } : {}),
            ...(res.error ? { error: res.error } : {}),
        };
    }
    /** REQ-047 — local HUD one-click user rejection of a pending directive proposal. */
    async rejectDirective(directiveId) {
        if (!this.bridge) {
            return { ok: false, directiveId, code: 'BRIDGE_NOT_INITIALIZED', error: 'Advisor bridge is not initialized.' };
        }
        const res = await this.bridge.rejectDirective(directiveId);
        if (res.ok) {
            this.pendingConfirmationItems = this.pendingConfirmationItems.filter((item) => item.directiveId !== directiveId);
        }
        return {
            ok: res.ok,
            directiveId,
            ...(res.status ? { status: res.status } : {}),
            ...(res.code ? { code: res.code } : {}),
            ...(res.error ? { error: res.error } : {}),
        };
    }
    wake(opts = {}) {
        if (opts.workspacePath)
            this.ensureBridge(opts.workspacePath);
        if (!this.bridge) {
            throw makeErr('ADVISOR_NOT_INITIALIZED', 'Advisor coordinator is not initialized.', 409);
        }
        const status = this.bridge.getStatus();
        if (!status.enabled) {
            return { ok: true, woke: false, directiveId: opts.directiveId ?? null, reason: 'bridge_disabled' };
        }
        if (status.state === 'paused_kill_switch') {
            return { ok: true, woke: false, directiveId: opts.directiveId ?? null, reason: 'kill_switch_active' };
        }
        if (this.wakeInFlight) {
            return { ok: true, woke: false, directiveId: opts.directiveId ?? null, reason: 'already_running' };
        }
        const run = this.pollOnce({
            ...(opts.workspacePath ? { workspacePath: opts.workspacePath } : {}),
        })
            .then(() => undefined, () => undefined)
            .finally(() => {
            if (this.wakeInFlight === run)
                this.wakeInFlight = null;
        });
        this.wakeInFlight = run;
        return { ok: true, woke: true, directiveId: opts.directiveId ?? null };
    }
    enable(opts = {}) {
        if (opts.workspacePath) {
            this.ensureBridge(opts.workspacePath);
        }
        else if (!this.workspacePath && this.bridge === null) {
            throw makeErr('ADVISOR_NOT_INITIALIZED', 'workspacePath is required to initialize the advisor bridge.', 409);
        }
        const { bridge } = this.requireInitialized();
        bridge.enable();
        return { ok: true, status: this.getSnapshotSummary() };
    }
    disable() {
        this.bridge?.disable();
        return { ok: true, status: this.getSnapshotSummary() };
    }
    setAllowWriteEdits(enabled) {
        this.allowWriteEdits = Boolean(enabled);
        this.allowWriteEditsExplicit = true;
        this.bridge?.setAllowWriteEdits(this.allowWriteEdits);
        this.persistLeadState();
        return { ok: true, allowWriteEdits: this.allowWriteEdits, status: this.getSnapshotSummary() };
    }
    emergencyStop(reason) {
        this.bridge?.emergencyStop(reason && reason.trim() ? reason.trim() : 'Emergency stop requested');
        return { ok: true, status: this.getSnapshotSummary() };
    }
    // ---------------------------------------------------------------------------
    // Gemini-lead session-scoped BOSS activation
    // ---------------------------------------------------------------------------
    async leadEnter(input) {
        const sessionId = this.requireValidSessionId(input.sessionId);
        const canonical = this.normalizeWorkspaceInput(input.workspacePath);
        this.ensureSoloPermits(sessionId, canonical);
        const ws = this.ensureBridge(canonical);
        const { bridge } = this.requireInitialized();
        if (!this.allowWriteEditsExplicit && !this.allowWriteEdits) {
            this.allowWriteEdits = true;
            bridge.setAllowWriteEdits(true);
        }
        if (this.leadScopes.size === 0) {
            this.previousGlobalArchitectureMode = this.getGlobalArchitectureMode();
        }
        this.ensureGlobalBossMode();
        const existingScope = this.findScopeForSession(sessionId);
        if (existingScope) {
            const prevRecord = existingScope.previousBySession.get(sessionId) ?? this.capturePreviousArchitecture(sessionId);
            bridge.enable();
            this.persistLeadState();
            const facts = this.getFacts({ sessionId });
            const pushed = await this.pushFacts({ sessionId, facts });
            const currentMode = this.store.getEffectiveState(sessionId).architecture?.mode ?? 'demiurge';
            return {
                ok: true,
                sessionId,
                workspaceId: (0, advisorSnapshot_1.computeWorkspaceId)(ws),
                architectureMode: currentMode,
                bridgeEnabled: bridge.getStatus().enabled,
                factsId: facts.meta.factsId,
                factsSha256: facts.meta.factsSha256,
                factsPushed: pushed.ok,
                previousArchitecture: this.previousPayload(sessionId, prevRecord),
                scope: this.publicScope(existingScope),
            };
        }
        const prevRecord = this.capturePreviousArchitecture(sessionId);
        const scope = {
            primarySessionId: sessionId,
            sessionIds: new Set([sessionId]),
            workspacePath: ws,
            enteredAt: this.now(),
            previousBySession: new Map([[sessionId, prevRecord]]),
        };
        this.leadScopes.set(sessionId, scope);
        bridge.enable();
        this.persistLeadState();
        const facts = this.getFacts({ sessionId });
        const pushed = await this.pushFacts({ sessionId, facts });
        const currentMode = this.store.getEffectiveState(sessionId).architecture?.mode ?? 'demiurge';
        return {
            ok: true,
            sessionId,
            workspaceId: (0, advisorSnapshot_1.computeWorkspaceId)(ws),
            architectureMode: currentMode,
            bridgeEnabled: bridge.getStatus().enabled,
            factsId: facts.meta.factsId,
            factsSha256: facts.meta.factsSha256,
            factsPushed: pushed.ok,
            previousArchitecture: this.previousPayload(sessionId, prevRecord),
            scope: this.publicScope(scope),
        };
    }
    leadRegisterFork(input) {
        const parent = this.requireValidSessionId(input.parentSessionId);
        const fork = this.requireValidSessionId(input.forkSessionId);
        if (parent === fork) {
            throw makeErr('INVALID_SESSION', 'forkSessionId must differ from parentSessionId.', 400);
        }
        const { wsPath } = this.requireInitialized();
        this.assertWorkspaceArgMatches(input.workspacePath, wsPath);
        const parentScope = this.findScopeForSession(parent);
        if (!parentScope) {
            throw makeErr('LEAD_SCOPE_NOT_FOUND', 'Parent session is not in an active Gemini-lead scope.', 409);
        }
        this.ensureSoloPermits(fork, wsPath);
        this.ensureGlobalBossMode();
        const existingScope = this.findScopeForSession(fork);
        if (existingScope) {
            if (existingScope !== parentScope) {
                throw makeErr('SESSION_SCOPE_CONFLICT', 'Fork session belongs to a different lead scope.', 409);
            }
            const prevRecord = existingScope.previousBySession.get(fork) ?? this.capturePreviousArchitecture(fork);
            if (this.store.getEffectiveState(fork).architecture?.mode !== 'boss') {
                this.store.setSessionArchitectureOverride(fork, { mode: 'boss' });
            }
            this.persistLeadState();
            return {
                ok: true,
                parentSessionId: parent,
                forkSessionId: fork,
                alreadyRegistered: true,
                workspaceId: (0, advisorSnapshot_1.computeWorkspaceId)(wsPath),
                previousArchitecture: this.previousPayload(fork, prevRecord),
                scope: this.publicScope(existingScope),
            };
        }
        const prevRecord = this.capturePreviousArchitecture(fork);
        this.store.setSessionArchitectureOverride(fork, { mode: 'boss' });
        parentScope.sessionIds.add(fork);
        parentScope.previousBySession.set(fork, prevRecord);
        this.persistLeadState();
        return {
            ok: true,
            parentSessionId: parent,
            forkSessionId: fork,
            alreadyRegistered: false,
            workspaceId: (0, advisorSnapshot_1.computeWorkspaceId)(wsPath),
            previousArchitecture: this.previousPayload(fork, prevRecord),
            scope: this.publicScope(parentScope),
        };
    }
    async leadExit(input) {
        const sessionId = this.requireValidSessionId(input.sessionId);
        const restoreArchitecture = input.restoreArchitecture !== false;
        const scope = this.findScopeForSession(sessionId);
        const workspaceId = scope
            ? (0, advisorSnapshot_1.computeWorkspaceId)(scope.workspacePath)
            : this.workspacePath
                ? (0, advisorSnapshot_1.computeWorkspaceId)(this.workspacePath)
                : null;
        if (!scope) {
            let restored = false;
            let recoveredFromSnapshot = false;
            if (restoreArchitecture && input.previousArchitecture && typeof input.previousArchitecture === 'object') {
                const snapshot = input.previousArchitecture;
                const current = this.store.getSessionSettings(sessionId);
                if (current?.architecture?.mode === 'boss') {
                    if (snapshot.hadOverride === true && snapshot.architecture) {
                        this.store.setSessionArchitectureOverride(sessionId, snapshot.architecture);
                    }
                    else {
                        this.store.setSessionArchitectureOverride(sessionId, null);
                    }
                    restored = true;
                    recoveredFromSnapshot = true;
                    if (this.leadScopes.size === 0) {
                        if (this.getGlobalArchitectureMode() === 'boss') {
                            this.store.setArchitectureMode('demiurge');
                        }
                        this.previousGlobalArchitectureMode = null;
                        this.bridge?.emergencyStop('Gemini lead scope exited');
                        this.bridge?.disable();
                    }
                }
            }
            return {
                ok: true,
                restored,
                restoredSessions: restored ? [sessionId] : [],
                ...(recoveredFromSnapshot ? { recoveredFromSnapshot: true } : {}),
                bridgeEnabled: this.bridge?.getStatus().enabled ?? false,
                activeScopes: this.leadScopes.size,
                workspaceId,
            };
        }
        if (this.workspacePath) {
            this.assertWorkspaceArgMatches(input.workspacePath, this.workspacePath);
        }
        const exiting = [];
        if (sessionId === scope.primarySessionId) {
            exiting.push(...scope.sessionIds);
            this.leadScopes.delete(scope.primarySessionId);
        }
        else {
            exiting.push(sessionId);
            scope.sessionIds.delete(sessionId);
            scope.previousBySession.delete(sessionId);
            if (scope.sessionIds.size === 0) {
                this.leadScopes.delete(scope.primarySessionId);
            }
        }
        const restoredSessions = [];
        if (restoreArchitecture) {
            for (const sid of exiting) {
                const prev = scope.previousBySession.get(sid);
                const current = this.store.getSessionSettings(sid);
                if (current?.architecture?.mode !== 'boss')
                    continue;
                if (prev?.hadOverride && prev.previousArchitecture) {
                    this.store.setSessionArchitectureOverride(sid, cloneArchitecture(prev.previousArchitecture));
                }
                else {
                    this.store.setSessionArchitectureOverride(sid, null);
                }
                restoredSessions.push(sid);
            }
        }
        if (this.managerQueue) {
            const aborted = this.managerQueue.abortScope(new Set(exiting));
            for (const item of aborted) {
                if (!this.bridge)
                    continue;
                try {
                    await this.bridge.sendDirectiveReport(item.directiveId, {
                        status: 'ABORTED',
                        code: 'LEAD_EXITED',
                        summary: 'Gemini lead scope exited before this directive completed.',
                    });
                }
                catch {
                    // Best-effort report for aborted queued work items.
                }
            }
        }
        if (this.leadScopes.size === 0) {
            if (restoreArchitecture && this.getGlobalArchitectureMode() === 'boss' && this.previousGlobalArchitectureMode) {
                this.store.setArchitectureMode(this.previousGlobalArchitectureMode);
            }
            this.previousGlobalArchitectureMode = null;
            this.bridge?.emergencyStop('Gemini lead scope exited');
            this.bridge?.disable();
        }
        this.persistLeadState();
        return {
            ok: true,
            restored: restoredSessions.length > 0,
            restoredSessions,
            bridgeEnabled: this.bridge?.getStatus().enabled ?? false,
            activeScopes: this.leadScopes.size,
            workspaceId,
        };
    }
    // ---------------------------------------------------------------------------
    // Middle-manager queue endpoints (Antigravity main agent)
    // ---------------------------------------------------------------------------
    resolveManagerScope(sessionIdInput, opts) {
        const hasRaw = typeof sessionIdInput === 'string' && sessionIdInput.trim().length > 0 ? true : sessionIdInput !== undefined && sessionIdInput !== null && sessionIdInput !== '';
        if (hasRaw) {
            const sessionId = this.requireValidSessionId(sessionIdInput);
            if (this.leadScopes.size > 0) {
                const scope = this.findScopeForSession(sessionId);
                if (!scope) {
                    throw makeErr('SESSION_OUT_OF_SCOPE', 'Session is outside the active Gemini-lead scope.', 403);
                }
                if (opts.item) {
                    if (opts.item.sessionId) {
                        if (!scope.sessionIds.has(opts.item.sessionId)) {
                            throw makeErr('SESSION_OUT_OF_SCOPE', 'Manager item belongs to a different session scope.', 403);
                        }
                    }
                    else if (scope.primarySessionId !== sessionId) {
                        throw makeErr('SESSION_OUT_OF_SCOPE', 'Unscoped manager item can only be handled by the primary lead session.', 403);
                    }
                }
                return { sessionId, filterSessions: new Set(scope.sessionIds), scope };
            }
            return { sessionId, filterSessions: new Set([sessionId]) };
        }
        if (opts.requireSession) {
            throw makeErr('SESSION_REQUIRED', 'sessionId is required.', 400);
        }
        if (this.leadScopes.size > 0) {
            if (this.leadScopes.size === 1 && opts.allowSoleFallback !== false) {
                const scope = this.leadScopes.values().next().value;
                return {
                    sessionId: scope.primarySessionId,
                    filterSessions: new Set(scope.sessionIds),
                    scope,
                };
            }
            throw makeErr('SESSION_REQUIRED', 'sessionId is required while multiple lead scopes are active.', 400);
        }
        return { filterSessions: null };
    }
    hasClaimedManagerDirective(sessionId) {
        try {
            if (!this.workspacePath || !this.managerQueue)
                return false;
            const hasRaw = typeof sessionId === 'string' && sessionId.trim().length > 0;
            let filterSessions = null;
            if (hasRaw) {
                const normalized = (0, types_1.normalizeSessionId)(sessionId);
                if (!normalized)
                    return false;
                const resolved = this.resolveManagerScope(normalized, { requireSession: true });
                filterSessions = resolved.filterSessions;
            }
            else if (this.leadScopes.size === 1) {
                const resolved = this.resolveManagerScope(null, {
                    requireSession: false,
                    allowSoleFallback: true,
                });
                filterSessions = resolved.filterSessions;
            }
            else if (this.leadScopes.size > 1) {
                return false;
            }
            const items = this.managerQueue.list({
                sessionIds: filterSessions,
                includeTerminal: false,
                limit: 100,
            });
            const claimed = items.filter((item) => item.status === 'claimed');
            if (hasRaw)
                return claimed.length > 0;
            return claimed.length === 1;
        }
        catch {
            return false;
        }
    }
    getManagerInbox(opts = {}) {
        const { wsPath, queue } = this.requireInitialized();
        const resolved = this.resolveManagerScope(opts.sessionId, {
            requireSession: false,
            allowSoleFallback: true,
        });
        const items = queue.list({
            sessionIds: resolved.filterSessions,
            includeTerminal: false,
            limit: 50,
        });
        return {
            ok: true,
            workspaceId: (0, advisorSnapshot_1.computeWorkspaceId)(wsPath),
            items,
            counts: queue.counts(),
            managerMode: this.getManagerMode(),
            leadScoped: this.leadScopes.size > 0,
        };
    }
    claimManagerItem(input) {
        const { queue } = this.requireInitialized();
        if (typeof input.directiveId !== 'string' || !input.directiveId.trim()) {
            throw makeErr('INVALID_DIRECTIVE', 'directiveId is required.', 400);
        }
        const directiveId = input.directiveId.trim();
        const item = queue.get(directiveId);
        if (!item) {
            throw makeErr('MANAGER_ITEM_NOT_FOUND', `Manager work item not found: ${directiveId}`, 404);
        }
        const resolved = this.resolveManagerScope(input.sessionId, { requireSession: true, item });
        const caller = resolved.sessionId;
        const claimed = queue.claim(directiveId, caller);
        const counts = queue.counts();
        const facts = this.lastFacts
            ? { factsId: this.lastFacts.meta.factsId, factsSha256: this.lastFacts.meta.factsSha256 }
            : null;
        return { ok: true, item: claimed, counts, facts };
    }
    normalizeModifiedPaths(raw, item, workspaceRoot) {
        if (raw === undefined || raw === null)
            return undefined;
        if (!Array.isArray(raw)) {
            throw makeErr('INVALID_PATHS', 'modifiedPaths must be an array of workspace-relative paths.', 400);
        }
        if (raw.length === 0)
            return [];
        if (item.permissionMode === 'plan') {
            throw makeErr('PLAN_MODE_WRITE_FORBIDDEN', 'plan directives may not report modifiedPaths.', 409);
        }
        const cleaned = [];
        for (const entry of raw) {
            if (typeof entry !== 'string' || !entry.trim()) {
                throw makeErr('INVALID_PATHS', 'modifiedPaths must contain non-empty relative path strings.', 400);
            }
            const rawPath = entry.trim();
            const slashNorm = rawPath.replace(/\\/g, '/');
            if (path.isAbsolute(rawPath) ||
                /^[A-Za-z]:\//.test(slashNorm) ||
                slashNorm.startsWith('/')) {
                throw makeErr('FORBIDDEN_PATH', 'modifiedPaths must be workspace-relative.', 400);
            }
            const resolved = path.resolve(workspaceRoot, rawPath);
            if (!isPathInsideWorkspace(resolved, workspaceRoot)) {
                throw makeErr('FORBIDDEN_PATH', 'modifiedPaths escapes the workspace root.', 400);
            }
            if ((0, advisorDirectiveBridge_1.isForbiddenDirectivePath)(rawPath, workspaceRoot)) {
                throw makeErr('FORBIDDEN_PATH', 'modifiedPaths contains a forbidden path.', 400);
            }
            const rel = path.relative(workspaceRoot, resolved).replace(/\\/g, '/');
            if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
                throw makeErr('FORBIDDEN_PATH', 'modifiedPaths must stay inside the workspace.', 400);
            }
            if (item.writeDomain && item.writeDomain !== '.' && !(0, advisorExecutor_1.isRelativePathWithin)(rel, item.writeDomain)) {
                throw makeErr('WRITE_DOMAIN_VIOLATION', `modifiedPath ${rel} is outside directive writeDomain.`, 403);
            }
            if (item.allowedPaths.length > 0 &&
                !item.allowedPaths.some((allowed) => (0, advisorExecutor_1.isRelativePathWithin)(rel, allowed))) {
                throw makeErr('ALLOWED_PATHS_VIOLATION', `modifiedPath ${rel} is outside directive allowedPaths.`, 403);
            }
            if (!cleaned.includes(rel))
                cleaned.push(rel);
        }
        return cleaned;
    }
    async reportManagerItem(input) {
        const { wsPath, bridge, queue } = this.requireInitialized();
        if (typeof input.directiveId !== 'string' || !input.directiveId.trim()) {
            throw makeErr('INVALID_DIRECTIVE', 'directiveId is required.', 400);
        }
        const directiveId = input.directiveId.trim();
        const status = input.status;
        if (status !== 'COMPLETED' && status !== 'FAILED' && status !== 'ABORTED') {
            throw makeErr('INVALID_REPORT_STATUS', 'status must be COMPLETED, FAILED, or ABORTED.', 400);
        }
        const item = queue.get(directiveId);
        if (!item) {
            throw makeErr('MANAGER_ITEM_NOT_FOUND', `Manager work item not found: ${directiveId}`, 404);
        }
        if (item.status === 'completed' || item.status === 'failed' || item.status === 'aborted') {
            throw makeErr('MANAGER_ITEM_TERMINAL', `Manager work item ${directiveId} is already terminal.`, 409);
        }
        if (item.status === 'pending' || !item.claimedBy) {
            throw makeErr('MANAGER_ITEM_NOT_CLAIMED', `Manager work item ${directiveId} must be claimed before reporting.`, 409);
        }
        const resolved = this.resolveManagerScope(input.sessionId, { requireSession: true, item });
        const caller = resolved.sessionId;
        queue.assertClaimOwner(directiveId, caller);
        const rawSummary = input.summary === undefined || input.summary === null ? '' : input.summary;
        if (typeof rawSummary !== 'string') {
            throw makeErr('INVALID_REPORT_SUMMARY', 'summary must be a string.', 400);
        }
        const cleanSummary = (0, advisorFacts_1.redactAdvisorText)(rawSummary, {
            workspacePath: wsPath,
            maxChars: MAX_REPORT_SUMMARY_CHARS,
        });
        const cleanPaths = this.normalizeModifiedPaths(input.modifiedPaths, item, wsPath);
        const rawCode = typeof input.code === 'string' && input.code.trim()
            ? (0, advisorFacts_1.redactAdvisorText)(input.code.trim(), { workspacePath: wsPath, maxChars: 120 })
            : undefined;
        const reportPayload = {
            status,
            ...(rawCode ? { code: rawCode } : {}),
            summary: cleanSummary,
            ...(cleanPaths !== undefined ? { modifiedPaths: cleanPaths } : {}),
        };
        const delivered = await bridge.sendDirectiveReport(directiveId, reportPayload);
        if (!delivered) {
            throw makeErr('REPORT_DELIVERY_FAILED', 'Failed to deliver report to the Gemini-Advisor daemon; manager work item remains claimed.', 502);
        }
        const updated = queue.markReported(directiveId, caller, reportPayload);
        this.recordExecution({
            id: directiveId,
            status,
            ...(cleanPaths && cleanPaths.length > 0 ? { changedPaths: cleanPaths } : {}),
            ...(rawCode ? { failureCode: rawCode } : {}),
            summary: cleanSummary.slice(0, 1000),
            at: new Date(this.now()).toISOString(),
        });
        let facts = null;
        let factsPushed = false;
        try {
            facts = this.getFacts({ sessionId: caller });
            const pushed = await this.pushFacts({ sessionId: caller, facts });
            factsPushed = pushed.ok;
        }
        catch {
            facts = null;
        }
        return {
            ok: true,
            reported: true,
            item: queue.toPublic(updated),
            counts: queue.counts(),
            factsId: facts?.meta.factsId ?? null,
            factsSha256: facts?.meta.factsSha256 ?? null,
            factsPushed,
        };
    }
    stop() {
        try {
            this.bridge?.emergencyStop('Hub runtime stopped');
            this.bridge?.disable();
        }
        catch {
            // Best-effort shutdown.
        }
    }
}
exports.AdvisorCoordinator = AdvisorCoordinator;
//# sourceMappingURL=advisorCoordinator.js.map