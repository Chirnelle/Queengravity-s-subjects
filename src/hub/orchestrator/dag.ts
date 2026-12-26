/**
 * Plan A Step 1 — DAG validation, readiness, write-domain overlap & cascade skip.
 *
 * Pure deterministic helpers (filesystem touched only for optional symlink checks
 * of absolute writeDomains that exist on disk).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPathWithinWriteDomain, normalizeRelativePath } from '../contractV1';
import {
  ORCH_DAG_CYCLE,
  ORCH_DUPLICATE_TASK,
  ORCH_INVALID_TASK_ID,
  ORCH_TASK_SPEC_INVALID,
  ORCH_UNKNOWN_DEP,
  ORCH_WRITE_DOMAIN_INVALID,
  OrchestratorValidationError,
  isWorkerTier,
  type DagSpec,
  type DagTaskNode,
  type TaskStateRecord,
} from './types';

const SAFE_TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isSafeTaskId(taskId: unknown): taskId is string {
  return typeof taskId === 'string' && SAFE_TASK_ID.test(taskId) && !taskId.includes('..');
}

export function hasParentTraversal(input: string): boolean {
  return input.split(/[\\/]+/).some((seg) => seg === '..');
}

function isAbsoluteLike(input: string): boolean {
  return input.startsWith('/') || /^[A-Za-z]:[\\/]/.test(input);
}

function toPosix(input: string): string {
  return input.replace(/\\/g, '/');
}

function hasWildcard(input: string): boolean {
  return /[*?]/.test(input);
}

function pathExistsAsSymlinkChain(absoluteTarget: string): boolean {
  const resolved = path.resolve(absoluteTarget);
  const parsed = path.parse(resolved);
  const parts = resolved
    .slice(parsed.root.length)
    .split(/[\\/]+/)
    .filter((p) => p && p !== '.' && p !== '..');
  let current = parsed.root;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) return true;
    } catch {
      // Non-existent segment: further segments cannot exist either.
      return false;
    }
  }
  return false;
}

/**
 * Validate a single task path (`allowedPaths` entry or `outputUri`) against
 * `writeDomain`: must be within writeDomain, must not contain `..` traversal,
 * and must not traverse a symlink when the domain is an absolute existing path.
 */
export function validateWriteDomainPath(
  candidate: unknown,
  writeDomain: string,
  field: string,
  taskId: string,
): string {
  if (typeof candidate !== 'string' || candidate.trim() === '') {
    throw new OrchestratorValidationError(
      ORCH_WRITE_DOMAIN_INVALID,
      `Task ${taskId}: ${field} must be a non-empty path string`,
      { taskId, field },
    );
  }
  const value = candidate.trim();
  if (value.includes('\0')) {
    throw new OrchestratorValidationError(
      ORCH_WRITE_DOMAIN_INVALID,
      `Task ${taskId}: ${field} contains a NUL byte`,
      { taskId, field },
    );
  }
  if (hasParentTraversal(value)) {
    throw new OrchestratorValidationError(
      ORCH_WRITE_DOMAIN_INVALID,
      `Task ${taskId}: ${field} contains '..' traversal: ${value}`,
      { taskId, field, path: value },
    );
  }
  const normalizedValue = toPosix(value);
  const normalizedDomain = toPosix(writeDomain);
  const absolute = isAbsoluteLike(value) || isAbsoluteLike(normalizedValue);
  const driveRelative = !absolute && /^[A-Za-z]:/.test(normalizedValue);
  if (driveRelative) {
    throw new OrchestratorValidationError(
      ORCH_WRITE_DOMAIN_INVALID,
      `Task ${taskId}: ${field} escapes writeDomain: ${value}`,
      { taskId, field, path: value, writeDomain },
    );
  }
  if (absolute) {
    if (!isPathWithinWriteDomain(normalizedValue, normalizedDomain)) {
      throw new OrchestratorValidationError(
        ORCH_WRITE_DOMAIN_INVALID,
        `Task ${taskId}: ${field} escapes writeDomain: ${value}`,
        { taskId, field, path: value, writeDomain },
      );
    }
  }
  // Relative paths are implicitly inside writeDomain after rejecting '..'.
  if ((isAbsoluteLike(writeDomain) || isAbsoluteLike(normalizedDomain)) && !hasWildcard(value)) {
    const target = absolute ? normalizedValue : path.join(writeDomain, value);
    const domainAbs = path.resolve(writeDomain);
    if (pathExistsAsSymlinkChain(domainAbs) || pathExistsAsSymlinkChain(target)) {
      throw new OrchestratorValidationError(
        ORCH_WRITE_DOMAIN_INVALID,
        `Task ${taskId}: ${field} traverses a symlink: ${value}`,
        { taskId, field, path: value, writeDomain },
      );
    }
  } else if (!isAbsoluteLike(writeDomain) && hasWildcard(writeDomain)) {
    throw new OrchestratorValidationError(
      ORCH_WRITE_DOMAIN_INVALID,
      `Task ${taskId}: writeDomain must not contain wildcards: ${writeDomain}`,
      { taskId, writeDomain },
    );
  }
  return value;
}

