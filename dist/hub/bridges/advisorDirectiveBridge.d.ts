import { type HubState } from '../types';
export declare const ADVISOR_BRIDGE_MAX_HOPS = 5;
export declare const ADVISOR_BRIDGE_MAX_REPORT_CHARS = 10000;
export declare const ADVISOR_BRIDGE_MAX_PROCESSED_IDS = 256;
export declare const ADVISOR_BRIDGE_PROCESSED_TTL_MS: number;
export declare const ADVISOR_BRIDGE_CIRCUIT_BREAKER_THRESHOLD = 3;
export declare const ADVISOR_BRIDGE_MAX_RUNTIME_BYTES = 8192;
export interface AdvisorRuntimeInfo {
    baseUrl: string;
    localToken: string;
    pid?: number;
}
export interface AdvisorDirectiveV1 {
    version: 1;
    directiveId: string;
    chainId: string;
    hopCount: number;
    maxHops: number;
    status: 'RELEASED' | 'PENDING_LOCAL_CONFIRMATION' | 'CLAIMED' | 'COMPLETED' | 'FAILED' | 'ABORTED';
    workspacePath: string;
    sessionId?: string;
    snapshotHash: string;
    confirmedByUser: boolean;
    confirmedAt: string;
    expiresAt: string;
    kind: 'task_packet' | 'order_release';
    writeDomain: string;
    allowedPaths: string[];
    permissionMode: 'plan' | 'acceptEdits';
    allowShell: boolean;
    objective: string;
    acceptanceCriteria: string[];
    targetDriver?: 'api_agent' | 'cli_subagent';
    budget?: {
        maxCostUsd?: number;
        maxWallTimeMs?: number;
    };
}
export interface DirectiveValidationResult {
    ok: boolean;
    code?: 'UNCONFIRMED_DIRECTIVE' | 'NOT_RELEASED' | 'SOLO_MODE_ACTIVE' | 'BOSS_MODE_REQUIRED' | 'HOP_LIMIT_EXCEEDED' | 'DIRECTIVE_EXPIRED' | 'DIRECTIVE_DRIFTED' | 'WORKSPACE_MISMATCH' | 'SHELL_FORBIDDEN' | 'CLI_WRITE_FORBIDDEN' | 'FORBIDDEN_PATH' | 'REPLAY_DETECTED' | 'CIRCUIT_OPEN' | 'INVALID_DIRECTIVE' | 'UNSUPPORTED_KIND' | 'SESSION_REQUIRED' | 'SESSION_OUT_OF_SCOPE';
    reason?: string;
    warning?: string;
    driftDetected?: boolean;
}
export interface AdvisorBridgeStatus {
    enabled: boolean;
    state: 'off' | 'idle' | 'running' | 'paused_kill_switch' | 'paused_circuit_breaker';
    connected: boolean;
    consecutiveFailures: number;
    processedCount: number;
    activeDirectiveId: string | null;
    lastError: string | null;
    allowWriteEdits: boolean;
    maxHops: number;
    lastSnapshotDriftWarning: string | null;
    lastReport: {
        directiveId: string;
        status: string;
        at: string;
    } | null;
}
export interface DirectiveExecutionInput {
    directive: AdvisorDirectiveV1;
    wrappedPrompt: string;
    executorChannel: 'api_agent';
    signal: AbortSignal;
}
export interface DirectiveExecutionOutput {
    ok: boolean;
    summary: string;
    modifiedPaths?: string[];
    errorCode?: string;
}
export interface DirectiveQueueInput {
    directive: AdvisorDirectiveV1;
    wrappedPrompt: string;
    sessionId?: string;
}
export interface DirectiveQueueResult {
    ok: boolean;
    itemId?: string;
    reason?: string;
}
export interface AdvisorDirectiveBridgeOptions {
    workspacePath: string;
    getHubState: () => HubState;
    getCurrentSnapshotHash?: () => string | null;
    executeDirective?: (input: DirectiveExecutionInput) => Promise<DirectiveExecutionOutput>;
    runtimeFilePath?: string;
    fetch?: typeof fetch;
    now?: () => number;
    allowWriteEdits?: boolean;
    /** Optional persistent replay-dedupe store path (JSON map id -> timestamp). */
    processedFilePath?: string;
    /**
     * Optional active lead-session scope. When provided:
     * - returns `null` if no Gemini-lead scope is active (manual BOSS bridge enable),
     * - returns an array of allowed sessionIds when lead scoping is active (fail-closed).
     */
    allowedSessionIds?: () => string[] | null;
    /** Allowed directive kinds (default: ['task_packet']; order_release deferred to phase 2). */
    allowedKinds?: ReadonlyArray<AdvisorDirectiveV1['kind']>;
    /** When true (and queueDirective is provided), claimed directives are queued for the main agent instead of executed directly. */
    shouldQueueDirective?: (directive?: AdvisorDirectiveV1) => boolean;
    queueDirective?: (input: DirectiveQueueInput) => Promise<DirectiveQueueResult>;
}
/**
 * Safely discovers `~/.ag-advisor/runtime.json` without following symlinks and
 * strictly enforces loopback URLs only. Returns null if missing or unsafe.
 */
