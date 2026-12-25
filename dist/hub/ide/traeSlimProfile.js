"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.defaultTraeSlimProfilePaths = defaultTraeSlimProfilePaths;
exports.resolveTraeSlimProfilePaths = resolveTraeSlimProfilePaths;
exports.buildTraeSlimSettings = buildTraeSlimSettings;
exports.buildTraeOffscreenArgs = buildTraeOffscreenArgs;
exports.buildTraeProfileArgs = buildTraeProfileArgs;
exports.detectDefaultTraeProfileDir = detectDefaultTraeProfileDir;
exports.prepareTraeSlimProfile = prepareTraeSlimProfile;
const node_fs_1 = __importDefault(require("node:fs"));
const node_os_1 = __importDefault(require("node:os"));
const node_path_1 = __importDefault(require("node:path"));
const types_1 = require("./types");
const config_1 = require("./config");
/**
 * Ultra-low-footprint TRAE profile builder. Pure helpers are side-effect free;
 * only `prepareTraeSlimProfile` touches the filesystem and only when
 * `slimProfile` is enabled. Warnings/seeded names never contain file contents
 * or token values — only relative file names and error codes.
 */
const PROFILE_DIR_NAME = 'trae-worker-profile';
const EXTENSIONS_DIR_NAME = 'trae-worker-extensions-empty';
const SEED_LOCAL_STATE_MAX = 2 * 1024 * 1024;
const SEED_COOKIES_MAX = 16 * 1024 * 1024;
const SEED_STORAGE_JSON_MAX = 2 * 1024 * 1024;
const SEED_LEVELDB_FILE_MAX = 512 * 1024;
const SEED_LEVELDB_MAX_FILES = 200;
const SEED_LEVELDB_TOTAL_MAX = 8 * 1024 * 1024;
function nonEmpty(value) {
    if (typeof value !== 'string')
        return undefined;
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
}
function defaultTraeSlimProfilePaths(hubDir) {
    return {
        profileDir: node_path_1.default.resolve(hubDir, PROFILE_DIR_NAME),
        extensionsDir: node_path_1.default.resolve(hubDir, EXTENSIONS_DIR_NAME),
    };
}
function resolveTraeSlimProfilePaths(hubDir, config) {
    const defaults = defaultTraeSlimProfilePaths(hubDir);
    const userDataDir = nonEmpty(config.userDataDir);
    const extensionsDir = nonEmpty(config.extensionsDir);
    return {
        profileDir: userDataDir ? node_path_1.default.resolve(hubDir, userDataDir) : defaults.profileDir,
        extensionsDir: extensionsDir ? node_path_1.default.resolve(hubDir, extensionsDir) : defaults.extensionsDir,
    };
}
/** Slim VS Code-style settings merged (non-clobbering) into User/settings.json. */
function buildTraeSlimSettings() {
    return {
        'telemetry.telemetryLevel': 'off',
        'telemetry.enableCrashReporter': false,
        'update.mode': 'none',
        'extensions.autoUpdate': false,
        'extensions.autoCheckUpdates': false,
        'extensions.ignoreRecommendations': true,
        'workbench.enableExperiments': false,
        'workbench.startupEditor': 'none',
        'window.restoreWindows': 'none',
        'git.autoRepositoryDetection': false,
        'git.enabled': false,
        'git.autofetch': false,
        'editor.minimap.enabled': false,
        'editor.quickSuggestions': false,
        'files.watcherExclude': {
            '**/node_modules/**': true,
            '**/.git/objects/**': true,
        },
    };
}
/** Off-screen / low-cost window flags. Exact contract; `false` yields no flags. */
function buildTraeOffscreenArgs(offscreenWindow) {
    if (!offscreenWindow)
        return [];
    return [
        '--window-position=-32000,-32000',
        '--window-size=900,700',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-features=CalculateNativeWinOcclusion',
    ];
}
/**
 * Profile/extension dir args. Uses `prepared` dirs first, falling back to
 * `config` explicit dirs; only non-empty dirs produce flags.
 */
