import { type DagSpec, type DagTaskNode, type TaskStateRecord } from './types';
export declare function isSafeTaskId(taskId: unknown): taskId is string;
export declare function hasParentTraversal(input: string): boolean;
/**
 * Validate a single task path (`allowedPaths` entry or `outputUri`) against
 * `writeDomain`: must be within writeDomain, must not contain `..` traversal,
 * and must not traverse a symlink when the domain is an absolute existing path.
 */
export declare function validateWriteDomainPath(candidate: unknown, writeDomain: string, field: string, taskId: string): string;
export interface NormalizedDagSpec extends DagSpec {
    tasks: DagTaskNode[];
}
/**
 * Validate and normalize a DagSpec. Throws OrchestratorValidationError with
 * stable codes: ORCH_DUPLICATE_TASK, ORCH_UNKNOWN_DEP, ORCH_DAG_CYCLE,
 * ORCH_WRITE_DOMAIN_INVALID, ORCH_INVALID_TASK_ID, ORCH_TASK_SPEC_INVALID.
 */
export declare function validateDagSpec(spec: DagSpec): NormalizedDagSpec;
export declare function topologicalOrder(tasks: DagTaskNode[]): string[];
export declare function getReadyTaskIds(tasks: DagTaskNode[], taskStates: Record<string, TaskStateRecord>): string[];
/** Normalize a relative/absolute path for write-domain overlap comparison. */
export declare function normalizeOverlapPath(input: string): string;
export declare function isWriteTask(task: DagTaskNode): boolean;
export declare function pathsOverlap(aRaw: string, bRaw: string): boolean;
/** True when any allowedPath of task A overlaps any allowedPath of task B. */
export declare function hasWriteDomainOverlap(aPaths: string[], bPaths: string[]): boolean;
export declare function taskConflictsWithRunning(candidate: DagTaskNode, runningTasks: DagTaskNode[]): boolean;
export declare function collectDownstreamTaskIds(taskId: string, tasks: DagTaskNode[]): string[];
/**
 * Mark all transitive downstream tasks of `taskId` that have not started yet
 * as SKIPPED. Returns the list of newly skipped task ids.
 */
export declare function cascadeSkipDownstream(taskId: string, tasks: DagTaskNode[], taskStates: Record<string, TaskStateRecord>, nowMs?: number): string[];
/** Validate an absolute or relative artifact/output path helper for callers. */
export declare function normalizedRelative(input: string): string;
//# sourceMappingURL=dag.d.ts.map