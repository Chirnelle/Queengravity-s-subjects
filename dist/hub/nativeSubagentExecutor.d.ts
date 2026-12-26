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
    /** Receipt contract version; see bossPolicy.computeReceiptSha256. */
    receipt_version?: string;
    /** False when no receipt secret is configured: receipt_sha256 is then empty. */
    receipt_signed?: boolean;
    receipt_error?: string;
    /** The signed execution facts, so Ask-Neon can recompute the receipt. */
    task_id?: string;
    worker_id?: string;
    post_snapshot_hash?: string;
    verify_exit_code?: number;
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