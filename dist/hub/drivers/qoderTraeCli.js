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
exports.resolveQoderTraeCliBinary = resolveQoderTraeCliBinary;
exports.buildQoderCliArgs = buildQoderCliArgs;
exports.buildTraeCliArgs = buildTraeCliArgs;
exports.parseQoderTraeOutput = parseQoderTraeOutput;
exports.classifyQoderTraeCliError = classifyQoderTraeCliError;
exports.runQoderTraeCliTask = runQoderTraeCliTask;
exports.probeQoderTraeCliModels = probeQoderTraeCliModels;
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
class QoderTraeCliError extends Error {
    constructor(code, message, opts = {}) {
        super(message);
        this.name = 'QoderTraeCliError';
        this.code = code;
        this.exitCode = opts.exitCode ?? null;
        this.retryable =
            opts.retryable ??
                (code === 'RATE_LIMITED' || code === 'QUOTA_EXHAUSTED' || code === 'CLI_TIMEOUT');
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
function findOnPath(names, env) {
    const pathEnv = env.PATH || env.Path || '';
    const dirs = pathEnv.split(node_path_1.default.delimiter).filter(Boolean);
    const exts = process.platform === 'win32'
        ? (env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
        : [''];
    for (const dir of dirs) {
        for (const name of names) {
            const hasExt = Boolean(node_path_1.default.extname(name));
            const candidates = hasExt ? [name] : exts.map((ext) => `${name}${ext.toLowerCase()}`);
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
function resolveQoderTraeCliBinary(family, env = process.env, override) {
    if (override && override.trim()) {
        const cmd = override.trim();
        const exists = node_fs_1.default.existsSync(cmd);
        return { family, command: cmd, argsPrefix: [], available: exists, source: exists ? 'override' : 'missing' };
    }
    const home = env.USERPROFILE || env.HOME || node_os_1.default.homedir();
    const localAppData = env.LOCALAPPDATA || node_path_1.default.join(home, 'AppData', 'Local');
    const knownPaths = family === 'qoder'
        ? [
            node_path_1.default.join(home, '.qoder', 'bin', 'qodercli', process.platform === 'win32' ? 'qodercli.exe' : 'qodercli'),
            node_path_1.default.join(home, '.qoder-cn', 'bin', 'qodercli', process.platform === 'win32' ? 'qodercli.exe' : 'qodercli'),
        ]
        : [
            node_path_1.default.join(localAppData, 'Programs', 'TraeCLI', 'bin', process.platform === 'win32' ? 'trae-cli.cmd' : 'trae-cli'),
            node_path_1.default.join(localAppData, 'Programs', 'TraeCLI', 'bin', process.platform === 'win32' ? 'traecli.exe' : 'traecli'),
        ];
    for (const candidate of knownPaths) {
        try {
            if (node_fs_1.default.existsSync(candidate) && node_fs_1.default.statSync(candidate).isFile()) {
                return { family, command: candidate, argsPrefix: [], available: true, source: 'known_path' };
            }
        }
        catch {
            /* continue */
        }
    }
    const onPath = findOnPath(family === 'qoder' ? ['qodercli', 'qoder'] : ['trae-cli', 'traecli'], env);
    if (onPath) {
        return { family, command: onPath, argsPrefix: [], available: true, source: 'path' };
    }
    return {
        family,
        command: family === 'qoder' ? 'qodercli' : 'trae-cli',
        argsPrefix: [],
        available: false,
        source: 'missing',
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
function mapTraePermissionMode(mode) {
    switch (mode) {
        case 'bypassPermissions':
            return 'bypass_permissions';
        case 'auto':
            return 'auto';
        default:
            return 'default';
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
    if (opts.model && opts.model.trim() && opts.model !== 'trae-default') {
        args.push('-m', opts.model.trim());
    }
    args.push('--permission-mode', mapTraePermissionMode(opts.permissionMode));
    args.push('-s', opts.mode === 'offload' ? 'read-only' : 'workspace-write');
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
function classifyQoderTraeCliError(exitCode, stdout, stderr, family) {
    const combined = `${stderr || ''}\n${stdout || ''}`.trim();
    const sample = combined.slice(0, 400) || `${family} CLI exited with code ${exitCode ?? 'unknown'}`;
    if (/not\s+logged\s+in|unauthorized|auth(?:entication)?\s+(?:required|failed|expired)|401|login\s+required/i.test(combined)) {
        return new QoderTraeCliError('AUTH_REQUIRED', `${family} CLI requires login: ${sample}`, { exitCode, retryable: false });
    }
    if (/quota\s+exhausted|insufficient\s+credits?|out\s+of\s+credits?|402|balance/i.test(combined)) {
        return new QoderTraeCliError('QUOTA_EXHAUSTED', `${family} CLI quota exhausted: ${sample}`, { exitCode, retryable: true });
    }
    if (/rate\s+limit|too\s+many\s+requests|429/i.test(combined)) {
        return new QoderTraeCliError('RATE_LIMITED', `${family} CLI rate limited: ${sample}`, { exitCode, retryable: true });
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
    const bin = resolveQoderTraeCliBinary(family, env, options.binaryOverride);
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
        const child = (0, node_child_process_1.spawn)(bin.command, [...bin.argsPrefix, ...args], {
            cwd: options.cwd || process.cwd(),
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
        child.stdout?.on('data', (chunk) => stdoutChunks.push(chunk));
        child.stderr?.on('data', (chunk) => stderrChunks.push(chunk));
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
function probeQoderTraeCliModels(family, env = process.env, override) {
    const bin = resolveQoderTraeCliBinary(family, env, override);
    const fallback = family === 'qoder'
        ? ['qoder-default', 'auto']
        : ['trae-default', 'auto'];
    if (!bin.available) {
        return { available: false, binaryPath: bin.command, models: fallback };
    }
    const args = family === 'qoder' ? ['--list-models'] : ['models'];
    const useShell = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin.command);
    const res = (0, node_child_process_1.spawnSync)(bin.command, args, {
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
        shell: useShell,
        env,
    });
    if (res.status !== 0 || !res.stdout) {
        return { available: true, binaryPath: bin.command, models: fallback };
    }
    const models = [];
    for (const rawLine of res.stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || /^[-=]+$/.test(line) || /^(?:model|name|available|id)\b/i.test(line))
            continue;
        const token = line.replace(/^[-*•]\s*/, '').split(/\s+/)[0]?.trim();
        if (token && /^[A-Za-z0-9._:/-]{2,80}$/.test(token) && !models.includes(token)) {
            models.push(token);
        }
    }
    return {
        available: true,
        binaryPath: bin.command,
        models: models.length > 0 ? models : fallback,
    };
}
//# sourceMappingURL=qoderTraeCli.js.map