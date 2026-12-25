import type { NativeEscalationDecision, NativeEscalationInput } from './nativeEscalationPolicy';
import { NativeQuotaLedger, type LedgerBillingDomain } from './nativeQuotaLedger';
import { runAgyNative, type AgyNativeRunResult } from './drivers/agyNativeDriver';
export interface NativeRunRequest {
    taskId: string;
    prompt: string;
    cwd: string;
    commandId?: string;
    sessionId?: string;
    actorRole?: string;
    taskKind?: NativeEscalationInput['taskKind'];
    complexity?: NativeEscalationInput['complexity'];
    fileCount?: number;
    hasWriteDomain?: boolean;
    hasVerifyCmd?: boolean;
    priorCheapAttempts?: number;
    priorCheapFailures?: NativeEscalationInput['priorCheapFailures'];
    priorCheapFailureCount?: number;
    priorExternalMidAttempts?: number;
    estimatedTokens?: number;
    modelSlug?: string;
    mode?: string;
    timeoutMs?: number;
    postSnapshotHash?: string;
    verifyExitCode?: number;
    manualOverride?: boolean;
    localUserConfirmed?: boolean;
    turboGrant?: NativeEscalationInput['turboGrant'];
}
export interface NativeRunOutcome {
    ok: boolean;
    dispatched: boolean;
    code: string;
    decision: NativeEscalationDecision;
    ledgerRecord?: Record<string, unknown>;
    result?: AgyNativeRunResult;
    receipt_sha256?: string;
    billing_domain: LedgerBillingDomain;
    error?: string;
}
export type AgyRunner = typeof runAgyNative;
export interface NativeExecutorDeps {
    hubDir?: string;
    env?: NodeJS.ProcessEnv;
    now?: () => number;
    ledger?: NativeQuotaLedger;
    runAgy?: AgyRunner;
}
export declare function getOrCreateLedger(deps: NativeExecutorDeps): NativeQuotaLedger;
export declare function executeNativeSubagent(req: NativeRunRequest, deps?: NativeExecutorDeps): Promise<NativeRunOutcome>;
//# sourceMappingURL=nativeSubagentExecutor.d.ts.map