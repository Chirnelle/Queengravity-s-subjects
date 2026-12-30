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

// ───────────────────────────── Think tags ─────────────────────────────

export interface ThinkTagExtractionResult {
  /** Body text with think blocks removed — safe for return + tool parsing. */
  text: string;
  /** Merged reasoning text extracted from the stripped blocks. */
  thinking: string;
}

const THINK_PAIR_RE = /<(think|antThinking|internal_thought)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
const THINK_UNCLOSED_RE = /<(?:think|antThinking|internal_thought)\b[^>]*>([\s\S]*)$/i;

/**
 * Strip model-emitted reasoning wrappers from assistant text and surface their
 * payload as `thinking`.
 *
 * Only the three known reasoning tags are touched, so structured markers such
 * as `<subagent_report>` and `<tool_call>` blocks used by fallback parsing are
 * preserved verbatim. An unterminated opening tag (truncated stream) is treated
 * as reasoning as well. Text with no tags is returned untouched.
 */
export function extractAndStripThinkTags(text: string, existingThinking?: string): ThinkTagExtractionResult {
  const original = typeof text === 'string' ? text : '';
  const prior = typeof existingThinking === 'string' ? existingThinking.trim() : '';
  const extracted: string[] = [];

  let stripped = false;
  let body = original.replace(THINK_PAIR_RE, (_match: string, _tag: string, inner: string) => {
    stripped = true;
    const piece = String(inner ?? '').trim();
    if (piece) extracted.push(piece);
    return '';
  });

  const unclosed = THINK_UNCLOSED_RE.exec(body);
  if (unclosed) {
    stripped = true;
    const piece = String(unclosed[1] ?? '').trim();
    if (piece) extracted.push(piece);
    body = body.slice(0, unclosed.index);
  }

  const parts = [prior, ...extracted].filter((piece) => piece.length > 0);
  const thinking = parts.join('\n\n');
  if (!stripped) return { text: original, thinking };
  return { text: body.replace(/\n{3,}/g, '\n\n').trim(), thinking };
}

// ───────────────────────────── Empty responses ─────────────────────────────

/** True when an HTTP 200 body carries neither assistant text nor tool calls. */
export function isEmptyAssistantTurn(content: unknown, toolCalls?: unknown): boolean {
  if (typeof content === 'string' && content.trim().length > 0) return false;
  if (content !== undefined && content !== null && typeof content !== 'string') {
    // Non-string content (e.g. pre-flattened blocks) is empty only when it
    // resolves to no text at all.
    if (contentToText(content).trim().length > 0) return false;
  }
  const calls = Array.isArray(toolCalls) ? toolCalls : [];
  return calls.length === 0;
}

// ───────────────────────────── OpenAI message normalization ─────────────────────────────

/** Providers whose compatible endpoints reject `system` after the first turn. */
const STRICT_SYSTEM_HINT_RE = /mistral|qwen|dashscope|glm|zhipu|moonshot|kimi|yi-|baichuan|ollama/i;
/** Providers that require 9-char alphanumeric tool_call ids. */
const MISTRAL_HINT_RE = /mistral/i;

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const block = part as Record<string, unknown>;
          if (typeof block.text === 'string') return block.text;
          if (typeof block.content === 'string') return block.content;
        }
        return '';
      })
      .filter((piece) => piece.length > 0)
      .join('\n');
  }
  if (content === undefined || content === null) return '';
  if (typeof content === 'object') return JSON.stringify(content);
  return String(content);
}

