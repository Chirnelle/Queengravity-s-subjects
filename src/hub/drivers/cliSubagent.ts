/**
 * Headless WorkBuddy (`codebuddy`) CLI driver (Contract Slice B v1 §1).
 * Resolves the binary (with Windows npm `.cmd` shim -> Node-direct bypass),
 * streams NDJSON `stream-json` output with idempotent upsert usage tracking,
 * and enforces process-tree kill on abort, timeout, or credit fuse trip.
 */
import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DEFAULT_WORKBUDDY_MODELS,
  extractFreeQuotaFromStreamFrame,
  resolveWorkbuddyCliModelId,
  type WorkbuddyModelMeta,
  type WorkbuddyModelsProbeResult,
} from '../workbuddyModels';
import {
  collectSanitizedFieldEntries,
  extractServerFreeQuota,
  extractServerFreeQuotaFromText,
  type SanitizedFieldEntry,
  type ServerFreeQuotaExtraction,
} from '../workbuddyFreeQuota';
import { normalizeWorkbuddyEdition, type WorkbuddyEdition, type WorkbuddyFreeQuota, type WorkbuddyPermissionMode, WORKBUDDY_PERMISSION_MODES, WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL, type WorkbuddySourceId } from '../types';
import {
  buildWorkbuddyProfileEnv,
  editionForSourceId,
  ensureWorkbuddyProfileDirs,
  getWorkbuddyProfileDir,
  normalizeWorkbuddySourceId,
  profileHasWorkbuddyAuth,
  sourceIdForEdition,
} from '../workbuddyProfiles';
import {
  DEFAULT_RESET_TIMEZONE_CN,
  DEFAULT_RESET_TIMEZONE_INTL,
  normalizeResetTimezone,
} from '../timezone';
import {
  DEFAULT_TOKEN_DIVISOR,
  buildCompactReturnDirective,
  estimateTokens,
  foldToolOutput,
  normalizeCompactionConfig,
  sanitizeZeroBodyPayload,
  stripAnsi,
  type ContextCompactionConfig,
  type FoldToolOutputOptions,
} from '../contextCompactor';

// ───────────────────────────── §1.1 Binary Resolution ─────────────────────────────

export function normalizeWorkbuddyPermissionMode(value: unknown): WorkbuddyPermissionMode | undefined {
  return typeof value === 'string' && (WORKBUDDY_PERMISSION_MODES as readonly string[]).includes(value)
    ? (value as WorkbuddyPermissionMode)
    : undefined;
}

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
const CMD_BAT_EXT_RE = /\.(?:cmd|bat)$/i;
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

function safeExists(existsSync: typeof fs.existsSync, target: string): boolean {
  try {
    return existsSync(target);
  } catch {
    return false;
  }
}

function isAbsoluteExecutablePath(candidate: string): boolean {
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

// ───────────────────────────── §1.2 NDJSON Stream-JSON Accumulator ─────────────────────────────

export interface CliUsageTotals {
  input: number;
  output: number;
  cached: number;
  cacheWrite?: number;
  reasoning: number;
  creditsUsed: number;
  costUsd: number;
}

export type CliStructuredErrorKind = 'quota_exhausted' | 'auth' | 'rate_limit' | 'cli_error';

export type CliErrorCategory =
  | 'account_restricted'
  | 'auth_expired'
  | 'pro_required'
  | 'model_rate_limited'
  | 'context_overflow'
  | 'max_turns'
  | 'permission_required'
  | 'quota_exhausted'
  | 'network_error'
  | 'cli_error';

/** Detect CLI max-turns exhaustion across structured errors, stderr, and messages. */
export function isMaxTurnsErrorText(text: string | undefined): boolean {
  if (!text) return false;
  return /(?:max(?:imum)?[\s_-]*turns?[\s\S]{0,40}(?:exceed(?:ed)?|reached|limit)|(?:exceed(?:ed)?|reached)[\s\S]{0,40}max(?:imum)?[\s_-]*turns?|error_max_turns|\bmax_turns\b)/i.test(
    text,
  );
}

/** Detect non-interactive approval/permission failures that must fail fast. */
export function isNonInteractivePermissionErrorText(text: string | undefined): boolean {
  if (!text) return false;
  return /(?:approval\s+prompts?[\s\S]{0,80}(?:unavailable|not\s+available|disabled|denied)|non-interactive\s+mode[\s\S]{0,100}(?:approval|permission|denied|unavailable|blocked)|tool\s+permissions?[\s\S]{0,60}(?:denied|blocked|required|unavailable)|permissions?\s+(?:were\s+|was\s+)?denied[\s\S]{0,60}(?:non-interactive|approval|tool|bash|powershell)|(?:requires?|needs?)\s+(?:user\s+)?approval|approval\s+(?:required|denied)|\bpermission\s+required\b)/i.test(
    text,
  );
}

export interface CliStructuredError {
  kind: CliStructuredErrorKind;
  code?: number | string;
  message: string;
}

export interface CliFrameAccumulator {
  push(frame: unknown): void;
  pushLine(line: string): boolean;
  getSessionId(): string | undefined;
  getModel(): string | undefined;
  getText(): string;
  getTotals(): CliUsageTotals;
  getError(): CliStructuredError | undefined;
  getFreeQuota(): WorkbuddyFreeQuota | undefined;
  /** Mode A server free-quota extraction from the latest stream-json frame. */
  getServerFreeQuota(): ServerFreeQuotaExtraction | undefined;
  /** Sanitized field-name entries collected from stream-json frames (no values). */
  getFreeQuotaFieldEntries(): SanitizedFieldEntry[];
  /** True when stream-json reports hitting `--max-turns`. */
  getMaxTurnsReached(): boolean;
  getStopReason(): string | undefined;
  /** Last raw stdout line seen by the accumulator (truncated, for error diagnostics). */
  getLastRawLine?(): string | undefined;
}

interface FrameUsage {
  input: number;
  output: number;
  cached: number;
  cacheWrite: number;
  reasoning: number;
  creditsUsed: number;
  costUsd: number;
}

function asObj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNum(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}

function extractContentBlocksText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const item of content) {
    const obj = asObj(item);
    if (!obj) continue;
    if ((obj.type === 'text' || obj.type === undefined) && typeof obj.text === 'string') {
      out += obj.text;
    }
  }
  return out;
}

function classifyStructuredError(code: number | string | undefined, message: string): CliStructuredErrorKind {
  const codeStr = code !== undefined ? String(code) : '';
  if (
    code === 14018 ||
    codeStr === '14018' ||
    code === 402 ||
    codeStr === '402' ||
    /insufficient\s+credits?|credits?\s+exhausted|quota[_\s-]?balance[_\s-]?exhausted|quota\s+exhausted|14018|额度(?:已)?用尽|余额不足/i.test(message)
  ) {
    return 'quota_exhausted';
  }
  if (code === 401 || codeStr === '401' || /unauthorized|authentication\s+failed|invalid\s+token/i.test(message)) {
    return 'auth';
  }
  if (code === 429 || codeStr === '429' || /rate\s*limit|too\s+many\s+requests/i.test(message)) {
    return 'rate_limit';
  }
  return 'cli_error';
}

