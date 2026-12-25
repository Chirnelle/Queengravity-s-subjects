import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  TRAE_MCP_SERVER_NAME,
  TraeWorkerConfig,
  buildTraeMcpConfigTemplate,
  resolveTraeLifecycleSettings,
} from './types';
import { writeSecureJsonAtomic } from './config';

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

export interface TraeSlimProfilePaths {
  profileDir: string;
  extensionsDir: string;
}

export interface TraeSlimPrepareResult {
  enabled: boolean;
  userDataDir?: string;
  extensionsDir?: string;
  seeded?: string[];
  warnings?: string[];
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function defaultTraeSlimProfilePaths(hubDir: string): TraeSlimProfilePaths {
  return {
    profileDir: path.resolve(hubDir, PROFILE_DIR_NAME),
    extensionsDir: path.resolve(hubDir, EXTENSIONS_DIR_NAME),
  };
}

export function resolveTraeSlimProfilePaths(
  hubDir: string,
  config: Pick<TraeWorkerConfig, 'userDataDir' | 'extensionsDir'>,
): TraeSlimProfilePaths {
  const defaults = defaultTraeSlimProfilePaths(hubDir);
  const userDataDir = nonEmpty(config.userDataDir);
  const extensionsDir = nonEmpty(config.extensionsDir);
  return {
    profileDir: userDataDir ? path.resolve(hubDir, userDataDir) : defaults.profileDir,
    extensionsDir: extensionsDir ? path.resolve(hubDir, extensionsDir) : defaults.extensionsDir,
  };
}

/** Slim VS Code-style settings merged (non-clobbering) into User/settings.json. */
export function buildTraeSlimSettings(): Record<string, unknown> {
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
export function buildTraeOffscreenArgs(offscreenWindow: boolean): string[] {
  if (!offscreenWindow) return [];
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
export function buildTraeProfileArgs(
  prepared: { userDataDir?: string; extensionsDir?: string },
  config?: { userDataDir?: string; extensionsDir?: string },
): string[] {
  const args: string[] = [];
  const profileDir = nonEmpty(prepared.userDataDir) ?? nonEmpty(config?.userDataDir);
  const extensionsDir = nonEmpty(prepared.extensionsDir) ?? nonEmpty(config?.extensionsDir);
  if (profileDir) args.push(`--user-data-dir=${profileDir}`);
  if (extensionsDir) args.push(`--extensions-dir=${extensionsDir}`);
  return args;
}

/** Best-effort detection of an existing TRAE user-data directory. */
export function detectDefaultTraeProfileDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const candidates: string[] = [];
  if (platform === 'win32') {
    const appData = nonEmpty(env.APPDATA);
    if (appData) {
      candidates.push(path.join(appData, 'Trae CN'), path.join(appData, 'Trae'));
    }
  } else if (platform === 'darwin') {
    const home = nonEmpty(env.HOME) ?? os.homedir();
    candidates.push(
      path.join(home, 'Library', 'Application Support', 'Trae CN'),
      path.join(home, 'Library', 'Application Support', 'Trae'),
    );
  } else {
    const xdg = nonEmpty(env.XDG_CONFIG_HOME) ?? path.join(nonEmpty(env.HOME) ?? os.homedir(), '.config');
    candidates.push(path.join(xdg, 'Trae CN'), path.join(xdg, 'Trae'));
  }
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      /* try next candidate */
    }
  }
  return undefined;
}

type JsonObjectRead =
  | { state: 'missing' }
  | { state: 'ok'; value: Record<string, unknown> }
  | { state: 'invalid' };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readJsonObject(file: string): JsonObjectRead {
  if (!fs.existsSync(file)) return { state: 'missing' };
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isPlainObject(parsed) ? { state: 'ok', value: parsed } : { state: 'invalid' };
  } catch {
    return { state: 'invalid' };
  }
}

function errorCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' ? code : 'error';
}

function mergeSlimSettings(file: string, warnings: string[]): void {
  const existing = readJsonObject(file);
  if (existing.state === 'invalid') {
    warnings.push('User/settings.json is not a valid JSON object; slim defaults not merged');
    return;
  }
  const current = existing.state === 'ok' ? existing.value : {};
  // Existing keys win so custom user settings are never clobbered.
  writeSecureJsonAtomic(file, { ...buildTraeSlimSettings(), ...current }, 0o600);
}

function mergeBridgeMcp(
  file: string,
  config: Pick<TraeWorkerConfig, 'mcpPort' | 'localToken'>,
  warnings: string[],
): void {
  const existing = readJsonObject(file);
  if (existing.state === 'invalid') {
    warnings.push('User/mcp.json is not a valid JSON object; bridge entry not merged');
    return;
  }
  const current = existing.state === 'ok' ? existing.value : {};
  const servers = isPlainObject(current.mcpServers) ? { ...current.mcpServers } : {};
  const template = buildTraeMcpConfigTemplate(config.mcpPort, config.localToken);
  servers[TRAE_MCP_SERVER_NAME] = template.mcpServers[TRAE_MCP_SERVER_NAME];
  writeSecureJsonAtomic(file, { ...current, mcpServers: servers }, 0o600);
}

