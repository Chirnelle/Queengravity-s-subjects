/**
 * Cooldown state slice — normalization, queries and automatic expiry pruning.
 * Pure helpers re-exported through ../stateStore for backward compatibility.
 */
import type { CooldownEntry, HubState } from '../types';
/**
 * Resolve a cooldown deadline in epoch milliseconds. Accepts ISO strings as well
 * as legacy numeric timestamps persisted by older builds.
 */
export declare function cooldownUntilMs(entry: CooldownEntry | undefined | null): number;
export declare function isCooldownActive(entry: CooldownEntry | undefined, now: number): boolean;
/**
 * Remove every expired (or unparseable) cooldown from a cooldown map in place.
 * Returns the number of pruned entries.
 */
export declare function pruneExpiredCooldownsFromState(cooldowns: Record<string, CooldownEntry> | undefined | null, nowMs?: number): number;
export declare function setCooldownInState(state: HubState, nodeKey: string, entry: CooldownEntry, nowMs: number, onExpiredProviderCooldown?: (providerId: string) => void): void;
export declare function clearCooldownsForProviderInState(state: HubState, providerId: string): boolean;
export declare function clearExpiredCooldownsInState(state: HubState, nowMs: number): boolean;
export declare function isCoolingDownInState(state: HubState, nodeKey: string, nowMs: number): boolean;
//# sourceMappingURL=cooldownState.d.ts.map