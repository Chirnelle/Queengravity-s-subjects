import { type HandoffFields, type HandoffParseResult, type OrchestratorCheckpointMessage, type OrchestratorStore, type RunEvent, type RunRecord, type TaskBlobName, type TaskManifest } from './types';
export declare function assertSafeStoreId(id: string, kind: 'run' | 'task'): string;
export interface OrchestratorCheckpointStore {
    taskDir(runId: string, taskId: string): string;
    saveCheckpoint(runId: string, taskId: string, messages: unknown[]): string | void;
    appendCheckpoint(runId: string, taskId: string, messages: unknown[]): void;
    loadCheckpoint(runId: string, taskId: string): OrchestratorCheckpointMessage[];
    saveHandoff(runId: string, taskId: string, fields: Partial<HandoffFields>): string | void;
    loadHandoff(runId: string, taskId: string): HandoffParseResult | null;
}
export declare function getCheckpointStore(store: unknown): OrchestratorCheckpointStore | null;
export interface FileBlackboardStoreOptions {
    baseDir: string;
}
export declare class FileBlackboardStore implements OrchestratorStore, OrchestratorCheckpointStore {
    readonly baseDir: string;
    readonly runsRoot: string;
    constructor(baseDirOrOptions: string | FileBlackboardStoreOptions);
    private ensureRunDir;
    private runFile;
    private eventsFile;
    private manifestFile;
    initRun(state: RunRecord): void;
    saveRun(state: RunRecord): void;
    appendEvent(runId: string, ev: RunEvent): void;
    saveManifest(runId: string, m: TaskManifest): void;
    loadRun(runId: string): RunRecord | null;
    loadManifest(runId: string, taskId: string): TaskManifest | null;
    loadEvents(runId: string): RunEvent[];
    saveOverflow(runId: string, data: unknown): string;
    private tasksRoot;
    taskDir(runId: string, taskId: string): string;
    saveCheckpoint(runId: string, taskId: string, messages: unknown[]): string;
    appendCheckpoint(runId: string, taskId: string, messages: unknown[]): void;
    loadCheckpoint(runId: string, taskId: string): OrchestratorCheckpointMessage[];
    saveHandoff(runId: string, taskId: string, fields: Partial<HandoffFields>): string;
    loadHandoff(runId: string, taskId: string): HandoffParseResult | null;
    saveTaskBlob(runId: string, taskId: string, name: TaskBlobName, content: string): void;
    loadTaskBlob(runId: string, taskId: string, name: TaskBlobName): string | null;
    runDir(runId: string): string;
}
export declare function createFileBlackboardStore(baseDirOrOptions: string | FileBlackboardStoreOptions): FileBlackboardStore;
//# sourceMappingURL=store.d.ts.map