/**
 * REQ-036 — AI Provider Group Manager & Free-Quota Concurrent Dispatch Engine.
 *
 * Reuses existing Hub state/cooldowns/Solo guardrails with zero idle polling
 * (REQ-007 compliant: probes only on demand or before dispatch).
 * Never stores or exposes plaintext API keys.
 */
import { isProviderDisabled, resolveEffectiveStateForSession, type HubState } from './types';

export type ProviderGroupTaskScope = 'simple_only' | 'readonly_and_simple' | 'all_non_critical';

export interface ProviderGroupConfig {
  id: string;
  name: string;
  providerIds: string[];
  enabled: boolean;
  taskScope: ProviderGroupTaskScope;
  /** Default 1 (anti-ban safe), clamped to 1..3. */
  maxConcurrencyPerProvider: number;
  /** Default 4, clamped to 1..16. */
  maxGroupConcurrency: number;
  autoBalance: boolean;
  reconnectBackoffSec: number[];
  updatedAt: number;
}

export interface ProviderMemberHealth {
  providerId: string;
  status: 'idle' | 'ok' | 'cooldown' | 'paused' | 'disabled';
  inFlight: number;
  consecutiveFailures: number;
  cooldownUntil?: number;
  lastError?: string;
  lastCheckedAt?: number;
}

export interface ProviderGroupStatus {
  id: string;
  name: string;
  enabled: boolean;
  taskScope: ProviderGroupTaskScope;
  totalMembers: number;
  healthyCount: number;
  cooldownCount: number;
  pausedCount: number;
  members: ProviderMemberHealth[];
}

export interface GroupBatchTask<TInput = string> {
  id: string;
  input: TInput;
  taskKind?: 'readonly' | 'simple' | 'complex';
}

export interface GroupBatchResult<TOutput = string> {
  id: string;
  ok: boolean;
  providerId?: string;
  output?: TOutput;
  error?: string;
}

const DEFAULT_BACKOFF_SEC = [30, 120, 600];
const MAX_CONSECUTIVE_FAILURES = 3;

function parseCooldownUntilMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

export function normalizeProviderGroupConfig(raw: Partial<ProviderGroupConfig> & { id: string }): ProviderGroupConfig {
  const id = raw.id.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 64) || 'free-pool';
  const name = (raw.name || id).trim().slice(0, 80);
  const providerIds = Array.from(
    new Set(
      (Array.isArray(raw.providerIds) ? raw.providerIds : [])
        .map((p) => (typeof p === 'string' ? p.trim() : ''))
        .filter(Boolean),
    ),
  );
  const taskScope: ProviderGroupTaskScope =
    raw.taskScope === 'simple_only' || raw.taskScope === 'all_non_critical'
      ? raw.taskScope
      : 'readonly_and_simple';
  const maxPer = Math.max(1, Math.min(3, Math.floor(Number(raw.maxConcurrencyPerProvider) || 1)));
  const maxGroup = Math.max(1, Math.min(16, Math.floor(Number(raw.maxGroupConcurrency) || 4)));
  const backoff =
    Array.isArray(raw.reconnectBackoffSec) && raw.reconnectBackoffSec.length > 0
      ? raw.reconnectBackoffSec
          .map((n) => Math.max(5, Math.min(3600, Math.floor(Number(n) || 30))))
          .slice(0, 5)
      : [...DEFAULT_BACKOFF_SEC];

  return {
    id,
    name,
    providerIds,
    enabled: raw.enabled !== false,
    taskScope,
    maxConcurrencyPerProvider: maxPer,
    maxGroupConcurrency: maxGroup,
    autoBalance: raw.autoBalance !== false,
    reconnectBackoffSec: backoff,
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
  };
}

export function isTaskAllowedForGroupScope(
  scope: ProviderGroupTaskScope,
  taskKind: 'readonly' | 'simple' | 'complex' = 'readonly',
): boolean {
  if (taskKind === 'readonly') return true;
  if (taskKind === 'simple') return scope !== 'simple_only';
  return scope === 'all_non_critical';
}

export class ProviderGroupManager {
  private readonly groups = new Map<string, ProviderGroupConfig>();
  private readonly health = new Map<string, ProviderMemberHealth>();
  private readonly now: () => number;
  private roundRobinCursor = 0;

  constructor(initialGroups: Record<string, ProviderGroupConfig> = {}, now: () => number = Date.now) {
    this.now = now;
    for (const [key, cfg] of Object.entries(initialGroups)) {
      if (!cfg) continue;
      const norm = normalizeProviderGroupConfig({ ...cfg, id: cfg.id || key });
      this.groups.set(norm.id, norm);
    }
  }

  upsertGroup(input: Partial<ProviderGroupConfig> & { id: string }): ProviderGroupConfig {
    const existing = this.groups.get(input.id);
    const merged = normalizeProviderGroupConfig({
      ...(existing ?? {}),
      ...input,
      updatedAt: this.now(),
    });
    this.groups.set(merged.id, merged);
    return merged;
  }

  deleteGroup(groupId: string): boolean {
    return this.groups.delete(groupId);
  }