export interface NormalizedDagSpec extends DagSpec {
  tasks: DagTaskNode[];
}

/**
 * Validate and normalize a DagSpec. Throws OrchestratorValidationError with
 * stable codes: ORCH_DUPLICATE_TASK, ORCH_UNKNOWN_DEP, ORCH_DAG_CYCLE,
 * ORCH_WRITE_DOMAIN_INVALID, ORCH_INVALID_TASK_ID, ORCH_TASK_SPEC_INVALID.
 */
export function validateDagSpec(spec: DagSpec): NormalizedDagSpec {
  if (!spec || typeof spec !== 'object' || !Array.isArray(spec.tasks)) {
    throw new OrchestratorValidationError(ORCH_TASK_SPEC_INVALID, 'DagSpec.tasks must be an array');
  }
  if (spec.tasks.length === 0) {
    throw new OrchestratorValidationError(ORCH_TASK_SPEC_INVALID, 'DagSpec.tasks must contain at least one task');
  }
  if (typeof spec.goal !== 'string' || !spec.goal.trim()) {
    throw new OrchestratorValidationError(ORCH_TASK_SPEC_INVALID, 'DagSpec.goal must be a non-empty string');
  }
  const seen = new Set<string>();
  const tasks: DagTaskNode[] = [];

  for (const raw of spec.tasks) {
    if (!raw || typeof raw !== 'object') {
      throw new OrchestratorValidationError(ORCH_TASK_SPEC_INVALID, 'Each DAG task must be an object');
    }
    const taskId = (raw as DagTaskNode).taskId;
    if (!isSafeTaskId(taskId)) {
      throw new OrchestratorValidationError(
        ORCH_INVALID_TASK_ID,
        `Invalid taskId: ${String(taskId)}`,
        { taskId: String(taskId) },
      );
    }
    if (seen.has(taskId)) {
      throw new OrchestratorValidationError(ORCH_DUPLICATE_TASK, `Duplicate taskId: ${taskId}`, { taskId });
    }
    seen.add(taskId);

    if (!isWorkerTier((raw as DagTaskNode).tier)) {
      throw new OrchestratorValidationError(
        ORCH_TASK_SPEC_INVALID,
        `Task ${taskId}: invalid tier ${String((raw as DagTaskNode).tier)}`,
        { taskId },
      );
    }
    if ((raw as DagTaskNode).mode !== 'batch_idempotent' && (raw as DagTaskNode).mode !== 'long_tool') {
      throw new OrchestratorValidationError(
        ORCH_TASK_SPEC_INVALID,
        `Task ${taskId}: invalid mode ${String((raw as DagTaskNode).mode)}`,
        { taskId },
      );
    }
    const writeDomain = typeof raw.writeDomain === 'string' ? raw.writeDomain.trim() : '';
    if (!writeDomain || writeDomain.includes('\0') || hasParentTraversal(writeDomain) || hasWildcard(writeDomain)) {
      throw new OrchestratorValidationError(
        ORCH_WRITE_DOMAIN_INVALID,
        `Task ${taskId}: invalid writeDomain: ${String(raw.writeDomain)}`,
        { taskId },
      );
    }
    const allowedPathsRaw = Array.isArray(raw.allowedPaths) ? raw.allowedPaths : [];
    const allowedPaths: string[] = [];
    for (const entry of allowedPathsRaw) {
      allowedPaths.push(validateWriteDomainPath(entry, writeDomain, 'allowedPaths', taskId));
    }
    const outputUri = validateWriteDomainPath(raw.outputUri, writeDomain, 'outputUri', taskId);

    const dependsOnRaw = Array.isArray(raw.dependsOn) ? raw.dependsOn : [];
    const dependsOn: string[] = [];
    for (const dep of dependsOnRaw) {
      if (typeof dep !== 'string' || dep.trim() === '') {
        throw new OrchestratorValidationError(
          ORCH_TASK_SPEC_INVALID,
          `Task ${taskId}: dependsOn entries must be non-empty strings`,
          { taskId },
        );
      }
      if (!dependsOn.includes(dep)) dependsOn.push(dep);
    }
    const inputUrisRaw = Array.isArray(raw.inputUris) ? raw.inputUris : raw.inputUris === undefined ? [] : raw.inputUris;
    if (!Array.isArray(inputUrisRaw) || inputUrisRaw.some((u) => typeof u !== 'string')) {
      throw new OrchestratorValidationError(
        ORCH_TASK_SPEC_INVALID,
        `Task ${taskId}: inputUris must be an array of strings`,
        { taskId },
      );
    }
    const acceptanceRaw = Array.isArray(raw.acceptanceCriteria) ? raw.acceptanceCriteria : [];
    if (acceptanceRaw.some((c) => typeof c !== 'string')) {
      throw new OrchestratorValidationError(
        ORCH_TASK_SPEC_INVALID,
        `Task ${taskId}: acceptanceCriteria must be an array of strings`,
        { taskId },
      );
    }
    const maxLogicFailuresRaw = raw.maxLogicFailures;
    let maxLogicFailures: number | undefined;
    if (maxLogicFailuresRaw !== undefined) {
      if (
        typeof maxLogicFailuresRaw !== 'number' ||
        !Number.isInteger(maxLogicFailuresRaw) ||
        maxLogicFailuresRaw < 1
      ) {
        throw new OrchestratorValidationError(
          ORCH_TASK_SPEC_INVALID,
          `Task ${taskId}: maxLogicFailures must be a positive integer`,
          { taskId },
        );
      }
      maxLogicFailures = maxLogicFailuresRaw;
    }
    tasks.push({
      taskId,
      title: typeof raw.title === 'string' ? raw.title : '',
      objective: typeof raw.objective === 'string' ? raw.objective : '',
      dependsOn,
      tier: raw.tier,
      ...(raw.allowUpgrade === true ? { allowUpgrade: true } : {}),
      mode: raw.mode,
      writeDomain,
      allowedPaths,
      inputUris: inputUrisRaw as string[],
      outputUri,
      acceptanceCriteria: acceptanceRaw as string[],
      ...(maxLogicFailures !== undefined ? { maxLogicFailures } : {}),
      ...(raw.allowNoChanges === true ? { allowNoChanges: true } : {}),
    });
  }

  // Dependency existence.
  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      if (!seen.has(dep)) {
        throw new OrchestratorValidationError(
          ORCH_UNKNOWN_DEP,
          `Task ${task.taskId} depends on unknown task ${dep}`,
          { taskId: task.taskId, dep },
        );
      }
    }
  }

  // Kahn cycle detection (deterministic).
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const task of tasks) {
    indegree.set(task.taskId, task.dependsOn.length);
    for (const dep of task.dependsOn) {
      const list = dependents.get(dep) ?? [];
      list.push(task.taskId);
      dependents.set(dep, list);
    }
  }
  const queue: string[] = tasks.filter((t) => (indegree.get(t.taskId) ?? 0) === 0).map((t) => t.taskId);
  const visited = new Set<string>();
  while (queue.length > 0) {
    const id = queue.shift() as string;
    if (visited.has(id)) continue;
    visited.add(id);
    for (const next of dependents.get(id) ?? []) {
      const remaining = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, remaining);
      if (remaining === 0) queue.push(next);
    }
  }
  if (visited.size !== tasks.length) {
    const cyclic = tasks.filter((t) => !visited.has(t.taskId)).map((t) => t.taskId);
    throw new OrchestratorValidationError(
      ORCH_DAG_CYCLE,
      `DAG contains a dependency cycle involving: ${cyclic.join(', ')}`,
      { cyclicTaskIds: cyclic },
    );
  }

  return {
    ...spec,
    tasks,
    ...(spec.maxParallel !== undefined ? { maxParallel: Math.max(1, Math.floor(spec.maxParallel)) } : {}),
    ...(spec.maxWaitMs !== undefined ? { maxWaitMs: Math.max(0, Math.floor(spec.maxWaitMs)) } : {}),
  };
}

