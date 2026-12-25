"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.TraeSelectorStore = void 0;
exports.writeSecureJsonAtomic = writeSecureJsonAtomic;
exports.generateTraeLocalToken = generateTraeLocalToken;
exports.resolveSelectorsPath = resolveSelectorsPath;
exports.validateTraeWorkerConfig = validateTraeWorkerConfig;
exports.traeWorkerConfigPath = traeWorkerConfigPath;
exports.loadOrCreateTraeWorkerConfig = loadOrCreateTraeWorkerConfig;
exports.updateTraeWorkerConfigFile = updateTraeWorkerConfigFile;
exports.rotateTraeWorkerTokenInFile = rotateTraeWorkerTokenInFile;
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const node_crypto_1 = require("node:crypto");
const types_1 = require("./types");
function writeSecureJsonAtomic(file, value, mode = 0o600) {
    node_fs_1.default.mkdirSync(node_path_1.default.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.${Date.now()}.${(0, node_crypto_1.randomBytes)(6).toString('hex')}.tmp`;
    try {
        node_fs_1.default.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', {
            encoding: 'utf8',
            mode,
            flag: 'wx',
        });
        node_fs_1.default.renameSync(temporary, file);
    }
    finally {
        try {
            if (node_fs_1.default.existsSync(temporary))
                node_fs_1.default.unlinkSync(temporary);
        }
        catch {
            /* best-effort temp cleanup */
        }
    }
}
function generateTraeLocalToken() {
    return (0, node_crypto_1.randomBytes)(24).toString('hex');
}
function resolveSelectorsPath(hubDir, raw) {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value)
        return node_path_1.default.resolve(hubDir, types_1.TRAE_SELECTORS_FILE);
    if (value.includes('\0')) {
        throw new types_1.TraeWorkerError('INVALID_CONFIG', 'selectorsPath contains an invalid character', {
            status: 400,
            details: { field: 'selectorsPath' },
        });
    }
    return node_path_1.default.isAbsolute(value) ? node_path_1.default.normalize(value) : node_path_1.default.resolve(hubDir, value);
}
function parsePort(value, fallback, field, allowZero = false) {
    if (value === undefined || value === null || value === '')
        return fallback;
    const n = typeof value === 'number' ? value : Number(String(value).trim());
    if (!Number.isInteger(n) || n < (allowZero ? 0 : 1) || n > 65535) {
        throw new types_1.TraeWorkerError('INVALID_CONFIG', `${field} must be an integer between ${allowZero ? 0 : 1} and 65535`, { status: 400, details: { field } });
    }
    return n;
}
function parseOptionalDir(value, field) {
    if (value === undefined || value === null)
        return undefined;
    if (typeof value !== 'string') {
        throw new types_1.TraeWorkerError('INVALID_CONFIG', `${field} must be a string`, {
            status: 400,
            details: { field },
        });
    }
    const trimmed = value.trim();
    if (!trimmed)
        return undefined;
    if (trimmed.includes('\0')) {
        throw new types_1.TraeWorkerError('INVALID_CONFIG', `${field} contains an invalid character`, {
            status: 400,
            details: { field },
        });
    }
    return trimmed;
}
function parseLightweightMode(value) {
    if (value === undefined || value === null)
        return false;
    if (typeof value !== 'boolean') {
        throw new types_1.TraeWorkerError('INVALID_CONFIG', 'lightweightMode must be a boolean', {
            status: 400,
            details: { field: 'lightweightMode' },
        });
    }
    return value;
}
function parseBooleanField(value, field, fallback) {
    if (value === undefined || value === null)
        return fallback;
    if (typeof value !== 'boolean') {
        throw new types_1.TraeWorkerError('INVALID_CONFIG', `${field} must be a boolean`, {
            status: 400,
            details: { field },
        });
    }
    return value;
}
function parseLifecycleMode(value, fallback) {
    if (value === undefined || value === null || value === '')
        return fallback;
    if (typeof value !== 'string' || !types_1.TRAE_LIFECYCLE_MODES.includes(value)) {
        throw new types_1.TraeWorkerError('INVALID_CONFIG', 'lifecycleMode must be one of on_demand|persistent', {
            status: 400,
            details: { field: 'lifecycleMode' },
        });
    }
    return value;
}
/** idleTtlMs: non-finite or negative values throw; finite values are rounded and clamped to [min,max]. */
function parseIdleTtlMs(value, fallback) {
    if (value === undefined || value === null || value === '')
        return fallback;
    const n = typeof value === 'number' ? value : Number(String(value).trim());
    if (!Number.isFinite(n) || n < 0) {
        throw new types_1.TraeWorkerError('INVALID_CONFIG', `idleTtlMs must be a finite, non-negative integer number of milliseconds (clamped to ${types_1.TRAE_MIN_IDLE_TTL_MS}..${types_1.TRAE_MAX_IDLE_TTL_MS})`, { status: 400, details: { field: 'idleTtlMs' } });
    }
    return (0, types_1.resolveTraeLifecycleSettings)({ idleTtlMs: n }).idleTtlMs;
}
function validateTraeWorkerConfig(raw, hubDir, allowZeroMcpPort = false) {
    const input = raw && typeof raw === 'object' && !Array.isArray(raw)
        ? raw
        : {};
    const exePath = typeof input.exePath === 'string' ? input.exePath.trim() : '';
    const cdpPort = parsePort(input.cdpPort, types_1.TRAE_DEFAULT_CDP_PORT, 'cdpPort');
    const mcpPort = parsePort(input.mcpPort, types_1.TRAE_DEFAULT_MCP_PORT, 'mcpPort', allowZeroMcpPort);
    const rawToken = typeof input.localToken === 'string' ? input.localToken.trim() : '';
    const localToken = rawToken && rawToken.length >= 16 ? rawToken : generateTraeLocalToken();
    const selectorsPath = resolveSelectorsPath(hubDir, typeof input.selectorsPath === 'string' ? input.selectorsPath : undefined);
    const lightweightMode = parseLightweightMode(input.lightweightMode);
    const userDataDir = parseOptionalDir(input.userDataDir, 'userDataDir');
    const extensionsDir = parseOptionalDir(input.extensionsDir, 'extensionsDir');
    const profileSeedDir = parseOptionalDir(input.profileSeedDir, 'profileSeedDir');
    const lifecycle = (0, types_1.resolveTraeLifecycleSettings)({
        lifecycleMode: parseLifecycleMode(input.lifecycleMode, (0, types_1.resolveTraeLifecycleSettings)({}).lifecycleMode),
        idleTtlMs: parseIdleTtlMs(input.idleTtlMs, types_1.TRAE_DEFAULT_IDLE_TTL_MS),
        offscreenWindow: parseBooleanField(input.offscreenWindow, 'offscreenWindow', (0, types_1.resolveTraeLifecycleSettings)({}).offscreenWindow),
        slimProfile: parseBooleanField(input.slimProfile, 'slimProfile', (0, types_1.resolveTraeLifecycleSettings)({}).slimProfile),
    });
    return {
        exePath,
        cdpPort,
        mcpPort,
        localToken,
        selectorsPath,
        lightweightMode,
        ...(userDataDir ? { userDataDir } : {}),
        ...(extensionsDir ? { extensionsDir } : {}),
        lifecycleMode: lifecycle.lifecycleMode,
        idleTtlMs: lifecycle.idleTtlMs,
        offscreenWindow: lifecycle.offscreenWindow,
        slimProfile: lifecycle.slimProfile,
        ...(profileSeedDir ? { profileSeedDir } : {}),
    };
}
function traeWorkerConfigPath(hubDir) {
    return node_path_1.default.resolve(hubDir, types_1.TRAE_WORKER_CONFIG_FILE);
}
/**
 * Loads `<hubDir>/trae-worker.json`, generating + persisting a random local
 * token on first startup. Returns the config plus whether it was (re)written.
 */
function loadOrCreateTraeWorkerConfig(hubDir) {
    const file = traeWorkerConfigPath(hubDir);
    let raw = null;
    let existed = false;
    try {
        if (node_fs_1.default.existsSync(file)) {
            existed = true;
            const parsed = JSON.parse(node_fs_1.default.readFileSync(file, 'utf8'));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                raw = parsed;
            }
        }
    }
    catch {
        raw = null;
    }
    const config = validateTraeWorkerConfig(raw ?? {}, hubDir, true);
    const rawToken = raw && typeof raw.localToken === 'string' ? raw.localToken.trim() : '';
    const needsToken = !rawToken || rawToken.length < 16 || rawToken !== config.localToken;
    const needsPorts = !raw ||
        raw.cdpPort !== config.cdpPort ||
        raw.mcpPort !== config.mcpPort ||
        raw.exePath !== config.exePath ||
        raw.selectorsPath !== config.selectorsPath ||
        raw.lightweightMode !== config.lightweightMode ||
        raw.userDataDir !== config.userDataDir ||
        raw.extensionsDir !== config.extensionsDir ||
        raw.lifecycleMode !== config.lifecycleMode ||
        raw.idleTtlMs !== config.idleTtlMs ||
        raw.offscreenWindow !== config.offscreenWindow ||
        raw.slimProfile !== config.slimProfile ||
        raw.profileSeedDir !== config.profileSeedDir;
    let changed = false;
    if (!existed || needsToken || needsPorts) {
        writeSecureJsonAtomic(file, config, 0o600);
        changed = true;
    }
    try {
        node_fs_1.default.chmodSync(file, 0o600);
    }
    catch {
        /* chmod is best-effort on Windows */
    }
    return { config, created: !existed, changed, path: file };
}
function updateTraeWorkerConfigFile(hubDir, patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new types_1.TraeWorkerError('INVALID_CONFIG', 'Config patch must be an object', { status: 400 });
    }
    const { config: current } = loadOrCreateTraeWorkerConfig(hubDir);
    const next = { ...current };
    if (patch.exePath !== undefined) {
        if (typeof patch.exePath !== 'string') {
            throw new types_1.TraeWorkerError('INVALID_CONFIG', 'exePath must be a string', {
                status: 400,
                details: { field: 'exePath' },
            });
        }
        const trimmed = patch.exePath.trim();
        if (trimmed.includes('\0')) {
            throw new types_1.TraeWorkerError('INVALID_CONFIG', 'exePath contains an invalid character', {
                status: 400,
                details: { field: 'exePath' },
            });
        }
        next.exePath = trimmed;
    }
    if (patch.cdpPort !== undefined) {
        next.cdpPort = parsePort(patch.cdpPort, current.cdpPort, 'cdpPort');
    }
    if (patch.mcpPort !== undefined) {
        next.mcpPort = parsePort(patch.mcpPort, current.mcpPort, 'mcpPort');
    }
    if (patch.selectorsPath !== undefined) {
        if (typeof patch.selectorsPath !== 'string' || !patch.selectorsPath.trim()) {
            throw new types_1.TraeWorkerError('INVALID_CONFIG', 'selectorsPath must be a non-empty string', {
                status: 400,
                details: { field: 'selectorsPath' },
            });
        }
        next.selectorsPath = resolveSelectorsPath(hubDir, patch.selectorsPath);
    }
    if (patch.lightweightMode !== undefined) {
        next.lightweightMode = parseLightweightMode(patch.lightweightMode);
    }
    if (patch.userDataDir !== undefined) {
        const dir = parseOptionalDir(patch.userDataDir, 'userDataDir');
        if (dir)
            next.userDataDir = dir;
        else
            delete next.userDataDir;
    }
    if (patch.extensionsDir !== undefined) {
        const dir = parseOptionalDir(patch.extensionsDir, 'extensionsDir');
        if (dir)
            next.extensionsDir = dir;
        else
            delete next.extensionsDir;
    }
    if (patch.lifecycleMode !== undefined) {
        next.lifecycleMode = parseLifecycleMode(patch.lifecycleMode, current.lifecycleMode ?? 'on_demand');
    }
    if (patch.idleTtlMs !== undefined) {
        next.idleTtlMs = parseIdleTtlMs(patch.idleTtlMs, current.idleTtlMs ?? types_1.TRAE_DEFAULT_IDLE_TTL_MS);
    }
    if (patch.offscreenWindow !== undefined) {
        next.offscreenWindow = parseBooleanField(patch.offscreenWindow, 'offscreenWindow', current.offscreenWindow ?? true);
    }
    if (patch.slimProfile !== undefined) {
        next.slimProfile = parseBooleanField(patch.slimProfile, 'slimProfile', current.slimProfile ?? false);
    }
    if (patch.profileSeedDir !== undefined) {
        const dir = parseOptionalDir(patch.profileSeedDir, 'profileSeedDir');
        if (dir)
            next.profileSeedDir = dir;
        else
            delete next.profileSeedDir;
    }
    const file = traeWorkerConfigPath(hubDir);
    writeSecureJsonAtomic(file, next, 0o600);
    try {
        node_fs_1.default.chmodSync(file, 0o600);
    }
    catch {
        /* best-effort */
    }
    return { config: next, path: file };
}
function rotateTraeWorkerTokenInFile(hubDir) {
    const { config } = loadOrCreateTraeWorkerConfig(hubDir);
    const next = { ...config, localToken: generateTraeLocalToken() };
    const file = traeWorkerConfigPath(hubDir);
    writeSecureJsonAtomic(file, next, 0o600);
    try {
        node_fs_1.default.chmodSync(file, 0o600);
    }
    catch {
        /* best-effort */
    }
    return next;
}
function emptyCounts() {
    return { newChat: 0, chatInput: 0, sendButton: 0, stopButton: 0, lastReply: 0 };
}
function countsOf(config) {
    if (!config)
        return emptyCounts();
    return {
        newChat: config.actions.newChat.length,
        chatInput: config.actions.chatInput.length,
        sendButton: config.actions.sendButton.length,
        stopButton: config.actions.stopButton.length,
        lastReply: (config.lastReply ?? []).length,
    };
}
/**
 * Hot-reloading store for `trae-selectors.json`. All CSS selector strings live
 * only in that JSON file; no selector literals exist in TS logic.
 */
class TraeSelectorStore {
    constructor(filePath) {
        this.lastValid = null;
        this.error = null;
        this.statKey = '';
        this.reloadedAt = null;
        this.initialized = false;
        this.filePath = node_path_1.default.resolve(filePath);
    }
    get path() {
        return this.filePath;
    }
    ensureDefaultFile() {
        if (node_fs_1.default.existsSync(this.filePath))
            return;
        try {
            writeSecureJsonAtomic(this.filePath, (0, types_1.createDefaultTraeSelectors)(), 0o600);
        }
        catch (error) {
            this.error = `selectors file could not be created: ${error instanceof Error ? error.message : String(error)}`;
        }
    }
    statSignature() {
        try {
            const st = node_fs_1.default.statSync(this.filePath);
            return `${st.mtimeMs}:${st.size}`;
        }
        catch {
            return null;
        }
    }
    checkForReload(force = false) {
        if (!this.initialized) {
            this.initialized = true;
            this.ensureDefaultFile();
            this.reload(true);
            return;
        }
        const sig = this.statSignature();
        if (sig === null) {
            this.statKey = '';
            this.error = `selectors file not found: ${this.filePath}`;
            return;
        }
        if (!force && sig === this.statKey)
            return;
        this.reload(true);
    }
    reload(force = false) {
        if (!force && !this.initialized)
            return;
        this.initialized = true;
        const sig = this.statSignature();
        if (sig === null) {
            this.statKey = '';
            this.lastValid = null;
            this.error = `selectors file not found: ${this.filePath}`;
            this.reloadedAt = Date.now();
            return;
        }
        this.statKey = sig;
        try {
            const parsed = JSON.parse(node_fs_1.default.readFileSync(this.filePath, 'utf8'));
            const normalized = (0, types_1.normalizeTraeSelectors)(parsed);
            this.lastValid = normalized;
            this.error = null;
        }
        catch (err) {
            this.error =
                err instanceof types_1.TraeWorkerError
                    ? err.message
                    : `invalid selectors JSON: ${err instanceof Error ? err.message : String(err)}`;
        }
        this.reloadedAt = Date.now();
    }
    writeSelectors(content) {
        let parsed = content;
        if (typeof content === 'string') {
            try {
                parsed = JSON.parse(content);
            }
            catch (err) {
                throw new types_1.TraeWorkerError('INVALID_SELECTORS', `Selectors JSON parse error: ${err instanceof Error ? err.message : String(err)}`, { status: 400 });
            }
        }
        const normalized = (0, types_1.normalizeTraeSelectors)(parsed);
        writeSecureJsonAtomic(this.filePath, normalized, 0o600);
        this.initialized = true;
        this.lastValid = normalized;
        this.error = null;
        this.statKey = this.statSignature() ?? '';
        this.reloadedAt = Date.now();
        return normalized;
    }
    getForDispatch() {
        this.checkForReload();
        if (this.error) {
            throw new types_1.TraeWorkerError('SELECTORS_INVALID', `trae-selectors.json invalid: ${this.error}`, {
                status: 400,
                details: { path: this.filePath },
            });
        }
        if (!this.lastValid) {
            throw new types_1.TraeWorkerError('SELECTORS_INVALID', 'trae-selectors.json is not loaded', {
                status: 400,
                details: { path: this.filePath },
            });
        }
        (0, types_1.assertSelectorsDispatchable)(this.lastValid);
        return this.lastValid;
    }
    /** Best-effort selector view for read-only target title probing.
     * Never throws on dispatch-required selectors so self-check can still report CDP health. */
    getForTargeting() {
        this.checkForReload();
        if (this.lastValid)
            return this.lastValid;
        const status = this.getStatus();
        const fallback = (0, types_1.createDefaultTraeSelectors)();
        if (status.targetTitleKeywords.length) {
            fallback.targetTitleKeywords = [...status.targetTitleKeywords];
        }
        return fallback;
    }
    getStatus() {
        this.checkForReload();
        return {
            path: this.filePath,
            loaded: this.lastValid !== null,
            ok: this.error === null && this.lastValid !== null,
            error: this.error,
            targetTitleKeywords: this.lastValid ? [...this.lastValid.targetTitleKeywords] : [],
            counts: countsOf(this.lastValid),
            reloadedAt: this.reloadedAt,
        };
    }
}
exports.TraeSelectorStore = TraeSelectorStore;
//# sourceMappingURL=config.js.map