  getGroup(groupId: string): ProviderGroupConfig | undefined {
    return this.groups.get(groupId);
  }

  listGroups(): ProviderGroupConfig[] {
    return Array.from(this.groups.values());
  }

  toRecord(): Record<string, ProviderGroupConfig> {
    const out: Record<string, ProviderGroupConfig> = {};
    for (const [k, v] of this.groups.entries()) out[k] = v;
    return out;
  }

  private getOrInitHealth(providerId: string): ProviderMemberHealth {
    let entry = this.health.get(providerId);
    if (!entry) {
      entry = { providerId, status: 'idle', inFlight: 0, consecutiveFailures: 0 };
      this.health.set(providerId, entry);
    }
    if (entry.status === 'cooldown' && entry.cooldownUntil && entry.cooldownUntil <= this.now()) {
      entry.status = 'idle';
      entry.cooldownUntil = undefined;
    }
    return entry;
  }

  recordSuccess(providerId: string): void {
    const entry = this.getOrInitHealth(providerId);
    entry.status = 'ok';
    entry.consecutiveFailures = 0;
    entry.cooldownUntil = undefined;
    entry.lastError = undefined;
    entry.lastCheckedAt = this.now();
  }

  recordFailure(providerId: string, group: ProviderGroupConfig, reason: string, retryAfterSec?: number): void {
    const entry = this.getOrInitHealth(providerId);
    entry.consecutiveFailures += 1;
    entry.lastError = reason.slice(0, 200);
    entry.lastCheckedAt = this.now();
    if (entry.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      entry.status = 'paused';
      entry.cooldownUntil = undefined;
      return;
    }
    const backoffIdx = Math.min(group.reconnectBackoffSec.length - 1, entry.consecutiveFailures - 1);
    const sec =
      typeof retryAfterSec === 'number' && Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? retryAfterSec
        : group.reconnectBackoffSec[backoffIdx] ?? 30;
    entry.status = 'cooldown';
    entry.cooldownUntil = this.now() + sec * 1000;
  }

  /** On-demand connectivity probe for all members of a group (zero idle polling). */
  async probeGroup(
    groupId: string,
    probeFn: (providerId: string) => Promise<{ ok: boolean; error?: string; retryAfterSec?: number }>,
    hubState?: HubState,
    sessionId?: string,
  ): Promise<ProviderGroupStatus | null> {
    const group = this.groups.get(groupId);
    if (!group) return null;
    const effective = hubState ? resolveEffectiveStateForSession(hubState, sessionId, this.now()) : null;

    await Promise.all(
      group.providerIds.map(async (pid) => {
        if (effective && isProviderDisabled(effective, pid)) {
          const h = this.getOrInitHealth(pid);
          h.status = 'disabled';
          return;
        }
        try {
          const res = await probeFn(pid);
          if (res.ok) {
            this.recordSuccess(pid);
          } else {
            this.recordFailure(pid, group, res.error || 'Probe failed', res.retryAfterSec);
          }
        } catch (err) {
          this.recordFailure(pid, group, err instanceof Error ? err.message : 'Probe error');
        }
      }),
    );

    return this.getGroupStatus(groupId, hubState, sessionId);
  }

  getGroupStatus(groupId: string, hubState?: HubState, sessionId?: string): ProviderGroupStatus | null {
    const group = this.groups.get(groupId);
    if (!group) return null;
    const effective = hubState ? resolveEffectiveStateForSession(hubState, sessionId, this.now()) : null;
    const members: ProviderMemberHealth[] = group.providerIds.map((pid) => {
      const h = { ...this.getOrInitHealth(pid) };
      const stateCooldownUntil = parseCooldownUntilMs(effective?.cooldowns?.[pid]?.until);
      if (effective && isProviderDisabled(effective, pid)) {
        h.status = 'disabled';
      } else if (stateCooldownUntil > this.now()) {
        h.status = 'cooldown';
        h.cooldownUntil = stateCooldownUntil;
      }
      return h;
    });
    return {
      id: group.id,
      name: group.name,
      enabled: group.enabled,
      taskScope: group.taskScope,
      totalMembers: members.length,
      healthyCount: members.filter((m) => m.status === 'ok' || m.status === 'idle').length,
      cooldownCount: members.filter((m) => m.status === 'cooldown').length,
      pausedCount: members.filter((m) => m.status === 'paused').length,
      members,
    };
  }

