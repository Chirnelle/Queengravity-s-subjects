/**
 * CLI binary resolution, Windows npm .cmd shim unwrapping, isolated WorkBuddy
 * profile/auth helpers, silent background login, and CLI model probing.
 * Split out of cliSubagent.ts (Strangler-Fig); cliSubagent.ts re-exports all.
 */
import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DEFAULT_WORKBUDDY_MODELS,
  resolveWorkbuddyCliModelId,
  type WorkbuddyModelMeta,
  type WorkbuddyModelsProbeResult,
} from '../../workbuddyModels';
import {
  normalizeWorkbuddyEdition,
  type WorkbuddyEdition,
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
  type WorkbuddySourceId,
} from '../../types';
import {
  buildWorkbuddyProfileEnv,
  editionForSourceId,
  ensureWorkbuddyProfileDirs,
  getWorkbuddyProfileDir,
  normalizeWorkbuddySourceId,
  profileHasWorkbuddyAuth,
  sourceIdForEdition,
} from '../../workbuddyProfiles';
import {
  DEFAULT_RESET_TIMEZONE_CN,
  DEFAULT_RESET_TIMEZONE_INTL,
  normalizeResetTimezone,
} from '../../timezone';
import { stripAnsi } from '../../contextCompactor';

// ───────────────────────────── Process-Tree Kill ─────────────────────────────

export interface KillProcessTreeOptions {
  platform?: NodeJS.Platform;
  execFile?: typeof cp.execFile;
  kill?: typeof process.kill;
}

/**
 * Forcefully terminate a process and its entire child process tree (Gate G5).
 * No-op for missing or non-positive PIDs; ignores "not found" errors.
 */
export function killProcessTree(
  pid: number | undefined,
  options: KillProcessTreeOptions = {},
): Promise<void> {
  if (!pid || !Number.isFinite(pid) || pid <= 0) return Promise.resolve();
  const targetPid = Math.floor(pid);
  const platform = options.platform ?? process.platform;

  if (platform === 'win32') {
    const execFileFn = options.execFile ?? cp.execFile;
    return new Promise<void>((resolve) => {
      try {
        execFileFn('taskkill', ['/PID', String(targetPid), '/T', '/F'], { windowsHide: true }, () => {
          resolve();
        });
      } catch {
        resolve();
      }
    });
  }

  const killFn = options.kill ?? process.kill;
  try {
    killFn(-targetPid, 'SIGKILL');
  } catch {
    try {
      killFn(targetPid, 'SIGKILL');
    } catch {
      /* already exited */
    }
  }
  return Promise.resolve();
}

// ───────────────────────────── §1.1 Binary Resolution ─────────────────────────────

export interface ResolvedCliBinary {
  available: boolean;
  command?: string;
  entryJs?: string;
  source?: 'env' | 'configured' | 'path' | 'npm_global' | 'workbuddy_desktop';
  /** Node.js runtime used for script entrypoints (prevents Electron relaunch). */
  nodePath?: string;
  /** Extra spawn env vars (e.g. ELECTRON_RUN_AS_NODE=1 for bundled CLI). */
  spawnEnv?: Record<string, string>;
  /** Parsed version when resolving a versioned desktop bundle. */
  version?: string;
}

/**
 * Check whether WorkBuddy / CodeBuddy has local auth credentials stored on disk
 * (e.g. `~/.codebuddy/local_storage/entry_*.info`). Read-only, never throws.
 */
export interface WorkbuddyLocalAuthLookupOptions {
  localStorageDir?: string;
  profileDir?: string;
  hubDir?: string;
  sourceId?: WorkbuddySourceId | string;
}

/**
 * Profile-local auth check: looks ONLY at `<profileDir>/.codebuddy/local_storage`
 * (and that profile's AppData WorkBuddy cache). Read-only, never throws.
 */
export function hasWorkbuddyProfileAuth(profileDir: string): boolean {
  if (typeof profileDir !== 'string' || !profileDir.trim()) return false;
  try {
    return profileHasWorkbuddyAuth(profileDir);
  } catch {
    return false;
  }
}

/**
 * Check whether WorkBuddy / CodeBuddy has local auth credentials stored on disk
 * (e.g. `~/.codebuddy/local_storage/entry_*.info`). Read-only, never throws.
 * Also accepts `{ profileDir | hubDir+sourceId | localStorageDir }` for isolated profiles.
 */
export function hasWorkbuddyLocalAuth(
  localStorageDirOrOptions?: string | WorkbuddyLocalAuthLookupOptions,
): boolean {
  try {
    if (localStorageDirOrOptions && typeof localStorageDirOrOptions === 'object') {
      if (localStorageDirOrOptions.localStorageDir) {
        return hasWorkbuddyLocalAuth(localStorageDirOrOptions.localStorageDir);
      }
      if (localStorageDirOrOptions.profileDir) {
        return hasWorkbuddyProfileAuth(localStorageDirOrOptions.profileDir);
      }
      if (localStorageDirOrOptions.hubDir) {
        const source =
          normalizeWorkbuddySourceId(localStorageDirOrOptions.sourceId) ?? WORKBUDDY_SOURCE_CN;
        return hasWorkbuddyProfileAuth(getWorkbuddyProfileDir(localStorageDirOrOptions.hubDir, source));
      }
      return false;
    }
    const dir =
      typeof localStorageDirOrOptions === 'string'
        ? localStorageDirOrOptions
        : path.join(os.homedir(), '.codebuddy', 'local_storage');
    if (!fs.existsSync(dir)) return false;
    const entries = fs.readdirSync(dir);
    for (const entry of entries) {
      try {
        const stat = fs.statSync(path.join(dir, entry));
        if (stat.isFile() && stat.size > 0) return true;
      } catch {
        /* ignore unreadable entry */
      }
    }
    return false;
  } catch {
    return false;
  }
}

export interface ResolveCodebuddyOptions {
  binaryPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  existsSync?: typeof fs.existsSync;
  readFileSync?: typeof fs.readFileSync;
  readdirSync?: typeof fs.readdirSync;
  execPath?: string;
  isElectron?: boolean;
}

const JS_EXT_RE = /\.(?:[cm]?js)$/i;
export const CMD_BAT_EXT_RE = /\.(?:cmd|bat)$/i;
const NON_JS_TARGET_EXT_RE = /\.(?:exe|cmd|bat|com|ps1|dll|msi|lnk|vbs|wsf)$/i;
const NON_JS_BASENAME_RE = /^(?:node|node_modules|npm|npx|cmd|powershell|pwsh)$/i;
const QUOTED_SHIM_RE = /"((?:%dp0%|%~dp0)[^"]+)"/gi;
const UNQUOTED_SHIM_RE = /(?:^|[\s&|])((?:%dp0%|%~dp0)[^\s"&|]+)(?=$|[\s"&|])/gi;

/**
 * Parse a Windows npm `.cmd`/`.bat` shim and resolve the target entry script
 * relative to `path.dirname(cmdFilePath)`. Supports `.js`/`.mjs`/`.cjs` targets
 * as well as extensionless Node shebang targets such as npm's real
 * `"%dp0%\node_modules\@tencent-ai\codebuddy-code\bin\codebuddy"` shim.
 * Returns the resolved path only if it exists on disk.
 */
export function parseNpmCmdShim(
  cmdFilePath: string,
  readFileSync: typeof fs.readFileSync = fs.readFileSync,
  existsSync: typeof fs.existsSync = fs.existsSync,
): string | undefined {
  let content: string;
  try {
    content = String(readFileSync(cmdFilePath, 'utf8'));
  } catch {
    return undefined;
  }

  const candidates: string[] = [];
  for (const regex of [QUOTED_SHIM_RE, UNQUOTED_SHIM_RE]) {
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(content)) !== null) {
      if (match[1]) candidates.push(match[1]);
    }
  }

  const baseDir = path.dirname(cmdFilePath);
  for (const raw of candidates) {
    const stripped = raw.replace(/^(?:%dp0%|%~dp0)/i, '').replace(/^[\\/]+/, '');
    if (!stripped) continue;
    const normalized = stripped.replace(/[\\/]+/g, path.sep);
    const resolved = path.resolve(baseDir, normalized);
    const base = path.basename(resolved);
    if (NON_JS_TARGET_EXT_RE.test(base)) continue;
    if (!JS_EXT_RE.test(base) && NON_JS_BASENAME_RE.test(base)) continue;
    try {
      if (existsSync(resolved)) return resolved;
    } catch {
      /* ignore fs errors */
    }
  }
  return undefined;
}

export function safeExists(existsSync: typeof fs.existsSync, target: string): boolean {
  try {
    return existsSync(target);
  } catch {
    return false;
  }
}

export function isAbsoluteExecutablePath(candidate: string): boolean {
  return path.isAbsolute(candidate) || /^[A-Za-z]:[\\/]/.test(candidate);
}

