/**
 * Fallback routing: token estimation, candidate selection, and sequential
 * execution with cooldown classification (Contract v1 §3; UI v3.3 §1.1).
 */
import type { HubState, ProviderConfig, ProviderModelSpec, ProvidersConfigFile, TiersConfigFile, WorkbuddySourceId } from './types';
import type { WorkbuddyRoutingModelsInput } from './costRouter';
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
    configs: {
        providers: ProvidersConfigFile;
        tiers: TiersConfigFile;
    };
    visibleProviderIds: Set<string>;
    estimatedTokens: number;
    now?: number;
    /** Live WorkBuddy routing metadata: per-source map or legacy single snapshot. */
    workbuddyModels?: WorkbuddyRoutingModelsInput;
    /** REQ-029 — optional session/conversation scope override. */
    sessionId?: string;
}
/** Rough token estimate: ~3.5 chars/token plus prior history tokens. */
export declare function estimateRequestTokens(prompt: string, context?: string, historyTokens?: number): number;
/**
 * Build the ordered candidate list for a request via the unified routing plan
 * (Contract v1 §7.2). Disabled/cooldown/context/visibility filtering and
 * strategy ranking all live in `resolveRoutingPlan`.
 */
export declare function selectCandidates(options: SelectOptions): Candidate[];
/** Long node-level quarantine (6h) for retired, 404, or tool-unsupported models. */
export declare const MODEL_QUARANTINE_COOLDOWN_SEC: number;
/**
 * Long lock (24h) for a deactivated/disabled account: retrying the same node is
 * pointless until an operator restores it, so it is quarantined for far longer
 * than a transient failure.
 */
export declare const ACCOUNT_DEACTIVATED_COOLDOWN_SEC: number;
/** Minimum server-suggested wait (seconds) before it outranks local backoff. */
export declare const MIN_SERVER_RETRY_HINT_SEC = 60;
export declare function isModelUnavailableError(error: unknown): boolean;
export declare function isTransientInFlightBudgetError(error: unknown): boolean;
export declare function isProviderScopedFailure(error: unknown, kind: string): boolean;
export declare function classifyError(error: unknown): {
    kind: string;
    retryAfterSec?: number;
};
/** Outcome of reconciling a server retry hint against the local backoff ladder. */
export interface RetryAfterResolution {
    /** Cooldown to apply, in seconds. */
    cooldownSec: number;
    /** True when the adopted wait came from a server hint longer than the 60s floor. */
    fromServerHint: boolean;
    /** True when the caller should reset its local exponential backoff ladder. */
    resetBackoff: boolean;
}
/**
 * Reconcile a server-provided retry hint with the local exponential backoff.
 * A hint is only adopted when it asks to wait longer than `MIN_SERVER_RETRY_HINT_SEC`
 * (60s); otherwise the local `fallbackSec` is used. Adopting a server hint also
 * signals that the caller may reset its backoff ladder (`resetBackoff`).
 */
export declare function resolveRetryAfterCooldownSec(headersRetryAfterSec: number | null | undefined, resetAtMs: number | null | undefined, nowMs: number, fallbackSec: number): RetryAfterResolution;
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
    attempts: Array<{
        nodeKey: string;
        error?: string;
    }>;
}
/**
 * Run candidates in order until one succeeds. On a fallback-eligible error the
 * node is cooled down and the next candidate is tried; otherwise the error is
 * rethrown immediately. Cooldown/switch callbacks receive the canonical
 * Contract v1 reason token.
 */
export declare function executeWithFallback<T>(options: ExecuteOptions<T>): Promise<ExecuteResult<T>>;
//# sourceMappingURL=fallbackRouter.d.ts.map