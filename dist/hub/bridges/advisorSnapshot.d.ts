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
 * Deterministic snapshot hash, identical to Ask-Neon's SnapshotManager.capture_snapshot.
 * Returns null when the path is not a Git repository root or git fails; callers treat
 * null as "no hash" and fail closed for write directives.
 */
export declare function computeWorkspaceSnapshotHash(workspacePath: string): string | null;
/**
 * Collect read-only workspace evidence for BossFacts.
 * Returned strings may contain raw workspace planning text; `buildBossFacts`
 * applies redaction + size trimming before anything leaves the Hub.
 */
export declare function collectWorkspaceEvidence(workspacePath: string, opts?: {
    snapshotHash?: string | null;
}): WorkspaceEvidence;
/**
 * Canonical workspace path, mirroring Ask-Neon `normalize_workspace_path`
 * (daemon/config.py): trim, expand `~`, make absolute (lexical `..` removal),
 * then resolve symlinks/junctions with realpath. Existing paths get their
 * on-disk spelling (including letter case on Windows); a missing tail is
 * appended to the deepest existing ancestor, like Python's non-strict realpath.
 */
export declare function canonicalWorkspacePath(workspacePath: string): string;
/**
 * Workspace id shared with Ask-Neon `compute_hub_workspace_id`:
 * "ws_" + first 12 hex chars of sha256(canonical path). Lead scopes, BossFacts
 * and the manager queue are keyed by it on both sides, so the two must agree.
 */
export declare function computeWorkspaceId(workspacePath: string): string;
/**
 * Id produced before canonicalization (path.resolve only, no realpath). Only
 * used to read stores written by older Hub builds; never written.
 */
export declare function computeLegacyWorkspaceId(workspacePath: string): string;
//# sourceMappingURL=advisorSnapshot.d.ts.map