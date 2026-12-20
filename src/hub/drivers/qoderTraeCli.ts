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
}

export interface QoderTraeCliResult {
  text: string;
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
      (code === 'RATE_LIMITED' || code === 'QUOTA_EXHAUSTED' || code === 'CLI_TIMEOUT');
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

function findOnPath(names: string[], env: NodeJS.ProcessEnv): string | null {
  const pathEnv = env.PATH || env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? (env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];
  for (const dir of dirs) {
    for (const name of names) {
      const hasExt = Boolean(path.extname(name));
      const candidates = hasExt ? [name] : exts.map((ext) => `${name}${ext.toLowerCase()}`);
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

export function resolveQoderTraeCliBinary(
  family: QoderTraeFamily,
  env: NodeJS.ProcessEnv = process.env,
  override?: string,
): QoderTraeCliBinary {
  if (override && override.trim()) {
    const cmd = override.trim();
    const exists = fs.existsSync(cmd);
    return { family, command: cmd, argsPrefix: [], available: exists, source: exists ? 'override' : 'missing' };
  }
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');

  const knownPaths =
    family === 'qoder'
      ? [
          path.join(home, '.qoder', 'bin', 'qodercli', process.platform === 'win32' ? 'qodercli.exe' : 'qodercli'),
          path.join(home, '.qoder-cn', 'bin', 'qodercli', process.platform === 'win32' ? 'qodercli.exe' : 'qodercli'),
        ]
      : [
          path.join(localAppData, 'Programs', 'TraeCLI', 'bin', process.platform === 'win32' ? 'trae-cli.cmd' : 'trae-cli'),
          path.join(localAppData, 'Programs', 'TraeCLI', 'bin', process.platform === 'win32' ? 'traecli.exe' : 'traecli'),
        ];

  for (const candidate of knownPaths) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { family, command: candidate, argsPrefix: [], available: true, source: 'known_path' };
      }
    } catch {
      /* continue */
    }
  }

  const onPath = findOnPath(
    family === 'qoder' ? ['qodercli', 'qoder'] : ['trae-cli', 'traecli'],
    env,
  );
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

function mapTraePermissionMode(mode?: WorkbuddyPermissionMode): string {
  switch (mode) {
    case 'bypassPermissions':
      return 'bypass_permissions';
    case 'auto':
      return 'auto';
    default:
      return 'default';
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
  if (opts.model && opts.model.trim() && opts.model !== 'trae-default') {
    args.push('-m', opts.model.trim());
  }
  args.push('--permission-mode', mapTraePermissionMode(opts.permissionMode));
  args.push('-s', opts.mode === 'offload' ? 'read-only' : 'workspace-write');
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

export function classifyQoderTraeCliError(
  exitCode: number | null,
  stdout: string,
  stderr: string,
  family: QoderTraeFamily,
): QoderTraeCliError {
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

  const bin = resolveQoderTraeCliBinary(family, env, options.binaryOverride);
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
    const child = spawn(bin.command, [...bin.argsPrefix, ...args], {
      cwd: options.cwd || process.cwd(),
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

    child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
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

export function probeQoderTraeCliModels(
  family: QoderTraeFamily,
  env: NodeJS.ProcessEnv = process.env,
  override?: string,
): { available: boolean; binaryPath: string; models: string[] } {
  const bin = resolveQoderTraeCliBinary(family, env, override);
  const fallback =
    family === 'qoder'
      ? ['qoder-default', 'auto']
      : ['trae-default', 'auto'];
  if (!bin.available) {
    return { available: false, binaryPath: bin.command, models: fallback };
  }
  const args = family === 'qoder' ? ['--list-models'] : ['models'];
  const useShell = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin.command);
  const res = spawnSync(bin.command, args, {
    encoding: 'utf8',
    timeout: 8_000,
    windowsHide: true,
    shell: useShell,
    env,
  });
  if (res.status !== 0 || !res.stdout) {
    return { available: true, binaryPath: bin.command, models: fallback };
  }
  const models: string[] = [];
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^[-=]+$/.test(line) || /^(?:model|name|available|id)\b/i.test(line)) continue;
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
