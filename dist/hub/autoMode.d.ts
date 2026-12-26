import { type AutoArchitectureLevel, type AutoLevelState, type HubState, type SessionOverrideSettings } from './types';
/** Changing more files than this directly moves the conversation to project level. */
export declare const AUTO_MAX_DIRECT_FILES = 5;
/** So does a test/build command that fails this many times in a row, with an edit in between. */
export declare const AUTO_MAX_FAILED_CHECKS = 2;
/** So does submitting a DAG with at least this many write tasks. */
export declare const AUTO_DAG_WRITE_TASKS = 2;
export interface AutoActivity {
    sessionId?: unknown;
    /** Identifies the user prompt, so one request is applied once and not on every tool call. */
    promptId?: unknown;
    /** Level the user asked for in that prompt. */
    request?: unknown;
    /** Tool call id; the same call can be reported by more than one installed hook. */
    callId?: unknown;
    /** File the main agent is about to write. */
    writePath?: unknown;
    /** Outcome of a test/build command the main agent just ran. */
    check?: unknown;
    cwd?: unknown;
    workspacePaths?: unknown;
    artifactDir?: unknown;
}
export interface AutoDecision {
    /** False when the conversation is not in Auto mode (or the project declares Solo). */
    active: boolean;
    decision: 'allow' | 'deny';
    level?: AutoArchitectureLevel;
    reason?: string;
}
export interface AutoModeStore {
    getEffectiveState(sessionId?: string | null): HubState;
    getSessionSettings(sessionId?: string | null): SessionOverrideSettings | undefined;
    setSessionAutoLevel(sessionId: string, next: Omit<AutoLevelState, 'at'>): HubState;
}
export interface AutoModeControllerOptions {
    store: AutoModeStore;
    env?: NodeJS.ProcessEnv;
    /** False when no worker could take a task; blocking direct edits would then strand the agent. */
    canDispatch?: (sessionId: string) => boolean;
}
/** Write tasks in a `/_hub/orchestrator/runs` body, which carries them under `dag` or at top level. */
export declare function countDagWriteTasks(body: Record<string, unknown>): number;
export declare class AutoModeController {
    private readonly options;
    private readonly tracks;
    private readonly soloProbeCache;
    constructor(options: AutoModeControllerOptions);
    /** Record one reported fact and decide whether a direct write may go ahead. */
    observe(activity: AutoActivity): AutoDecision;
    /** A multi-task plan is project work even when no hook reports the main agent's edits. */
    noteDag(sessionIdInput: unknown, writeTasks: number): void;
    /** Cached per directory and file mtime/size, so hot tool events do not re-read the declaration files. */
    private dirDeclaresSolo;
    private isAuto;
    private level;
    private track;
    private setLevel;
    /** Automatic signals never lower the level and never override the user's choice. */
    private raise;
    private applyRequest;
    private recordCheck;
    /** Comparable absolute path, or null for files that are not part of the project. */
    private projectFile;
    private decideWrite;
}
//# sourceMappingURL=autoMode.d.ts.map