/**
 * Normalize CLI exit code, stderr, and structured frame error into a
 * WorkBuddy v2 `CliErrorCategory` for health ledger / model cooldown decisions.
 */
export function classifyCliError(
  _exitCode: number | undefined,
  stderr: string,
  frameError?: CliStructuredError,
): CliErrorCategory {
  const combined = `${frameError?.message ?? ''}\n${stderr ?? ''}`;
  const codeStr = frameError?.code !== undefined ? String(frameError.code) : '';
  const authText = combined
    .split(/\r?\n/)
    .filter((line) => !/\bmismatches?\s+session\s+domain\b/i.test(line))
    .join('\n');

  if (codeStr === '11140' || /\b11140\b/.test(combined)) {
    return 'account_restricted';
  }
  if (
    frameError?.kind === 'quota_exhausted' ||
    codeStr === '14018' ||
    codeStr === '402' ||
    /14018|insufficient\s+credits?|credits?\s+exhausted|quota[_\s-]?balance[_\s-]?exhausted|quota\s+exhausted|额度(?:已)?用尽|余额不足/i.test(combined)
  ) {
    return 'quota_exhausted';
  }
  if (
    /pro\s+only|pro\s+required|upgrade\s+to\s+pro|subscription\s+required|plan\s+upgrade/i.test(combined)
  ) {
    return 'pro_required';
  }
  if (
    frameError?.kind === 'auth' ||
    codeStr === '401' ||
    /401|unauthorized|authentication\s+failed|invalid\s+token|token\s+expired|login\s+required|authentication\s+required|use\s+\/login|not\s+logged\s+in/i.test(authText)
  ) {
    return 'auth_expired';
  }
  if (
    frameError?.kind === 'rate_limit' ||
    codeStr === '429' ||
    /429|rate\s*limit|too\s+many\s+requests|overloaded/i.test(combined)
  ) {
    return 'model_rate_limited';
  }
  if (isMaxTurnsErrorText(combined)) {
    return 'max_turns';
  }
  if (isNonInteractivePermissionErrorText(combined)) {
    return 'permission_required';
  }
  if (
    /context\s*(length|window|limit)|too\s+many\s+tokens|max(?:imum)?\s+tokens?\s+exceeded/i.test(combined)
  ) {
    return 'context_overflow';
  }
  if (
    /econnreset|econnrefused|etimedout|enotfound|eai_again|socket hang up|network\s+error|fetch\s+failed|connection\s+(?:reset|closed|refused)|dns|offline|网络断开|连接断开/i.test(combined)
  ) {
    return 'network_error';
  }
  return 'cli_error';
}

/**
 * Creates a pure NDJSON `stream-json` frame accumulator with idempotent
 * upsert deduplication for token, credit, and USD cost accounting.
 */
