/**
 * Plan A Step 1 — Deterministic worker/task fault classifier.
 *
 * Worker faults (429/402/5xx/408/timeout/network/quota_exhausted/profile_busy)
 * never consume a task's logic-failure budget; they switch/cooldown the worker.
 * Task faults (unit-test/assertion failure, empty output, invalid JSON,
 * contract violations, unknown execution failures) count against the bounded
 * logic-failure budget (default 2) and eventually escalate.
 */
import type { FaultClassification } from './types';

export interface FaultClassifierOptions {
  status?: number;
  code?: string;
  message?: string;
  retryAfterSec?: number;
  faultClass?: 'worker_fault' | 'task_fault';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function numeric(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function extractRetryAfterSec(rec: Record<string, unknown> | null, options?: FaultClassifierOptions): number | undefined {
  const direct = options?.retryAfterSec ?? rec?.retryAfterSec ?? rec?.retryAfterSeconds ?? rec?.retryAfter;
  const parsed = numeric(direct);
  if (parsed !== undefined) return Math.max(0, parsed);
  return undefined;
}

function workerStateFor(code: string, status?: number): {
  nextWorkerState: 'COOLDOWN_429' | 'EXHAUSTED' | 'ERROR';
  normalizedCode: string;
} {
  const upper = code.toUpperCase();
  const generic = !upper || upper === 'WORKER_FAULT' || upper === 'WORKER_ERROR' || upper === 'ERROR';
  if (status === 429 || upper.includes('429') || upper.includes('RATE_LIMIT') || upper.includes('RATE_LIMITED')) {
    return {
      nextWorkerState: 'COOLDOWN_429',
      normalizedCode: !generic && (upper.includes('RATE') || upper.includes('429')) ? upper : 'RATE_LIMITED_429',
    };
  }
  if (
    status === 402 ||
    upper.includes('402') ||
    upper.includes('QUOTA') ||
    upper.includes('INSUFFICIENT') ||
    upper.includes('BALANCE') ||
    upper.includes('CREDIT_EXHAUSTED')
  ) {
    return {
      nextWorkerState: 'EXHAUSTED',
      normalizedCode: generic || upper === 'HTTP_402' ? 'QUOTA_EXHAUSTED' : upper,
    };
  }
  if (status === 408) {
    return { nextWorkerState: 'ERROR', normalizedCode: generic ? 'TIMEOUT' : upper };
  }
  if (status !== undefined && status >= 500) {
    return { nextWorkerState: 'ERROR', normalizedCode: generic ? `HTTP_${status}` : upper };
  }
  return { nextWorkerState: 'ERROR', normalizedCode: upper || 'WORKER_ERROR' };
}

function isWorkerLikeText(text: string, status?: number): boolean {
  if (status === 429 || status === 402 || status === 408 || (status !== undefined && status >= 500)) {
    return true;
  }
  return (
    /\b429\b|rate[\s_-]*limit|too many requests/i.test(text) ||
    /\b402\b|payment required|insufficient (?:balance|quota|credit)|quota[\s_-]*exhausted|credit[\s_-]*exhausted/i.test(text) ||
    /\b5\d\d\b|service unavailable|bad gateway|gateway timeout|internal server error/i.test(text) ||
    /\b408\b|request timeout|timed?[\s_-]*out|timeout exceeded/i.test(text) ||
    /network error|econn[a-z]*|enotfound|eai_again|socket hang up|fetch failed|connection reset|connection refused/i.test(text) ||
    /profile[\s_-]*busy|workbuddy.*busy|cli[\s_-]*not[\s_-]*configured|no[\s_-]*candidates|no eligible provider|not logged in/i.test(text)
  );
}

function isTaskLikeText(text: string): boolean {
  return (
    /\bunit test|test failed|tests? failed|failing test|assertionerror|assertion failed|expected .* to (?:be|equal)|vitest|jest|spec failed/i.test(text) ||
    /\bempty (?:output|result|response|manifest)\b|\bno output produced\b/i.test(text) ||
    /invalid json|json\.parse|unexpected token|json parse error|malformed json/i.test(text) ||
    /acceptance criteria (?:failed|not met)|acceptance failed/i.test(text) ||
    /contract violation|path escapes write domain|write domain violation/i.test(text)
  );
}

function deriveTaskCode(text: string): string {
  if (/empty (?:output|result|response|manifest)|no output produced/i.test(text)) return 'EMPTY_OUTPUT';
  if (/invalid json|json\.parse|unexpected token|json parse error|malformed json/i.test(text)) return 'INVALID_JSON';
  if (/contract violation|path escapes write domain|write domain violation/i.test(text)) return 'CONTRACT_VIOLATION';
  if (/acceptance criteria (?:failed|not met)|acceptance failed/i.test(text)) return 'ACCEPTANCE_FAILED';
  if (/\bunit test|test failed|tests? failed|failing test|assertionerror|assertion failed|expected .* to (?:be|equal)|vitest|jest|spec failed/i.test(text)) {
    return 'TEST_FAILURE';
  }
  return 'TASK_FAULT_UNKNOWN';
}

/**
 * Classify an exception / failure payload into worker_fault vs task_fault.
 * Pure and deterministic.
 */
export function classifyOrchestratorFault(
  error: unknown,
  options: FaultClassifierOptions = {},
): FaultClassification {
  const rec = asRecord(error);
  const messageSource =
    options.message ??
    (typeof error === 'string' ? error : '') ??
    '';
  const recMessage =
    rec && typeof rec.message === 'string'
      ? rec.message
      : rec && typeof rec.reason === 'string'
        ? rec.reason
        : '';
  const message = `${messageSource} ${recMessage}`.trim();
  const status =
    options.status ??
    numeric(rec?.status) ??
    numeric(rec?.statusCode) ??
    numeric(rec?.httpStatus);
  const rawCode =
    options.code ??
    (rec && typeof rec.code === 'string' ? rec.code : '') ??
    '';
  const explicitClassRaw =
    options.faultClass ??
    (rec && (rec.faultClass === 'worker_fault' || rec.faultClass === 'task_fault')
      ? (rec.faultClass as string)
      : undefined) ??
    (rec && (rec.class === 'worker_fault' || rec.class === 'task_fault') ? (rec.class as string) : undefined);
  const retryAfterSec = extractRetryAfterSec(rec, options);

  const workerText = `${rawCode} ${message}`;
  const workerLike = isWorkerLikeText(workerText, status);
  const taskLike = isTaskLikeText(`${rawCode} ${message}`);

  if (explicitClassRaw === 'worker_fault') {
    const upperCode = rawCode ? rawCode.toUpperCase() : 'WORKER_FAULT';
    const { nextWorkerState, normalizedCode } = workerStateFor(upperCode, status);
    return {
      faultClass: 'worker_fault',
      code: normalizedCode,
      nextWorkerState,
      ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
    };
  }

  if (explicitClassRaw === 'task_fault') {
    const code = rawCode ? rawCode.toUpperCase() : deriveTaskCode(`${rawCode} ${message}`);
    return { faultClass: 'task_fault', code };
  }

  // Status/code/timeout/network evidence always wins as worker fault.
  if (workerLike && !/invalid json|empty output|acceptance failed|contract violation/i.test(workerText)) {
    const upperCode = rawCode ? rawCode.toUpperCase() : '';
    const { nextWorkerState, normalizedCode } = workerStateFor(upperCode, status);
    return {
      faultClass: 'worker_fault',
      code: normalizedCode,
      nextWorkerState,
      ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
    };
  }

  if (taskLike) {
    return {
      faultClass: 'task_fault',
      code: rawCode ? rawCode.toUpperCase() : deriveTaskCode(workerText),
    };
  }

  if (rawCode) {
    const upperCode = rawCode.toUpperCase();
    if (
      /^(RATE_LIMITED|QUOTA_EXHAUSTED|TIER_POOL|PROFILE_BUSY|TIMEOUT|NETWORK|HTTP_5|CLI_NOT_CONFIGURED|NO_CANDIDATES|AUTH_CONFIG|PROVIDER_UNAVAILABLE)/.test(upperCode)
    ) {
      const { nextWorkerState, normalizedCode } = workerStateFor(upperCode, status);
      return { faultClass: 'worker_fault', code: normalizedCode, nextWorkerState };
    }
    return { faultClass: 'task_fault', code: upperCode };
  }

  return { faultClass: 'task_fault', code: 'TASK_FAULT_UNKNOWN' };
}

/** Alias used by callers that only have an error/result payload. */
export const classifyWorkerFault = classifyOrchestratorFault;

export function isWorkerFaultClassification(classification: FaultClassification): boolean {
  return classification.faultClass === 'worker_fault';
}
