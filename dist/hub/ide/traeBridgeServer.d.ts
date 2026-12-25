import { TraeTaskSubmission } from './types';
export interface PendingTraeTask {
    taskId: string;
    providerId?: string;
    modelId?: string;
    startedAt: number;
    lastHeartbeatAt: number;
    stage: string;
    note?: string;
    settled: boolean;
    promise: Promise<TraeTaskSubmission>;
    resolve: (submission: TraeTaskSubmission) => void;
    reject: (error: unknown) => void;
}
export interface TraeBridgeServerOptions {
    port: number;
    host?: string;
    getToken: () => string;
    now?: () => number;
    onProgress?: (pending: PendingTraeTask, update: {
        stage: string;
        note?: string;
    }) => void;
    onSubmit?: (submission: TraeTaskSubmission, pending: PendingTraeTask) => void;
}
export interface McpToolResultPayload {
    ok: boolean;
    error?: string;
    message?: string;
    [key: string]: unknown;
}
export declare const TRAE_MCP_TOOLS: readonly [{
    readonly name: "report_progress";
    readonly description: "Optional heartbeat for an active Subject Harness TRAE task. Refreshes the timeout timer and reports the current stage in the Hub panel.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly task_id: {
                readonly type: "string";
                readonly description: "Exact task_id from the dispatched prompt.";
            };
            readonly stage: {
                readonly type: "string";
                readonly description: "Short machine-readable progress stage.";
            };
            readonly note: {
                readonly type: "string";
                readonly description: "Optional human-readable progress note.";
            };
        };
        readonly required: readonly ["task_id", "stage"];
    };
}, {
    readonly name: "submit_result";
    readonly description: "Required final callback for a Subject Harness TRAE task. Resolves the pending task and releases the single-flight lock.";
    readonly inputSchema: {
        readonly type: "object";
        readonly properties: {
            readonly task_id: {
                readonly type: "string";
                readonly description: "Exact task_id from the dispatched prompt.";
            };
            readonly status: {
                readonly type: "string";
                readonly enum: readonly import("./types").TraeSubmissionStatus[];
                readonly description: "Final delivery status.";
            };
            readonly summary: {
                readonly type: "string";
                readonly description: "Concise summary of what was done.";
            };
            readonly changed_files: {
                readonly type: "array";
                readonly items: {
                    readonly type: "string";
                };
                readonly description: "Files changed by the task (workspace-relative or absolute paths).";
            };
            readonly verification: {
                readonly type: "string";
                readonly description: "Commands/tests run and their results.";
            };
            readonly error_detail: {
                readonly type: "string";
                readonly description: "Failure/block detail when not successful.";
            };
        };
        readonly required: readonly ["task_id", "status", "summary"];
    };
}];
/**
 * Local MCP Streamable HTTP callback bridge exposed to the TRAE desktop IDE.
 * Binds strictly to 127.0.0.1 and authenticates every request with
 * `Authorization: Bearer <local_token>`.
 */
export declare class TraeBridgeServer {
    private readonly options;
    private readonly pending;
    private readonly expiredTasks;
    private readonly completedTasks;
    private server;
    private listening;
    private boundPort;
    private starting;
    constructor(options: TraeBridgeServerOptions);
    private now;
    getPort(): number;
    isListening(): boolean;
    getPending(taskId: string): PendingTraeTask | undefined;
    getPendingCount(): number;
    registerPendingTask(taskId: string, meta?: {
        providerId?: string;
        modelId?: string;
    }): PendingTraeTask;
    /** Remove an in-flight task without rejecting its promise (caller handles timeout). */
    expirePending(taskId: string, reason?: string): PendingTraeTask | undefined;
    /** Reject and remove a pending task (used on stop/abort). */
    cancelPending(taskId: string, error: unknown): boolean;
    private rememberExpired;
    private rememberCompleted;
    private unknownTaskPayload;
    private handleReportProgress;
    private handleSubmitResult;
    private handleToolsCall;
    private processRpcMessage;
    private processPayload;
    private checkAuth;
    private readJsonBody;
    private handleHttp;
    start(): Promise<number>;
    stop(): Promise<void>;
}
//# sourceMappingURL=traeBridgeServer.d.ts.map