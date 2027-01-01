/**
 * CLI binary resolution, Windows npm .cmd shim unwrapping, isolated WorkBuddy
 * profile/auth helpers, silent background login, and CLI model probing.
 * Split out of cliSubagent.ts (Strangler-Fig); cliSubagent.ts re-exports all.
 */
import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import { type WorkbuddyModelMeta, type WorkbuddyModelsProbeResult } from '../../workbuddyModels';
import { type WorkbuddyEdition, type WorkbuddySourceId } from '../../types';
export interface KillProcessTreeOptions {
    platform?: NodeJS.Platform;
    execFile?: typeof cp.execFile;
    kill?: typeof process.kill;
}
/**
 * Forcefully terminate a process and its entire child process tree (Gate G5).
 * No-op for missing or non-positive PIDs; ignores "not found" errors.
 */
export declare function killProcessTree(pid: number | undefined, options?: KillProcessTreeOptions): Promise<void>;
export interface ResolvedCliBinary {
    available: boolean;
    command?: string;
    entryJs?: string;
    source?: 'env' | 'configured' | 'path' | 'npm_global' | 'workbuddy_desktop';
    /** Node.js runtime used for script entrypoints (prevents Electron relaunch). */
    nodePath?: string;
    /** Extra spawn env vars (e.g. ELECTRON_RUN_AS_NODE=1 for bundled CLI). */
    spawnEnv?: Record<string, string>;
    /** Parsed version when resolving a versioned desktop bundle. */
    version?: string;
}
/**
 * Check whether WorkBuddy / CodeBuddy has local auth credentials stored on disk
 * (e.g. `~/.codebuddy/local_storage/entry_*.info`). Read-only, never throws.
 */
export interface WorkbuddyLocalAuthLookupOptions {
    localStorageDir?: string;
    profileDir?: string;
    hubDir?: string;
    sourceId?: WorkbuddySourceId | string;
}
/**
 * Profile-local auth check: looks ONLY at `<profileDir>/.codebuddy/local_storage`
 * (and that profile's AppData WorkBuddy cache). Read-only, never throws.
 */
export declare function hasWorkbuddyProfileAuth(profileDir: string): boolean;
/**
 * Check whether WorkBuddy / CodeBuddy has local auth credentials stored on disk
 * (e.g. `~/.codebuddy/local_storage/entry_*.info`). Read-only, never throws.
 * Also accepts `{ profileDir | hubDir+sourceId | localStorageDir }` for isolated profiles.
 */
export declare function hasWorkbuddyLocalAuth(localStorageDirOrOptions?: string | WorkbuddyLocalAuthLookupOptions): boolean;
export interface ResolveCodebuddyOptions {
    binaryPath?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    existsSync?: typeof fs.existsSync;
    readFileSync?: typeof fs.readFileSync;
    readdirSync?: typeof fs.readdirSync;
    execPath?: string;
    isElectron?: boolean;
}
export declare const CMD_BAT_EXT_RE: RegExp;
/**
 * Parse a Windows npm `.cmd`/`.bat` shim and resolve the target entry script
 * relative to `path.dirname(cmdFilePath)`. Supports `.js`/`.mjs`/`.cjs` targets
 * as well as extensionless Node shebang targets such as npm's real
 * `"%dp0%\node_modules\@tencent-ai\codebuddy-code\bin\codebuddy"` shim.
 * Returns the resolved path only if it exists on disk.
 */
export declare function parseNpmCmdShim(cmdFilePath: string, readFileSync?: typeof fs.readFileSync, existsSync?: typeof fs.existsSync): string | undefined;
export declare function safeExists(existsSync: typeof fs.existsSync, target: string): boolean;
export declare function isAbsoluteExecutablePath(candidate: string): boolean;
export declare function compareSemverDesc(a: string, b: string): number;
export interface UnwrappedWindowsCmdShim {
    entryJs: string;
    nodePath: string;
    spawnEnv?: Record<string, string>;
}
/**
 * Unwrap a Windows `.cmd`/`.bat` npm shim to its target JS entry script plus a
 * concrete Node runtime (sibling `node.exe`, PATH/ProgramFiles `node.exe`, or
 * `process.execPath` with `ELECTRON_RUN_AS_NODE=1`). Spawning `node <entryJs>`
 * directly avoids Node >= 20 / Electron `EINVAL` when spawning `.cmd` with
 * `shell: false`.
 */
