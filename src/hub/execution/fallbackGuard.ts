/**
 * Fallback guard & shared execution helpers (Strangler-Fig split from taskManager.ts).
 *
 * - Dirty-write snapshot guard: before a failed write candidate is allowed to fall
 *   back to `candidates[index + 1]`, compare the current on-disk snapshot of the
 *   task's `allowedPaths` against the snapshot captured right before the attempt.
 *   Any real change aborts the fallback with `DIRTY_WRITE_ABORTED` and locks
 *   `dirtyTargets` so a second provider never blindly overwrites partial work —
 *   unless the caller opts into `autoRollback`, which first restores the captured
 *   baseline snapshot and then continues the fallback on a clean workspace.
 * - Error classification, cooldown, candidate-list and failure-finalization helpers
 *   shared by TaskManager and the four execution driver modules.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ApiAgentError } from '../drivers/apiAgent';
import {
  CliSubagentError,
  isMaxTurnsErrorText,
  isNonInteractivePermissionErrorText,
  type ResolvedCliBinary,
  type runCliSubagentTask,
} from '../drivers/cliSubagent';
import { isQoderTraeProviderId, type runQoderTraeCliTask } from '../drivers/qoderTraeCli';
import type { LocalToolSwarmBridge, LocalToolWebBridge } from '../drivers/apiAgentTools';
import { TraeWorkerError } from '../ide/types';
import type { TraeWorkerManager } from '../ide/traeWorkerManager';
import {
  classifyError,
  MODEL_QUARANTINE_COOLDOWN_SEC,
  isModelUnavailableError,
  type Candidate,
} from '../fallbackRouter';
import {
  findWorkbuddyRoutingModel,
  isWorkbuddyFreeQuotaExhausted,
  isWorkbuddyNodeCoolingDown,
  isWorkbuddySourceDisabled,
  isWorkbuddySourceUnavailable,
  resolveWorkbuddyProviderForSource,
  resolveWorkbuddySourceState,
  workbuddySourceForProvider,
  type WorkbuddyRoutingModelsInput,
} from '../costRouter';
import {
  WORKBUDDY_SOURCE_CN,
  isProviderDisabled,
  type HubState,
  type HubToolName,
  type ProviderConfig,
  type ProviderModelSpec,
  type TaskChangedFileView,
  type TaskDetailView,
  type TaskFailedAttempt,
  type TaskSnapshot,
  type WorkbuddyAuthInfo,
  type WorkbuddySourceId,
} from '../types';
import { normalizeWorkbuddySourceId } from '../workbuddyProfiles';
import type { HubStateStore } from '../stateStore';
import type { QuotaManager } from '../quota';
import type { WorkbuddyProfileLock } from '../workspaceLock';
import type { ProviderAccountStore } from '../providers/accounts';
import type { ResolveDeps } from '../config';
import type { ContextCompactionConfig, ContextMessage, SemanticSummarizer } from '../contextCompactor';
import type { SubagentTelemetry } from '../telemetry';
import type { HubAnalyticsStore } from '../analytics';
import type { WorkbuddyModelsManager } from '../workbuddyModels';
import type { TaskResult, TaskSendMessageResult } from '../taskManager';
import {
  buildTaskContextUsage,
  appendTaskMessage,
  deriveTaskTitle,
  redactAndBoundTaskText,
  sanitizeTaskForStorage,
  TASK_THINKING_MAX_CHARS,
  THINKING_UNAVAILABLE_REASON,
} from '../taskMetadata';

// ───────────────────────────── Errors ─────────────────────────────

export class TaskManagerError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly details?: Record<string, unknown>;
  constructor(
    code: string,
    message: string,
    options: { status?: number; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = 'TaskManagerError';
    this.code = code;
    if (options.status !== undefined) this.status = options.status;
    if (options.details !== undefined) this.details = options.details;
  }
}

export const CLI_NOT_CONFIGURED =
  'CLI_NOT_CONFIGURED: WorkBuddy CLI is not available. Install the `workbuddy` CLI or pick an API provider.';

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}

// ───────────────────────────── Dirty-write snapshot guard ─────────────────────────────

const DIRTY_FINGERPRINT_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB

export interface AllowedPathFingerprint {
  exists: boolean;
  size: number;
  sha256: string;
  /**
   * In-memory copy of the baseline content for regular files <= 2 MiB, so a
   * dirty write can be rolled back before falling back to the next candidate.
   */
  contentSnapshot?: Buffer;
}

export interface FingerprintOptions {
  /** Keep a `contentSnapshot` for restorable regular files (baseline capture). */
  captureContent?: boolean;
}

export function fingerprintAllowedPath(
  cwd: string,
  rawPath: string,
  options: FingerprintOptions = {},
): AllowedPathFingerprint {
  try {
    const absPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
    if (!fs.existsSync(absPath)) {
      return { exists: false, size: 0, sha256: '' };
    }
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) {
      return { exists: true, size: stat.size, sha256: `nonfile:${stat.mtimeMs}` };
    }
    if (stat.size > DIRTY_FINGERPRINT_MAX_BYTES) {
      return { exists: true, size: stat.size, sha256: `oversize:${stat.size}:${stat.mtimeMs}` };
    }
    const buf = fs.readFileSync(absPath);
    const sha256 = createHash('sha256').update(buf).digest('hex');
    if (!options.captureContent) {
      return { exists: true, size: stat.size, sha256 };
    }
    return { exists: true, size: stat.size, sha256, contentSnapshot: buf };
  } catch {
    return { exists: false, size: 0, sha256: '' };
  }
}

export function captureAllowedPathsBaseline(
  cwd: string,
  allowedPaths: readonly string[],
): Map<string, AllowedPathFingerprint> {
  const baseline = new Map<string, AllowedPathFingerprint>();
  for (const p of allowedPaths) {
    baseline.set(p, fingerprintAllowedPath(cwd, p, { captureContent: true }));
  }
  return baseline;
}

export function computeDirtyPathDiff(
  cwd: string,
  allowedPaths: readonly string[],
  baseline: Map<string, AllowedPathFingerprint>,
): { actualChangedPaths: string[]; actualDiffHash: string } {
  const changedEntries: Array<{ path: string; sha256: string }> = [];
  for (const p of allowedPaths) {
    const before = baseline.get(p) ?? { exists: false, size: 0, sha256: '' };
    const after = fingerprintAllowedPath(cwd, p);
    const changed =
      before.exists !== after.exists ||
      before.size !== after.size ||
      before.sha256 !== after.sha256;
    if (changed) {
      changedEntries.push({
        path: p,
        sha256: after.exists ? after.sha256 : 'deleted',
      });
    }
  }
  if (changedEntries.length === 0) {
    return { actualChangedPaths: [], actualDiffHash: '' };
  }
  changedEntries.sort((a, b) => a.path.localeCompare(b.path));
  const actualChangedPaths = changedEntries.map((e) => e.path);
  const hashInput = changedEntries.map((e) => `${e.path}:${e.sha256}`).join('\n');
  const actualDiffHash = createHash('sha256').update(hashInput, 'utf8').digest('hex');
  return { actualChangedPaths, actualDiffHash };
}

export interface DirtyRollbackOutcome {
  /** True only when every dirty path was restored and re-verified against the baseline. */
  ok: boolean;
  /** Paths written back to (or deleted for) their baseline state, in diff order. */
  rolledBackPaths: string[];
  /** Paths that could not be restored (missing/oversize snapshot, write failure, hash mismatch). */
  unrestorablePaths: string[];
  reason?: 'snapshot_unavailable' | 'write_failed' | 'sha256_mismatch';
}

