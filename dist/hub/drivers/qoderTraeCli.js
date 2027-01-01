"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.QoderTraeCliError = void 0;
exports.isQoderProviderId = isQoderProviderId;
exports.isTraeProviderId = isTraeProviderId;
exports.isQoderTraeProviderId = isQoderTraeProviderId;
exports.qoderTraeFamilyOf = qoderTraeFamilyOf;
exports.buildQoderTraeCliProbeEnv = buildQoderTraeCliProbeEnv;
exports.resolveQoderTraeCliBinary = resolveQoderTraeCliBinary;
exports.buildQoderCliArgs = buildQoderCliArgs;
exports.buildTraeCliArgs = buildTraeCliArgs;
exports.parseQoderTraeOutput = parseQoderTraeOutput;
exports.classifyQoderTraeCliError = classifyQoderTraeCliError;
exports.runQoderTraeCliTask = runQoderTraeCliTask;
exports.parseQoderTraeModelList = parseQoderTraeModelList;
exports.probeQoderTraeCliModels = probeQoderTraeCliModels;
exports.prepareQoderRegionConfigDir = prepareQoderRegionConfigDir;
exports.quoteWinCmdArg = quoteWinCmdArg;
exports.launchQoderTraeOneClickAuth = launchQoderTraeOneClickAuth;
/**
 * REQ-025 — Real non-interactive CLI subagent driver for Qoder (`qodercli`)
 * and Trae (`trae-cli exec`), with per-account isolated auth/config dirs.
 *
 * Pure Node stdlib only; no external gateway dependency.
 */
const node_child_process_1 = require("node:child_process");
const node_fs_1 = __importDefault(require("node:fs"));
const node_os_1 = __importDefault(require("node:os"));
const node_path_1 = __importDefault(require("node:path"));
const types_1 = require("../providers/types");
const trae_1 = require("../providers/trae");
const qoder_1 = require("../providers/qoder");
class QoderTraeCliError extends Error {
    constructor(code, message, opts = {}) {
        super(message);
        this.name = 'QoderTraeCliError';
        this.code = code;
        this.exitCode = opts.exitCode ?? null;
        this.retryable =
            opts.retryable ??
                (code === 'RATE_LIMITED' ||
                    code === 'QUOTA_EXHAUSTED' ||
                    code === 'CLI_TIMEOUT' ||
                    code === 'NETWORK_TIMEOUT');
    }
}
exports.QoderTraeCliError = QoderTraeCliError;
function isQoderProviderId(id) {
    if (!id)
        return false;
    const n = id.trim().toLowerCase();
    return n === 'qoder' || n === 'qoder-cn' || n === 'qoder-global' || n === 'qoder-intl';
}
function isTraeProviderId(id) {
    if (!id)
        return false;
    const n = id.trim().toLowerCase();
    return n === 'trae' || n === 'trae-cn' || n === 'trae-global' || n === 'trae-intl';
}
function isQoderTraeProviderId(id) {
    return isQoderProviderId(id) || isTraeProviderId(id);
}
function qoderTraeFamilyOf(id) {
    if (isQoderProviderId(id))
        return 'qoder';
    if (isTraeProviderId(id))
        return 'trae';
    return null;
}
/**
 * Build a CLI probe environment from the same managed-account profile resolution
 * used by task execution (`resolveAccountCliEnv`), so `traex models --json` sees
 * the isolated logged-in `TRAE_HOME` (and qoder sees its `QODER_CONFIG_DIR`).
 */
