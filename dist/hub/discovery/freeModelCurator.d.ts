/**
 * Track 4C (Agent 3) — dynamic free-model sync & smart whitelist curator.
 *
 * A pure, dependency-free curator that turns a raw provider model list into a
 * safe, ranked subagent whitelist:
 *   - hard-drops non-text / non-tool models (TTS, image, embeddings, guards, ...);
 *   - enforces free-only pools (`openrouter_free` / `*_free` / `freeOnly`) by
 *     keeping only models proven free (`is_free`, `:free` suffix, or zero price);
 *   - drops models below `minContextWindow` or with `reachable === false`
 *     (unknown context windows pass through but are down-weighted);
 *   - demotes `supportsTools === false` models to read-only candidates so they
 *     never enter the default write-task whitelist;
 *   - ranks the survivors by code/reasoning family strength, context window and
 *     probe latency, capping the recommendation list at `maxRecommended`.
 *
 * Constraints: Node/TS only, no I/O, no new dependencies, deterministic output.
 */
/** Models with a known context window below this are dropped (default 16k). */
export declare const DEFAULT_MIN_CONTEXT_WINDOW = 16384;
/** Maximum number of models returned in `recommended` by default. */
export declare const DEFAULT_MAX_RECOMMENDED = 8;
/** Scoring weights for the quality/latency ranking (exported for transparency). */
export declare const CURATOR_WEIGHTS: {
    readonly codeFamily: 30;
    readonly reasoningFamily: 25;
    readonly freeBonus: 3;
    readonly unknownContextPenalty: -12;
};
export declare const EXCLUSION_REASON: {
    readonly invalidId: "invalid_model_id";
    readonly nonText: "non_text_or_non_tool_model";
    readonly notFree: "not_free_in_free_pool";
    readonly unreachable: "probe_unreachable";
    readonly contextTooSmall: "context_window_below_min";
};
export type CuratorExclusionReason = (typeof EXCLUSION_REASON)[keyof typeof EXCLUSION_REASON];
/** A model candidate as discovered from a provider (extra fields are ignored). */
export interface CurateModelSpec {
    id: string;
    /** Snake_case (ProviderModelSpec) or camelCase (catalog) context window. */
    context_window?: number;
    contextWindow?: number;
    is_free?: boolean;
    isFree?: boolean;
    /** Canonical USD/1M pricing fields, snake_case or short aliases. */
    price_per_1m_in?: number;
    price_per_1m_out?: number;
    price_in?: number;
    price_out?: number;
    supportsTools?: boolean;
    [key: string]: unknown;
}
/** A lightweight capability probe result (compatible with Track 4B output). */
export interface ModelProbeResult {
    modelId?: string;
    id?: string;
    reachable?: boolean;
    supportsTools?: boolean;
    latencyMs?: number;
    [key: string]: unknown;
}
export interface CurateSubagentModelsInput {
    providerId: string;
    models?: CurateModelSpec[];
    /** Force free-only filtering even when the provider is not a known free pool. */
    freeOnly?: boolean;
    /** Optional probe results used to drop unreachable models and score latency. */
    probeResults?: ModelProbeResult[];
    /** Cap on the `recommended` list (default 8). */
    maxRecommended?: number;
    /** Minimum acceptable known context window (default 16384). */
    minContextWindow?: number;
}
export interface CuratedModelEntry {
    id: string;
    providerId: string;
    isFree: boolean;
    supportsTools: boolean;
    /** True when the model must not be used for write tasks (no tool calling). */
    readOnlyOnly: boolean;
    /** Known context window, or `null` when unknown (down-weighted). */
    contextWindow: number | null;
    /** Probe latency in ms when available, else `null`. */
    latencyMs: number | null;
    score: number;
    /** Human-readable scoring signals (e.g. `code_family`, `latency_fast`). */
    reasons: string[];
}
export interface ExcludedModel {
    id: string;
    reason: CuratorExclusionReason;
}
export interface CuratedModelSet {
    /** Best write-capable models, ranked and capped at `maxRecommended`. */
    recommended: CuratedModelEntry[];
    /** Tool-less models that may only serve read-only / plain-text tasks. */
    readOnlyCandidates: CuratedModelEntry[];
    /** Every dropped model with a deterministic reason code. */
    excluded: ExcludedModel[];
}
/** True when `providerId` looks like a free pool (`openrouter_free`, `groq_free`, `free`). */
export declare function isFreePoolProvider(providerId: string): boolean;
/** Score a passing model: code/reasoning family + context window + probe latency. */
export declare function scoreCuratedModel(input: {
    id: string;
    isFree: boolean;
    contextWindow: number | null;
    latencyMs: number | null;
}): {
    score: number;
    reasons: string[];
};
/**
 * Filter + rank a provider's models into a safe subagent whitelist.
 *
 * Never throws: malformed input yields empty result sets. Output ordering is
 * deterministic (score desc, then id asc) so callers can diff/audit safely.
 */
export declare function curateSubagentModels(input: CurateSubagentModelsInput): CuratedModelSet;
//# sourceMappingURL=freeModelCurator.d.ts.map