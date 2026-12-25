import { spawn as nodeSpawn } from 'node:child_process';
import { TRAE_DEFAULT_CDP_PORT, TRAE_DEFAULT_MCP_PORT, TraeMcpConfigTemplate, TraeSelfCheckResult, TraeSelectorsStatus, TraeTaskSubmission, TraeWorkerConfig, TraeWorkerConfigPatch, TraeWorkerPublicStatus, TraeWorkerRunInput, TraeWorkerRunResult } from './types';
export interface TraeWorkerManagerOptions {
    hubDir: string;
    configOverrides?: Partial<TraeWorkerConfig>;
    nudgeAfterMs?: number;
    secondTimeoutMs?: number;
    monitorIntervalMs?: number;
    requestTimeoutMs?: number;
    cooldownSec?: number;
    quotaCooldownSec?: number;
    fetchImpl?: typeof fetch;
    webSocketImpl?: new (url: string, protocols?: string | string[]) => any;
    spawnImpl?: typeof nodeSpawn;
    now?: () => number;
    coldStartTimeoutMs?: number;
    coldStartPollMs?: number;
    idleKillGraceMs?: number;
    killProcessTreeImpl?: (pid: number, force: boolean) => void | Promise<void>;
    processEnv?: NodeJS.ProcessEnv;
    onStatusChange?: (status: TraeWorkerPublicStatus) => void;
    onCooldown?: (info: {
        until: string;
        reason: string;
        retryAfterSec: number;
        taskId?: string;
    }) => void;
}
export declare function formatTraeSubmissionText(sub: TraeTaskSubmission): string;
/**
 * REQ-056 — TRAE IDE Worker manager: single-flight mutex, FIFO queue, MCP
 * callback bridge lifecycle, nudge/second-timeout partial fallback, cooldown
 * circuit breaker, config/token/selectors management and launch/self-check.
 */
export declare class TraeWorkerManager {
    readonly hubDir: string;
    private readonly options;
    private config;
    private selectorsStore;
    private bridge;
    private driver;
    private bridgeError;
    private readonly queue;
    private active;
    private pumping;
    private stopped;
    private cooldown;
    private timeoutStreak;
    private lastError;
    private lastSubmission;
    private lastLaunch;
    private lastSelfCheck;
    private started;
    private managedPid;
    private coldStarting;
    private idleTimer;
    private idleDeadlineAt;
    private lastIdleKill;
    private lastColdStart;
    private readonly nudgeAfterMs;
    private readonly secondTimeoutMs;
    private readonly monitorIntervalMs;
    private readonly requestTimeoutMs;
    private readonly cooldownSec;
    private readonly quotaCooldownSec;
    readonly coldStartTimeoutMs: number;
    readonly coldStartPollMs: number;
    readonly idleKillGraceMs: number;
    constructor(options: TraeWorkerManagerOptions);
    private lifecycleSettings;
    /** Effective profile/extensions dirs, mirroring what launch args use. */
    private effectiveDirs;
    private lifecyclePublicFields;
    /** Launch argv: CDP base + lightweight + offscreen + profile + optional workspace. */
    private buildLaunchArgs;
    private now;
    private get fetchImpl();
    private ensureDriver;
    effectiveMcpPort(): number;
    bridgeUrl(): string;
    cdpUrl(): string;
    start(): Promise<boolean>;
    private startBridge;
    private stopBridge;
    private pendingIds;
    stop(): Promise<void>;
    private handleBridgeProgress;
    private handleBridgeSubmission;
    private registerAbort;
    runTask(input: TraeWorkerRunInput): Promise<TraeWorkerRunResult>;
    private cooldownError;
    private isCoolingDownInternal;
    isCoolingDown(): boolean;
    private setCooldown;
    clearCooldown(): TraeWorkerPublicStatus;
    private pump;
    private executeTask;
    private monitorUntilOutcome;
    getMcpConfigTemplate(): TraeMcpConfigTemplate;
    getMcpConfigJson(): string;
    getConfigPublic(): Omit<TraeWorkerConfig, 'localToken'> & {
        hasLocalToken: boolean;
        tokenMasked: string;
    };
    getPublicStatus(): TraeWorkerPublicStatus;
    private emitStatusChange;
    updateConfig(patch: TraeWorkerConfigPatch): Promise<TraeWorkerPublicStatus>;
    rotateToken(): TraeWorkerPublicStatus;
    saveSelectors(content: string | Record<string, unknown>): {
        status: TraeWorkerPublicStatus;
        selectors: TraeSelectorsStatus;
    };
    private clearIdleTimer;
    /** Default process-tree kill: taskkill on Windows, process group signal elsewhere. Never throws. */
    private defaultKillProcessTree;
    /** Terminate the managed TRAE process tree: graceful, grace delay, then forced. */
    private terminateManagedTrae;
    /** Arm the on-demand idle TTL timer when the worker is fully drained. */
    private scheduleIdleReaper;
    private onIdleReaperFired;
    /** Only CDP-unreachable / target-missing failures are eligible for on-demand cold start. */
    private isColdStartCandidate;
    private isWorkspaceTraeTarget;
    /** Launch TRAE for a workspace and poll CDP until a matching target appears. Deduped. */
    private coldStartTraeForWorkspace;
    private runColdStart;
    launchTrae(workspacePath?: string): {
        ok: true;
        pid: number | null;
        args: string[];
        command: string;
    };
    selfCheck(): Promise<TraeSelfCheckResult>;
}
export { TRAE_DEFAULT_CDP_PORT, TRAE_DEFAULT_MCP_PORT };
//# sourceMappingURL=traeWorkerManager.d.ts.map