export function createStreamJsonAccumulator(
  options: { resetTimezone?: string; timezone?: string } = {},
): CliFrameAccumulator {
  const resetTimezone = normalizeResetTimezone(options.resetTimezone ?? options.timezone);
  let sessionId: string | undefined;
  let model: string | undefined;
  let finalText: string | undefined;
  const deltaChunks: string[] = [];
  const usageByKey = new Map<string, FrameUsage>();
  let structuredError: CliStructuredError | undefined;
  let lastRawLine: string | undefined;
  let freeQuota: WorkbuddyFreeQuota | undefined;
  let serverFreeQuota: ServerFreeQuotaExtraction | undefined;
  const fieldEntryMap = new Map<string, SanitizedFieldEntry>();
  let maxTurnsReached = false;
  let stopReason: string | undefined;

  function push(rawFrame: unknown): void {
    const f = asObj(rawFrame);
    if (!f) return;
    const frameFreeQuota = extractFreeQuotaFromStreamFrame(f);
    if (frameFreeQuota) freeQuota = frameFreeQuota;
    for (const entry of collectSanitizedFieldEntries(f, 'stream_json')) {
      if (fieldEntryMap.size >= 400 && !fieldEntryMap.has(entry.path)) continue;
      fieldEntryMap.set(entry.path, entry);
    }

    const message = asObj(f.message);
    const stage = asObj(f.stage);
    const delta = asObj(f.delta);

    // 1. Session & model metadata
    const sid = asStr(f.session_id) ?? asStr(f.sessionId);
    if (sid) sessionId = sid;
    const mdl = asStr(f.model) ?? asStr(message?.model);
    if (mdl) model = mdl;
    const frameServerQuota = extractServerFreeQuota(f, {
      source: 'stream_json',
      ...(model ? { modelId: model } : {}),
      nowMs: Date.now(),
      resetTimezone,
    });
    if (frameServerQuota) serverFreeQuota = frameServerQuota;

    // 2. Text deltas & authoritative final result
    const frameType = asStr(f.type);
    const rawSubtype = asStr(f.subtype);
    const rawStopReason = asStr(f.stop_reason) ?? asStr(f.stopReason) ?? asStr(f.reason);
    if (rawStopReason) stopReason = rawStopReason;
    else if (rawSubtype && /max[_-]?turns/i.test(rawSubtype)) stopReason = rawSubtype;
    if (
      rawSubtype === 'error_max_turns' ||
      rawStopReason === 'max_turns' ||
      rawStopReason === 'maxTurns' ||
      (frameType === 'result' && /max[_-]?turns/i.test(String(f.subtype ?? f.result ?? f.message ?? ''))) ||
      (frameType === 'error' &&
        /max(?:imum)?[_\s-]?turns?/i.test(String(f.message ?? asObj(f.error)?.message ?? f.result ?? '')))
    ) {
      maxTurnsReached = true;
    }

    // Tool frames carry raw tool payloads — never append them to visible text.
    const isToolFrame =
      frameType !== undefined &&
      /^(?:content_block_start|content_block_stop|tool_use|tool_result|tool|tool_call|function_call|function_response|input_json_delta)$/i.test(
        frameType,
      );

    if (frameType === 'result') {
      const resultText = asStr(f.result) ?? asStr(f.text) ?? asStr(f.output);
      if (resultText !== undefined && !maxTurnsReached) finalText = resultText;
    } else if (!isToolFrame) {
      if (frameType === 'content_block_delta') {
        const piece = asStr(delta?.text) ?? asStr(f.text);
        if (piece) deltaChunks.push(piece);
      } else if (frameType === 'assistant') {
        const piece =
          asStr(delta?.text) ||
          asStr(f.text) ||
          extractContentBlocksText(message?.content) ||
          extractContentBlocksText(f.content);
        if (piece) deltaChunks.push(piece);
      } else if (frameType === 'text' || frameType === 'delta') {
        const piece = asStr(delta?.text) ?? asStr(f.text);
        if (piece) deltaChunks.push(piece);
      }
    }

    // 3. Upsert usage deduplication
    const u = asObj(f.usage) ?? asObj(message?.usage) ?? asObj(stage?.usage);
    const promptDetails = asObj(u?.prompt_tokens_details);
    const completionDetails = asObj(u?.completion_tokens_details);

    const input =
      asNum(u?.input_tokens) ??
      asNum(u?.prompt_tokens) ??
      asNum(u?.inputTokens) ??
      asNum(u?.promptTokens) ??
      asNum(f.input_tokens) ??
      asNum(f.prompt_tokens);
    const output =
      asNum(u?.output_tokens) ??
      asNum(u?.completion_tokens) ??
      asNum(u?.outputTokens) ??
      asNum(u?.completionTokens) ??
      asNum(f.output_tokens) ??
      asNum(f.completion_tokens);
    const cached =
      asNum(u?.cache_read_input_tokens) ??
      asNum(u?.cached_tokens) ??
      asNum(u?.cacheReadInputTokens) ??
      asNum(u?.cachedTokens) ??
      asNum(promptDetails?.cached_tokens) ??
      asNum(f.cache_read_input_tokens) ??
      asNum(f.cached_tokens);
    const cacheWrite =
      asNum(u?.cache_creation_input_tokens) ??
      asNum(u?.cache_write_input_tokens) ??
      asNum(u?.cacheCreationInputTokens) ??
      asNum(u?.cacheWriteInputTokens) ??
      asNum(u?.cache_write_tokens) ??
      asNum(u?.cacheWrite) ??
      asNum(f.cache_creation_input_tokens) ??
      asNum(f.cache_write_input_tokens);
    const reasoning =
      asNum(u?.reasoning_tokens) ??
      asNum(u?.reasoningTokens) ??
      asNum(u?.thinking_tokens) ??
      asNum(completionDetails?.reasoning_tokens) ??
      asNum(f.reasoning_tokens);
    const creditsUsed =
      asNum(u?.credits_used) ??
      asNum(u?.creditsUsed) ??
      asNum(u?.credits) ??
      asNum(f.credits_used) ??
      asNum(f.creditsUsed) ??
      asNum(f.credits);
    const costUsd =
      asNum(u?.cost_usd) ??
      asNum(u?.costUsd) ??
      asNum(u?.total_cost_usd) ??
      asNum(u?.totalCostUsd) ??
      asNum(f.cost_usd) ??
      asNum(f.costUsd) ??
      asNum(f.total_cost_usd) ??
      asNum(f.totalCostUsd);

    const hasUsage =
      input !== undefined ||
      output !== undefined ||
      cached !== undefined ||
      cacheWrite !== undefined ||
      reasoning !== undefined ||
      creditsUsed !== undefined ||
      costUsd !== undefined;

    if (hasUsage) {
      const turn = f.turn;
      const key =
        asStr(f.request_id) ||
        asStr(f.requestId) ||
        asStr(stage?.id) ||
        asStr(message?.id) ||
        (sid && turn != null ? `${sid}:${turn}` : undefined) ||
        asStr(f.id) ||
        '__single__';

      const prev = usageByKey.get(key);
      usageByKey.set(key, {
        input: input ?? prev?.input ?? 0,
        output: output ?? prev?.output ?? 0,
        cached: cached ?? prev?.cached ?? 0,
        cacheWrite: cacheWrite ?? prev?.cacheWrite ?? 0,
        reasoning: reasoning ?? prev?.reasoning ?? 0,
        creditsUsed: creditsUsed ?? prev?.creditsUsed ?? 0,
        costUsd: costUsd ?? prev?.costUsd ?? 0,
      });
    }

    // 4. Structured error detection
    const errRaw = f.error;
    const errObj = asObj(errRaw);
    const nestedObj = asObj(errObj?.error);
    const rawCode = (f.code ?? errObj?.code ?? nestedObj?.code ?? f.status ?? errObj?.status ?? nestedObj?.status) as number | string | undefined;
    const isErrFrame =
      frameType === 'error' ||
      f.is_error === true ||
      rawCode === 14018 ||
      String(rawCode) === '14018' ||
      errObj !== undefined ||
      (frameType === 'result' && /^error/i.test(asStr(f.subtype) ?? ''));

    if (isErrFrame) {
      let rawFrameSnippet: string | undefined;
      try {
        const serialized = JSON.stringify(f);
        if (serialized && serialized !== '{}') {
          rawFrameSnippet = serialized.slice(0, 240);
        }
      } catch {
        rawFrameSnippet = undefined;
      }
      const errMsg =
        asStr(nestedObj?.message) ??
        asStr(errObj?.message) ??
        asStr(f.message) ??
        asStr(f.error_message) ??
        asStr(f.detail) ??
        asStr(errObj?.detail) ??
        asStr(f.reason) ??
        (typeof errRaw === 'string' && errRaw ? errRaw : undefined) ??
        asStr(f.result) ??
        (rawFrameSnippet ? `CLI reported an error (${rawFrameSnippet})` : 'CLI reported an error');
      structuredError = {
        kind: classifyStructuredError(rawCode, errMsg),
        ...(rawCode !== undefined ? { code: rawCode } : {}),
        message: errMsg.slice(0, 300),
      };
    }
  }

  function pushLine(line: string): boolean {
    const trimmed = line.trim();
    if (!trimmed) return false;
    lastRawLine = trimmed.slice(0, 300);
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!asObj(parsed)) return false;
      push(parsed);
      return true;
    } catch {
      return false;
    }
  }

  function getTotals(): CliUsageTotals {
    const totals: CliUsageTotals = {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      creditsUsed: 0,
      costUsd: 0,
    };
    let totalCacheWrite = 0;
    for (const entry of usageByKey.values()) {
      totals.input += entry.input;
      totals.output += entry.output;
      totals.cached += entry.cached;
      totalCacheWrite += entry.cacheWrite;
      totals.reasoning += entry.reasoning;
      totals.creditsUsed += entry.creditsUsed;
      totals.costUsd += entry.costUsd;
    }
    if (totalCacheWrite > 0) {
      totals.cacheWrite = totalCacheWrite;
    }
    return totals;
  }

  return {
    push,
    pushLine,
    getSessionId: () => sessionId,
    getModel: () => model,
    getText: () => (finalText !== undefined ? finalText : deltaChunks.join('')),
    getTotals,
    getError: () => structuredError,
    getFreeQuota: () => (freeQuota ? { ...freeQuota } : undefined),
    getServerFreeQuota: () => (serverFreeQuota ? { ...serverFreeQuota } : undefined),
    getFreeQuotaFieldEntries: () => [...fieldEntryMap.values()].map((entry) => ({ ...entry })),
    getMaxTurnsReached: () => maxTurnsReached,
    getStopReason: () => stopReason,
    getLastRawLine: () => lastRawLine,
  };
}

// ───────────────────────────── §1.3 Process-Tree Kill & Execution ─────────────────────────────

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

export type CliSubagentErrorCode =
  | 'CLI_NOT_CONFIGURED'
  | 'CREDIT_FUSE_TRIPPED'
  | 'ABORTED'
  | 'TIMEOUT'
  | 'QUOTA_EXHAUSTED'
  | 'ACCOUNT_RESTRICTED'
  | 'AUTH_ERROR'
  | 'MAX_TURNS_EXCEEDED'
  | 'APPROVAL_REQUIRED'
  | 'CLI_FAILED';

function mapCliErrorCategoryToCode(category: CliErrorCategory): CliSubagentErrorCode {
  switch (category) {
    case 'account_restricted':
      return 'ACCOUNT_RESTRICTED';
    case 'quota_exhausted':
      return 'QUOTA_EXHAUSTED';
    case 'auth_expired':
      return 'AUTH_ERROR';
    case 'max_turns':
      return 'MAX_TURNS_EXCEEDED';
    case 'permission_required':
      return 'APPROVAL_REQUIRED';
    default:
      return 'CLI_FAILED';
  }
}

