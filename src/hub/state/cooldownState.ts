/**
 * Cooldown state slice — normalization, queries and automatic expiry pruning.
 * Pure helpers re-exported through ../stateStore for backward compatibility.
 */
import type { CooldownEntry, HubState } from '../types';

/**
 * Resolve a cooldown deadline in epoch milliseconds. Accepts ISO strings as well
 * as legacy numeric timestamps persisted by older builds.
 */
export function cooldownUntilMs(entry: CooldownEntry | undefined | null): number {
  if (!entry) return Number.NaN;
  const raw: unknown = (entry as { until?: unknown }).until;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : Number.NaN;
  if (typeof raw === 'string') return Date.parse(raw);
  return Number.NaN;
}

export function isCooldownActive(entry: CooldownEntry | undefined, now: number): boolean {
  if (!entry) return false;
  const until = cooldownUntilMs(entry);
  if (Number.isFinite(until) && until > now) return true;
  return typeof entry.retryAfterSec === 'number' && entry.retryAfterSec > 0;
}

/**
 * Remove every expired (or unparseable) cooldown from a cooldown map in place.
 * Returns the number of pruned entries.
 */
export function pruneExpiredCooldownsFromState(
  cooldowns: Record<string, CooldownEntry> | undefined | null,
  nowMs: number = Date.now(),
): number {
  if (!cooldowns) return 0;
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

export function setCooldownInState(
  state: HubState,
  nodeKey: string,
  entry: CooldownEntry,
  nowMs: number,
  onExpiredProviderCooldown?: (providerId: string) => void,
): void {
  if (!state.cooldowns) state.cooldowns = {};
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

export function clearCooldownsForProviderInState(state: HubState, providerId: string): boolean {
  const id = typeof providerId === 'string' ? providerId.trim() : '';
  if (!id) return false;
  let changed = false;
  for (const key of Object.keys(state.cooldowns ?? {})) {
    if (key === id || key.startsWith(`${id}:`)) {
      delete state.cooldowns[key];
      changed = true;
    }
  }
  return changed;
}

export function clearExpiredCooldownsInState(state: HubState, nowMs: number): boolean {
  const removed = pruneExpiredCooldownsFromState(state.cooldowns, nowMs);
  return removed > 0;
}

export function isCoolingDownInState(state: HubState, nodeKey: string, nowMs: number): boolean {
  const entry = state.cooldowns?.[nodeKey];
  if (!entry) return false;
  const until = cooldownUntilMs(entry);
  return Number.isFinite(until) && until > nowMs;
}
