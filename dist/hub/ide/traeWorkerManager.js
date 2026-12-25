"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.TRAE_DEFAULT_MCP_PORT = exports.TRAE_DEFAULT_CDP_PORT = exports.TraeWorkerManager = void 0;
exports.formatTraeSubmissionText = formatTraeSubmissionText;
const node_child_process_1 = require("node:child_process");
const node_path_1 = __importDefault(require("node:path"));
const types_1 = require("./types");
Object.defineProperty(exports, "TRAE_DEFAULT_CDP_PORT", { enumerable: true, get: function () { return types_1.TRAE_DEFAULT_CDP_PORT; } });
Object.defineProperty(exports, "TRAE_DEFAULT_MCP_PORT", { enumerable: true, get: function () { return types_1.TRAE_DEFAULT_MCP_PORT; } });
const config_1 = require("./config");
const traeBridgeServer_1 = require("./traeBridgeServer");
const traeCdpDriver_1 = require("./traeCdpDriver");
const traeSlimProfile_1 = require("./traeSlimProfile");
function iso(ms) {
    return new Date(ms).toISOString();
}
function safeDecodeUri(value) {
    try {
        return decodeURIComponent(value);
    }
    catch {
        return value;
    }
}
function abortError(message = 'TRAE IDE task aborted') {
    return new types_1.TraeWorkerError('ABORTED', message, { status: 499 });
}
function waitDelay(ms, signal) {
    return new Promise((resolve) => {
        if (signal?.aborted) {
            resolve();
            return;
        }
        const finish = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', finish);
            resolve();
        };
        const timer = setTimeout(finish, Math.max(0, ms));
        signal?.addEventListener('abort', finish, { once: true });
    });
}
function formatTraeSubmissionText(sub) {
    const lines = [
        `TRAE IDE subagent ${sub.status}`,
        `Summary: ${sub.summary}`,
    ];
    if (sub.changed_files.length) {
        lines.push(`Changed files:\n${sub.changed_files.map((file) => `- ${file}`).join('\n')}`);
    }
    if (sub.verification.trim())
        lines.push(`Verification: ${sub.verification}`);
    if (sub.error_detail.trim())
        lines.push(`Error detail: ${sub.error_detail}`);
    return lines.join('\n');
}
/**
 * REQ-056 — TRAE IDE Worker manager: single-flight mutex, FIFO queue, MCP
 * callback bridge lifecycle, nudge/second-timeout partial fallback, cooldown
 * circuit breaker, config/token/selectors management and launch/self-check.
 */
