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
export declare function computeReceiptSha256(input: WorkerReceiptInput): string;
export declare function verifyWorkerReceipt(input: WorkerReceiptInput, reportedSha256: string | undefined | null): {
    ok: boolean;
    code?: string;
    reason?: string;
    expectedPrefix?: string;
};
//# sourceMappingURL=bossPolicy.d.ts.map