export class CliSubagentError extends Error {
  readonly code: CliSubagentErrorCode;
  readonly exitCode?: number;
  readonly usage?: CliUsageTotals;
  readonly sessionId?: string;
  readonly errorCategory?: CliErrorCategory;
  readonly freeQuotaExtraction?: ServerFreeQuotaExtraction;
  readonly freeQuotaFieldEntries?: SanitizedFieldEntry[];

  constructor(
    code: CliSubagentErrorCode,
    message: string,
    options: {
      exitCode?: number;
      usage?: CliUsageTotals;
      sessionId?: string;
      errorCategory?: CliErrorCategory;
      freeQuotaExtraction?: ServerFreeQuotaExtraction;
      freeQuotaFieldEntries?: SanitizedFieldEntry[];
    } = {},
  ) {
    super(message);
    this.name = 'CliSubagentError';
    this.code = code;
    if (options.exitCode !== undefined) this.exitCode = options.exitCode;
    if (options.usage !== undefined) this.usage = options.usage;
    if (options.sessionId !== undefined) this.sessionId = options.sessionId;
    if (options.errorCategory !== undefined) this.errorCategory = options.errorCategory;
    if (options.freeQuotaExtraction !== undefined) this.freeQuotaExtraction = options.freeQuotaExtraction;
    if (options.freeQuotaFieldEntries !== undefined) this.freeQuotaFieldEntries = options.freeQuotaFieldEntries;
  }
}

// ───────────────────────────── §1.2 Context Compaction & Segmentation ─────────────────────────────

export interface FoldInboundCliPromptResult {
  text: string;
  foldedCount: number;
  savedTokensEst: number;
  changed: boolean;
}

const DELIMITED_BLOCK_RE =
  /(```[\s\S]*?```|<tool_output>[\s\S]*?<\/tool_output>|<tool_result>[\s\S]*?<\/tool_result>|<file[^>]*>[\s\S]*?<\/file>)/gi;

function hasOverlongLine(text: string, maxLineLength: number): boolean {
  if (!text) return false;
  for (const line of text.split('\n')) {
    if (line.length > maxLineLength) return true;
  }
  return false;
}

/**
 * Fold oversized embedded blocks (fenced code / tool_result tags / raw long
 * logs) inside an inbound CLI stdin prompt via `foldToolOutput`.
 */
export function foldInboundCliPrompt(
  text: string,
  opts: FoldToolOutputOptions & { compaction?: Partial<ContextCompactionConfig> } = {},
): FoldInboundCliPromptResult {
  if (typeof text !== 'string' || !text) {
    return { text: text ?? '', foldedCount: 0, savedTokensEst: 0, changed: false };
  }
  const config = normalizeCompactionConfig({
    ...(opts.compaction ?? {}),
    ...(opts.maxChars !== undefined ? { toolOutputMaxChars: opts.maxChars } : {}),
  });
  const maxChars = Math.max(256, Math.floor(opts.maxChars ?? config.toolOutputMaxChars));
  const maxLines = 80;
  const maxLineLength = 1000;
  let foldedCount = 0;
  let savedTokensEst = 0;

  const shouldFold = (value: string): boolean =>
    value.length > maxChars || value.split('\n').length > maxLines || hasOverlongLine(value, maxLineLength);

  let result = text.replace(DELIMITED_BLOCK_RE, (match) => {
    if (match.startsWith('```')) {
      const firstNl = match.indexOf('\n');
      const lastFence = match.lastIndexOf('```');
      if (firstNl === -1 || lastFence <= firstNl) return match;
      const header = match.slice(0, firstNl);
      const inner = match.slice(firstNl + 1, lastFence);
      if (!shouldFold(inner)) return match;
      const folded = foldToolOutput(inner, { maxChars, maxLines, maxLineLength });
      foldedCount += 1;
      savedTokensEst += Math.max(0, estimateTokens(inner) - estimateTokens(folded));
      return `${header}\n${folded}\n\`\`\``;
    }
    const openMatch = /^<([a-zA-Z0-9_-]+)[^>]*>/.exec(match);
    const closeIdx = match.lastIndexOf('</');
    if (!openMatch || closeIdx === -1) return match;
    const openTag = openMatch[0];
    const rest = match.slice(openTag.length, closeIdx);
    if (!shouldFold(rest)) return match;
    const folded = foldToolOutput(rest, { maxChars, maxLines, maxLineLength });
    foldedCount += 1;
    savedTokensEst += Math.max(0, estimateTokens(rest) - estimateTokens(folded));
    return `${openTag}${folded}${match.slice(closeIdx)}`;
  });

  if (shouldFold(result)) {
    const beforeTokens = estimateTokens(result);
    const folded = foldToolOutput(result, { maxChars, maxLines, maxLineLength });
    if (folded !== result) {
      foldedCount += 1;
      savedTokensEst += Math.max(0, beforeTokens - estimateTokens(folded));
      result = folded;
    }
  }

  return {
    text: result,
    foldedCount,
    savedTokensEst,
    changed: foldedCount > 0,
  };
}

export interface CliSegmentPlan {
  segmentMaxTurns: number;
  totalTurnsBudget: number;
  segments: number;
  requiresContinuation: boolean;
}

export function planCliSegments(
  requestedMaxTurns?: number,
  compaction?: Partial<ContextCompactionConfig>,
): CliSegmentPlan {
  const config = normalizeCompactionConfig(compaction ?? {});
  const segmentMaxTurns = Math.max(1, Math.floor(config.cliSegmentMaxTurns));
  const totalTurnsBudget =
    typeof requestedMaxTurns === 'number' && Number.isFinite(requestedMaxTurns) && requestedMaxTurns > 0
      ? Math.floor(requestedMaxTurns)
      : segmentMaxTurns;
  const segments = Math.max(1, Math.ceil(totalTurnsBudget / segmentMaxTurns));
  return {
    segmentMaxTurns,
    totalTurnsBudget,
    segments,
    requiresContinuation: totalTurnsBudget > segmentMaxTurns,
  };
}

export function extractSegmentSummary(
  text: string,
  opts: { maxChars?: number; maxTokens?: number } = {},
): string {
  const maxChars =
    typeof opts.maxChars === 'number' && opts.maxChars > 0
      ? Math.floor(opts.maxChars)
      : Math.floor((opts.maxTokens ?? 600) * DEFAULT_TOKEN_DIVISOR);
  const folded = foldToolOutput(text || '', { maxChars });
  const sanitized = sanitizeZeroBodyPayload(folded);
  return typeof sanitized === 'string' ? sanitized : '';
}

export function buildSegmentContinuationPrompt(
  originalPrompt: string,
  previousSummary: string,
  segmentIndex: number,
  totalSegments?: number,
): string {
  const label = totalSegments ? `${segmentIndex}/${totalSegments}` : String(segmentIndex);
  const summary = (previousSummary || '').trim() || '(no summary available)';
  return [
    `[Segment Continuation #${label} — fresh stateless CLI session]`,
    'Continue the original task using only the compacted handoff summary below.',
    '',
    '<previous_segment_summary>',
    summary,
    '</previous_segment_summary>',
    '',
    '[Original Task]',
    originalPrompt,
    '',
    buildCompactReturnDirective(),
  ].join('\n');
}