class TraeWorkerManager {
    constructor(options) {
        this.bridge = null;
        this.driver = null;
        this.bridgeError = null;
        this.queue = [];
        this.active = null;
        this.pumping = false;
        this.stopped = false;
        this.cooldown = null;
        this.timeoutStreak = 0;
        this.lastError = null;
        this.lastSubmission = null;
        this.lastLaunch = null;
        this.lastSelfCheck = null;
        this.started = false;
        this.managedPid = null;
        this.coldStarting = null;
        this.idleTimer = null;
        this.idleDeadlineAt = null;
        this.lastIdleKill = null;
        this.lastColdStart = null;
        this.hubDir = options.hubDir;
        this.options = options;
        const loaded = (0, config_1.loadOrCreateTraeWorkerConfig)(options.hubDir);
        this.config = { ...loaded.config };
        const overrides = options.configOverrides ?? {};
        if (overrides.exePath !== undefined)
            this.config.exePath = String(overrides.exePath).trim();
        if (overrides.cdpPort !== undefined) {
            const p = Number(overrides.cdpPort);
            if (Number.isInteger(p) && p >= 1 && p <= 65535)
                this.config.cdpPort = p;
        }
        if (overrides.mcpPort !== undefined) {
            const p = Number(overrides.mcpPort);
            if (Number.isInteger(p) && p >= 0 && p <= 65535)
                this.config.mcpPort = p;
        }
        if (overrides.selectorsPath !== undefined && String(overrides.selectorsPath).trim()) {
            this.config.selectorsPath = (0, config_1.resolveSelectorsPath)(options.hubDir, String(overrides.selectorsPath));
        }
        if (overrides.lightweightMode !== undefined) {
            this.config.lightweightMode = Boolean(overrides.lightweightMode);
        }
        if (overrides.userDataDir !== undefined) {
            const dir = String(overrides.userDataDir).trim();
            if (dir)
                this.config.userDataDir = dir;
            else
                delete this.config.userDataDir;
        }
        if (overrides.extensionsDir !== undefined) {
            const dir = String(overrides.extensionsDir).trim();
            if (dir)
                this.config.extensionsDir = dir;
            else
                delete this.config.extensionsDir;
        }
        if (overrides.localToken !== undefined && String(overrides.localToken).trim().length >= 16) {
            this.config.localToken = String(overrides.localToken).trim();
        }
        // REQ-058 lifecycle/slim overrides: invalid values are ignored (never throw).
        if (typeof overrides.lifecycleMode === 'string' &&
            types_1.TRAE_LIFECYCLE_MODES.includes(overrides.lifecycleMode)) {
            this.config.lifecycleMode = overrides.lifecycleMode;
        }
        if (overrides.idleTtlMs !== undefined) {
            const ttl = Number(overrides.idleTtlMs);
            if (Number.isFinite(ttl)) {
                this.config.idleTtlMs = (0, types_1.resolveTraeLifecycleSettings)({ idleTtlMs: ttl }).idleTtlMs;
            }
        }
        if (typeof overrides.offscreenWindow === 'boolean') {
            this.config.offscreenWindow = overrides.offscreenWindow;
        }
        if (typeof overrides.slimProfile === 'boolean') {
            this.config.slimProfile = overrides.slimProfile;
        }
        if (overrides.profileSeedDir !== undefined) {
            const dir = String(overrides.profileSeedDir).trim();
            if (dir)
                this.config.profileSeedDir = dir;
            else
                delete this.config.profileSeedDir;
        }
        this.selectorsStore = new config_1.TraeSelectorStore(this.config.selectorsPath);
        // Initialize default selectors file + hot-reload state early.
        this.selectorsStore.getStatus();
        this.nudgeAfterMs = Math.max(0, options.nudgeAfterMs ?? 15000);
        this.secondTimeoutMs = Math.max(0, options.secondTimeoutMs ?? 15000);
        this.monitorIntervalMs = Math.max(1, options.monitorIntervalMs ?? 500);
        this.requestTimeoutMs = Math.max(1, options.requestTimeoutMs ?? 15 * 60000);
        this.cooldownSec = Math.max(1, options.cooldownSec ?? 120);
        this.quotaCooldownSec = Math.max(1, options.quotaCooldownSec ?? 600);
        this.coldStartTimeoutMs = Math.max(0, options.coldStartTimeoutMs ?? 30000);
        this.coldStartPollMs = Math.max(1, options.coldStartPollMs ?? 500);
        this.idleKillGraceMs = Math.max(0, options.idleKillGraceMs ?? 3000);
    }
    lifecycleSettings() {
        return (0, types_1.resolveTraeLifecycleSettings)(this.config);
    }
    /** Effective profile/extensions dirs, mirroring what launch args use. */
    effectiveDirs() {
        const settings = this.lifecycleSettings();
        const explicitProfile = this.config.userDataDir?.trim() || undefined;
        const explicitExt = this.config.extensionsDir?.trim() || undefined;
        if (settings.slimProfile) {
            const defaults = (0, traeSlimProfile_1.defaultTraeSlimProfilePaths)(this.hubDir);
            return {
                profileDir: explicitProfile ? node_path_1.default.resolve(this.hubDir, explicitProfile) : defaults.profileDir,
                extensionsDir: explicitExt ? node_path_1.default.resolve(this.hubDir, explicitExt) : defaults.extensionsDir,
            };
        }
        return {
            ...(explicitProfile ? { profileDir: explicitProfile } : {}),
            ...(explicitExt ? { extensionsDir: explicitExt } : {}),
        };
    }
    lifecyclePublicFields() {
        const settings = this.lifecycleSettings();
        const dirs = this.effectiveDirs();
        return {
            lifecycleMode: settings.lifecycleMode,
            idleTtlMs: settings.idleTtlMs,
            offscreenWindow: settings.offscreenWindow,
            slimProfile: settings.slimProfile,
            ...(this.config.profileSeedDir ? { profileSeedDir: this.config.profileSeedDir } : {}),
            ...(dirs.profileDir ? { effectiveProfileDir: dirs.profileDir } : {}),
            ...(dirs.extensionsDir ? { effectiveExtensionsDir: dirs.extensionsDir } : {}),
            managedPid: this.managedPid,
            idleDeadlineAt: this.idleDeadlineAt !== null ? iso(this.idleDeadlineAt) : null,
            lastIdleKill: this.lastIdleKill ? { ...this.lastIdleKill } : null,
            lastColdStart: this.lastColdStart ? { ...this.lastColdStart } : null,
        };
    }
    /** Launch argv: CDP base + lightweight + offscreen + profile + optional workspace. */
    buildLaunchArgs(workspacePath) {
        const settings = this.lifecycleSettings();
        const args = [
            `--remote-debugging-port=${this.config.cdpPort || types_1.TRAE_DEFAULT_CDP_PORT}`,
            '--remote-debugging-address=127.0.0.1',
            '--remote-allow-origins=*',
        ];
        if (this.config.lightweightMode) {
            args.push('--disable-gpu', '--js-flags="--max-old-space-size=512"');
        }
        args.push(...(0, traeSlimProfile_1.buildTraeOffscreenArgs)(settings.offscreenWindow));
        const prepared = (0, traeSlimProfile_1.prepareTraeSlimProfile)({
            hubDir: this.hubDir,
            config: this.config,
            env: this.options.processEnv,
        });
        args.push(...(0, traeSlimProfile_1.buildTraeProfileArgs)(prepared, this.config));
        const workspace = typeof workspacePath === 'string' ? workspacePath.trim() : '';
        if (workspace)
            args.push(workspace);
        return args;
    }
    now() {
        return this.options.now ? this.options.now() : Date.now();
    }
    get fetchImpl() {
        return this.options.fetchImpl ?? fetch;
    }
    ensureDriver() {
        if (!this.driver) {
            this.driver = new traeCdpDriver_1.TraeCdpDriver({
                cdpPort: this.config.cdpPort,
                getSelectors: () => this.selectorsStore.getForTargeting(),
                fetchImpl: this.fetchImpl,
                ...(this.options.webSocketImpl ? { webSocketImpl: this.options.webSocketImpl } : {}),
                now: () => this.now(),
            });
        }
        return this.driver;
    }
    effectiveMcpPort() {
        if (this.bridge?.isListening())
            return this.bridge.getPort();
        return this.config.mcpPort || types_1.TRAE_DEFAULT_MCP_PORT;
    }
    bridgeUrl() {
        return `http://${types_1.TRAE_BRIDGE_HOST}:${this.effectiveMcpPort()}/mcp`;
    }
    cdpUrl() {
        return `http://${types_1.TRAE_BRIDGE_HOST}:${this.config.cdpPort}`;
    }
    async start() {
        this.stopped = false;
        this.started = true;
        await this.startBridge();
        this.emitStatusChange();
        return Boolean(this.bridge?.isListening());
    }
    async startBridge() {
        if (this.bridge?.isListening())
            return;
        const server = new traeBridgeServer_1.TraeBridgeServer({
            port: this.config.mcpPort,
            host: types_1.TRAE_BRIDGE_HOST,
            getToken: () => this.config.localToken,
            now: () => this.now(),
            onProgress: (pending, update) => this.handleBridgeProgress(pending, update),
            onSubmit: (submission, pending) => this.handleBridgeSubmission(submission, pending),
        });
        try {
            await server.start();
            this.bridge = server;
            this.bridgeError = null;
        }
        catch (error) {
            this.bridge = null;
            const detail = error instanceof Error ? error.message : String(error);
            this.bridgeError = `Failed to listen on ${types_1.TRAE_BRIDGE_HOST}:${this.config.mcpPort}: ${detail}`;
        }
        this.emitStatusChange();
    }
    async stopBridge(abortPending) {
        const server = this.bridge;
        this.bridge = null;
        if (!server)
            return;
        if (abortPending) {
            for (const taskId of [...this.pendingIds()]) {
                server.cancelPending(taskId, abortError());
            }
        }
        await server.stop();
    }
    pendingIds() {
        return this.active?.pending ? [this.active.pending.taskId] : [];
    }
    async stop() {
        this.stopped = true;
        this.clearIdleTimer();
        if (this.managedPid !== null)
            await this.terminateManagedTrae('stop').catch(() => { });
        for (const entry of [...this.queue]) {
            if (!entry.settled) {
                entry.settled = true;
                entry.cleanupAbort();
                entry.reject(abortError('TRAE worker manager stopped'));
            }
        }
        this.queue.length = 0;
        const active = this.active;
        if (active?.pending && this.bridge) {
            this.bridge.cancelPending(active.taskId, abortError('TRAE worker manager stopped'));
        }
        await this.stopBridge(true);
        this.active = null;
        this.started = false;
        this.bridgeError = null;
        this.emitStatusChange();
    }
    handleBridgeProgress(pending, update) {
        if (!this.active || this.active.taskId !== pending.taskId)
            return;
        this.active.stage = update.stage;
        this.active.note = update.note;
        try {
            this.active.input.onProgress?.({
                taskId: pending.taskId,
                stage: update.stage,
                ...(update.note !== undefined ? { note: update.note } : {}),
            });
        }
        catch {
            /* progress listener must not throw into MCP path */
        }
        this.emitStatusChange();
    }
    handleBridgeSubmission(submission, pending) {
        if (this.active && this.active.taskId === pending.taskId) {
            this.active.stage = 'submitted';
        }
    }
    registerAbort(entry) {
        const signal = entry.input.signal;
        if (!signal) {
            entry.cleanupAbort = () => undefined;
            return;
        }
        const onAbort = () => {
            if (entry.settled)
                return;
            if (!entry.started) {
                entry.settled = true;
                entry.cleanupAbort();
                entry.reject(abortError());
                return;
            }
            // Active execution: cancelling the pending bridge promise rejects the race.
            if (this.active?.taskId === entry.input.taskId && this.bridge) {
                this.bridge.cancelPending(entry.input.taskId, abortError());
            }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        entry.cleanupAbort = () => signal.removeEventListener('abort', onAbort);
        if (signal.aborted)
            onAbort();
    }
    runTask(input) {
        if (this.stopped) {
            return Promise.reject(abortError('TRAE worker manager is stopped'));
        }
        if (input.signal?.aborted) {
            return Promise.reject(abortError());
        }
        return new Promise((resolve, reject) => {
            const entry = {
                input,
                started: false,
                settled: false,
                resolve: (result) => {
                    if (entry.settled)
                        return;
                    entry.settled = true;
                    entry.cleanupAbort();
                    resolve(result);
                },
                reject: (error) => {
                    if (entry.settled)
                        return;
                    entry.settled = true;
                    entry.cleanupAbort();
                    reject(error);
                },
                cleanupAbort: () => undefined,
            };
            this.registerAbort(entry);
            if (entry.settled)
                return;
            this.queue.push(entry);
            this.emitStatusChange();
            void this.pump();
        });
    }
    cooldownError() {
        const cd = this.cooldown;
        const remainingMs = cd ? Math.max(0, cd.untilMs - this.now()) : 0;
        const retryAfterSec = Math.max(1, Math.ceil(remainingMs / 1000));
        return new types_1.TraeWorkerError('COOLDOWN', `TRAE IDE worker is cooling down (${cd?.reason || 'cooldown'}) until ${cd ? iso(cd.untilMs) : 'soon'}`, {
            status: 429,
            retryAfterSec,
            errorCategory: 'rate_limit',
            details: {
                cooldown_until: cd ? iso(cd.untilMs) : null,
                cooldown_reason: cd?.reason,
            },
        });
    }
    isCoolingDownInternal() {
        if (!this.cooldown)
            return false;
        if (this.cooldown.untilMs <= this.now()) {
            this.cooldown = null;
            return false;
        }
        return true;
    }
    isCoolingDown() {
        return this.isCoolingDownInternal();
    }
    setCooldown(retryAfterSec, reason, taskId) {
        const sec = Math.max(1, Math.round(retryAfterSec));
        const untilMs = this.now() + sec * 1000;
        this.cooldown = { untilMs, reason, retryAfterSec: sec };
        this.clearIdleTimer();
        if (this.managedPid !== null)
            void this.terminateManagedTrae('cooldown').catch(() => { });
        try {
            this.options.onCooldown?.({
                until: iso(untilMs),
                reason,
                retryAfterSec: sec,
                ...(taskId ? { taskId } : {}),
            });
        }
        catch {
            /* runtime cooldown hook must not break worker */
        }
        this.emitStatusChange();
    }
    clearCooldown() {
        this.cooldown = null;
        this.timeoutStreak = 0;
        this.emitStatusChange();
        return this.getPublicStatus();
    }
    async pump() {
        if (this.pumping)
            return;
        this.pumping = true;
        try {
            while (!this.stopped) {
                const entry = this.queue.shift();
                if (!entry)
                    break;
                if (entry.settled || entry.input.signal?.aborted) {
                    if (!entry.settled)
                        entry.reject(abortError());
                    continue;
                }
                if (this.isCoolingDownInternal()) {
                    entry.reject(this.cooldownError());
                    continue;
                }
                entry.started = true;
                const activeState = {
                    taskId: entry.input.taskId,
                    providerId: entry.input.providerId,
                    modelId: entry.input.modelId,
                    startedAt: this.now(),
                    stage: 'starting',
                    input: entry.input,
                    pending: null,
                };
                this.active = activeState;
                this.emitStatusChange();
                try {
                    const result = await this.executeTask(entry, activeState);
                    entry.resolve(result);
                }
                catch (error) {
                    entry.reject(error);
                }
                finally {
                    if (this.active === activeState)
                        this.active = null;
                    this.emitStatusChange();
                }
            }
        }
        finally {
            this.pumping = false;
        }
        if (!this.stopped && this.queue.length > 0) {
            void this.pump();
        }
        else if (!this.stopped) {
            this.scheduleIdleReaper();
        }
    }
    async executeTask(entry, activeState) {
        const input = entry.input;
        const taskId = input.taskId;
        if (this.isCoolingDownInternal())
            throw this.cooldownError();
        const bridge = this.bridge;
        if (!bridge || !bridge.isListening()) {
            throw new types_1.TraeWorkerError('BRIDGE_UNAVAILABLE', this.bridgeError || 'TRAE MCP callback bridge is not listening', { status: 503 });
        }
        // Validate selectors before reserving a pending task.
        this.selectorsStore.getForDispatch();
        const driver = this.ensureDriver();
        const pending = bridge.registerPendingTask(taskId, {
            providerId: input.providerId,
            modelId: input.modelId,
        });
        activeState.pending = pending;
        let session = null;
        const stopMonitor = new AbortController();
        let settled = false;
        const startedAt = this.now();
        const timeoutMs = Math.max(1, input.timeoutMs && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
            ? Math.min(this.requestTimeoutMs, input.timeoutMs)
            : this.requestTimeoutMs);
        try {
            try {
                session = await driver.openSession(input.workspacePath);
            }
            catch (openError) {
                if (this.lifecycleSettings().lifecycleMode !== 'on_demand' ||
                    !this.config.exePath.trim() ||
                    !this.isColdStartCandidate(openError)) {
                    throw openError;
                }
                activeState.stage = 'cold_starting';
                this.emitStatusChange();
                await this.coldStartTraeForWorkspace(input.workspacePath, input.signal);
                if (input.signal?.aborted)
                    throw abortError();
                activeState.stage = 'starting';
                this.emitStatusChange();
                session = await driver.openSession(input.workspacePath);
            }
            if (input.signal?.aborted)
                throw abortError();
            activeState.stage = 'dispatching';
            this.emitStatusChange();
            await session.dispatch({
                taskId,
                workspacePath: input.workspacePath,
                allowedFiles: input.allowedFiles,
                prompt: input.prompt,
            });
            activeState.stage = 'waiting_callback';
            this.emitStatusChange();
            const submissionPromise = pending.promise.then((submission) => ({
                kind: 'submission',
                submission,
            }));
            const monitorPromise = this.monitorUntilOutcome(session, pending, activeState, startedAt, timeoutMs, stopMonitor.signal);
            let outcome;
            try {
                outcome = await Promise.race([submissionPromise, monitorPromise]);
            }
            finally {
                stopMonitor.abort();
            }
            if (!outcome)
                throw abortError();
            if (input.signal?.aborted)
                throw abortError();
            if (outcome.kind === 'partial') {
                this.timeoutStreak += 1;
                this.lastError = outcome.summary;
                const now = this.now();
                const partialSubmission = {
                    task_id: taskId,
                    status: 'partial',
                    summary: outcome.summary,
                    changed_files: [],
                    verification: '',
                    error_detail: 'CALLBACK_TIMEOUT',
                };
                this.lastSubmission = {
                    taskId,
                    status: 'partial',
                    summary: partialSubmission.summary,
                    changedFiles: [],
                    verification: '',
                    errorDetail: 'CALLBACK_TIMEOUT',
                    submittedAt: iso(now),
                };
                if (this.timeoutStreak >= 2) {
                    this.setCooldown(this.cooldownSec, 'timeout_streak', taskId);
                }
                this.emitStatusChange();
                const text = `TRAE IDE subagent partial (submit_result callback timed out after nudge)\n` +
                    `Summary: ${outcome.summary}\n` +
                    `Scraped last reply:\n${outcome.scrapedReply || '(empty)'}`;
                return {
                    taskId,
                    status: 'partial',
                    text,
                    summary: outcome.summary,
                    changedFiles: [],
                    verification: '',
                    errorDetail: 'CALLBACK_TIMEOUT',
                    nudgeSent: outcome.nudgeSent,
                    callbackTimedOut: true,
                    scrapedReply: outcome.scrapedReply,
                    submittedAt: now,
                };
            }
            const submission = outcome.submission;
            const now = this.now();
            this.timeoutStreak = 0;
            this.lastSubmission = {
                taskId,
                status: submission.status,
                summary: submission.summary,
                changedFiles: [...submission.changed_files],
                verification: submission.verification,
                errorDetail: submission.error_detail,
                submittedAt: iso(now),
            };
            if (submission.status === 'failed' || submission.status === 'blocked') {
                const msg = `TRAE ${submission.status}: ${submission.summary}` +
                    (submission.error_detail ? ` — ${submission.error_detail}` : '');
                this.lastError = msg;
                this.emitStatusChange();
                throw new types_1.TraeWorkerError(submission.status === 'failed' ? 'TASK_FAILED' : 'TASK_BLOCKED', msg, {
                    status: 502,
                    errorCategory: 'task_failed',
                    details: {
                        submission_status: submission.status,
                        summary: submission.summary,
                        changed_files: submission.changed_files,
                        verification: submission.verification,
                        error_detail: submission.error_detail,
                    },
                });
            }
            this.lastError = null;
            this.emitStatusChange();
            return {
                taskId,
                status: submission.status,
                text: formatTraeSubmissionText(submission),
                summary: submission.summary,
                changedFiles: [...submission.changed_files],
                verification: submission.verification,
                errorDetail: submission.error_detail,
                nudgeSent: false,
                callbackTimedOut: false,
                submittedAt: now,
            };
        }
        catch (error) {
            if (error instanceof types_1.TraeWorkerError) {
                this.lastError = error.message;
            }
            else {
                this.lastError = error instanceof Error ? error.message : String(error);
            }
            const wrapped = error instanceof types_1.TraeWorkerError
                ? error
                : new types_1.TraeWorkerError('DISPATCH_FAILED', error instanceof Error ? error.message : String(error), { status: 502 });
            if (activeState.pending && this.bridge?.getPending(taskId)) {
                this.bridge.expirePending(taskId, wrapped.code);
            }
            this.emitStatusChange();
            throw wrapped;
        }
        finally {
            settled = true;
            stopMonitor.abort();
            void settled;
            if (activeState.pending)
                this.bridge?.expirePending(taskId, 'task_finished');
            try {
                session?.close();
            }
            catch {
                /* ignore */
            }
        }
    }
    async monitorUntilOutcome(session, pending, activeState, startedAt, overallTimeoutMs, monitorSignal) {
        let missingSince = null;
        let nudged = false;
        let nudgedAt = null;
        let nudgeSent = false;
        let scrapeTick = 0;
        while (!monitorSignal.aborted) {
            await waitDelay(this.monitorIntervalMs, monitorSignal);
            if (monitorSignal.aborted)
                return null;
            if (this.stopped)
                throw abortError('TRAE worker manager stopped');
            const now = this.now();
            const signal = activeState.input.signal;
            if (signal?.aborted) {
                throw abortError();
            }
            if (now - startedAt >= overallTimeoutMs) {
                this.timeoutStreak += 1;
                if (this.timeoutStreak >= 2) {
                    this.setCooldown(this.cooldownSec, 'timeout_streak', pending.taskId);
                }
                throw new types_1.TraeWorkerError('TIMEOUT', `TRAE IDE task ${pending.taskId} exceeded overall timeout (${overallTimeoutMs}ms)`, {
                    status: 504,
                    errorCategory: 'timeout',
                    retryAfterSec: this.cooldownSec,
                });
            }
            let stopPresent = false;
            try {
                stopPresent = await session.hasStopButton();
            }
            catch (error) {
                if (monitorSignal.aborted)
                    return null;
                throw error;
            }
            if (monitorSignal.aborted)
                return null;
            scrapeTick += 1;
            const shouldScrapePage = !stopPresent || scrapeTick === 1 || scrapeTick % 5 === 0;
            let pageText = '';
            if (shouldScrapePage) {
                try {
                    pageText = await session.readSanitizedPageText();
                }
                catch (error) {
                    if (monitorSignal.aborted)
                        return null;
                    // Page text scrape is best-effort; keyword detection retries next tick.
                    pageText = '';
                }
            }
            const limitKind = (0, traeCdpDriver_1.detectTraeLimitKind)(pageText);
            if (limitKind) {
                const seconds = limitKind === 'quota_exhausted' ? this.quotaCooldownSec : this.cooldownSec;
                this.setCooldown(seconds, limitKind, pending.taskId);
                throw new types_1.TraeWorkerError(limitKind === 'quota_exhausted' ? 'QUOTA_EXHAUSTED' : 'RATE_LIMITED', `TRAE page reported ${limitKind}; cooling down for ${seconds}s`, {
                    status: 429,
                    retryAfterSec: seconds,
                    errorCategory: limitKind === 'quota_exhausted' ? 'quota_exhausted' : 'rate_limit',
                });
            }
            const lastBeat = pending.lastHeartbeatAt;
            if (stopPresent) {
                missingSince = null;
                nudged = false;
                nudgedAt = null;
            }
            else {
                if (missingSince === null)
                    missingSince = now;
                if (!nudged) {
                    const ref = Math.max(missingSince, lastBeat);
                    if (now - ref >= this.nudgeAfterMs) {
                        nudged = true;
                        nudgedAt = now;
                        nudgeSent = true;
                        activeState.stage = 'nudged';
                        this.emitStatusChange();
                        try {
                            await session.sendNudge(pending.taskId);
                        }
                        catch {
                            /* nudge failure must not skip the second-timeout fallback */
                        }
                    }
                }
                else {
                    const ref = Math.max(nudgedAt ?? now, lastBeat);
                    if (now - ref >= this.secondTimeoutMs) {
                        let scrapedReply = '';
                        try {
                            scrapedReply = await session.readLastReplyText();
                        }
                        catch {
                            scrapedReply = pageText.trim().slice(-4000);
                        }
                        if (this.bridge?.getPending(pending.taskId)) {
                            this.bridge.expirePending(pending.taskId, 'callback_timeout');
                        }
                        return {
                            kind: 'partial',
                            scrapedReply,
                            summary: 'submit_result callback was not called after nudge timeout; returned scraped partial reply.',
                            nudgeSent,
                        };
                    }
                }
            }
        }
        return null;
    }
    getMcpConfigTemplate() {
        return (0, types_1.buildTraeMcpConfigTemplate)(this.effectiveMcpPort(), this.config.localToken);
    }
    getMcpConfigJson() {
        return JSON.stringify(this.getMcpConfigTemplate(), null, 2);
    }
    getConfigPublic() {
        return {
            exePath: this.config.exePath,
            cdpPort: this.config.cdpPort,
            mcpPort: this.effectiveMcpPort(),
            selectorsPath: this.config.selectorsPath,
            lightweightMode: Boolean(this.config.lightweightMode),
            ...(this.config.userDataDir ? { userDataDir: this.config.userDataDir } : {}),
            ...(this.config.extensionsDir ? { extensionsDir: this.config.extensionsDir } : {}),
            ...this.lifecyclePublicFields(),
            hasLocalToken: Boolean(this.config.localToken),
            tokenMasked: (0, types_1.maskTraeToken)(this.config.localToken),
        };
    }
    getPublicStatus() {
        if (this.cooldown && this.cooldown.untilMs <= this.now()) {
            this.cooldown = null;
        }
        const listening = Boolean(this.bridge?.isListening());
        const selectors = this.selectorsStore.getStatus();
        const activePending = this.active?.pending ?? null;
        const activePublic = this.active
            ? {
                taskId: this.active.taskId,
                providerId: this.active.providerId,
                modelId: this.active.modelId,
                startedAt: iso(this.active.startedAt),
                lastHeartbeatAt: iso(activePending?.lastHeartbeatAt ?? this.active.startedAt),
                stage: this.active.stage,
                ...(activePending?.note !== undefined
                    ? { note: activePending.note }
                    : this.active.note !== undefined
                        ? { note: this.active.note }
                        : {}),
            }
            : null;
        const state = this.bridgeError && !listening
            ? 'error'
            : this.active
                ? 'running'
                : this.cooldown
                    ? 'cooldown'
                    : listening
                        ? this.started
                            ? 'idle'
                            : 'stopped'
                        : this.started
                            ? 'error'
                            : 'stopped';
        return {
            state,
            listening,
            singleFlight: true,
            bridgeUrl: this.bridgeUrl(),
            cdpUrl: this.cdpUrl(),
            host: types_1.TRAE_BRIDGE_HOST,
            exePath: this.config.exePath,
            cdpPort: this.config.cdpPort,
            mcpPort: this.effectiveMcpPort(),
            selectorsPath: this.config.selectorsPath,
            lightweightMode: Boolean(this.config.lightweightMode),
            ...(this.config.userDataDir ? { userDataDir: this.config.userDataDir } : {}),
            ...(this.config.extensionsDir ? { extensionsDir: this.config.extensionsDir } : {}),
            ...this.lifecyclePublicFields(),
            hasLocalToken: Boolean(this.config.localToken),
            tokenMasked: (0, types_1.maskTraeToken)(this.config.localToken),
            selectors,
            bridgeError: this.bridgeError,
            queueLength: this.queue.filter((entry) => !entry.settled).length,
            activeTask: activePublic,
            cooldown: this.cooldown
                ? {
                    until: iso(this.cooldown.untilMs),
                    reason: this.cooldown.reason,
                    retryAfterSec: this.cooldown.retryAfterSec,
                }
                : null,
            timeoutStreak: this.timeoutStreak,
            lastError: this.lastError,
            lastSubmission: this.lastSubmission,
            lastLaunch: this.lastLaunch,
            lastSelfCheck: this.lastSelfCheck,
        };
    }
    emitStatusChange() {
        try {
            this.options.onStatusChange?.(this.getPublicStatus());
        }
        catch {
            /* status change listeners must never break the worker */
        }
    }
    async updateConfig(patch) {
        const prevPort = this.effectiveMcpPort();
        const prevSelectorsPath = this.config.selectorsPath;
        const prevCdpPort = this.config.cdpPort;
        const updated = (0, config_1.updateTraeWorkerConfigFile)(this.hubDir, patch);
        this.config = { ...updated.config };
        if (this.config.selectorsPath !== prevSelectorsPath) {
            this.selectorsStore = new config_1.TraeSelectorStore(this.config.selectorsPath);
            this.selectorsStore.getStatus();
        }
        if (this.config.cdpPort !== prevCdpPort)
            this.driver = null;
        if (this.config.mcpPort !== prevPort || !this.bridge?.isListening()) {
            const hadActive = Boolean(this.active);
            await this.stopBridge(true);
            if (hadActive) {
                // Pending task resolves through bridge cancellation; no queue restart needed.
            }
            await this.startBridge();
        }
        this.clearIdleTimer();
        if (this.lifecycleSettings().lifecycleMode === 'on_demand')
            this.scheduleIdleReaper();
        this.emitStatusChange();
        return this.getPublicStatus();
    }
    rotateToken() {
        const next = (0, config_1.rotateTraeWorkerTokenInFile)(this.hubDir);
        this.config = { ...this.config, localToken: next.localToken };
        this.emitStatusChange();
        return this.getPublicStatus();
    }
    saveSelectors(content) {
        this.selectorsStore.writeSelectors(content);
        this.emitStatusChange();
        return { status: this.getPublicStatus(), selectors: this.selectorsStore.getStatus() };
    }
    clearIdleTimer() {
        if (this.idleTimer)
            clearTimeout(this.idleTimer);
        this.idleTimer = null;
        this.idleDeadlineAt = null;
    }
    /** Default process-tree kill: taskkill on Windows, process group signal elsewhere. Never throws. */
    async defaultKillProcessTree(pid, force) {
        if (process.platform === 'win32') {
            await new Promise((resolve) => {
                try {
                    const child = (0, node_child_process_1.spawn)('taskkill', ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])], {
                        stdio: 'ignore',
                        windowsHide: true,
                    });
                    child.once('error', () => resolve());
                    child.once('exit', () => resolve());
                    child.once('close', () => resolve());
                }
                catch {
                    resolve();
                }
            });
            return;
        }
        const signal = force ? 'SIGKILL' : 'SIGTERM';
        try {
            process.kill(-pid, signal);
        }
        catch {
            try {
                process.kill(pid, signal);
            }
            catch {
                /* already gone or not permitted */
            }
        }
    }
    /** Terminate the managed TRAE process tree: graceful, grace delay, then forced. */
    async terminateManagedTrae(reason) {
        this.clearIdleTimer();
        const pid = this.managedPid;
        if (pid === null)
            return;
        this.managedPid = null;
        const kill = this.options.killProcessTreeImpl ?? ((p, force) => this.defaultKillProcessTree(p, force));
        try {
            await kill(pid, false);
        }
        catch {
            /* ignore */
        }
        if (this.idleKillGraceMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, this.idleKillGraceMs));
        }
        let stillAlive = true;
        if (!this.options.killProcessTreeImpl) {
            try {
                process.kill(pid, 0);
            }
            catch (err) {
                const code = err?.code;
                if (code === 'ESRCH')
                    stillAlive = false;
            }
        }
        if (stillAlive) {
            try {
                await kill(pid, true);
            }
            catch {
                /* ignore */
            }
        }
        this.lastIdleKill = { at: iso(this.now()), pid, reason };
        this.emitStatusChange();
    }
    /** Arm the on-demand idle TTL timer when the worker is fully drained. */
    scheduleIdleReaper() {
        this.clearIdleTimer();
        if (this.stopped ||
            this.lifecycleSettings().lifecycleMode !== 'on_demand' ||
            this.managedPid === null ||
            this.active ||
            this.queue.length > 0 ||
            this.pumping ||
            this.coldStarting) {
            return;
        }
        const ttl = this.lifecycleSettings().idleTtlMs;
        this.idleDeadlineAt = this.now() + ttl;
        this.idleTimer = setTimeout(() => {
            this.idleTimer = null;
            void this.onIdleReaperFired();
        }, ttl);
        try {
            this.idleTimer.unref?.();
        }
        catch {
            /* ignore */
        }
        this.emitStatusChange();
    }
    async onIdleReaperFired() {
        this.idleDeadlineAt = null;
        if (this.stopped || this.active || this.queue.length > 0 || this.pumping || this.coldStarting)
            return;
        if (this.lifecycleSettings().lifecycleMode !== 'on_demand' || this.managedPid === null)
            return;
        await this.terminateManagedTrae('idle_ttl');
    }
    /** Only CDP-unreachable / target-missing failures are eligible for on-demand cold start. */
    isColdStartCandidate(error) {
        return (error instanceof types_1.TraeWorkerError &&
            (error.code === 'CDP_UNAVAILABLE' || error.code === 'TARGET_NOT_FOUND'));
    }
    isWorkspaceTraeTarget(target, workspacePath, keywords) {
        const normalize = (value) => value.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase();
        const title = String(target.title || '');
        const titleLower = title.toLowerCase();
        const titleNorm = normalize(title);
        const urlNorm = normalize(safeDecodeUri(String(target.url || '')));
        const keywordHit = keywords.some((keyword) => {
            const k = String(keyword || '').trim().toLowerCase();
            return k.length > 0 && titleLower.includes(k);
        });
        if (!keywordHit)
            return false;
        const fullNorm = normalize(workspacePath.trim());
        if (!fullNorm)
            return false;
        const base = fullNorm.split('/').filter(Boolean).pop() ?? '';
        const candidates = base ? [fullNorm, base] : [fullNorm];
        return candidates.some((needle) => titleNorm.includes(needle) || urlNorm.includes(needle));
    }
    /** Launch TRAE for a workspace and poll CDP until a matching target appears. Deduped. */
    coldStartTraeForWorkspace(workspacePath, signal) {
        if (this.coldStarting)
            return this.coldStarting;
        const run = this.runColdStart(workspacePath, signal).finally(() => {
            this.coldStarting = null;
        });
        this.coldStarting = run;
        return run;
    }
    async runColdStart(workspacePath, signal) {
        try {
            this.launchTrae(workspacePath);
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new types_1.TraeWorkerError('COLD_START_FAILED', `TRAE cold start launch failed: ${message}`, {
                status: 503,
            });
        }
        const deadline = this.now() + this.coldStartTimeoutMs;
        for (;;) {
            if (signal?.aborted || this.stopped) {
                if (this.managedPid !== null) {
                    await this.terminateManagedTrae('cold_start_aborted').catch(() => { });
                }
                throw abortError('TRAE cold start aborted');
            }
            let targets = [];
            try {
                targets = await this.ensureDriver().listTargets();
            }
            catch {
                // CDP not ready yet; keep polling until the deadline.
                targets = [];
            }
            const keywords = this.selectorsStore.getForTargeting().targetTitleKeywords;
            if (targets.some((target) => this.isWorkspaceTraeTarget(target, workspacePath, keywords))) {
                this.lastColdStart = { at: iso(this.now()), pid: this.managedPid };
                this.emitStatusChange();
                return;
            }
            if (this.now() >= deadline)
                break;
            await waitDelay(this.coldStartPollMs, signal);
        }
        if (this.managedPid !== null) {
            await this.terminateManagedTrae('cold_start_timeout').catch(() => { });
        }
        this.lastColdStart = { at: iso(this.now()), pid: null };
        this.emitStatusChange();
        throw new types_1.TraeWorkerError('COLD_START_TIMEOUT', `TRAE did not expose a target for workspace "${workspacePath}" within ${this.coldStartTimeoutMs}ms after cold start`, { status: 503, details: { workspacePath, timeoutMs: this.coldStartTimeoutMs } });
    }
    launchTrae(workspacePath) {
        const exePath = this.config.exePath.trim();
        if (!exePath) {
            const error = new types_1.TraeWorkerError('INVALID_CONFIG', 'TRAE executable path is not configured. Set it in the TRAE IDE Worker panel first.', { status: 400 });
            this.lastLaunch = { pid: null, launchedAt: this.now(), args: [], error: error.message };
            this.emitStatusChange();
            throw error;
        }
        this.clearIdleTimer();
        const args = this.buildLaunchArgs(workspacePath);
        const spawnImpl = this.options.spawnImpl ?? node_child_process_1.spawn;
        try {
            const child = spawnImpl(exePath, args, {
                detached: true,
                stdio: 'ignore',
                windowsHide: false,
            });
            const pid = typeof child?.pid === 'number' ? child.pid : null;
            this.managedPid = pid;
            this.lastLaunch = { pid, launchedAt: this.now(), args: [...args] };
            try {
                child?.on?.('error', (err) => {
                    if (this.lastLaunch) {
                        this.lastLaunch = { ...this.lastLaunch, error: err.message };
                    }
                    this.emitStatusChange();
                });
            }
            catch {
                /* ignore */
            }
            try {
                child?.unref?.();
            }
            catch {
                /* ignore */
            }
            this.emitStatusChange();
            return { ok: true, pid, args, command: `${exePath} ${args.join(' ')}` };
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.managedPid = null;
            this.lastLaunch = { pid: null, launchedAt: this.now(), args: [...args], error: message };
            this.emitStatusChange();
            throw new types_1.TraeWorkerError('LAUNCH_FAILED', `Failed to launch TRAE: ${message}`, {
                status: 500,
            });
        }
    }
    async selfCheck() {
        const checkedAt = this.now();
        const selectors = this.selectorsStore.getStatus();
        let selectorsOk = selectors.ok;
        let selectorsError = selectors.error;
        if (selectorsOk) {
            try {
                this.selectorsStore.getForDispatch();
            }
            catch (error) {
                selectorsOk = false;
                selectorsError = error instanceof Error ? error.message : String(error);
            }
        }
        const result = {
            ok: false,
            checkedAt,
            cdp: { ok: false },
            mcp: { ok: false },
            selectors: {
                ok: selectorsOk,
                ...(selectorsError ? { error: selectorsError } : {}),
                path: selectors.path,
                counts: selectors.counts,
            },
        };
        try {
            const probe = await this.ensureDriver().probe();
            result.cdp = {
                ok: true,
                targetTitle: probe.targetTitle,
                targetUrl: probe.targetUrl,
                websocketUrl: probe.websocketUrl,
            };
        }
        catch (error) {
            result.cdp = {
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            };
        }
        if (!this.bridge?.isListening()) {
            result.mcp = {
                ok: false,
                error: this.bridgeError || 'MCP bridge is not listening',
            };
        }
        else {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 4000);
            try {
                const response = await this.fetchImpl(this.bridgeUrl(), {
                    method: 'POST',
                    signal: controller.signal,
                    headers: {
                        'content-type': 'application/json',
                        authorization: `Bearer ${this.config.localToken}`,
                    },
                    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
                });
                const status = response?.status;
                let tools = [];
                let parseError = '';
                try {
                    const json = await response.json();
                    if (Array.isArray(json?.result?.tools)) {
                        tools = json.result.tools
                            .map((tool) => (typeof tool?.name === 'string' ? tool.name : ''))
                            .filter(Boolean);
                    }
                    else if (json?.error) {
                        parseError = String(json.error.message || JSON.stringify(json.error));
                    }
                }
                catch (err) {
                    parseError = err instanceof Error ? err.message : String(err);
                }
                const expectedTools = traeBridgeServer_1.TRAE_MCP_TOOLS.map((tool) => tool.name);
                const ok = Boolean(response?.ok) &&
                    expectedTools.every((name) => tools.includes(name)) &&
                    !parseError;
                result.mcp = {
                    ok,
                    ...(typeof status === 'number' ? { status } : {}),
                    ...(tools.length ? { tools } : {}),
                    ...(!ok ? { error: parseError || `Unexpected MCP response (HTTP ${status ?? 'unknown'})` } : {}),
                };
            }
            catch (error) {
                result.mcp = {
                    ok: false,
                    error: error instanceof Error ? error.message : String(error),
                };
            }
            finally {
                clearTimeout(timer);
            }
        }
        result.ok = result.cdp.ok && result.mcp.ok && result.selectors.ok;
        this.lastSelfCheck = result;
        this.emitStatusChange();
        return result;
    }
}
exports.TraeWorkerManager = TraeWorkerManager;
//# sourceMappingURL=traeWorkerManager.js.map