function buildQoderTraeCliProbeEnv(family, providerId, accounts, baseEnv = process.env) {
    const env = { ...baseEnv };
    const home = env.USERPROFILE || env.HOME || node_os_1.default.homedir();
    try {
        const normalized = (0, types_1.parseProviderId)(providerId) ?? `${family}-cn`;
        const profile = accounts?.resolveAccountCliEnv?.(normalized);
        if (family === 'trae' && profile?.traeHome && profile.traeHome.trim()) {
            const traeHome = profile.traeHome.trim();
            env.TRAE_HOME = traeHome;
            env.TRAECLI_HOME = traeHome;
        }
        if (family === 'qoder' && profile?.configDir && profile.configDir.trim()) {
            env.QODER_CONFIG_DIR = profile.configDir.trim();
        }
        if (family === 'qoder' && !env.QODER_CONFIG_DIR) {
            env.QODER_CONFIG_DIR = node_path_1.default.join(home, normalized === 'qoder-cn' ? '.qoder-cn' : '.qoder');
        }
        if (family === 'trae' && !env.TRAE_HOME) {
            const defaultTraeHome = node_path_1.default.join(home, normalized === 'trae-cn' ? '.trae-cn' : '.trae');
            env.TRAE_HOME = defaultTraeHome;
            if (!env.TRAECLI_HOME)
                env.TRAECLI_HOME = defaultTraeHome;
        }
    }
    catch {
        /* fall back to the base environment */
    }
    return env;
}
function findOnPath(names, env) {
    const pathEnv = env.PATH || env.Path || '';
    const dirs = pathEnv.split(node_path_1.default.delimiter).filter(Boolean);
    const exts = process.platform === 'win32'
        ? (env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
        : [''];
    // Prefer earlier binary names across all PATH directories (e.g. `qodercli`
    // must win over the `qoder` launcher/dispatcher even if `~/.qoder/entry` is
    // earlier in PATH).
    for (const name of names) {
        const hasExt = Boolean(node_path_1.default.extname(name));
        const candidates = hasExt ? [name] : exts.map((ext) => `${name}${ext.toLowerCase()}`);
        for (const dir of dirs) {
            for (const cand of candidates) {
                const full = node_path_1.default.join(dir, cand);
                try {
                    if (node_fs_1.default.existsSync(full) && node_fs_1.default.statSync(full).isFile())
                        return full;
                }
                catch {
                    /* continue */
                }
            }
        }
    }
    return null;
}
function compareQoderVersionDesc(a, b) {
    const parse = (v) => {
        const [corePart, ...preParts] = v.split('-');
        const core = corePart.split('.').map((part) => Number.parseInt(part, 10) || 0);
        return { core, pre: preParts.join('-') };
    };
    const pa = parse(a);
    const pb = parse(b);
    const len = Math.max(pa.core.length, pb.core.length);
    for (let i = 0; i < len; i += 1) {
        const diff = (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
        if (diff !== 0)
            return diff;
    }
    if (!pa.pre && pb.pre)
        return 1;
    if (pa.pre && !pb.pre)
        return -1;
    return pa.pre.localeCompare(pb.pre, 'en', { numeric: true });
}
function findQoderBinaryInInstallDir(installDir, exeName) {
    try {
        const direct = node_path_1.default.join(installDir, exeName);
        if (node_fs_1.default.existsSync(direct) && node_fs_1.default.statSync(direct).isFile())
            return direct;
    }
    catch {
        /* continue to versioned scan */
    }
    let entries;
    try {
        entries = node_fs_1.default.readdirSync(installDir);
    }
    catch {
        return null;
    }
    const prefix = 'qodercli-';
    const versioned = [];
    for (const entry of entries) {
        if (!entry.startsWith(prefix))
            continue;
        let version = entry.slice(prefix.length);
        if (process.platform === 'win32') {
            if (!/\.exe$/i.test(version))
                continue;
            version = version.slice(0, -4);
        }
        if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version))
            continue;
        const full = node_path_1.default.join(installDir, entry);
        try {
            if (node_fs_1.default.statSync(full).isFile())
                versioned.push({ version, full });
        }
        catch {
            /* skip unreadable entries */
        }
    }
    if (versioned.length === 0)
        return null;
    versioned.sort((a, b) => compareQoderVersionDesc(a.version, b.version));
    return versioned[0].full;
}
function inferQoderRegionFromBinaryPath(binaryPath, home) {
    let resolved = node_path_1.default.resolve(binaryPath);
    try {
        resolved = node_fs_1.default.realpathSync(binaryPath);
    }
    catch {
        /* keep lexical path */
    }
    const resolvedHome = node_path_1.default.resolve(home);
    const isInside = (base) => resolved === base || resolved.startsWith(`${base}${node_path_1.default.sep}`);
    if (isInside(node_path_1.default.join(resolvedHome, '.qoder-cn')))
        return 'cn';
    if (isInside(node_path_1.default.join(resolvedHome, '.qoder')))
        return 'global';
    return null;
}
function resolveQoderTraeCliBinary(family, env = process.env, override, providerId) {
    if (override && override.trim()) {
        const cmd = override.trim();
        const exists = node_fs_1.default.existsSync(cmd);
        return { family, command: cmd, argsPrefix: [], available: exists, source: exists ? 'override' : 'missing' };
    }
    const home = env.USERPROFILE || env.HOME || node_os_1.default.homedir();
    const localAppData = env.LOCALAPPDATA || node_path_1.default.join(home, 'AppData', 'Local');
    // Region-aware Qoder lookup: CN must prefer the CN CLI install so it never
    // silently launches the international `~/.qoder` binary against `api.qoder.sh`.
    const canonicalProvider = providerId !== undefined ? (0, types_1.parseProviderId)(providerId) : null;
    const qoderRegion = family === 'qoder'
        ? canonicalProvider === 'qoder-cn'
            ? 'cn'
            : canonicalProvider === 'qoder-global'
                ? 'global'
                : null
        : null;
    const traeRegion = family === 'trae'
        ? canonicalProvider === 'trae-cn'
            ? 'cn'
            : canonicalProvider === 'trae-global'
                ? 'global'
                : null
        : null;
    const traeExeNames = process.platform === 'win32'
        ? ['traex.exe', 'trae-cli.cmd', 'traecli.exe']
        : ['traex', 'trae-cli', 'traecli'];
    const qoderExeName = process.platform === 'win32' ? 'qodercli.exe' : 'qodercli';
    const qoderGlobalInstallDir = node_path_1.default.join(home, '.qoder', 'bin', 'qodercli');
    const qoderCnInstallDir = node_path_1.default.join(home, '.qoder-cn', 'bin', 'qodercli');
    const knownPaths = family === 'qoder'
        ? qoderRegion === 'cn'
            ? [
                { qoderInstallDir: qoderCnInstallDir, region: 'cn' },
                { qoderInstallDir: qoderGlobalInstallDir, region: 'global' },
            ]
            : qoderRegion === 'global'
                ? [
                    { qoderInstallDir: qoderGlobalInstallDir, region: 'global' },
                    { qoderInstallDir: qoderCnInstallDir, region: 'cn' },
                ]
                : [
                    { qoderInstallDir: qoderGlobalInstallDir, region: 'global' },
                    { qoderInstallDir: qoderCnInstallDir, region: 'cn' },
                ]
        : (() => {
            const cnBinDir = node_path_1.default.join(home, '.trae-cn', 'bin');
            const globalBinDir = node_path_1.default.join(home, '.trae', 'bin');
            const regionDirs = traeRegion === 'cn' ? [cnBinDir, globalBinDir] : [globalBinDir, cnBinDir];
            const traeCandidates = [];
            for (const dir of regionDirs) {
                for (const name of traeExeNames)
                    traeCandidates.push({ path: node_path_1.default.join(dir, name) });
            }
            if (process.platform !== 'win32') {
                for (const name of traeExeNames) {
                    traeCandidates.push({ path: node_path_1.default.join(home, '.local', 'bin', name) });
                }
            }
            const traeCliBinDir = node_path_1.default.join(localAppData, 'Programs', 'TraeCLI', 'bin');
            for (const name of traeExeNames)
                traeCandidates.push({ path: node_path_1.default.join(traeCliBinDir, name) });
            return traeCandidates;
        })();
    for (const candidate of knownPaths) {
        let resolvedPath = null;
        if (candidate.qoderInstallDir) {
            resolvedPath = findQoderBinaryInInstallDir(candidate.qoderInstallDir, qoderExeName);
        }
        else if (candidate.path) {
            try {
                if (node_fs_1.default.existsSync(candidate.path) && node_fs_1.default.statSync(candidate.path).isFile()) {
                    resolvedPath = candidate.path;
                }
            }
            catch {
                resolvedPath = null;
            }
        }
        if (resolvedPath) {
            return {
                family,
                command: resolvedPath,
                argsPrefix: [],
                available: true,
                source: 'known_path',
                ...(qoderRegion ? { regionMatched: candidate.region === qoderRegion } : {}),
            };
        }
    }
    const onPath = findOnPath(family === 'qoder' ? ['qodercli', 'qoder'] : ['traex', 'trae-cli', 'traecli'], env);
    if (onPath) {
        const regionMatched = qoderRegion
            ? inferQoderRegionFromBinaryPath(onPath, home) === qoderRegion
            : false;
        return {
            family,
            command: onPath,
            argsPrefix: [],
            available: true,
            source: 'path',
            ...(qoderRegion ? { regionMatched } : {}),
        };
    }
    return {
        family,
        command: family === 'qoder' ? 'qodercli' : 'trae-cli',
        argsPrefix: [],
        available: false,
        source: 'missing',
        ...(qoderRegion ? { regionMatched: false } : {}),
    };
}
function mapQoderPermissionMode(mode) {
    switch (mode) {
        case 'bypassPermissions':
            return 'bypass_permissions';
        case 'dontAsk':
            return 'dont_ask';
        case 'auto':
            return 'auto';
        case 'default':
        case 'plan':
            return 'default';
        case 'acceptEdits':
        default:
            return 'accept_edits';
    }
}
function buildQoderCliArgs(opts) {
    const args = ['-p', '-o', 'json'];
    if (opts.cwd)
        args.push('-w', opts.cwd);
    if (opts.model && opts.model.trim() && opts.model !== 'qoder-default') {
        args.push('-m', opts.model.trim());
    }
    if (opts.configDir && opts.configDir.trim()) {
        args.push('--config-dir', opts.configDir.trim());
    }
    if (opts.sessionId && opts.sessionId.trim()) {
        args.push('-r', opts.sessionId.trim());
    }
    args.push('--permission-mode', mapQoderPermissionMode(opts.permissionMode));
    return args;
}
function buildTraeCliArgs(opts) {
    const args = ['exec'];
    if (opts.sessionId && opts.sessionId.trim()) {
        args.push('resume', opts.sessionId.trim());
    }
    if (opts.cwd)
        args.push('-C', opts.cwd);
    args.push('--skip-git-repo-check');
    if (opts.model && opts.model.trim() && opts.model !== 'trae-default') {
        args.push('-m', opts.model.trim());
    }
    // Verified `traex exec --help`: sandbox `-s` and `--permission-mode` are
    // mutually exclusive. Native permission modes bypass_permissions/auto are
    // passed directly; all other modes fall back to the sandbox flag only.
    if (opts.permissionMode === 'bypassPermissions') {
        args.push('--permission-mode', 'bypass_permissions');
    }
    else if (opts.permissionMode === 'auto') {
        args.push('--permission-mode', 'auto');
    }
    else {
        args.push('-s', opts.mode === 'offload' ? 'read-only' : 'workspace-write');
    }
    args.push('-');
    return args;
}
function parseQoderTraeOutput(rawStdout, fallbackModel) {
    const trimmed = (rawStdout || '').trim();
    const emptyTokens = { input: 0, output: 0, total: 0 };
    if (!trimmed)
        return { text: '', model: fallbackModel, tokens: emptyTokens };
    // Try whole JSON or last JSON line (NDJSON / stream-json friendly).
    const candidates = [trimmed];
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
            candidates.push(lines[i]);
            break;
        }
    }
    for (const cand of candidates) {
        try {
            const parsed = JSON.parse(cand);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const text = typeof parsed.result === 'string'
                    ? parsed.result
                    : typeof parsed.text === 'string'
                        ? parsed.text
                        : typeof parsed.content === 'string'
                            ? parsed.content
                            : typeof parsed.message === 'string'
                                ? parsed.message
                                : '';
                const sessionId = typeof parsed.session_id === 'string'
                    ? parsed.session_id
                    : typeof parsed.sessionId === 'string'
                        ? parsed.sessionId
                        : undefined;
                const model = typeof parsed.model === 'string' && parsed.model.trim()
                    ? parsed.model.trim()
                    : fallbackModel;
                const usage = (parsed.usage && typeof parsed.usage === 'object'
                    ? parsed.usage
                    : null);
                const input = Number(usage?.input_tokens ?? usage?.prompt_tokens ?? 0) || 0;
                const output = Number(usage?.output_tokens ?? usage?.completion_tokens ?? 0) || 0;
                const total = Number(usage?.total_tokens ?? input + output) || input + output;
                if (text || sessionId) {
                    return {
                        text: text || trimmed,
                        ...(sessionId ? { sessionId } : {}),
                        ...(model ? { model } : {}),
                        tokens: { input, output, total },
                    };
                }
            }
        }
        catch {
            /* fall through to plain text */
        }
    }
    return { text: trimmed, model: fallbackModel, tokens: emptyTokens };
}
const NETWORK_TIMEOUT_ERROR_RE = /TimeoutError|Request\s+timed\s+out|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|An\s+unexpected\s+critical\s+error\s+occurred\s*:\s*undefined/i;
function cleanQoderTraeCliErrorText(raw) {
    return raw
        // qodercli prints `... occurred:undefined` when the underlying network
        // failure carries no message; strip the meaningless suffix and hint at cause.
        .replace(/:\s*undefined\b/gi, '')
        .replace(/An\s+unexpected\s+critical\s+error\s+occurred/gi, 'An unexpected critical error occurred (network timeout or connection failure)')
        .trim();
}
function classifyQoderTraeCliError(exitCode, stdout, stderr, family) {
    const combined = `${stderr || ''}\n${stdout || ''}`.trim();
    const readable = cleanQoderTraeCliErrorText(combined);
    const sample = readable.slice(0, 400) || `${family} CLI exited with code ${exitCode ?? 'unknown'}`;
    if (/not\s+logged\s+in|unauthorized|auth(?:entication)?\s+(?:required|failed|expired)|401|login\s+required/i.test(combined)) {
        return new QoderTraeCliError('AUTH_REQUIRED', `${family} CLI requires login: ${sample}`, { exitCode, retryable: false });
    }
    if (/quota\s+exhausted|insufficient\s+credits?|out\s+of\s+credits?|402|balance/i.test(combined)) {
        return new QoderTraeCliError('QUOTA_EXHAUSTED', `${family} CLI quota exhausted: ${sample}`, { exitCode, retryable: true });
    }
    if (/rate\s+limit|too\s+many\s+requests|429/i.test(combined)) {
        return new QoderTraeCliError('RATE_LIMITED', `${family} CLI rate limited: ${sample}`, { exitCode, retryable: true });
    }
    if (NETWORK_TIMEOUT_ERROR_RE.test(combined)) {
        return new QoderTraeCliError('NETWORK_TIMEOUT', `${family} CLI network timeout: ${sample}`, {
            exitCode,
            retryable: true,
        });
    }
    return new QoderTraeCliError('CLI_FAILED', `${family} CLI failed (exit ${exitCode ?? 'null'}): ${sample}`, { exitCode, retryable: false });
}
async function runQoderTraeCliTask(options) {
    const family = qoderTraeFamilyOf(options.providerId);
    if (!family) {
        throw new QoderTraeCliError('CLI_FAILED', `Unsupported Qoder/Trae providerId: ${options.providerId}`);
    }
    const env = { ...(options.env ?? process.env) };
    // Enforce anti-recursion guard inside spawned CLI subagents.
    const prevDepth = Number(env.AGY_DELEGATION_DEPTH ?? 0);
    env.AGY_DELEGATION_DEPTH = String(Number.isFinite(prevDepth) ? prevDepth + 1 : 1);
    if (family === 'trae' && options.traeHome && options.traeHome.trim()) {
        env.TRAE_HOME = options.traeHome.trim();
    }
    if (family === 'qoder') {
        const configDir = options.configDir?.trim();
        if (configDir) {
            env.QODER_CONFIG_DIR = configDir;
        }
        else if ((0, types_1.parseProviderId)(options.providerId) === 'qoder-cn' &&
            !env.QODER_CONFIG_DIR?.trim()) {
            // Never let a qoder-cn task fall back to the international `~/.qoder`
            // config directory (and its `api.qoder.sh` endpoint).
            const home = env.USERPROFILE?.trim() || env.HOME?.trim() || node_os_1.default.homedir();
            env.QODER_CONFIG_DIR = node_path_1.default.join(home, '.qoder-cn');
        }
    }
    const bin = resolveQoderTraeCliBinary(family, env, options.binaryOverride, options.providerId);
    if (!bin.available) {
        throw new QoderTraeCliError('CLI_NOT_FOUND', `${family === 'qoder' ? 'qodercli' : 'trae-cli'} binary not found. Install the official CLI and log in first.`, { retryable: false });
    }
    const args = family === 'qoder' ? buildQoderCliArgs(options) : buildTraeCliArgs(options);
    const startMs = Date.now();
    const timeoutMs = Math.max(5000, Math.min(options.timeoutMs ?? 180000, 600000));
    const useShell = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin.command);
    return new Promise((resolve, reject) => {
        if (options.signal?.aborted) {
            reject(new QoderTraeCliError('CLI_ABORTED', `${family} CLI task aborted before start`, { retryable: false }));
            return;
        }
        let safeCwd = options.cwd || process.cwd();
        try {
            const st = node_fs_1.default.statSync(safeCwd);
            if (!st.isDirectory())
                safeCwd = node_path_1.default.dirname(safeCwd);
        }
        catch {
            safeCwd = process.cwd();
        }
        const spawnCommand = useShell ? quoteWinCmdArg(bin.command) : bin.command;
        const spawnArgs = useShell ? [...bin.argsPrefix, ...args].map(quoteWinCmdArg) : [...bin.argsPrefix, ...args];
        const child = (0, node_child_process_1.spawn)(spawnCommand, spawnArgs, {
            cwd: safeCwd,
            env,
            shell: useShell,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        const stdoutChunks = [];
        const stderrChunks = [];
        let settled = false;
        const cleanup = () => {
            clearTimeout(timer);
            options.signal?.removeEventListener('abort', onAbort);
        };
        const killChild = () => {
            try {
                child.kill('SIGTERM');
            }
            catch {
                /* ignore */
            }
        };
        const onAbort = () => {
            if (settled)
                return;
            settled = true;
            cleanup();
            killChild();
            reject(new QoderTraeCliError('CLI_ABORTED', `${family} CLI task aborted`, { retryable: false }));
        };
        const timer = setTimeout(() => {
            if (settled)
                return;
            settled = true;
            cleanup();
            killChild();
            reject(new QoderTraeCliError('CLI_TIMEOUT', `${family} CLI timed out after ${timeoutMs}ms`, { retryable: true }));
        }, timeoutMs);
        timer.unref?.();
        options.signal?.addEventListener('abort', onAbort, { once: true });
        child.stdout?.on('data', (chunk) => {
            stdoutChunks.push(chunk);
            try {
                options.onProgress?.({ bytes: chunk.length, stream: 'stdout' });
            }
            catch {
                /* ignore progress callback errors */
            }
        });
        child.stderr?.on('data', (chunk) => {
            stderrChunks.push(chunk);
            try {
                options.onProgress?.({ bytes: chunk.length, stream: 'stderr' });
            }
            catch {
                /* ignore progress callback errors */
            }
        });
        child.on('error', (err) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            reject(new QoderTraeCliError('CLI_NOT_FOUND', `Failed to spawn ${family} CLI: ${err.message}`, { retryable: false }));
        });
        child.on('close', (code) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            const stdout = Buffer.concat(stdoutChunks).toString('utf8');
            const stderr = Buffer.concat(stderrChunks).toString('utf8');
            if (code !== 0) {
                reject(classifyQoderTraeCliError(code, stdout, stderr, family));
                return;
            }
            const parsed = parseQoderTraeOutput(stdout, options.model);
            resolve({
                text: parsed.text,
                ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
                ...(parsed.model ? { model: parsed.model } : {}),
                tokens: parsed.tokens,
                latencyMs: Date.now() - startMs,
                family,
                exitCode: 0,
            });
        });
        try {
            child.stdin?.write(options.prompt);
            child.stdin?.end();
        }
        catch {
            /* stdin may close early */
        }
    });
}
const UNAVAILABLE_LINE_RE = /\b(locked|unavailable|disabled|upgrade|pro[\s_-]*only|enterprise[\s_-]*only|plan[\s_-]*required|not[\s_-]*included|no[\s_-]*access)\b|🔒|✗|不可用|需升级|套餐不支持/i;
function parseQoderTraeModelList(stdout, opts) {
    const trimmed = (stdout || '').trim();
    if (!trimmed)
        return [];
    // 1. Try JSON array or { models: [...] } / { data: [...] }
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        try {
            const parsed = JSON.parse(trimmed);
            const arr = Array.isArray(parsed)
                ? parsed
                : parsed && typeof parsed === 'object'
                    ? (parsed.models ?? parsed.data)
                    : null;
            if (Array.isArray(arr)) {
                const out = [];
                const seen = new Set();
                for (const item of arr) {
                    if (typeof item === 'string' && item.trim()) {
                        const id = item.trim();
                        if (!seen.has(id)) {
                            seen.add(id);
                            out.push({ id, available: true });
                        }
                    }
                    else if (item && typeof item === 'object') {
                        const rec = item;
                        const id = String(rec.id ?? rec.name ?? rec.model ?? '').trim();
                        if (!id || seen.has(id))
                            continue;
                        seen.add(id);
                        const explicitlyUnavailable = rec.available === false ||
                            rec.enabled === false ||
                            rec.locked === true ||
                            rec.planRestricted === true;
                        const reason = typeof rec.unavailableReason === 'string' && rec.unavailableReason.trim()
                            ? rec.unavailableReason.trim()
                            : typeof rec.reason === 'string' && rec.reason.trim()
                                ? rec.reason.trim()
                                : explicitlyUnavailable
                                    ? 'plan_restricted'
                                    : undefined;
                        out.push({
                            id,
                            available: !explicitlyUnavailable,
                            ...(reason ? { unavailableReason: reason } : {}),
                        });
                    }
                }
                if (out.length > 0)
                    return out;
            }
        }
        catch {
            // Not valid JSON; fall through to text/help parser.
        }
    }
    // 2. Try --help `--model` choices pattern
    const choicesMatch = /--model[^\n]*\(choices:\s*([^)]+)\)/i.exec(trimmed);
    if (choicesMatch?.[1]) {
        const out = [];
        const seen = new Set();
        for (const part of choicesMatch[1].split(',')) {
            const id = part.trim().replace(/^['"`]|['"`]$/g, '');
            if (id && /^[A-Za-z0-9._:/-]{2,80}$/.test(id) && !seen.has(id)) {
                seen.add(id);
                out.push({ id, available: true });
            }
        }
        if (out.length > 0)
            return out;
    }
    // 3. Plain line/table output with optional unavailable/locked markers.
    // Never parse CLI `--help` pages line-by-line (avoids polluting model lists with
    // subcommands/prose like `Run`, `traecli`, `resume`, `fork`, `Additional`).
    const looksLikeHelpPage = opts?.helpOutputOnly === true ||
        (/^\s*usage\s*:/im.test(trimmed) && /\b(?:options|commands|flags|arguments)\s*:/im.test(trimmed));
    if (looksLikeHelpPage)
        return [];
    const out = [];
    const seen = new Set();
    for (const rawLine of trimmed.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line ||
            /^[-=]+$/.test(line) ||
            line.endsWith(':') ||
            /^(?:model|name|available|id|usage|options|commands|additional|examples?|notes?|flags|arguments|description|error|warning|see|for|the|use|run|default)\b/i.test(line)) {
            continue;
        }
        const cleaned = line.replace(/^[-*•✓✗🔒]\s*/, '');
        const token = cleaned.split(/[\s|,]+/)[0]?.trim();
        if (!token || !/^[A-Za-z0-9._:/-]{2,80}$/.test(token) || seen.has(token))
            continue;
        // Skip CLI flags like --help
        if (token.startsWith('-'))
            continue;
        seen.add(token);
        const unavailable = UNAVAILABLE_LINE_RE.test(line);
        out.push({
            id: token,
            available: !unavailable,
            ...(unavailable ? { unavailableReason: 'plan_restricted' } : {}),
        });
    }
    return out;
}
function probeQoderTraeCliModels(family, env = process.env, override, providerId) {
    const bin = resolveQoderTraeCliBinary(family, env, override, providerId);
    const cliName = family === 'qoder' ? 'qodercli' : 'trae-cli';
    if (!bin.available) {
        return {
            available: false,
            binaryPath: bin.command,
            models: [],
            modelDetails: [],
            error: `${family} CLI binary not found (${cliName}). Install the official CLI and log in first.`,
            errorCode: 'cli_not_found',
        };
    }
    const probeCommands = family === 'qoder'
        ? [['--list-models'], ['models', '--json'], ['models'], ['model', 'list'], ['--help']]
        : [['models', '--json'], ['models'], ['model', 'list'], ['exec', '--help'], ['--help']];
    const useShell = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin.command);
    let sawSuccessfulCommand = false;
    for (const args of probeCommands) {
        const probeCommand = useShell ? quoteWinCmdArg(bin.command) : bin.command;
        const probeArgs = useShell ? args.map(quoteWinCmdArg) : args;
        const res = (0, node_child_process_1.spawnSync)(probeCommand, probeArgs, {
            encoding: 'utf8',
            timeout: 8000,
            windowsHide: true,
            shell: useShell,
            env,
        });
        if (res.error || res.status !== 0 || !res.stdout)
            continue;
        sawSuccessfulCommand = true;
        const helpOnly = args.includes('--help');
        const parsed = parseQoderTraeModelList(res.stdout, { helpOutputOnly: helpOnly });
        if (parsed.length > 0) {
            return {
                available: true,
                binaryPath: bin.command,
                models: parsed.map((m) => m.id),
                modelDetails: parsed,
                ...(helpOnly ? { helpOnlyFallback: true } : {}),
            };
        }
    }
    return {
        available: false,
        binaryPath: bin.command,
        models: [],
        modelDetails: [],
        error: sawSuccessfulCommand
            ? `${family} CLI returned no parseable models`
            : `${family} CLI model probe failed (${cliName} did not return a model list)`,
        errorCode: sawSuccessfulCommand ? 'empty_model_list' : 'probe_failed',
    };
}
function prepareQoderRegionConfigDir(region, env) {
    const home = env.USERPROFILE?.trim() || env.HOME?.trim() || node_os_1.default.homedir();
    const dirName = region === 'global' ? '.qoder' : '.qoder-cn';
    const desiredRegion = region === 'global' ? 'global' : 'cn';
    const dir = node_path_1.default.join(home, dirName);
    node_fs_1.default.mkdirSync(dir, { recursive: true });
    const settingsFile = node_path_1.default.join(dir, 'settings.json');
    let root = {};
    try {
        const parsed = JSON.parse(node_fs_1.default.readFileSync(settingsFile, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            root = parsed;
        }
    }
    catch {
        root = {};
    }
    const existingSecurity = root.security;
    const security = existingSecurity && typeof existingSecurity === 'object' && !Array.isArray(existingSecurity)
        ? { ...existingSecurity }
        : {};
    const existingAuth = security.auth;
    const auth = existingAuth && typeof existingAuth === 'object' && !Array.isArray(existingAuth)
        ? { ...existingAuth }
        : {};
    if (auth.qoderRegion !== desiredRegion) {
        auth.qoderRegion = desiredRegion;
        security.auth = auth;
        root.security = security;
        const tmpFile = `${settingsFile}.${process.pid}.tmp`;
        node_fs_1.default.writeFileSync(tmpFile, JSON.stringify(root, null, 2), 'utf8');
        try {
            node_fs_1.default.renameSync(tmpFile, settingsFile);
        }
        catch (error) {
            try {
                node_fs_1.default.rmSync(tmpFile, { force: true });
            }
            catch {
                /* ignore cleanup failure */
            }
            throw error;
        }
    }
    return dir;
}
const SUPPORTED_PROVIDERS = ['trae-cn', 'trae-global', 'qoder-cn', 'qoder-global'];
function sanitizeMessage(value, fallback) {
    if (typeof value !== 'string' || !value.trim())
        return fallback;
    const cleaned = value
        .replace(/[A-Za-z]:\\[^\s"'<>|]+/g, '<path>')
        .replace(/\/(?:Users|home|root)\/[^\s"'<>|]+/g, '<path>')
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .trim();
    return (cleaned || fallback).slice(0, 240);
}
/** Quote an argument for Windows cmd.exe when spawning .cmd/.bat shims with shell:true. */
function quoteWinCmdArg(arg) {
    if (arg.length === 0)
        return '""';
    if (/^".*"$/.test(arg))
        return arg;
    if (!/[\s"&|<>^()%!]/.test(arg))
        return arg;
    return `"${arg.replace(/"/g, '""')}"`;
}
function needsShell(cmd) {
    return process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
}
function defaultProbeCliLoginHelp(cmd, env) {
    try {
        const useShell = needsShell(cmd);
        const res = (0, node_child_process_1.spawnSync)(useShell ? quoteWinCmdArg(cmd) : cmd, useShell ? ['--help'].map(quoteWinCmdArg) : ['--help'], {
            env,
            shell: useShell,
            windowsHide: true,
            timeout: 8000,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        if (res.error)
            return false;
        const output = `${res.stdout || ''}\n${res.stderr || ''}`;
        return /\blogin\b/i.test(output);
    }
    catch {
        return false;
    }
}
function defaultSpawnLogin(cmd, args, opts) {
    let exitResolve = () => { };
    const exitPromise = new Promise((resolve) => {
        exitResolve = resolve;
    });
    let child;
    try {
        child = (0, node_child_process_1.spawn)(cmd, args, {
            shell: opts.shell,
            env: opts.env,
            windowsHide: true,
            stdio: ['ignore', 'ignore', 'ignore'],
        });
    }
    catch (error) {
        return {
            ok: false,
            error: error instanceof Error ? error.message : 'spawn_failed',
            waitExit: async () => null,
            cancel: () => { },
        };
    }
    let settled = false;
    const finish = (code) => {
        if (settled)
            return;
        settled = true;
        exitResolve(code);
    };
    child.once('error', () => finish(null));
    child.once('close', (code) => finish(typeof code === 'number' ? code : null));
    return {
        ok: true,
        waitExit: () => exitPromise,
        cancel: () => {
            try {
                child.kill();
            }
            catch {
                /* ignore */
            }
        },
    };
}
async function waitForExitBounded(waitExit, timeoutMs) {
    let timer;
    try {
        return await Promise.race([
            waitExit().catch(() => null),
            new Promise((resolve) => {
                timer = setTimeout(() => resolve('timeout'), timeoutMs);
                timer.unref?.();
            }),
        ]);
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
const defaultSleep = (ms) => new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
});
async function launchQoderTraeOneClickAuth(input, deps) {
    const providerId = typeof input?.providerId === 'string' ? input.providerId.trim().toLowerCase() : '';
    if (!SUPPORTED_PROVIDERS.includes(providerId)) {
        return {
            ok: false,
            error: 'unsupported_provider',
            message: 'One-click authorization is only available for trae-cn, trae-global, qoder-cn, qoder-global.',
        };
    }
    const family = providerId.startsWith('trae') ? 'trae' : 'qoder';
    const region = providerId.endsWith('-global') ? 'global' : 'cn';
    const label = `${family === 'trae' ? 'Trae' : 'Qoder'} ${region === 'global' ? 'Global' : 'CN'}`;
    const env = deps.env ?? process.env;
    // Isolated (multi-account) authorization directory. Qoder uses its config
    // dir, Trae uses its home dir; both fall back to the generic profileDir.
    const isolatedDirRaw = family === 'qoder'
        ? input?.configDir || input?.profileDir
        : input?.traeHome || input?.profileDir;
    const isolatedDir = typeof isolatedDirRaw === 'string' ? isolatedDirRaw.trim() || undefined : undefined;
    if (isolatedDir) {
        try {
            node_fs_1.default.mkdirSync(isolatedDir, { recursive: true, mode: 0o700 });
        }
        catch {
            /* best-effort: surface failures through the spawn/login path */
        }
    }
    const resolveBinaryImpl = deps.resolveBinary ?? resolveQoderTraeCliBinary;
    const spawnLoginImpl = deps.spawnLogin ?? defaultSpawnLogin;
    const probeHelp = deps.probeCliLoginHelp ?? defaultProbeCliLoginHelp;
    const sleep = deps.sleep ?? defaultSleep;
    const now = deps.now ?? Date.now;
    const timeoutMs = typeof deps.timeoutMs === 'number' && deps.timeoutMs >= 0 ? deps.timeoutMs : 120000;
    const pollMs = typeof deps.pollMs === 'number' && deps.pollMs > 0 ? deps.pollMs : 2000;
    const requestedMode = input.mode === 'cli' || input.mode === 'browser' ? input.mode : 'auto';
    const officialUrl = family === 'trae' ? trae_1.TRAE_REGION_PROFILES[region].website : qoder_1.QODER_REGION_PROFILES[region].website;
    const canBrowser = typeof deps.openExternal === 'function' &&
        typeof officialUrl === 'string' &&
        officialUrl.startsWith('https://');
    const emit = (status, message) => {
        try {
            deps.onStatus?.({ status, message });
        }
        catch {
            /* status callbacks are best-effort */
        }
    };
    const readCredential = async () => {
        if (isolatedDir) {
            // Isolated account: inspect ONLY the isolated directory. Falling back to
            // the default (global) credential check would report a brand new
            // isolated account as already logged in because the global credential is
            // unrelated to it.
            try {
                const present = family === 'qoder'
                    ? node_fs_1.default.existsSync(node_path_1.default.join(isolatedDir, '.auth', 'user')) ||
                        node_fs_1.default.existsSync(node_path_1.default.join(isolatedDir, 'auth.v1.dat'))
                    : node_fs_1.default.existsSync(node_path_1.default.join(isolatedDir, 'auth.json')) ||
                        node_fs_1.default.existsSync(node_path_1.default.join(isolatedDir, 'globalStorage', 'storage.json'));
                return present
                    ? { loggedIn: true, status: 'valid' }
                    : { loggedIn: false, status: 'missing' };
            }
            catch {
                return { loggedIn: false, status: 'missing' };
            }
        }
        if (typeof deps.checkCredential !== 'function')
            return { loggedIn: false, status: 'missing' };
        try {
            const res = await deps.checkCredential();
            if (res && typeof res === 'object')
                return { loggedIn: res.loggedIn === true, status: String(res.status || 'missing') };
        }
        catch {
            /* treat as absent */
        }
        return { loggedIn: false, status: 'missing' };
    };
    const fail = (error, message, mode) => {
        emit('error', message);
        return {
            ok: false,
            providerId,
            family,
            region,
            ...(mode ? { mode } : {}),
            loggedIn: false,
            error,
            message,
        };
    };
    emit('starting', `Preparing ${label} authorization…`);
    let binary = null;
    try {
        binary = resolveBinaryImpl(family, env, undefined, providerId);
    }
    catch {
        binary = null;
    }
    const cliAvailable = Boolean(binary && binary.available && binary.command);
    const cliSupportsLogin = requestedMode !== 'browser' &&
        cliAvailable &&
        (() => {
            try {
                return probeHelp(binary.command, env) === true;
            }
            catch {
                return false;
            }
        })();
    // When a stale/expired credential exists, best-effort logout via the CLI
    // before starting a new login. Desktop client files are never touched.
    let launch = null;
    let launchFailed = false;
    let launchError;
    let exited = false;
    let exitCode = null;
    let mode = null;
    let browserOpened = false;
    let qoderConfigDir = null;
    let qoderSpawnEnv = env;
    if (family === 'qoder' && cliSupportsLogin) {
        // Isolated accounts must not touch the default region config dir, so the
        // isolated directory replaces it as both env and --config-dir target.
        qoderConfigDir = isolatedDir ?? prepareQoderRegionConfigDir(region, env);
        qoderSpawnEnv = { ...env, QODER_CONFIG_DIR: qoderConfigDir };
    }
    // Region-isolated Trae login: CN and Global must never share TRAE_HOME so a
    // `trae-cn` login cannot be reused by `trae-global` (and vice versa).
    const home = env.USERPROFILE || env.HOME || node_os_1.default.homedir();
    const traeDefaultHome = env.TRAE_HOME?.trim() || node_path_1.default.join(home, region === 'cn' ? '.trae-cn' : '.trae');
    const traeHomeDir = isolatedDir ?? traeDefaultHome;
    const traeSpawnEnv = {
        ...env,
        TRAE_HOME: traeHomeDir,
        TRAECLI_HOME: isolatedDir ?? (env.TRAECLI_HOME?.trim() || traeHomeDir),
    };
    const loginSpawnEnv = family === 'qoder' && qoderConfigDir ? qoderSpawnEnv : family === 'trae' ? traeSpawnEnv : env;
    try {
        if (cliSupportsLogin) {
            const initial = await readCredential();
            if (initial.status === 'expired' || initial.status === 'invalid') {
                try {
                    const args = [
                        ...(binary?.argsPrefix ?? []),
                        ...(qoderConfigDir ? ['--config-dir', qoderConfigDir] : []),
                        'logout',
                    ];
                    const useShell = needsShell(binary.command);
                    const spawnCommand = useShell ? quoteWinCmdArg(binary.command) : binary.command;
                    const spawnArgs = useShell ? args.map(quoteWinCmdArg) : args;
                    const logout = spawnLoginImpl(spawnCommand, spawnArgs, {
                        shell: useShell,
                        env: loginSpawnEnv,
                    });
                    if (logout && logout.ok) {
                        const outcome = await waitForExitBounded(logout.waitExit, 5000);
                        if (outcome === 'timeout') {
                            try {
                                logout.cancel();
                            }
                            catch {
                                /* ignore */
                            }
                        }
                    }
                }
                catch {
                    /* logout is best-effort */
                }
            }
        }
        if (requestedMode !== 'browser' && cliSupportsLogin) {
            try {
                const loginArgs = [
                    ...(binary?.argsPrefix ?? []),
                    ...(qoderConfigDir ? ['--config-dir', qoderConfigDir] : []),
                    'login',
                ];
                const useShell = needsShell(binary.command);
                const spawnCommand = useShell ? quoteWinCmdArg(binary.command) : binary.command;
                const spawnArgs = useShell ? loginArgs.map(quoteWinCmdArg) : loginArgs;
                const res = spawnLoginImpl(spawnCommand, spawnArgs, {
                    shell: useShell,
                    env: loginSpawnEnv,
                });
                if (res && res.ok) {
                    launch = res;
                    mode = 'cli_login';
                    void res.waitExit().then((code) => {
                        exited = true;
                        exitCode = code;
                    }, () => {
                        exited = true;
                        exitCode = null;
                    });
                }
                else {
                    launchFailed = true;
                    launchError = res?.error;
                }
            }
            catch (error) {
                launchFailed = true;
                launchError = error instanceof Error ? error.message : 'spawn_failed';
            }
            if (launchFailed && launchError && /cancel/i.test(launchError)) {
                return fail('login_cancelled', `${label} authorization was cancelled.`);
            }
        }
        if (!mode) {
            if (canBrowser) {
                try {
                    await deps.openExternal(officialUrl);
                    mode = 'browser';
                    browserOpened = true;
                }
                catch (error) {
                    return fail(cliAvailable ? 'login_command_failed' : 'cli_missing', `${label} authorization failed: ${sanitizeMessage(error instanceof Error ? error.message : error, 'could not open the official login page')}.`);
                }
            }
            else {
                return fail(cliAvailable ? 'login_command_failed' : 'cli_missing', cliAvailable
                    ? `The ${label} CLI login command failed and no browser fallback is available.`
                    : `The ${label} CLI was not found and no browser fallback is available.`);
            }
        }
        emit('waiting', mode === 'cli_login'
            ? `Waiting for ${label} CLI login to complete…`
            : `Complete the ${label} login in your browser…`);
        const start = now();
        const maxIterations = Math.max(1, Math.ceil(timeoutMs / pollMs)) + 2;
        let sawLoggedIn = false;
        let probeError;
        for (let i = 0; i < maxIterations; i += 1) {
            if (launch && exited && mode === 'cli_login' && exitCode !== 0) {
                if (canBrowser && !browserOpened) {
                    try {
                        await deps.openExternal(officialUrl);
                        mode = 'browser';
                        browserOpened = true;
                        emit('waiting', `Complete the ${label} login in your browser…`);
                    }
                    catch {
                        return fail('login_command_failed', `The ${label} CLI login failed and the browser fallback could not open.`, mode);
                    }
                }
                else if (!browserOpened) {
                    return fail('login_command_failed', `The ${label} CLI login exited before completing.`, mode);
                }
            }
            const cred = await readCredential();
            const credUsable = cred.loggedIn === true && cred.status !== 'expired' && cred.status !== 'invalid';
            if (credUsable) {
                sawLoggedIn = true;
                emit('verifying', `Verifying ${label} login…`);
                let probe = { ok: false, error: 'probe_failed' };
                if (typeof deps.verifyLogin === 'function') {
                    try {
                        probe = await deps.verifyLogin();
                    }
                    catch (error) {
                        probe = { ok: false, error: error instanceof Error ? error.message : 'probe_failed' };
                    }
                }
                if (probe && probe.ok === true) {
                    const finalCred = await readCredential();
                    if (finalCred.loggedIn === true &&
                        finalCred.status !== 'expired' &&
                        finalCred.status !== 'invalid') {
                        const message = `${label} authorization complete.`;
                        emit('success', message);
                        return {
                            ok: true,
                            providerId,
                            family,
                            region,
                            mode,
                            loggedIn: true,
                            message,
                        };
                    }
                }
                else {
                    probeError = sanitizeMessage(probe?.error, 'probe_failed');
                }
            }
            const elapsed = now() - start;
            if (elapsed >= timeoutMs)
                break;
            const remaining = timeoutMs - elapsed;
            await sleep(Math.max(0, Math.min(pollMs, remaining)));
        }
        if (sawLoggedIn) {
            const message = `A local ${label} credential was found but API verification failed${probeError ? ` (${probeError})` : ''}.`;
            return fail('probe_failed', message, mode);
        }
        return fail('login_timeout', `Timed out waiting for ${label} login to complete.`, mode);
    }
    finally {
        if (launch) {
            try {
                launch.cancel();
            }
            catch {
                /* ignore */
            }
        }
    }
}
//# sourceMappingURL=qoderTraeCli.js.map