  /** Selects the next eligible provider in `groupId` obeying Solo, cooldowns, and concurrency caps. */
  selectCandidate(
    groupId: string,
    options: {
      hubState: HubState;
      sessionId?: string;
      taskKind?: 'readonly' | 'simple' | 'complex';
      excludeProviderIds?: Set<string>;
    },
  ): string | null {
    const group = this.groups.get(groupId);
    if (!group || !group.enabled || group.providerIds.length === 0) return null;
    const effective = resolveEffectiveStateForSession(options.hubState, options.sessionId, this.now());
    if (effective.architecture?.mode === 'solo') return null;
    if (!isTaskAllowedForGroupScope(group.taskScope, options.taskKind ?? 'readonly')) return null;

    const totalInFlight = group.providerIds.reduce(
      (sum, pid) => sum + this.getOrInitHealth(pid).inFlight,
      0,
    );
    if (totalInFlight >= group.maxGroupConcurrency) return null;

    const eligible: string[] = [];
    for (const pid of group.providerIds) {
      if (options.excludeProviderIds?.has(pid)) continue;
      if (isProviderDisabled(effective, pid)) continue;
      if (parseCooldownUntilMs(effective.cooldowns?.[pid]?.until) > this.now()) continue;
      const h = this.getOrInitHealth(pid);
      if (h.status === 'paused' || h.status === 'cooldown') continue;
      if (h.inFlight >= group.maxConcurrencyPerProvider) continue;
      eligible.push(pid);
    }
    if (eligible.length === 0) return null;

    const idx = this.roundRobinCursor % eligible.length;
    this.roundRobinCursor = (this.roundRobinCursor + 1) % 1_000_000;
    return eligible[idx];
  }

  /**
   * Concurrently dispatches a batch of simple/read-only tasks across healthy group members,
   * strictly enforcing `maxConcurrencyPerProvider` and `maxGroupConcurrency`, with failover.
   */
  async dispatchBatch<TInput, TOutput>(
    groupId: string,
    tasks: GroupBatchTask<TInput>[],
    executor: (providerId: string, task: GroupBatchTask<TInput>) => Promise<{ ok: boolean; output?: TOutput; error?: string; retryAfterSec?: number }>,
    options: { hubState: HubState; sessionId?: string },
  ): Promise<GroupBatchResult<TOutput>[]> {
    const group = this.groups.get(groupId);
    if (!group || !group.enabled) {
      return tasks.map((t) => ({ id: t.id, ok: false, error: 'Group not found or disabled' }));
    }
    const effective = resolveEffectiveStateForSession(options.hubState, options.sessionId, this.now());
    if (effective.architecture?.mode === 'solo') {
      return tasks.map((t) => ({ id: t.id, ok: false, error: 'SOLO_MODE_ACTIVE' }));
    }

    const results: GroupBatchResult<TOutput>[] = new Array(tasks.length);
    let nextIndex = 0;

    const hasAnyBusyHealthyProvider = (): boolean =>
      group.providerIds.some((pid) => {
        const h = this.getOrInitHealth(pid);
        return h.inFlight > 0 && h.status !== 'paused' && h.status !== 'cooldown';
      });

    const runOne = async (idx: number): Promise<void> => {
      const task = tasks[idx];
      const tried = new Set<string>();
      let waitTicks = 0;
      for (let attempt = 0; attempt < group.providerIds.length; ) {
        const pid = this.selectCandidate(groupId, {
          hubState: options.hubState,
          sessionId: options.sessionId,
          taskKind: task.taskKind ?? 'readonly',
          excludeProviderIds: tried,
        });
        if (!pid) {
          if (hasAnyBusyHealthyProvider() && waitTicks < 40) {
            waitTicks += 1;
            await new Promise((resolve) => setTimeout(resolve, 5));
            continue;
          }
          results[idx] = { id: task.id, ok: false, error: 'No eligible healthy provider in group' };
          return;
        }
        attempt += 1;
        tried.add(pid);
        const h = this.getOrInitHealth(pid);
        h.inFlight += 1;
        try {
          const outcome = await executor(pid, task);
          if (outcome.ok) {
            this.recordSuccess(pid);
            results[idx] = { id: task.id, ok: true, providerId: pid, output: outcome.output };
            return;
          }
          this.recordFailure(pid, group, outcome.error || 'Task failed', outcome.retryAfterSec);
        } catch (err) {
          this.recordFailure(pid, group, err instanceof Error ? err.message : 'Execution error');
        } finally {
          h.inFlight = Math.max(0, h.inFlight - 1);
        }
      }
      results[idx] = { id: task.id, ok: false, error: 'All attempted group providers failed' };
    };

    const workers = Array.from(
      { length: Math.min(group.maxGroupConcurrency, Math.max(1, tasks.length)) },
      async () => {
        while (nextIndex < tasks.length) {
          const current = nextIndex;
          nextIndex += 1;
          await runOne(current);
        }
      },
    );
    await Promise.all(workers);
    return results;
  }
}

/** REQ-046 — probe an ad-hoc checked provider set without persisting a new group. */
export async function probeAdHocGroup(
  providerIds: string[],
  probeFn: (providerId: string) => Promise<{ ok: boolean; error?: string; retryAfterSec?: number }>,
  hubState?: HubState,
  sessionId?: string,
): Promise<ProviderGroupStatus | null> {
  const ids = Array.from(
    new Set((Array.isArray(providerIds) ? providerIds : []).map((p) => (typeof p === 'string' ? p.trim() : '')).filter(Boolean)),
  );
  if (ids.length === 0) return null;
  const mgr = new ProviderGroupManager();
  mgr.upsertGroup({ id: '__adhoc__', name: 'Ad-hoc', providerIds: ids, enabled: true, taskScope: 'all_non_critical' });
  return mgr.probeGroup('__adhoc__', probeFn, hubState, sessionId);
}