export interface CliSubagentProfileOptions {
  /** Virtual WorkBuddy source (`workbuddy-cn` | `workbuddy-intl` or aliases). */
  sourceId?: WorkbuddySourceId | string;
  /** Edition selector (`cn` | `intl` | cloudhosted | selfhosted | iOA). */
  edition?: WorkbuddyEdition | string;
  /** Explicit isolated profile directory (defaults to `<hubDir>/profiles/wb-*`). */
  profileDir?: string;
  /** Explicit isolated environment (never mutates `process.env`). */
  profileEnv?: NodeJS.ProcessEnv;
  /** Hub directory used to resolve per-source profile dirs when profileDir is omitted. */
  hubDir?: string;
  /** Optional per-source reset timezone for free-quota parsing (defaults: CN Asia/Shanghai, INTL UTC). */
  resetTimezone?: string;
  timezone?: string;
}

export interface CliSubagentTaskOptions extends CliSubagentProfileOptions {
  prompt: string;
  context?: string;
  cwd?: string;
  model?: string;
  permissionMode?: WorkbuddyPermissionMode;
  maxTurns?: number;
  resumeSessionId?: string;
  creditFuseLimit?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  binary?: ResolvedCliBinary;
  spawnImpl?: typeof cp.spawn;
  existsSync?: typeof fs.existsSync;
  killProcessTreeImpl?: typeof killProcessTree;
  /** Contract UI v3.6 §1 — context compaction config overrides. */
  compaction?: Partial<ContextCompactionConfig>;
  /** Fold oversized embedded blocks in inbound stdin prompt (default true). */
  foldInboundPrompt?: boolean;
  /** Maximum segmented CLI runs (default derived from maxTurns / cliSegmentMaxTurns). */
  maxSegments?: number;
  /** Max characters for extracted continuation summary (default ~1600). */
  segmentSummaryMaxChars?: number;
  onProgress?: (info: {
    sessionId?: string;
    totals: CliUsageTotals;
    textPreview?: string;
    freeQuota?: WorkbuddyFreeQuota;
    serverFreeQuota?: ServerFreeQuotaExtraction;
  }) => void;
}

export interface CliSubagentResult {
  text: string;
  /** Optional reasoning text when the CLI stream exposes it. */
  thinking?: string;
  sessionId?: string;
  model?: string;
  usage: CliUsageTotals;
  durationMs: number;
  exitCode: number;
  freeQuota?: WorkbuddyFreeQuota;
  serverFreeQuota?: ServerFreeQuotaExtraction;
  freeQuotaFieldEntries?: SanitizedFieldEntry[];
  /** Contract UI v3.6 §1 — compaction/segmentation observability. */
  compactionCount?: number;
  savedTokensEst?: number;
  segmentsUsed?: number;
  maxTurnsReached?: boolean;
  stopReason?: string;
}

const DEFAULT_TIMEOUT_MS = 600_000;
const MAX_STDERR_BUFFER = 4096;
const MAX_STDERR_DETAIL = 300;

function sanitizeErrorSnippet(raw: string): string {
  const cleaned = raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-[REDACTED]')
    .trim();
  return cleaned.length > MAX_STDERR_DETAIL ? `${cleaned.slice(0, MAX_STDERR_DETAIL - 3)}...` : cleaned;
}

interface RunSingleCliSegmentOptions {
  bin: ResolvedCliBinary;
  spawnFn: typeof cp.spawn;
  existsSync?: typeof fs.existsSync;
  killTree: typeof killProcessTree;
  prompt: string;
  context?: string;
  cwd?: string;
  model?: string;
  permissionMode: WorkbuddyPermissionMode;
  maxTurns: number;
  resumeSessionId?: string;
  creditFuseLimit?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  allowMaxTurnsReturn?: boolean;
  profileEnv?: NodeJS.ProcessEnv;
  resetTimezone?: string;
  onProgress?: CliSubagentTaskOptions['onProgress'];
  _retriedWithExecPath?: boolean;
}

function isEnoentError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') return true;
  const msg = (err as { message?: unknown }).message;
  return typeof msg === 'string' && /\bENOENT\b/i.test(msg);
}

