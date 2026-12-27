/**
 * Fallback routing: token estimation, candidate selection, and sequential
 * execution with cooldown classification (Contract v1 §3; UI v3.3 §1.1).
 */
import type {
  HubState,
  ProviderConfig,
  ProviderModelSpec,
  ProvidersConfigFile,
  TiersConfigFile,
  WorkbuddySourceId,
} from './types';
import type { WorkbuddyRoutingModelsInput } from './costRouter';
import { resolveRoutingPlan } from './routingPlan';

export interface Candidate {
  nodeKey: string;
  provider: ProviderConfig;
  model: ProviderModelSpec;
  /** Explicit HUD lock warning flag (e.g. free_quota_exhausted_override). */
  warning?: string;
  /** Canonical WorkBuddy virtual source for WorkBuddy CLI candidates. */
  workbuddySource?: WorkbuddySourceId;
}

export interface SelectOptions {
  target: string;
  tier?: string;
  state: HubState;
  configs: { providers: ProvidersConfigFile; tiers: TiersConfigFile };
  visibleProviderIds: Set<string>;
  estimatedTokens: number;
  now?: number;
  /** Live WorkBuddy routing metadata: per-source map or legacy single snapshot. */
  workbuddyModels?: WorkbuddyRoutingModelsInput;
  /** REQ-029 — optional session/conversation scope override. */
  sessionId?: string;
}

/** Rough token estimate: ~3.5 chars/token plus prior history tokens. */
export function estimateRequestTokens(prompt: string, context?: string, historyTokens?: number): number {
  return Math.ceil((prompt.length + (context?.length ?? 0)) / 3.5) + (historyTokens ?? 0);
}

/**
 * Build the ordered candidate list for a request via the unified routing plan
 * (Contract v1 §7.2). Disabled/cooldown/context/visibility filtering and
 * strategy ranking all live in `resolveRoutingPlan`.
 */
export function selectCandidates(options: SelectOptions): Candidate[] {
  const plan = resolveRoutingPlan(
    {
      channel: 'hub_mcp',
      engine: options.target,
      tier: options.tier,
      estimatedTokens: options.estimatedTokens,
      visibleProviderIds: options.visibleProviderIds,
      cliReady: true,
      workbuddyModels: options.workbuddyModels,
      now: options.now ?? Date.now(),
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    },
    options.state,
    options.configs,
  );
  return plan.candidates.map((c) => ({
    nodeKey: c.nodeKey,
    provider: c.provider,
    model: c.model,
    ...(c.warning ? { warning: c.warning } : {}),
    ...(c.workbuddySource ? { workbuddySource: c.workbuddySource } : {}),
  }));
}

// ───────────────────────────── Error classification ─────────────────────────────

interface ErrorLike {
  status?: number;
  code?: string;
  name?: string;
  message?: string;
  retryAfterSec?: number;
}

/**
 * Classify an error into a canonical Contract v1 reason token. The returned
 * `kind` is always one of: '429' | '503' | 'timeout' | 'quota_exhausted' |
 * 'context' | 'error'.
 */
const QUOTA_EXHAUSTED_MESSAGE_RE =
  /quota[_ ]?exhausted|credits?\s+exhausted|quota[_\s-]?balance[_\s-]?exhausted|insufficient[_ ]?(balance|quota|credits)|no resource package|\[1113\]|in_flight_budget_exhausted|openrouter_credits|requires more credits|exceed your available credits|can only afford|payment required|额度(?:已)?用尽|余额不足/i;

const TRANSIENT_IN_FLIGHT_BUDGET_RE =
  /in_flight_budget_exhausted|openrouter_in_flight_budget|in-flight requests settle/i;

/** Long node-level quarantine (6h) for retired, 404, or tool-unsupported models. */
export const MODEL_QUARANTINE_COOLDOWN_SEC = 6 * 60 * 60;

