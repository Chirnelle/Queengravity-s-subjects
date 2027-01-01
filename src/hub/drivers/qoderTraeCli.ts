/**
 * REQ-025 — Real non-interactive CLI subagent driver for Qoder (`qodercli`)
 * and Trae (`trae-cli exec`), with per-account isolated auth/config dirs.
 *
 * Pure Node stdlib only; no external gateway dependency.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseProviderId, type ProviderRegion } from '../providers/types';
import { TRAE_REGION_PROFILES } from '../providers/trae';
import { QODER_REGION_PROFILES } from '../providers/qoder';
import type { WorkbuddyPermissionMode } from '../types';

export interface QoderTraeTokenUsage {
  input: number;
  output: number;
  total?: number;
}

export type QoderTraeFamily = 'qoder' | 'trae';

export interface QoderTraeCliBinary {
  family: QoderTraeFamily;
  command: string;
  argsPrefix: string[];
  available: boolean;
  source: 'override' | 'known_path' | 'path' | 'missing';
  /**
   * Region-aware Qoder lookups only: whether the resolved binary belongs to
   * the requested provider region (`qoder-cn` → `~/.qoder-cn`, `qoder-global`
   * → `~/.qoder`). `false` means a cross-region / PATH fallback was used.
   */
  regionMatched?: boolean;
}

export interface QoderTraeCliTaskOptions {
  providerId: string;
  prompt: string;
  model?: string;
  cwd?: string;
  sessionId?: string;
  mode: 'offload' | 'delegate';
  permissionMode?: WorkbuddyPermissionMode;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Isolated Qoder `--config-dir` when a managed account profile has synced auth. */
  configDir?: string;
  /** Isolated Trae `TRAE_HOME` when a managed account profile has synced auth. */
  traeHome?: string;
  /** Explicit binary override (mainly for tests or custom installs). */
  binaryOverride?: string;
  env?: NodeJS.ProcessEnv;
  /** Optional progress callback invoked on stdout/stderr data chunks (resets stall watchdog). */
  onProgress?: (info?: { bytes?: number; stream?: 'stdout' | 'stderr' }) => void;
}

export interface QoderTraeCliResult {
  text: string;
  /** Optional reasoning text when the CLI stream exposes it. */
  thinking?: string;
  sessionId?: string;
  model?: string;
  tokens: QoderTraeTokenUsage;
  latencyMs: number;
  family: QoderTraeFamily;
  exitCode: number;
}

export type QoderTraeCliErrorCode =
  | 'CLI_NOT_FOUND'
  | 'AUTH_REQUIRED'
  | 'QUOTA_EXHAUSTED'
  | 'RATE_LIMITED'
  | 'CLI_TIMEOUT'
  | 'NETWORK_TIMEOUT'
  | 'CLI_ABORTED'
  | 'CLI_FAILED';

export class QoderTraeCliError extends Error {
  readonly code: QoderTraeCliErrorCode;
  readonly exitCode: number | null;
  readonly retryable: boolean;

  constructor(
    code: QoderTraeCliErrorCode,
    message: string,
    opts: { exitCode?: number | null; retryable?: boolean } = {},
  ) {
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

export function isQoderProviderId(id: string | null | undefined): boolean {
  if (!id) return false;
  const n = id.trim().toLowerCase();
  return n === 'qoder' || n === 'qoder-cn' || n === 'qoder-global' || n === 'qoder-intl';
}

export function isTraeProviderId(id: string | null | undefined): boolean {
  if (!id) return false;
  const n = id.trim().toLowerCase();
  return n === 'trae' || n === 'trae-cn' || n === 'trae-global' || n === 'trae-intl';
}

export function isQoderTraeProviderId(id: string | null | undefined): boolean {
  return isQoderProviderId(id) || isTraeProviderId(id);
}

export function qoderTraeFamilyOf(id: string | null | undefined): QoderTraeFamily | null {
  if (isQoderProviderId(id)) return 'qoder';
  if (isTraeProviderId(id)) return 'trae';
  return null;
}

export interface QoderTraeAccountProfileEnvSource {
  resolveAccountCliEnv?: (providerId: string, accountKey?: string) => {
    configDir?: string;
    traeHome?: string;
    hasProfileAuth?: boolean;
    accountKey?: string;
  };
}

/**
 * Build a CLI probe environment from the same managed-account profile resolution
 * used by task execution (`resolveAccountCliEnv`), so `traex models --json` sees
 * the isolated logged-in `TRAE_HOME` (and qoder sees its `QODER_CONFIG_DIR`).
 */
export function buildQoderTraeCliProbeEnv(
  family: QoderTraeFamily,
  providerId: string | null | undefined,
  accounts: QoderTraeAccountProfileEnvSource | null | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const home = env.USERPROFILE || env.HOME || os.homedir();
  try {
    const normalized = parseProviderId(providerId) ?? `${family}-cn`;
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
      env.QODER_CONFIG_DIR = path.join(home, normalized === 'qoder-cn' ? '.qoder-cn' : '.qoder');
    }
    if (family === 'trae' && !env.TRAE_HOME) {
      const defaultTraeHome = path.join(home, normalized === 'trae-cn' ? '.trae-cn' : '.trae');
      env.TRAE_HOME = defaultTraeHome;
      if (!env.TRAECLI_HOME) env.TRAECLI_HOME = defaultTraeHome;
    }
  } catch {
    /* fall back to the base environment */
  }
  return env;
}

function findOnPath(names: string[], env: NodeJS.ProcessEnv): string | null {
  const pathEnv = env.PATH || env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? (env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];
  // Prefer earlier binary names across all PATH directories (e.g. `qodercli`
  // must win over the `qoder` launcher/dispatcher even if `~/.qoder/entry` is
  // earlier in PATH).
  for (const name of names) {
    const hasExt = Boolean(path.extname(name));
    const candidates = hasExt ? [name] : exts.map((ext) => `${name}${ext.toLowerCase()}`);
    for (const dir of dirs) {
      for (const cand of candidates) {
        const full = path.join(dir, cand);
        try {
          if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
        } catch {
          /* continue */
        }
      }
    }
  }
  return null;
}

function compareQoderVersionDesc(a: string, b: string): number {
  const parse = (v: string): { core: number[]; pre: string } => {
    const [corePart, ...preParts] = v.split('-');
    const core = corePart.split('.').map((part) => Number.parseInt(part, 10) || 0);
    return { core, pre: preParts.join('-') };
  };
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.core.length, pb.core.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre, 'en', { numeric: true });
}