interface SeedContext {
  src: string;
  dst: string;
  seeded: string[];
  warnings: string[];
}

function relToPath(root: string, rel: string): string {
  return path.join(root, ...rel.split('/'));
}

function isFile(file: string): { size: number } | null {
  try {
    const st = fs.statSync(file);
    return st.isFile() ? { size: st.size } : null;
  } catch {
    return null;
  }
}

/** Copies one file if destination is absent. Returns bytes copied (0 if skipped). */
function seedOne(ctx: SeedContext, rel: string, maxBytes: number): number {
  const dstFile = relToPath(ctx.dst, rel);
  if (fs.existsSync(dstFile)) return 0;
  const srcFile = relToPath(ctx.src, rel);
  const st = isFile(srcFile);
  if (!st) return 0;
  if (st.size > maxBytes) {
    ctx.warnings.push(`seed skipped (too large): ${rel}`);
    return 0;
  }
  try {
    fs.mkdirSync(path.dirname(dstFile), { recursive: true, mode: 0o700 });
    fs.copyFileSync(srcFile, dstFile, fs.constants.COPYFILE_EXCL);
    try {
      fs.chmodSync(dstFile, 0o600);
    } catch {
      /* best-effort on Windows */
    }
    ctx.seeded.push(rel);
    return st.size;
  } catch (err) {
    ctx.warnings.push(`seed failed: ${rel} (${errorCode(err)})`);
    return 0;
  }
}

function seedLoginState(sourceDir: string, profileDir: string, seeded: string[], warnings: string[]): void {
  const ctx: SeedContext = { src: path.resolve(sourceDir), dst: path.resolve(profileDir), seeded, warnings };
  if (ctx.src === ctx.dst) {
    warnings.push('seed skipped: source equals target');
    return;
  }
  try {
    if (!fs.statSync(ctx.src).isDirectory()) {
      warnings.push('seed source is not a directory');
      return;
    }
  } catch {
    warnings.push('seed source not readable');
    return;
  }

  seedOne(ctx, 'Local State', SEED_LOCAL_STATE_MAX);

  // Cookies: only one variant; skip entirely if either destination already exists.
  const cookieRels = ['Network/Cookies', 'Cookies'];
  const cookieExists = cookieRels.some((rel) => fs.existsSync(relToPath(ctx.dst, rel)));
  if (!cookieExists) {
    const firstSource = cookieRels.find((rel) => isFile(relToPath(ctx.src, rel)) !== null);
    if (firstSource) seedOne(ctx, firstSource, SEED_COOKIES_MAX);
  }

  seedOne(ctx, 'User/globalStorage/storage.json', SEED_STORAGE_JSON_MAX);

  const levelRel = 'Local Storage/leveldb';
  const levelSrc = relToPath(ctx.src, levelRel);
  try {
    if (!fs.statSync(levelSrc).isDirectory()) return;
    const entries = fs
      .readdirSync(levelSrc, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .sort();
    let total = 0;
    let count = 0;
    for (const name of entries) {
      if (count >= SEED_LEVELDB_MAX_FILES || total >= SEED_LEVELDB_TOTAL_MAX) break;
      const bytes = seedOne(ctx, `${levelRel}/${name}`, SEED_LEVELDB_FILE_MAX);
      if (bytes > 0) {
        total += bytes;
        count += 1;
      }
    }
  } catch {
    /* leveldb dir absent or unreadable: best-effort skip */
  }
}

/**
 * Prepares the slim TRAE profile. Sync. When slimProfile is disabled, returns
 * `{enabled:false}` with explicit dirs only and performs no filesystem access.
 */
export function prepareTraeSlimProfile(input: {
  hubDir: string;
  config: TraeWorkerConfig;
  env?: NodeJS.ProcessEnv;
  seedProfileDir?: string;
}): TraeSlimPrepareResult {
  const { hubDir, config } = input;
  const settings = resolveTraeLifecycleSettings(config);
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
  const warnings: string[] = [];
  const seeded: string[] = [];

  fs.mkdirSync(paths.profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(paths.extensionsDir, { recursive: true, mode: 0o700 });
  const userDir = path.join(paths.profileDir, 'User');
  fs.mkdirSync(userDir, { recursive: true, mode: 0o700 });

  mergeSlimSettings(path.join(userDir, 'settings.json'), warnings);
  mergeBridgeMcp(path.join(userDir, 'mcp.json'), config, warnings);

  const seedSource =
    nonEmpty(input.seedProfileDir) ??
    nonEmpty(config.profileSeedDir) ??
    detectDefaultTraeProfileDir(input.env ?? process.env);
  if (seedSource) {
    try {
      seedLoginState(seedSource, paths.profileDir, seeded, warnings);
    } catch {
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