function isDesktopCliPath(candidate: string): boolean {
  const normalized = candidate.replace(/\\/g, '/').toLowerCase();
  return (
    normalized.includes('/workbuddyai/versions/') ||
    (normalized.includes('/app.asar.unpacked/cli/bin/') &&
      /\/bin\/codebuddy(?:\.cmd|\.exe|\.js|\.mjs|\.cjs)?$/.test(normalized))
  );
}

/**
 * Contract UI v3.7 §2.1 — desktop `app.asar.unpacked\cli\bin\codebuddy`
 * requires `../dist/codebuddy` relative to `cli\bin`. Broken desktop stubs are
 * skipped so standalone `@tencent-ai/codebuddy-code` installations win.
 */
function isRunnableCliCandidate(candidate: string, existsSync: typeof fs.existsSync): boolean {
  if (!isDesktopCliPath(candidate)) return true;
  const isWin = candidate.includes('\\') || /^[A-Za-z]:\//.test(candidate);
  const dirname = isWin ? path.win32.dirname(candidate) : path.posix.dirname(candidate);
  const join = isWin ? path.win32.join : path.posix.join;
  return safeExists(existsSync, join(dirname, '..', 'dist', 'codebuddy'));
}

function findSiblingNodeExecutable(
  cmdPath: string,
  existsSync: typeof fs.existsSync,
): string | undefined {
  const dir = path.dirname(cmdPath);
  for (const name of ['node.exe', 'node']) {
    const candidate = path.join(dir, name);
    if (safeExists(existsSync, candidate)) return candidate;
  }
  return undefined;
}

function findSystemNodeExecutable(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  existsSync: typeof fs.existsSync,
): string | undefined {
  const rawPath = env.PATH || (platform === 'win32' ? env.Path : '') || '';
  const pathSep = platform === 'win32' ? ';' : ':';
  const dirs = rawPath
    .split(pathSep)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  if (platform === 'win32') {
    for (const dir of dirs) {
      for (const name of ['node.exe', 'node']) {
        const candidate = path.win32.join(dir, name);
        if (safeExists(existsSync, candidate)) return candidate;
      }
    }
    const candidates: string[] = [];
    const pf = env.ProgramFiles || env.PROGRAMFILES;
    const pf86 = env['ProgramFiles(x86)'] || env['PROGRAMFILES(X86)'];
    if (pf) candidates.push(path.win32.join(pf, 'nodejs', 'node.exe'));
    if (pf86) candidates.push(path.win32.join(pf86, 'nodejs', 'node.exe'));
    const systemDrive = env.SystemDrive || env.SYSTEMDRIVE || 'C:';
    candidates.push(path.win32.join(systemDrive, 'Program Files', 'nodejs', 'node.exe'));
    if (env.NVM_SYMLINK) candidates.push(path.win32.join(env.NVM_SYMLINK, 'node.exe'));
    for (const candidate of candidates) {
      if (safeExists(existsSync, candidate)) return candidate;
    }
  } else {
    for (const dir of dirs) {
      const candidate = path.posix.join(dir, 'node');
      if (safeExists(existsSync, candidate)) return candidate;
    }
  }
  return undefined;
}

function finalizeResolved(
  candidate: string,
  source: NonNullable<ResolvedCliBinary['source']>,
  platform: NodeJS.Platform,
  existsSync: typeof fs.existsSync,
  readFileSync: typeof fs.readFileSync,
  env: NodeJS.ProcessEnv,
): ResolvedCliBinary {
  if (platform === 'win32' && CMD_BAT_EXT_RE.test(candidate)) {
    const entryJs = parseNpmCmdShim(candidate, readFileSync, existsSync);
    let nodePath: string | undefined;
    if (entryJs) {
      nodePath =
        findSiblingNodeExecutable(candidate, existsSync) ??
        findSystemNodeExecutable(env, platform, existsSync);
    }
    return {
      available: true,
      command: candidate,
      ...(entryJs ? { entryJs } : {}),
      ...(nodePath ? { nodePath } : {}),
      source,
    };
  }
  if (JS_EXT_RE.test(candidate)) {
    return {
      available: true,
      command: candidate,
      entryJs: candidate,
      source,
    };
  }
  return {
    available: true,
    command: candidate,
    source,
  };
}

function probeExplicitPath(
  rawPath: string,
  platform: NodeJS.Platform,
  existsSync: typeof fs.existsSync,
): string | undefined {
  const trimmed = rawPath.trim().replace(/^"(.*)"$/, '$1');
  if (!trimmed) return undefined;
  if (safeExists(existsSync, trimmed)) return trimmed;
  if (platform === 'win32' && !path.extname(trimmed)) {
    for (const ext of ['.cmd', '.exe', '.js', '.mjs', '.cjs']) {
      const withExt = `${trimmed}${ext}`;
      if (safeExists(existsSync, withExt)) return withExt;
    }
  }
  return undefined;
}

/**
 * Resolve the `@tencent-ai/codebuddy-code` (`codebuddy`) CLI binary.
 * Search order:
 *   1. `options.binaryPath`
 *   2. `env.AGY_CODEBUDDY_BIN || env.CODEBUDDY_BIN`
 *   3. `env.PATH` for `codebuddy`, `codebuddy-code`, `cbc`
 *   4. On win32: `%APPDATA%\npm\node_modules\@tencent-ai\codebuddy-code\bin\codebuddy` (and `.js`/`.mjs`/`.cjs`)
 *   5. On win32: WorkBuddy Desktop bundled CLI under `ProgramFiles`, `ProgramFiles(x86)`,
 *      or `%LOCALAPPDATA%\Programs\WorkBuddyAI\versions\<latest>\resources\app.asar.unpacked\cli\bin\codebuddy`
 */

function parseSemverTuple(raw: string): { major: number; minor: number; patch: number; pre: string } | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+]([0-9A-Za-z.-]+))?$/.exec(raw.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2] ?? '0'),
    patch: Number(match[3] ?? '0'),
    pre: match[4] ?? '',
  };
}

export function compareSemverDesc(a: string, b: string): number {
  const pa = parseSemverTuple(a);
  const pb = parseSemverTuple(b);
  if (!pa || !pb) return String(b).localeCompare(String(a));
  if (pa.major !== pb.major) return pb.major - pa.major;
  if (pa.minor !== pb.minor) return pb.minor - pa.minor;
  if (pa.patch !== pb.patch) return pb.patch - pa.patch;
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return -1;
  if (!pb.pre) return 1;
  return pb.pre.localeCompare(pa.pre);
}

function findWorkbuddyBundledCli(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  existsSync: typeof fs.existsSync,
  readdirSync: typeof fs.readdirSync,
): { cliPath: string; version: string } | undefined {
  if (platform !== 'win32') return undefined;
  const roots: string[] = [];
  const addRoot = (base: string | undefined) => {
    if (!base) return;
    const normalized = path.win32.join(base, 'WorkBuddyAI');
    if (!roots.includes(normalized)) roots.push(normalized);
  };
  const systemDrive = env.SystemDrive || env.SYSTEMDRIVE || 'C:';
  addRoot(env.ProgramFiles || env.PROGRAMFILES || path.win32.join(systemDrive, 'Program Files'));
  addRoot(
    env['ProgramFiles(x86)'] ||
      env['PROGRAMFILES(X86)'] ||
      path.win32.join(systemDrive, 'Program Files (x86)'),
  );
  const localAppData = env.LOCALAPPDATA || env.LocalAppData;
  if (localAppData) addRoot(path.win32.join(localAppData, 'Programs'));

  for (const root of roots) {
    const versionsDir = path.win32.join(root, 'versions');
    let entries: string[] = [];
    try {
      entries = readdirSync(versionsDir).map((entry) => String(entry));
    } catch {
      entries = [];
    }
    const semverEntries = entries
      .filter((entry) => parseSemverTuple(entry) !== null)
      .sort(compareSemverDesc);
    for (const version of semverEntries) {
      const cliPath = path.win32.join(
        versionsDir,
        version,
        'resources',
        'app.asar.unpacked',
        'cli',
        'bin',
        'codebuddy',
      );
      if (safeExists(existsSync, cliPath) && isRunnableCliCandidate(cliPath, existsSync)) {
        return { cliPath, version };
      }
    }
  }
  return undefined;
}

function resolveNodeRuntime(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  existsSync: typeof fs.existsSync,
  options: ResolveCodebuddyOptions,
): { command: string; spawnEnv?: Record<string, string> } {
  const systemNode = findSystemNodeExecutable(env, platform, existsSync);
  if (systemNode && (!isAbsoluteExecutablePath(systemNode) || safeExists(existsSync, systemNode))) {
    return { command: systemNode };
  }
  const execPath = options.execPath || process.execPath;
  const shouldSetElectronNode = options.isElectron !== false;
  return {
    command: execPath,
    ...(shouldSetElectronNode ? { spawnEnv: { ELECTRON_RUN_AS_NODE: '1' } } : {}),
  };
}