/** Write `content` via a sibling temp file + rename so readers never see a partial file. */
function atomicWriteFileSync(absPath: string, content: Buffer): void {
  const dir = path.dirname(absPath);
  fs.mkdirSync(dir, { recursive: true });
  let mode: number | undefined;
  try {
    mode = fs.statSync(absPath).mode;
  } catch {
    mode = undefined;
  }
  const tmpPath = path.join(
    dir,
    `.${path.basename(absPath)}.rollback-${process.pid}-${Date.now().toString(36)}-${Math.random()
      .toString(36)
      .slice(2, 8)}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, content, mode === undefined ? undefined : { mode });
    fs.renameSync(tmpPath, absPath);
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      /* temp cleanup is best-effort */
    }
  }
}

/**
 * Restore every dirty allowed path to its pre-attempt baseline.
 *
 * - Baseline files with a `contentSnapshot` are rewritten atomically.
 * - Paths that did not exist before the attempt (created by the failed candidate) are deleted.
 * - Nothing is touched unless *all* dirty paths are restorable, so a failed rollback never
 *   leaves a mixed half-restored workspace (the caller keeps the 409 protection instead).
 * - After writing, each path is re-fingerprinted and compared with the baseline SHA-256.
 */
export function tryRollbackDirtyAllowedPaths(
  cwd: string,
  allowedPaths: readonly string[],
  baseline: Map<string, AllowedPathFingerprint>,
): DirtyRollbackOutcome {
  const { actualChangedPaths } = computeDirtyPathDiff(cwd, allowedPaths, baseline);
  if (actualChangedPaths.length === 0) {
    return { ok: true, rolledBackPaths: [], unrestorablePaths: [] };
  }

  const plan: Array<{ rawPath: string; absPath: string; baseline: AllowedPathFingerprint }> = [];
  const unrestorablePaths: string[] = [];
  for (const rawPath of actualChangedPaths) {
    const before = baseline.get(rawPath);
    const absPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
    if (!before) {
      unrestorablePaths.push(rawPath);
      continue;
    }
    if (before.exists) {
      if (!before.contentSnapshot) {
        // Oversize or non-regular file: no restorable snapshot was captured.
        unrestorablePaths.push(rawPath);
        continue;
      }
    } else {
      let isDirectory = false;
      try {
        isDirectory = fs.statSync(absPath).isDirectory();
      } catch {
        isDirectory = false;
      }
      if (isDirectory) {
        unrestorablePaths.push(rawPath);
        continue;
      }
    }
    plan.push({ rawPath, absPath, baseline: before });
  }

  if (unrestorablePaths.length > 0) {
    return { ok: false, rolledBackPaths: [], unrestorablePaths, reason: 'snapshot_unavailable' };
  }

  const rolledBackPaths: string[] = [];
  for (const item of plan) {
    try {
      if (item.baseline.exists) {
        atomicWriteFileSync(item.absPath, item.baseline.contentSnapshot as Buffer);
      } else if (fs.existsSync(item.absPath)) {
        fs.unlinkSync(item.absPath);
      }
    } catch {
      return {
        ok: false,
        rolledBackPaths,
        unrestorablePaths: [item.rawPath],
        reason: 'write_failed',
      };
    }
    rolledBackPaths.push(item.rawPath);
  }

  const mismatchedPaths: string[] = [];
  for (const item of plan) {
    const after = fingerprintAllowedPath(cwd, item.rawPath);
    if (after.exists !== item.baseline.exists || after.sha256 !== item.baseline.sha256) {
      mismatchedPaths.push(item.rawPath);
    }
  }
  if (mismatchedPaths.length > 0) {
    return { ok: false, rolledBackPaths, unrestorablePaths: mismatchedPaths, reason: 'sha256_mismatch' };
  }

  return { ok: true, rolledBackPaths, unrestorablePaths: [] };
}

export interface DirtyTargetEntry {
  taskId: string;
  dirtyPaths: string[];
  at: number;
}

export interface DirtyWriteGuardParams {
  /** Only write tasks (`delegate_heavy_subagent` && !readOnly) are guarded. */
  isWriteTask: boolean;
  cwd?: string;
  allowedPaths: readonly string[];
  /** Snapshot captured immediately before the candidate attempt. */
  baseline?: Map<string, AllowedPathFingerprint>;
  inflightKey?: string;
  taskId: string;
  nodeKey: string;
  dirtyTargets: Map<string, DirtyTargetEntry>;
  /**
   * Opt-in safe failover: try to restore the dirty paths to their baseline first.
   * Defaults to `false` so existing callers keep the hard 409 abort semantics.
   */
  autoRollback?: boolean;
  log: (line: string) => void;
  now: () => number;
}

/** Capture the pre-attempt target-file snapshot for a candidate attempt. */
export function captureCandidateBaseline(
  isWriteTask: boolean,
  cwd: string | undefined,
  allowedPaths: readonly string[],
): Map<string, AllowedPathFingerprint> | undefined {
  if (!isWriteTask || !cwd || allowedPaths.length === 0) return undefined;
  return captureAllowedPathsBaseline(cwd, allowedPaths);
}

export interface DirtyWriteGuardOutcome {
  /** Dirty paths restored to their baseline content; the caller may fail over seamlessly. */
  rolledBackPaths?: string[];
}

/**
 * Intercept fallback after a failed write candidate.
 *
 * - 0 changed files: returns silently so the caller can cool down and fall back.
 * - `autoRollback` enabled and every dirty path restorable: restores the baseline
 *   (deleting files the candidate created) and returns `{ rolledBackPaths }` so the
 *   next candidate starts from a clean workspace — no `DIRTY_WRITE_ABORTED`.
 * - Otherwise throws `DIRTY_WRITE_ABORTED` (status 409) and locks `dirtyTargets`.
 */
export function guardDirtyWriteBeforeFallback(
  params: DirtyWriteGuardParams,
): DirtyWriteGuardOutcome | undefined {
  const {
    isWriteTask,
    cwd,
    allowedPaths,
    baseline,
    inflightKey,
    taskId,
    nodeKey,
    dirtyTargets,
    autoRollback,
    log,
    now,
  } = params;
  if (!isWriteTask || !cwd || !baseline || allowedPaths.length === 0) return undefined;
  const { actualChangedPaths, actualDiffHash } = computeDirtyPathDiff(cwd, allowedPaths, baseline);
  const dirtyPaths = actualChangedPaths;
  if (dirtyPaths.length === 0) return undefined;
  let rollbackFailure: DirtyRollbackOutcome | undefined;
  if (autoRollback) {
    const rollback = tryRollbackDirtyAllowedPaths(cwd, allowedPaths, baseline);
    if (rollback.ok) {
      log(
        `rolled_back_dirty_writes: candidate_safe_failover (${rollback.rolledBackPaths.join(', ') || 'none'})`,
      );
      return { rolledBackPaths: [...rollback.rolledBackPaths] };
    }
    rollbackFailure = rollback;
    log(
      `rollback_failed_keep_409: ${rollback.reason ?? 'unknown'} (${rollback.unrestorablePaths.join(', ') || 'none'})`,
    );
  }
  if (inflightKey) {
    dirtyTargets.set(inflightKey, { taskId, dirtyPaths: [...dirtyPaths], at: now() });
  }
  log(`aborted_fallback: dirty_writes_detected (${dirtyPaths.join(', ')})`);
  throw new TaskManagerError(
    'DIRTY_WRITE_ABORTED',
    `Candidate ${nodeKey} modified allowed paths before failing (${dirtyPaths.join(', ')}); fallback to the next provider was aborted to avoid blind writes.`,
    {
      status: 409,
      details: {
        dirtyPaths,
        actualChangedPaths: dirtyPaths,
        actualDiffHash,
        partialWriteState: 'dirty_modified',
        failed_candidate: nodeKey,
        ...(rollbackFailure
          ? {
              autoRollbackAttempted: true,
              rollbackFailureReason: rollbackFailure.reason ?? 'unknown',
              unrestorablePaths: rollbackFailure.unrestorablePaths,
            }
          : {}),
      },
    },
  );
}

// ───────────────────────────── Error / fallback helpers ─────────────────────────────

export function pickThinking(source: unknown): string | undefined {
  if (!source || typeof source !== 'object') return undefined;
  const record = source as Record<string, unknown>;
  for (const key of ['thinking', 'thinkingText', 'reasoning_content', 'reasoningContent']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

export function metaFooter(result: TaskResult): string {
  return `\n[subagent_meta: task_id="${result.taskId}" | session_id="${result.sessionId}" | provider="${result.provider}" | model="${result.model}" | spent="${result.spent}" | pass session_id to refine]`;
}

export function formatSpent(provider: string, model: ProviderModelSpec, input: number, output: number): string {
  const inRate = model.price_per_1m_in;
  const outRate = model.price_per_1m_out;
  if (inRate === undefined && outRate === undefined) return model.is_free ? 'free' : 'n/a';
  const usd = ((inRate ?? 0) * input + (outRate ?? 0) * output) / 1_000_000;
  return `$${usd.toFixed(4)}`;
}

export function errorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as { status?: unknown; statusCode?: unknown; code?: unknown };
  if (typeof candidate.status === 'number') return candidate.status;
  if (typeof candidate.statusCode === 'number') return candidate.statusCode;
  if (typeof candidate.code === 'string' && /^\d{3}$/.test(candidate.code)) return Number(candidate.code);
  return undefined;
}

export function isFatalError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { fatal?: unknown; circuitBroken?: unknown };
  return candidate.fatal === true || candidate.circuitBroken === true;
}

export const DEFAULT_FALLBACK_ON = ['rate_limit', 'quota', 'error', 'timeout', 'context'];
export const MAX_RELAY_CANDIDATES = 12;

export interface FallbackClassification {
  kind: string;
  retryAfterSec?: number;
}

export function classifyFallbackError(error: unknown): FallbackClassification {
  const e = (error ?? {}) as {
    status?: number;
    statusCode?: number;
    code?: string;
    name?: string;
    message?: string;
    retryAfterSec?: number;
    errorCategory?: string;
  };
  const status =
    typeof e.status === 'number'
      ? e.status
      : typeof e.statusCode === 'number'
        ? e.statusCode
        : undefined;
  const code = typeof e.code === 'string' ? e.code : '';
  const message = typeof e.message === 'string' ? e.message : '';
  const retryAfterSec = typeof e.retryAfterSec === 'number' ? e.retryAfterSec : undefined;

  if (error instanceof TraeWorkerError) {
    switch (code) {
      case 'QUOTA_EXHAUSTED':
      case 'RATE_LIMITED':
      case 'COOLDOWN':
        return {
          kind: code === 'QUOTA_EXHAUSTED' ? 'quota_exhausted' : '429',
          ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
        };
      case 'TIMEOUT':
        return { kind: 'timeout', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
      case 'BRIDGE_UNAVAILABLE':
      case 'CDP_UNAVAILABLE':
      case 'TARGET_NOT_FOUND':
      case 'DISPATCH_FAILED':
      case 'LAUNCH_FAILED':
        return { kind: '503', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
      default:
        return { kind: 'error', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
    }
  }

  if (error instanceof CliSubagentError) {
    if (e.errorCategory === 'quota_exhausted' || code === 'QUOTA_EXHAUSTED') {
      return { kind: 'quota_exhausted', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
    }
    if (code === 'TIMEOUT' || /timed? ?out/i.test(message)) {
      return { kind: 'timeout', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
    }
    if (
      e.errorCategory === 'model_rate_limited' ||
      /rate[_ ]?limit|too many requests|\b429\b/i.test(message)
    ) {
      return { kind: '429', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
    }
    if (e.errorCategory === 'context_overflow' || /context (window|length)|too many tokens/i.test(message)) {
      return { kind: 'context', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
    }
    if (e.errorCategory === 'network_error') {
      return { kind: 'network', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
    }
    if (/quota[_ ]?exhausted|credits?\s+exhausted|quota[_\s-]?balance[_\s-]?exhausted|insufficient[_ ]?(balance|quota|credits)|额度(?:已)?用尽|余额不足/i.test(message)) {
      return { kind: 'quota_exhausted', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
    }
    return { kind: 'error', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
  }

  // A2b: API/generic provider errors reuse fallbackRouter's canonical classifier so
  // ECONNREFUSED/fetch failed/404/tool-unsupported 400 get the 6h model quarantine,
  // while timeouts and generic 400 context errors stay non-quarantined.
  if (isModelUnavailableError(error)) {
    return { kind: '503', retryAfterSec: MODEL_QUARANTINE_COOLDOWN_SEC };
  }
  const routed = classifyError(error);
  if (routed.kind !== 'error') {
    const effectiveRetryAfterSec =
      routed.retryAfterSec !== undefined ? routed.retryAfterSec : retryAfterSec;
    return {
      kind: routed.kind,
      ...(effectiveRetryAfterSec !== undefined ? { retryAfterSec: effectiveRetryAfterSec } : {}),
    };
  }
  if (/econnreset|etimedout|enotfound|eai_again|socket\s+hang\s+up|network\s+error|connection\s+(?:reset|closed)/i.test(message)) {
    return { kind: 'network', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
  }
  return { kind: 'error', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
}

export const UPSTREAM_ERROR_HINT =
  'Upstream provider error (not a Hub route error); do not retry immediately; check provider cooldown/model or switch provider.';

export function upstreamStatusOf(error: unknown, details: Record<string, unknown>): number | undefined {
  const candidate = (error ?? {}) as { status?: unknown; statusCode?: unknown };
  for (const value of [candidate.status, candidate.statusCode, details.upstream_status]) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

export function isUpstreamProviderError(
  error: unknown,
  details: Record<string, unknown>,
  rawCode: unknown,
): boolean {
  if (error instanceof ApiAgentError || error instanceof CliSubagentError) return true;
  if (typeof details.upstream_status === 'number') return true;
  return rawCode === 'http' || rawCode === 'CLI_FAILED';
}

export interface TerminalTaskFailure {
  code: 'MAX_TURNS_EXCEEDED' | 'APPROVAL_REQUIRED';
  kind: 'max_turns' | 'permission_required';
  message: string;
}

export function classifyTerminalTaskError(error: unknown): TerminalTaskFailure | null {
  const e = (error ?? {}) as { code?: unknown; errorCategory?: unknown; message?: unknown };
  const code = typeof e.code === 'string' ? e.code : '';
  const category = typeof e.errorCategory === 'string' ? e.errorCategory : '';
  const message = typeof e.message === 'string' ? e.message : String(error ?? '');
  if (code === 'MAX_TURNS_EXCEEDED' || category === 'max_turns' || isMaxTurnsErrorText(message)) {
    return {
      code: 'MAX_TURNS_EXCEEDED',
      kind: 'max_turns',
      message: /max\s*[_-]?turns?/i.test(message)
        ? message
        : message
          ? `Max turns exceeded: ${message}`
          : 'Max turns exceeded.',
    };
  }
  if (
    code === 'APPROVAL_REQUIRED' ||
    category === 'permission_required' ||
    isNonInteractivePermissionErrorText(message)
  ) {
    return {
      code: 'APPROVAL_REQUIRED',
      kind: 'permission_required',
      message: message || 'Non-interactive approval or permission required.',
    };
  }
  return null;
}

export function canonicalFallbackToken(token: string): string {
  const t = token.trim().toLowerCase();
  switch (t) {
    case '429':
    case 'rate_limit':
    case 'rate-limit':
    case 'ratelimit':
      return '429';
    case 'quota_exhausted':
    case 'quota':
    case 'quota-exhausted':
      return 'quota_exhausted';
    case 'network':
    case 'network_error':
    case 'network-error':
      return '503';
    case '503':
    case 'server_error':
    case 'server-error':
    case 'error':
      return '503';
    case 'timeout':
    case 'timed_out':
    case 'timed-out':
      return 'timeout';
    default:
      return t;
  }
}

export function shouldFallback(kind: string, fallbackOn: string[]): boolean {
  const canonicalKind = canonicalFallbackToken(kind);
  const normalized = fallbackOn.map(canonicalFallbackToken);
  if (normalized.includes(canonicalKind)) return true;
  if (canonicalKind === 'quota_exhausted' && normalized.includes('429')) return true;
  return false;
}

export function defaultCooldownSec(kind: string): number {
  switch (canonicalFallbackToken(kind)) {
    case 'quota_exhausted': return 600;
    case '429': return 120;
    case 'timeout': return 30;
    case '503': return 60;
    default: return 60;
  }
}

export const FAILURE_STREAK_DECAY_MS = 30 * 60 * 1000;
export const MAX_FALLBACK_FAILURES_PER_TASK = 4;
export const MIN_FALLBACK_REMAINING_MS = 15_000;

export function computeExponentialCooldownSec(kind: string, consecutiveFailures: number): number {
  const base = defaultCooldownSec(kind);
  const token = canonicalFallbackToken(kind);
  if (consecutiveFailures <= 1) return base;
  if (token === 'quota_exhausted') {
    return consecutiveFailures === 2 ? 1200 : 1800;
  }
  if (token === '429') {
    return consecutiveFailures === 2 ? 300 : 900;
  }
  if (consecutiveFailures === 2) {
    return Math.min(900, Math.max(300, base * 5));
  }
  return 900;
}

export const DISPATCH_GUARD_CODES = new Set([
  'PATH_LOCKED',
  'DUPLICATE_INFLIGHT',
  'DIRTY_PATHS_UNVERIFIED',
  'HUB_SATURATED',
  'SESSION_CIRCUIT_OPEN',
]);

// ───────────────────────────── Run-orchestration helpers ─────────────────────────────

export function collectAvailableProviders(params: {
  store: HubStateStore;
  cliReady: boolean;
  resolveSourceIdForProvider: (
    provider: ProviderConfig | undefined,
    providerId?: string,
  ) => WorkbuddySourceId | undefined;
}): string[] {
  const { store, cliReady, resolveSourceIdForProvider } = params;
  try {
    const state = store.getState();
    const configs = store.getConfigs();
    let visible: { id: string; configured?: boolean }[] | undefined;
    try {
      visible = store.getVisibleProviders();
    } catch {
      visible = undefined;
    }
    const visibleConfigured = new Map<string, boolean>();
    if (Array.isArray(visible)) {
      for (const item of visible) {
        if (item && typeof item.id === 'string') {
          visibleConfigured.set(item.id, item.configured !== false);
        }
      }
    }
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (id: string) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      out.push(id);
    };
    for (const provider of configs.providers.providers) {
      if (isProviderDisabled(state, provider.id)) continue;
      const sourceId = resolveSourceIdForProvider(provider, provider.id);
      const providerIsCli =
        Boolean(sourceId) ||
        provider.driver === 'cli_subagent' ||
        normalizeWorkbuddySourceId(provider.id) !== null;
      if (providerIsCli) {
        if (isQoderTraeProviderId(provider.id)) {
          if (visibleConfigured.size > 0 && visibleConfigured.get(provider.id) === false) continue;
          add(provider.id);
          continue;
        }
        if (!cliReady) continue;
        const canonical = sourceId ?? normalizeWorkbuddySourceId(provider.id) ?? WORKBUDDY_SOURCE_CN;
        const wb =
          resolveWorkbuddySourceState(state, canonical) ??
          (canonical === WORKBUDDY_SOURCE_CN ? state.workbuddy : undefined);
        if (wb && wb.enabled === false) continue;
        if (isWorkbuddySourceDisabled(state, canonical, provider.id)) continue;
        if (isWorkbuddySourceUnavailable(state, canonical)) continue;
        add(canonical);
      } else {
        if (visibleConfigured.size > 0 && visibleConfigured.get(provider.id) === false) continue;
        add(provider.id);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function dedupeAndInterleaveCandidates(
  selected: Candidate[],
  resolveSourceIdForProvider: (
    provider: ProviderConfig | undefined,
    providerId?: string,
  ) => WorkbuddySourceId | undefined,
): Candidate[] {
  const seenCandidates = new Set<string>();
  const deduped: Candidate[] = [];
  for (const candidate of selected) {
    if (!candidate || !candidate.provider || !candidate.model) continue;
    const sourceId =
      (candidate.workbuddySource ? normalizeWorkbuddySourceId(candidate.workbuddySource) : undefined) ??
      resolveSourceIdForProvider(candidate.provider, candidate.provider.id);
    const key = sourceId ? `${sourceId}:${candidate.model.id}` : candidate.nodeKey;
    if (seenCandidates.has(key)) continue;
    seenCandidates.add(key);
    deduped.push(candidate);
  }
  // Interleave candidates across providers (round-robin, up to 2 per provider
  // on the first pass) so one provider with dozens of models cannot monopolize
  // MAX_RELAY_CANDIDATES and starve healthy fallback providers.
  const candidates: Candidate[] = [];
  const perProviderQueues = new Map<string, Candidate[]>();
  const providerOrder: string[] = [];
  for (const candidate of deduped) {
    const pid = candidate.provider.id;
    let queue = perProviderQueues.get(pid);
    if (!queue) {
      queue = [];
      perProviderQueues.set(pid, queue);
      providerOrder.push(pid);
    }
    queue.push(candidate);
  }
  const MAX_PER_PROVIDER_PRIMARY = 2;
  for (let round = 0; round < MAX_PER_PROVIDER_PRIMARY && candidates.length < MAX_RELAY_CANDIDATES; round += 1) {
    for (const pid of providerOrder) {
      if (candidates.length >= MAX_RELAY_CANDIDATES) break;
      const queue = perProviderQueues.get(pid);
      const next = queue?.shift();
      if (next) candidates.push(next);
    }
  }
  while (candidates.length < MAX_RELAY_CANDIDATES) {
    let progressed = false;
    for (const pid of providerOrder) {
      if (candidates.length >= MAX_RELAY_CANDIDATES) break;
      const queue = perProviderQueues.get(pid);
      const next = queue?.shift();
      if (next) {
        candidates.push(next);
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  return candidates;
}

export function applyFailureCooldown(params: {
  store: HubStateStore;
  failureStreaks: Map<string, { count: number; lastFailedAt: number }>;
  now: () => number;
  taskId: string;
  getLastError: () => unknown;
  key: string;
  kind: string;
  overrideRetryAfterSec?: number;
  providerScopeId?: string;
}): { cooldownSec: number; consecutiveFailures: number; until: string } {
  const {
    store,
    failureStreaks,
    now,
    taskId,
    getLastError,
    key,
    kind,
    overrideRetryAfterSec,
    providerScopeId,
  } = params;
  const nowMs = now();
  const prev = failureStreaks.get(key);
  const count =
    prev && nowMs - prev.lastFailedAt <= FAILURE_STREAK_DECAY_MS ? prev.count + 1 : 1;
  failureStreaks.set(key, { count, lastFailedAt: nowMs });
  const cooldownSec =
    typeof overrideRetryAfterSec === 'number' &&
    Number.isFinite(overrideRetryAfterSec) &&
    overrideRetryAfterSec > 0
      ? overrideRetryAfterSec
      : computeExponentialCooldownSec(kind, count);
  const until = iso(nowMs + cooldownSec * 1000);
  const payload = {
    until,
    reason: kind,
    retryAfterSec: cooldownSec,
    consecutiveFailures: count,
    lastFailedAt: iso(nowMs),
  };
  store.setCooldown(key, payload);
  if (providerScopeId) {
    store.setCooldown(`${providerScopeId}:*`, payload);
  }
  const availProviderId = providerScopeId || key.split(':')[0];
  const failedModelId = key.includes(':') ? key.slice(key.indexOf(':') + 1) : undefined;
  if (availProviderId) {
    store.recordProviderFailure(availProviderId, getLastError() ?? kind, {
      fallbackKind: kind,
      retryAfterSec: overrideRetryAfterSec,
      taskId,
      ...(failedModelId ? { modelId: failedModelId } : {}),
    });
  }
  return { cooldownSec, consecutiveFailures: count, until };
}

export interface PinnedNoFailoverParams {
  store: HubStateStore;
  log: (taskId: string, line: string) => void;
  telemetry?: SubagentTelemetry;
  taskId: string;
  activityId: string;
  now: () => number;
  buildErrorDetails: (extra?: Record<string, unknown>) => Record<string, unknown>;
  error: unknown;
  nodeKey: string;
  kind: string;
  overrideRetryAfterSec?: number;
  overrideCode?: string;
  extraDetails?: Record<string, unknown>;
}

export function throwPinnedNoFailover(params: PinnedNoFailoverParams): never {
  const {
    store,
    log,
    telemetry,
    taskId,
    activityId,
    now,
    buildErrorDetails,
    error,
    nodeKey,
    kind,
    overrideRetryAfterSec,
    overrideCode,
    extraDetails,
  } = params;
  const retryAfterSec =
    typeof overrideRetryAfterSec === 'number' && Number.isFinite(overrideRetryAfterSec) && overrideRetryAfterSec > 0
      ? overrideRetryAfterSec
      : defaultCooldownSec(kind);
  const until = iso(now() + retryAfterSec * 1000);
  store.setCooldown(nodeKey, { until, reason: kind, retryAfterSec });
  const failedProviderId = nodeKey.split(':')[0];
  const failedModelId = nodeKey.includes(':') ? nodeKey.slice(nodeKey.indexOf(':') + 1) : undefined;
  if (failedProviderId) {
    store.recordProviderFailure(failedProviderId, error, {
      fallbackKind: kind,
      retryAfterSec,
      taskId,
      ...(failedModelId ? { modelId: failedModelId } : {}),
    });
  }
  log(taskId, `cooldown: ${nodeKey} (${kind})`);
  telemetry?.updateActivity(activityId, { retryIncrement: 1 });
  const rawCode =
    typeof (error as { code?: unknown } | null)?.code === 'string'
      ? (error as { code: string }).code.trim()
      : '';
  const status = errorStatus(error);
  const genericCode =
    rawCode && !['http', 'error', 'ApiAgentError', 'CliSubagentError'].includes(rawCode) ? rawCode : '';
  const code =
    overrideCode ||
    genericCode ||
    (kind === '429'
      ? 'UPSTREAM_HTTP_429'
      : kind === 'quota_exhausted'
        ? 'QUOTA_EXHAUSTED'
        : rawCode || 'PINNED_PROVIDER_FAILED');
  const message = error instanceof Error ? error.message : String(error);
  throw new TaskManagerError(code, message, {
    status:
      code === 'WORKBUDDY_PROFILE_BUSY' || code === 'CLI_PROFILE_BUSY'
        ? 409
        : kind === '429' || kind === 'quota_exhausted'
          ? 429
          : status && status >= 400
            ? status
            : 503,
    details: {
      ...buildErrorDetails({ failed_candidate: nodeKey }),
      ...(extraDetails ?? {}),
      errorCode: code,
      retryAfterSec,
      retryAfterMs: retryAfterSec * 1000,
      failure_kind: kind,
    },
  });
}

export interface PlanDecisionLike {
  rejectedCode?: string;
  reason?: string;
  hint?: string;
  target?: string;
  providerId?: string;
  modelId?: string;
}

export function throwPlanRejected(params: {
  decision: PlanDecisionLike;
  buildErrorDetails: (extra?: Record<string, unknown>) => Record<string, unknown>;
}): never {
  const { decision, buildErrorDetails } = params;
  const baseDetails = buildErrorDetails({
    target: decision.target,
    ...(decision.providerId ? { provider: decision.providerId } : {}),
    ...(decision.modelId ? { model: decision.modelId } : {}),
  });
  if (decision.rejectedCode === 'SOLO_MODE_ACTIVE') {
    throw new TaskManagerError(
      'SOLO_MODE_ACTIVE',
      decision.reason || 'Solo mode is active; subagent dispatch is forbidden.',
      {
        status: 409,
        details: {
          ...baseDetails,
          hint: decision.hint ?? 'Switch the Subject Harness architecture away from Solo to dispatch subagents.',
        },
      },
    );
  }
  if (decision.rejectedCode === 'ARCHITECTURE_MODE_BLOCKED') {
    throw new TaskManagerError(
      'ARCHITECTURE_MODE_BLOCKED',
      decision.reason || 'Architecture mode blocks subagent dispatch.',
      {
        status: 409,
        details: {
          ...baseDetails,
          hint:
            decision.hint ??
            'Enable subagent dispatch in the Custom architecture rule, or switch architecture mode.',
        },
      },
    );
  }
  if (decision.rejectedCode === 'ARCHITECTURE_TIER_NOT_ALLOWED') {
    throw new TaskManagerError(
      'ARCHITECTURE_TIER_NOT_ALLOWED',
      decision.reason || 'Requested tier is not allowed by the Custom architecture rule.',
      {
        status: 422,
        details: {
          ...baseDetails,
          hint: decision.hint ?? 'Use one of the tiers allowed by the Custom architecture rule.',
        },
      },
    );
  }
  if (decision.rejectedCode === 'CLI_NOT_CONFIGURED') {
    throw new TaskManagerError('CLI_NOT_CONFIGURED', CLI_NOT_CONFIGURED, {
      status: 409,
      details: baseDetails,
    });
  }
  if (decision.rejectedCode === 'CONTEXT_TOO_LARGE') {
    throw new TaskManagerError(
      'CONTEXT_TOO_LARGE',
      decision.reason || 'Request exceeds the context window of all available candidates',
      {
        status: 422,
        details: buildErrorDetails({
          target: decision.target,
          failure_kind: 'context_too_large',
        }),
      },
    );
  }
  if (decision.rejectedCode === 'DEEPSEEK_SUBAGENT_FORBIDDEN') {
    throw new TaskManagerError(
      'DEEPSEEK_SUBAGENT_FORBIDDEN',
      decision.reason || 'DeepSeek providers are forbidden for subagent dispatch.',
      { status: 422, details: baseDetails },
    );
  }
  throw new TaskManagerError(
    'NO_CANDIDATES',
    decision.reason || `No eligible provider for target "${decision.target}".`,
    { status: 422, details: baseDetails },
  );
}

export interface FinalizeRunFailureParams {
  error: unknown;
  store: HubStateStore;
  telemetry?: SubagentTelemetry;
  task: TaskSnapshot;
  patchTask: (taskId: string, patch: Partial<TaskSnapshot>) => void;
  log: (taskId: string, line: string) => void;
  now: () => number;
  aborted: boolean;
  watchdogReason?: 'DEADLINE_EXCEEDED' | 'STALL_TIMEOUT';
  effectiveDeadlineMs?: number;
  effectiveStallTimeoutMs?: number;
  allowedPathsBaseline?: Map<string, AllowedPathFingerprint>;
  trackedAllowedPaths: string[];
  requestCwd?: string;
  pathLockLease?: unknown;
  inflightKey?: string;
  dirtyTargets: Map<string, DirtyTargetEntry>;
  activityStarted: boolean;
  activityId: string;
  lastUsage?: { input: number; output: number; cached?: number; reasoning?: number };
  chosenContextWindow?: number;
  lastFailedKey?: string;
  demiurgeMode: boolean;
  sessionKey: string;
  recordDemiurgeFailure: (sessionId: string) => void;
  recordDemiurgeMetric: (metric: 'stallAborts', delta?: number) => void;
  buildErrorDetails: (extra?: Record<string, unknown>) => Record<string, unknown>;
}

/** Map a run failure into its final TaskManagerError and persist task failure state. */
export function finalizeRunFailure(params: FinalizeRunFailureParams): never {
  const {
    error,
    store,
    telemetry,
    task,
    patchTask,
    log,
    now,
    aborted,
    watchdogReason,
    effectiveDeadlineMs,
    effectiveStallTimeoutMs,
    allowedPathsBaseline,
    trackedAllowedPaths,
    requestCwd,
    pathLockLease,
    inflightKey,
    dirtyTargets,
    activityStarted,
    activityId,
    lastUsage,
    chosenContextWindow,
    lastFailedKey,
    demiurgeMode,
    sessionKey,
    recordDemiurgeFailure,
    recordDemiurgeMetric,
    buildErrorDetails,
  } = params;

  const message = error instanceof Error ? error.message : String(error);
  const errSessionId = error instanceof CliSubagentError ? error.sessionId : undefined;
  // Lazy import to avoid a runtime cycle with taskMetadata helpers.
  const failedContextUsage = buildFailureContextUsage(lastUsage, chosenContextWindow);
  patchTask(task.taskId, {
    status: aborted ? 'aborted' : 'failed',
    error: message,
    ...(errSessionId ? { sessionId: errSessionId } : {}),
    ...(failedContextUsage ? { contextUsage: failedContextUsage } : {}),
    thinkingUnavailableReason: THINKING_UNAVAILABLE_REASON,
    endedAt: iso(now()),
  });
  log(task.taskId, `${aborted ? 'aborted' : 'failed'}: ${message}`);

  if (activityStarted) {
    const usage = lastUsage;
    telemetry?.endActivity(activityId, {
      status: aborted ? 'aborted' : 'failed',
      ...(usage ? { inputTokens: usage.input, outputTokens: usage.output } : {}),
      ...(usage && typeof usage.cached === 'number' ? { cacheHitTokens: usage.cached } : {}),
      ...(usage && typeof usage.cached === 'number'
        ? { cacheMissTokens: Math.max(0, usage.input - usage.cached) }
        : {}),
      errorMessage: message,
    });
  }

  const computeFailureDirtyDetails = (markDirty: boolean): Record<string, unknown> => {
    if (!markDirty && !allowedPathsBaseline) return {};
    if (allowedPathsBaseline && requestCwd && trackedAllowedPaths.length > 0) {
      const { actualChangedPaths, actualDiffHash } = computeDirtyPathDiff(
        requestCwd,
        trackedAllowedPaths,
        allowedPathsBaseline,
      );
      const hasActualChanges = actualChangedPaths.length > 0;
      const dirtyPaths = hasActualChanges ? actualChangedPaths : [];
      if (markDirty && inflightKey && hasActualChanges) {
        dirtyTargets.set(inflightKey, {
          taskId: task.taskId,
          dirtyPaths,
          at: now(),
        });
      }
      return {
        actualChangedPaths,
        actualDiffHash,
        partialWriteState: hasActualChanges ? 'dirty_modified' : 'clean',
        dirtyPaths,
      };
    }
    if (markDirty) {
      // Without an allowed-paths baseline there is no verified on-disk change;
      // do not lock dirtyTargets when a failed task changed 0 files.
      return {
        actualChangedPaths: [],
        actualDiffHash: '',
        partialWriteState: 'clean',
        dirtyPaths: [],
      };
    }
    return {};
  };

  if (error instanceof TaskManagerError) {
    const errorCode = (error as { code?: unknown }).code;
    const countsForCircuit =
      demiurgeMode &&
      !isModelUnavailableError(error) &&
      !(typeof errorCode === 'string' && DISPATCH_GUARD_CODES.has(errorCode));
    if (countsForCircuit) recordDemiurgeFailure(sessionKey);
    const shouldMarkDirty = Boolean(pathLockLease && inflightKey && (aborted || watchdogReason));
    const failurePathDetails = computeFailureDirtyDetails(shouldMarkDirty);
    if (watchdogReason) {
      const wdCode = watchdogReason;
      const wdMessage =
        wdCode === 'STALL_TIMEOUT'
          ? `Task stalled: no progress for ${effectiveStallTimeoutMs ?? 0}ms; aborted (STALL_TIMEOUT).`
          : `Task exceeded deadline ${effectiveDeadlineMs ?? 0}ms; aborted (DEADLINE_EXCEEDED).`;
      if (wdCode === 'STALL_TIMEOUT') recordDemiurgeMetric('stallAborts');
      throw new TaskManagerError(wdCode, wdMessage, {
        status: 504,
        details: {
          ...buildErrorDetails(),
          ...failurePathDetails,
          ...(effectiveDeadlineMs !== undefined ? { deadlineMs: effectiveDeadlineMs } : {}),
          ...(effectiveStallTimeoutMs !== undefined ? { stallTimeoutMs: effectiveStallTimeoutMs } : {}),
          hint: 'Do not retry blindly; check task status / partial writes before resuming or fall back to solo.',
        },
      });
    }
    throw new TaskManagerError(error.code, error.message, {
      ...(error.status !== undefined ? { status: error.status } : {}),
      details: { ...(error.details ?? buildErrorDetails()), ...failurePathDetails },
    });
  }
  const rawCodeForCircuit = (error as { code?: unknown } | null)?.code;
  if (
    demiurgeMode &&
    !isModelUnavailableError(error) &&
    !(typeof rawCodeForCircuit === 'string' && DISPATCH_GUARD_CODES.has(rawCodeForCircuit))
  ) {
    recordDemiurgeFailure(sessionKey);
  }
  const shouldMarkGenericDirty = Boolean(pathLockLease && inflightKey && (aborted || watchdogReason));
  const genericPathDetails = computeFailureDirtyDetails(shouldMarkGenericDirty);
  if (watchdogReason) {
    const wdCode = watchdogReason;
    const wdMessage =
      wdCode === 'STALL_TIMEOUT'
        ? `Task stalled: no progress for ${effectiveStallTimeoutMs ?? 0}ms; aborted (STALL_TIMEOUT).`
        : `Task exceeded deadline ${effectiveDeadlineMs ?? 0}ms; aborted (DEADLINE_EXCEEDED).`;
    if (wdCode === 'STALL_TIMEOUT') recordDemiurgeMetric('stallAborts');
    throw new TaskManagerError(wdCode, wdMessage, {
      status: 504,
      details: {
        ...buildErrorDetails(),
        ...genericPathDetails,
        ...(effectiveDeadlineMs !== undefined ? { deadlineMs: effectiveDeadlineMs } : {}),
        ...(effectiveStallTimeoutMs !== undefined ? { stallTimeoutMs: effectiveStallTimeoutMs } : {}),
        hint: 'Do not retry blindly; check task status / partial writes before resuming or fall back to solo.',
      },
    });
  }
  const rawDetails = (error as { details?: unknown } | null)?.details;
  const extraDetails =
    rawDetails && typeof rawDetails === 'object' && !Array.isArray(rawDetails)
      ? (rawDetails as Record<string, unknown>)
      : {};
  const rawCode = (error as { code?: unknown } | null)?.code;
  const code =
    typeof rawCode === 'string' && rawCode.trim()
      ? rawCode
      : error instanceof Error && error.name
        ? error.name
        : 'TASK_FAILED';
  const status = errorStatus(error);
  if (isUpstreamProviderError(error, extraDetails, rawCode)) {
    const upstreamStatus = upstreamStatusOf(error, extraDetails);
    const normalizedCode =
      rawCode === 'http' && upstreamStatus !== undefined
        ? `UPSTREAM_HTTP_${upstreamStatus}`
        : typeof rawCode === 'string' && rawCode.trim()
          ? rawCode.trim()
          : 'UPSTREAM_ERROR';
    const retryable =
      upstreamStatus === 429 ||
      upstreamStatus === 503 ||
      rawCode === 'rate_limit' ||
      rawCode === 'quota_exhausted' ||
      rawCode === 'timeout';
    const baseDetails = buildErrorDetails();
    const extraTried = Array.isArray(extraDetails.tried_candidates)
      ? extraDetails.tried_candidates.filter((item): item is string => typeof item === 'string')
      : [];
    const baseTried = Array.isArray(baseDetails.tried_candidates)
      ? baseDetails.tried_candidates.filter((item): item is string => typeof item === 'string')
      : [];
    const triedFromDetails = extraTried.length ? extraTried : baseTried;
    const triedLast =
      triedFromDetails.length && typeof triedFromDetails[triedFromDetails.length - 1] === 'string'
        ? triedFromDetails[triedFromDetails.length - 1]
        : undefined;
    const failedCandidate =
      typeof extraDetails.failed_candidate === 'string' && extraDetails.failed_candidate
        ? extraDetails.failed_candidate
        : triedLast || lastFailedKey;
    const triedCandidatesForError = [
      ...new Set([
        ...baseTried,
        ...extraTried,
        ...(failedCandidate ? [failedCandidate] : []),
      ]),
    ];
    const availableProviders = Array.isArray(extraDetails.available_providers)
      ? extraDetails.available_providers
      : baseDetails.available_providers;
    const isApiWriteConvergence =
      normalizedCode === 'API_MAX_TURNS_NO_CHANGES' || normalizedCode === 'TOOLS_UNSUPPORTED';
    throw new TaskManagerError(normalizedCode, message, {
      status: isApiWriteConvergence ? 422 : retryable ? 503 : 502,
      details: {
        ...baseDetails,
        ...extraDetails,
        ...genericPathDetails,
        ...(failedCandidate ? { failed_candidate: failedCandidate } : {}),
        tried_candidates: triedCandidatesForError,
        available_providers: availableProviders,
        failure_kind: isApiWriteConvergence ? 'api_write_convergence' : 'api/network',
        ...(upstreamStatus !== undefined ? { upstream_status: upstreamStatus } : {}),
        ...(isApiWriteConvergence
          ? { hint: 'The API worker made zero verified file changes or lacks tool-calling support; no fallback candidate remained.' }
          : { hint: UPSTREAM_ERROR_HINT }),
      },
    });
  }
  throw new TaskManagerError(code, message, {
    ...(status !== undefined ? { status } : {}),
    details: { ...buildErrorDetails(), ...extraDetails, ...genericPathDetails },
  });
}

// Re-exported here to keep fallbackGuard free of taskMetadata runtime cycles.
function buildFailureContextUsage(
  usage: { input: number; output: number } | undefined,
  contextWindow: number | undefined,
): ReturnType<typeof buildTaskContextUsage> {
  return buildTaskContextUsage(usage, contextWindow);
}

// ───────────────────────────── Shared execution context types ─────────────────────────────

export interface RunRequest {
  prompt: string;
  context?: string;
  files?: string[];
  tier?: string;
  engine?: string;
  thinking_level?: import('../types').ThinkingLevel;
  permission_mode?: string;
  cwd?: string;
  workbuddy_model?: string;
  session_id?: string;
  routing_session_id?: string;
  messages?: ContextMessage[];
  compaction?: Partial<ContextCompactionConfig>;
  maxTurns?: number;
  architecturePromptApplied?: boolean;
  signal?: AbortSignal;
  resumeTaskId?: string;
  allowedPaths?: string[];
  deadlineMs?: number;
  stallTimeoutMs?: number;
  acknowledgeDirty?: boolean;
  pinnedProviderId?: string;
  disableInternalFailover?: boolean;
  swarm?: LocalToolSwarmBridge;
  excludeIdeProviders?: boolean;
  webAccess?: boolean;
  webMode?: 'fetch' | 'browser' | 'auth_browser';
  readOnly?: boolean;
  writeDomain?: string;
}

export interface CandidateLoopState {
  triedCandidates: string[];
  skippedReasons: string[];
  contextWindowFloor?: number;
  contextFailure?: { nodeKey: string; contextWindow: number };
  lastError: unknown;
  failedProvidersInTask: Set<string>;
  fallbackFailuresInTask: number;
  /** Per-candidate failures recorded when the loop falls back to a next candidate. */
  failedAttempts?: TaskFailedAttempt[];
  lastFailedKey?: string;
  lastUsage?: { input: number; output: number; cached?: number; reasoning?: number };
  lastThinking?: string;
  lastCostUsd?: number;
  lastCostCny?: number;
  lastCreditsSpent?: number;
  chosenProviderId?: string;
  chosenModelId?: string;
  chosenContextWindow?: number;
  /** Detailed execution telemetry captured from apiAgent/CLI for RouterMemoryMiddleware. */
  initialInputTokens?: number;
  peakContextTokens?: number;
  turnsUsed?: number;
  toolCallsCount?: number;
  toolErrorCount?: number;
  toolSchemaErrorCount?: number;
  emptySearchCount?: number;
  repeatedCallCount?: number;
  compactionCount?: number;
  toolTruncationCount?: number;
  modifiedFilesCount?: number;
}

export interface DecisionLike {
  modelId?: string;
  warning?: string;
  tier?: string;
  providerId?: string;
  target?: string;
  reason?: string;
}

export type CandidateAttemptOutcome = { type: 'result'; result: TaskResult } | { type: 'continue' };

export interface ExecutorSharedContext {
  // Manager services
  store: HubStateStore;
  quota: QuotaManager;
  profileLock: WorkbuddyProfileLock;
  hubDir?: string;
  cliReady: boolean;
  cliBinary?: ResolvedCliBinary;
  runCliTask: typeof runCliSubagentTask;
  runQoderTraeTask: typeof runQoderTraeCliTask;
  traeWorker?: TraeWorkerManager;
  providerAccounts?: ProviderAccountStore;
  resolveDeps: ResolveDeps;
  fetchImpl?: typeof fetch;
  summarize?: SemanticSummarizer;
  compaction?: Partial<ContextCompactionConfig>;
  telemetry?: SubagentTelemetry;
  now: () => number;
  workbuddyModels?: WorkbuddyModelsManager;
  workbuddyModelsBySource?: Partial<Record<WorkbuddySourceId, WorkbuddyModelsManager>>;
  failureStreaks: Map<string, { count: number; lastFailedAt: number }>;
  dirtyTargets: Map<string, DirtyTargetEntry>;
  // Manager helpers
  getEffectiveCompaction: (override?: Partial<ContextCompactionConfig>) => ContextCompactionConfig;
  log: (taskId: string, line: string) => void;
  patchTask: (taskId: string, patch: Partial<TaskSnapshot>) => void;
  recordWorkbuddyAuthFailure: (sourceId: WorkbuddySourceId, auth: WorkbuddyAuthInfo) => void;
  onLocalModelActivity?: (event: {
    phase: 'start' | 'end';
    key: string;
    providerId: string;
    modelId?: string;
    endpoint?: string;
  }) => void;
  resolveSourceIdForProvider: (
    provider: ProviderConfig | undefined,
    providerId?: string,
  ) => WorkbuddySourceId | undefined;
  // Run/task state
  tool: HubToolName;
  task: TaskSnapshot;
  request: RunRequest;
  effectivePrompt: string;
  context?: string;
  effectiveMaxTurns?: number;
  maxToolOutputChars?: number;
  timeoutMs?: number;
  fallbackOn: string[];
  pinnedMode: boolean;
  noInternalFailover: boolean;
  explicitSingleTarget: boolean;
  explicitLock: boolean;
  cliSingleLock: boolean;
  controller: AbortController;
  decision: DecisionLike;
  activityId: string;
  beginTelemetry: (providerId: string, modelId: string) => void;
  touchProgress: () => void;
  candidateWindow: (candidate: Candidate) => number;
  buildErrorDetails: (extra?: Record<string, unknown>) => Record<string, unknown>;
  contextTooLargeError: (failure: { nodeKey: string; contextWindow: number }) => TaskManagerError;
  throwPinnedNoFailover: (
    error: unknown,
    nodeKey: string,
    kind: string,
    overrideRetryAfterSec?: number,
    overrideCode?: string,
    extraDetails?: Record<string, unknown>,
  ) => never;
  recordFailureCooldown: (
    key: string,
    kind: string,
    overrideRetryAfterSec?: number,
    providerScopeId?: string,
  ) => { cooldownSec: number; consecutiveFailures: number; until: string };
  loop: CandidateLoopState;
  // Write-task dirty guard inputs
  isWriteTask: boolean;
  inflightKey?: string;
  allowedPaths: string[];
  webBridge?: LocalToolWebBridge;
}

export interface CandidateExecutionContext extends ExecutorSharedContext {
  candidates: Candidate[];
  candidate: Candidate;
  index: number;
  freshProvider: ProviderConfig;
  freshState: HubState;
  nodeKey: string;
  effectiveSourceId?: WorkbuddySourceId;
}

// ───────────────────────────── Candidate loop engine ─────────────────────────────

export interface CandidateLoopDeps {
  shared: ExecutorSharedContext;
  candidates: Candidate[];
  target: string;
  effectiveDeadlineMs?: number;
  initialNow: number;
  findDecisionProvider: (
    providers: readonly ProviderConfig[],
    providerId: string,
  ) => ProviderConfig | undefined;
  getRoutingModels: (nowMs: number) => WorkbuddyRoutingModelsInput | undefined;
  getDriver: (sourceId: WorkbuddySourceId) => unknown;
  runWorkbuddyCli: (ctx: CandidateExecutionContext) => Promise<CandidateAttemptOutcome>;
  runQoderTrae: (ctx: CandidateExecutionContext) => Promise<CandidateAttemptOutcome>;
  runIde: (ctx: CandidateExecutionContext) => Promise<CandidateAttemptOutcome>;
  runApi: (ctx: CandidateExecutionContext) => Promise<CandidateAttemptOutcome>;
}

/**
 * Shared candidate loop: pre-filters candidates, dispatches each attempt to the
 * matching driver executor, and handles exhaustion/context failures. Each driver
 * executor owns its own error/fallback/dirty-guard logic.
 */
export async function executeCandidateLoop(deps: CandidateLoopDeps): Promise<TaskResult> {
  const {
    shared,
    candidates,
    target,
    effectiveDeadlineMs,
    initialNow,
    findDecisionProvider,
    getRoutingModels,
    getDriver,
    runWorkbuddyCli,
    runQoderTrae,
    runIde,
    runApi,
  } = deps;
  const { task, controller, loop, explicitSingleTarget, buildErrorDetails, contextTooLargeError, cliReady } = shared;
  const candidateWindow = shared.candidateWindow;

  // Proactive busy-channel visibility: record busy WorkBuddy CLI profiles up front
  // so multi-candidate routing logs why a busy source is avoided even when an idle
  // provider earlier in the ranked list succeeds first.
  if (!explicitSingleTarget && cliReady) {
    try {
      const busyChannels = shared.profileLock.listBusy(shared.now());
      if (busyChannels.length > 0) {
        const busyByProvider = new Map<string, { holderTaskId: string }>();
        for (const channel of busyChannels) {
          if (channel.providerId) busyByProvider.set(channel.providerId, channel);
        }
        for (const candidate of candidates) {
          if (isQoderTraeProviderId(candidate.provider.id)) continue;
          const sourceId =
            shared.resolveSourceIdForProvider(candidate.provider, candidate.provider.id) ??
            (candidate.workbuddySource
              ? normalizeWorkbuddySourceId(candidate.workbuddySource)
              : undefined);
          if (!sourceId) continue;
          const busy =
            busyByProvider.get(sourceId) ?? busyByProvider.get(candidate.provider.id);
          if (!busy) continue;
          const reason = `skipped: ${sourceId}:${candidate.model.id} (profile_busy_avoided, holder=${busy.holderTaskId})`;
          shared.log(task.taskId, reason);
          loop.skippedReasons.push(reason);
        }
      }
    } catch {
      /* proactive busy scan is best-effort */
    }
  }

  for (let index = 0; index < candidates.length; index += 1) {
    if (controller.signal.aborted) {
      if (loop.lastError !== undefined) throw loop.lastError;
      throw new CliSubagentError('ABORTED', 'Task aborted.');
    }

    if (loop.fallbackFailuresInTask > 0 && !explicitSingleTarget) {
      if (loop.fallbackFailuresInTask >= MAX_FALLBACK_FAILURES_PER_TASK) {
        shared.log(
          task.taskId,
          `fallback stopped: reached max fallback attempts (${loop.fallbackFailuresInTask})`,
        );
        break;
      }
      if (effectiveDeadlineMs !== undefined) {
        const remainingMs = effectiveDeadlineMs - (shared.now() - initialNow);
        if (remainingMs < MIN_FALLBACK_REMAINING_MS) {
          shared.log(
            task.taskId,
            `fallback stopped: insufficient deadline budget (${Math.max(0, Math.round(remainingMs))}ms remaining)`,
          );
          break;
        }
      }
    }

    const candidate = candidates[index];
    if (loop.failedProvidersInTask.has(candidate.provider.id)) {
      loop.skippedReasons.push(`skipped: ${candidate.nodeKey} (provider_cooldown)`);
      continue;
    }
    const freshState = shared.store.getState();
    const freshConfigs = shared.store.getConfigs();
    const freshProvider =
      freshConfigs.providers.providers.find((p) => p.id === candidate.provider.id) ??
      findDecisionProvider(freshConfigs.providers.providers, candidate.provider.id) ??
      candidate.provider;
    const isQoderTraeCli = isQoderTraeProviderId(freshProvider.id);
    const resolvedSourceId = isQoderTraeCli
      ? undefined
      : shared.resolveSourceIdForProvider(freshProvider, freshProvider.id) ??
        (candidate.workbuddySource ? normalizeWorkbuddySourceId(candidate.workbuddySource) : undefined) ??
        shared.resolveSourceIdForProvider(candidate.provider, candidate.provider.id);
    const candidateIsCli =
      !isQoderTraeCli &&
      (Boolean(resolvedSourceId) ||
        freshProvider.driver === 'cli_subagent' ||
        normalizeWorkbuddySourceId(freshProvider.id) !== null);
    const effectiveSourceId: WorkbuddySourceId | undefined = candidateIsCli
      ? (resolvedSourceId ?? WORKBUDDY_SOURCE_CN)
      : undefined;
    const nodeKey = `${freshProvider.id}:${candidate.model.id}`;
    const modelWindow = candidateWindow(candidate);
    if (loop.contextWindowFloor !== undefined && modelWindow <= loop.contextWindowFloor) {
      const reason = `skipped: ${nodeKey} (context_window_too_small)`;
      shared.log(task.taskId, reason);
      loop.skippedReasons.push(reason);
      continue;
    }

    const disabled =
      isProviderDisabled(freshState, freshProvider.id) ||
      (effectiveSourceId
        ? isWorkbuddySourceDisabled(freshState, effectiveSourceId, freshProvider.id)
        : false);
    if (disabled) {
      if (explicitSingleTarget) {
        throw new TaskManagerError(
          'NO_CANDIDATES',
          `Provider ${freshProvider.id} is disabled by user`,
          {
            status: 422,
            details: buildErrorDetails({
              failed_candidate: nodeKey,
              failure_kind: 'provider_disabled',
            }),
          },
        );
      }
      const reason = `skipped: ${nodeKey} (provider_disabled)`;
      shared.log(task.taskId, reason);
      loop.skippedReasons.push(reason);
      continue;
    }

    if (!explicitSingleTarget) {
      if (candidateIsCli) {
        if (!cliReady) {
          const reason = `skipped: ${effectiveSourceId}:${candidate.model.id} (cli_not_configured)`;
          shared.log(task.taskId, reason);
          loop.skippedReasons.push(reason);
          continue;
        }
        if (effectiveSourceId && isWorkbuddySourceUnavailable(freshState, effectiveSourceId)) {
          const reason = `skipped: ${effectiveSourceId}:${candidate.model.id} (source_unavailable)`;
          shared.log(task.taskId, reason);
          loop.skippedReasons.push(reason);
          continue;
        }
        const checkNow = shared.now();
        const routeModels = getRoutingModels(checkNow);
        const routeMeta = effectiveSourceId
          ? findWorkbuddyRoutingModel(candidate.model.id, routeModels, effectiveSourceId)
          : undefined;
        if (effectiveSourceId && isWorkbuddyFreeQuotaExhausted(routeMeta, checkNow)) {
          const reason = `skipped: ${effectiveSourceId}:${candidate.model.id} (free_quota_exhausted)`;
          shared.log(task.taskId, reason);
          loop.skippedReasons.push(reason);
          continue;
        }
        const checkDriver = effectiveSourceId ? getDriver(effectiveSourceId) : undefined;
        const driverCooling =
          checkDriver &&
          typeof (checkDriver as { isModelCoolingDown?: (id: string, now?: number) => boolean })
            .isModelCoolingDown === 'function' &&
          (checkDriver as { isModelCoolingDown: (id: string, now?: number) => boolean }).isModelCoolingDown(
            candidate.model.id,
            checkNow,
          );
        if (
          driverCooling ||
          isWorkbuddyNodeCoolingDown(
            freshState,
            freshProvider.id,
            effectiveSourceId,
            nodeKey,
            checkNow,
          )
        ) {
          const reason = `skipped: ${effectiveSourceId}:${candidate.model.id} (cooldown)`;
          shared.log(task.taskId, reason);
          loop.skippedReasons.push(reason);
          continue;
        }
      }
    }

    const attemptCtx: CandidateExecutionContext = {
      ...shared,
      candidates,
      candidate,
      index,
      freshProvider,
      freshState,
      nodeKey,
      ...(effectiveSourceId ? { effectiveSourceId } : {}),
    };
    let outcome: CandidateAttemptOutcome;
    const lastErrorBefore = loop.lastError;
    if (candidateIsCli && effectiveSourceId && cliReady) {
      outcome = await runWorkbuddyCli(attemptCtx);
    } else if (isQoderTraeCli) {
      outcome = await runQoderTrae(attemptCtx);
    } else if (freshProvider.driver === 'ide') {
      outcome = await runIde(attemptCtx);
    } else {
      outcome = await runApi(attemptCtx);
    }
    if (outcome.type === 'result') return outcome.result;
    if (
      outcome.type === 'continue' &&
      index + 1 < candidates.length &&
      loop.lastError !== undefined &&
      loop.lastError !== lastErrorBefore
    ) {
      const rawErr = loop.lastError as { code?: unknown; errorCategory?: unknown; message?: unknown };
      const rawCode = typeof rawErr?.code === 'string' ? rawErr.code : '';
      if (rawCode !== 'WORKBUDDY_PROFILE_BUSY' && rawCode !== 'ABORTED') {
        const rawMessage =
          typeof rawErr?.message === 'string' ? rawErr.message : String(loop.lastError ?? '');
        const cleaned = rawMessage.replace(/\s+/g, ' ').trim().slice(0, 300);
        const failureKind =
          (typeof rawErr?.errorCategory === 'string' && rawErr.errorCategory) ||
          rawCode ||
          'error';
        const attempt: TaskFailedAttempt = {
          provider: effectiveSourceId ?? freshProvider.id,
          model: candidate.model.id,
          ...(cleaned ? { error: cleaned } : {}),
          failureKind,
          at: iso(shared.now()),
        };
        const nextFailedAttempts = [...(loop.failedAttempts ?? []), attempt].slice(-20);
        loop.failedAttempts = nextFailedAttempts;
        shared.patchTask(task.taskId, { failedAttempts: nextFailedAttempts });
      }
    }
  }

  if (loop.lastError !== undefined) {
    if (loop.contextFailure && classifyFallbackError(loop.lastError).kind === 'context') {
      throw contextTooLargeError(loop.contextFailure);
    }
    throw loop.lastError;
  }
  const detail = loop.skippedReasons.length ? ` (${loop.skippedReasons.join('; ')})` : '';
  throw new TaskManagerError(
    'NO_CANDIDATES',
    `No eligible provider for target "${target}".${detail}`,
    { status: 422, details: buildErrorDetails({ target }) },
  );
}

// ───────────────────────────── Success finalization ─────────────────────────────

export interface FinalizeRunSuccessParams {
  result: TaskResult;
  store: HubStateStore;
  telemetry?: SubagentTelemetry;
  analytics?: HubAnalyticsStore;
  onDeepseekUsage?: (usage: {
    model: string;
    inputTokens: number;
    outputTokens: number;
    cacheHitTokens?: number;
    cacheMissTokens?: number;
    reasoningTokens?: number;
  }) => void;
  failureStreaks: Map<string, { count: number; lastFailedAt: number }>;
  patchTask: (taskId: string, patch: Partial<TaskSnapshot>) => void;
  now: () => number;
  task: TaskSnapshot;
  loop: CandidateLoopState;
  activityId: string;
}

export function finalizeRunSuccess(params: FinalizeRunSuccessParams): void {
  const {
    result,
    store,
    telemetry,
    analytics,
    onDeepseekUsage,
    failureStreaks,
    patchTask,
    now,
    task,
    loop,
    activityId,
  } = params;
  const usage = loop.lastUsage ?? { input: 0, output: 0 };
  const currentTask = store.getState().tasks.find((t) => t.taskId === task.taskId);
  const contextUsage = buildTaskContextUsage(usage, loop.chosenContextWindow);
  const thinkingBounded = loop.lastThinking
    ? redactAndBoundTaskText(loop.lastThinking, TASK_THINKING_MAX_CHARS).text
    : '';
  patchTask(task.taskId, {
    messages: appendTaskMessage(currentTask?.messages, 'assistant', result.text, iso(now())),
    ...(thinkingBounded
      ? { thinking: thinkingBounded, thinkingUnavailableReason: undefined }
      : { thinkingUnavailableReason: THINKING_UNAVAILABLE_REASON }),
    ...(contextUsage ? { contextUsage } : {}),
  });
  const cacheHit = typeof usage.cached === 'number' ? usage.cached : undefined;
  const cacheMiss = cacheHit !== undefined ? Math.max(0, usage.input - cacheHit) : undefined;
  const totalTokens = usage.input + usage.output;
  const endedAt = now();
  const startedAt = Date.parse(task.startedAt);
  const elapsedSec = Number.isFinite(startedAt) ? (endedAt - startedAt) / 1000 : 0;
  const tokensPerSec = elapsedSec > 0 && usage.output > 0 ? usage.output / elapsedSec : undefined;

  telemetry?.endActivity(activityId, {
    status: 'completed',
    inputTokens: usage.input,
    outputTokens: usage.output,
    ...(cacheHit !== undefined ? { cacheHitTokens: cacheHit } : {}),
    ...(cacheMiss !== undefined ? { cacheMissTokens: cacheMiss } : {}),
    totalTokens,
  });

  if (loop.chosenProviderId) {
    if (loop.chosenModelId) {
      failureStreaks.delete(`${loop.chosenProviderId}:${loop.chosenModelId}`);
    }
    failureStreaks.delete(`${loop.chosenProviderId}:*`);
    store.markProviderAvailable(loop.chosenProviderId);
    analytics?.record({
      providerId: loop.chosenProviderId,
      timestamp: endedAt,
      ...(cacheHit !== undefined ? { inputCacheHit: cacheHit } : {}),
      ...(cacheMiss !== undefined ? { inputCacheMiss: cacheMiss } : {}),
      inputTokens: usage.input,
      outputTokens: usage.output,
      requests: 1,
      ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
      ...(loop.lastCostUsd !== undefined ? { costUsd: loop.lastCostUsd } : {}),
      ...(loop.lastCostCny !== undefined ? { costCny: loop.lastCostCny } : {}),
      ...(loop.lastCreditsSpent !== undefined ? { creditsSpent: loop.lastCreditsSpent } : {}),
    });
    if (loop.chosenProviderId === 'deepseek') {
      try {
        onDeepseekUsage?.({
          model: result.model,
          inputTokens: usage.input,
          outputTokens: usage.output,
          ...(cacheHit !== undefined ? { cacheHitTokens: cacheHit } : {}),
          ...(cacheMiss !== undefined ? { cacheMissTokens: cacheMiss } : {}),
          ...(typeof usage.reasoning === 'number' ? { reasoningTokens: usage.reasoning } : {}),
        });
      } catch {
        /* usage callback must not break task completion */
      }
    }
  }
}

// ───────────────────────────── Task query / messaging helpers ─────────────────────────────

export function resolveResumeTargetForTask(
  store: HubStateStore,
  task: TaskSnapshot,
): { ok: true; sessionId: string } | { ok: false; reason: string } {
  if (!task.sessionId) {
    return { ok: false, reason: 'This task has no resumable session (sessionId), so follow-up messages cannot be sent.' };
  }
  const providerId = task.provider;
  if (!providerId) {
    return { ok: false, reason: 'This task is missing provider info, so the session cannot be resumed.' };
  }
  if (normalizeWorkbuddySourceId(providerId) || providerId === 'workbuddy') {
    return { ok: true, sessionId: task.sessionId };
  }
  if (isQoderTraeProviderId(providerId)) {
    return { ok: true, sessionId: task.sessionId };
  }
  let driver: string | undefined;
  try {
    const configs = store.getConfigs();
    driver = configs.providers.providers.find((p) => p.id === providerId)?.driver;
  } catch {
    driver = undefined;
  }
  if (driver === 'cli_subagent') {
    return { ok: true, sessionId: task.sessionId };
  }
  return { ok: false, reason: 'This provider does not support session resume, so follow-up messages cannot be sent.' };
}

const CHANGED_FILE_LIMIT = 16;
const CHANGED_DIFF_CHAR_BUDGET = 48000;
const CHANGED_DIFF_SLICE = 12000;

/** Pull `changedPaths` out of the `<subagent_report>` trailer of the last assistant message. */
function extractReportChangedPaths(task: TaskSnapshot): string[] {
  const messages = Array.isArray(task.messages) ? task.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const entry = messages[i] as unknown as
      | { role?: unknown; content?: unknown; text?: unknown }
      | undefined;
    if (!entry || entry.role !== 'assistant') continue;
    const text =
      typeof entry.content === 'string'
        ? entry.content
        : typeof entry.text === 'string'
          ? entry.text
          : '';
    if (!text) continue;
    const open = text.lastIndexOf('<subagent_report>');
    const close = open >= 0 ? text.indexOf('</subagent_report>', open) : -1;
    if (open < 0 || close < 0) return [];
    try {
      const parsed = JSON.parse(
        text.slice(open + '<subagent_report>'.length, close).trim(),
      ) as { changedPaths?: unknown };
      if (!Array.isArray(parsed.changedPaths)) return [];
      return parsed.changedPaths
        .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
        .map((p) => p.trim());
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Bounded per-file change summary for a task's git worktree.
 *
 * Best-effort only: returns an already-populated `task.changedFiles`, or `[]`
 * whenever the task is not a cwd-scoped `delegate_heavy_subagent` run or git
 * cannot be invoked. Numeric stats come from `git diff --numstat` (narrowed to
 * the report's `changedPaths` when the worker reported any), and each file gets
 * a capped diff snippet while a shared character budget lasts.
 */
export function collectTaskChangedFiles(task: TaskSnapshot): TaskChangedFileView[] {
  if (Array.isArray(task.changedFiles) && task.changedFiles.length > 0) {
    return task.changedFiles;
  }
  const cwd = task.cwd;
  if (!cwd || task.tool !== 'delegate_heavy_subagent') return [];
  const reportPaths = extractReportChangedPaths(task);
  let numstat = '';
  try {
    numstat = execFileSync(
      'git',
      ['diff', '--numstat', ...(reportPaths.length ? ['--', ...reportPaths] : [])],
      { cwd, timeout: 1200, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
  } catch {
    return [];
  }
  const files: TaskChangedFileView[] = [];
  let totalDiffChars = 0;
  for (const line of String(numstat).split('\n')) {
    if (files.length >= CHANGED_FILE_LIMIT) break;
    const parts = line.trim().split('\t');
    if (parts.length < 3) continue;
    const filePath = parts.slice(2).join('\t').trim();
    if (!filePath) continue;
    const entry: TaskChangedFileView = {
      path: filePath,
      insertions: Number.parseInt(parts[0], 10) || 0,
      deletions: Number.parseInt(parts[1], 10) || 0,
    };
    if (totalDiffChars < CHANGED_DIFF_CHAR_BUDGET) {
      try {
        const diff = execFileSync('git', ['diff', '--', filePath], {
          cwd,
          timeout: 800,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        const sliced = String(diff).slice(0, CHANGED_DIFF_SLICE);
        if (sliced) {
          entry.diff = sliced;
          totalDiffChars += sliced.length;
        }
      } catch {
        /* per-file diff is best-effort */
      }
    }
    files.push(entry);
  }
  return files;
}

export function buildTaskDetailView(params: {
  store: HubStateStore;
  taskId: string;
  now: () => number;
  isActive: (taskId: string) => boolean;
}): TaskDetailView | undefined {
  const { store, taskId, now, isActive } = params;
  const raw = store.getState().tasks.find((t) => t.taskId === taskId);
  if (!raw) return undefined;
  const task = sanitizeTaskForStorage(raw, { nowIso: iso(now()) });
  const active =
    task.status === 'queued' || task.status === 'running' || isActive(task.taskId);
  const resume = resolveResumeTargetForTask(store, task);
  const canMessage = !active && resume.ok;
  const changedFiles = collectTaskChangedFiles(task);
  if (changedFiles.length > 0) task.changedFiles = changedFiles;
  const thinkingReason =
    task.thinking
      ? ''
      : task.thinkingUnavailableReason || THINKING_UNAVAILABLE_REASON;
  return {
    task,
    ...(changedFiles.length > 0 ? { changedFiles } : {}),
    canMessage,
    ...(canMessage
      ? {}
      : {
          messageUnsupportedReason: active
            ? 'Task is running and this provider does not support live intervention. Stop the task first.'
            : ('reason' in resume ? resume.reason : 'This task does not support follow-up messages.'),
        }),
    thinkingUnavailableReason: thinkingReason,
  };
}

export async function sendTaskMessageImpl(params: {
  store: HubStateStore;
  taskId: string;
  rawMessage: string;
  options?: { wait?: boolean };
  now: () => number;
  isActive: (taskId: string) => boolean;
  patchTask: (taskId: string, patch: Partial<TaskSnapshot>) => void;
  runTask: (tool: HubToolName, request: RunRequest) => Promise<TaskResult>;
  getDetail: (taskId: string) => TaskDetailView | undefined;
}): Promise<TaskSendMessageResult> {
  const { store, taskId, rawMessage, options = {}, now, isActive, patchTask, runTask, getDetail } = params;
  const task = store.getState().tasks.find((t) => t.taskId === taskId);
  if (!task) {
    return { ok: false, httpStatus: 404, taskId, code: 'task_not_found', error: 'Task not found.' };
  }
  const message = typeof rawMessage === 'string' ? rawMessage.trim() : '';
  if (!message) {
    return { ok: false, httpStatus: 400, taskId, code: 'task_message_empty', error: 'Message content cannot be empty.' };
  }
  if (isActive(taskId) || task.status === 'queued' || task.status === 'running') {
    return {
      ok: false,
      httpStatus: 409,
      taskId,
      code: 'task_busy',
      error: 'Task is running and this provider does not support live intervention. Stop the task first.',
    };
  }
  const resume = resolveResumeTargetForTask(store, task);
  if (!resume.ok) {
    return {
      ok: false,
      httpStatus: 422,
      taskId,
      code: 'task_message_unsupported',
      error: 'reason' in resume ? resume.reason : 'This task does not support follow-up messages.',
    };
  }
  const nowIso = iso(now());
  const { endedAt: _endedAt, error: _error, thinking: _thinking, ...rest } = task;
  const reserved: TaskSnapshot = {
    ...rest,
    status: 'queued',
    updatedAt: nowIso,
    title: deriveTaskTitle({ explicitTitle: task.title, prompt: task.prompt, isFollowUp: true }),
    messages: appendTaskMessage(task.messages, 'user', message, nowIso),
    thinkingUnavailableReason: THINKING_UNAVAILABLE_REASON,
  };
  store.upsertTask(reserved);
  const runPromise = runTask(task.tool, {
    prompt: message,
    session_id: resume.sessionId,
    ...(task.provider ? { engine: task.provider } : {}),
    ...(task.model ? { workbuddy_model: task.model } : {}),
    ...(task.cwd ? { cwd: task.cwd } : {}),
    ...(task.tier ? { tier: task.tier } : {}),
    resumeTaskId: taskId,
  });
  runPromise.catch((error) => {
    const latest = store.getState().tasks.find((t) => t.taskId === taskId);
    if (latest && (latest.status === 'queued' || latest.status === 'running') && !isActive(taskId)) {
      const err = error instanceof Error ? error.message : String(error);
      patchTask(taskId, {
        status: 'failed',
        error: err,
        thinkingUnavailableReason: THINKING_UNAVAILABLE_REASON,
        endedAt: iso(now()),
      });
    }
  });
  if (options.wait) {
    try {
      await runPromise;
    } catch {
      /* failure is recorded on the task snapshot */
    }
  }
  const detail = getDetail(taskId);
  return {
    ok: true,
    httpStatus: 200,
    accepted: true,
    taskId,
    ...(detail
      ? {
          task: detail.task,
          canMessage: detail.canMessage,
          ...(detail.messageUnsupportedReason
            ? { messageUnsupportedReason: detail.messageUnsupportedReason }
            : {}),
        }
      : {}),
  };
}

// ───────────────────────────── Provider resolution helpers ─────────────────────────────

export function resolveSourceIdForProvider(
  provider: ProviderConfig | undefined,
  providerId?: string,
): WorkbuddySourceId | undefined {
  const fromProvider = workbuddySourceForProvider(provider);
  if (fromProvider) return fromProvider;
  const fromProviderId = normalizeWorkbuddySourceId(providerId);
  if (fromProviderId) return fromProviderId;
  const fromProviderConfigId = normalizeWorkbuddySourceId(provider?.id);
  if (fromProviderConfigId) return fromProviderConfigId;
  const fromField = normalizeWorkbuddySourceId(provider?.workbuddySource);
  return fromField ?? undefined;
}

export function findDecisionProvider(
  providers: readonly ProviderConfig[],
  providerId: string,
): ProviderConfig | undefined {
  const exact = providers.find((p) => p.id === providerId);
  if (exact) return exact;
  const bySource = resolveWorkbuddyProviderForSource(providers, providerId);
  if (bySource) return bySource;
  const source = normalizeWorkbuddySourceId(providerId);
  if (!source) return undefined;
  return providers.find(
    (p) =>
      workbuddySourceForProvider(p) === source ||
      normalizeWorkbuddySourceId(p.id) === source,
  );
}

// ───────────────────────────── Managed CLI routing helpers ─────────────────────────────

/**
 * Managed CLI accounts (Qoder/Trae) live in ProviderAccountStore, which the state
 * store may not know about yet. Treat providers with configured accounts as visible
 * when the CLI bridge is ready so explicit locks and account-isolated concurrency
 * can route to them.
 */
export function augmentVisibleProviderIdsWithManagedCliAccounts(params: {
  visibleProviderIds: Set<string>;
  providers: readonly ProviderConfig[];
  providerAccounts?: ProviderAccountStore;
  cliReady: boolean;
}): Set<string> {
  const { visibleProviderIds, providers, providerAccounts, cliReady } = params;
  if (!cliReady || !providerAccounts) return visibleProviderIds;
  try {
    const managedAccounts = providerAccounts.listAccounts();
    for (const provider of providers) {
      if (!isQoderTraeProviderId(provider.id)) continue;
      if (visibleProviderIds.has(provider.id)) continue;
      const pid = provider.id as Parameters<ProviderAccountStore['resolveAccountCliEnv']>[0];
      const hasRealLogin = managedAccounts.some((account) => {
        if (account.providerId !== provider.id) return false;
        try {
          return providerAccounts.resolveAccountCliEnv(pid, account.accountKey).hasProfileAuth === true;
        } catch {
          return false;
        }
      });
      if (hasRealLogin) {
        visibleProviderIds.add(provider.id);
      }
    }
  } catch {
    /* account store is best-effort for visibility */
  }
  return visibleProviderIds;
}

/**
 * Multi-account Qoder/Trae providers isolate concurrent sessions per CLI account
 * (enforced by acquireIdleCliAccountSlot). Do not let a running task on one account
 * make the whole provider look busy to the routing plan.
 */
export function buildMultiAccountCliPlanState(
  initialState: HubState,
  providers: readonly ProviderConfig[],
  providerAccounts?: ProviderAccountStore,
): HubState {
  if (!providerAccounts) return initialState;
  const multiAccountCliProviders = new Set<string>();
  try {
    const managedAccounts = providerAccounts.listAccounts();
    for (const provider of providers) {
      if (!isQoderTraeProviderId(provider.id)) continue;
      const pid = provider.id as Parameters<ProviderAccountStore['resolveAccountCliEnv']>[0];
      let authAccounts = 0;
      for (const account of managedAccounts) {
        if (account.providerId !== provider.id) continue;
        try {
          if (providerAccounts.resolveAccountCliEnv(pid, account.accountKey).hasProfileAuth) {
            authAccounts += 1;
          }
        } catch {
          /* ignore individual account resolution errors */
        }
      }
      if (authAccounts >= 2) multiAccountCliProviders.add(provider.id);
    }
  } catch {
    /* best-effort multi-account detection */
  }
  if (multiAccountCliProviders.size === 0 || !Array.isArray(initialState.tasks)) {
    return initialState;
  }
  return {
    ...initialState,
    tasks: initialState.tasks.filter(
      (t) =>
        !(
          t &&
          (t.status === 'running' || t.status === 'queued') &&
          multiAccountCliProviders.has(t.provider || '')
        ),
    ),
  };
}