function findQoderBinaryInInstallDir(installDir: string, exeName: string): string | null {
  try {
    const direct = path.join(installDir, exeName);
    if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct;
  } catch {
    /* continue to versioned scan */
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(installDir);
  } catch {
    return null;
  }
  const prefix = 'qodercli-';
  const versioned: Array<{ version: string; full: string }> = [];
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    let version = entry.slice(prefix.length);
    if (process.platform === 'win32') {
      if (!/\.exe$/i.test(version)) continue;
      version = version.slice(0, -4);
    }
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) continue;
    const full = path.join(installDir, entry);
    try {
      if (fs.statSync(full).isFile()) versioned.push({ version, full });
    } catch {
      /* skip unreadable entries */
    }
  }
  if (versioned.length === 0) return null;
  versioned.sort((a, b) => compareQoderVersionDesc(a.version, b.version));
  return versioned[0]!.full;
}

function inferQoderRegionFromBinaryPath(binaryPath: string, home: string): ProviderRegion | null {
  let resolved = path.resolve(binaryPath);
  try {
    resolved = fs.realpathSync(binaryPath);
  } catch {
    /* keep lexical path */
  }
  const resolvedHome = path.resolve(home);
  const isInside = (base: string): boolean =>
    resolved === base || resolved.startsWith(`${base}${path.sep}`);
  if (isInside(path.join(resolvedHome, '.qoder-cn'))) return 'cn';
  if (isInside(path.join(resolvedHome, '.qoder'))) return 'global';
  return null;
}

