import type { WorkbuddyPermissionMode } from '../types';
export interface QoderTraeTokenUsage {
    input: number;
    output: number;
    total?: number;
}
export type QoderTraeFamily = 'qoder' | 'trae';
export interface QoderTraeCliBinary {
    family: QoderTraeFamily;
    command: string;
    argsPrefix: string[];
    available: boolean;
    source: 'override' | 'known_path' | 'path' | 'missing';
}
export interface QoderTraeCliTaskOptions {
    providerId: string;
    prompt: string;
    model?: string;
    cwd?: string;
    sessionId?: string;
    mode: 'offload' | 'delegate';
    permissionMode?: WorkbuddyPermissionMode;
    timeoutMs?: number;
    signal?: AbortSignal;
    /** Isolated Qoder `--config-dir` when a managed account profile has synced auth. */
    configDir?: string;
    /** Isolated Trae `TRAE_HOME` when a managed account profile has synced auth. */
    traeHome?: string;
    /** Explicit binary override (mainly for tests or custom installs). */
    binaryOverride?: string;
    env?: NodeJS.ProcessEnv;
}
export interface QoderTraeCliResult {
    text: string;
    sessionId?: string;
    model?: string;
    tokens: QoderTraeTokenUsage;
    latencyMs: number;
    family: QoderTraeFamily;
    exitCode: number;
}
export type QoderTraeCliErrorCode = 'CLI_NOT_FOUND' | 'AUTH_REQUIRED' | 'QUOTA_EXHAUSTED' | 'RATE_LIMITED' | 'CLI_TIMEOUT' | 'CLI_ABORTED' | 'CLI_FAILED';
export declare class QoderTraeCliError extends Error {
    readonly code: QoderTraeCliErrorCode;
    readonly exitCode: number | null;
    readonly retryable: boolean;
    constructor(code: QoderTraeCliErrorCode, message: string, opts?: {
        exitCode?: number | null;
        retryable?: boolean;
    });
}
export declare function isQoderProviderId(id: string | null | undefined): boolean;
export declare function isTraeProviderId(id: string | null | undefined): boolean;
export declare function isQoderTraeProviderId(id: string | null | undefined): boolean;
export declare function qoderTraeFamilyOf(id: string | null | undefined): QoderTraeFamily | null;
export declare function resolveQoderTraeCliBinary(family: QoderTraeFamily, env?: NodeJS.ProcessEnv, override?: string): QoderTraeCliBinary;
export declare function buildQoderCliArgs(opts: QoderTraeCliTaskOptions): string[];
export declare function buildTraeCliArgs(opts: QoderTraeCliTaskOptions): string[];
export declare function parseQoderTraeOutput(rawStdout: string, fallbackModel?: string): {
    text: string;
    sessionId?: string;
    model?: string;
    tokens: QoderTraeTokenUsage;
};
export declare function classifyQoderTraeCliError(exitCode: number | null, stdout: string, stderr: string, family: QoderTraeFamily): QoderTraeCliError;
export declare function runQoderTraeCliTask(options: QoderTraeCliTaskOptions): Promise<QoderTraeCliResult>;
export declare function probeQoderTraeCliModels(family: QoderTraeFamily, env?: NodeJS.ProcessEnv, override?: string): {
    available: boolean;
    binaryPath: string;
    models: string[];
};
//# sourceMappingURL=qoderTraeCli.d.ts.map