export function topologicalOrder(tasks: DagTaskNode[]): string[] {
  const byId = new Map(tasks.map((t) => [t.taskId, t]));
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const task of tasks) {
    indegree.set(task.taskId, task.dependsOn.length);
    for (const dep of task.dependsOn) {
      const list = dependents.get(dep) ?? [];
      list.push(task.taskId);
      dependents.set(dep, list);
    }
  }
  const queue = tasks.filter((t) => (indegree.get(t.taskId) ?? 0) === 0).map((t) => t.taskId);
  const order: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift() as string;
    if (!byId.has(id)) continue;
    order.push(id);
    for (const next of dependents.get(id) ?? []) {
      const remaining = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, remaining);
      if (remaining === 0) queue.push(next);
    }
  }
  return order;
}

export function getReadyTaskIds(
  tasks: DagTaskNode[],
  taskStates: Record<string, TaskStateRecord>,
): string[] {
  const ready: string[] = [];
  for (const task of tasks) {
    const state = taskStates[task.taskId];
    if (!state || state.status !== 'PENDING') continue;
    if (task.dependsOn.every((dep) => taskStates[dep]?.status === 'DONE')) {
      ready.push(task.taskId);
    }
  }
  return ready;
}

/** Normalize a relative/absolute path for write-domain overlap comparison. */
export function normalizeOverlapPath(input: string): string {
  const raw = toPosix(input).trim();
  const drive = raw.match(/^([A-Za-z]):(?:\/|$)/);
  const isAbs = raw.startsWith('/');
  const body = drive ? raw.slice(drive[0].length) : raw;
  const out: string[] = [];
  for (const seg of body.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length > 0) out.pop();
      else if (!isAbs && !drive) out.push('..');
    } else {
      out.push(seg);
    }
  }
  if (!drive && !isAbs && out.length === 0) return '.';
  const prefix = drive ? `${drive[1]}:/` : isAbs ? '/' : '';
  let result = prefix + out.join('/');
  while (result.length > 1 && result.endsWith('/')) result = result.slice(0, -1);
  return result.toLowerCase();
}

