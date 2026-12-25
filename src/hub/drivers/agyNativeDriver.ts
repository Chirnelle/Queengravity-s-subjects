/**
 * R46 — Antigravity native subagent driver (`agy` headless CLI).
 *
 * Uses the official task-level CLI (`agy -p --output-format stream-json`).
 * It must never be wrapped as a raw chat-completion proxy (ToS §6b).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';

export interface AgyNativeModel {
  slug: string;
  tier?: 'pro' | 'flash' | 'flash_lite';
  displayName?: string;
}

export interface AgyNativeRunInput {
  prompt: string;
  cwd: string;
  modelSlug?: string;
  mode?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  binPath?: string;
}

export interface AgyNativeRunResult {
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  spawnError?: string;
  sessionId?: string;
  modelSlug?: string;
  finalText: string;
  events: unknown[];
  tokenUsage: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  durationMs: number;
  billingDomain: 'antigravity_native';
  quotaExhausted: boolean;
  rateLimited: boolean;
  failureKind?: string;
  stderr: string;
}

export interface AgyInvocation {
  command: string;
  args: string[];
  shell: boolean;
  display: string;
}

const QUOTA_PATTERN = /(quota|usage limit|limit reached|resource_exhausted|exceeded.*(quota|limit)|额度|配额)/i;
const RATE_PATTERN = /(rate[ _-]?limit|too many requests|\b429\b)/i;
const AUTH_PATTERN = /(unauthorized|not logged in|login required|authentication|forbidden|\b401\b|\b403\b|未登录|登录)/i;

function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function resolveAgyBin(env: NodeJS.ProcessEnv = process.env, explicit?: string): string {
  const candidate =
    explicit ||
    env.SUBJECT_HARNESS_AGY_BIN_PATH ||
    env.SUBAGENT_HUB_AGY_BIN_PATH ||
    env.AGY_BIN_PATH ||
    env.AGY_BIN ||
    'agy';
  return expandHome(String(candidate).trim() || 'agy');
}

export function buildAgyArgs(input: {
  prompt: string;
  modelSlug?: string;
  mode?: string;
  outputFormat?: string;
}): string[] {
  const args = ['-p', input.prompt, '--output-format', input.outputFormat ?? 'stream-json'];
  if (input.modelSlug) args.push('--model', input.modelSlug);
  if (input.mode) args.push('--mode', input.mode);
  return args;
}

export function resolveAgyInvocation(
  binPath: string | undefined,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): AgyInvocation {
  const p = resolveAgyBin(env, binPath);
  const lower = p.toLowerCase();
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return { command: process.execPath, args: [p, ...args], shell: false, display: `node ${path.basename(p)}` };
  }
  if (process.platform === 'win32' && (lower.endsWith('.cmd') || lower.endsWith('.bat'))) {
    return { command: p, args, shell: true, display: path.basename(p) };
  }
  return { command: p, args, shell: false, display: path.basename(p) || 'agy' };
}

function killProcessTree(child: ChildProcess): void {
  try {
    if (process.platform === 'win32' && child.pid) {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      });
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }
}

interface CapturedRun {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  spawnError?: string;
}

const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;

function runCapture(
  invocation: AgyInvocation,
  input: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number; stdin?: string },
): Promise<CapturedRun> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let child: ChildProcess;
    try {
      child = spawn(invocation.command, invocation.args, {
        cwd: input.cwd,
        env: { ...process.env, ...(input.env ?? {}) },
        windowsHide: true,
        shell: invocation.shell,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ stdout: '', stderr: '', exitCode: null, signal: null, timedOut: false, spawnError: String((err as Error)?.message ?? err) });
      return;
    }
    const finish = (run: Omit<CapturedRun, 'stdout' | 'stderr'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...run, stdout, stderr });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, Math.max(1000, input.timeoutMs));
    timer.unref?.();
    child.on('error', (err) => {
      finish({ exitCode: null, signal: null, timedOut, spawnError: String((err as Error)?.message ?? err) });
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE_BYTES) stdout += chunk.toString('utf8').slice(0, MAX_CAPTURE_BYTES - stdout.length);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURE_BYTES) stderr += chunk.toString('utf8').slice(0, MAX_CAPTURE_BYTES - stderr.length);
    });
    child.on('close', (code, signal) => {
      finish({ exitCode: code, signal: signal ?? null, timedOut });
    });
    try {
      if (typeof input.stdin === 'string') child.stdin?.write(input.stdin);
      child.stdin?.end();
    } catch {
      /* ignore stdin errors */
    }
  });
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>;
          if (typeof obj.text === 'string') return obj.text;
          if (typeof obj.content === 'string') return obj.content;
        }
        return '';
      })
      .join('');
  }
  if (content && typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
  }
  return '';
}

