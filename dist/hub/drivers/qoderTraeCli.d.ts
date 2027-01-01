import { type ProviderRegion } from '../providers/types';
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
    /**
     * Region-aware Qoder lookups only: whether the resolved binary belongs to
     * the requested provider region (`qoder-cn` → `~/.qoder-cn`, `qoder-global`
     * → `~/.qoder`). `false` means a cross-region / PATH fallback was used.
     */
    regionMatched?: boolean;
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
    /** Optional progress callback invoked on stdout/stderr data chunks (resets stall watchdog). */
    onProgress?: (info?: {
        bytes?: number;
        stream?: 'stdout' | 'stderr';
    }) => void;
}
export interface QoderTraeCliResult {
    text: string;
    /** Optional reasoning text when the CLI stream exposes it. */
    thinking?: string;
    sessionId?: string;
    model?: string;
    tokens: QoderTraeTokenUsage;
    latencyMs: number;
    family: QoderTraeFamily;
    exitCode: number;
}
export type QoderTraeCliErrorCode = 'CLI_NOT_FOUND' | 'AUTH_REQUIRED' | 'QUOTA_EXHAUSTED' | 'RATE_LIMITED' | 'CLI_TIMEOUT' | 'NETWORK_TIMEOUT' | 'CLI_ABORTED' | 'CLI_FAILED';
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
export interface QoderTraeAccountProfileEnvSource {
    resolveAccountCliEnv?: (providerId: string, accountKey?: string) => {
        configDir?: string;
        traeHome?: string;
        hasProfileAuth?: boolean;
        accountKey?: string;
    };
}
/**
 * Build a CLI probe environment from the same managed-account profile resolution
 * used by task execution (`resolveAccountCliEnv`), so `traex models --json` sees
 * the isolated logged-in `TRAE_HOME` (and qoder sees its `QODER_CONFIG_DIR`).
 */
export declare function buildQoderTraeCliProbeEnv(family: QoderTraeFamily, providerId: string | null | undefined, accounts: QoderTraeAccountProfileEnvSource | null | undefined, baseEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export declare function resolveQoderTraeCliBinary(family: QoderTraeFamily, env?: NodeJS.ProcessEnv, override?: string, providerId?: string): QoderTraeCliBinary;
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
export interface QoderTraeModelInfo {
    id: string;
    available: boolean;
    unavailableReason?: string;
}
export declare function parseQoderTraeModelList(stdout: string, opts?: {
    helpOutputOnly?: boolean;
}): QoderTraeModelInfo[];
export interface QoderTraeCliProbeResult {
    available: boolean;
    binaryPath: string;
    models: string[];
    modelDetails: QoderTraeModelInfo[];
    /** True when models were inferred solely from `--help` text (not a live model/auth query). */
    helpOnlyFallback?: boolean;
    error?: string;
    errorCode?: 'cli_not_found' | 'probe_failed' | 'empty_model_list';
}
export declare function probeQoderTraeCliModels(family: QoderTraeFamily, env?: NodeJS.ProcessEnv, override?: string, providerId?: string): QoderTraeCliProbeResult;
export interface QoderTraeAuthDeps {
    env?: NodeJS.ProcessEnv;
    resolveBinary?: typeof resolveQoderTraeCliBinary;
    spawnLogin?: (cmd: string, args: string[], opts: {
        shell: boolean;
        env: NodeJS.ProcessEnv;
    }) => {
        ok: boolean;
        error?: string;
        waitExit: () => Promise<number | null>;
        cancel: () => void;
    };
    probeCliLoginHelp?: (cmd: string, env: NodeJS.ProcessEnv) => boolean;
    openExternal?: (url: string) => Promise<void>;
    checkCredential?: () => {
        loggedIn: boolean;
        status: string;
    } | Promise<{
        loggedIn: boolean;
        status: string;
    }>;
    verifyLogin?: () => Promise<{
        ok: boolean;
        error?: string;
    }>;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    timeoutMs?: number;
    pollMs?: number;
    onStatus?: (info: {
        status: 'starting' | 'waiting' | 'verifying' | 'success' | 'error';
        message: string;
    }) => void;
}
export interface QoderTraeOneClickAuthInput {
    providerId: string;
    mode?: 'auto' | 'cli' | 'browser';
    /** Stable key of the account being authorized (isolated multi-account flows). */
    accountKey?: string;
    /** Generic isolated profile directory for this account. */
    profileDir?: string;
    /** Qoder-only isolated config directory (QODER_CONFIG_DIR / --config-dir). */
    configDir?: string;
    /** Trae-only isolated home directory (TRAE_HOME / TRAECLI_HOME). */
    traeHome?: string;
    /** Human readable account label, used for status messages when provided. */
    accountLabel?: string;
}
export interface QoderTraeOneClickAuthResult {
    ok: boolean;
    providerId?: string;
    family?: 'qoder' | 'trae';
    region?: 'cn' | 'global';
    mode?: 'cli_login' | 'browser';
    loggedIn?: boolean;
    error?: string;
    message?: string;
}
export declare function prepareQoderRegionConfigDir(region: ProviderRegion, env: NodeJS.ProcessEnv): string;
/** Quote an argument for Windows cmd.exe when spawning .cmd/.bat shims with shell:true. */
export declare function quoteWinCmdArg(arg: string): string;
export declare function launchQoderTraeOneClickAuth(input: QoderTraeOneClickAuthInput, deps: QoderTraeAuthDeps): Promise<QoderTraeOneClickAuthResult>;
//# sourceMappingURL=qoderTraeCli.d.ts.map