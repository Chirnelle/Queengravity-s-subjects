import type { DagTaskNode } from './types';
export interface WorkspaceBaseline {
    version: 1;
    root: string;
    /** Display path -> `sha256:<hex>` | `stat:<size>:<mtimeMs>` | `link:<target>`. */
    files: Record<string, string>;
    /** True when the scan could not cover everything in scope. */
    truncated: boolean;
}
export interface WorkspaceChanges {
    changedPaths: string[];
    /** Hash of the changed contents; empty when nothing changed. */
    diffHash: string;
    truncated: boolean;
}
export interface EvidenceLimits {
    maxFiles?: number;
    maxHashBytes?: number;
    maxHashFileBytes?: number;
}
type EvidenceScope = Pick<DagTaskNode, 'writeDomain' | 'allowedPaths'>;
export declare function captureWorkspaceBaseline(root: string, scope: EvidenceScope, limits?: EvidenceLimits): Promise<WorkspaceBaseline>;
export declare function diffWorkspaceBaseline(baseline: WorkspaceBaseline, scope: EvidenceScope, limits?: EvidenceLimits): Promise<WorkspaceChanges>;
export declare function parseWorkspaceBaseline(raw: string | null | undefined, root: string): WorkspaceBaseline | null;
export interface CompletionReport {
    status: 'completed' | 'failed' | 'needs_input';
    summary: string;
}
/**
 * Read the worker's explicit outcome. Tolerates malformed JSON or a missing
 * closing tag as long as a single status is readable; returns null when the
 * worker never stated an outcome.
 */
export declare function parseCompletionReport(text: string): CompletionReport | null;
/** The reply without its report trailer: the text handed to dependent tasks. */
export declare function stripCompletionReport(text: string): string;
export {};
//# sourceMappingURL=evidence.d.ts.map