function usageFrom(obj: Record<string, unknown>): { inputTokens?: number; outputTokens?: number; totalTokens?: number } {
  const raw = (obj.usage ?? obj.tokenUsage ?? obj.token_usage) as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== 'object') return {};
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = Number(raw[k]);
      if (Number.isFinite(v) && v >= 0) return v;
    }
    return undefined;
  };
  const inputTokens = pick('input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens');
  const outputTokens = pick('output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens');
  const totalTokens = pick('total_tokens', 'totalTokens');
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

export function parseAgyStreamJson(stdout: string): {
  events: unknown[];
  finalText: string;
  sessionId?: string;
  modelSlug?: string;
  tokenUsage: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
} {
  const events: unknown[] = [];
  const chunks: string[] = [];
  let resultText = '';
  let sessionId: string | undefined;
  let modelSlug: string | undefined;
  const tokenUsage: { inputTokens?: number; outputTokens?: number; totalTokens?: number } = {};
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) {
      if (trimmed) chunks.push(trimmed);
      continue;
    }
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      chunks.push(trimmed);
      continue;
    }
    events.push(obj);
    const sid = obj.session_id ?? obj.sessionId ?? obj.thread_id ?? (obj.result as Record<string, unknown> | undefined)?.session_id;
    if (typeof sid === 'string' && sid.trim()) sessionId = sid.trim();
    const model = obj.model_slug ?? obj.modelSlug ?? obj.model;
    if (typeof model === 'string' && model.trim()) modelSlug = model.trim();
    const usage = usageFrom(obj);
    if (usage.inputTokens !== undefined) tokenUsage.inputTokens = usage.inputTokens;
    if (usage.outputTokens !== undefined) tokenUsage.outputTokens = usage.outputTokens;
    if (usage.totalTokens !== undefined) tokenUsage.totalTokens = usage.totalTokens;
    const msg = obj.message && typeof obj.message === 'object' ? (obj.message as Record<string, unknown>) : undefined;
    const contentText = extractTextFromContent(obj.content ?? msg?.content ?? obj.delta ?? obj.text);
    const type = String(obj.type ?? obj.event ?? '').toLowerCase();
    const isResult = type.includes('result') || type.includes('final') || typeof obj.result === 'string';
    if (typeof obj.result === 'string' && obj.result.trim()) {
      resultText = obj.result;
    } else if (isResult && contentText.trim()) {
      resultText = contentText;
    } else if (contentText.trim()) {
      chunks.push(contentText);
    } else if (typeof obj.message === 'string' && obj.message.trim()) {
      chunks.push(obj.message);
    }
  }
  return {
    events,
    finalText: (resultText || chunks.join('')).trim(),
    ...(sessionId ? { sessionId } : {}),
    ...(modelSlug ? { modelSlug } : {}),
    tokenUsage,
  };
}

export function classifyAgyFailure(result: {
  exitCode: number | null;
  timedOut: boolean;
  spawnError?: string;
  stderr: string;
  finalText?: string;
}): { quotaExhausted: boolean; rateLimited: boolean; failureKind?: string } {
  const text = `${result.stderr ?? ''}\n${result.finalText ?? ''}`;
  const quotaExhausted = result.exitCode === 3 || QUOTA_PATTERN.test(text);
  const rateLimited = RATE_PATTERN.test(text);
  let failureKind: string | undefined;
  if (result.spawnError) failureKind = 'spawn_error';
  else if (result.timedOut) failureKind = 'timeout';
  else if (quotaExhausted) failureKind = 'quota_exhausted';
  else if (rateLimited) failureKind = 'rate_limited';
  else if (result.exitCode === 0 || result.exitCode === null) failureKind = undefined;
  else if (AUTH_PATTERN.test(text)) failureKind = 'auth_error';
  else failureKind = 'nonzero_exit';
  return { quotaExhausted, rateLimited, ...(failureKind ? { failureKind } : {}) };
}

