"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.WorkbuddyProfileLock = exports.PathWriteLock = exports.WorkspaceLock = void 0;
exports.normalizeWorkspaceKey = normalizeWorkspaceKey;
exports.workbuddyProfileLockKey = workbuddyProfileLockKey;
exports.cliAccountLockKey = cliAccountLockKey;
/**
 * Per-workspace FIFO lock (Contract v1 §3). Prevents parallel writes to the
 * same cwd. Node stdlib only; no Electron imports.
 */
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
/** Canonical workspace key: realpath when possible, lowercased on win32. */
function normalizeWorkspaceKey(cwd) {
    let resolved;
    try {
        resolved = fs.realpathSync(cwd);
    }
    catch {
        resolved = path.resolve(cwd);
    }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
class WorkspaceLock {
    constructor() {
        this.queues = new Map();
    }
    queueFor(key) {
        let queue = this.queues.get(key);
        if (!queue) {
            queue = { active: false, waiters: [] };
            this.queues.set(key, queue);
        }
        return queue;
    }
    cleanup(key, queue) {
        if (!queue.active && queue.waiters.length === 0)
            this.queues.delete(key);
    }
    release(key) {
        const queue = this.queues.get(key);
        if (!queue)
            return;
        const next = queue.waiters.shift();
        if (!next) {
            queue.active = false;
            this.cleanup(key, queue);
            return;
        }
        this.arm(key, queue, next);
    }
    arm(key, queue, waiter) {
        if (waiter.signal && waiter.onAbort)
            waiter.signal.removeEventListener('abort', waiter.onAbort);
        if (waiter.timer)
            clearTimeout(waiter.timer);
        waiter.timer = undefined;
        waiter.onAbort = undefined;
        queue.active = true;
        let released = false;
        const release = () => {
            if (released)
                return;
            released = true;
            this.release(key);
        };
        waiter.resolve(release);
    }
    enqueue(key, queue, waiter) {
        const abort = () => {
            const index = queue.waiters.indexOf(waiter);
            if (index >= 0)
                queue.waiters.splice(index, 1);
            if (waiter.timer)
                clearTimeout(waiter.timer);
            waiter.reject(new Error('Workspace lock acquisition aborted'));
            this.cleanup(key, queue);
        };
        waiter.onAbort = abort;
        waiter.signal?.addEventListener('abort', abort, { once: true });
        if (waiter.timeoutMs !== undefined) {
            waiter.timer = setTimeout(() => {
                const index = queue.waiters.indexOf(waiter);
                if (index >= 0)
                    queue.waiters.splice(index, 1);
                waiter.reject(new Error('Workspace lock acquisition timed out'));
                this.cleanup(key, queue);
            }, waiter.timeoutMs);
            waiter.timer.unref?.();
        }
        queue.waiters.push(waiter);
    }
    acquire(cwd, options = {}) {
        // Fail fast: an already-aborted signal must reject without acquiring.
        if (options.signal?.aborted) {
            return Promise.reject(new Error('Workspace lock acquisition aborted'));
        }
        const key = normalizeWorkspaceKey(cwd);
        const queue = this.queueFor(key);
        return new Promise((resolve, reject) => {
            const waiter = {
                resolve,
                reject,
                signal: options.signal,
                timeoutMs: options.timeoutMs,
            };
            if (!queue.active) {
                this.arm(key, queue, waiter);
                return;
            }
            this.enqueue(key, queue, waiter);
        });
    }
    async withLock(cwd, fn, options = {}) {
        const release = await this.acquire(cwd, options);
        try {
            return await fn();
        }
        finally {
            release();
        }
    }
    activeCount(cwd) {
        if (cwd !== undefined) {
            const queue = this.queues.get(normalizeWorkspaceKey(cwd));
            return queue?.active ? 1 : 0;
        }
        let count = 0;
        for (const queue of this.queues.values())
            if (queue.active)
                count += 1;
        return count;
    }
}
exports.WorkspaceLock = WorkspaceLock;
function normalizeLockPath(raw) {
    const cleaned = String(raw ?? '').trim().replace(/\\/g, '/');
    if (!cleaned || cleaned === '.' || cleaned === './')
        return '.';
    const normalized = path.posix.normalize(cleaned).replace(/^\.\/+/, '').replace(/\/+$/, '');
    return normalized === '' ? '.' : normalized;
}
function absoluteLockPath(cwd, rel) {
    const cwdAbs = normalizeWorkspaceKey(cwd).replace(/\\/g, '/');
    if (rel === '.' || rel === '')
        return cwdAbs;
    const resolved = path.resolve(cwd, rel);
    return (process.platform === 'win32' ? resolved.toLowerCase() : resolved).replace(/\\/g, '/');
}
function lockPathsOverlap(a, b) {
    if (a === b)
        return true;
    return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}
class PathWriteLock {
    constructor(options = {}) {
        this.holders = new Map();
        this.now = options.now ?? Date.now;
    }
    normalized(cwd, paths) {
        const rel = Array.from(new Set((paths.length > 0 ? paths : ['.']).map(normalizeLockPath)));
        const abs = rel.map((p) => absoluteLockPath(cwd, p));
        return { rel, abs };
    }
    findConflict(absPaths) {
        for (const [leaseId, holder] of this.holders) {
            for (let i = 0; i < absPaths.length; i += 1) {
                for (const held of holder.absPaths) {
                    if (lockPathsOverlap(absPaths[i], held))
                        return { holderLeaseId: leaseId, requestedIndex: i };
                }
            }
        }
        return undefined;
    }
    tryAcquire(cwd, paths, meta) {
        const { rel, abs } = this.normalized(cwd, paths);
        const conflict = this.findConflict(abs);
        if (conflict) {
            const holder = this.holders.get(conflict.holderLeaseId);
            if (holder) {
                return {
                    ok: false,
                    conflictPath: rel[conflict.requestedIndex] ?? rel[0] ?? '.',
                    holderTaskId: holder.taskId,
                    elapsedMs: Math.max(0, this.now() - holder.acquiredAt),
                };
            }
        }
        const cwdKey = normalizeWorkspaceKey(cwd);
        const leaseId = `${meta.taskId}:${this.now()}:${Math.random().toString(36).slice(2, 8)}`;
        const record = {
            taskId: meta.taskId,
            ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
            cwdKey,
            paths: rel,
            absPaths: abs,
            acquiredAt: this.now(),
        };
        this.holders.set(leaseId, record);
        let released = false;
        return {
            ok: true,
            lease: {
                paths: rel,
                release: () => {
                    if (released)
                        return;
                    released = true;
                    this.holders.delete(leaseId);
                },
            },
        };
    }
    getActiveConflicts(cwd, paths) {
        const { rel, abs } = this.normalized(cwd, paths);
        const conflicts = [];
        for (const holder of this.holders.values()) {
            for (let i = 0; i < abs.length; i += 1) {
                if (holder.absPaths.some((held) => lockPathsOverlap(abs[i], held))) {
                    conflicts.push({ path: rel[i], holderTaskId: holder.taskId });
                }
            }
        }
        return conflicts;
    }
    activeCount(cwd) {
        if (cwd === undefined)
            return this.holders.size;
        const key = normalizeWorkspaceKey(cwd);
        let count = 0;
        for (const holder of this.holders.values()) {
            if (holder.cwdKey === key)
                count += 1;
        }
        return count;
    }
}
exports.PathWriteLock = PathWriteLock;
function workbuddyProfileLockKey(input) {
    const accountKey = input.accountKey?.trim();
    if (accountKey)
        return `workbuddy:${input.edition}:${accountKey}`;
    const profileDir = input.profileDir?.trim();
    if (profileDir)
        return `workbuddy:${input.edition}:${normalizeWorkspaceKey(profileDir)}`;
    return `workbuddy:${input.edition}:default`;
}
/**
 * REQ-028: Per-account/per-profile lock key for CLI providers (Qoder, Trae, etc.)
 * so concurrent sessions never mutate the same local CLI auth/profile directory,
 * while distinct isolated accounts or regions can run in parallel safely.
 */
function cliAccountLockKey(input) {
    const pid = input.providerId.trim().toLowerCase();
    const accountKey = input.accountKey?.trim();
    if (accountKey)
        return `cli:${pid}:${accountKey}`;
    const profileDir = input.profileDir?.trim();
    if (profileDir)
        return `cli:${pid}:${normalizeWorkspaceKey(profileDir)}`;
    return `cli:${pid}:default`;
}
function profileLockError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}
class WorkbuddyProfileLock {
    constructor() {
        this.holders = new Map();
        this.waiters = new Map();
    }
    tryAcquire(key, taskId, opts) {
        const existing = this.holders.get(key);
        if (existing && existing.taskId !== taskId) {
            return {
                ok: false,
                busy: true,
                holderTaskId: existing.taskId,
                acquiredAtMs: existing.acquiredAtMs,
                ...(existing.retryAfterMs !== undefined ? { retryAfterMs: existing.retryAfterMs } : {}),
            };
        }
        if (existing && existing.taskId === taskId) {
            // Re-entrant acquire by the holder: safe lease that never disturbs the
            // existing holder state (its release is a no-op).
            return { ok: true, release: () => { } };
        }
        const holder = {
            taskId,
            acquiredAtMs: opts?.nowMs ?? Date.now(),
            ...(opts?.retryAfterMs !== undefined ? { retryAfterMs: opts.retryAfterMs } : {}),
            ...(opts?.providerId ? { providerId: opts.providerId } : {}),
            ...(opts?.accountKey ? { accountKey: opts.accountKey } : {}),
        };
        this.holders.set(key, holder);
        let released = false;
        return {
            ok: true,
            release: () => {
                if (released)
                    return;
                released = true;
                if (this.holders.get(key) === holder) {
                    this.holders.delete(key);
                    this.drain(key);
                }
            },
        };
    }
    detachWaiter(key, waiter) {
        if (waiter.timer) {
            clearTimeout(waiter.timer);
            waiter.timer = undefined;
        }
        if (waiter.signal && waiter.onAbort) {
            waiter.signal.removeEventListener('abort', waiter.onAbort);
            waiter.onAbort = undefined;
        }
        const queue = this.waiters.get(key);
        if (queue) {
            const index = queue.indexOf(waiter);
            if (index >= 0)
                queue.splice(index, 1);
            if (queue.length === 0)
                this.waiters.delete(key);
        }
    }
    drain(key) {
        const queue = this.waiters.get(key);
        const next = queue?.shift();
        if (!next) {
            this.waiters.delete(key);
            return;
        }
        if (queue.length === 0)
            this.waiters.delete(key);
        this.detachWaiter(key, next);
        const lease = this.tryAcquire(key, next.taskId, {
            retryAfterMs: next.retryAfterMs,
            ...(next.providerId ? { providerId: next.providerId } : {}),
            ...(next.accountKey ? { accountKey: next.accountKey } : {}),
        });
        if (!lease.ok) {
            this.drain(key);
            return;
        }
        next.resolve(lease);
    }
    waitFor(key, taskId, opts) {
        if (opts?.signal?.aborted) {
            return Promise.reject(profileLockError('ABORTED', 'WorkBuddy profile lock acquisition aborted'));
        }
        const immediate = this.tryAcquire(key, taskId, {
            retryAfterMs: opts?.retryAfterMs,
            nowMs: opts?.nowMs,
            ...(opts?.providerId ? { providerId: opts.providerId } : {}),
            ...(opts?.accountKey ? { accountKey: opts.accountKey } : {}),
        });
        if (immediate.ok)
            return Promise.resolve(immediate);
        return new Promise((resolve, reject) => {
            const waiter = {
                taskId,
                signal: opts?.signal,
                resolve,
                reject,
                retryAfterMs: opts?.retryAfterMs,
                ...(opts?.providerId ? { providerId: opts.providerId } : {}),
                ...(opts?.accountKey ? { accountKey: opts.accountKey } : {}),
            };
            let queue = this.waiters.get(key);
            if (!queue) {
                queue = [];
                this.waiters.set(key, queue);
            }
            queue.push(waiter);
            if (opts?.signal) {
                waiter.onAbort = () => {
                    this.detachWaiter(key, waiter);
                    reject(profileLockError('ABORTED', 'WorkBuddy profile lock acquisition aborted'));
                };
                opts.signal.addEventListener('abort', waiter.onAbort, { once: true });
            }
            if (opts?.timeoutMs !== undefined) {
                waiter.timer = setTimeout(() => {
                    this.detachWaiter(key, waiter);
                    reject(profileLockError('WORKBUDDY_PROFILE_LOCK_TIMEOUT', 'WorkBuddy profile lock acquisition timed out'));
                }, opts.timeoutMs);
                waiter.timer.unref?.();
            }
        });
    }
    getHolder(key) {
        return this.holders.get(key);
    }
    isLocked(key) {
        return this.holders.has(key);
    }
    activeCount() {
        return this.holders.size;
    }
    /** REQ-028: Secret-free snapshot of currently busy non-concurrent channels. */
    listBusy(nowMs = Date.now()) {
        const out = [];
        for (const [key, holder] of this.holders.entries()) {
            out.push({
                key,
                holderTaskId: holder.taskId,
                acquiredAtMs: holder.acquiredAtMs,
                elapsedMs: Math.max(0, nowMs - holder.acquiredAtMs),
                ...(holder.providerId ? { providerId: holder.providerId } : {}),
                ...(holder.accountKey ? { accountKey: holder.accountKey } : {}),
                ...(holder.retryAfterMs !== undefined ? { retryAfterMs: holder.retryAfterMs } : {}),
            });
        }
        return out;
    }
    isProviderBusy(providerId) {
        const pid = providerId.trim().toLowerCase();
        for (const [key, holder] of this.holders.entries()) {
            if (holder.providerId?.trim().toLowerCase() === pid)
                return true;
            if (key.startsWith(`cli:${pid}:`))
                return true;
        }
        return false;
    }
    getBusyKeys() {
        return new Set(this.holders.keys());
    }
}
exports.WorkbuddyProfileLock = WorkbuddyProfileLock;
//# sourceMappingURL=workspaceLock.js.map