/** Deterministic 9-char [0-9a-z] id so repeated normalization stays stable. */
function stableToolCallId(rawId: string, index: number): string {
  const seed = rawId || `call_${index}`;
  let hash = 0x811c9dc5;
  for (let cursor = 0; cursor < seed.length; cursor += 1) {
    hash ^= seed.charCodeAt(cursor);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  const base = hash.toString(36).padStart(7, '0').slice(-7);
  const suffix = (index % 1296).toString(36).padStart(2, '0');
  return `${base}${suffix}`;
}

const MISTRAL_TOOL_ID_RE = /^[A-Za-z0-9]{9}$/;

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
export function normalizeOpenAIMessagesForProvider(
  messages: ReadonlyArray<Record<string, unknown>> | undefined,
  providerHint?: string,
): Array<Record<string, unknown>> {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const hint = typeof providerHint === 'string' ? providerHint.toLowerCase() : '';
  const strictSystem = STRICT_SYSTEM_HINT_RE.test(hint);
  const mistralIds = MISTRAL_HINT_RE.test(hint);

  let sequence = 0;
  const cloned: Array<Record<string, unknown>> = messages.map((message) => {
    const source = (message && typeof message === 'object' ? message : {}) as Record<string, unknown>;
    const role = String(source.role ?? 'user').toLowerCase();
    const next: Record<string, unknown> = { ...source, role: role === 'developer' ? 'system' : role };
    if (Array.isArray(source.tool_calls)) {
      next.tool_calls = (source.tool_calls as Array<Record<string, unknown>>).map((call) => {
        const record = (call && typeof call === 'object' ? call : {}) as Record<string, unknown>;
        const fn = (record.function && typeof record.function === 'object' ? record.function : {}) as Record<
          string,
          unknown
        >;
        const id = typeof record.id === 'string' && record.id ? record.id : `call_${sequence}`;
        sequence += 1;
        const args = fn.arguments;
        return {
          ...record,
          id,
          type: 'function',
          function: {
            ...fn,
            name: typeof fn.name === 'string' ? fn.name : '',
            arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
          },
        };
      });
    } else if (source.tool_calls !== undefined) {
      delete next.tool_calls;
    }
    return next;
  });

  if (mistralIds) {
    const idMap = new Map<string, string>();
    for (const message of cloned) {
      if (!Array.isArray(message.tool_calls)) continue;
      for (const call of message.tool_calls as Array<Record<string, unknown>>) {
        const original = String(call.id ?? '');
        if (!original || MISTRAL_TOOL_ID_RE.test(original) || idMap.has(original)) continue;
        idMap.set(original, stableToolCallId(original, idMap.size));
      }
    }
    if (idMap.size > 0) {
      for (const message of cloned) {
        if (Array.isArray(message.tool_calls)) {
          for (const call of message.tool_calls as Array<Record<string, unknown>>) {
            const mapped = idMap.get(String(call.id ?? ''));
            if (mapped) call.id = mapped;
          }
        }
        if (String(message.role) === 'tool') {
          const mapped = idMap.get(String(message.tool_call_id ?? ''));
          if (mapped) message.tool_call_id = mapped;
        }
      }
    }
  }

  // Merge consecutive leading system messages into a single block.
  const merged: Array<Record<string, unknown>> = [];
  let leadingSystem: Record<string, unknown> | null = null;
  let conversationStarted = false;
  for (const message of cloned) {
    if (String(message.role) !== 'system') {
      conversationStarted = true;
      merged.push(message);
      continue;
    }
    const text = contentToText(message.content);
    if (!text.trim()) continue;
    if (!conversationStarted) {
      if (leadingSystem) {
        leadingSystem.content = `${contentToText(leadingSystem.content)}\n\n${text}`;
      } else {
        leadingSystem = { ...message, content: text };
      }
      continue;
    }
    merged.push(message);
  }
  if (leadingSystem) merged.unshift(leadingSystem);

  // Strict endpoints: no system messages after the first conversational turn.
  if (strictSystem) {
    for (let index = merged.length - 1; index > 0; index -= 1) {
      const message = merged[index];
      if (String(message.role) !== 'system') continue;
      const text = contentToText(message.content).trim();
      merged.splice(index, 1);
      if (!text) continue;
      const next = merged[index];
      if (next && String(next.role) === 'user') {
        next.content = `${text}\n\n${contentToText(next.content)}`;
        continue;
      }
      const previous = merged[index - 1];
      if (previous && String(previous.role) === 'user') {
        previous.content = `${contentToText(previous.content)}\n\n${text}`;
        continue;
      }
      merged.splice(index, 0, { role: 'user', content: text });
    }
  }

  const knownCallIds = new Set<string>();
  for (const message of merged) {
    if (!Array.isArray(message.tool_calls)) continue;
    for (const call of message.tool_calls as Array<Record<string, unknown>>) {
      const id = typeof call.id === 'string' ? call.id : '';
      if (id) knownCallIds.add(id);
    }
  }
  const seenToolResults = new Set<string>();
  const result = merged.filter((message) => {
    if (String(message.role) !== 'tool') return true;
    const id = typeof message.tool_call_id === 'string' ? message.tool_call_id : '';
    if (!id || !knownCallIds.has(id) || seenToolResults.has(id)) return false;
    seenToolResults.add(id);
    return true;
  });
  for (const message of result) {
    if (String(message.role) === 'tool' && typeof message.content !== 'string') {
      message.content = contentToText(message.content);
    }
  }
  return result;
}

// ───────────────────────────── JSON schema coercion ─────────────────────────────

/** Keywords rejected by strict tool-schema endpoints such as Google Gemini. */
const STRICT_SCHEMA_DROP_KEYS = new Set([
  '$defs',
  'definitions',
  '$schema',
  '$id',
  '$comment',
  '$ref',
  'additionalProperties',
  'patternProperties',
  'unevaluatedProperties',
  'propertyNames',
  'dependencies',
  'dependentSchemas',
  'if',
  'then',
  'else',
  'not',
  'examples',
  'default',
  'deprecated',
  'readOnly',
  'writeOnly',
]);

const STRICT_SCHEMA_FORMATS = new Set(['google']);

function coerceSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map((item) => coerceSchemaNode(item));
  if (!node || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (STRICT_SCHEMA_DROP_KEYS.has(key)) continue;
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const properties: Record<string, unknown> = {};
      for (const [name, schema] of Object.entries(value as Record<string, unknown>)) {
        properties[name] = coerceSchemaNode(schema);
      }
      out.properties = properties;
      continue;
    }
    out[key] = coerceSchemaNode(value);
  }
  if (out.type === undefined && out.properties !== undefined) out.type = 'object';
  return out;
}

