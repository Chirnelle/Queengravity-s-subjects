/**
 * R46b — cheap-first external routing and strict Antigravity-native escalation.
 *
 * Default is `external_cheap_first`: native pro is only eligible after real
 * cheap failures, deterministic verification exists, and hard budgets pass.
 * Single-file/format/comments/no-verify tasks can never escalate to native.
 */
import type { NativeRoutingMode } from './harnessConfig';
export type EscalationChannel = 'external_cheap' | 'external_mid' | 'antigravity_native';
export type EscalationBillingDomain = 'external_free' | 'external_cheap' | 'external_mid' | 'antigravity_native';
export interface PriorCheapFailure {
    exitCode?: number | null;
    failed?: boolean;
    verifyFailed?: boolean;
    reason?: string;
}
export interface TurboGrantState {
    active: boolean;
    scope?: string;
    expiresAt?: number;
}
export interface NativeEscalationInput {
    routingMode?: NativeRoutingMode;
    nativeEnabled: boolean;
    escalationEnabled?: boolean;
    actorRole?: string;
    taskId: string;
    commandId?: string;
    sessionId?: string;
    taskKind?: 'single_file' | 'format' | 'comments' | 'docs' | 'bugfix' | 'multi_file' | 'architecture' | 'unknown';
    complexity?: 'low' | 'medium' | 'high';
    fileCount?: number;
    hasWriteDomain?: boolean;
    hasVerifyCmd?: boolean;
    priorCheapAttempts?: number;
    priorCheapFailures?: PriorCheapFailure[];
    priorCheapFailureCount?: number;
    minCheapAttempts?: number;
    requirePriorFailure?: boolean;
    priorExternalMidAttempts?: number;
    tryExternalMidBeforeNative?: boolean;
    nativeAvailable?: boolean;
    nativeCooldown?: boolean;
    nativeConcurrencyBusy?: boolean;
    totalTasksInWindow?: number;
    nativeTasksInWindow?: number;
    quotaShareCap?: number;
    maxPerCommand?: number;
    maxPerSession?: number;
    maxPerDay?: number;
    usedPerCommand?: number;
    usedPerSession?: number;
    usedPerDay?: number;
    maxTokensPerTask?: number;
    estimatedTokens?: number;
    turboGrant?: TurboGrantState;
    nowMs?: number;
    localUserConfirmed?: boolean;
    manualOverride?: boolean;
}
export interface NativeEscalationDecision {
    allowed: boolean;
    channel: EscalationChannel;
    billingDomain: EscalationBillingDomain;
    tier: 'free' | 'cheap' | 'mid' | 'pro';
    code: string;
    reason: string;
    requiresLocalConfirmation: boolean;
    checks: Record<string, boolean>;
}
export declare function isRealCheapFailure(f: PriorCheapFailure): boolean;
export declare function isIneligibleNativeTask(input: NativeEscalationInput): string | null;
export declare function evaluateNativeEscalation(input: NativeEscalationInput): NativeEscalationDecision;
//# sourceMappingURL=nativeEscalationPolicy.d.ts.map