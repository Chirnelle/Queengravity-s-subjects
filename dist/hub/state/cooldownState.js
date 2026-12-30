"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.cooldownUntilMs = cooldownUntilMs;
exports.isCooldownActive = isCooldownActive;
exports.pruneExpiredCooldownsFromState = pruneExpiredCooldownsFromState;
exports.setCooldownInState = setCooldownInState;
exports.setCooldownPreserveLonger = setCooldownPreserveLonger;
exports.clearCooldownsForProviderInState = clearCooldownsForProviderInState;
exports.clearExpiredCooldownsInState = clearExpiredCooldownsInState;
exports.isCoolingDownInState = isCoolingDownInState;
/**
 * Resolve a cooldown deadline in epoch milliseconds. Accepts ISO strings as well
 * as legacy numeric timestamps persisted by older builds.
 */
function cooldownUntilMs(entry) {
    if (!entry)
        return Number.NaN;
    const raw = entry.until;
    if (typeof raw === 'number')
        return Number.isFinite(raw) ? raw : Number.NaN;
    if (typeof raw === 'string')
        return Date.parse(raw);
    return Number.NaN;
}
function isCooldownActive(entry, now) {
    if (!entry)
        return false;
    const until = cooldownUntilMs(entry);
    if (Number.isFinite(until) && until > now)
        return true;
    return typeof entry.retryAfterSec === 'number' && entry.retryAfterSec > 0;
}
/**
 * Remove every expired (or unparseable) cooldown from a cooldown map in place.
 * Returns the number of pruned entries.
 */
function pruneExpiredCooldownsFromState(cooldowns, nowMs = Date.now()) {
    if (!cooldowns)
        return 0;
    let removed = 0;
    for (const [key, entry] of Object.entries(cooldowns)) {
        const until = cooldownUntilMs(entry);
        if (!Number.isFinite(until) || until <= nowMs) {
            delete cooldowns[key];
            removed += 1;
        }
    }
    return removed;
}
function setCooldownInState(state, nodeKey, entry, nowMs, onExpiredProviderCooldown) {
    if (!state.cooldowns)
        state.cooldowns = {};
    // Prune stale entries before writing the new one. The new entry itself is
    // intentionally kept even when already expired: callers use expired entries
    // as an explicit "clear" signal (and `:*` clears provider availability).
    pruneExpiredCooldownsFromState(state.cooldowns, nowMs);
    state.cooldowns[nodeKey] = entry;
    if (nodeKey.endsWith(':*')) {
        const untilMs = cooldownUntilMs(entry);
        if (Number.isFinite(untilMs) && untilMs <= nowMs) {
            onExpiredProviderCooldown?.(nodeKey.slice(0, -2));
        }
    }
}
/**
 * Like `setCooldownInState`, but never shortens an already-active, longer
 * cooldown. When the node is already cooling down further into the future than
 * the incoming entry, the existing deadline is preserved (the new entry is
 * dropped). This keeps long provider locks (quota / account deactivation) from
 * being overwritten by a shorter transient retry hint.
 */
function setCooldownPreserveLonger(state, nodeKey, entry, nowMs, onExpiredProviderCooldown) {
    const existing = state.cooldowns?.[nodeKey];
    const existingUntil = cooldownUntilMs(existing);
    const nextUntil = cooldownUntilMs(entry);
    const existingStillActive = Number.isFinite(existingUntil) && existingUntil > nowMs;
    if (existingStillActive && (!Number.isFinite(nextUntil) || nextUntil < existingUntil)) {
        // Existing cooldown is longer and not yet expired — do not shorten it.
        return;
    }
    setCooldownInState(state, nodeKey, entry, nowMs, onExpiredProviderCooldown);
}
function clearCooldownsForProviderInState(state, providerId) {
    const id = typeof providerId === 'string' ? providerId.trim() : '';
    if (!id)
        return false;
    let changed = false;
    for (const key of Object.keys(state.cooldowns ?? {})) {
        if (key === id || key.startsWith(`${id}:`)) {
            delete state.cooldowns[key];
            changed = true;
        }
    }
    return changed;
}
function clearExpiredCooldownsInState(state, nowMs) {
    const removed = pruneExpiredCooldownsFromState(state.cooldowns, nowMs);
    return removed > 0;
}
function isCoolingDownInState(state, nodeKey, nowMs) {
    const entry = state.cooldowns?.[nodeKey];
    if (!entry)
        return false;
    const until = cooldownUntilMs(entry);
    return Number.isFinite(until) && until > nowMs;
}
//# sourceMappingURL=cooldownState.js.map