/** Canonical workspace key: realpath when possible, lowercased on win32. */
export declare function normalizeWorkspaceKey(cwd: string): string;
export interface AcquireOptions {
    signal?: AbortSignal;
    timeoutMs?: number;
}
export declare class WorkspaceLock {
    private queues;
    private queueFor;
    private cleanup;
    private release;
    private arm;
    private enqueue;
    acquire(cwd: string, options?: AcquireOptions): Promise<() => void>;
    withLock<T>(cwd: string, fn: () => Promise<T>, options?: AcquireOptions): Promise<T>;
    activeCount(cwd?: string): number;
}
/**
 * Demiurge path-level write lock. Allows concurrent tasks with disjoint
 * allowedPaths in the same repository and fails fast (409 PATH_LOCKED) when
 * normalized absolute paths overlap (exact or parent/child prefix).
 */
export interface PathWriteLockMeta {
    taskId: string;
    sessionId?: string;
}
export interface PathWriteLockLease {
    paths: string[];
    release(): void;
}
export type PathWriteLockResult = {
    ok: true;
    lease: PathWriteLockLease;
} | {
    ok: false;
    conflictPath: string;
    holderTaskId: string;
    elapsedMs: number;
};
export declare class PathWriteLock {
    private readonly holders;
    private readonly now;
    constructor(options?: {
        now?: () => number;
    });
    private normalized;
    private findConflict;
    tryAcquire(cwd: string, paths: string[], meta: PathWriteLockMeta): PathWriteLockResult;
    getActiveConflicts(cwd: string, paths: string[]): Array<{
        path: string;
        holderTaskId: string;
    }>;
    activeCount(cwd?: string): number;
}
/**
 * REQ-002 — fail-fast, per-WorkBuddy-profile lock. Distinct WorkBuddy
 * editions/profiles/accounts may run concurrently; dispatch to the SAME
 * profile must fail fast rather than queue. Node stdlib only.
 */
export interface WorkbuddyProfileLockHolder {
    taskId: string;
    acquiredAtMs: number;
    retryAfterMs?: number;
    providerId?: string;
    accountKey?: string;
}
export interface BusyChannelInfo {
    key: string;
    holderTaskId: string;
    acquiredAtMs: number;
    elapsedMs: number;
    providerId?: string;
    accountKey?: string;
    retryAfterMs?: number;
}
export interface WorkbuddyProfileBusyResult {
    ok: false;
    busy: true;
    holderTaskId: string;
    acquiredAtMs: number;
    retryAfterMs?: number;
}
export interface WorkbuddyProfileLease {
    ok: true;
    release: () => void;
}
export declare function workbuddyProfileLockKey(input: {
    edition: string;
    profileDir?: string;
    accountKey?: string;
}): string;
/**
 * REQ-028: Per-account/per-profile lock key for CLI providers (Qoder, Trae, etc.)
 * so concurrent sessions never mutate the same local CLI auth/profile directory,
 * while distinct isolated accounts or regions can run in parallel safely.
 */
export declare function cliAccountLockKey(input: {
    providerId: string;
    accountKey?: string;
    profileDir?: string;
}): string;
export declare class WorkbuddyProfileLock {
    private readonly holders;
    private readonly waiters;
    tryAcquire(key: string, taskId: string, opts?: {
        retryAfterMs?: number;
        nowMs?: number;
        providerId?: string;
        accountKey?: string;
    }): WorkbuddyProfileLease | WorkbuddyProfileBusyResult;
    private detachWaiter;
    private drain;
    waitFor(key: string, taskId: string, opts?: {
        timeoutMs?: number;
        signal?: AbortSignal;
        retryAfterMs?: number;
        nowMs?: number;
        providerId?: string;
        accountKey?: string;
    }): Promise<WorkbuddyProfileLease>;
    getHolder(key: string): WorkbuddyProfileLockHolder | undefined;
    isLocked(key: string): boolean;
    activeCount(): number;
    /** REQ-028: Secret-free snapshot of currently busy non-concurrent channels. */
    listBusy(nowMs?: number): BusyChannelInfo[];
    isProviderBusy(providerId: string): boolean;
    getBusyKeys(): Set<string>;
}
//# sourceMappingURL=workspaceLock.d.ts.map