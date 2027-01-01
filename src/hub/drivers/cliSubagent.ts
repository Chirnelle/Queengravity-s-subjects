/**
 * Headless WorkBuddy (`codebuddy`) CLI driver (Contract Slice B v1 §1).
 * Resolves the binary (with Windows npm `.cmd` shim -> Node-direct bypass),
 * streams NDJSON `stream-json` output with idempotent upsert usage tracking,
 * and enforces process-tree kill on abort, timeout, or credit fuse trip.
 *
 * Strangler-Fig split: binary resolution/profile/login/probe live in
 * ./cli/binaryResolver, stream accumulation in ./cli/streamAccumulator, and
 * error classification in ./cli/errorClassifier. This module owns process
 * execution + segmented continuation and re-exports the full legacy surface.
 */
import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveWorkbuddyCliModelId } from '../workbuddyModels';
import {
  WORKBUDDY_PERMISSION_MODES,
  type WorkbuddyEdition,
  type WorkbuddyFreeQuota,
  type WorkbuddyPermissionMode,
  type WorkbuddySourceId,
} from '../types';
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
import {
  extractServerFreeQuotaFromText,
  type SanitizedFieldEntry,
  type ServerFreeQuotaExtraction,
} from '../workbuddyFreeQuota';
import {
  isAbsoluteExecutablePath,
  killProcessTree,
  resolveCliProfileContext,
  resolveCodebuddyBinary,
  safeExists,
  type CliSubagentProfileOptions,
  type ResolvedCliBinary,
} from './cli/binaryResolver';
import { createStreamJsonAccumulator, type CliUsageTotals } from './cli/streamAccumulator';
import {
  classifyCliError,
  extractSafeCliErrorSummary,
  mapCliErrorCategoryToCode,
  type CliErrorCategory,
  type CliSubagentErrorCode,
} from './cli/errorClassifier';

export * from './cli/binaryResolver';
export * from './cli/streamAccumulator';
export * from './cli/errorClassifier';

export function normalizeWorkbuddyPermissionMode(value: unknown): WorkbuddyPermissionMode | undefined {
  return typeof value === 'string' && (WORKBUDDY_PERMISSION_MODES as readonly string[]).includes(value)
    ? (value as WorkbuddyPermissionMode)
    : undefined;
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
  opts: FoldToolOutputOptions & {
    compaction?: Partial<ContextCompactionConfig>;
    foldPlainText?: boolean;
  } = {},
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

  if (opts.foldPlainText !== false && shouldFold(result)) {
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
  if (
    seg.permissionMode !== 'bypassPermissions' &&
    seg.permissionMode !== 'auto' &&
    seg.permissionMode !== 'dontAsk'
  ) {
    args.push('--disallowedTools', 'Bash,PowerShell');
  }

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
        const errCode: CliSubagentErrorCode = treatAsMaxTurns
          ? 'MAX_TURNS_EXCEEDED'
          : structuredErr.kind === 'quota_exhausted'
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
            const safeTail = sanitizeErrorSnippet(
              extractSafeCliErrorSummary(acc.getLastRawLine?.() ?? ''),
            );
            if (safeTail) {
              message = safeTail;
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
        const safeTail = maxTurnsReached
          ? sanitizeErrorSnippet(extractSafeCliErrorSummary(acc.getLastRawLine?.() ?? ''))
          : '';
        const detail = sanitizeErrorSnippet(stderrBuf) || safeTail;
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
        const safeTail = sanitizeErrorSnippet(
          extractSafeCliErrorSummary(acc.getLastRawLine?.() ?? ''),
        );
        const maxTurnsMessage =
          safeTail && /max\s*[_-]?turns?/i.test(safeTail) ? safeTail : 'Max turns exceeded.';
        fail(
          new CliSubagentError('MAX_TURNS_EXCEEDED', maxTurnsMessage, {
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
      const folded = foldInboundCliPrompt(foldedPrompt, {
        compaction: config,
        foldPlainText: false,
      });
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
