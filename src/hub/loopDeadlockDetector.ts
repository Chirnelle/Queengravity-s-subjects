/**
 * Loop deadlock & faithful-cheap-execution detector for `Agy Official` escalation.
 *
 * Ensures high-end official models are NEVER triggered by transient worker/env
 * failures (429, network timeout, missing API key, out-of-scope write). Only
 * repeated failures after cheap subagents faithfully executed the main agent's
 * instructions count as a genuine loop deadlock.
 */
import { createHash } from 'node:crypto';

export type FaithfulFailureClass =
  | 'none'
  | 'env_or_rate_limit'
  | 'verify_failed'
  | 'logic_unresolved';

export interface FaithfulExecutionRecord {
  attemptId: string;
  sessionId: string;
  taskId?: string;
  worker: string;
  deliveredFaithfully: boolean;
  failureClass: FaithfulFailureClass;
  errorFingerprint?: string;
  diffHash?: string;
  summary?: string;
  timestamp: number;
}

export interface LoopDeadlockEvaluation {
  stuck: boolean;
  reasonCode:
    | 'LOOP_REPEATED_ERROR'
    | 'LOOP_OSCILLATING_DIFF'
    | 'INSUFFICIENT_FAITHFUL_EVIDENCE'
    | 'NO_LOOP_DETECTED';
  faithfulAttemptsCount: number;
  repeatedErrorFingerprint?: string;
  oscillatingDiffHash?: string;
  evidenceAttemptIds: string[];
  detail: string;
}

const NON_FAITHFUL_ENV_ERROR_RE =
  /\b(429|502|503|504|rate[_ -]?limit|quota[_ -]?exhausted|network[_ -]?timeout|stall[_ -]?timeout|deadline[_ -]?exceeded|missing[_ -]?api[_ -]?key|auth[_ -]?error|unauthorized|provider[_ -]?cooldown|out[_ -]?of[_ -]?scope[_ -]?write|no[_ -]?changes[_ -]?written|tools[_ -]?unsupported|config[_ -]?error|econnrefused|etimedout)\b/i;

export function isNonFaithfulEnvFailure(codeOrReason?: string | null): boolean {
  if (!codeOrReason) return false;
  return NON_FAITHFUL_ENV_ERROR_RE.test(String(codeOrReason));
}