const PERMANENT_MODEL_UNAVAILABLE_RE =
  /no longer available|unavailable for free|function calling is not enabled|function calling (?:is\s+)?not\s+supported|does not support (?:tools?|function calling|tool use|tool calls?)|(?:tools?|tool use|tool calls?|function calling)\s+(?:is|are)?\s*not\s+(?:supported|enabled|allowed)|model\s+[`'"]?[^`'"\s]+[`'"]?\s+(?:is\s+|was\s+)?(?:not\s+(?:found|supported|available)|unavailable)|model\s+(?:is\s+)?not\s+(?:found|supported|available)|model[_ ]?not[_ ]?found|invalid[_ ]?model|unknown[_ ]?model|unsupported[_ ]?model|metadata could not be resolved|models\/[^\s]+\s+(?:is|was)\s+not\s+found|(?:unsupported|invalid)\s+endpoint|endpoint\s+(?:not found|unavailable|does not exist)|(?:http\s*)?404\s+not\s+found|http\s*404\b/i;

const NETWORK_ENDPOINT_UNREACHABLE_RE =
  /ECONNREFUSED|fetch failed|connect(?:ion)?\s+refused/i;

const TIMEOUT_CAUSE_SIGNAL_RE =
  /ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|TIMEOUT/i;

interface ErrorSignal {
  status?: number;
  code?: string;
  name?: string;
  message?: string;
}

function collectErrorSignals(error: unknown, maxDepth = 4): ErrorSignal[] {
  const signals: ErrorSignal[] = [];
  const seen = new Set<unknown>();
  const visit = (node: unknown, depth: number): void => {
    if (node === null || node === undefined || depth > maxDepth || seen.has(node)) return;
    if (typeof node === 'string') {
      if (node.trim()) signals.push({ message: node });
      return;
    }
    if (typeof node !== 'object') return;
    seen.add(node);
    const rec = node as Record<string, unknown>;
    const status =
      typeof rec.status === 'number'
        ? rec.status
        : typeof rec.statusCode === 'number'
          ? rec.statusCode
          : undefined;
    signals.push({
      status,
      code: typeof rec.code === 'string' ? rec.code : undefined,
      name: typeof rec.name === 'string' ? rec.name : undefined,
      message: typeof rec.message === 'string' ? rec.message : undefined,
    });
    if (Array.isArray(rec.errors)) {
      for (const child of rec.errors.slice(0, 8)) visit(child, depth + 1);
    }
    if (rec.cause !== undefined) visit(rec.cause, depth + 1);
  };
  visit(error, 0);
  return signals;
}

export function isModelUnavailableError(error: unknown): boolean {
  const signals = collectErrorSignals(error);
  if (signals.length === 0) return false;
  const combinedMessage = signals
    .map((s) => s.message)
    .filter((m): m is string => Boolean(m))
    .join(' ');
  const codes = signals.map((s) => s.code).filter((c): c is string => Boolean(c));
  const explicitRefused =
    codes.some((c) => /ECONNREFUSED/i.test(c)) ||
    /ECONNREFUSED|connect(?:ion)?\s+refused/i.test(combinedMessage);
  if (explicitRefused) return true;
  if (NETWORK_ENDPOINT_UNREACHABLE_RE.test(combinedMessage)) {
    const timeoutWrapped =
      codes.some((c) => TIMEOUT_CAUSE_SIGNAL_RE.test(c)) ||
      signals.some((s) => s.name === 'TimeoutError' || s.name === 'AbortError');
    if (!timeoutWrapped) return true;
  }
  if (signals.some((s) => s.status === 404)) return true;
  return PERMANENT_MODEL_UNAVAILABLE_RE.test(combinedMessage);
}

export function isTransientInFlightBudgetError(error: unknown): boolean {
  const e = (error ?? {}) as ErrorLike;
  const message = typeof e.message === 'string' ? e.message : '';
  return TRANSIENT_IN_FLIGHT_BUDGET_RE.test(message);
}

export function isProviderScopedFailure(error: unknown, kind: string): boolean {
  const e = (error ?? {}) as ErrorLike & { statusCode?: number };
  const status =
    typeof e.status === 'number'
      ? e.status
      : typeof e.statusCode === 'number'
        ? e.statusCode
        : undefined;
  const message = typeof e.message === 'string' ? e.message : '';
  if (kind === 'quota_exhausted') return true;
  if (status === 402 || status === 401 || status === 403) return true;
  if (QUOTA_EXHAUSTED_MESSAGE_RE.test(message)) return true;
  return false;
}

export function classifyError(error: unknown): { kind: string; retryAfterSec?: number } {
  const e = (error ?? {}) as ErrorLike & { statusCode?: number };
  const status =
    typeof e.status === 'number'
      ? e.status
      : typeof e.statusCode === 'number'
        ? e.statusCode
        : undefined;
  const code = typeof e.code === 'string' ? e.code : '';
  const message = typeof e.message === 'string' ? e.message : '';
  const retryAfterSec = typeof e.retryAfterSec === 'number' ? e.retryAfterSec : undefined;

  if (isModelUnavailableError(error)) {
    return { kind: '503', retryAfterSec: MODEL_QUARANTINE_COOLDOWN_SEC };
  }
  const hasTimeoutSignal = collectErrorSignals(error).some(
    (s) =>
      s.name === 'TimeoutError' ||
      s.name === 'AbortError' ||
      (s.code !== undefined && TIMEOUT_CAUSE_SIGNAL_RE.test(s.code)),
  );
  if (status === 402 || code === 'quota_exhausted' || QUOTA_EXHAUSTED_MESSAGE_RE.test(message))
    return { kind: 'quota_exhausted', retryAfterSec };
  if (status === 429 || code === 'rate_limit' || /rate[_ ]?limit|too many requests/i.test(message))
    return { kind: '429', retryAfterSec };
  if (status === 503 || code === 'unavailable' || /service unavailable|overloaded/i.test(message))
    return { kind: '503', retryAfterSec };
  if (status === 408 || code === 'timeout' || e.name === 'AbortError' || hasTimeoutSignal || /timed? ?out/i.test(message))
    return { kind: 'timeout', retryAfterSec };
  if (status === 413 || code === 'context' || /context (window|length)|too many tokens|request too large|payload too large/i.test(message))
    return { kind: 'context', retryAfterSec };
  if (status !== undefined && status >= 500) return { kind: '503', retryAfterSec };
  return { kind: 'error', retryAfterSec };
}

/**
 * Canonical fallback tokens. Both contract tokens (`429`, `503`, `timeout`,
 * `quota_exhausted`) and human aliases (`rate_limit`, `quota`, `server_error`)
 * normalize to the same canonical key so matching is symmetric.
 */
function canonicalFallbackToken(token: string): string {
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

function shouldFallback(kind: string, fallbackOn: string[]): boolean {
  const canonicalKind = canonicalFallbackToken(kind);
  const normalized = fallbackOn.map(canonicalFallbackToken);
  if (normalized.includes(canonicalKind)) return true;
  // `quota_exhausted` and `429` are commonly grouped.
  if (canonicalKind === 'quota_exhausted' && normalized.includes('429')) return true;
  return false;
}

export interface ExecuteOptions<T> {
  candidates: Candidate[];
  fallbackOn: string[];
  execute: (candidate: Candidate, index: number) => Promise<T>;
  onCooldown: (nodeKey: string, reason: string, retryAfterSec?: number) => void;
  onSwitch?: (fromNode: string, toCandidate: Candidate, reason: string) => void;
}

export interface ExecuteResult<T> {
  result: T;
  candidate: Candidate;
  attempts: Array<{ nodeKey: string; error?: string }>;
}

/**
 * Run candidates in order until one succeeds. On a fallback-eligible error the
 * node is cooled down and the next candidate is tried; otherwise the error is
 * rethrown immediately. Cooldown/switch callbacks receive the canonical
 * Contract v1 reason token.
 */
export async function executeWithFallback<T>(options: ExecuteOptions<T>): Promise<ExecuteResult<T>> {
  const { candidates, fallbackOn, execute, onCooldown, onSwitch } = options;
  const attempts: Array<{ nodeKey: string; error?: string }> = [];
  if (!candidates.length) throw new Error('No eligible candidates for request.');

  let lastError: unknown;
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    try {
      const result = await execute(candidate, index);
      attempts.push({ nodeKey: candidate.nodeKey });
      return { result, candidate, attempts };
    } catch (error) {
      const { kind, retryAfterSec } = classifyError(error);
      const message = error instanceof Error ? error.message : String(error);
      attempts.push({ nodeKey: candidate.nodeKey, error: message });
      lastError = error;
      if (!shouldFallback(kind, fallbackOn)) throw error;
      onCooldown(candidate.nodeKey, kind, retryAfterSec);
      const next = candidates[index + 1];
      if (next && onSwitch) onSwitch(candidate.nodeKey, next, kind);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
