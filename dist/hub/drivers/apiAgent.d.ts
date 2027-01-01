import type { ApiFormat, ProviderConfig, ProviderModelSpec, ThinkingLevel, ThinkingMapping } from '../types';
import { type LocalToolWebBridge } from './apiAgentTools';
import { type RateLimitInfo } from './apiCompat';
import { type ContextCompactionConfig, type ContextMessage, type SemanticSummarizer } from '../contextCompactor';
export type ApiAgentErrorCode = 'rate_limit' | 'quota_exhausted' | 'timeout' | 'context' | 'empty_content' | 'http' | 'network' | 'config' | 'aborted' | 'API_MAX_TURNS_NO_CHANGES' | 'TOOLS_UNSUPPORTED' | 'TOOL_LOOP';
export declare class ApiAgentError extends Error {
    readonly code: ApiAgentErrorCode;
    readonly status?: number;
    readonly retryAfterSec?: number;
    readonly cause?: unknown;
    constructor(code: ApiAgentErrorCode, message: string, options?: {
        status?: number;
        retryAfterSec?: number;
        cause?: unknown;
    });
}
/**
 * Apply a thinking level to a request body. Returns the (possibly new) model id
 * for `model_switch` mappings and mutates `body` for `field` mappings.
 *
 * For `api_format === 'google'`, `field` mappings are placed under
 * `generationConfig` (e.g. `thinkingConfig.thinkingBudget`) rather than at the
 * root of the body. For `api_format === 'openai'`, an `extra_body.` prefix is
 * stripped so the field lands at the root (OpenAI-compatible providers).
 */
export declare function applyThinkingLevel(mapping: ThinkingMapping | undefined, level: ThinkingLevel, body: Record<string, unknown>, modelId: string, apiFormat?: ApiFormat): string;
export interface PackContextOptions {
    cwd?: string;
    maxBytes?: number;
}
/**
 * Read and concatenate context files, bound to `cwd` (or process.cwd()), with a
 * byte cap. Rejects secret-like names (including parent directories such as
 * `secrets/`, `credentials/`, `.ssh/`, `.aws/`), binary files, and paths
 * escaping the root.
 */
export declare function packContextFiles(files: string[] | undefined, options?: PackContextOptions): string;
export interface ApiAgentUsage {
    input: number;
    output: number;
    cached?: number;
    reasoning?: number;
}
export interface ApiAgentResult {
    text: string;
    /** Optional reasoning text when the provider response exposes it. */
    thinking?: string;
    model: string;
    usage?: ApiAgentUsage;
    rateLimit?: Record<string, string>;
    /** Track C: parsed rate-limit snapshot (limit/remaining/resetAt/retryAfterSec). */
    rateLimitInfo?: RateLimitInfo;
    /** Contract UI v3.6 §1 — compaction observability. */
    compactionCount?: number;
    savedTokensEst?: number;
    compactionPhase?: 'none' | 'A' | 'B';
    messages?: ContextMessage[];
    /** REQ-030: Workspace files modified via bounded local tool-calling loop. */
    modifiedFiles?: string[];
    /** True when the model still wanted to call tools after the final allowed turn. */
    maxTurnsReached?: boolean;
    /** True when the provider rejected tool-calling and the run fell back to plain text. */
    unsupportedTools?: boolean;
    /** Total number of local tool calls actually executed during the run. */
    executedToolCallsCount?: number;
    /** Turn-0 initial input tokens (for expansion_ratio calculation). */
    initialInputTokens?: number;
    /** Maximum single-turn input context tokens observed across the tool loop. */
    peakContextTokens?: number;
    /** Actual number of LLM turns executed. */
    turnsUsed?: number;
    /** Count of failed tool executions (ok === false). */
    toolErrorCount?: number;
    /** Count of malformed tool JSON argument / schema failures. */
    toolSchemaErrorCount?: number;
    /** Count of search/list tool calls returning empty results. */
    emptySearchCount?: number;
    /** Count of consecutive identical tool+args invocations detected. */
    repeatedCallCount?: number;
    /** Count of tool outputs dynamically truncated by context budget guard. */
    toolTruncationCount?: number;
}
export interface RunApiAgentOptions {
    provider: ProviderConfig;
    model: ProviderModelSpec;
    apiKey: string;
    prompt: string;
    context?: string;
    /** Multi-turn message history (triggers folding, compaction & directive injection). */
    messages?: ContextMessage[];
    compaction?: Partial<ContextCompactionConfig>;
    summarize?: SemanticSummarizer;
    injectReturnDirective?: boolean;
    thinkingLevel?: ThinkingLevel;
    /** REQ-009: Optional Google structured JSON output schema (api_format === 'google'). */
    responseJsonSchema?: Record<string, unknown>;
    /** REQ-009: Optional Google explicit cachedContents resource name (opt-in). */
    cachedContentName?: string;
    /** REQ-030: Enable bounded local file/command tool-calling loop inside `cwd`. */
    enableLocalTools?: boolean;
    cwd?: string;
    permissionMode?: string;
    maxTurns?: number;
    /** Dynamic per-tool output char ceiling from ContextBudgetGuard. */
    maxToolOutputChars?: number;
    signal?: AbortSignal;
    timeoutMs?: number;
    fetch?: typeof fetch;
    /** REQ-010: Restrict local tools to read-only (list_dir/read_file); hides write & shell tools. */
    readOnly?: boolean;
    /** REQ-010: Optional relative write domain inside cwd. */
    writeDomain?: string;
    /** REQ-010: Optional relative write allowlist inside cwd. */
    allowedWritePaths?: string[];
    /** REQ-010: Optional custom denylist hook for local tool paths. */
    denyPath?: (rel: string, abs: string, op: 'read' | 'write') => boolean;
    /** REQ-059: Optional Swarm board bridge for interconnected Swarm workers. */
    swarm?: import('./apiAgentTools').LocalToolSwarmBridge;
    /** L1 web bridge; presence forces read-only isolation and exposes web_search/web_fetch. */
    web?: LocalToolWebBridge;
    /** Optional liveness callback invoked at the start of each turn, after each response body and after each tool call. */
    onProgress?: () => void;
    /** Track C: parsed rate-limit headers, forwarded to the outer adaptive pacing module. */
    onRateLimitHeaders?: (info: RateLimitInfo) => void;
    /** Track C: inject prompt-cache_control breakpoints (default true; set false to disable). */
    promptCacheEnabled?: boolean;
}
/**
 * Parse tool calls that a model emitted as plain text instead of structured
 * `tool_calls`. Supports DeepSeek DSML invoke blocks and `<tool_call>{...}</tool_call>`
 * JSON payloads. Returns OpenAI-shaped tool calls plus the text with those
 * blocks removed.
 */
export declare function parseFallbackTextToolCalls(text: string): {
    toolCalls: Array<Record<string, unknown>>;
    strippedText: string;
};
/**
 * Tolerant JSON parser for tool-call arguments. Accepts already-parsed objects,
 * empty/undefined input, strict JSON and JSON with trailing commas.
 */
export declare function parseToolArgumentsJson(raw: unknown): {
    ok: true;
    args: Record<string, unknown>;
} | {
    ok: false;
    error: string;
};
/** Run a single API-agent completion. Never includes the API key in errors. */
export declare function runApiAgentTask(options: RunApiAgentOptions): Promise<ApiAgentResult>;
//# sourceMappingURL=apiAgent.d.ts.map