export function isWriteTask(task: DagTaskNode): boolean {
  return Array.isArray(task.allowedPaths) && task.allowedPaths.some((p) => typeof p === 'string' && p.trim() !== '');
}

export function pathsOverlap(aRaw: string, bRaw: string): boolean {
  const a = normalizeOverlapPath(aRaw);
  const b = normalizeOverlapPath(bRaw);
  if (a === '.' || b === '.') return true;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** True when any allowedPath of task A overlaps any allowedPath of task B. */
export function hasWriteDomainOverlap(aPaths: string[], bPaths: string[]): boolean {
  if (!Array.isArray(aPaths) || !Array.isArray(bPaths)) return false;
  const aClean = aPaths.filter((p) => typeof p === 'string' && p.trim() !== '');
  const bClean = bPaths.filter((p) => typeof p === 'string' && p.trim() !== '');
  if (aClean.length === 0 || bClean.length === 0) return false;
  for (const a of aClean) {
    for (const b of bClean) {
      if (pathsOverlap(a, b)) return true;
    }
  }
  return false;
}

export function taskConflictsWithRunning(
  candidate: DagTaskNode,
  runningTasks: DagTaskNode[],
): boolean {
  if (!isWriteTask(candidate)) return false;
  for (const running of runningTasks) {
    if (!isWriteTask(running)) continue;
    if (hasWriteDomainOverlap(candidate.allowedPaths, running.allowedPaths)) return true;
  }
  return false;
}

export function collectDownstreamTaskIds(taskId: string, tasks: DagTaskNode[]): string[] {
  const visited = new Set<string>();
  const queue: string[] = [taskId];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const task of tasks) {
      if (task.dependsOn.includes(current) && !visited.has(task.taskId)) {
        visited.add(task.taskId);
        queue.push(task.taskId);
      }
    }
  }
  return [...visited];
}

/**
 * Mark all transitive downstream tasks of `taskId` that have not started yet
 * as SKIPPED. Returns the list of newly skipped task ids.
 */
export function cascadeSkipDownstream(
  taskId: string,
  tasks: DagTaskNode[],
  taskStates: Record<string, TaskStateRecord>,
  nowMs: number = Date.now(),
): string[] {
  const skipped: string[] = [];
  for (const downstreamId of collectDownstreamTaskIds(taskId, tasks)) {
    const state = taskStates[downstreamId];
    if (!state) continue;
    if (state.status === 'PENDING' || state.status === 'READY') {
      state.status = 'SKIPPED';
      state.updatedAt = nowMs;
      skipped.push(downstreamId);
    }
  }
  return skipped;
}

/** Validate an absolute or relative artifact/output path helper for callers. */
export function normalizedRelative(input: string): string {
  return normalizeRelativePath(input);
}
