export type FaithfulFailureClass = 'none' | 'env_or_rate_limit' | 'verify_failed' | 'logic_unresolved';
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
    reasonCode: 'LOOP_REPEATED_ERROR' | 'LOOP_OSCILLATING_DIFF' | 'INSUFFICIENT_FAITHFUL_EVIDENCE' | 'NO_LOOP_DETECTED';
    faithfulAttemptsCount: number;
    repeatedErrorFingerprint?: string;
    oscillatingDiffHash?: string;
    evidenceAttemptIds: string[];
    detail: string;
}
export declare function isNonFaithfulEnvFailure(codeOrReason?: string | null): boolean;
export declare function computeErrorFingerprint(errorText: string): string;
export declare class LoopDeadlockDetector {
    private readonly recordsBySession;
    private readonly maxPerSession;
    constructor(options?: {
        maxPerSession?: number;
    });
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
    }): FaithfulExecutionRecord;
    getRecords(sessionId: string): FaithfulExecutionRecord[];
    clearSession(sessionId: string): void;
    evaluate(sessionId: string, options?: {
        minRepeatedFailures?: number;
        requiredAttemptIds?: string[];
    }): LoopDeadlockEvaluation;
}
export declare const sharedLoopDeadlockDetector: LoopDeadlockDetector;
//# sourceMappingURL=loopDeadlockDetector.d.ts.map