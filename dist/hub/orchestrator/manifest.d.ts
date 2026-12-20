/**
 * Plan A Step 1 — TaskManifest validation, redaction, truncation and
 * main-agent summary packing (<=10,000 chars RunWaitResult, <=2500 token digest).
 */
import { type DagTaskNode, type DagTaskStatus, type RunRecord, type RunWaitResult, type TaskManifest } from './types';
export declare const MAX_MANIFEST_SUMMARY_CHARS = 300;
export declare const MAX_MANIFEST_CHANGED_PATHS = 20;
export declare const MAX_MANIFEST_BYTES = 1024;
export declare const MAX_FAILURE_MESSAGE_CHARS = 200;
export declare const MAX_WAIT_RESULT_CHARS = 10000;
export declare const MAX_DIGEST_TOKENS = 2500;
export declare function isDagTaskStatus(value: unknown): value is DagTaskStatus;
export declare function charLength(text: string): number;
export declare function truncateManifestChars(text: string, maxChars: number): string;
export declare function jsonByteLength(value: unknown): number;
/** Shrink summary / failure / paths until serialized manifest fits 1024 bytes. */
export declare function enforceManifestQuantities(manifest: TaskManifest): TaskManifest;
export interface ManifestDefaults {
    taskId?: string;
    workerId?: string;
    durationMs?: number;
    attempts?: number;
}
/**
 * Lenient normalization of a manifest returned by an executor, with redaction
 * and hard 1024-byte / 300-char summary / 20-path limits enforced.
 */
export declare function normalizeTaskManifest(raw: unknown, defaults?: ManifestDefaults): TaskManifest;
/** Strict validation for persisted/external manifests; throws ORCH_MANIFEST_INVALID. */
export declare function assertManifestValid(raw: unknown): asserts raw is TaskManifest;
export interface ManifestTaskViolation {
    code: string;
    message: string;
}
/**
 * Validate changedPaths against task writeDomain / allowedPaths. Returns a
 * violation when the executor claims changes outside its write scope.
 */
export declare function checkManifestAgainstTask(manifest: TaskManifest, task: DagTaskNode): ManifestTaskViolation | null;
/** Build a <=maxTokens compact digest of manifests for the main agent. */
export declare function packManifestDigest(manifests: TaskManifest[], maxTokens?: number): string;
export interface BuildWaitResultOptions {
    maxChars?: number;
    overflowWriter?: (data: unknown) => string | undefined;
}
/**
 * Build a RunWaitResult whose JSON serialization stays within `maxChars`
 * (default 10,000). If even compacted manifests cannot fit, oldest tail entries
 * are dropped and `overflowUri` is populated via `overflowWriter` when present.
 */
export declare function buildRunWaitResult(run: RunRecord, manifests: TaskManifest[], options?: BuildWaitResultOptions): RunWaitResult;
//# sourceMappingURL=manifest.d.ts.map