export async function runAgyNative(input: AgyNativeRunInput): Promise<AgyNativeRunResult> {
  const started = Date.now();
  const timeoutMs = Math.max(1000, input.timeoutMs ?? 300_000);
  const args = buildAgyArgs({ prompt: input.prompt, modelSlug: input.modelSlug, mode: input.mode });
  const invocation = resolveAgyInvocation(input.binPath, args, input.env);
  const raw = await runCapture(invocation, {
    cwd: input.cwd,
    env: input.env,
    timeoutMs,
  });
  const parsed = parseAgyStreamJson(raw.stdout);
  const classified = classifyAgyFailure({
    exitCode: raw.exitCode,
    timedOut: raw.timedOut,
    spawnError: raw.spawnError,
    stderr: raw.stderr,
    finalText: parsed.finalText,
  });
  const ok =
    !raw.spawnError &&
    !raw.timedOut &&
    raw.exitCode === 0 &&
    !classified.quotaExhausted &&
    !classified.rateLimited;
  return {
    ok,
    exitCode: raw.exitCode,
    signal: raw.signal,
    timedOut: raw.timedOut,
    ...(raw.spawnError ? { spawnError: raw.spawnError } : {}),
    ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
    modelSlug: parsed.modelSlug ?? input.modelSlug,
    finalText: parsed.finalText,
    events: parsed.events,
    tokenUsage: parsed.tokenUsage,
    durationMs: Date.now() - started,
    billingDomain: 'antigravity_native',
    quotaExhausted: classified.quotaExhausted,
    rateLimited: classified.rateLimited,
    ...(classified.failureKind ? { failureKind: classified.failureKind } : {}),
    stderr: raw.stderr.slice(0, 2000),
  };
}

export async function discoverAgyModels(
  binPath?: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 15_000,
): Promise<{ available: boolean; models: AgyNativeModel[]; error?: string; raw?: string }> {
  const invocation = resolveAgyInvocation(binPath, ['models'], env);
  const raw = await runCapture(invocation, { cwd: process.cwd(), env, timeoutMs });
  const missingBinary =
    Boolean(raw.spawnError) ||
    (raw.exitCode !== 0 && /(MODULE_NOT_FOUND|Cannot find module|ENOENT|not recognized|is not recognized)/i.test(raw.stderr));
  if (missingBinary) return { available: false, models: [], error: 'AGY_NOT_FOUND' };
  if (raw.timedOut) return { available: false, models: [], error: 'AGY_MODELS_TIMEOUT' };
  const text = `${raw.stdout ?? ''}\n${raw.stderr ?? ''}`.trim();
  if (raw.exitCode !== 0) {
    return { available: true, models: [], error: `AGY_MODELS_EXIT_${raw.exitCode}`, raw: text.slice(0, 500) };
  }
  const models: AgyNativeModel[] = [];
  try {
    const parsed = JSON.parse(raw.stdout) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray((parsed as Record<string, unknown>)?.models)
        ? ((parsed as Record<string, unknown>).models as unknown[])
        : [];
    for (const item of list) {
      if (typeof item === 'string') models.push({ slug: item });
      else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        const slug = String(obj.slug ?? obj.id ?? obj.name ?? '').trim();
        if (slug) {
          const tierRaw = String(obj.tier ?? '').toLowerCase();
          const tier = tierRaw.includes('pro')
            ? 'pro'
            : tierRaw.includes('lite')
              ? 'flash_lite'
              : tierRaw.includes('flash')
                ? 'flash'
                : undefined;
          models.push({
            slug,
            ...(tier ? { tier } : {}),
            ...(typeof obj.displayName === 'string' ? { displayName: obj.displayName } : {}),
          });
        }
      }
    }
  } catch {
    for (const line of raw.stdout.split(/\r?\n/)) {
      const m = /^(?:[-*]\s*)?([a-zA-Z0-9._:/-]+)\s*$/.exec(line.trim());
      if (m && !/^(models?|available|usage|help)$/i.test(m[1])) models.push({ slug: m[1] });
    }
  }
  return { available: true, models };
}

export async function runAgyUsage(
  binPath?: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 15_000,
): Promise<{ available: boolean; raw: string; exhausted: boolean; error?: string }> {
  const invocation = resolveAgyInvocation(binPath, ['usage'], env);
  const raw = await runCapture(invocation, { cwd: process.cwd(), env, timeoutMs });
  if (
    Boolean(raw.spawnError) ||
    (raw.exitCode !== 0 && /(MODULE_NOT_FOUND|Cannot find module|ENOENT|not recognized|is not recognized)/i.test(raw.stderr))
  ) {
    return { available: false, raw: '', exhausted: false, error: 'AGY_NOT_FOUND' };
  }
  const text = `${raw.stdout ?? ''}\n${raw.stderr ?? ''}`.trim();
  const exhausted = raw.exitCode === 3 || /(0%|exhausted|quota reached|no quota|额度.*用完|额度不足)/i.test(text);
  return { available: true, raw: text.slice(0, 1000), exhausted, ...(raw.exitCode !== 0 ? { error: `AGY_USAGE_EXIT_${raw.exitCode}` } : {}) };
}
