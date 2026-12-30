/**
 * Cross-provider API compatibility helpers (Track C / Phase 1).
 *
 * Pure, zero-dependency functions that absorb the most common multi-provider
 * API failures inside the driver instead of bubbling them up as task errors:
 *   - <think> / <antThinking> / <internal_thought> tag pollution;
 *   - HTTP 200 responses that carry neither text nor tool calls;
 *   - OpenAI-compatible role / tool_call_id / tool_calls shape rejections;
 *   - strict JSON-schema endpoints (Google) rejecting $defs / additionalProperties;
 *   - prompt-cache breakpoints for Anthropic-style and cache-capable endpoints;
 *   - rate-limit header snapshots for the outer adaptive pacing module.
 *
 * Everything here is deterministic and side-effect free (no I/O, no globals),
 * so it can be unit tested in isolation.
 */
export interface ThinkTagExtractionResult {
    /** Body text with think blocks removed — safe for return + tool parsing. */
    text: string;
    /** Merged reasoning text extracted from the stripped blocks. */
    thinking: string;
}
/**
 * Strip model-emitted reasoning wrappers from assistant text and surface their
 * payload as `thinking`.
 *
 * Only the three known reasoning tags are touched, so structured markers such
 * as `<subagent_report>` and `<tool_call>` blocks used by fallback parsing are
 * preserved verbatim. An unterminated opening tag (truncated stream) is treated
 * as reasoning as well. Text with no tags is returned untouched.
 */
export declare function extractAndStripThinkTags(text: string, existingThinking?: string): ThinkTagExtractionResult;
/** True when an HTTP 200 body carries neither assistant text nor tool calls. */
export declare function isEmptyAssistantTurn(content: unknown, toolCalls?: unknown): boolean;
/**
 * Normalize a conversation for OpenAI-compatible endpoints.
 *
 * - `developer` → `system`;
 * - consecutive leading `system` messages are merged;
 * - on endpoints that reject mid-conversation `system`, later system messages
 *   are folded into the adjacent user message (or converted to `user`);
 * - every `tool_calls` entry gets `type: 'function'` and a stringified
 *   `arguments` payload;
 * - Mistral-style endpoints get stable 9-char alphanumeric `tool_call_id`s, with
 *   the following `role: 'tool'` messages re-matched;
 * - orphan / duplicate `tool` messages (no owning assistant tool call) are
 *   dropped so the request cannot 400.
 */
export declare function normalizeOpenAIMessagesForProvider(messages: ReadonlyArray<Record<string, unknown>> | undefined, providerHint?: string): Array<Record<string, unknown>>;
/**
 * Recursively strip keywords that strict endpoints reject (`$defs`,
 * `additionalProperties`, `$ref`, …). Non-strict formats receive the schema
 * untouched.
 */
export declare function coerceToolSchemaForFormat<T = unknown>(schema: T, apiFormat?: string | null): T;
export type PromptCacheMode = 'auto' | 'always' | 'never';
export interface PromptCacheControlOptions {
    /** Master switch; enabled by default (opt out with `false`). */
    enabled?: boolean;
    /** Max cache breakpoints injected per request (default 4). */
    maxBreakpoints?: number;
    /**
     * - `auto` (default): inject only on a deterministic route;
     * - `always`: inject even when the router may switch provider mid-run;
     * - `never`: leave the payload untouched.
     */
    mode?: PromptCacheMode;
    /**
     * Whether this run is pinned to the current provider/model. In `auto` mode a
     * `false` value skips injection: a breakpoint written on one vendor is wasted when the
     * next turn lands on another one. Defaults to `true`.
     */
    deterministicRoute?: boolean;
}
/**
 * Inject `cache_control: { type: 'ephemeral' }` breakpoints so multi-turn runs
 * reuse the provider-side prompt cache.
 *
 * - Anthropic wire format: marks the system prompt, the last tool definition and
 *   — for multi-turn histories — one rolling history breakpoint;
 * - OpenAI-compatible cache-capable endpoints (OpenRouter-Claude, DeepSeek,
 *   Qwen/DashScope, …): marks the system message (or the first stable message)
 *   as a cached text block, plus the same rolling history breakpoint;
 * - Google (cachedContent) / Ollama and unknown providers are left untouched.
 *
 * The rolling breakpoint sits on the last content block of the second-to-last
 * non-system message (the previous turn's tool result or user turn), and every
 * older message breakpoint is cleared, so the total never exceeds
 * `maxBreakpoints` and the result is idempotent — it can be re-applied
 * before every turn of a tool loop.
 */
export declare function injectPromptCacheControl(payload: Record<string, unknown>, apiFormat?: string | null, providerId?: string | null, options?: PromptCacheControlOptions): Record<string, unknown>;
/** True for 413 and for 400/422 bodies that report an over-long context. */
export declare function isContextOverflowError(status: number, detail?: string | null): boolean;
export interface ContextOverflowShrinkOptions {
    /** Max characters kept per truncated tool output (default 320). */
    outputMaxChars?: number;
    /** How many most-recent tool outputs stay intact (default 1). */
    keepRecentOutputs?: number;
    /** Max characters for truncated plain messages when no tool output exists (default 1200). */
    messageMaxChars?: number;
}
export interface ContextOverflowShrinkResult {
    payload: Record<string, unknown>;
    changed: boolean;
    truncatedOutputs: number;
}
/**
 * Truncate the oldest tool outputs (keeping the most recent one intact) so an
 * over-long request can be retried on the same node. Returns a deep-cloned
 * payload; `changed: false` means nothing could be shrunk.
 */
export declare function shrinkPayloadForContextOverflow(payload: Record<string, unknown>, apiFormat?: string | null, options?: ContextOverflowShrinkOptions): ContextOverflowShrinkResult;
export interface RateLimitInfo {
    limit?: number;
    remaining?: number;
    /** Absolute epoch-ms reset deadline (or the retry-after deadline for 429s). */
    resetAt?: number;
    retryAfterSec?: number;
}
/**
 * Parse `x-ratelimit-*` / `anthropic-ratelimit-*` / `retry-after` headers into a
 * numeric snapshot for the outer adaptive pacing module. Accepts relative
 * seconds, epoch seconds and epoch milliseconds for reset values.
 */
export declare function parseRateLimitInfo(rawHeaders: Record<string, string> | undefined | null, now?: number): RateLimitInfo | undefined;
//# sourceMappingURL=apiCompat.d.ts.map