export function resolveQoderTraeCliBinary(
  family: QoderTraeFamily,
  env: NodeJS.ProcessEnv = process.env,
  override?: string,
  providerId?: string,
): QoderTraeCliBinary {
  if (override && override.trim()) {
    const cmd = override.trim();
    const exists = fs.existsSync(cmd);
    return { family, command: cmd, argsPrefix: [], available: exists, source: exists ? 'override' : 'missing' };
  }
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');

  // Region-aware Qoder lookup: CN must prefer the CN CLI install so it never
  // silently launches the international `~/.qoder` binary against `api.qoder.sh`.
  const canonicalProvider = providerId !== undefined ? parseProviderId(providerId) : null;
  const qoderRegion: ProviderRegion | null =
    family === 'qoder'
      ? canonicalProvider === 'qoder-cn'
        ? 'cn'
        : canonicalProvider === 'qoder-global'
          ? 'global'
          : null
      : null;
  const traeRegion: ProviderRegion | null =
    family === 'trae'
      ? canonicalProvider === 'trae-cn'
        ? 'cn'
        : canonicalProvider === 'trae-global'
          ? 'global'
          : null
      : null;
  const traeExeNames =
    process.platform === 'win32'
      ? ['traex.exe', 'trae-cli.cmd', 'traecli.exe']
      : ['traex', 'trae-cli', 'traecli'];
  const qoderExeName = process.platform === 'win32' ? 'qodercli.exe' : 'qodercli';
  const qoderGlobalInstallDir = path.join(home, '.qoder', 'bin', 'qodercli');
  const qoderCnInstallDir = path.join(home, '.qoder-cn', 'bin', 'qodercli');

  const knownPaths: Array<{ path?: string; qoderInstallDir?: string; region?: ProviderRegion }> =
    family === 'qoder'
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
          const cnBinDir = path.join(home, '.trae-cn', 'bin');
          const globalBinDir = path.join(home, '.trae', 'bin');
          const regionDirs = traeRegion === 'cn' ? [cnBinDir, globalBinDir] : [globalBinDir, cnBinDir];
          const traeCandidates: Array<{ path?: string; qoderInstallDir?: string; region?: ProviderRegion }> = [];
          for (const dir of regionDirs) {
            for (const name of traeExeNames) traeCandidates.push({ path: path.join(dir, name) });
          }
          if (process.platform !== 'win32') {
            for (const name of traeExeNames) {
              traeCandidates.push({ path: path.join(home, '.local', 'bin', name) });
            }
          }
          const traeCliBinDir = path.join(localAppData, 'Programs', 'TraeCLI', 'bin');
          for (const name of traeExeNames) traeCandidates.push({ path: path.join(traeCliBinDir, name) });
          return traeCandidates;
        })();

  for (const candidate of knownPaths) {
    let resolvedPath: string | null = null;
    if (candidate.qoderInstallDir) {
      resolvedPath = findQoderBinaryInInstallDir(candidate.qoderInstallDir, qoderExeName);
    } else if (candidate.path) {
      try {
        if (fs.existsSync(candidate.path) && fs.statSync(candidate.path).isFile()) {
          resolvedPath = candidate.path;
        }
      } catch {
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

  const onPath = findOnPath(
    family === 'qoder' ? ['qodercli', 'qoder'] : ['traex', 'trae-cli', 'traecli'],
    env,
  );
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

function mapQoderPermissionMode(mode?: WorkbuddyPermissionMode): string {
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

export function buildQoderCliArgs(opts: QoderTraeCliTaskOptions): string[] {
  const args: string[] = ['-p', '-o', 'json'];
  if (opts.cwd) args.push('-w', opts.cwd);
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

export function buildTraeCliArgs(opts: QoderTraeCliTaskOptions): string[] {
  const args: string[] = ['exec'];
  if (opts.sessionId && opts.sessionId.trim()) {
    args.push('resume', opts.sessionId.trim());
  }
  if (opts.cwd) args.push('-C', opts.cwd);
  args.push('--skip-git-repo-check');
  if (opts.model && opts.model.trim() && opts.model !== 'trae-default') {
    args.push('-m', opts.model.trim());
  }
  // Verified `traex exec --help`: sandbox `-s` and `--permission-mode` are
  // mutually exclusive. Native permission modes bypass_permissions/auto are
  // passed directly; all other modes fall back to the sandbox flag only.
  if (opts.permissionMode === 'bypassPermissions') {
    args.push('--permission-mode', 'bypass_permissions');
  } else if (opts.permissionMode === 'auto') {
    args.push('--permission-mode', 'auto');
  } else {
    args.push('-s', opts.mode === 'offload' ? 'read-only' : 'workspace-write');
  }
  args.push('-');
  return args;
}

export function parseQoderTraeOutput(
  rawStdout: string,
  fallbackModel?: string,
): { text: string; sessionId?: string; model?: string; tokens: QoderTraeTokenUsage } {
  const trimmed = (rawStdout || '').trim();
  const emptyTokens: QoderTraeTokenUsage = { input: 0, output: 0, total: 0 };
  if (!trimmed) return { text: '', model: fallbackModel, tokens: emptyTokens };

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
      const parsed = JSON.parse(cand) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const text =
          typeof parsed.result === 'string'
            ? parsed.result
            : typeof parsed.text === 'string'
              ? parsed.text
              : typeof parsed.content === 'string'
                ? parsed.content
                : typeof parsed.message === 'string'
                  ? parsed.message
                  : '';
        const sessionId =
          typeof parsed.session_id === 'string'
            ? parsed.session_id
            : typeof parsed.sessionId === 'string'
              ? parsed.sessionId
              : undefined;
        const model =
          typeof parsed.model === 'string' && parsed.model.trim()
            ? parsed.model.trim()
            : fallbackModel;
        const usage = (parsed.usage && typeof parsed.usage === 'object'
          ? parsed.usage
          : null) as Record<string, unknown> | null;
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
    } catch {
      /* fall through to plain text */
    }
  }
  return { text: trimmed, model: fallbackModel, tokens: emptyTokens };
}

const NETWORK_TIMEOUT_ERROR_RE =
  /TimeoutError|Request\s+timed\s+out|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|An\s+unexpected\s+critical\s+error\s+occurred\s*:\s*undefined/i;

function cleanQoderTraeCliErrorText(raw: string): string {
  return raw
    // qodercli prints `... occurred:undefined` when the underlying network
    // failure carries no message; strip the meaningless suffix and hint at cause.
    .replace(/:\s*undefined\b/gi, '')
    .replace(
      /An\s+unexpected\s+critical\s+error\s+occurred/gi,
      'An unexpected critical error occurred (network timeout or connection failure)',
    )
    .trim();
}

export function classifyQoderTraeCliError(
  exitCode: number | null,
  stdout: string,
  stderr: string,
  family: QoderTraeFamily,
): QoderTraeCliError {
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

export async function runQoderTraeCliTask(
  options: QoderTraeCliTaskOptions,
): Promise<QoderTraeCliResult> {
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
    } else if (
      parseProviderId(options.providerId) === 'qoder-cn' &&
      !env.QODER_CONFIG_DIR?.trim()
    ) {
      // Never let a qoder-cn task fall back to the international `~/.qoder`
      // config directory (and its `api.qoder.sh` endpoint).
      const home = env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir();
      env.QODER_CONFIG_DIR = path.join(home, '.qoder-cn');
    }
  }

  const bin = resolveQoderTraeCliBinary(family, env, options.binaryOverride, options.providerId);
  if (!bin.available) {
    throw new QoderTraeCliError(
      'CLI_NOT_FOUND',
      `${family === 'qoder' ? 'qodercli' : 'trae-cli'} binary not found. Install the official CLI and log in first.`,
      { retryable: false },
    );
  }

  const args = family === 'qoder' ? buildQoderCliArgs(options) : buildTraeCliArgs(options);
  const startMs = Date.now();
  const timeoutMs = Math.max(5_000, Math.min(options.timeoutMs ?? 180_000, 600_000));
  const useShell = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin.command);

  return new Promise<QoderTraeCliResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new QoderTraeCliError('CLI_ABORTED', `${family} CLI task aborted before start`, { retryable: false }));
      return;
    }
    let safeCwd = options.cwd || process.cwd();
    try {
      const st = fs.statSync(safeCwd);
      if (!st.isDirectory()) safeCwd = path.dirname(safeCwd);
    } catch {
      safeCwd = process.cwd();
    }
    const spawnCommand = useShell ? quoteWinCmdArg(bin.command) : bin.command;
    const spawnArgs = useShell ? [...bin.argsPrefix, ...args].map(quoteWinCmdArg) : [...bin.argsPrefix, ...args];
    const child = spawn(spawnCommand, spawnArgs, {
      cwd: safeCwd,
      env,
      shell: useShell,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    };

    const killChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      killChild();
      reject(new QoderTraeCliError('CLI_ABORTED', `${family} CLI task aborted`, { retryable: false }));
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      killChild();
      reject(new QoderTraeCliError('CLI_TIMEOUT', `${family} CLI timed out after ${timeoutMs}ms`, { retryable: true }));
    }, timeoutMs);
    timer.unref?.();

    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
      try {
        options.onProgress?.({ bytes: chunk.length, stream: 'stdout' });
      } catch {
        /* ignore progress callback errors */
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
      try {
        options.onProgress?.({ bytes: chunk.length, stream: 'stderr' });
      } catch {
        /* ignore progress callback errors */
      }
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new QoderTraeCliError('CLI_NOT_FOUND', `Failed to spawn ${family} CLI: ${err.message}`, { retryable: false }));
    });
    child.on('close', (code) => {
      if (settled) return;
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
    } catch {
      /* stdin may close early */
    }
  });
}