function runSingleCliSegment(seg: RunSingleCliSegmentOptions): Promise<CliSubagentResult> {
  const args: string[] = [
    '-p',
    '--output-format',
    'stream-json',
    '--permission-mode',
    seg.permissionMode,
  ];
  if (seg.model) args.push('--model', seg.model);
  args.push('--max-turns', String(Math.max(1, Math.min(100, Math.floor(seg.maxTurns)))));
  if (seg.resumeSessionId) args.push('--resume', seg.resumeSessionId);

  const existsSync = seg.existsSync ?? fs.existsSync;
  const cmdBase = seg.bin.command ? path.basename(seg.bin.command).toLowerCase() : '';
  const commandIsNode = /^node(?:\.exe)?$/.test(cmdBase);
  let effectiveNodePath = seg.bin.nodePath;
  let fellBackToExecPath = false;
  if (
    effectiveNodePath &&
    isAbsoluteExecutablePath(effectiveNodePath) &&
    !safeExists(existsSync, effectiveNodePath)
  ) {
    effectiveNodePath = process.execPath;
    fellBackToExecPath = true;
  }
  const spawnCmd = effectiveNodePath
    ? effectiveNodePath
    : seg.bin.entryJs
      ? commandIsNode
        ? (seg.bin.command as string)
        : process.execPath
      : (seg.bin.command as string);
  const spawnArgs = seg.bin.entryJs ? [seg.bin.entryJs, ...args] : args;
  const execBase = path.basename(process.execPath).toLowerCase();
  const isElectronRuntime =
    Boolean(process.versions?.electron) || !/^node(?:\.exe)?$/.test(execBase);
  const needsElectronNodeEnv =
    fellBackToExecPath ||
    (!effectiveNodePath &&
      Boolean(seg.bin.entryJs) &&
      isElectronRuntime &&
      seg.bin.spawnEnv?.ELECTRON_RUN_AS_NODE !== '1');
  const spawnEnv =
    seg.profileEnv || seg.bin.spawnEnv || needsElectronNodeEnv
      ? {
          ...(seg.profileEnv ?? process.env),
          ...(needsElectronNodeEnv ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
          ...(seg.bin.spawnEnv ?? {}),
          ...(fellBackToExecPath ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        }
      : undefined;
  const spawnFn = seg.spawnFn;
  const killTree = seg.killTree;
  const startedAt = Date.now();

  const canRetryWithExecPath =
    !seg._retriedWithExecPath &&
    Boolean(seg.bin.entryJs) &&
    spawnCmd !== process.execPath;

  const retryWithExecPath = (): Promise<CliSubagentResult> =>
    runSingleCliSegment({
      ...seg,
      bin: {
        ...seg.bin,
        nodePath: process.execPath,
        spawnEnv: {
          ...(seg.bin.spawnEnv ?? {}),
          ELECTRON_RUN_AS_NODE: '1',
        },
      },
      _retriedWithExecPath: true,
    });

  let safeCwd: string | undefined = seg.cwd;
  if (safeCwd) {
    try {
      const st = fs.statSync(safeCwd);
      if (!st.isDirectory()) safeCwd = path.dirname(safeCwd);
    } catch {
      safeCwd = undefined;
    }
  }
  let child: cp.ChildProcess;
  try {
    child = spawnFn(spawnCmd, spawnArgs, {
      ...(safeCwd ? { cwd: safeCwd } : {}),
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(spawnEnv ? { env: spawnEnv } : {}),
    });
  } catch (err) {
    if (canRetryWithExecPath && isEnoentError(err)) {
      return retryWithExecPath();
    }
    throw err;
  }

  const acc = createStreamJsonAccumulator(
    seg.resetTimezone ? { resetTimezone: seg.resetTimezone } : undefined,
  );
  let stdoutBuf = '';
  let stderrBuf = '';
  let settled = false;

  return new Promise<CliSubagentResult>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (seg.signal) {
        seg.signal.removeEventListener('abort', onAbort);
      }
    };

    const fail = (error: CliSubagentError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const succeed = (result: CliSubagentResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const checkCreditFuse = (): boolean => {
      const limit = seg.creditFuseLimit;
      if (!limit || limit <= 0) return false;
      const totals = acc.getTotals();
      if (totals.creditsUsed >= limit) {
        void killTree(child.pid);
        fail(
          new CliSubagentError(
            'CREDIT_FUSE_TRIPPED',
            `Credit fuse tripped: used ${totals.creditsUsed} credits (limit ${limit}).`,
            { usage: totals, sessionId: acc.getSessionId() },
          ),
        );
        return true;
      }
      return false;
    };

    const processLine = (line: string): void => {
      if (settled) return;
      const parsed = acc.pushLine(line);
      if (!parsed) return;
      const totals = acc.getTotals();
      const sessionId = acc.getSessionId();
      const freeQuota = acc.getFreeQuota();
      const serverFreeQuota = acc.getServerFreeQuota();
      const fullText = acc.getText();
      let textPreview: string | undefined;
      if (fullText) {
        const preview = sanitizeZeroBodyPayload(
          foldToolOutput(stripAnsi(fullText), { maxChars: 300 }).replace(/\s+/g, ' ').trim(),
        );
        if (typeof preview === 'string' && preview) textPreview = preview.slice(-160);
      }
      try {
        seg.onProgress?.({
          ...(sessionId ? { sessionId } : {}),
          totals,
          ...(freeQuota ? { freeQuota } : {}),
          ...(serverFreeQuota ? { serverFreeQuota } : {}),
          ...(textPreview ? { textPreview } : {}),
        });
      } catch {
        /* ignore progress listener errors */
      }
      checkCreditFuse();
    };

    const onAbort = (): void => {
      void killTree(child.pid);
      fail(
        new CliSubagentError('ABORTED', 'CLI subagent task aborted.', {
          usage: acc.getTotals(),
          sessionId: acc.getSessionId(),
        }),
      );
    };

    if (seg.signal) {
      seg.signal.addEventListener('abort', onAbort, { once: true });
    }

    const timeoutMs = seg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => {
        void killTree(child.pid);
        fail(
          new CliSubagentError('TIMEOUT', `CLI subagent task timed out after ${timeoutMs}ms.`, {
            usage: acc.getTotals(),
            sessionId: acc.getSessionId(),
          }),
        );
      }, timeoutMs);
      timer.unref?.();
    }

    if (child.stdout) {
      const MAX_STDOUT_LINE_BUFFER = 4 * 1024 * 1024;
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (settled) return;
        stdoutBuf += chunk;
        let start = 0;
        let idx = stdoutBuf.indexOf('\n', start);
        while (idx !== -1) {
          const line = stdoutBuf.slice(start, idx);
          start = idx + 1;
          processLine(line);
          if (settled) return;
          idx = stdoutBuf.indexOf('\n', start);
        }
        if (start > 0) stdoutBuf = stdoutBuf.slice(start);
        if (stdoutBuf.length > MAX_STDOUT_LINE_BUFFER) {
          stdoutBuf = stdoutBuf.slice(-MAX_STDOUT_LINE_BUFFER);
        }
      });
    }

    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        if (stderrBuf.length < MAX_STDERR_BUFFER) {
          stderrBuf += chunk.slice(0, MAX_STDERR_BUFFER - stderrBuf.length);
        }
      });
    }

    child.on('error', (err: Error) => {
      if (canRetryWithExecPath && isEnoentError(err)) {
        if (settled) return;
        settled = true;
        cleanup();
        retryWithExecPath().then(resolve, reject);
        return;
      }
      fail(
        new CliSubagentError('CLI_FAILED', sanitizeErrorSnippet(err.message || 'Failed to spawn CLI process.'), {
          usage: acc.getTotals(),
          sessionId: acc.getSessionId(),
        }),
      );
    });

    child.on('close', (code: number | null) => {
      if (settled) return;
      if (stdoutBuf.trim()) {
        processLine(stdoutBuf);
        stdoutBuf = '';
      }
      if (settled) return;

      const exitCode = code ?? 1;
      const usage = acc.getTotals();
      const sessionId = acc.getSessionId();
      const model = acc.getModel() ?? seg.model;
      const structuredErr = acc.getError();
      const maxTurnsReached = acc.getMaxTurnsReached();
      const stopReason = acc.getStopReason();

      // Segmented continuation: hand off via summary to a fresh stateless CLI
      // session instead of failing on the per-segment `--max-turns` cap.
      if (maxTurnsReached && seg.allowMaxTurnsReturn && (!structuredErr || structuredErr.kind === 'cli_error')) {
        const freeQuota = acc.getFreeQuota();
        const serverFreeQuota = acc.getServerFreeQuota();
        const fieldEntries = acc.getFreeQuotaFieldEntries();
        succeed({
          text: acc.getText() || structuredErr?.message || '',
          ...(sessionId ? { sessionId } : {}),
          ...(model ? { model } : {}),
          usage,
          durationMs: Math.max(0, Date.now() - startedAt),
          exitCode,
          ...(freeQuota ? { freeQuota } : {}),
          ...(serverFreeQuota ? { serverFreeQuota } : {}),
          ...(fieldEntries.length > 0 ? { freeQuotaFieldEntries: fieldEntries } : {}),
          maxTurnsReached: true,
          ...(stopReason ? { stopReason } : {}),
        });
        return;
      }

      const treatAsMaxTurns = maxTurnsReached && (!structuredErr || structuredErr.kind === 'cli_error');

      if (structuredErr) {
        const baseCategory = classifyCliError(exitCode, stderrBuf, structuredErr);
        const errorCategory: CliErrorCategory = treatAsMaxTurns ? 'max_turns' : baseCategory;
        const errCode: CliSubagentErrorCode =
          structuredErr.kind === 'quota_exhausted'
            ? 'QUOTA_EXHAUSTED'
            : structuredErr.kind === 'auth'
              ? 'AUTH_ERROR'
              : structuredErr.kind === 'rate_limit'
                ? 'CLI_FAILED'
                : mapCliErrorCategoryToCode(errorCategory);
        let message = sanitizeErrorSnippet(structuredErr.message);
        if (!message || message === 'CLI reported an error') {
          message = sanitizeErrorSnippet(stderrBuf);
          if (!message) {
            const rawTail = sanitizeErrorSnippet(acc.getLastRawLine?.() ?? '');
            if (rawTail) {
              message = `CLI reported an error (${rawTail})`;
            }
          }
          if (!message) {
            message =
              errorCategory === 'quota_exhausted'
                ? 'WorkBuddy quota/credits exhausted'
                : errorCategory === 'model_rate_limited'
                  ? 'WorkBuddy rate limited (429)'
                  : errorCategory === 'auth_expired'
                    ? 'WorkBuddy auth expired'
                    : errorCategory === 'account_restricted'
                      ? 'WorkBuddy account restricted'
                      : errorCategory === 'network_error'
                        ? 'WorkBuddy CLI network error'
                        : sanitizeErrorSnippet(structuredErr.message);
          }
        }
        if (exitCode !== null && exitCode !== 0 && !/exit(?:ed|Code|=|\s+code)/i.test(message)) {
          message = `${message} (exit=${exitCode})`;
        }
        if (treatAsMaxTurns && !/max\s*[_-]?turns?/i.test(message)) {
          message = message ? `Max turns exceeded: ${message}` : 'Max turns exceeded.';
        }
        const errorExtraction = extractServerFreeQuotaFromText(structuredErr.message, {
          source: 'error_text',
          nowMs: Date.now(),
          ...(model ? { modelId: model } : {}),
          ...(seg.resetTimezone ? { resetTimezone: seg.resetTimezone } : {}),
        });
        const fieldEntries = acc.getFreeQuotaFieldEntries();
        fail(
          new CliSubagentError(errCode, message, {
            exitCode,
            usage,
            sessionId,
            errorCategory,
            ...(errorExtraction ? { freeQuotaExtraction: errorExtraction } : {}),
            ...(fieldEntries.length > 0 ? { freeQuotaFieldEntries: fieldEntries } : {}),
          }),
        );
        return;
      }

      if (exitCode !== 0) {
        const detail = sanitizeErrorSnippet(stderrBuf);
        const errorCategory: CliErrorCategory = treatAsMaxTurns
          ? 'max_turns'
          : classifyCliError(exitCode, stderrBuf);
        const errCode = mapCliErrorCategoryToCode(errorCategory);
        let message = detail ? `CLI exited with code ${exitCode}: ${detail}` : `CLI exited with code ${exitCode}.`;
        if (treatAsMaxTurns && !/max\s*[_-]?turns?/i.test(message)) {
          message = `Max turns exceeded (${message})`;
        }
        const errorExtraction = extractServerFreeQuotaFromText(stderrBuf, {
          source: 'error_text',
          nowMs: Date.now(),
          ...(model ? { modelId: model } : {}),
          ...(seg.resetTimezone ? { resetTimezone: seg.resetTimezone } : {}),
        });
        const fieldEntries = acc.getFreeQuotaFieldEntries();
        fail(
          new CliSubagentError(
            errCode,
            message,
            {
              exitCode,
              usage,
              sessionId,
              errorCategory,
              ...(errorExtraction ? { freeQuotaExtraction: errorExtraction } : {}),
              ...(fieldEntries.length > 0 ? { freeQuotaFieldEntries: fieldEntries } : {}),
            },
          ),
        );
        return;
      }

      if (maxTurnsReached) {
        const fieldEntries = acc.getFreeQuotaFieldEntries();
        fail(
          new CliSubagentError('MAX_TURNS_EXCEEDED', 'Max turns exceeded.', {
            exitCode,
            usage,
            sessionId,
            errorCategory: 'max_turns',
            ...(fieldEntries.length > 0 ? { freeQuotaFieldEntries: fieldEntries } : {}),
          }),
        );
        return;
      }

      const freeQuota = acc.getFreeQuota();
      const serverFreeQuota = acc.getServerFreeQuota();
      const fieldEntries = acc.getFreeQuotaFieldEntries();
      succeed({
        text: acc.getText(),
        ...(sessionId ? { sessionId } : {}),
        ...(model ? { model } : {}),
        usage,
        durationMs: Math.max(0, Date.now() - startedAt),
        exitCode,
        ...(freeQuota ? { freeQuota } : {}),
        ...(serverFreeQuota ? { serverFreeQuota } : {}),
        ...(fieldEntries.length > 0 ? { freeQuotaFieldEntries: fieldEntries } : {}),
        ...(maxTurnsReached ? { maxTurnsReached: true } : {}),
        ...(stopReason ? { stopReason } : {}),
      });
    });

    // Deliver full prompt via stdin (never leaks large prompts on argv)
    const fullPrompt = seg.context ? `${seg.context}\n\n${seg.prompt}` : seg.prompt;
    if (child.stdin) {
      child.stdin.on('error', () => {
        /* ignore EPIPE if child exits before consuming stdin */
      });
      child.stdin.write(fullPrompt, 'utf8');
      child.stdin.end();
    }
  });
}

