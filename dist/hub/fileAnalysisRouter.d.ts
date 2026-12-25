/**
 * R47 — read-only file analysis fan-out router for external free/cheap workers.
 *
 * Hard guarantees:
 * - Only allowlisted free/cheap providers can be selected; native / high-cost /
 *   unknown providers are rejected before every dispatch.
 * - Every dispatch is pinned to a single allowlisted provider with internal
 *   failover disabled; callers cannot supply provider/model/cwd/files fields.
 * - Worker output is treated as untrusted; strict JSON is required by default.
 */
export type FileAnalysisTier = 'free' | 'cheap';
export interface FileAnalysisProviderSpec {
    id: string;
    tier: FileAnalysisTier;
    priority: number;
    quotaDriver?: string;
}
export declare const ALLOWED_FILE_ANALYSIS_PROVIDERS: readonly FileAnalysisProviderSpec[];
export declare const HARD_EXCLUDED_PROVIDER_IDS: readonly string[];
export declare class FileAnalysisRoutingError extends Error {
    code: string;
    status?: number;
    constructor(code: string, message?: string, status?: number);
}
/** Normalize and reject any non-allowlisted / native / high-cost provider id. */
export declare function enforceNoNativeGuard(providerId: string): string;
export interface SelectCheapAnalysisWorkersOptions {
    store?: {
        getVisibleProviders?: () => Array<{
            id?: string;
            configured?: boolean;
            driver?: string;
        }>;
    } | unknown;
    preferredTiers?: FileAnalysisTier[];
    limit?: number;
}
/**
 * Select allowlisted free/cheap analysis workers in priority order.
 * When the store exposes a non-empty visible provider list, only providers
 * present there with `configured === true` are eligible.
 */
export declare function selectCheapAnalysisWorkers(options?: SelectCheapAnalysisWorkersOptions): string[];
export interface FileAnalysisChunkInput {
    chunk_id: string;
    prompt: string;
    timeout_ms?: number;
    require_json?: boolean;
    max_output_chars?: number;
}
export interface FileAnalysisRequest {
    analysis_id: string;
    chunks: FileAnalysisChunkInput[];
    max_parallel?: number;
    timeout_ms?: number;
    preferred_tiers?: FileAnalysisTier[];
    routing_session_id?: string;
}
export interface FileAnalysisChunkResult {
    chunk_id: string;
    ok: boolean;
    provider_id?: string;
    model?: string;
    text?: string;
    tokens?: {
        input?: number;
        output?: number;
    };
    spent?: 'free' | 'cheap';
    billing_domain?: 'external_free' | 'external_cheap';
    duration_ms?: number;
    attempts: number;
    error_code?: string;
    error_message?: string;
}
export interface FileAnalysisResponse {
    ok: boolean;
    schema_version: 1;
    analysis_id: string;
    status: 'completed' | 'partial' | 'offload_pool_unavailable';
    error_code?: string;
    results: FileAnalysisChunkResult[];
    provider_calls: number;
}
export interface FileAnalysisFanoutDeps {
    store?: unknown;
    tasks: {
        runOffload: (req: Record<string, unknown>) => Promise<Record<string, unknown>>;
    };
    clock?: () => number;
    env?: NodeJS.ProcessEnv;
}
/** Parse a worker response into a strict JSON object, tolerating ```json fences. */
export declare function parseWorkerJsonForAnalysis(text: string): Record<string, unknown> | null;
export declare function fanOutAndReduce(request: FileAnalysisRequest, deps: FileAnalysisFanoutDeps): Promise<FileAnalysisResponse>;
//# sourceMappingURL=fileAnalysisRouter.d.ts.map