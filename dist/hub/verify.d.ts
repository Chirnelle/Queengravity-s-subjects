export declare const VERIFY_CONFIG_FILE = "verify.json";
export declare const DEFAULT_VERIFY_TIMEOUT_SEC = 300;
export declare const MAX_VERIFY_TIMEOUT_SEC = 3600;
export interface VerifyProject {
    root: string;
    command: string;
    timeoutSec: number;
}
export interface VerificationResult {
    /** `failed`: the command ran and reported a problem. `timeout`/`error`: it gave no verdict. */
    status: 'passed' | 'failed' | 'timeout' | 'error';
    command: string;
    project: string;
    exitCode?: number;
    durationMs: number;
    /** One line saying what happened. */
    message: string;
    /** Redacted excerpt of the command output; absent when it passed. */
    output?: string;
    /** Changed files that decide what the command checks (tests, build config). */
    changedChecks?: string[];
}
export interface VerificationRun {
    result: VerificationResult;
    /** Command output before clipping, for matching failures to changed files. */
    log: string;
}
export declare const VERIFY_NOT_CONFIGURED: {
    readonly status: "not_configured";
    readonly message: "The user has set no verification command for this project. Run its tests yourself before accepting.";
};
/** Registered projects; empty when the file does not exist. Throws when it cannot be understood. */
export declare function loadVerifyProjects(hubDir: string): VerifyProject[];
/** Register (or, with `null`, remove) the command for one project. */
export declare function saveVerifyProject(hubDir: string, root: string, settings: {
    command: string;
    timeoutSec?: number;
} | null): VerifyProject | null;
/** The shell could not find the program: a setup problem, not a verdict on the code. */
export declare function commandMissing(exitCode: number, log: string, platform?: string): boolean;
export declare function runVerifyCommand(project: VerifyProject, signal?: AbortSignal): Promise<VerificationRun>;
/** A worker that edits these can make the command pass without fixing anything. */
export declare function filesDecidingChecks(files: string[]): string[];
/**
 * Which tasks the failure points at, judged by the files named in the output.
 * Empty when nothing matches: guessing would send workers to rewrite good code.
 */
export declare function blameTasks(run: VerificationRun, tasks: Array<{
    taskId: string;
    files: string[];
}>): string[];
export declare class ProjectVerifier {
    private readonly hubDir?;
    constructor(hubDir?: string);
    private projects;
    /** Whether work in `dir` can affect a registered project. True when the configuration is unreadable. */
    watches(dir: string): boolean;
    /**
     * Verify every registered project that contains one of `paths`, stopping at the
     * first that does not pass. Null when none is registered for them.
     */
    verify(paths: string[], signal?: AbortSignal): Promise<VerificationRun | null>;
    /**
     * Watch one delegated task. The returned function verifies the project if the
     * task changed files in `dir`, or if the project's last verification did not
     * pass; it resolves to null when there was nothing to verify.
     */
    track(dir: string): Promise<((onStart: () => void) => Promise<VerificationResult | null>) | null>;
    private keyFor;
}
//# sourceMappingURL=verify.d.ts.map