function buildTraeProfileArgs(prepared, config) {
    const args = [];
    const profileDir = nonEmpty(prepared.userDataDir) ?? nonEmpty(config?.userDataDir);
    const extensionsDir = nonEmpty(prepared.extensionsDir) ?? nonEmpty(config?.extensionsDir);
    if (profileDir)
        args.push(`--user-data-dir=${profileDir}`);
    if (extensionsDir)
        args.push(`--extensions-dir=${extensionsDir}`);
    return args;
}
/** Best-effort detection of an existing TRAE user-data directory. */
function detectDefaultTraeProfileDir(env = process.env, platform = process.platform) {
    const candidates = [];
    if (platform === 'win32') {
        const appData = nonEmpty(env.APPDATA);
        if (appData) {
            candidates.push(node_path_1.default.join(appData, 'Trae CN'), node_path_1.default.join(appData, 'Trae'));
        }
    }
    else if (platform === 'darwin') {
        const home = nonEmpty(env.HOME) ?? node_os_1.default.homedir();
        candidates.push(node_path_1.default.join(home, 'Library', 'Application Support', 'Trae CN'), node_path_1.default.join(home, 'Library', 'Application Support', 'Trae'));
    }
    else {
        const xdg = nonEmpty(env.XDG_CONFIG_HOME) ?? node_path_1.default.join(nonEmpty(env.HOME) ?? node_os_1.default.homedir(), '.config');
        candidates.push(node_path_1.default.join(xdg, 'Trae CN'), node_path_1.default.join(xdg, 'Trae'));
    }
    for (const candidate of candidates) {
        try {
            if (node_fs_1.default.statSync(candidate).isDirectory())
                return candidate;
        }
        catch {
            /* try next candidate */
        }
    }
    return undefined;
}
function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}
function readJsonObject(file) {
    if (!node_fs_1.default.existsSync(file))
        return { state: 'missing' };
    try {
        const parsed = JSON.parse(node_fs_1.default.readFileSync(file, 'utf8'));
        return isPlainObject(parsed) ? { state: 'ok', value: parsed } : { state: 'invalid' };
    }
    catch {
        return { state: 'invalid' };
    }
}
function errorCode(err) {
    const code = err?.code;
    return typeof code === 'string' ? code : 'error';
}
function mergeSlimSettings(file, warnings) {
    const existing = readJsonObject(file);
    if (existing.state === 'invalid') {
        warnings.push('User/settings.json is not a valid JSON object; slim defaults not merged');
        return;
    }
    const current = existing.state === 'ok' ? existing.value : {};
    // Existing keys win so custom user settings are never clobbered.
    (0, config_1.writeSecureJsonAtomic)(file, { ...buildTraeSlimSettings(), ...current }, 0o600);
}
function mergeBridgeMcp(file, config, warnings) {
    const existing = readJsonObject(file);
    if (existing.state === 'invalid') {
        warnings.push('User/mcp.json is not a valid JSON object; bridge entry not merged');
        return;
    }
    const current = existing.state === 'ok' ? existing.value : {};
    const servers = isPlainObject(current.mcpServers) ? { ...current.mcpServers } : {};
    const template = (0, types_1.buildTraeMcpConfigTemplate)(config.mcpPort, config.localToken);
    servers[types_1.TRAE_MCP_SERVER_NAME] = template.mcpServers[types_1.TRAE_MCP_SERVER_NAME];
    (0, config_1.writeSecureJsonAtomic)(file, { ...current, mcpServers: servers }, 0o600);
}
function relToPath(root, rel) {
    return node_path_1.default.join(root, ...rel.split('/'));
}
function isFile(file) {
    try {
        const st = node_fs_1.default.statSync(file);
        return st.isFile() ? { size: st.size } : null;
    }
    catch {
        return null;
    }
}
/** Copies one file if destination is absent. Returns bytes copied (0 if skipped). */
function seedOne(ctx, rel, maxBytes) {
    const dstFile = relToPath(ctx.dst, rel);
    if (node_fs_1.default.existsSync(dstFile))
        return 0;
    const srcFile = relToPath(ctx.src, rel);
    const st = isFile(srcFile);
    if (!st)
        return 0;
    if (st.size > maxBytes) {
        ctx.warnings.push(`seed skipped (too large): ${rel}`);
        return 0;
    }
    try {
        node_fs_1.default.mkdirSync(node_path_1.default.dirname(dstFile), { recursive: true, mode: 0o700 });
        node_fs_1.default.copyFileSync(srcFile, dstFile, node_fs_1.default.constants.COPYFILE_EXCL);
        try {
            node_fs_1.default.chmodSync(dstFile, 0o600);
        }
        catch {
            /* best-effort on Windows */
        }
        ctx.seeded.push(rel);
        return st.size;
    }
    catch (err) {
        ctx.warnings.push(`seed failed: ${rel} (${errorCode(err)})`);
        return 0;
    }
}
function seedLoginState(sourceDir, profileDir, seeded, warnings) {
    const ctx = { src: node_path_1.default.resolve(sourceDir), dst: node_path_1.default.resolve(profileDir), seeded, warnings };
    if (ctx.src === ctx.dst) {
        warnings.push('seed skipped: source equals target');
        return;
    }
    try {
        if (!node_fs_1.default.statSync(ctx.src).isDirectory()) {
            warnings.push('seed source is not a directory');
            return;
        }
    }
    catch {
        warnings.push('seed source not readable');
        return;
    }
    seedOne(ctx, 'Local State', SEED_LOCAL_STATE_MAX);
    // Cookies: only one variant; skip entirely if either destination already exists.
    const cookieRels = ['Network/Cookies', 'Cookies'];
    const cookieExists = cookieRels.some((rel) => node_fs_1.default.existsSync(relToPath(ctx.dst, rel)));
    if (!cookieExists) {
        const firstSource = cookieRels.find((rel) => isFile(relToPath(ctx.src, rel)) !== null);
        if (firstSource)
            seedOne(ctx, firstSource, SEED_COOKIES_MAX);
    }
    seedOne(ctx, 'User/globalStorage/storage.json', SEED_STORAGE_JSON_MAX);
    const levelRel = 'Local Storage/leveldb';
    const levelSrc = relToPath(ctx.src, levelRel);
    try {
        if (!node_fs_1.default.statSync(levelSrc).isDirectory())
            return;
        const entries = node_fs_1.default
            .readdirSync(levelSrc, { withFileTypes: true })
            .filter((e) => e.isFile())
            .map((e) => e.name)
            .sort();
        let total = 0;
        let count = 0;
        for (const name of entries) {
            if (count >= SEED_LEVELDB_MAX_FILES || total >= SEED_LEVELDB_TOTAL_MAX)
                break;
            const bytes = seedOne(ctx, `${levelRel}/${name}`, SEED_LEVELDB_FILE_MAX);
            if (bytes > 0) {
                total += bytes;
                count += 1;
            }
        }
    }
    catch {
        /* leveldb dir absent or unreadable: best-effort skip */
    }
}
/**
 * Prepares the slim TRAE profile. Sync. When slimProfile is disabled, returns
 * `{enabled:false}` with explicit dirs only and performs no filesystem access.
 */