export interface UnwrappedWindowsCmdShim {
  entryJs: string;
  nodePath: string;
  spawnEnv?: Record<string, string>;
}

/**
 * Unwrap a Windows `.cmd`/`.bat` npm shim to its target JS entry script plus a
 * concrete Node runtime (sibling `node.exe`, PATH/ProgramFiles `node.exe`, or
 * `process.execPath` with `ELECTRON_RUN_AS_NODE=1`). Spawning `node <entryJs>`
 * directly avoids Node >= 20 / Electron `EINVAL` when spawning `.cmd` with
 * `shell: false`.
 */
export function unwrapWindowsCmdShim(
  cmdPath: string,
  options: ResolveCodebuddyOptions = {},
): UnwrappedWindowsCmdShim | undefined {
  if (!cmdPath || !CMD_BAT_EXT_RE.test(cmdPath)) return undefined;
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return undefined;
  const env = options.env ?? process.env;
  const existsSync = options.existsSync ?? fs.existsSync;
  const readFileSync = options.readFileSync ?? fs.readFileSync;
  const entryJs = parseNpmCmdShim(cmdPath, readFileSync, existsSync);
  if (!entryJs) return undefined;
  const siblingNode = findSiblingNodeExecutable(cmdPath, existsSync);
  if (siblingNode && (!isAbsoluteExecutablePath(siblingNode) || safeExists(existsSync, siblingNode))) {
    return { entryJs, nodePath: siblingNode };
  }
  const nodeRt = resolveNodeRuntime(env, platform, existsSync, options);
  return {
    entryJs,
    nodePath: nodeRt.command,
    ...(nodeRt.spawnEnv ? { spawnEnv: nodeRt.spawnEnv } : {}),
  };
}

export function resolveCliBinary(options: ResolveCodebuddyOptions = {}): ResolvedCliBinary {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const existsSync = options.existsSync ?? fs.existsSync;
  const readFileSync = options.readFileSync ?? fs.readFileSync;

  // 1. Explicit configured binaryPath
  if (options.binaryPath) {
    const found = probeExplicitPath(options.binaryPath, platform, existsSync);
    if (found && isRunnableCliCandidate(found, existsSync)) {
      return finalizeResolved(found, 'configured', platform, existsSync, readFileSync, env);
    }
  }

  // 2. Environment variable override
  const envBin = env.AGY_CODEBUDDY_BIN || env.CODEBUDDY_BIN;
  if (envBin) {
    const found = probeExplicitPath(envBin, platform, existsSync);
    if (found && isRunnableCliCandidate(found, existsSync)) {
      return finalizeResolved(found, 'env', platform, existsSync, readFileSync, env);
    }
  }

  // 3. Scan PATH
  const rawPath = env.PATH || (platform === 'win32' ? env.Path : '') || '';
  const pathSep = platform === 'win32' ? ';' : ':';
  const dirs = rawPath
    .split(pathSep)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  const binNames = ['codebuddy', 'codebuddy-code', 'cbc'];
  const exts = platform === 'win32' ? ['.cmd', '.exe', ''] : [''];

  for (const dir of dirs) {
    for (const name of binNames) {
      for (const ext of exts) {
        const candidate = path.join(dir, `${name}${ext}`);
        if (safeExists(existsSync, candidate) && isRunnableCliCandidate(candidate, existsSync)) {
          return finalizeResolved(candidate, 'path', platform, existsSync, readFileSync, env);
        }
      }
    }
  }

  // 3b. Non-Windows user-local bin directories
  // (~/.local/bin, ~/.npm-global/bin, $npm_config_prefix/bin) — commonly NOT on
  // PATH for GUI-launched processes (Electron/macOS Finder, launchd, systemd).
  if (platform !== 'win32') {
    const unixHome = env.HOME || os.homedir();
    const userBinDirs = [
      path.join(unixHome, '.local', 'bin'),
      path.join(unixHome, '.npm-global', 'bin'),
      ...(env.npm_config_prefix ? [path.join(env.npm_config_prefix, 'bin')] : []),
    ];
    for (const dir of userBinDirs) {
      for (const name of binNames) {
        const candidate = path.join(dir, name);
        if (safeExists(existsSync, candidate) && isRunnableCliCandidate(candidate, existsSync)) {
          return finalizeResolved(candidate, 'path', platform, existsSync, readFileSync, env);
        }
      }
    }
  }

  // 4. Windows %APPDATA%\npm global package fallback
  if (platform === 'win32' && env.APPDATA) {
    const base = path.join(
      env.APPDATA,
      'npm',
      'node_modules',
      '@tencent-ai',
      'codebuddy-code',
      'bin',
      'codebuddy',
    );
    const npmCandidates = [`${base}.js`, `${base}.mjs`, `${base}.cjs`, base];
    for (const candidate of npmCandidates) {
      if (safeExists(existsSync, candidate)) {
        return {
          available: true,
          command: candidate,
          entryJs: candidate,
          source: 'npm_global',
        };
      }
    }
    const npmShim = path.join(env.APPDATA, 'npm', 'codebuddy.cmd');
    if (safeExists(existsSync, npmShim)) {
      return finalizeResolved(npmShim, 'npm_global', platform, existsSync, readFileSync, env);
    }
  }

  // 5. Windows WorkBuddy Desktop bundled CLI fallback
  if (platform === 'win32') {
    const readdirSync = options.readdirSync ?? fs.readdirSync;
    const bundled = findWorkbuddyBundledCli(env, platform, existsSync, readdirSync);
    if (bundled) {
      const nodeRt = resolveNodeRuntime(env, platform, existsSync, options);
      return {
        available: true,
        command: nodeRt.command,
        entryJs: bundled.cliPath,
        nodePath: nodeRt.command,
        source: 'workbuddy_desktop',
        version: bundled.version,
        ...(nodeRt.spawnEnv ? { spawnEnv: nodeRt.spawnEnv } : {}),
      };
    }
  }

  return { available: false };
}

/** Backward-compatible alias for `resolveCliBinary`. */
export function resolveCodebuddyBinary(options: ResolveCodebuddyOptions = {}): ResolvedCliBinary {
  return resolveCliBinary(options);
}

// ───────────────────────────── §1.4 Silent Background CLI Login (Contract UI v3.10 §2) ─────────────────────────────

export type WorkbuddyLoginEdition = WorkbuddyEdition;

export const WORKBUDDY_EDITION_TO_ENV: Record<WorkbuddyLoginEdition, string> = {
  cn: 'internal',
  intl: 'external',
  cloudhosted: 'cloudhosted',
  selfhosted: 'selfhosted',
  iOA: 'iOA',
};

export const WORKBUDDY_SILENT_LOGIN_FALLBACK_URLS: Record<WorkbuddyLoginEdition, string> = {
  cn: 'https://www.codebuddy.cn/',
  intl: 'https://www.codebuddy.ai/',
  cloudhosted: 'https://www.codebuddy.cn/',
  selfhosted: 'https://www.codebuddy.cn/',
  iOA: 'https://www.codebuddy.cn/',
};

const DEFAULT_WORKBUDDY_PROFILE_ROOT = path.join(os.homedir(), '.workbuddy-hub');

interface ResolvedCliProfileContext {
  sourceId?: WorkbuddySourceId;
  edition: WorkbuddyEdition;
  profileDir?: string;
  isolated: boolean;
  spawnEnv?: NodeJS.ProcessEnv;
  resetTimezone: string;
}