export declare function discoverAdvisorRuntime(runtimeFilePath?: string): AdvisorRuntimeInfo | null;
export declare function isForbiddenDirectivePath(rawPath: string, workspaceRoot: string): boolean;
export declare function wrapUntrustedDirectivePrompt(directive: AdvisorDirectiveV1): string;
export declare class AdvisorDirectiveBridge {
    private readonly workspacePath;
    private readonly getHubState;
    private readonly getCurrentSnapshotHash?;
    private readonly executeDirective;
    private readonly runtimeFilePath?;
    private readonly doFetch;
    private readonly now;
    private allowWriteEdits;
    private readonly processedFilePath?;
    private readonly allowedSessionIds?;
    private readonly allowedKinds;
    private readonly shouldQueueDirective?;
    private readonly queueDirective?;
    private enabled;
    private state;
    private connected;
    private consecutiveFailures;
    private activeDirectiveId;
    private activeAbort;
    private lastError;
    private lastSnapshotDriftWarning;
    private lastReport;
    private inFlight;
    private readonly processed;
    constructor(options: AdvisorDirectiveBridgeOptions);
    enable(): void;
    markConnected(connected: boolean): void;
    setAllowWriteEdits(enabled: boolean): boolean;
    disable(): void;
    emergencyStop(reason?: string): void;
    getStatus(): AdvisorBridgeStatus;
    private loadProcessed;
    private saveProcessed;
    private pruneProcessed;
    private recordProcessed;
    validateDirective(directive: AdvisorDirectiveV1): DirectiveValidationResult;
    private isKillSwitchPaused;
    /**
     * Executes one pull-claim-validate-run-report cycle on demand (no background polling loop).
     */
    pollOnce(): Promise<{
        handled: boolean;
        directiveId?: string;
        status?: 'COMPLETED' | 'FAILED' | 'ABORTED' | 'REJECTED' | 'DEFERRED' | 'KILL_SWITCH' | 'NOOP';
        code?: string;
    }>;
    /** Public report hook used by the middle-manager queue after main-agent verification. */
    sendDirectiveReport(directiveId: string, report: {
        status: 'COMPLETED' | 'FAILED' | 'ABORTED';
        code?: string;
        summary: string;
        modifiedPaths?: string[];
    }): Promise<boolean>;
    private sendReport;
    /** REQ-047 — list local PENDING_LOCAL_CONFIRMATION proposals from Ask-Neon daemon. */
    listPendingConfirmationDirectives(): Promise<{
        ok: boolean;
        connected: boolean;
        items: Array<{
            directiveId: string;
            status: string;
            objective: string;
            writeDomain?: string;
            expiresAt?: string;
        }>;
    }>;
    /** REQ-047 — local user-only one-click confirmation & release via Ask-Neon loopback daemon. */
    confirmDirective(directiveId: string): Promise<{
        ok: boolean;
        status?: string;
        code?: string;
        error?: string;
    }>;
    /** REQ-047 — local user-only rejection of a pending directive proposal. */
    rejectDirective(directiveId: string): Promise<{
        ok: boolean;
        status?: string;
        code?: string;
        error?: string;
    }>;
}
//# sourceMappingURL=advisorDirectiveBridge.d.ts.map