export function computeErrorFingerprint(errorText: string): string {
  const normalized = String(errorText || '')
    .toLowerCase()
    .replace(/\b[0-9a-f]{7,64}\b/g, '<hex>')
    .replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?\b/g, '<ts>')
    .replace(/:\d+:\d+/g, ':<line>:<col>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1000);
  if (!normalized) return '';
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

export class LoopDeadlockDetector {
  private readonly recordsBySession = new Map<string, FaithfulExecutionRecord[]>();
  private readonly maxPerSession: number;

  constructor(options: { maxPerSession?: number } = {}) {
    this.maxPerSession = options.maxPerSession ?? 50;
  }

  recordAttempt(input: {
    attemptId: string;
    sessionId: string;
    taskId?: string;
    worker: string;
    deliveredFaithfully: boolean;
    errorCodeOrReason?: string;
    verifyErrorText?: string;
    diffHash?: string;
    summary?: string;
    timestamp?: number;
  }): FaithfulExecutionRecord {
    const envFailure = isNonFaithfulEnvFailure(input.errorCodeOrReason);
    const deliveredFaithfully = Boolean(input.deliveredFaithfully) && !envFailure;
    const failureClass: FaithfulFailureClass = envFailure
      ? 'env_or_rate_limit'
      : input.verifyErrorText
        ? 'verify_failed'
        : deliveredFaithfully
          ? 'logic_unresolved'
          : 'env_or_rate_limit';
    const errorFingerprint = input.verifyErrorText
      ? computeErrorFingerprint(input.verifyErrorText)
      : undefined;

    const record: FaithfulExecutionRecord = {
      attemptId: input.attemptId,
      sessionId: input.sessionId,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      worker: input.worker,
      deliveredFaithfully,
      failureClass,
      ...(errorFingerprint ? { errorFingerprint } : {}),
      ...(input.diffHash ? { diffHash: input.diffHash } : {}),
      ...(input.summary ? { summary: input.summary.slice(0, 300) } : {}),
      timestamp: input.timestamp ?? Date.now(),
    };

    const list = this.recordsBySession.get(input.sessionId) ?? [];
    list.push(record);
    if (list.length > this.maxPerSession) {
      list.splice(0, list.length - this.maxPerSession);
    }
    this.recordsBySession.set(input.sessionId, list);
    return record;
  }

  getRecords(sessionId: string): FaithfulExecutionRecord[] {
    return [...(this.recordsBySession.get(sessionId) ?? [])];
  }

  clearSession(sessionId: string): void {
    this.recordsBySession.delete(sessionId);
  }

  evaluate(
    sessionId: string,
    options: {
      minRepeatedFailures?: number;
      requiredAttemptIds?: string[];
    } = {},
  ): LoopDeadlockEvaluation {
    const minRepeated = Math.max(2, options.minRepeatedFailures ?? 2);
    const all = this.recordsBySession.get(sessionId) ?? [];
    let faithful = all.filter(
      (r) => r.deliveredFaithfully && r.failureClass !== 'env_or_rate_limit',
    );

    if (options.requiredAttemptIds && options.requiredAttemptIds.length > 0) {
      const wanted = new Set(options.requiredAttemptIds);
      faithful = faithful.filter((r) => wanted.has(r.attemptId));
    }

    if (faithful.length < minRepeated) {
      return {
        stuck: false,
        reasonCode: 'INSUFFICIENT_FAITHFUL_EVIDENCE',
        faithfulAttemptsCount: faithful.length,
        evidenceAttemptIds: faithful.map((r) => r.attemptId),
        detail: `Need at least ${minRepeated} faithful cheap-subagent attempts before escalating (found ${faithful.length}).`,
      };
    }

    const byFingerprint = new Map<string, FaithfulExecutionRecord[]>();
    for (const rec of faithful) {
      if (!rec.errorFingerprint) continue;
      const bucket = byFingerprint.get(rec.errorFingerprint) ?? [];
      bucket.push(rec);
      byFingerprint.set(rec.errorFingerprint, bucket);
    }
    for (const [fp, bucket] of byFingerprint.entries()) {
      if (bucket.length >= minRepeated) {
        return {
          stuck: true,
          reasonCode: 'LOOP_REPEATED_ERROR',
          faithfulAttemptsCount: faithful.length,
          repeatedErrorFingerprint: fp,
          evidenceAttemptIds: bucket.map((r) => r.attemptId),
          detail: `Same error fingerprint (${fp}) persisted across ${bucket.length} faithful cheap-subagent attempts.`,
        };
      }
    }

    const withDiff = faithful.filter((r) => typeof r.diffHash === 'string' && r.diffHash.length > 0);
    if (withDiff.length >= 3) {
      for (let i = 2; i < withDiff.length; i += 1) {
        const prev2 = withDiff[i - 2];
        const prev1 = withDiff[i - 1];
        const curr = withDiff[i];
        if (curr.diffHash === prev2.diffHash && curr.diffHash !== prev1.diffHash) {
          return {
            stuck: true,
            reasonCode: 'LOOP_OSCILLATING_DIFF',
            faithfulAttemptsCount: faithful.length,
            oscillatingDiffHash: curr.diffHash,
            evidenceAttemptIds: [prev2.attemptId, prev1.attemptId, curr.attemptId],
            detail: `Workspace diff oscillated (A -> B -> A, hash ${curr.diffHash}) across faithful attempts.`,
          };
        }
      }
    }

    return {
      stuck: false,
      reasonCode: 'NO_LOOP_DETECTED',
      faithfulAttemptsCount: faithful.length,
      evidenceAttemptIds: faithful.map((r) => r.attemptId),
      detail: 'Faithful attempts did not repeat the same error fingerprint or oscillate.',
    };
  }
}

export const sharedLoopDeadlockDetector = new LoopDeadlockDetector();