export declare function unwrapWindowsCmdShim(cmdPath: string, options?: ResolveCodebuddyOptions): UnwrappedWindowsCmdShim | undefined;
export declare function resolveCliBinary(options?: ResolveCodebuddyOptions): ResolvedCliBinary;
/** Backward-compatible alias for `resolveCliBinary`. */
export declare function resolveCodebuddyBinary(options?: ResolveCodebuddyOptions): ResolvedCliBinary;
export type WorkbuddyLoginEdition = WorkbuddyEdition;
export declare const WORKBUDDY_EDITION_TO_ENV: Record<WorkbuddyLoginEdition, string>;
export declare const WORKBUDDY_SILENT_LOGIN_FALLBACK_URLS: Record<WorkbuddyLoginEdition, string>;
interface ResolvedCliProfileContext {
    sourceId?: WorkbuddySourceId;
    edition: WorkbuddyEdition;
    profileDir?: string;
    isolated: boolean;
    spawnEnv?: NodeJS.ProcessEnv;
    resetTimezone: string;
}
export declare function defaultWorkbuddyProfileDir(sourceId: WorkbuddySourceId): string;
export interface CliSubagentProfileOptions {
    /** Virtual WorkBuddy source (`workbuddy-cn` | `workbuddy-intl` or aliases). */
    sourceId?: WorkbuddySourceId | string;
    /** Edition selector (`cn` | `intl` | cloudhosted | selfhosted | iOA). */
    edition?: WorkbuddyEdition | string;
    /** Explicit isolated profile directory (defaults to `<hubDir>/profiles/wb-*`). */
    profileDir?: string;
    /** Optional logical WorkBuddy account identifier used to isolate concurrent silent logins. */
    accountId?: string;
    /** Explicit isolated environment (never mutates `process.env`). */
    profileEnv?: NodeJS.ProcessEnv;
    /** Hub directory used to resolve per-source profile dirs when profileDir is omitted. */
    hubDir?: string;
    /** Optional per-source reset timezone for free-quota parsing (defaults: CN Asia/Shanghai, INTL UTC). */
    resetTimezone?: string;
    timezone?: string;
}
export declare function resolveCliProfileContext(options: CliSubagentProfileOptions): ResolvedCliProfileContext;
export interface WorkbuddySilentLoginOptions {
    /** Override resolved CLI binary (for tests or pre-resolved binary). */
    binary?: ResolvedCliBinary;
    /** Override `resolveCliBinary` lookup (for tests / IPC wiring). */
    resolveBinary?: () => ResolvedCliBinary;
    /** Override `cp.spawn` (for tests / IPC wiring). */
    spawnImpl?: typeof cp.spawn;
    /** Override `killProcessTree` (for tests). */
    killProcessTreeImpl?: typeof killProcessTree;
    /** Callback to open detected OAuth URL or fallback webpage in system browser. */
    openExternal?: (url: string) => void | Promise<unknown>;
    /** Called when verified login completion is detected. */
    onComplete?: (info: {
        exitCode: number;
        edition: WorkbuddyLoginEdition;
        loggedIn: boolean;
        openedUrl?: string;
        storageUpdated?: boolean;
        sourceId?: WorkbuddySourceId;
        profileDir?: string;
    }) => void;
    /** Optional status callback (`pending` | `success` | `error`) for HUD flash updates. */
    onStatus?: (info: {
        status: 'pending' | 'success' | 'error';
        edition: WorkbuddyLoginEdition;
        url?: string;
        message?: string;
        sourceId?: WorkbuddySourceId;
        profileDir?: string;
    }) => void;
    /** Override `~/.codebuddy/local_storage` directory for auth-state verification (tests). */
    localStorageDir?: string;
    /** Virtual source id (`workbuddy-cn` | `workbuddy-intl`); enables isolated profile + per-source login slot. */
    sourceId?: WorkbuddySourceId | string;
    /** Hub directory for resolving `<hubDir>/profiles/wb-*` isolated profile. */
    hubDir?: string;
    /** Explicit isolated profile directory (wins over hubDir-derived profile). */
    profileDir?: string;
    /**
     * Optional logical WorkBuddy account identifier. Combined with `sourceId`
     * into a composite in-flight login slot key so multiple isolated WorkBuddy
     * accounts can run silent login concurrently without deduping each other.
     */
    accountId?: string;
    /** Explicit isolated environment base (never mutates process.env). */
    profileEnv?: NodeJS.ProcessEnv;
    /** Optional reset timezone metadata for callers. */
    resetTimezone?: string;
    /** Timeout in ms before terminating the background login process (default 120_000). */
    timeoutMs?: number;
    /** Base environment variables (defaults to `process.env`). */
    env?: NodeJS.ProcessEnv;
    /** Bypass the `alreadyLoggedIn` disk-auth precheck and launch a fresh login even when the isolated profile already has auth. */
    forceReauth?: boolean;
}
export interface WorkbuddySilentLoginResult {
    ok: boolean;
    mode: 'cli_silent' | 'browser_fallback';
    edition: WorkbuddyLoginEdition;
    sourceId?: WorkbuddySourceId;
    profileDir?: string;
    loggedIn?: boolean;
    command?: string;
    script?: string;
    url?: string;
    message?: string;
    /** True when this call was deduped against an in-flight login for the same slot (prechecked first, before binary resolution; message 'WorkBuddy 登录正在进行中'). */
    deduped?: boolean;
    /** True when the isolated profile already had auth and no login was launched (prechecked before binary resolution unless `forceReauth`; message '已处于登录状态'). */
    alreadyLoggedIn?: boolean;
    /** Cancel handle for the running silent login child (only when `mode === 'cli_silent'`). */
    cancel?: () => void;
}
export type WorkbuddySilentLoginCancelSelector = WorkbuddySourceId | string | {
    sourceId?: WorkbuddySourceId | string | null;
    providerId?: WorkbuddySourceId | string | null;
    /** Optional discriminator matching an isolated account slot. */
    profileDir?: string;
    accountId?: string;
};
/** Cancel in-flight background WorkBuddy silent login process(es).
 * With no selector cancels all sources (including legacy global slot); with a
 * source selector cancels only that source's login child. */