function prepareTraeSlimProfile(input) {
    const { hubDir, config } = input;
    const settings = (0, types_1.resolveTraeLifecycleSettings)(config);
    const explicitUserDataDir = nonEmpty(config.userDataDir);
    const explicitExtensionsDir = nonEmpty(config.extensionsDir);
    if (!settings.slimProfile) {
        return {
            enabled: false,
            ...(explicitUserDataDir ? { userDataDir: explicitUserDataDir } : {}),
            ...(explicitExtensionsDir ? { extensionsDir: explicitExtensionsDir } : {}),
        };
    }
    const paths = resolveTraeSlimProfilePaths(hubDir, config);
    const warnings = [];
    const seeded = [];
    node_fs_1.default.mkdirSync(paths.profileDir, { recursive: true, mode: 0o700 });
    node_fs_1.default.mkdirSync(paths.extensionsDir, { recursive: true, mode: 0o700 });
    const userDir = node_path_1.default.join(paths.profileDir, 'User');
    node_fs_1.default.mkdirSync(userDir, { recursive: true, mode: 0o700 });
    mergeSlimSettings(node_path_1.default.join(userDir, 'settings.json'), warnings);
    mergeBridgeMcp(node_path_1.default.join(userDir, 'mcp.json'), config, warnings);
    const seedSource = nonEmpty(input.seedProfileDir) ??
        nonEmpty(config.profileSeedDir) ??
        detectDefaultTraeProfileDir(input.env ?? process.env);
    if (seedSource) {
        try {
            seedLoginState(seedSource, paths.profileDir, seeded, warnings);
        }
        catch {
            warnings.push('seed aborted (best-effort)');
        }
    }
    return {
        enabled: true,
        userDataDir: paths.profileDir,
        extensionsDir: paths.extensionsDir,
        seeded,
        warnings,
    };
}
//# sourceMappingURL=traeSlimProfile.js.map