/**
 * Execute a headless WorkBuddy (`codebuddy`) CLI task with NDJSON streaming,
 * stdin prompt delivery, credit fuse enforcement, abort/timeout handling,
 * inbound prompt folding, per-segment `--max-turns` capping and segmented
 * stateless continuation via compacted summaries.
 */
export async function runCliSubagentTask(options: CliSubagentTaskOptions): Promise<CliSubagentResult> {
  const profileContext = resolveCliProfileContext(options);
  const requestedModel = typeof options.model === 'string' ? options.model.trim() : '';
  const cliModelId = requestedModel
    ? resolveWorkbuddyCliModelId(requestedModel, profileContext.sourceId ?? profileContext.edition)
    : undefined;
  const bin = options.binary ?? resolveCodebuddyBinary();
  if (!bin.available || (!bin.entryJs && !bin.command)) {
    throw new CliSubagentError('CLI_NOT_CONFIGURED', 'CodeBuddy CLI binary is not configured or not found.');
  }

  if (options.signal?.aborted) {
    throw new CliSubagentError('ABORTED', 'CLI subagent task aborted before start.');
  }

  const config = normalizeCompactionConfig(options.compaction ?? {});
  const plan = planCliSegments(options.maxTurns, config);
  const requestedSegments =
    typeof options.maxSegments === 'number' && Number.isFinite(options.maxSegments) && options.maxSegments >= 1
      ? Math.floor(options.maxSegments)
      : plan.segments;
  const maxSegments = Math.max(1, Math.min(100, requestedSegments));
  const spawnFn = options.spawnImpl ?? cp.spawn;
  const killTree = options.killProcessTreeImpl ?? killProcessTree;
  const permissionMode = options.permissionMode ?? 'acceptEdits';

  let compactionCount = 0;
  let savedTokensEst = 0;

  // Fold oversized embedded blocks in inbound stdin prompt via foldToolOutput.
  const foldEnabled = options.foldInboundPrompt !== false;
  let foldedPrompt = options.prompt;
  let foldedContext = options.context;
  if (foldEnabled) {
    if (foldedContext) {
      const folded = foldInboundCliPrompt(foldedContext, { compaction: config });
      if (folded.foldedCount > 0) {
        foldedContext = folded.text;
        compactionCount += folded.foldedCount;
        savedTokensEst += folded.savedTokensEst;
      }
    }
    if (foldedPrompt) {
      const folded = foldInboundCliPrompt(foldedPrompt, { compaction: config });
      if (folded.foldedCount > 0) {
        foldedPrompt = folded.text;
        compactionCount += folded.foldedCount;
        savedTokensEst += folded.savedTokensEst;
      }
    }
  }
  const originalTaskForContinuation = foldedContext ? `${foldedContext}\n\n${foldedPrompt}` : foldedPrompt;

  const totals: CliUsageTotals = {
    input: 0,
    output: 0,
    cached: 0,
    reasoning: 0,
    creditsUsed: 0,
    costUsd: 0,
  };
  let totalCacheWrite = 0;
  const fieldEntriesByPath = new Map<string, SanitizedFieldEntry>();
  let lastFreeQuota: WorkbuddyFreeQuota | undefined;
  let lastServerFreeQuota: ServerFreeQuotaExtraction | undefined;
  let lastSessionId: string | undefined;
  let lastModel: string | undefined;
  let lastExitCode = 0;
  let totalDurationMs = 0;
  let lastText = '';
  let lastMaxTurnsReached = false;
  let lastStopReason: string | undefined;
  let segmentsUsed = 0;
  let previousSummary = '';

  for (let segmentIndex = 1; segmentIndex <= maxSegments; segmentIndex += 1) {
    if (options.signal?.aborted) {
      throw new CliSubagentError('ABORTED', 'CLI subagent task aborted.');
    }
    const canContinue = segmentIndex < maxSegments;
    const turnsUsedBefore = (segmentIndex - 1) * plan.segmentMaxTurns;
    const remainingBudget = Math.max(1, plan.totalTurnsBudget - turnsUsedBefore);
    const segmentMaxTurns = Math.min(plan.segmentMaxTurns, remainingBudget);
    const isContinuation = segmentIndex > 1;

    let remainingFuse = options.creditFuseLimit;
    if (remainingFuse && remainingFuse > 0) {
      remainingFuse = Math.max(0, remainingFuse - totals.creditsUsed);
      if (remainingFuse <= 0) {
        const usage: CliUsageTotals = {
          ...totals,
          ...(totalCacheWrite > 0 ? { cacheWrite: totalCacheWrite } : {}),
        };
        throw new CliSubagentError(
          'CREDIT_FUSE_TRIPPED',
          `Credit fuse tripped: used ${totals.creditsUsed} credits (limit ${options.creditFuseLimit}).`,
          { usage, sessionId: lastSessionId },
        );
      }
    }

    const continuationPrompt = isContinuation
      ? buildSegmentContinuationPrompt(
          originalTaskForContinuation,
          previousSummary,
          segmentIndex,
          maxSegments,
        )
      : undefined;

    const segmentResult = await runSingleCliSegment({
      bin,
      spawnFn,
      ...(options.existsSync ? { existsSync: options.existsSync } : {}),
      killTree,
      prompt: continuationPrompt ?? foldedPrompt,
      ...(continuationPrompt ? {} : foldedContext ? { context: foldedContext } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(cliModelId ? { model: cliModelId } : {}),
      permissionMode,
      maxTurns: segmentMaxTurns,
      ...(isContinuation ? {} : options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {}),
      ...(remainingFuse ? { creditFuseLimit: remainingFuse } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      allowMaxTurnsReturn: canContinue,
      ...(profileContext.spawnEnv ? { profileEnv: profileContext.spawnEnv } : {}),
      resetTimezone: profileContext.resetTimezone,
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    });

    segmentsUsed = segmentIndex;
    totalDurationMs += segmentResult.durationMs;
    lastExitCode = segmentResult.exitCode;
    lastText = segmentResult.text;
    if (segmentResult.sessionId) lastSessionId = segmentResult.sessionId;
    if (segmentResult.model) lastModel = segmentResult.model;
    if (segmentResult.freeQuota) lastFreeQuota = segmentResult.freeQuota;
    if (segmentResult.serverFreeQuota) lastServerFreeQuota = segmentResult.serverFreeQuota;
    lastMaxTurnsReached = Boolean(segmentResult.maxTurnsReached);
    lastStopReason = segmentResult.stopReason;

    totals.input += segmentResult.usage.input;
    totals.output += segmentResult.usage.output;
    totals.cached += segmentResult.usage.cached;
    totals.reasoning += segmentResult.usage.reasoning;
    totals.creditsUsed += segmentResult.usage.creditsUsed;
    totals.costUsd += segmentResult.usage.costUsd;
    totalCacheWrite += segmentResult.usage.cacheWrite ?? 0;
    for (const entry of segmentResult.freeQuotaFieldEntries ?? []) {
      if (fieldEntriesByPath.size >= 400 && !fieldEntriesByPath.has(entry.path)) continue;
      fieldEntriesByPath.set(entry.path, entry);
    }

    if (lastMaxTurnsReached && canContinue) {
      const summary = extractSegmentSummary(segmentResult.text, {
        maxChars: options.segmentSummaryMaxChars ?? 1600,
      });
      compactionCount += 1;
      savedTokensEst += Math.max(0, estimateTokens(segmentResult.text) - estimateTokens(summary));
      previousSummary = summary;
      continue;
    }
    break;
  }

  const usage: CliUsageTotals = {
    ...totals,
    ...(totalCacheWrite > 0 ? { cacheWrite: totalCacheWrite } : {}),
  };
  const fieldEntries = [...fieldEntriesByPath.values()];
  const resultModel = requestedModel || lastModel;
  return {
    text: lastText,
    ...(lastSessionId ? { sessionId: lastSessionId } : {}),
    ...(resultModel ? { model: resultModel } : {}),
    usage,
    durationMs: totalDurationMs,
    exitCode: lastExitCode,
    ...(lastFreeQuota ? { freeQuota: lastFreeQuota } : {}),
    ...(lastServerFreeQuota ? { serverFreeQuota: lastServerFreeQuota } : {}),
    ...(fieldEntries.length > 0 ? { freeQuotaFieldEntries: fieldEntries } : {}),
    compactionCount,
    savedTokensEst,
    segmentsUsed,
    ...(lastMaxTurnsReached ? { maxTurnsReached: true } : {}),
    ...(lastStopReason ? { stopReason: lastStopReason } : {}),
  };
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

function resolveCliProfileContext(options: CliSubagentProfileOptions): ResolvedCliProfileContext {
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

export type WorkbuddySilentLoginCancelSelector =
  | WorkbuddySourceId
  | string
  | {
      sourceId?: WorkbuddySourceId | string | null;
      providerId?: WorkbuddySourceId | string | null;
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
  const cancel = activeSilentLogins.get(canonical);
  activeSilentLogins.delete(canonical);
  cancelEntry(cancel);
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

  // Dedupe against an in-flight login for the same slot. This precheck runs
  // first, before any binary resolution/fallback (S2 §1).
  const activeSlotCancel =
    isolatedProfile && resolvedSourceId
      ? activeSilentLogins.get(resolvedSourceId)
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
    if (isolatedProfile && resolvedSourceId) {
      if (activeSilentLogins.get(resolvedSourceId) === cancel) {
        activeSilentLogins.delete(resolvedSourceId);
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

  if (isolatedProfile && resolvedSourceId) {
    activeSilentLogins.set(resolvedSourceId, cancel);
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
