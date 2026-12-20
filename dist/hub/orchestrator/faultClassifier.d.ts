/**
 * Plan A Step 1 — Deterministic worker/task fault classifier.
 *
 * Worker faults (429/402/5xx/408/timeout/network/quota_exhausted/profile_busy)
 * never consume a task's logic-failure budget; they switch/cooldown the worker.
 * Task faults (unit-test/assertion failure, empty output, invalid JSON,
 * contract violations, unknown execution failures) count against the bounded
 * logic-failure budget (default 2) and eventually escalate.
 */
import type { FaultClassification } from './types';
export interface FaultClassifierOptions {
    status?: number;
    code?: string;
    message?: string;
    retryAfterSec?: number;
    faultClass?: 'worker_fault' | 'task_fault';
}
/**
 * Classify an exception / failure payload into worker_fault vs task_fault.
 * Pure and deterministic.
 */
export declare function classifyOrchestratorFault(error: unknown, options?: FaultClassifierOptions): FaultClassification;
/** Alias used by callers that only have an error/result payload. */
export declare const classifyWorkerFault: typeof classifyOrchestratorFault;
export declare function isWorkerFaultClassification(classification: FaultClassification): boolean;
//# sourceMappingURL=faultClassifier.d.ts.map