/**
 * REQ-056 — TRAE desktop IDE Worker (CDP dispatch + local MCP callback).
 *
 * Contract constants and data shapes are kept in one place so the bridge
 * server, CDP driver, manager, HTTP routes and HUD share identical names.
 */
export declare const TRAE_BRIDGE_HOST = "127.0.0.1";
export declare const TRAE_DEFAULT_CDP_PORT = 9222;
export declare const TRAE_DEFAULT_MCP_PORT = 18765;
export declare const TRAE_MCP_PATH = "/mcp";
export declare const TRAE_WORKER_CONFIG_FILE = "trae-worker.json";
export declare const TRAE_SELECTORS_FILE = "trae-selectors.json";
export declare const TRAE_MCP_SERVER_NAME = "ag_trae_bridge";
export declare const TRAE_REPORT_PROGRESS_TOOL = "report_progress";
export declare const TRAE_SUBMIT_RESULT_TOOL = "submit_result";
export type TraeLifecycleMode = 'on_demand' | 'persistent';
export declare const TRAE_LIFECYCLE_MODES: ReadonlyArray<TraeLifecycleMode>;
export declare const TRAE_DEFAULT_LIFECYCLE_MODE: TraeLifecycleMode;
export declare const TRAE_DEFAULT_IDLE_TTL_MS = 180000;
export declare const TRAE_MIN_IDLE_TTL_MS = 5000;
export declare const TRAE_MAX_IDLE_TTL_MS = 3600000;
export declare const TRAE_DEFAULT_OFFSCREEN_WINDOW = true;
export declare const TRAE_DEFAULT_SLIM_PROFILE = false;
export type TraeSubmissionStatus = 'success' | 'partial' | 'failed' | 'blocked';
export declare const TRAE_SUBMISSION_STATUSES: ReadonlyArray<TraeSubmissionStatus>;
export interface TraeSelectorsConfig {
    targetTitleKeywords: string[];
    actions: {
        newChat: string[];
        chatInput: string[];
        sendButton: string[];
        stopButton: string[];
    };
    /** Optional selector list used when scraping the last reply on timeout. */
    lastReply?: string[];
}
export interface TraeSelectorsStatus {
    path: string;
    loaded: boolean;
    ok: boolean;
    error: string | null;
    targetTitleKeywords: string[];
    counts: {
        newChat: number;
        chatInput: number;
        sendButton: number;
        stopButton: number;
        lastReply: number;
    };
    reloadedAt: number | null;
}
export interface TraeWorkerConfig {
    exePath: string;
    cdpPort: number;
    mcpPort: number;
    localToken: string;
    selectorsPath: string;
    lightweightMode: boolean;
    userDataDir?: string;
    extensionsDir?: string;
    lifecycleMode?: TraeLifecycleMode;
    idleTtlMs?: number;
    offscreenWindow?: boolean;
    slimProfile?: boolean;
    profileSeedDir?: string;
}
export interface TraeWorkerConfigPatch {
    exePath?: string;
    cdpPort?: number;
    mcpPort?: number;
    selectorsPath?: string;
    lightweightMode?: boolean;
    userDataDir?: string;
    extensionsDir?: string;
    lifecycleMode?: TraeLifecycleMode;
    idleTtlMs?: number;
    offscreenWindow?: boolean;
    slimProfile?: boolean;
    profileSeedDir?: string;
}
export interface TraeLifecycleSettings {
    lifecycleMode: TraeLifecycleMode;
    idleTtlMs: number;
    offscreenWindow: boolean;
    slimProfile: boolean;
}
export interface TraeTaskSubmission {
    task_id: string;
    status: TraeSubmissionStatus;
    summary: string;
    changed_files: string[];
    verification: string;
    error_detail: string;
}
export interface TraeProgressUpdate {
    task_id: string;
    stage: string;
    note?: string;
}
export interface TraeWorkerRunInput {
    taskId: string;
    providerId: string;
    modelId: string;
    prompt: string;
    workspacePath: string;
    allowedFiles?: string[];
    timeoutMs?: number;
    signal?: AbortSignal;
    onProgress?: (progress: {
        taskId: string;
        stage: string;
        note?: string;
    }) => void;
}
export interface TraeWorkerRunResult {
    taskId: string;
    status: TraeSubmissionStatus;
    text: string;
    summary: string;
    changedFiles: string[];
    verification: string;
    errorDetail: string;
    nudgeSent: boolean;
    callbackTimedOut: boolean;
    scrapedReply?: string;
    submittedAt: number;
    tokens?: {
        input: number;
        output: number;
    };
}
export interface TraeActiveTaskPublic {
    taskId: string;
    providerId?: string;
    modelId?: string;
    startedAt: string;
    lastHeartbeatAt: string;
    stage: string;
    note?: string;
}
export interface TraeCooldownPublic {
    until: string;
    reason: string;
    retryAfterSec?: number;
}
export interface TraeSelfCheckResult {
    ok: boolean;
    checkedAt: number;
    cdp: {
        ok: boolean;
        error?: string;
        targetTitle?: string;
        targetUrl?: string;
        websocketUrl?: string;
    };
    mcp: {
        ok: boolean;
        status?: number;
        tools?: string[];
        error?: string;
    };
    selectors: {
        ok: boolean;
        error?: string;
        path: string;
        counts?: TraeSelectorsStatus['counts'];
    };
}
export interface TraeWorkerPublicStatus {
    state: 'stopped' | 'idle' | 'running' | 'cooldown' | 'error';
    listening: boolean;
    singleFlight: true;
    bridgeUrl: string;
    cdpUrl: string;
    host: string;
    exePath: string;
    cdpPort: number;
    mcpPort: number;
    selectorsPath: string;
    lightweightMode: boolean;
    userDataDir?: string;
    extensionsDir?: string;
    hasLocalToken: boolean;
    tokenMasked: string;
    selectors: TraeSelectorsStatus;
    bridgeError: string | null;
    queueLength: number;
    activeTask: TraeActiveTaskPublic | null;
    cooldown: TraeCooldownPublic | null;
    timeoutStreak: number;
    lastError: string | null;
    lastSubmission: {
        taskId: string;
        status: TraeSubmissionStatus;
        summary: string;
        changedFiles: string[];
        verification: string;
        errorDetail: string;
        submittedAt: string;
    } | null;
    lastLaunch: {
        pid: number | null;
        launchedAt: number;
        args: string[];
        error?: string;
    } | null;
    lastSelfCheck: TraeSelfCheckResult | null;
    lifecycleMode?: TraeLifecycleMode;
    idleTtlMs?: number;
    offscreenWindow?: boolean;
    slimProfile?: boolean;
    profileSeedDir?: string;
    effectiveProfileDir?: string;
    effectiveExtensionsDir?: string;
    managedPid?: number | null;
    idleDeadlineAt?: string | null;
    lastIdleKill?: {
        at: string;
        pid: number | null;
        reason?: string;
    } | null;
    lastColdStart?: {
        at: string;
        pid: number | null;
    } | null;
}
export interface TraeMcpConfigTemplate {
    mcpServers: {
        ag_trae_bridge: {
            url: string;
            headers: {
                Authorization: string;
            };
        };
    };
}
export declare class TraeWorkerError extends Error {
    readonly code: string;
    readonly status: number;
    readonly retryAfterSec?: number;
    readonly errorCategory?: string;
    readonly details?: Record<string, unknown>;
    constructor(code: string, message: string, options?: {
        status?: number;
        retryAfterSec?: number;
        errorCategory?: string;
        details?: Record<string, unknown>;
    });
}
export declare function createDefaultTraeSelectors(): TraeSelectorsConfig;
export declare function normalizeStringArray(value: unknown, field: string): string[];
export declare function normalizeTraeSelectors(raw: unknown): TraeSelectorsConfig;
export declare function assertSelectorsDispatchable(selectors: TraeSelectorsConfig): void;
/** Exact protocol header/footer wrapped around every dispatched prompt. */
export declare function wrapTraeTaskPrompt(input: {
    taskId: string;
    workspacePath: string;
    allowedFiles?: string[];
    taskPrompt: string;
}): string;
export declare function buildTraeMcpConfigTemplate(mcpPort: number, localToken: string): TraeMcpConfigTemplate;
/**
 * Applies lifecycle defaults and clamps. Pure: never throws, never touches disk.
 * Invalid/missing values fall back to defaults; idleTtlMs is clamped to [min,max].
 */
export declare function resolveTraeLifecycleSettings(config: Partial<Pick<TraeWorkerConfig, 'lifecycleMode' | 'idleTtlMs' | 'offscreenWindow' | 'slimProfile'>> | null | undefined): TraeLifecycleSettings;
export declare function maskTraeToken(token: string): string;
//# sourceMappingURL=types.d.ts.map