/**
 * Deterministic L1 (infra_transient) vs L2 (capability_failure) vs Policy fault taxonomy.
 *
 * Ensures transient network/rate-limit/auth/config failures trigger short transport backoff
 * without polluting long-term subagent capability scores (Q/R) or L2 circuit breakers.
 */
import { createHash } from 'node:crypto';
import type { ClassifiedErrorType, FaultLayer } from './types';

export interface FaultClassificationContext {
  code?: string;
  status?: number;
  message?: string;
  aborted?: boolean;
  verifyFailed?: boolean;
  repeatedCallLoop?: boolean;
  maxTurnsReached?: boolean;
  toolSchemaErrors?: number;
}

export interface ClassifiedFaultResult {
  faultLayer: FaultLayer;
  errorType: ClassifiedErrorType;
  errorFingerprint: string;
}

function normalizeMessageForFingerprint(message: string): string {
  return message
    .toLowerCase()
    .replace(/[a-f0-9]{8,}/g, '<hex>')
    .replace(/\b\d+\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

export function buildErrorFingerprint(errorType: ClassifiedErrorType, message: string): string {
  const norm = `${errorType}|${normalizeMessageForFingerprint(message)}`;
  return createHash('sha256').update(norm).digest('hex').slice(0, 12);
}

export function classifyRunFault(
  error: unknown,
  ctx: FaultClassificationContext = {},
): ClassifiedFaultResult {
  const rec = error && typeof error === 'object' ? (error as Record<string, unknown>) : null;
  const rawCode = String(ctx.code ?? rec?.code ?? '').trim().toUpperCase();
  const status =
    typeof ctx.status === 'number'
      ? ctx.status
      : typeof rec?.status === 'number'
        ? rec.status
        : typeof rec?.statusCode === 'number'
          ? rec.statusCode
          : undefined;
  const msg = String(
    ctx.message ?? (error instanceof Error ? error.message : typeof error === 'string' ? error : rec?.message ?? ''),
  ).trim();
  const combined = `${rawCode} ${msg}`;

  const result = (faultLayer: FaultLayer, errorType: ClassifiedErrorType): ClassifiedFaultResult => ({
    faultLayer,
    errorType,
    errorFingerprint: buildErrorFingerprint(errorType, msg || rawCode),
  });

  // Policy / user abort
  if (rawCode === 'PRECHECK_CONTEXT_OVERFLOW_RISK' || rawCode === 'REJECTED_BUDGET') {
    return result('policy_guard', 'precheck_rejected_budget');
  }
  if (ctx.aborted || rawCode === 'ABORTED' || rawCode === 'USER_ABORTED') {
    return result('policy_guard', 'user_aborted');
  }

  // L2 explicit capability signals (must be checked before generic HTTP 400)
  if (
    rawCode === 'CONTEXT_TOO_LARGE' ||
    rawCode === 'CONTEXT' ||
    /context[\s_-]*(?:length|window)|maximum context length|prompt is too long|too many tokens|token limit|input_tokens.*exceed/i.test(
      combined,
    )
  ) {
    return result('capability_failure', 'context_overflow');
  }
  if (ctx.repeatedCallLoop || rawCode === 'TOOL_LOOP' || /repeated identical tool call|tool loop/i.test(combined)) {
    return result('capability_failure', 'tool_loop');
  }
  if (
    rawCode === 'TOOLS_UNSUPPORTED' ||
    rawCode === 'TOOL_SCHEMA' ||
    (ctx.toolSchemaErrors ?? 0) > 0 ||
    /invalid json arguments|tool[\s_-]*schema|does not support tool|function_call.*invalid/i.test(combined)
  ) {
    return result('capability_failure', 'tool_schema');
  }
  if (
    ctx.maxTurnsReached ||
    rawCode === 'API_MAX_TURNS_NO_CHANGES' ||
    rawCode === 'MAX_TURNS_EXCEEDED' ||
    /max(?:imum)?\s+(?:tool\s+)?turns|reached max tool turns/i.test(combined)
  ) {
    return result('capability_failure', 'max_turns_exhausted');
  }
  if (ctx.verifyFailed || rawCode === 'VERIFY_FAILED' || rawCode === 'TEST_FAILURE') {
    return result('capability_failure', 'verify_failed');
  }
  if (rawCode === 'EMPTY_CONTENT' || rawCode === 'EMPTY_OUTPUT' || /empty response|empty output/i.test(combined)) {
    return result('capability_failure', 'empty_output');
  }
  if (
    rawCode === 'OUT_OF_SCOPE_WRITE' ||
    rawCode === 'NO_CHANGES_WRITTEN' ||
    rawCode === 'CONTRACT_VIOLATION' ||
    /write domain violation|escapes write domain|contract violation/i.test(combined)
  ) {
    return result('capability_failure', 'contract_violation');
  }

  // L1 infra / transient / config / quota errors — NEVER pollute Q/R
  if (status === 429 || rawCode.includes('429') || /rate[\s_-]*limit|too many requests/i.test(combined)) {
    return result('infra_transient', 'rate_limit_429');
  }
  if (
    status === 402 ||
    rawCode.includes('402') ||
    /quota[\s_-]*exhausted|insufficient (?:balance|quota|credit)|payment required/i.test(combined)
  ) {
    return result('infra_transient', 'quota_exhausted_402');
  }
  if (
    status === 401 ||
    status === 403 ||
    rawCode === 'CONFIG' ||
    rawCode === 'AUTH' ||
    rawCode === 'MISSING_API_KEY' ||
    /no api key|unauthorized|invalid api key|authentication failed/i.test(combined)
  ) {
    return result('infra_transient', 'auth_config');
  }
  if (
    rawCode === 'CLI_NOT_CONFIGURED' ||
    rawCode === 'NO_CANDIDATES' ||
    rawCode === 'PROVIDER_UNAVAILABLE' ||
    /cli is not available|not logged in|no eligible provider/i.test(combined)
  ) {
    return result('infra_transient', 'cli_unavailable');
  }
  if (
    rawCode === 'PROFILE_BUSY' ||
    rawCode === 'PATH_LOCKED' ||
    rawCode === 'DUPLICATE_INFLIGHT' ||
    /profile[\s_-]*busy|slots are saturated/i.test(combined)
  ) {
    return result('infra_transient', 'provider_busy');
  }
  if (
    status === 408 ||
    rawCode === 'TIMEOUT' ||
    rawCode === 'NETWORK' ||
    rawCode === 'STALL_TIMEOUT' ||
    rawCode === 'DEADLINE_EXCEEDED' ||
    /timed?[\s_-]*out|timeout|econn|enotfound|eai_again|socket hang up|fetch failed|network error/i.test(combined)
  ) {
    return result('infra_transient', 'network_timeout');
  }
  if ((status !== undefined && status >= 500) || /^HTTP_5\d\d$/.test(rawCode) || /bad gateway|service unavailable|internal server error/i.test(combined)) {
    return result('infra_transient', 'provider_5xx');
  }

  return result('capability_failure', 'logic_fail');
}
