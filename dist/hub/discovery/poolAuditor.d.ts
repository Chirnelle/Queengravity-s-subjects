/**
 * Phase 4D — Provider pool coverage diagnostics & curated whitelist incremental audit.
 *
 * Pure, dependency-free helpers (zero new deps) that let the Hub/HUD answer two
 * questions without ever touching prompts or credentials:
 *   1. "How resilient is the current provider pool, and what free providers
 *      should I onboard next?"  -> `buildPoolCoverageReport`
 *   2. "Given freshly curated model ids, how should I update the whitelist
 *      without silently dropping the models the user manually locked?"
 *      -> `diffCuratedWhitelist`
 *
 * Both exports are side-effect free and return only desensitized data
 * (ids / labels / tiers / console URLs — never API keys or prompt text).
 */
import type { HubState, ProviderConfig } from '../types';
import type { FreeProviderBlueprint } from '../freeProviderCatalog';
export type PoolResilienceLevel = 'fragile' | 'adequate' | 'strong';
export interface PoolCoverageCounts {
    /** Every provider present in providers.json. */
    totalConfigured: number;
    /** Providers the user has not disabled. */
    enabled: number;
    /** Enabled + healthy API providers that expose at least one free model (no CLI). */
    healthyFreeProviders: number;
    /** Enabled + healthy CLI/IDE providers. */
    healthyCliProviders: number;
    /** Enabled + healthy paid API providers whose cheapest model is inexpensive. */
    healthyCheapApiProviders: number;
    /** Enabled providers currently inside an active cooldown window. */
    coolingDown: number;
}
export interface RecommendedBlueprint {
    id: string;
    label: string;
    tierKind: FreeProviderBlueprint['tierKind'];
    noCardRequired: boolean;
    /** `authSpec.consoleUrl` when present, otherwise an empty string. */
    consoleUrl: string;
}
export interface PoolCoverageReport {
    counts: PoolCoverageCounts;
    resilienceLevel: PoolResilienceLevel;
    gaps: string[];
    recommendedBlueprints: RecommendedBlueprint[];
}
export interface BuildPoolCoverageReportInput {
    providers: readonly ProviderConfig[];
    state: HubState;
    blueprints: readonly FreeProviderBlueprint[];
    /** Optional clock override (ms since epoch) for deterministic cooldown evaluation. */
    now?: number;
}
/** Healthy free + CLI nodes below this count is `fragile`. */
export declare const FRAGILE_MAX_NODES = 2;
/** Healthy free + CLI nodes at or above this count is `strong`. */
export declare const STRONG_MIN_NODES = 4;
export declare const MAX_RECOMMENDED_BLUEPRINTS = 5;
/** Blended USD/1M (input + 3x output) at or below this counts as a "cheap" API. */
export declare const CHEAP_API_MAX_BLENDED_USD_PER_1M = 1;
export interface CuratedWhitelistDiff {
    /** Curated ids not yet whitelisted (and not currently failing). */
    toAdd: string[];
    /** Existing ids worth re-checking (probe failed or no longer curated); never removed. */
    toFlagSuspect: string[];
    /** Existing ids the user pinned manually; preserved verbatim. */
    keptManual: string[];
    /** Existing ids + additions + any pinned manual ids missing from `existing`. */
    nextWhitelist: string[];
}
export interface DiffCuratedWhitelistOptions {
    /** Model ids the user explicitly locked; never flagged or dropped. */
    pinnedManualIds?: readonly string[];
    /** Model ids whose probe failed; excluded from `toAdd` and flagged suspect. */
    failedIds?: readonly string[];
}
/**
 * Build a desensitized coverage report for the configured provider pool.
 *
 * Purely derived from `providers` + `state` + `blueprints`; no network, no I/O,
 * and no mutation of the inputs.
 */
export declare function buildPoolCoverageReport(input: BuildPoolCoverageReportInput): PoolCoverageReport;
/**
 * Incrementally reconcile a curated model list with the persisted whitelist.
 *
 * Guarantees:
 *   - Existing entries are never silently removed (the user's manual locks in
 *     particular survive verbatim); the diff is purely additive plus advisory
 *     flags.
 *   - Ids flagged `failedIds` are never added and are surfaced via
 *     `toFlagSuspect` instead.
 *   - Pinned manual ids are reported in `keptManual`, never flagged, and always
 *     present in `nextWhitelist`.
 */
export declare function diffCuratedWhitelist(existingWhitelist: readonly string[] | null | undefined, curatedIds: readonly string[] | null | undefined, options?: DiffCuratedWhitelistOptions): CuratedWhitelistDiff;
//# sourceMappingURL=poolAuditor.d.ts.map