export interface QoderTraeModelInfo {
  id: string;
  available: boolean;
  unavailableReason?: string;
}

const UNAVAILABLE_LINE_RE =
  /\b(locked|unavailable|disabled|upgrade|pro[\s_-]*only|enterprise[\s_-]*only|plan[\s_-]*required|not[\s_-]*included|no[\s_-]*access)\b|🔒|✗|不可用|需升级|套餐不支持/i;

export function parseQoderTraeModelList(
  stdout: string,
  opts?: { helpOutputOnly?: boolean },
): QoderTraeModelInfo[] {
  const trimmed = (stdout || '').trim();
  if (!trimmed) return [];

  // 1. Try JSON array or { models: [...] } / { data: [...] }
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object'
          ? ((parsed as Record<string, unknown>).models ?? (parsed as Record<string, unknown>).data)
          : null;
      if (Array.isArray(arr)) {
        const out: QoderTraeModelInfo[] = [];
        const seen = new Set<string>();
        for (const item of arr) {
          if (typeof item === 'string' && item.trim()) {
            const id = item.trim();
            if (!seen.has(id)) {
              seen.add(id);
              out.push({ id, available: true });
            }
          } else if (item && typeof item === 'object') {
            const rec = item as Record<string, unknown>;
            const id = String(rec.id ?? rec.name ?? rec.model ?? '').trim();
            if (!id || seen.has(id)) continue;
            seen.add(id);
            const explicitlyUnavailable =
              rec.available === false ||
              rec.enabled === false ||
              rec.locked === true ||
              rec.planRestricted === true;
            const reason =
              typeof rec.unavailableReason === 'string' && rec.unavailableReason.trim()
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
        if (out.length > 0) return out;
      }
    } catch {
      // Not valid JSON; fall through to text/help parser.
    }
  }

  // 2. Try --help `--model` choices pattern
  const choicesMatch = /--model[^\n]*\(choices:\s*([^)]+)\)/i.exec(trimmed);
  if (choicesMatch?.[1]) {
    const out: QoderTraeModelInfo[] = [];
    const seen = new Set<string>();
    for (const part of choicesMatch[1].split(',')) {
      const id = part.trim().replace(/^['"`]|['"`]$/g, '');
      if (id && /^[A-Za-z0-9._:/-]{2,80}$/.test(id) && !seen.has(id)) {
        seen.add(id);
        out.push({ id, available: true });
      }
    }
    if (out.length > 0) return out;
  }

  // 3. Plain line/table output with optional unavailable/locked markers.
  // Never parse CLI `--help` pages line-by-line (avoids polluting model lists with
  // subcommands/prose like `Run`, `traecli`, `resume`, `fork`, `Additional`).
  const looksLikeHelpPage =
    opts?.helpOutputOnly === true ||
    (/^\s*usage\s*:/im.test(trimmed) && /\b(?:options|commands|flags|arguments)\s*:/im.test(trimmed));
  if (looksLikeHelpPage) return [];

  const out: QoderTraeModelInfo[] = [];
  const seen = new Set<string>();
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (
      !line ||
      /^[-=]+$/.test(line) ||
      line.endsWith(':') ||
      /^(?:model|name|available|id|usage|options|commands|additional|examples?|notes?|flags|arguments|description|error|warning|see|for|the|use|run|default)\b/i.test(line)
    ) {
      continue;
    }
    const cleaned = line.replace(/^[-*•✓✗🔒]\s*/, '');
    const token = cleaned.split(/[\s|,]+/)[0]?.trim();
    if (!token || !/^[A-Za-z0-9._:/-]{2,80}$/.test(token) || seen.has(token)) continue;
    // Skip CLI flags like --help
    if (token.startsWith('-')) continue;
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

export interface QoderTraeCliProbeResult {
  available: boolean;
  binaryPath: string;
  models: string[];
  modelDetails: QoderTraeModelInfo[];
  /** True when models were inferred solely from `--help` text (not a live model/auth query). */
  helpOnlyFallback?: boolean;
  error?: string;
  errorCode?: 'cli_not_found' | 'probe_failed' | 'empty_model_list';
}

export function probeQoderTraeCliModels(
  family: QoderTraeFamily,
  env: NodeJS.ProcessEnv = process.env,
  override?: string,
  providerId?: string,
): QoderTraeCliProbeResult {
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
  const probeCommands: string[][] =
    family === 'qoder'
      ? [['--list-models'], ['models', '--json'], ['models'], ['model', 'list'], ['--help']]
      : [['models', '--json'], ['models'], ['model', 'list'], ['exec', '--help'], ['--help']];
  const useShell = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin.command);
  let sawSuccessfulCommand = false;

  for (const args of probeCommands) {
    const probeCommand = useShell ? quoteWinCmdArg(bin.command) : bin.command;
    const probeArgs = useShell ? args.map(quoteWinCmdArg) : args;
    const res = spawnSync(probeCommand, probeArgs, {
      encoding: 'utf8',
      timeout: 8_000,
      windowsHide: true,
      shell: useShell,
      env,
    });
    if (res.error || res.status !== 0 || !res.stdout) continue;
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
export interface QoderTraeAuthDeps {
  env?: NodeJS.ProcessEnv;
  resolveBinary?: typeof resolveQoderTraeCliBinary;
  spawnLogin?: (
    cmd: string,
    args: string[],
    opts: { shell: boolean; env: NodeJS.ProcessEnv },
  ) => {
    ok: boolean;
    error?: string;
    waitExit: () => Promise<number | null>;
    cancel: () => void;
  };
  probeCliLoginHelp?: (cmd: string, env: NodeJS.ProcessEnv) => boolean;
  openExternal?: (url: string) => Promise<void>;
  checkCredential?: () =>
    | { loggedIn: boolean; status: string }
    | Promise<{ loggedIn: boolean; status: string }>;
  verifyLogin?: () => Promise<{ ok: boolean; error?: string }>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  pollMs?: number;
  onStatus?: (info: {
    status: 'starting' | 'waiting' | 'verifying' | 'success' | 'error';
    message: string;
  }) => void;
}

export interface QoderTraeOneClickAuthInput {
  providerId: string;
  mode?: 'auto' | 'cli' | 'browser';
  /** Stable key of the account being authorized (isolated multi-account flows). */
  accountKey?: string;
  /** Generic isolated profile directory for this account. */
  profileDir?: string;
  /** Qoder-only isolated config directory (QODER_CONFIG_DIR / --config-dir). */
  configDir?: string;
  /** Trae-only isolated home directory (TRAE_HOME / TRAECLI_HOME). */
  traeHome?: string;
  /** Human readable account label, used for status messages when provided. */
  accountLabel?: string;
}

export interface QoderTraeOneClickAuthResult {
  ok: boolean;
  providerId?: string;
  family?: 'qoder' | 'trae';
  region?: 'cn' | 'global';
  mode?: 'cli_login' | 'browser';
  loggedIn?: boolean;
  error?: string;
  message?: string;
}

export function prepareQoderRegionConfigDir(
  region: ProviderRegion,
  env: NodeJS.ProcessEnv,
): string {
  const home = env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir();
  const dirName = region === 'global' ? '.qoder' : '.qoder-cn';
  const desiredRegion = region === 'global' ? 'global' : 'cn';
  const dir = path.join(home, dirName);
  fs.mkdirSync(dir, { recursive: true });
  const settingsFile = path.join(dir, 'settings.json');
  let root: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      root = parsed as Record<string, unknown>;
    }
  } catch {
    root = {};
  }
  const existingSecurity = root.security;
  const security =
    existingSecurity && typeof existingSecurity === 'object' && !Array.isArray(existingSecurity)
      ? { ...(existingSecurity as Record<string, unknown>) }
      : {};
  const existingAuth = security.auth;
  const auth =
    existingAuth && typeof existingAuth === 'object' && !Array.isArray(existingAuth)
      ? { ...(existingAuth as Record<string, unknown>) }
      : {};
  if (auth.qoderRegion !== desiredRegion) {
    auth.qoderRegion = desiredRegion;
    security.auth = auth;
    root.security = security;
    const tmpFile = `${settingsFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(root, null, 2), 'utf8');
    try {
      fs.renameSync(tmpFile, settingsFile);
    } catch (error) {
      try {
        fs.rmSync(tmpFile, { force: true });
      } catch {
        /* ignore cleanup failure */
      }
      throw error;
    }
  }
  return dir;
}

const SUPPORTED_PROVIDERS = ['trae-cn', 'trae-global', 'qoder-cn', 'qoder-global'] as const;

function sanitizeMessage(value: unknown, fallback: string): string {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  const cleaned = value
    .replace(/[A-Za-z]:\\[^\s"'<>|]+/g, '<path>')
    .replace(/\/(?:Users|home|root)\/[^\s"'<>|]+/g, '<path>')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim();
  return (cleaned || fallback).slice(0, 240);
}

/** Quote an argument for Windows cmd.exe when spawning .cmd/.bat shims with shell:true. */
export function quoteWinCmdArg(arg: string): string {
  if (arg.length === 0) return '""';
  if (/^".*"$/.test(arg)) return arg;
  if (!/[\s"&|<>^()%!]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

function needsShell(cmd: string): boolean {
  return process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
}

function defaultProbeCliLoginHelp(cmd: string, env: NodeJS.ProcessEnv): boolean {
  try {
    const useShell = needsShell(cmd);
    const res = spawnSync(
      useShell ? quoteWinCmdArg(cmd) : cmd,
      useShell ? ['--help'].map(quoteWinCmdArg) : ['--help'],
      {
        env,
        shell: useShell,
        windowsHide: true,
        timeout: 8_000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    if (res.error) return false;
    const output = `${res.stdout || ''}\n${res.stderr || ''}`;
    return /\blogin\b/i.test(output);
  } catch {
    return false;
  }
}

function defaultSpawnLogin(
  cmd: string,
  args: string[],
  opts: { shell: boolean; env: NodeJS.ProcessEnv },
): {
  ok: boolean;
  error?: string;
  waitExit: () => Promise<number | null>;
  cancel: () => void;
} {
  let exitResolve: (code: number | null) => void = () => {};
  const exitPromise = new Promise<number | null>((resolve) => {
    exitResolve = resolve;
  });
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(cmd, args, {
      shell: opts.shell,
      env: opts.env,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'spawn_failed',
      waitExit: async () => null,
      cancel: () => {},
    };
  }
  let settled = false;
  const finish = (code: number | null): void => {
    if (settled) return;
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
      } catch {
        /* ignore */
      }
    },
  };
}

async function waitForExitBounded(
  waitExit: () => Promise<number | null>,
  timeoutMs: number,
): Promise<number | null | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      waitExit().catch(() => null),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    (t as { unref?: () => void }).unref?.();
  });

export async function launchQoderTraeOneClickAuth(
  input: QoderTraeOneClickAuthInput,
  deps: QoderTraeAuthDeps,
): Promise<QoderTraeOneClickAuthResult> {
  const providerId = typeof input?.providerId === 'string' ? input.providerId.trim().toLowerCase() : '';
  if (!(SUPPORTED_PROVIDERS as readonly string[]).includes(providerId)) {
    return {
      ok: false,
      error: 'unsupported_provider',
      message: 'One-click authorization is only available for trae-cn, trae-global, qoder-cn, qoder-global.',
    };
  }
  const family: QoderTraeFamily = providerId.startsWith('trae') ? 'trae' : 'qoder';
  const region: ProviderRegion = providerId.endsWith('-global') ? 'global' : 'cn';
  const label = `${family === 'trae' ? 'Trae' : 'Qoder'} ${region === 'global' ? 'Global' : 'CN'}`;
  const env = deps.env ?? process.env;
  // Isolated (multi-account) authorization directory. Qoder uses its config
  // dir, Trae uses its home dir; both fall back to the generic profileDir.
  const isolatedDirRaw =
    family === 'qoder'
      ? input?.configDir || input?.profileDir
      : input?.traeHome || input?.profileDir;
  const isolatedDir =
    typeof isolatedDirRaw === 'string' ? isolatedDirRaw.trim() || undefined : undefined;
  if (isolatedDir) {
    try {
      fs.mkdirSync(isolatedDir, { recursive: true, mode: 0o700 });
    } catch {
      /* best-effort: surface failures through the spawn/login path */
    }
  }
  const resolveBinaryImpl = deps.resolveBinary ?? resolveQoderTraeCliBinary;
  const spawnLoginImpl = deps.spawnLogin ?? defaultSpawnLogin;
  const probeHelp = deps.probeCliLoginHelp ?? defaultProbeCliLoginHelp;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const timeoutMs = typeof deps.timeoutMs === 'number' && deps.timeoutMs >= 0 ? deps.timeoutMs : 120_000;
  const pollMs = typeof deps.pollMs === 'number' && deps.pollMs > 0 ? deps.pollMs : 2_000;
  const requestedMode = input.mode === 'cli' || input.mode === 'browser' ? input.mode : 'auto';
  const officialUrl =
    family === 'trae' ? TRAE_REGION_PROFILES[region].website : QODER_REGION_PROFILES[region].website;
  const canBrowser =
    typeof deps.openExternal === 'function' &&
    typeof officialUrl === 'string' &&
    officialUrl.startsWith('https://');

  const emit = (
    status: 'starting' | 'waiting' | 'verifying' | 'success' | 'error',
    message: string,
  ): void => {
    try {
      deps.onStatus?.({ status, message });
    } catch {
      /* status callbacks are best-effort */
    }
  };

  const readCredential = async (): Promise<{ loggedIn: boolean; status: string }> => {
    if (isolatedDir) {
      // Isolated account: inspect ONLY the isolated directory. Falling back to
      // the default (global) credential check would report a brand new
      // isolated account as already logged in because the global credential is
      // unrelated to it.
      try {
        const present =
          family === 'qoder'
            ? fs.existsSync(path.join(isolatedDir, '.auth', 'user')) ||
              fs.existsSync(path.join(isolatedDir, 'auth.v1.dat'))
            : fs.existsSync(path.join(isolatedDir, 'auth.json')) ||
              fs.existsSync(path.join(isolatedDir, 'globalStorage', 'storage.json'));
        return present
          ? { loggedIn: true, status: 'valid' }
          : { loggedIn: false, status: 'missing' };
      } catch {
        return { loggedIn: false, status: 'missing' };
      }
    }
    if (typeof deps.checkCredential !== 'function') return { loggedIn: false, status: 'missing' };
    try {
      const res = await deps.checkCredential();
      if (res && typeof res === 'object') return { loggedIn: res.loggedIn === true, status: String(res.status || 'missing') };
    } catch {
      /* treat as absent */
    }
    return { loggedIn: false, status: 'missing' };
  };

  const fail = (
    error: string,
    message: string,
    mode?: 'cli_login' | 'browser',
  ): QoderTraeOneClickAuthResult => {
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

  let binary: QoderTraeCliBinary | null = null;
  try {
    binary = resolveBinaryImpl(family, env, undefined, providerId);
  } catch {
    binary = null;
  }
  const cliAvailable = Boolean(binary && binary.available && binary.command);
  const cliSupportsLogin =
    requestedMode !== 'browser' &&
    cliAvailable &&
    (() => {
      try {
        return probeHelp(binary!.command, env) === true;
      } catch {
        return false;
      }
    })();

  // When a stale/expired credential exists, best-effort logout via the CLI
  // before starting a new login. Desktop client files are never touched.
  let launch: ReturnType<typeof spawnLoginImpl> | null = null;
  let launchFailed = false;
  let launchError: string | undefined;
  let exited = false;
  let exitCode: number | null = null;
  let mode: 'cli_login' | 'browser' | null = null;
  let browserOpened = false;
  let qoderConfigDir: string | null = null;
  let qoderSpawnEnv: NodeJS.ProcessEnv = env;
  if (family === 'qoder' && cliSupportsLogin) {
    // Isolated accounts must not touch the default region config dir, so the
    // isolated directory replaces it as both env and --config-dir target.
    qoderConfigDir = isolatedDir ?? prepareQoderRegionConfigDir(region, env);
    qoderSpawnEnv = { ...env, QODER_CONFIG_DIR: qoderConfigDir };
  }

  // Region-isolated Trae login: CN and Global must never share TRAE_HOME so a
  // `trae-cn` login cannot be reused by `trae-global` (and vice versa).
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const traeDefaultHome =
    env.TRAE_HOME?.trim() || path.join(home, region === 'cn' ? '.trae-cn' : '.trae');
  const traeHomeDir = isolatedDir ?? traeDefaultHome;
  const traeSpawnEnv: NodeJS.ProcessEnv = {
    ...env,
    TRAE_HOME: traeHomeDir,
    TRAECLI_HOME: isolatedDir ?? (env.TRAECLI_HOME?.trim() || traeHomeDir),
  };
  const loginSpawnEnv =
    family === 'qoder' && qoderConfigDir ? qoderSpawnEnv : family === 'trae' ? traeSpawnEnv : env;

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
          const useShell = needsShell(binary!.command);
          const spawnCommand = useShell ? quoteWinCmdArg(binary!.command) : binary!.command;
          const spawnArgs = useShell ? args.map(quoteWinCmdArg) : args;
          const logout = spawnLoginImpl(spawnCommand, spawnArgs, {
            shell: useShell,
            env: loginSpawnEnv,
          });
          if (logout && logout.ok) {
            const outcome = await waitForExitBounded(logout.waitExit, 5_000);
            if (outcome === 'timeout') {
              try {
                logout.cancel();
              } catch {
                /* ignore */
              }
            }
          }
        } catch {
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
        const useShell = needsShell(binary!.command);
        const spawnCommand = useShell ? quoteWinCmdArg(binary!.command) : binary!.command;
        const spawnArgs = useShell ? loginArgs.map(quoteWinCmdArg) : loginArgs;
        const res = spawnLoginImpl(
          spawnCommand,
          spawnArgs,
          {
            shell: useShell,
            env: loginSpawnEnv,
          },
        );
        if (res && res.ok) {
          launch = res;
          mode = 'cli_login';
          void res.waitExit().then(
            (code) => {
              exited = true;
              exitCode = code;
            },
            () => {
              exited = true;
              exitCode = null;
            },
          );
        } else {
          launchFailed = true;
          launchError = res?.error;
        }
      } catch (error) {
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
          await deps.openExternal!(officialUrl);
          mode = 'browser';
          browserOpened = true;
        } catch (error) {
          return fail(
            cliAvailable ? 'login_command_failed' : 'cli_missing',
            `${label} authorization failed: ${sanitizeMessage(
              error instanceof Error ? error.message : error,
              'could not open the official login page',
            )}.`,
          );
        }
      } else {
        return fail(
          cliAvailable ? 'login_command_failed' : 'cli_missing',
          cliAvailable
            ? `The ${label} CLI login command failed and no browser fallback is available.`
            : `The ${label} CLI was not found and no browser fallback is available.`,
        );
      }
    }

    emit(
      'waiting',
      mode === 'cli_login'
        ? `Waiting for ${label} CLI login to complete…`
        : `Complete the ${label} login in your browser…`,
    );

    const start = now();
    const maxIterations = Math.max(1, Math.ceil(timeoutMs / pollMs)) + 2;
    let sawLoggedIn = false;
    let probeError: string | undefined;

    for (let i = 0; i < maxIterations; i += 1) {
      if (launch && exited && mode === 'cli_login' && exitCode !== 0) {
        if (canBrowser && !browserOpened) {
          try {
            await deps.openExternal!(officialUrl);
            mode = 'browser';
            browserOpened = true;
            emit('waiting', `Complete the ${label} login in your browser…`);
          } catch {
            return fail('login_command_failed', `The ${label} CLI login failed and the browser fallback could not open.`, mode);
          }
        } else if (!browserOpened) {
          return fail(
            'login_command_failed',
            `The ${label} CLI login exited before completing.`,
            mode,
          );
        }
      }

      const cred = await readCredential();
      const credUsable =
        cred.loggedIn === true && cred.status !== 'expired' && cred.status !== 'invalid';
      if (credUsable) {
        sawLoggedIn = true;
        emit('verifying', `Verifying ${label} login…`);
        let probe: { ok: boolean; error?: string } = { ok: false, error: 'probe_failed' };
        if (typeof deps.verifyLogin === 'function') {
          try {
            probe = await deps.verifyLogin();
          } catch (error) {
            probe = { ok: false, error: error instanceof Error ? error.message : 'probe_failed' };
          }
        }
        if (probe && probe.ok === true) {
          const finalCred = await readCredential();
          if (
            finalCred.loggedIn === true &&
            finalCred.status !== 'expired' &&
            finalCred.status !== 'invalid'
          ) {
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
        } else {
          probeError = sanitizeMessage(probe?.error, 'probe_failed');
        }
      }

      const elapsed = now() - start;
      if (elapsed >= timeoutMs) break;
      const remaining = timeoutMs - elapsed;
      await sleep(Math.max(0, Math.min(pollMs, remaining)));
    }

    if (sawLoggedIn) {
      const message = `A local ${label} credential was found but API verification failed${
        probeError ? ` (${probeError})` : ''
      }.`;
      return fail('probe_failed', message, mode);
    }
    return fail('login_timeout', `Timed out waiting for ${label} login to complete.`, mode);
  } finally {
    if (launch) {
      try {
        launch.cancel();
      } catch {
        /* ignore */
      }
    }
  }
}
