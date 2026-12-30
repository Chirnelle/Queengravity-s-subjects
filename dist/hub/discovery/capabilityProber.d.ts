/**
 * Phase 4 / Track 4B — Liveness + Tool-Calling capability prober.
 *
 * Zero-dependency, side-effect-free-by-default module. It sends an ultra-light
 * single-turn probe (`max_tokens: 16` plus one minimal dummy `ping` tool) to an
 * OpenAI-compatible / Anthropic / Google chat endpoint and tags the model with:
 *
 *   - `reachable`      — the endpoint answered authoritatively for this model;
 *   - `supportsTools`  — the endpoint accepted the tool payload (2xx), or was
 *                        explicitly rejected as "tools unsupported" (400/422);
 *   - `supportsReasoning` — reasoning-capable by model-id or response evidence.
 *
 * The "tools unsupported" case is deliberately NOT an error for dispatch: such
 * models are marked `reachable: true, supportsTools: false` so they can still be
 * used for plain-text / read-only work while write-tool tasks are isolated away
 * from them.
 *
 * Node builtins + global `fetch` only (Node >= 22). `fetchImpl`, `now`,
 * `timeoutMs` and `signal` are all injectable for deterministic testing.
 */
export type ProbeApiFormat = 'openai' | 'anthropic' | 'google';
export type CapabilityProbeErrorKind = 'auth' | 'not_found' | 'rate_limit' | 'tools_unsupported' | 'timeout' | 'network' | 'http';
export interface ModelCapabilityProbeResult {
    modelId: string;
    reachable: boolean;
    supportsTools: boolean;
    supportsReasoning: boolean;
    latencyMs: number;
    statusCode?: number;
    errorKind?: CapabilityProbeErrorKind;
}
export interface CapabilityProbeInput {
    modelId: string;
    baseUrl: string;
    /** `openai` | `anthropic` | `google` | `auto` (default: auto-detect). */
    apiFormat?: string;
    apiKey?: string;
    /** Overrides the default `ping` prompt for the single dummy turn. */
    prompt?: string;
    /** Provider id hint used only to resolve `apiFormat: 'auto'`. */
    providerHint?: string;
    customHeaders?: Record<string, string>;
    /** Per-request timeout, default 8000 ms. */
    timeoutMs?: number;
    /** Test seam. Falls back to the global `fetch` when omitted. */
    fetchImpl?: typeof fetch;
    now?: () => number;
    signal?: AbortSignal;
}
export interface CapabilityProbeTarget {
    modelId: string;
    baseUrl?: string;
    apiFormat?: string;
    apiKey?: string;
    prompt?: string;
    providerHint?: string;
    customHeaders?: Record<string, string>;
}
export interface ProbeProviderModelsBatchInput {
    /** Model ids or per-model targets (each may override provider-level fields). */
    models: Array<string | CapabilityProbeTarget>;
    baseUrl?: string;
    apiFormat?: string;
    apiKey?: string;
    providerHint?: string;
    customHeaders?: Record<string, string>;
    timeoutMs?: number;
    /** Max in-flight probes, default 2 (keeps free-tier RPM safe). */
    concurrency?: number;
    /** Overall wall-clock budget, default 30000 ms. */
    totalBudgetMs?: number;
    fetchImpl?: typeof fetch;
    now?: () => number;
    signal?: AbortSignal;
}
export interface ProbeProviderModelsBatchResult {
    results: ModelCapabilityProbeResult[];
    healthyToolModels: ModelCapabilityProbeResult[];
    textOnlyModels: ModelCapabilityProbeResult[];
    failedModels: ModelCapabilityProbeResult[];
}
export declare const DEFAULT_PROBE_TIMEOUT_MS = 8000;
export declare const DEFAULT_PROBE_CONCURRENCY = 2;
export declare const DEFAULT_BATCH_TOTAL_BUDGET_MS = 30000;
export declare const DUMMY_TOOL_NAME = "ping";
/**
 * True when a 400/422 body blames the `tools` payload. Requires both a
 * tool-ish token and a rejection phrasing near it, so unrelated 400s (bad
 * temperature, unknown model, …) are not misclassified.
 */
export declare function isToolsUnsupportedError(text: string): boolean;
export declare function looksLikeReasoningModel(modelId: string): boolean;
export declare function probeModelCapabilities(input: CapabilityProbeInput): Promise<ModelCapabilityProbeResult>;
export declare function probeProviderModelsBatch(input: ProbeProviderModelsBatchInput): Promise<ProbeProviderModelsBatchResult>;
//# sourceMappingURL=capabilityProber.d.ts.map