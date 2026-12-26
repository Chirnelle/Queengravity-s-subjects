export type ActorRole = 'gemini_lead' | 'ag_boss_manager' | 'native_subagent' | 'external_subagent' | 'local_user' | 'system' | 'unknown';
export type BossActionClass = 'read' | 'dispatch' | 'manage' | 'implement' | 'unknown';
export interface BossConstraintRequest {
    architectureMode: string;
    collabMode?: string;
    actorRole?: ActorRole | string;
    action?: string;
    toolName?: string;
    leadCommandId?: string;
    bossStrictMode?: boolean;
    allowGeminiException?: boolean;
}
export interface BossConstraintDecision {
    allowed: boolean;
    code?: string;
    reason?: string;
    actionClass: BossActionClass;
    active: boolean;
    failOpen?: boolean;
}
export interface WorkerReceiptInput {
    taskId: string;
    workerId: string;
    billingDomain: string;
    postSnapshotHash: string;
    verifyExitCode: number;
    daemonSecret?: string;
}
export declare function normalizeActorRole(value: unknown): ActorRole;
export declare function classifyToolAction(toolName: string | undefined, action?: string): BossActionClass;
export declare function isBossStrictActive(input: {
    architectureMode?: string;
    collabMode?: string;
    bossStrictMode?: boolean;
}): boolean;
/** Pure decision for BOSS main-agent constraint. */
export declare function evaluateBossConstraint(req: BossConstraintRequest): BossConstraintDecision;
/**
 * Worker receipt v2, shared with Ask-Neon `compute_receipt_sha256`
 * (daemon/harness_ledger.py): HMAC-SHA256 keyed by the UTF-8 bytes of the
 * trimmed secret, over netstrings ("<utf8 byte length>:<bytes>,") of
 * RECEIPT_TAG, taskId, workerId, billingDomain, postSnapshotHash and the
 * decimal verifyExitCode. Vectors: src/__tests__/receipt-signing.test.ts.
 */
export declare const RECEIPT_VERSION = "v2";
export declare const RECEIPT_TAG = "agy-receipt-v2";
export declare function receiptMessage(input: Omit<WorkerReceiptInput, 'daemonSecret'>): Buffer;
/** Throws when no secret is given: an unkeyed receipt would prove nothing. */
export declare function computeReceiptSha256(input: WorkerReceiptInput): string;
export declare function verifyWorkerReceipt(input: WorkerReceiptInput, reportedSha256: string | undefined | null): {
    ok: boolean;
    code?: string;
    reason?: string;
};
//# sourceMappingURL=bossPolicy.d.ts.map