function ensureProfileTreeBestEffort(profileDir: string): void {
  try {
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(profileDir, '.codebuddy'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(profileDir, 'AppData', 'Roaming'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(profileDir, 'AppData', 'Local'), { recursive: true, mode: 0o700 });
  } catch {
    /* profile directory creation is best-effort */
  }
}

export function defaultWorkbuddyProfileDir(sourceId: WorkbuddySourceId): string {
  return path.join(
    DEFAULT_WORKBUDDY_PROFILE_ROOT,
    'profiles',
    sourceId === WORKBUDDY_SOURCE_INTL ? 'wb-intl' : 'wb-cn',
  );
}

function buildIsolatedEditionEnv(
  profileDir: string | undefined,
  edition: WorkbuddyEdition,
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const normalizedEdition = normalizeWorkbuddyEdition(edition);
  const env = profileDir
    ? buildWorkbuddyProfileEnv(profileDir, normalizedEdition, baseEnv)
    : { ...baseEnv };
  if (normalizedEdition === 'intl') {
    delete env.CODEBUDDY_INTERNET_ENVIRONMENT;
    delete env.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT;
    return env;
  }
  const internetEnv = WORKBUDDY_EDITION_TO_ENV[normalizedEdition] ?? 'internal';
  env.CODEBUDDY_INTERNET_ENVIRONMENT = internetEnv;
  env.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT = internetEnv;
  return env;
}

export interface CliSubagentProfileOptions {
  /** Virtual WorkBuddy source (`workbuddy-cn` | `workbuddy-intl` or aliases). */
  sourceId?: WorkbuddySourceId | string;
  /** Edition selector (`cn` | `intl` | cloudhosted | selfhosted | iOA). */
  edition?: WorkbuddyEdition | string;
  /** Explicit isolated profile directory (defaults to `<hubDir>/profiles/wb-*`). */
  profileDir?: string;
  /** Optional logical WorkBuddy account identifier used to isolate concurrent silent logins. */
  accountId?: string;
  /** Explicit isolated environment (never mutates `process.env`). */
  profileEnv?: NodeJS.ProcessEnv;
  /** Hub directory used to resolve per-source profile dirs when profileDir is omitted. */
  hubDir?: string;
  /** Optional per-source reset timezone for free-quota parsing (defaults: CN Asia/Shanghai, INTL UTC). */
  resetTimezone?: string;
  timezone?: string;
}

export function resolveCliProfileContext(options: CliSubagentProfileOptions): ResolvedCliProfileContext {
  const hasSourceOption = options.sourceId !== undefined;
  const hasEditionOption = options.edition !== undefined;
  const hasProfileOption =
    options.profileDir !== undefined ||
    options.profileEnv !== undefined ||
    options.hubDir !== undefined;
  const isolated = hasSourceOption || hasEditionOption || hasProfileOption;
  const normalizedEdition = hasEditionOption ? normalizeWorkbuddyEdition(options.edition) : undefined;
  const explicitSource = hasSourceOption
    ? normalizeWorkbuddySourceId(options.sourceId) ?? WORKBUDDY_SOURCE_CN
    : undefined;
  const sourceId = isolated
    ? explicitSource ?? sourceIdForEdition(normalizedEdition)
    : undefined;
  const edition: WorkbuddyEdition =
    normalizedEdition ?? (sourceId ? (editionForSourceId(sourceId) as WorkbuddyEdition) : 'cn');

  let profileDir = options.profileDir;
  if (!profileDir && isolated) {
    if (options.hubDir && sourceId) {
      profileDir = getWorkbuddyProfileDir(options.hubDir, sourceId);
    } else if (hasSourceOption || hasEditionOption || options.profileDir !== undefined) {
      profileDir = defaultWorkbuddyProfileDir(sourceId ?? WORKBUDDY_SOURCE_CN);
    }
  }
  if (profileDir) ensureProfileTreeBestEffort(profileDir);

  const fallbackTz =
    sourceId === WORKBUDDY_SOURCE_INTL || edition === 'intl'
      ? DEFAULT_RESET_TIMEZONE_INTL
      : DEFAULT_RESET_TIMEZONE_CN;
  const resetTimezone = normalizeResetTimezone(
    options.resetTimezone ?? options.timezone,
    fallbackTz,
  );

  let spawnEnv: NodeJS.ProcessEnv | undefined;
  if (isolated) {
    const baseEnv = options.profileEnv ?? process.env;
    spawnEnv = buildIsolatedEditionEnv(profileDir, edition, baseEnv);
  }

  return {
    ...(sourceId ? { sourceId } : {}),
    edition,
    ...(profileDir ? { profileDir } : {}),
    isolated,
    ...(spawnEnv ? { spawnEnv } : {}),
    resetTimezone,
  };
}

export interface WorkbuddySilentLoginOptions {
  /** Override resolved CLI binary (for tests or pre-resolved binary). */
  binary?: ResolvedCliBinary;
  /** Override `resolveCliBinary` lookup (for tests / IPC wiring). */
  resolveBinary?: () => ResolvedCliBinary;
  /** Override `cp.spawn` (for tests / IPC wiring). */
  spawnImpl?: typeof cp.spawn;
  /** Override `killProcessTree` (for tests). */
  killProcessTreeImpl?: typeof killProcessTree;
  /** Callback to open detected OAuth URL or fallback webpage in system browser. */
  openExternal?: (url: string) => void | Promise<unknown>;
  /** Called when verified login completion is detected. */
  onComplete?: (info: {
    exitCode: number;
    edition: WorkbuddyLoginEdition;
    loggedIn: boolean;
    openedUrl?: string;
    storageUpdated?: boolean;
    sourceId?: WorkbuddySourceId;
    profileDir?: string;
  }) => void;
  /** Optional status callback (`pending` | `success` | `error`) for HUD flash updates. */
  onStatus?: (info: {
    status: 'pending' | 'success' | 'error';
    edition: WorkbuddyLoginEdition;
    url?: string;
    message?: string;
    sourceId?: WorkbuddySourceId;
    profileDir?: string;
  }) => void;
  /** Override `~/.codebuddy/local_storage` directory for auth-state verification (tests). */
  localStorageDir?: string;
  /** Virtual source id (`workbuddy-cn` | `workbuddy-intl`); enables isolated profile + per-source login slot. */
  sourceId?: WorkbuddySourceId | string;
  /** Hub directory for resolving `<hubDir>/profiles/wb-*` isolated profile. */
  hubDir?: string;
  /** Explicit isolated profile directory (wins over hubDir-derived profile). */
  profileDir?: string;
  /**
   * Optional logical WorkBuddy account identifier. Combined with `sourceId`
   * into a composite in-flight login slot key so multiple isolated WorkBuddy
   * accounts can run silent login concurrently without deduping each other.
   */
  accountId?: string;
  /** Explicit isolated environment base (never mutates process.env). */
  profileEnv?: NodeJS.ProcessEnv;
  /** Optional reset timezone metadata for callers. */
  resetTimezone?: string;
  /** Timeout in ms before terminating the background login process (default 120_000). */
  timeoutMs?: number;
  /** Base environment variables (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Bypass the `alreadyLoggedIn` disk-auth precheck and launch a fresh login even when the isolated profile already has auth. */
  forceReauth?: boolean;
}

export interface WorkbuddySilentLoginResult {
  ok: boolean;
  mode: 'cli_silent' | 'browser_fallback';
  edition: WorkbuddyLoginEdition;
  sourceId?: WorkbuddySourceId;
  profileDir?: string;
  loggedIn?: boolean;
  command?: string;
  script?: string;
  url?: string;
  message?: string;
  /** True when this call was deduped against an in-flight login for the same slot (prechecked first, before binary resolution; message 'WorkBuddy 登录正在进行中'). */
  deduped?: boolean;
  /** True when the isolated profile already had auth and no login was launched (prechecked before binary resolution unless `forceReauth`; message '已处于登录状态'). */
  alreadyLoggedIn?: boolean;
  /** Cancel handle for the running silent login child (only when `mode === 'cli_silent'`). */
  cancel?: () => void;
}

const DEFAULT_SILENT_LOGIN_TIMEOUT_MS = 120_000;
const HTTPS_URL_RE = /https:\/\/[^\s"'<>)\]]+/gi;
const NON_AUTH_URL_RE =
  /(?:github\.com\/|npmjs\.com\/|nodejs\.org\/|\/(?:docs|issues|wiki|changelog|releases)(?:\/|$|\?))/i;
const INTERACTIVE_PROMPT_RE =
  /(?:press\s+enter|hit\s+enter|to\s+continue|open\s+(?:in\s+)?browser|\(y\/n\)|\[y\/n\]|回车|按\s*enter|确认)/i;
const LOGIN_SUCCESS_RE =
  /(?:logged\s+in|login\s+success(?:ful(?:ly)?)?|登录成功|authenticated|nickname)/i;

interface StorageEntryMeta {
  mtimeMs: number;
  size: number;
}

function snapshotLocalStorage(dir: string): Map<string, StorageEntryMeta> {
  const out = new Map<string, StorageEntryMeta>();
  try {
    const entries = fs.readdirSync(dir);
    for (const entry of entries) {
      try {
        const stat = fs.statSync(path.join(dir, entry));
        out.set(entry, { mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
        /* ignore transient entry stat errors */
      }
    }
  } catch {
    /* directory may not exist before first login */
  }
  return out;
}

function hasLocalStorageUpdated(before: Map<string, StorageEntryMeta>, dir: string): boolean {
  const after = snapshotLocalStorage(dir);
  if (after.size === 0) return false;
  if (after.size !== before.size) return after.size > before.size;
  for (const [name, meta] of after.entries()) {
    const prev = before.get(name);
    if (!prev || prev.mtimeMs !== meta.mtimeMs || prev.size !== meta.size) {
      return true;
    }
  }
  return false;
}

const activeSilentLogins = new Map<string, () => void>();
let activeSilentLoginCancel: (() => void) | null = null;

/** Separator between the source slot key and the account discriminator. */
const SILENT_LOGIN_SLOT_SEP = '::';
const SILENT_LOGIN_DEFAULT_ACCOUNT = 'default';

/**
 * Build the composite in-flight silent-login slot key.
 * Backwards-compatible shape: `<sourceId>::<profileDir | accountId | default>`,
 * so two isolated WorkBuddy accounts never collide on the same source slot.
 */
function buildSilentLoginSlotKey(
  sourceId: WorkbuddySourceId,
  options: Pick<WorkbuddySilentLoginOptions, 'profileDir' | 'accountId'>,
  resolvedProfileDir?: string,
): string {
  const discriminator =
    options.profileDir || options.accountId || resolvedProfileDir || SILENT_LOGIN_DEFAULT_ACCOUNT;
  return `${sourceId}${SILENT_LOGIN_SLOT_SEP}${discriminator}`;
}

/** True when `key` belongs to `sourceId` (composite key or legacy bare key). */
function silentLoginKeyMatchesSource(key: string, sourceId: string): boolean {
  return key === sourceId || key.startsWith(`${sourceId}${SILENT_LOGIN_SLOT_SEP}`);
}

export type WorkbuddySilentLoginCancelSelector =
  | WorkbuddySourceId
  | string
  | {
      sourceId?: WorkbuddySourceId | string | null;
      providerId?: WorkbuddySourceId | string | null;
      /** Optional discriminator matching an isolated account slot. */
      profileDir?: string;
      accountId?: string;
    };

/** Cancel in-flight background WorkBuddy silent login process(es).
 * With no selector cancels all sources (including legacy global slot); with a
 * source selector cancels only that source's login child. */
export function cancelActiveWorkbuddySilentLogin(
  selector?: WorkbuddySilentLoginCancelSelector,
): void {
  const cancelEntry = (cancel: (() => void) | undefined): void => {
    if (!cancel) return;
    try {
      cancel();
    } catch {
      /* ignore cancel errors */
    }
  };
  if (selector === undefined) {
    for (const cancel of [...activeSilentLogins.values()]) {
      cancelEntry(cancel);
    }
    activeSilentLogins.clear();
    const cancel = activeSilentLoginCancel;
    activeSilentLoginCancel = null;
    cancelEntry(cancel);
    return;
  }
  const rawSelector =
    typeof selector === 'string' ? selector : selector?.sourceId ?? selector?.providerId;
  const canonical = normalizeWorkbuddySourceId(rawSelector);
  if (!canonical) {
    // Unknown selector preserves legacy cancel-all behavior.
    for (const cancel of [...activeSilentLogins.values()]) cancelEntry(cancel);
    activeSilentLogins.clear();
    const legacyCancel = activeSilentLoginCancel;
    activeSilentLoginCancel = null;
    cancelEntry(legacyCancel);
    return;
  }
  const objectSelector = typeof selector === 'string' ? undefined : selector;
  const discriminator = objectSelector?.profileDir || objectSelector?.accountId;
  if (discriminator) {
    // Targeted cancel for a single isolated account slot.
    const exactKey = `${canonical}${SILENT_LOGIN_SLOT_SEP}${discriminator}`;
    const exact = activeSilentLogins.get(exactKey);
    activeSilentLogins.delete(exactKey);
    cancelEntry(exact);
    return;
  }
  // Cancel every composite slot (and any legacy bare key) for this source.
  for (const [key, cancel] of [...activeSilentLogins.entries()]) {
    if (!silentLoginKeyMatchesSource(key, canonical)) continue;
    activeSilentLogins.delete(key);
    cancelEntry(cancel);
  }
}

/** Extract the first OAuth/login `https://` URL from CLI output, skipping docs/issue links. */
export function extractWorkbuddyAuthUrl(chunk: string): string | undefined {
  const cleaned = stripAnsi(chunk || '');
  HTTPS_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HTTPS_URL_RE.exec(cleaned)) !== null) {
    const candidate = match[0].replace(/[.,;:!?)]+$/, '');
    if (!candidate.startsWith('https://')) continue;
    if (NON_AUTH_URL_RE.test(candidate)) continue;
    return candidate;
  }
  return undefined;
}

/**
 * Validate the `params.authUrl` payload of an ACP `_codebuddy.ai/authUrl`
 * notification. Returns the trimmed URL only when it is a syntactically valid
 * `http:`/`https:` URL that passes the same non-auth allowlist used by
 * {@link extractWorkbuddyAuthUrl}; otherwise `undefined` (never throws).
 */
export function extractAcpAuthUrl(params: unknown): string | undefined {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return undefined;
  const raw = (params as Record<string, unknown>).authUrl;
  if (typeof raw !== 'string') return undefined;
  const candidate = stripAnsi(raw).trim();
  if (!candidate || /\s/.test(candidate)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
  if (NON_AUTH_URL_RE.test(candidate)) return undefined;
  return candidate;
}

const ACP_PROTOCOL_VERSION = 1;

function formatAcpErrorMessage(err: unknown): string {
  if (typeof err === 'string' && err.trim()) return err.trim();
  if (err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string') {
    const msg = (err as { message: string }).message.trim();
    if (msg) return msg;
  }
  return 'WorkBuddy sign-in failed or was cancelled';
}

/**
 * Contract UI v3.10 §2 — Launch WorkBuddy (`codebuddy`) CLI login silently in the
 * background (`windowsHide: true`, zero terminal window). Spawns standalone
 * `codebuddy --acp` (Agent Client Protocol over stdio ndJSON) with
 * `CODEBUDDY_INTERNET_ENVIRONMENT` and `CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT`
 * set to the chosen environment (`internal|external|cloudhosted|selfhosted|iOA`),
 * writes the ACP `initialize` request, then `authenticate` with the matching
 * `methodId`. `codebuddy --acp` generates the real OAuth state, opens the
 * official browser login page, persists credentials to `~/.codebuddy/local_storage`,
 * and resolves `id: 2` on completion. Legacy stdout/stderr OAuth URL and login
 * success markers remain supported for mocked/older CLIs without ACP JSON-RPC.
 */
export function launchWorkbuddySilentLogin(
  edition: WorkbuddyLoginEdition | string = 'cn',
  options: WorkbuddySilentLoginOptions = {},
): WorkbuddySilentLoginResult {
  const requestedSourceId = normalizeWorkbuddySourceId(options.sourceId);
  // An explicit virtual source fixes the login edition (CN internal / INTL external).
  const normalizedEdition: WorkbuddyLoginEdition = requestedSourceId
    ? (editionForSourceId(requestedSourceId) as WorkbuddyLoginEdition)
    : normalizeWorkbuddyEdition(edition);
  const fallbackUrl = WORKBUDDY_SILENT_LOGIN_FALLBACK_URLS[normalizedEdition];
  const internetEnv = WORKBUDDY_EDITION_TO_ENV[normalizedEdition];
  const isolatedProfile =
    options.profileDir !== undefined ||
    options.sourceId !== undefined ||
    options.hubDir !== undefined;
  const resolvedSourceId: WorkbuddySourceId | undefined = isolatedProfile
    ? requestedSourceId ?? sourceIdForEdition(normalizedEdition)
    : undefined;
  let resolvedProfileDir: string | undefined;
  if (isolatedProfile) {
    if (options.profileDir) {
      resolvedProfileDir = options.profileDir;
      ensureProfileTreeBestEffort(resolvedProfileDir);
    } else if (options.hubDir) {
      const dirs = ensureWorkbuddyProfileDirs(options.hubDir, resolvedSourceId);
      resolvedProfileDir = dirs.profileDir;
    } else if (resolvedSourceId) {
      resolvedProfileDir = defaultWorkbuddyProfileDir(resolvedSourceId);
      ensureProfileTreeBestEffort(resolvedProfileDir);
    }
  }
  const localStorageDir =
    options.localStorageDir ??
    (resolvedProfileDir
      ? path.join(resolvedProfileDir, '.codebuddy', 'local_storage')
      : path.join(os.homedir(), '.codebuddy', 'local_storage'));

  // Dedupe against an in-flight login for the same composite slot
  // (`<sourceId>::<profileDir | accountId | default>`), so isolated accounts
  // never block or dedupe each other. Runs first, before binary resolution.
  const silentLoginSlotKey =
    isolatedProfile && resolvedSourceId
      ? buildSilentLoginSlotKey(resolvedSourceId, options, resolvedProfileDir)
      : undefined;
  const activeSlotCancel = silentLoginSlotKey
    ? activeSilentLogins.get(silentLoginSlotKey) ??
      activeSilentLogins.get(resolvedSourceId as string)
    : activeSilentLoginCancel;
  if (activeSlotCancel) {
    return {
      ok: true,
      mode: 'cli_silent',
      edition: normalizedEdition,
      ...(resolvedSourceId ? { sourceId: resolvedSourceId } : {}),
      ...(resolvedProfileDir ? { profileDir: resolvedProfileDir } : {}),
      deduped: true,
      message: 'WorkBuddy sign-in is in progress',
    };
  }

  // Already authenticated on disk: short-circuit unless forced re-auth is
  // requested. This precheck also runs before binary resolution/fallback (S2 §2).
  if (
    resolvedProfileDir &&
    options.forceReauth !== true &&
    profileHasWorkbuddyAuth(resolvedProfileDir)
  ) {
    return {
      ok: true,
      mode: 'cli_silent',
      edition: normalizedEdition,
      ...(resolvedSourceId ? { sourceId: resolvedSourceId } : {}),
      profileDir: resolvedProfileDir,
      loggedIn: true,
      alreadyLoggedIn: true,
      message: 'Already signed in',
    };
  }

  let bin: ResolvedCliBinary | undefined;
  try {
    bin = options.binary ?? (options.resolveBinary ? options.resolveBinary() : resolveCliBinary());
  } catch {
    bin = undefined;
  }

  const triggerFallback = (): WorkbuddySilentLoginResult => {
    try {
      void options.openExternal?.(fallbackUrl);
    } catch {
      /* ignore browser open errors */
    }
    return {
      ok: true,
      mode: 'browser_fallback',
      edition: normalizedEdition,
      ...(resolvedSourceId ? { sourceId: resolvedSourceId } : {}),
      ...(resolvedProfileDir ? { profileDir: resolvedProfileDir } : {}),
      url: fallbackUrl,
    };
  };

  if (!bin || !bin.available || (!bin.entryJs && !bin.command)) {
    return triggerFallback();
  }

  const beforeStorage = snapshotLocalStorage(localStorageDir);

  const rawCommand = bin.command ?? '';
  const cmdBase = rawCommand ? path.basename(rawCommand).toLowerCase() : '';
  const commandIsNode = /^node(?:\.exe)?$/i.test(cmdBase);
  const commandIsCmdShim = CMD_BAT_EXT_RE.test(rawCommand);
  const execBase = path.basename(process.execPath).toLowerCase();
  const isElectronRuntime =
    Boolean(process.versions?.electron) || !/^node(?:\.exe)?$/i.test(execBase);

  let effectiveEntryJs = bin.entryJs;
  let effectiveNodePath = bin.nodePath;
  let effectiveSpawnEnv: Record<string, string> = { ...(bin.spawnEnv ?? {}) };

  // Safety net for pre-resolved/mocked `.cmd`/`.bat` binaries lacking `entryJs`:
  // unwrap the npm shim to its target JS entry script when readable on disk.
  if (!effectiveEntryJs && commandIsCmdShim) {
    const unwrapped = unwrapWindowsCmdShim(rawCommand, {
      env: options.env ?? process.env,
      platform: process.platform,
      existsSync: fs.existsSync,
      readFileSync: fs.readFileSync,
      execPath: process.execPath,
      isElectron: isElectronRuntime,
    });
    if (unwrapped) {
      effectiveEntryJs = unwrapped.entryJs;
      effectiveNodePath = effectiveNodePath ?? unwrapped.nodePath;
      effectiveSpawnEnv = { ...(unwrapped.spawnEnv ?? {}), ...effectiveSpawnEnv };
    }
  }

  if (
    effectiveNodePath &&
    isAbsoluteExecutablePath(effectiveNodePath) &&
    !safeExists(fs.existsSync, effectiveNodePath)
  ) {
    effectiveNodePath = process.execPath;
    effectiveSpawnEnv = { ...effectiveSpawnEnv, ELECTRON_RUN_AS_NODE: '1' };
  }

  let spawnCmd: string;
  let spawnArgs: string[];
  if (effectiveEntryJs) {
    spawnCmd = effectiveNodePath
      ? effectiveNodePath
      : commandIsNode
        ? rawCommand
        : process.execPath;
    spawnArgs = [effectiveEntryJs, '--acp'];
  } else if (commandIsCmdShim) {
    // Node >= 20 / Electron throw EINVAL when spawning `.cmd`/`.bat` directly with
    // `shell: false`; route through cmd.exe with `windowsHide: true` instead.
    spawnCmd = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe';
    spawnArgs = ['/d', '/s', '/c', rawCommand, '--acp'];
  } else {
    spawnCmd = rawCommand;
    spawnArgs = ['--acp'];
  }

  const needsElectronNodeEnv =
    !effectiveNodePath &&
    Boolean(effectiveEntryJs) &&
    isElectronRuntime &&
    effectiveSpawnEnv.ELECTRON_RUN_AS_NODE !== '1';
  const baseSpawnEnv = options.profileEnv ?? options.env ?? process.env;
  const spawnEnv: NodeJS.ProcessEnv = isolatedProfile
    ? {
        ...(resolvedProfileDir
          ? buildWorkbuddyProfileEnv(resolvedProfileDir, normalizedEdition, baseSpawnEnv)
          : { ...baseSpawnEnv }),
        ...(needsElectronNodeEnv ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        ...effectiveSpawnEnv,
        CODEBUDDY_INTERNET_ENVIRONMENT: internetEnv,
        CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: internetEnv,
      }
    : {
        ...(options.env ?? process.env),
        ...(needsElectronNodeEnv ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        ...effectiveSpawnEnv,
        CODEBUDDY_INTERNET_ENVIRONMENT: internetEnv,
        CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: internetEnv,
      };
  if (normalizedEdition === 'intl') {
    delete spawnEnv.CODEBUDDY_INTERNET_ENVIRONMENT;
    delete spawnEnv.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT;
  }

  // The CLI's UrlUtils.openUrl honors BROWSER on win32; with no BROWSER it falls
  // back to `rundll32 url,OpenURL`, spawning a hidden isolated browser under the
  // staging LOCALAPPDATA that locks profile files. Point this login child at a
  // harmless existing exe so the CLI never self-opens; the Hub opens the auth
  // URL visibly via options.openExternal instead.
  if (process.platform === 'win32') {
    const browserCandidate = path.join(
      process.env.SystemRoot ||
        process.env.windir ||
        path.win32.join(process.env.SystemDrive || process.env.SYSTEMDRIVE || 'C:', 'Windows'),
      'System32',
      'where.exe',
    );
    if (fs.existsSync(browserCandidate)) {
      spawnEnv.BROWSER = browserCandidate;
    }
  } else {
    // Ensure #!/usr/bin/env node finds node when Antigravity is launched from a desktop menu without ~/.local/bin in PATH.
    const extraPathDirs: string[] = [];
    if (rawCommand && path.isAbsolute(rawCommand)) {
      extraPathDirs.push(path.dirname(rawCommand));
    }
    const realHome = (options.env ?? process.env).HOME || os.homedir();
    if (realHome) {
      extraPathDirs.push(path.join(realHome, '.local', 'bin'));
    }
    const currentPath = spawnEnv.PATH || '';
    const existingParts = new Set(currentPath.split(path.delimiter).filter(Boolean));
    const toPrepend = extraPathDirs.filter((d) => d && !existingParts.has(d));
    if (toPrepend.length > 0) {
      spawnEnv.PATH = currentPath
        ? `${toPrepend.join(path.delimiter)}${path.delimiter}${currentPath}`
        : toPrepend.join(path.delimiter);
    }
    // Mirror the win32 BROWSER suppression so codebuddy --acp does not self-open xdg-open under isolated HOME;
    // the Hub opens _codebuddy.ai/authUrl cleanly in the real user desktop session via options.openExternal.
    const noopBrowser = fs.existsSync('/usr/bin/true')
      ? '/usr/bin/true'
      : fs.existsSync('/bin/true')
        ? '/bin/true'
        : undefined;
    if (noopBrowser) {
      spawnEnv.BROWSER = noopBrowser;
    }
  }

  const spawnFn = options.spawnImpl ?? cp.spawn;
  const killTree = options.killProcessTreeImpl ?? killProcessTree;

  let child: cp.ChildProcess;
  try {
    child = spawnFn(spawnCmd, spawnArgs, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: spawnEnv,
    });
  } catch {
    return triggerFallback();
  }

  let finished = false;
  let canceled = false;
  let completedNotified = false;
  let errorNotified = false;
  let authSuccessDetected = false;
  let acpJsonRpcSeen = false;
  let acpAuthenticateSent = false;
  let acpFailed = false;
  let openedUrl: string | undefined;
  let nudgedStdin = false;
  let stdoutLineBuffer = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let graceExitTimer: ReturnType<typeof setTimeout> | undefined;

  const cleanup = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (graceExitTimer) {
      clearTimeout(graceExitTimer);
      graceExitTimer = undefined;
    }
    if (silentLoginSlotKey) {
      if (activeSilentLogins.get(silentLoginSlotKey) === cancel) {
        activeSilentLogins.delete(silentLoginSlotKey);
      }
    } else if (activeSilentLoginCancel === cancel) {
      activeSilentLoginCancel = null;
    }
  };

  const terminateChild = (): void => {
    if (child.pid) {
      void killTree(child.pid);
    } else {
      try {
        child.kill?.();
      } catch {
        /* ignore kill errors */
      }
    }
  };

  const cancel = (): void => {
    if (finished) return;
    canceled = true;
    finished = true;
    cleanup();
    terminateChild();
  };

  if (silentLoginSlotKey) {
    activeSilentLogins.set(silentLoginSlotKey, cancel);
  } else {
    activeSilentLoginCancel = cancel;
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_SILENT_LOGIN_TIMEOUT_MS;
  if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
    timer = setTimeout(() => {
      cancel();
    }, timeoutMs);
    timer.unref?.();
  }

  const emitStatus = (
    status: 'pending' | 'success' | 'error',
    message: string,
    url?: string,
  ): void => {
    try {
      options.onStatus?.({
        status,
        edition: normalizedEdition,
        ...(resolvedSourceId ? { sourceId: resolvedSourceId } : {}),
        ...(resolvedProfileDir ? { profileDir: resolvedProfileDir } : {}),
        ...(url ? { url } : {}),
        message,
      });
    } catch {
      /* ignore onStatus errors */
    }
  };

  const scheduleGraceKill = (): void => {
    if (graceExitTimer) return;
    graceExitTimer = setTimeout(() => {
      if (!finished) {
        finished = true;
        cleanup();
        terminateChild();
      }
    }, 1500);
    graceExitTimer.unref?.();
  };

  const endAcpChild = (): void => {
    try {
      if (child.stdin && typeof child.stdin.end === 'function') {
        child.stdin.end();
      }
    } catch {
      /* ignore EPIPE */
    }
    scheduleGraceKill();
  };

  const notifyVerifiedSuccess = (exitCode: number, storageUpdated: boolean): void => {
    if (completedNotified || canceled || acpFailed) return;
    completedNotified = true;
    emitStatus('success', '✓ WorkBuddy signed in', openedUrl);
    try {
      options.onComplete?.({
        exitCode,
        edition: normalizedEdition,
        loggedIn: true,
        ...(resolvedSourceId ? { sourceId: resolvedSourceId } : {}),
        ...(resolvedProfileDir ? { profileDir: resolvedProfileDir } : {}),
        ...(openedUrl ? { openedUrl } : {}),
        ...(storageUpdated ? { storageUpdated: true } : {}),
      });
    } catch {
      /* ignore onComplete listener errors */
    }
  };

  const inspectLegacyOutput = (rawChunk: string | Buffer): void => {
    if (finished || acpJsonRpcSeen || acpAuthenticateSent || acpFailed) return;
    const text = typeof rawChunk === 'string' ? rawChunk : rawChunk.toString('utf8');
    const cleanText = stripAnsi(text);
    if (!openedUrl) {
      const found = extractWorkbuddyAuthUrl(text);
      if (found) {
        openedUrl = found;
        try {
          void options.openExternal?.(found);
        } catch {
          /* ignore openExternal errors */
        }
        emitStatus('pending', 'Redirecting to web sign-in…', found);
      }
    }
    if (!nudgedStdin && child.stdin && INTERACTIVE_PROMPT_RE.test(cleanText)) {
      nudgedStdin = true;
      try {
        child.stdin.write('\n');
      } catch {
        /* ignore EPIPE */
      }
    }
    if (!authSuccessDetected && LOGIN_SUCCESS_RE.test(cleanText)) {
      authSuccessDetected = true;
      const storageUpdated = hasLocalStorageUpdated(beforeStorage, localStorageDir);
      notifyVerifiedSuccess(0, storageUpdated);
      try {
        child.stdin?.write('/exit\n');
        child.stdin?.end();
      } catch {
        /* ignore EPIPE */
      }
      scheduleGraceKill();
    }
  };

  const handleAcpMessage = (msg: Record<string, unknown>): void => {
    if (finished) return;
    if (typeof msg.method === 'string' && msg.method === '_codebuddy.ai/authUrl') {
      const authUrl = extractAcpAuthUrl(msg.params);
      if (authUrl && !openedUrl) {
        openedUrl = authUrl;
        try {
          void options.openExternal?.(authUrl);
        } catch {
          /* ignore openExternal errors */
        }
        emitStatus('pending', 'Redirecting to web sign-in…', authUrl);
      }
      return;
    }
    if (msg.id === 1) {
      if (msg.error) {
        acpFailed = true;
        if (!errorNotified) {
          errorNotified = true;
          emitStatus('error', formatAcpErrorMessage(msg.error));
        }
        endAcpChild();
        return;
      }
      if (!acpAuthenticateSent) {
        acpAuthenticateSent = true;
        const authRequest =
          JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'authenticate',
            params: { methodId: internetEnv },
          }) + '\n';
        try {
          child.stdin?.write(authRequest);
        } catch {
          /* ignore EPIPE */
        }
        emitStatus('pending', 'Redirecting to web sign-in…', openedUrl);
      }
      return;
    }
    if (msg.id === 2) {
      if (msg.error) {
        acpFailed = true;
        if (!errorNotified) {
          errorNotified = true;
          emitStatus('error', formatAcpErrorMessage(msg.error));
        }
        endAcpChild();
        return;
      }
      const storageUpdated = hasLocalStorageUpdated(beforeStorage, localStorageDir);
      authSuccessDetected = true;
      notifyVerifiedSuccess(0, storageUpdated);
      endAcpChild();
    }
  };

  const processStdoutLine = (line: string): void => {
    if (finished) return;
    const trimmed = line.trim();
    if (trimmed) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (
          parsed &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed) &&
          (parsed as Record<string, unknown>).jsonrpc === '2.0'
        ) {
          acpJsonRpcSeen = true;
          handleAcpMessage(parsed as Record<string, unknown>);
          return;
        }
      } catch {
        /* not JSON: fall through to legacy output detection */
      }
    }
    if (!acpJsonRpcSeen) {
      inspectLegacyOutput(`${line}\n`);
    }
  };

  const handleStdoutData = (rawChunk: string | Buffer): void => {
    if (finished) return;
    const text = typeof rawChunk === 'string' ? rawChunk : rawChunk.toString('utf8');
    stdoutLineBuffer += text;
    let newlineIdx = stdoutLineBuffer.indexOf('\n');
    while (newlineIdx >= 0) {
      const line = stdoutLineBuffer.slice(0, newlineIdx).replace(/\r$/, '');
      stdoutLineBuffer = stdoutLineBuffer.slice(newlineIdx + 1);
      processStdoutLine(line);
      if (finished) return;
      newlineIdx = stdoutLineBuffer.indexOf('\n');
    }
  };

  const handleStderrData = (rawChunk: string | Buffer): void => {
    if (finished || acpJsonRpcSeen || acpAuthenticateSent) return;
    inspectLegacyOutput(rawChunk);
  };

  if (child.stdin && typeof child.stdin.on === 'function') {
    child.stdin.on('error', () => {
      /* ignore EPIPE if child exits before reading stdin */
    });
  }
  if (child.stdout && typeof child.stdout.on === 'function') {
    child.stdout.setEncoding?.('utf8');
    child.stdout.on('data', handleStdoutData);
  }
  if (child.stderr && typeof child.stderr.on === 'function') {
    child.stderr.setEncoding?.('utf8');
    child.stderr.on('data', handleStderrData);
  }

  // ACP handshake: send `initialize` immediately; on the `id: 1` response we
  // send `authenticate` with the selected edition's methodId.
  if (child.stdin && typeof child.stdin.write === 'function') {
    const initializeRequest =
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: {} },
      }) + '\n';
    try {
      child.stdin.write(initializeRequest);
    } catch {
      /* ignore EPIPE if child exited immediately */
    }
  }

  if (typeof child.on === 'function') {
    child.on('error', () => {
      if (finished) return;
      finished = true;
      cleanup();
      if (!openedUrl) {
        try {
          void options.openExternal?.(fallbackUrl);
        } catch {
          /* ignore */
        }
      }
    });

    child.on('close', (code: number | null) => {
      if (finished) return;
      if (stdoutLineBuffer && !acpJsonRpcSeen && !acpFailed) {
        const remaining = stdoutLineBuffer;
        stdoutLineBuffer = '';
        inspectLegacyOutput(remaining);
      }
      finished = true;
      cleanup();
      if (canceled || acpFailed) return;
      if (code === 0) {
        const storageUpdated = hasLocalStorageUpdated(beforeStorage, localStorageDir);
        const profileAuthPresent = Boolean(
          resolvedProfileDir && profileHasWorkbuddyAuth(resolvedProfileDir),
        );
        if (authSuccessDetected || storageUpdated || profileAuthPresent || Boolean(openedUrl)) {
          notifyVerifiedSuccess(0, storageUpdated || profileAuthPresent);
        } else if (!completedNotified && !errorNotified) {
          errorNotified = true;
          emitStatus('error', 'WorkBuddy sign-in was not completed');
        }
      } else if (!completedNotified && !errorNotified) {
        errorNotified = true;
        emitStatus('error', 'WorkBuddy sign-in failed or was cancelled');
      }
    });
  }

  return {
    ok: true,
    mode: 'cli_silent',
    edition: normalizedEdition,
    command: spawnCmd,
    ...(effectiveEntryJs ? { script: effectiveEntryJs } : {}),
    ...(resolvedSourceId ? { sourceId: resolvedSourceId } : {}),
    ...(resolvedProfileDir ? { profileDir: resolvedProfileDir } : {}),
    cancel,
  };
}

