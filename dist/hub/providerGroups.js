"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ProviderGroupManager = void 0;
exports.normalizeProviderGroupConfig = normalizeProviderGroupConfig;
exports.isTaskAllowedForGroupScope = isTaskAllowedForGroupScope;
exports.probeAdHocGroup = probeAdHocGroup;
/**
 * REQ-036 — AI Provider Group Manager & Free-Quota Concurrent Dispatch Engine.
 *
 * Reuses existing Hub state/cooldowns/Solo guardrails with zero idle polling
 * (REQ-007 compliant: probes only on demand or before dispatch).
 * Never stores or exposes plaintext API keys.
 */
const types_1 = require("./types");
const DEFAULT_BACKOFF_SEC = [30, 120, 600];
const MAX_CONSECUTIVE_FAILURES = 3;
function parseCooldownUntilMs(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw))
        return raw;
    if (typeof raw === 'string' && raw.trim()) {
        const parsed = Date.parse(raw);
        if (Number.isFinite(parsed))
            return parsed;
    }
    return 0;
}
function normalizeProviderGroupConfig(raw) {
    const id = raw.id.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 64) || 'free-pool';
    const name = (raw.name || id).trim().slice(0, 80);
    const providerIds = Array.from(new Set((Array.isArray(raw.providerIds) ? raw.providerIds : [])
        .map((p) => (typeof p === 'string' ? p.trim() : ''))
        .filter(Boolean)));
    const taskScope = raw.taskScope === 'simple_only' || raw.taskScope === 'all_non_critical'
        ? raw.taskScope
        : 'readonly_and_simple';
    const maxPer = Math.max(1, Math.min(3, Math.floor(Number(raw.maxConcurrencyPerProvider) || 1)));
    const maxGroup = Math.max(1, Math.min(16, Math.floor(Number(raw.maxGroupConcurrency) || 4)));
    const backoff = Array.isArray(raw.reconnectBackoffSec) && raw.reconnectBackoffSec.length > 0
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
function isTaskAllowedForGroupScope(scope, taskKind = 'readonly') {
    if (taskKind === 'readonly')
        return true;
    if (taskKind === 'simple')
        return scope !== 'simple_only';
    return scope === 'all_non_critical';
}
class ProviderGroupManager {
    constructor(initialGroups = {}, now = Date.now) {
        this.groups = new Map();
        this.health = new Map();
        this.roundRobinCursor = 0;
        this.now = now;
        for (const [key, cfg] of Object.entries(initialGroups)) {
            if (!cfg)
                continue;
            const norm = normalizeProviderGroupConfig({ ...cfg, id: cfg.id || key });
            this.groups.set(norm.id, norm);
        }
    }
    upsertGroup(input) {
        const existing = this.groups.get(input.id);
        const merged = normalizeProviderGroupConfig({
            ...(existing ?? {}),
            ...input,
            updatedAt: this.now(),
        });
        this.groups.set(merged.id, merged);
        return merged;
    }
    deleteGroup(groupId) {
        return this.groups.delete(groupId);
    }
    getGroup(groupId) {
        return this.groups.get(groupId);
    }
    listGroups() {
        return Array.from(this.groups.values());
    }
    toRecord() {
        const out = {};
        for (const [k, v] of this.groups.entries())
            out[k] = v;
        return out;
    }
    getOrInitHealth(providerId) {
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
    recordSuccess(providerId) {
        const entry = this.getOrInitHealth(providerId);
        entry.status = 'ok';
        entry.consecutiveFailures = 0;
        entry.cooldownUntil = undefined;
        entry.lastError = undefined;
        entry.lastCheckedAt = this.now();
    }
    recordFailure(providerId, group, reason, retryAfterSec) {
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
        const sec = typeof retryAfterSec === 'number' && Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? retryAfterSec
            : group.reconnectBackoffSec[backoffIdx] ?? 30;
        entry.status = 'cooldown';
        entry.cooldownUntil = this.now() + sec * 1000;
    }
    /** On-demand connectivity probe for all members of a group (zero idle polling). */
    async probeGroup(groupId, probeFn, hubState, sessionId) {
        const group = this.groups.get(groupId);
        if (!group)
            return null;
        const effective = hubState ? (0, types_1.resolveEffectiveStateForSession)(hubState, sessionId, this.now()) : null;
        await Promise.all(group.providerIds.map(async (pid) => {
            if (effective && (0, types_1.isProviderDisabled)(effective, pid)) {
                const h = this.getOrInitHealth(pid);
                h.status = 'disabled';
                return;
            }
            try {
                const res = await probeFn(pid);
                if (res.ok) {
                    this.recordSuccess(pid);
                }
                else {
                    this.recordFailure(pid, group, res.error || 'Probe failed', res.retryAfterSec);
                }
            }
            catch (err) {
                this.recordFailure(pid, group, err instanceof Error ? err.message : 'Probe error');
            }
        }));
        return this.getGroupStatus(groupId, hubState, sessionId);
    }
    getGroupStatus(groupId, hubState, sessionId) {
        const group = this.groups.get(groupId);
        if (!group)
            return null;
        const effective = hubState ? (0, types_1.resolveEffectiveStateForSession)(hubState, sessionId, this.now()) : null;
        const members = group.providerIds.map((pid) => {
            const h = { ...this.getOrInitHealth(pid) };
            const stateCooldownUntil = parseCooldownUntilMs(effective?.cooldowns?.[pid]?.until);
            if (effective && (0, types_1.isProviderDisabled)(effective, pid)) {
                h.status = 'disabled';
            }
            else if (stateCooldownUntil > this.now()) {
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
    selectCandidate(groupId, options) {
        const group = this.groups.get(groupId);
        if (!group || !group.enabled || group.providerIds.length === 0)
            return null;
        const effective = (0, types_1.resolveEffectiveStateForSession)(options.hubState, options.sessionId, this.now());
        if (effective.architecture?.mode === 'solo')
            return null;
        if (!isTaskAllowedForGroupScope(group.taskScope, options.taskKind ?? 'readonly'))
            return null;
        const totalInFlight = group.providerIds.reduce((sum, pid) => sum + this.getOrInitHealth(pid).inFlight, 0);
        if (totalInFlight >= group.maxGroupConcurrency)
            return null;
        const eligible = [];
        for (const pid of group.providerIds) {
            if (options.excludeProviderIds?.has(pid))
                continue;
            if ((0, types_1.isProviderDisabled)(effective, pid))
                continue;
            if (parseCooldownUntilMs(effective.cooldowns?.[pid]?.until) > this.now())
                continue;
            const h = this.getOrInitHealth(pid);
            if (h.status === 'paused' || h.status === 'cooldown')
                continue;
            if (h.inFlight >= group.maxConcurrencyPerProvider)
                continue;
            eligible.push(pid);
        }
        if (eligible.length === 0)
            return null;
        const idx = this.roundRobinCursor % eligible.length;
        this.roundRobinCursor = (this.roundRobinCursor + 1) % 1000000;
        return eligible[idx];
    }
    /**
     * Concurrently dispatches a batch of simple/read-only tasks across healthy group members,
     * strictly enforcing `maxConcurrencyPerProvider` and `maxGroupConcurrency`, with failover.
     */
    async dispatchBatch(groupId, tasks, executor, options) {
        const group = this.groups.get(groupId);
        if (!group || !group.enabled) {
            return tasks.map((t) => ({ id: t.id, ok: false, error: 'Group not found or disabled' }));
        }
        const effective = (0, types_1.resolveEffectiveStateForSession)(options.hubState, options.sessionId, this.now());
        if (effective.architecture?.mode === 'solo') {
            return tasks.map((t) => ({ id: t.id, ok: false, error: 'SOLO_MODE_ACTIVE' }));
        }
        const results = new Array(tasks.length);
        let nextIndex = 0;
        const hasAnyBusyHealthyProvider = () => group.providerIds.some((pid) => {
            const h = this.getOrInitHealth(pid);
            return h.inFlight > 0 && h.status !== 'paused' && h.status !== 'cooldown';
        });
        const runOne = async (idx) => {
            const task = tasks[idx];
            const tried = new Set();
            let waitTicks = 0;
            for (let attempt = 0; attempt < group.providerIds.length;) {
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
                }
                catch (err) {
                    this.recordFailure(pid, group, err instanceof Error ? err.message : 'Execution error');
                }
                finally {
                    h.inFlight = Math.max(0, h.inFlight - 1);
                }
            }
            results[idx] = { id: task.id, ok: false, error: 'All attempted group providers failed' };
        };
        const workers = Array.from({ length: Math.min(group.maxGroupConcurrency, Math.max(1, tasks.length)) }, async () => {
            while (nextIndex < tasks.length) {
                const current = nextIndex;
                nextIndex += 1;
                await runOne(current);
            }
        });
        await Promise.all(workers);
        return results;
    }
}
exports.ProviderGroupManager = ProviderGroupManager;
/** REQ-046 — probe an ad-hoc checked provider set without persisting a new group. */
async function probeAdHocGroup(providerIds, probeFn, hubState, sessionId) {
    const ids = Array.from(new Set((Array.isArray(providerIds) ? providerIds : []).map((p) => (typeof p === 'string' ? p.trim() : '')).filter(Boolean)));
    if (ids.length === 0)
        return null;
    const mgr = new ProviderGroupManager();
    mgr.upsertGroup({ id: '__adhoc__', name: 'Ad-hoc', providerIds: ids, enabled: true, taskScope: 'all_non_critical' });
    return mgr.probeGroup('__adhoc__', probeFn, hubState, sessionId);
}
//# sourceMappingURL=providerGroups.js.map