export declare function cancelActiveWorkbuddySilentLogin(selector?: WorkbuddySilentLoginCancelSelector): void;
/** Extract the first OAuth/login `https://` URL from CLI output, skipping docs/issue links. */
export declare function extractWorkbuddyAuthUrl(chunk: string): string | undefined;
/**
 * Validate the `params.authUrl` payload of an ACP `_codebuddy.ai/authUrl`
 * notification. Returns the trimmed URL only when it is a syntactically valid
 * `http:`/`https:` URL that passes the same non-auth allowlist used by
 * {@link extractWorkbuddyAuthUrl}; otherwise `undefined` (never throws).
 */
export declare function extractAcpAuthUrl(params: unknown): string | undefined;
/**
 * Contract UI v3.10 §2 — Launch WorkBuddy (`codebuddy`) CLI login silently in the
 * background (`windowsHide: true`, zero terminal window). Spawns standalone
 * `codebuddy --acp` (Agent Client Protocol over stdio ndJSON) with
 * `CODEBUDDY_INTERNET_ENVIRONMENT` and `CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT`
 * set to the chosen environment (`internal|external|cloudhosted|selfhosted|iOA`),
 * writes the ACP `initialize` request, then `authenticate` with the matching
 * `methodId`. `codebuddy --acp` generates the real OAuth state, opens the
 * official browser login page, persists credentials to `~/.codebuddy/local_storage`,
 * and resolves `id: 2` on completion. Legacy stdout/stderr OAuth URL and login
 * success markers remain supported for mocked/older CLIs without ACP JSON-RPC.
 */
export declare function launchWorkbuddySilentLogin(edition?: WorkbuddyLoginEdition | string, options?: WorkbuddySilentLoginOptions): WorkbuddySilentLoginResult;
export interface WorkbuddyCliModelProbeBinary {
    available: boolean;
    command?: string;
    entryJs?: string;
    nodePath?: string;
}
export interface WorkbuddyCliModelsProbeOptions {
    binary?: WorkbuddyCliModelProbeBinary;
    resolveBinary?: () => WorkbuddyCliModelProbeBinary | undefined;
    env?: NodeJS.ProcessEnv;
    sourceId?: string;
    timeoutMs?: number;
    now?: () => number;
    spawnImpl?: typeof cp.spawn;
}
/**
 * Pure parser for WorkBuddy CLI `--help` model choices. Returns [] when absent
 * or unparseable; never throws.
 */
export declare function parseWorkbuddyCliModelsFromHelp(helpText: string, sourceId?: string, fetchedAt?: string): WorkbuddyModelMeta[];
/**
 * Read-only WorkBuddy CLI model probe: runs `--help` in an isolated temp env
 * (edition-scoped), extracts model slugs and returns sanitized metadata.
 * Returns null on any failure; never throws or logs raw help/env.
 */
export declare function probeWorkbuddyCliModels(opts?: WorkbuddyCliModelsProbeOptions): Promise<WorkbuddyModelsProbeResult | null>;
export {};
//# sourceMappingURL=binaryResolver.d.ts.map