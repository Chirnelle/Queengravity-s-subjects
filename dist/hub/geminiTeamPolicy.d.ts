/**
 * REQ-009 — Google AI Team multi-model Gemini routing policy.
 *
 * Pure, deterministic (0-token) policy module with zero Electron/IO dependencies.
 * Separates channel capabilities explicitly:
 *   - `native_subagent` (`invoke_subagent`): can select Gemini tier / modelName only;
 *     cannot inject thinkingBudget, responseSchema, or cachedContentName.
 *   - `api_agent` (`src/hub/drivers/apiAgent.ts`): supports full Google API controls
 *     (thinkingConfig, responseJsonSchema, cachedContentName) with 400 fallback.
 *
 * Escalation (`flash_lite` -> `flash` -> `pro`) is strictly gated on logic failures
 * (`app-logic` / `test-logic`) and budget guardrails — never blind escalation on
 * `env/dep`, `api/network`, `rate-limited`, or `quota-exhausted`.
 */
import type { WorkerTier } from './orchestrator/types';
import { type HubState, type ProviderConfig, type ThinkingLevel } from './types';
export type GeminiTeamTier = 'flash_lite' | 'flash' | 'pro';
export type GeminiExecutionChannel = 'native_subagent' | 'api_agent';
export type GeminiFailureKind = 'app-logic' | 'test-logic' | 'env/dep' | 'api/network' | 'config/data' | 'rate-limited' | 'quota-exhausted' | 'unknown';
export interface GeminiTaskProfileInput {
    tool?: 'offload_fast_task' | 'delegate_heavy_subagent' | 'native_subagent';
    channel?: GeminiExecutionChannel;
    selector?: string;
    typeName?: string;
    role?: string;
    objective?: string;
    hasWriteDomain?: boolean;
    estimatedInputTokens?: number;
    failureCount?: number;
    lastFailureKind?: GeminiFailureKind;
    preferStructuredJson?: boolean;
    /** Remaining USD budget; when <= 0, prevents paid tier escalation to `pro`. */
    remainingBudgetUsd?: number;
}
export interface GeminiTaskProfile {
    tier: GeminiTeamTier;
    thinkingLevel: ThinkingLevel;
    preferStructuredJson: boolean;
    allowUpgradeOnRetry: boolean;
    canApplyThinkingBudget: boolean;
    canApplyResponseSchema: boolean;
    canApplyCachedContent: boolean;
    escalatedFrom?: GeminiTeamTier;
    reason: string;
}
export interface GeminiCandidateContext {
    state: HubState;
    providers: ProviderConfig[];
    sessionId?: string;
    nowMs?: number;
    preferFree?: boolean;
}
export interface GeminiResolvedCandidate {
    providerId: string;
    modelId: string;
    isFree: boolean;
    source: 'google_native_pool' | 'google_api' | 'openrouter_free' | 'other_gemini' | 'native_passthrough';
}
export declare function mapWorkerTierToGeminiTier(workerTier: WorkerTier): GeminiTeamTier;
export declare function defaultThinkingLevelForTier(tier: GeminiTeamTier, hasWriteDomain?: boolean): ThinkingLevel;
export declare function classifyGeminiTaskProfile(input: GeminiTaskProfileInput): GeminiTaskProfile;
/**
 * Resolves the best available Gemini candidate for `tier`, respecting:
 *  - REQ-029 session effective state (Solo blocks dispatch -> returns null)
 *  - Provider disabled state & cooldowns (aligned with Google Native Pool)
 *  - REQ-021 free-first preference within the requested tier
 *  - Fallback to native IDE tier passthrough (`flash_lite` / `flash` / `pro`)
 */
export declare function resolveGeminiTeamCandidate(tier: GeminiTeamTier, ctx: GeminiCandidateContext): GeminiResolvedCandidate | null;
//# sourceMappingURL=geminiTeamPolicy.d.ts.map