export interface WorkbuddyCliModelProbeBinary {
  available: boolean;
  command?: string;
  entryJs?: string;
  nodePath?: string;
}

export interface WorkbuddyCliModelsProbeOptions {
  binary?: WorkbuddyCliModelProbeBinary;
  resolveBinary?: () => WorkbuddyCliModelProbeBinary | undefined;
  env?: NodeJS.ProcessEnv;
  sourceId?: string;
  timeoutMs?: number;
  now?: () => number;
  spawnImpl?: typeof cp.spawn;
}

const WORKBUDDY_HELP_SLUG_RE = /^[a-z0-9][a-z0-9._-]{1,40}$/i;

/**
 * Pure parser for WorkBuddy CLI `--help` model choices. Returns [] when absent
 * or unparseable; never throws.
 */
export function parseWorkbuddyCliModelsFromHelp(
  helpText: string,
  sourceId?: string,
  fetchedAt?: string,
): WorkbuddyModelMeta[] {
  if (typeof helpText !== 'string' || !helpText.trim()) return [];
  const flagIdx = helpText.search(/--model(?![a-z0-9-])/i);
  if (flagIdx < 0) return [];
  let section = helpText.slice(flagIdx);
  section = section.replace(
    /^--model(?![a-z0-9-])\s*(?:<[^>\r\n]+>|\[[^\]\r\n]+\]|[A-Z][A-Z0-9_]*)?/i,
    '',
  );
  const nextOpt = section.search(/\r?\n\s*--[a-z0-9]/i);
  if (nextOpt >= 0) section = section.slice(0, nextOpt);
  section = section.slice(0, 2000);

  const choiceMatch = section.match(/choices?\s*[:=]\s*([^)\r\n]+)/i);
  const parseSection = choiceMatch && choiceMatch[1] ? choiceMatch[1] : section;

  const slugs: string[] = [];
  const seen = new Set<string>();
  for (const rawPart of parseSection.split(/[,\r\n]+/)) {
    let part = rawPart.trim();
    if (!part) continue;
    part = part.replace(/^[`'"(\[{*•\-\s]+/, '').replace(/[`'")\]}.,;\s]+$/, '');
    const colonIdx = part.lastIndexOf(':');
    if (colonIdx >= 0) {
      part = part.slice(colonIdx + 1).trim();
      part = part.replace(/^[`'"(\[{*•\-\s]+/, '').replace(/[`'")\]}.,;\s]+$/, '');
    }
    if (!WORKBUDDY_HELP_SLUG_RE.test(part)) continue;
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    slugs.push(part);
  }
  if (!slugs.length) return [];

  const presetBySlug = new Map<string, WorkbuddyModelMeta>();
  for (const def of DEFAULT_WORKBUDDY_MODELS) {
    presetBySlug.set(def.id.toLowerCase(), def);
    const cliSlug = resolveWorkbuddyCliModelId(def.id, sourceId);
    if (cliSlug) presetBySlug.set(cliSlug.toLowerCase(), def);
  }

  const out: WorkbuddyModelMeta[] = [];
  const seenIds = new Set<string>();
  for (const slug of slugs) {
    const def = presetBySlug.get(slug.toLowerCase());
    if (def) {
      if (seenIds.has(def.id.toLowerCase())) continue;
      seenIds.add(def.id.toLowerCase());
      out.push({
        id: def.id,
        label: def.label,
        multiplier: def.multiplier,
        ...(def.badge !== undefined ? { badge: def.badge } : {}),
        ...(def.iconKey !== undefined ? { iconKey: def.iconKey } : {}),
        source: 'cli',
        ...(fetchedAt ? { fetchedAt } : {}),
      });
    } else {
      if (seenIds.has(slug.toLowerCase())) continue;
      seenIds.add(slug.toLowerCase());
      out.push({
        id: slug,
        label: slug,
        multiplier: 1,
        source: 'cli',
        ...(fetchedAt ? { fetchedAt } : {}),
      });
    }
  }
  return out;
}

/**
 * Read-only WorkBuddy CLI model probe: runs `--help` in an isolated temp env
 * (edition-scoped), extracts model slugs and returns sanitized metadata.
 * Returns null on any failure; never throws or logs raw help/env.
 */
export async function probeWorkbuddyCliModels(
  opts: WorkbuddyCliModelsProbeOptions = {},
): Promise<WorkbuddyModelsProbeResult | null> {
  let resolvedBinary: WorkbuddyCliModelProbeBinary | undefined;
  try {
    resolvedBinary =
      opts.binary ??
      opts.resolveBinary?.() ??
      (resolveCliBinary({ env: opts.env }) as unknown as WorkbuddyCliModelProbeBinary);
  } catch {
    return null;
  }
  if (!resolvedBinary?.available) return null;
  let command: string;
  let args: string[];
  let probeNeedsElectronNode = false;
  if (resolvedBinary.entryJs) {
    let candidateNode = resolvedBinary.nodePath;
    if (
      candidateNode &&
      isAbsoluteExecutablePath(candidateNode) &&
      !safeExists(fs.existsSync, candidateNode)
    ) {
      candidateNode = process.execPath;
      probeNeedsElectronNode = true;
    }
    command = candidateNode || process.execPath;
    args = [resolvedBinary.entryJs, '--help'];
  } else if (resolvedBinary.command) {
    command = resolvedBinary.command;
    args = ['--help'];
  } else {
    return null;
  }

  const baseEnv = opts.env ?? process.env;
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...(probeNeedsElectronNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
  };
  const isCn =
    opts.sourceId === WORKBUDDY_SOURCE_CN || String(opts.sourceId ?? '').toLowerCase() === 'cn';
  if (isCn) {
    env.CODEBUDDY_INTERNET_ENVIRONMENT = 'internal';
    env.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT = 'internal';
  } else {
    delete env.CODEBUDDY_INTERNET_ENVIRONMENT;
    delete env.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT;
  }

  let tempRoot: string;
  try {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-models-probe-'));
    const homeDir = path.join(tempRoot, 'home');
    const appDataDir = path.join(tempRoot, 'appdata');
    const localAppDataDir = path.join(tempRoot, 'localappdata');
    for (const dir of [homeDir, appDataDir, localAppDataDir]) {
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      } catch {
        /* best effort */
      }
    }
    env.USERPROFILE = homeDir;
    env.HOME = homeDir;
    env.APPDATA = appDataDir;
    env.LOCALAPPDATA = localAppDataDir;
  } catch {
    return null;
  }

  try {
    const spawnFn = (opts.spawnImpl ?? cp.spawn) as typeof cp.spawn;
    const timeoutMs =
      typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : 3000;
    const helpText = await new Promise<string | null>((resolvePromise) => {
      let settled = false;
      let stdout = '';
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (value: string | null) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        resolvePromise(value);
      };
      let child: cp.ChildProcess;
      try {
        child = spawnFn(command, args, {
          env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch {
        finish(null);
        return;
      }
      child.stdout?.on('data', (chunk: Buffer | string) => {
        if (stdout.length >= 512 * 1024) return;
        stdout += chunk.toString();
        if (stdout.length > 512 * 1024) stdout = stdout.slice(0, 512 * 1024);
      });
      child.stderr?.on('data', () => {
        /* drain */
      });
      child.on('error', () => finish(null));
      child.on('close', (code: number | null) => {
        finish(code === 0 ? stdout : null);
      });
      timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        finish(null);
      }, timeoutMs);
      timer.unref?.();
    });
    if (!helpText) return null;
    const fetchedAt = new Date((opts.now ?? Date.now)()).toISOString();
    const models = parseWorkbuddyCliModelsFromHelp(helpText, opts.sourceId, fetchedAt);
    if (!models.length) return null;
    return {
      models,
      source: 'cli',
      fetchedAt,
      rawSnapshot: { modelIds: models.map((m) => m.id) },
    };
  } catch {
    return null;
  } finally {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
