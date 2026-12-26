/**
 * Plan A Step 1 — Zero-dependency atomic JSON + JSONL blackboard store.
 *
 * Layout under `<baseDir>/runs/<runId>/`:
 *   run.json             (atomic write + .bak fallback)
 *   events.jsonl         (append-only events)
 *   manifests/<taskId>.json
 *   summary.json         (optional overflow for oversized RunWaitResult)
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteJsonWithBackup } from '../atomicJson';
import {
  ORCH_MANIFEST_INVALID,
  ORCH_TASK_SPEC_INVALID,
  OrchestratorValidationError,
  createEmptyRunStats,
  type HandoffFields,
  type HandoffParseResult,
  type OrchestratorCheckpointMessage,
  type OrchestratorStore,
  type RunEvent,
  type RunRecord,
  type TaskBlobName,
  type TaskManifest,
} from './types';
import { assertManifestValid } from './manifest';
import {
  appendTaskCheckpoint,
  readTaskCheckpoint,
  readTaskHandoff,
  writeTaskCheckpoint,
  writeTaskHandoff,
} from './checkpoint';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function assertSafeStoreId(id: string, kind: 'run' | 'task'): string {
  if (typeof id !== 'string' || !SAFE_ID.test(id) || id.includes('..')) {
    if (kind === 'task') {
      throw new OrchestratorValidationError(ORCH_MANIFEST_INVALID, `Unsafe taskId for store: ${String(id)}`);
    }
    throw new OrchestratorValidationError(ORCH_TASK_SPEC_INVALID, `Unsafe runId for store: ${String(id)}`);
  }
  return id;
}

function isRunRecordLike(value: unknown, expectedRunId?: string): value is RunRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (r.version !== 1) return false;
  if (typeof r.runId !== 'string' || !r.runId) return false;
  if (expectedRunId && r.runId !== expectedRunId) return false;
  const dag = r.dag as Record<string, unknown> | undefined;
  if (!dag || typeof dag !== 'object' || !Array.isArray((dag as Record<string, unknown>).tasks)) return false;
  if (!r.taskStates || typeof r.taskStates !== 'object' || Array.isArray(r.taskStates)) return false;
  if (!Array.isArray(r.workerSnapshots)) return false;
  if (!Array.isArray(r.escalations)) return false;
  return true;
}

function readJsonFile(filePath: string): unknown {
  try {
    if (!fs.existsSync(filePath)) return undefined;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw || raw.trim() === '') return undefined;
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export interface OrchestratorCheckpointStore {
  taskDir(runId: string, taskId: string): string;
  saveCheckpoint(runId: string, taskId: string, messages: unknown[]): string | void;
  appendCheckpoint(runId: string, taskId: string, messages: unknown[]): void;
  loadCheckpoint(runId: string, taskId: string): OrchestratorCheckpointMessage[];
  saveHandoff(runId: string, taskId: string, fields: Partial<HandoffFields>): string | void;
  loadHandoff(runId: string, taskId: string): HandoffParseResult | null;
}

export function getCheckpointStore(store: unknown): OrchestratorCheckpointStore | null {
  if (!store || typeof store !== 'object') return null;
  const candidate = store as Partial<OrchestratorCheckpointStore>;
  if (
    typeof candidate.taskDir === 'function' &&
    typeof candidate.saveCheckpoint === 'function' &&
    typeof candidate.appendCheckpoint === 'function' &&
    typeof candidate.loadCheckpoint === 'function' &&
    typeof candidate.saveHandoff === 'function' &&
    typeof candidate.loadHandoff === 'function'
  ) {
    return candidate as OrchestratorCheckpointStore;
  }
  return null;
}

export interface FileBlackboardStoreOptions {
  baseDir: string;
}

export class FileBlackboardStore implements OrchestratorStore, OrchestratorCheckpointStore {
  readonly baseDir: string;
  readonly runsRoot: string;

  constructor(baseDirOrOptions: string | FileBlackboardStoreOptions) {
    const baseDir =
      typeof baseDirOrOptions === 'string' ? baseDirOrOptions : baseDirOrOptions?.baseDir;
    if (typeof baseDir !== 'string' || baseDir.trim() === '') {
      throw new OrchestratorValidationError(ORCH_TASK_SPEC_INVALID, 'FileBlackboardStore baseDir is required');
    }
    this.baseDir = path.resolve(baseDir);
    this.runsRoot = path.join(this.baseDir, 'runs');
  }

  private ensureRunDir(runId: string): string {
    assertSafeStoreId(runId, 'run');
    const dir = path.join(this.runsRoot, runId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  private runFile(runId: string): string {
    return path.join(this.ensureRunDir(runId), 'run.json');
  }

  private eventsFile(runId: string): string {
    return path.join(this.ensureRunDir(runId), 'events.jsonl');
  }

  private manifestFile(runId: string, taskId: string): string {
    assertSafeStoreId(taskId, 'task');
    const dir = path.join(this.ensureRunDir(runId), 'manifests');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return path.join(dir, `${taskId}.json`);
  }

  initRun(state: RunRecord): void {
    const dir = this.ensureRunDir(state.runId);
    const manifestsDir = path.join(dir, 'manifests');
    fs.mkdirSync(manifestsDir, { recursive: true, mode: 0o700 });
    atomicWriteJsonWithBackup(path.join(dir, 'run.json'), state);
    // Fresh run starts with an empty event log.
    fs.writeFileSync(path.join(dir, 'events.jsonl'), '', { encoding: 'utf8', mode: 0o600 });
  }

  saveRun(state: RunRecord): void {
    atomicWriteJsonWithBackup(this.runFile(state.runId), state);
  }

  appendEvent(runId: string, ev: RunEvent): void {
    const file = this.eventsFile(runId);
    const line = `${JSON.stringify(ev)}\n`;
    fs.appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 });
  }

  saveManifest(runId: string, m: TaskManifest): void {
    assertManifestValid(m);
    atomicWriteJsonWithBackup(this.manifestFile(runId, m.taskId), m);
  }

  loadRun(runId: string): RunRecord | null {
    assertSafeStoreId(runId, 'run');
    const dir = path.join(this.runsRoot, runId);
    const primaryPath = path.join(dir, 'run.json');
    const backupPath = `${primaryPath}.bak`;
    let parsed = readJsonFile(primaryPath);
    if (!isRunRecordLike(parsed, runId)) {
      parsed = readJsonFile(backupPath);
    }
    if (!isRunRecordLike(parsed, runId)) return null;
    const record = parsed as RunRecord;
    // Defensive normalization for older/partial files.
    return {
      ...record,
      status: record.status ?? 'RUNNING',
      seq: typeof record.seq === 'number' ? record.seq : 0,
      createdAt: typeof record.createdAt === 'number' ? record.createdAt : 0,
      updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : 0,
      taskStates: record.taskStates ?? {},
      workerSnapshots: record.workerSnapshots ?? [],
      escalations: record.escalations ?? [],
      stats: {
        ...createEmptyRunStats(record.dag?.tasks?.length ?? 0),
        ...(record.stats ?? {}),
      },
    };
  }

  loadManifest(runId: string, taskId: string): TaskManifest | null {
    const parsed = readJsonFile(this.manifestFile(runId, taskId));
    if (!parsed || typeof parsed !== 'object') return null;
    try {
      assertManifestValid(parsed);
      return parsed as TaskManifest;
    } catch {
      return null;
    }
  }

  loadEvents(runId: string): RunEvent[] {
    try {
      const raw = fs.readFileSync(this.eventsFile(runId), 'utf8');
      const out: RunEvent[] = [];
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line) as RunEvent;
          if (ev && typeof ev === 'object' && typeof ev.type === 'string') out.push(ev);
        } catch {
          /* skip corrupt line */
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  saveOverflow(runId: string, data: unknown): string {
    const dir = this.ensureRunDir(runId);
    const file = path.join(dir, 'summary.json');
    atomicWriteJsonWithBackup(file, data);
    return `runs/${runId}/summary.json`;
  }

  private tasksRoot(runId: string): string {
    assertSafeStoreId(runId, 'run');
    return path.join(this.runDir(runId), 'tasks');
  }

  taskDir(runId: string, taskId: string): string {
    assertSafeStoreId(runId, 'run');
    return path.join(this.tasksRoot(runId), assertSafeStoreId(taskId, 'task'));
  }

  saveCheckpoint(runId: string, taskId: string, messages: unknown[]): string {
    assertSafeStoreId(runId, 'run');
    assertSafeStoreId(taskId, 'task');
    return writeTaskCheckpoint(this.tasksRoot(runId), taskId, messages);
  }

  appendCheckpoint(runId: string, taskId: string, messages: unknown[]): void {
    assertSafeStoreId(runId, 'run');
    assertSafeStoreId(taskId, 'task');
    appendTaskCheckpoint(this.tasksRoot(runId), taskId, messages);
  }

  loadCheckpoint(runId: string, taskId: string): OrchestratorCheckpointMessage[] {
    assertSafeStoreId(runId, 'run');
    assertSafeStoreId(taskId, 'task');
    return readTaskCheckpoint(this.tasksRoot(runId), taskId);
  }

  saveHandoff(runId: string, taskId: string, fields: Partial<HandoffFields>): string {
    assertSafeStoreId(runId, 'run');
    assertSafeStoreId(taskId, 'task');
    return writeTaskHandoff(this.tasksRoot(runId), taskId, fields);
  }

  loadHandoff(runId: string, taskId: string): HandoffParseResult | null {
    assertSafeStoreId(runId, 'run');
    assertSafeStoreId(taskId, 'task');
    return readTaskHandoff(this.tasksRoot(runId), taskId);
  }

  saveTaskBlob(runId: string, taskId: string, name: TaskBlobName, content: string): void {
    const dir = this.taskDir(runId, taskId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, name);
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, file);
  }

  loadTaskBlob(runId: string, taskId: string, name: TaskBlobName): string | null {
    try {
      return fs.readFileSync(path.join(this.taskDir(runId, taskId), name), 'utf8');
    } catch {
      return null;
    }
  }

  runDir(runId: string): string {
    assertSafeStoreId(runId, 'run');
    return path.join(this.runsRoot, runId);
  }
}

export function createFileBlackboardStore(
  baseDirOrOptions: string | FileBlackboardStoreOptions,
): FileBlackboardStore {
  return new FileBlackboardStore(baseDirOrOptions);
}
