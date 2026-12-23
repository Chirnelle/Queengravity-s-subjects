export interface WorkspaceDirtySummary {
    count: number;
    files: string[];
}
export interface WorkspacePlanningDigest {
    brief: string | null;
    currentPhase: string | null;
}
export interface WorkspaceEvidence {
    snapshotHash: string;
    gitBranch: string | null;
    gitHeadShort: string | null;
    dirtySummary: WorkspaceDirtySummary;
    planningDigest: WorkspacePlanningDigest;
}
/**
 * Compute a deterministic SHA-256 workspace snapshot hash.
 * Returns null when the workspace path does not exist / is not a directory.
 */
export declare function computeWorkspaceSnapshotHash(workspacePath: string, opts?: {
    writeDomain?: string;
}): string | null;
/**
 * Collect read-only workspace evidence for BossFacts.
 * Returned strings may contain raw workspace planning text; `buildBossFacts`
 * applies redaction + size trimming before anything leaves the Hub.
 */
export declare function collectWorkspaceEvidence(workspacePath: string, opts?: {
    snapshotHash?: string | null;
}): WorkspaceEvidence;
export declare function computeWorkspaceId(workspacePath: string): string;
//# sourceMappingURL=advisorSnapshot.d.ts.map