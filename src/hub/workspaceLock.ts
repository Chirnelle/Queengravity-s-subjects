/**
 * Per-workspace FIFO lock (Contract v1 §3). Prevents parallel writes to the
 * same cwd. Node stdlib only; no Electron imports.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Canonical workspace key: realpath when possible, lowercased on win32. */
export function normalizeWorkspaceKey(cwd: string): string {
  let resolved: string;
  try {
    resolved = fs.realpathSync(cwd);
  } catch {
    resolved = path.resolve(cwd);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

interface Waiter {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  timeoutMs?: number;
}

interface Queue {
  active: boolean;
  waiters: Waiter[];
}

export interface AcquireOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class WorkspaceLock {
  private queues = new Map<string, Queue>();

  private queueFor(key: string): Queue {
    let queue = this.queues.get(key);
    if (!queue) {
      queue = { active: false, waiters: [] };
      this.queues.set(key, queue);
    }
    return queue;
  }

  private cleanup(key: string, queue: Queue): void {
    if (!queue.active && queue.waiters.length === 0) this.queues.delete(key);
  }

  private release(key: string): void {
    const queue = this.queues.get(key);
    if (!queue) return;
    const next = queue.waiters.shift();
    if (!next) {
      queue.active = false;
      this.cleanup(key, queue);
      return;
    }
    this.arm(key, queue, next);
  }

  private arm(key: string, queue: Queue, waiter: Waiter): void {
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.timer = undefined;
    waiter.onAbort = undefined;
    queue.active = true;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.release(key);
    };
    waiter.resolve(release);
  }

  private enqueue(key: string, queue: Queue, waiter: Waiter): void {
    const abort = () => {
      const index = queue.waiters.indexOf(waiter);
      if (index >= 0) queue.waiters.splice(index, 1);
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(new Error('Workspace lock acquisition aborted'));
      this.cleanup(key, queue);
    };
    waiter.onAbort = abort;
    waiter.signal?.addEventListener('abort', abort, { once: true });
    if (waiter.timeoutMs !== undefined) {
      waiter.timer = setTimeout(() => {
        const index = queue.waiters.indexOf(waiter);
        if (index >= 0) queue.waiters.splice(index, 1);
        waiter.reject(new Error('Workspace lock acquisition timed out'));
        this.cleanup(key, queue);
      }, waiter.timeoutMs);
      waiter.timer.unref?.();
    }
    queue.waiters.push(waiter);
  }

  acquire(cwd: string, options: AcquireOptions = {}): Promise<() => void> {
    // Fail fast: an already-aborted signal must reject without acquiring.
    if (options.signal?.aborted) {
      return Promise.reject(new Error('Workspace lock acquisition aborted'));
    }
    const key = normalizeWorkspaceKey(cwd);
    const queue = this.queueFor(key);
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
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

  async withLock<T>(cwd: string, fn: () => Promise<T>, options: AcquireOptions = {}): Promise<T> {
    const release = await this.acquire(cwd, options);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  activeCount(cwd?: string): number {
    if (cwd !== undefined) {
      const queue = this.queues.get(normalizeWorkspaceKey(cwd));
      return queue?.active ? 1 : 0;
    }
    let count = 0;
    for (const queue of this.queues.values()) if (queue.active) count += 1;
    return count;
  }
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

export function workbuddyProfileLockKey(input: {
  edition: string;
  profileDir?: string;
  accountKey?: string;
}): string {
  const accountKey = input.accountKey?.trim();
  if (accountKey) return `workbuddy:${input.edition}:${accountKey}`;
  const profileDir = input.profileDir?.trim();
  if (profileDir) return `workbuddy:${input.edition}:${normalizeWorkspaceKey(profileDir)}`;
  return `workbuddy:${input.edition}:default`;
}

/**
 * REQ-028: Per-account/per-profile lock key for CLI providers (Qoder, Trae, etc.)
 * so concurrent sessions never mutate the same local CLI auth/profile directory,
 * while distinct isolated accounts or regions can run in parallel safely.
 */
export function cliAccountLockKey(input: {
  providerId: string;
  accountKey?: string;
  profileDir?: string;
}): string {
  const pid = input.providerId.trim().toLowerCase();
  const accountKey = input.accountKey?.trim();
  if (accountKey) return `cli:${pid}:${accountKey}`;
  const profileDir = input.profileDir?.trim();
  if (profileDir) return `cli:${pid}:${normalizeWorkspaceKey(profileDir)}`;
  return `cli:${pid}:default`;
}

interface ProfileWaiter {
  taskId: string;
  signal?: AbortSignal;
  resolve: (lease: WorkbuddyProfileLease) => void;
  reject: (error: Error) => void;
  retryAfterMs?: number;
  providerId?: string;
  accountKey?: string;
  timer?: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
}

function profileLockError(code: 'WORKBUDDY_PROFILE_LOCK_TIMEOUT' | 'ABORTED', message: string): Error {
  const error = new Error(message) as Error & { code?: string };
  error.code = code;
  return error;
}

export class WorkbuddyProfileLock {
  private readonly holders = new Map<string, WorkbuddyProfileLockHolder>();
  private readonly waiters = new Map<string, ProfileWaiter[]>();

  tryAcquire(
    key: string,
    taskId: string,
    opts?: { retryAfterMs?: number; nowMs?: number; providerId?: string; accountKey?: string },
  ): WorkbuddyProfileLease | WorkbuddyProfileBusyResult {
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
      return { ok: true, release: () => {} };
    }
    const holder: WorkbuddyProfileLockHolder = {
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
        if (released) return;
        released = true;
        if (this.holders.get(key) === holder) {
          this.holders.delete(key);
          this.drain(key);
        }
      },
    };
  }

  private detachWaiter(key: string, waiter: ProfileWaiter): void {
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
      if (index >= 0) queue.splice(index, 1);
      if (queue.length === 0) this.waiters.delete(key);
    }
  }

  private drain(key: string): void {
    const queue = this.waiters.get(key);
    const next = queue?.shift();
    if (!next) {
      this.waiters.delete(key);
      return;
    }
    if (queue!.length === 0) this.waiters.delete(key);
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

  waitFor(
    key: string,
    taskId: string,
    opts?: {
      timeoutMs?: number;
      signal?: AbortSignal;
      retryAfterMs?: number;
      nowMs?: number;
      providerId?: string;
      accountKey?: string;
    },
  ): Promise<WorkbuddyProfileLease> {
    if (opts?.signal?.aborted) {
      return Promise.reject(profileLockError('ABORTED', 'WorkBuddy profile lock acquisition aborted'));
    }
    const immediate = this.tryAcquire(key, taskId, {
      retryAfterMs: opts?.retryAfterMs,
      nowMs: opts?.nowMs,
      ...(opts?.providerId ? { providerId: opts.providerId } : {}),
      ...(opts?.accountKey ? { accountKey: opts.accountKey } : {}),
    });
    if (immediate.ok) return Promise.resolve(immediate);

    return new Promise<WorkbuddyProfileLease>((resolve, reject) => {
      const waiter: ProfileWaiter = {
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
          reject(
            profileLockError(
              'WORKBUDDY_PROFILE_LOCK_TIMEOUT',
              'WorkBuddy profile lock acquisition timed out',
            ),
          );
        }, opts.timeoutMs);
        waiter.timer.unref?.();
      }
    });
  }

  getHolder(key: string): WorkbuddyProfileLockHolder | undefined {
    return this.holders.get(key);
  }

  isLocked(key: string): boolean {
    return this.holders.has(key);
  }

  activeCount(): number {
    return this.holders.size;
  }

  /** REQ-028: Secret-free snapshot of currently busy non-concurrent channels. */
  listBusy(nowMs = Date.now()): BusyChannelInfo[] {
    const out: BusyChannelInfo[] = [];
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

  isProviderBusy(providerId: string): boolean {
    const pid = providerId.trim().toLowerCase();
    for (const [key, holder] of this.holders.entries()) {
      if (holder.providerId?.trim().toLowerCase() === pid) return true;
      if (key.startsWith(`cli:${pid}:`)) return true;
    }
    return false;
  }

  getBusyKeys(): Set<string> {
    return new Set(this.holders.keys());
  }
}