/**
 * Recursively strip keywords that strict endpoints reject (`$defs`,
 * `additionalProperties`, `$ref`, …). Non-strict formats receive the schema
 * untouched.
 */
export function coerceToolSchemaForFormat<T = unknown>(schema: T, apiFormat?: string | null): T {
  const format = typeof apiFormat === 'string' ? apiFormat.toLowerCase() : '';
  if (!STRICT_SCHEMA_FORMATS.has(format) || schema === undefined || schema === null) return schema;
  return coerceSchemaNode(schema) as T;
}

// ───────────────────────────── Prompt caching ─────────────────────────────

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

const CACHE_CONTROL_BLOCK = { type: 'ephemeral' } as const;
/** OpenAI-compatible endpoints that understand Anthropic-style cache_control. */
const CACHE_CAPABLE_OPENAI_HINT_RE = /anthropic|claude|deepseek|qwen|dashscope|openrouter|moonshot|kimi/i;
/** History length from which a rolling history breakpoint starts paying off. */
const ROLLING_HISTORY_MIN_MESSAGES = 4;
const DEFAULT_MAX_BREAKPOINTS = 4;

function cloneBlocks(blocks: unknown[]): unknown[] {
  return blocks.map((block) =>
    block && typeof block === 'object' ? { ...(block as Record<string, unknown>) } : block,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function resolveCacheMode(options: PromptCacheControlOptions): PromptCacheMode {
  if (options.mode === 'always' || options.mode === 'never') return options.mode;
  if (options.enabled === false) return 'never';
  return 'auto';
}

/**
 * Index of the second-to-last non-system message — the previous turn's tool
 * result or user turn, i.e. the newest block that will not be rewritten by the
 * current turn. Returns -1 when the history has fewer than two such messages.
 */
function rollingBreakpointIndex(messages: ReadonlyArray<unknown>): number {
  const indexes: number[] = [];
  messages.forEach((message, index) => {
    if (!isRecord(message)) return;
    if (String(message.role ?? '').toLowerCase() === 'system') return;
    indexes.push(index);
  });
  return indexes.length >= 2 ? indexes[indexes.length - 2] : -1;
}

function messageHasBreakpoint(message: Record<string, unknown>): boolean {
  if (message.cache_control) return true;
  const content = message.content;
  if (!Array.isArray(content) || content.length === 0) return false;
  const last = content[content.length - 1];
  return isRecord(last) && !!last.cache_control;
}

/** Copy of `message` with every cache_control removed (returned as-is when already clean). */
function stripMessageBreakpoints(message: Record<string, unknown>): Record<string, unknown> {
  const dirtyBlocks = Array.isArray(message.content)
    ? (message.content as unknown[]).some((block) => isRecord(block) && !!block.cache_control)
    : false;
  if (!message.cache_control && !dirtyBlocks) return message;
  const next: Record<string, unknown> = { ...message };
  delete next.cache_control;
  if (dirtyBlocks) {
    next.content = (message.content as unknown[]).map((block) => {
      if (!isRecord(block) || !block.cache_control) return block;
      const copy = { ...block };
      delete copy.cache_control;
      return copy;
    });
  }
  return next;
}

/** Put one ephemeral breakpoint on the last content block; false when nothing is markable. */
function markLastContentBlock(message: Record<string, unknown>): boolean {
  const content = message.content;
  if (typeof content === 'string') {
    if (!content.trim()) return false;
    message.content = [{ type: 'text', text: content, cache_control: { ...CACHE_CONTROL_BLOCK } }];
    return true;
  }
  if (!Array.isArray(content) || content.length === 0) return false;
  const blocks = cloneBlocks(content);
  const last = blocks[blocks.length - 1];
  if (!isRecord(last)) return false;
  last.cache_control = { ...CACHE_CONTROL_BLOCK };
  message.content = blocks;
  return true;
}

/**
 * Rolling multi-turn breakpoint: keep exactly one history breakpoint on the
 * second-to-last non-system message and drop every older one, so each turn
 * reuses the longest stable prefix instead of piling breakpoints up until the
 * provider cap is exhausted.
 */
function applyRollingHistoryBreakpoint(
  messages: Array<Record<string, unknown>>,
  remaining: number,
): { messages: Array<Record<string, unknown>>; added: number } {
  const target = rollingBreakpointIndex(messages);
  if (target < 0) return { messages, added: 0 };
  for (let index = 0; index < messages.length; index += 1) {
    if (index === target) continue;
    const stripped = stripMessageBreakpoints(messages[index]);
    if (stripped !== messages[index]) messages[index] = stripped;
  }
  const targetMessage = messages[target];
  if (remaining <= 0 || !targetMessage || messageHasBreakpoint(targetMessage)) {
    return { messages, added: 0 };
  }
  const marked = { ...targetMessage };
  if (!markLastContentBlock(marked)) return { messages, added: 0 };
  messages[target] = marked;
  return { messages, added: 1 };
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
export function injectPromptCacheControl(
  payload: Record<string, unknown>,
  apiFormat?: string | null,
  providerId?: string | null,
  options: PromptCacheControlOptions = {},
): Record<string, unknown> {
  if (!payload || typeof payload !== 'object') return payload;
  const mode = resolveCacheMode(options);
  if (mode === 'never') return payload;
  if (mode === 'auto' && options.deterministicRoute === false) return payload;
  const format = typeof apiFormat === 'string' ? apiFormat.toLowerCase() : '';
  const hint = typeof providerId === 'string' ? providerId.toLowerCase() : '';
  const isAnthropic = format === 'anthropic';
  const isOpenAiLike = !isAnthropic && format !== 'google' && format !== 'ollama';
  if (!isAnthropic && !(isOpenAiLike && CACHE_CAPABLE_OPENAI_HINT_RE.test(hint))) return payload;

  const maxBreakpoints =
    typeof options.maxBreakpoints === 'number' && Number.isFinite(options.maxBreakpoints) && options.maxBreakpoints > 0
      ? Math.floor(options.maxBreakpoints)
      : DEFAULT_MAX_BREAKPOINTS;
  let used = 0;
  const next: Record<string, unknown> = { ...payload };

  if (isAnthropic) {
    const system = next.system;
    if (typeof system === 'string' && system.trim().length > 0) {
      next.system = [{ type: 'text', text: system, cache_control: { ...CACHE_CONTROL_BLOCK } }];
      used += 1;
    } else if (Array.isArray(system)) {
      const blocks = cloneBlocks(system);
      for (let index = blocks.length - 1; index >= 0; index -= 1) {
        const block = blocks[index];
        if (!block || typeof block !== 'object') continue;
        const record = block as Record<string, unknown>;
        if (record.cache_control) break;
        if (used >= maxBreakpoints) break;
        record.cache_control = { ...CACHE_CONTROL_BLOCK };
        used += 1;
        break;
      }
      next.system = blocks;
    }

    if (Array.isArray(next.tools) && next.tools.length > 0 && used < maxBreakpoints) {
      const tools = cloneBlocks(next.tools);
      for (let index = tools.length - 1; index >= 0; index -= 1) {
        const tool = tools[index];
        if (!tool || typeof tool !== 'object') continue;
        const record = tool as Record<string, unknown>;
        if (record.cache_control) break;
        record.cache_control = { ...CACHE_CONTROL_BLOCK };
        used += 1;
        break;
      }
      next.tools = tools;
    }

    const history = next.messages;
    if (Array.isArray(history) && history.length >= ROLLING_HISTORY_MIN_MESSAGES) {
      next.messages = applyRollingHistoryBreakpoint(
        cloneBlocks(history) as Array<Record<string, unknown>>,
        maxBreakpoints - used,
      ).messages;
    }
    return next;
  }

  const messages = next.messages;
  if (!Array.isArray(messages) || messages.length === 0) return next;
  const clonedMessages = cloneBlocks(messages) as Array<Record<string, unknown>>;
  let targetIndex = clonedMessages.findIndex(
    (message) => isRecord(message) && String(message.role ?? '').toLowerCase() === 'system',
  );
  if (targetIndex < 0) targetIndex = 0;
  const rollingIndex =
    clonedMessages.length >= ROLLING_HISTORY_MIN_MESSAGES ? rollingBreakpointIndex(clonedMessages) : -1;

  // Stale breakpoints from earlier turns only burn the provider quota, so drop
  // every one that is not the system anchor or the current rolling anchor.
  let changed = false;
  for (let index = 0; index < clonedMessages.length; index += 1) {
    if (index === targetIndex || index === rollingIndex) continue;
    const stripped = stripMessageBreakpoints(clonedMessages[index]);
    if (stripped !== clonedMessages[index]) {
      clonedMessages[index] = stripped;
      changed = true;
    }
  }

  const target = clonedMessages[targetIndex];
  if (isRecord(target) && !target.cache_control && used < maxBreakpoints && markLastContentBlock(target)) {
    used += 1;
    changed = true;
  }

  if (rollingIndex >= 0 && used < maxBreakpoints) {
    const rollingTarget = clonedMessages[rollingIndex];
    if (isRecord(rollingTarget) && !messageHasBreakpoint(rollingTarget)) {
      const marked = { ...rollingTarget };
      if (markLastContentBlock(marked)) {
        clonedMessages[rollingIndex] = marked;
        used += 1;
        changed = true;
      }
    }
  }

  if (changed) next.messages = clonedMessages;
  return next;
}

// ───────────────────────────── Context overflow ─────────────────────────────

const CONTEXT_OVERFLOW_RE =
  /context[_ -]?(?:length|window)[_ -]?(?:exceeded|exceed|overflow)|context_length_exceeded|too many tokens|maximum context length|exceeds the maximum number of tokens|prompt is too long|input is too long|reduce the length of the messages|request too large/i;

/** True for 413 and for 400/422 bodies that report an over-long context. */
export function isContextOverflowError(status: number, detail?: string | null): boolean {
  if (status === 413) return true;
  if (status !== 400 && status !== 422) return false;
  return typeof detail === 'string' && CONTEXT_OVERFLOW_RE.test(detail);
}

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

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function truncateText(text: string, maxChars: number): string {
  if (typeof text !== 'string' || text.length <= maxChars) return text;
  const removed = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n…[truncated ${removed} chars to fit the context window]`;
}

function shrinkOpenAiPayload(
  payload: Record<string, unknown>,
  outputMaxChars: number,
  keepRecentOutputs: number,
  messageMaxChars: number,
): ContextOverflowShrinkResult {
  const messages = Array.isArray(payload.messages) ? (payload.messages as Array<Record<string, unknown>>) : undefined;
  if (!messages) return { payload, changed: false, truncatedOutputs: 0 };

  const toolIndexes: number[] = [];
  messages.forEach((message, index) => {
    if (message && typeof message === 'object' && String(message.role) === 'tool') toolIndexes.push(index);
  });
  // Always truncate at least the oldest tool output so an over-long request can
  // make progress even when there is a single (huge) tool result.
  const protectedFrom = Math.max(1, toolIndexes.length - keepRecentOutputs);
  let truncatedOutputs = 0;
  for (let offset = 0; offset < protectedFrom; offset += 1) {
    const message = messages[toolIndexes[offset]];
    if (!message || typeof message.content !== 'string') continue;
    const nextContent = truncateText(message.content, outputMaxChars);
    if (nextContent !== message.content) {
      message.content = nextContent;
      truncatedOutputs += 1;
    }
  }
  if (truncatedOutputs > 0) return { payload, changed: true, truncatedOutputs };

  let changed = false;
  for (let index = 0; index < messages.length - 2; index += 1) {
    const message = messages[index];
    if (!message || typeof message !== 'object') continue;
    if (String(message.role) === 'system') continue;
    if (typeof message.content !== 'string' || message.content.length <= messageMaxChars) continue;
    message.content = truncateText(message.content, messageMaxChars);
    changed = true;
  }
  return { payload, changed, truncatedOutputs: 0 };
}

function shrinkAnthropicPayload(
  payload: Record<string, unknown>,
  outputMaxChars: number,
  keepRecentOutputs: number,
  messageMaxChars: number,
): ContextOverflowShrinkResult {
  const messages = Array.isArray(payload.messages) ? (payload.messages as Array<Record<string, unknown>>) : undefined;
  if (!messages) return { payload, changed: false, truncatedOutputs: 0 };

  const toolBlocks: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    if (!message || !Array.isArray(message.content)) continue;
    for (const block of message.content as Array<Record<string, unknown>>) {
      if (block && typeof block === 'object' && block.type === 'tool_result') toolBlocks.push(block);
    }
  }
  const protectedFrom = Math.max(1, toolBlocks.length - keepRecentOutputs);
  let truncatedOutputs = 0;
  for (let offset = 0; offset < protectedFrom; offset += 1) {
    const block = toolBlocks[offset];
    if (typeof block.content !== 'string') continue;
    const nextContent = truncateText(block.content, outputMaxChars);
    if (nextContent !== block.content) {
      block.content = nextContent;
      truncatedOutputs += 1;
    }
  }
  if (truncatedOutputs > 0) return { payload, changed: true, truncatedOutputs };

  let changed = false;
  for (let index = 0; index < messages.length - 2; index += 1) {
    const message = messages[index];
    if (!message || typeof message.content !== 'string' || message.content.length <= messageMaxChars) continue;
    message.content = truncateText(message.content, messageMaxChars);
    changed = true;
  }
  return { payload, changed, truncatedOutputs: 0 };
}

function shrinkGooglePayload(
  payload: Record<string, unknown>,
  outputMaxChars: number,
  keepRecentOutputs: number,
  messageMaxChars: number,
): ContextOverflowShrinkResult {
  const contents = Array.isArray(payload.contents) ? (payload.contents as Array<Record<string, unknown>>) : undefined;
  if (!contents) return { payload, changed: false, truncatedOutputs: 0 };

  const responses: Array<Record<string, unknown>> = [];
  for (const content of contents) {
    if (!content || !Array.isArray(content.parts)) continue;
    for (const part of content.parts as Array<Record<string, unknown>>) {
      const functionResponse = part?.functionResponse as Record<string, unknown> | undefined;
      const response = functionResponse?.response as Record<string, unknown> | undefined;
      if (response && typeof response === 'object') responses.push(response);
    }
  }
  const protectedFrom = Math.max(1, responses.length - keepRecentOutputs);
  let truncatedOutputs = 0;
  for (let offset = 0; offset < protectedFrom; offset += 1) {
    const response = responses[offset];
    if (typeof response.output !== 'string') continue;
    const nextOutput = truncateText(response.output, outputMaxChars);
    if (nextOutput !== response.output) {
      response.output = nextOutput;
      truncatedOutputs += 1;
    }
  }
  if (truncatedOutputs > 0) return { payload, changed: true, truncatedOutputs };

  let changed = false;
  for (let index = 0; index < contents.length - 2; index += 1) {
    const content = contents[index];
    if (!content || !Array.isArray(content.parts)) continue;
    for (const part of content.parts as Array<Record<string, unknown>>) {
      if (!part || typeof part.text !== 'string' || part.text.length <= messageMaxChars) continue;
      part.text = truncateText(part.text, messageMaxChars);
      changed = true;
    }
  }
  return { payload, changed, truncatedOutputs: 0 };
}

/**
 * Truncate the oldest tool outputs (keeping the most recent one intact) so an
 * over-long request can be retried on the same node. Returns a deep-cloned
 * payload; `changed: false` means nothing could be shrunk.
 */
export function shrinkPayloadForContextOverflow(
  payload: Record<string, unknown>,
  apiFormat?: string | null,
  options: ContextOverflowShrinkOptions = {},
): ContextOverflowShrinkResult {
  if (!payload || typeof payload !== 'object') return { payload, changed: false, truncatedOutputs: 0 };
  const outputMaxChars = clampInteger(options.outputMaxChars, 320, 40, 4000);
  const keepRecentOutputs = clampInteger(options.keepRecentOutputs, 1, 0, 50);
  const messageMaxChars = clampInteger(options.messageMaxChars, 1200, 120, 40000);
  let cloned: Record<string, unknown>;
  try {
    cloned = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
  } catch {
    return { payload, changed: false, truncatedOutputs: 0 };
  }
  const format = typeof apiFormat === 'string' ? apiFormat.toLowerCase() : '';
  if (format === 'anthropic') {
    return shrinkAnthropicPayload(cloned, outputMaxChars, keepRecentOutputs, messageMaxChars);
  }
  if (format === 'google') {
    return shrinkGooglePayload(cloned, outputMaxChars, keepRecentOutputs, messageMaxChars);
  }
  return shrinkOpenAiPayload(cloned, outputMaxChars, keepRecentOutputs, messageMaxChars);
}

// ───────────────────────────── Rate-limit headers ─────────────────────────────

export interface RateLimitInfo {
  limit?: number;
  remaining?: number;
  /** Absolute epoch-ms reset deadline (or the retry-after deadline for 429s). */
  resetAt?: number;
  retryAfterSec?: number;
}

function headerLookup(headers: Record<string, string>, name: string): string | undefined {
  if (typeof headers[name] === 'string') return headers[name];
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted && typeof value === 'string') return value;
  }
  return undefined;
}

function toFiniteNumber(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(String(value).trim());
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Parse `x-ratelimit-*` / `anthropic-ratelimit-*` / `retry-after` headers into a
 * numeric snapshot for the outer adaptive pacing module. Accepts relative
 * seconds, epoch seconds and epoch milliseconds for reset values.
 */
export function parseRateLimitInfo(
  rawHeaders: Record<string, string> | undefined | null,
  now = Date.now(),
): RateLimitInfo | undefined {
  if (!rawHeaders || typeof rawHeaders !== 'object') return undefined;
  const limit = toFiniteNumber(
    headerLookup(rawHeaders, 'x-ratelimit-limit-requests') ??
      headerLookup(rawHeaders, 'x-ratelimit-limit') ??
      headerLookup(rawHeaders, 'anthropic-ratelimit-requests-limit'),
  );
  const remaining = toFiniteNumber(
    headerLookup(rawHeaders, 'x-ratelimit-remaining-requests') ??
      headerLookup(rawHeaders, 'x-ratelimit-remaining') ??
      headerLookup(rawHeaders, 'anthropic-ratelimit-requests-remaining'),
  );
  const resetRaw =
    headerLookup(rawHeaders, 'x-ratelimit-reset-requests') ??
    headerLookup(rawHeaders, 'x-ratelimit-reset') ??
    headerLookup(rawHeaders, 'anthropic-ratelimit-requests-reset');
  let resetAt: number | undefined;
  if (resetRaw) {
    const numeric = toFiniteNumber(resetRaw);
    if (numeric !== undefined) {
      if (numeric >= 1e12) resetAt = numeric;
      else if (numeric >= 1e9) resetAt = numeric * 1000;
      else resetAt = now + numeric * 1000;
    } else {
      const parsed = Date.parse(resetRaw);
      if (Number.isFinite(parsed)) resetAt = parsed;
    }
  }
  let retryAfterSec: number | undefined;
  const retryRaw = headerLookup(rawHeaders, 'retry-after');
  if (retryRaw) {
    const numeric = toFiniteNumber(retryRaw);
    if (numeric !== undefined) {
      retryAfterSec = numeric;
    } else {
      const parsed = Date.parse(retryRaw);
      if (Number.isFinite(parsed)) retryAfterSec = Math.max(0, Math.ceil((parsed - now) / 1000));
    }
  }
  if (limit === undefined && remaining === undefined && resetAt === undefined && retryAfterSec === undefined) {
    return undefined;
  }
  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
  };
}
