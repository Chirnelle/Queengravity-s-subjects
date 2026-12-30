/**
 * Track 3A (Agent 1) — cross-account / cross-provider context handoff.
 *
 * When a task is bounced from one provider (or account) to the next candidate,
 * the new executor has no memory of the work already done. This module produces
 * a compact, deterministic, secret-free `HandoffRecord` that can be re-injected
 * into the next candidate's context so it can resume seamlessly.
 *
 * Design constraints:
 *   - Node stdlib only; no I/O, no Electron, no extra dependencies.
 *   - `buildDeterministicHandoff` never calls an LLM: it distills the provided
 *     structured inputs + recent messages into a bounded record.
 *   - Every emitted string is passed through `sanitizeHandoffText`, which
 *     redacts keys / Bearer tokens / JWTs and masks local absolute paths.
 *   - `ContextHandoffStore` is a lightweight in-memory LRU with a TTL and
 *     automatic expiration so it can never grow unbounded.
 */
/** Default time-to-live for a cached handoff record (2 hours). */
export declare const DEFAULT_HANDOFF_TTL_MS: number;
/** Default maximum number of cached handoff records (LRU-evicted). */
export declare const DEFAULT_HANDOFF_MAX_ENTRIES = 100;
/** `summary` character budget. */
export declare const HANDOFF_SUMMARY_MAX_CHARS = 600;
/** Maximum number of `keyDecisions` entries. */
export declare const HANDOFF_KEY_DECISIONS_MAX = 6;
/** Maximum number of `activeEntities` entries. */
export declare const HANDOFF_ACTIVE_ENTITIES_MAX = 10;
/** `taskProgress` character budget. */
export declare const HANDOFF_TASK_PROGRESS_MAX_CHARS = 400;
export interface HandoffMessage {
    role?: string;
    content?: unknown;
    [key: string]: unknown;
}
export interface HandoffInput {
    /** Conversation / session being handed off (also the store key). */
    sessionId: string;
    /** Provider being abandoned (e.g. `google`, `workbuddy`, `api`). */
    fromProvider: string;
    /** Optional concrete model id being abandoned. */
    fromModel?: string;
    /** Why the switch is happening (quota, error, manual, ...). */
    reason: string;
    /** Latest user prompt / task instruction. */
    prompt?: string;
    /** Recent conversation messages used for deterministic distillation. */
    messages?: HandoffMessage[];
    /** Files already touched by the previous provider. */
    modifiedFiles?: string[];
    /** Explicit decisions worth preserving (redacted, capped at 6). */
    keyDecisions?: string[];
    /** Explicit remaining steps (folded into `taskProgress`). */
    pendingSteps?: string[];
}
export interface HandoffRecord {
    sessionId: string;
    fromProvider: string;
    fromModel?: string;
    reason: string;
    /** Bounded (<= 600 chars) task-level summary. */
    summary: string;
    /** Bounded (<= 6) list of preserved decisions. */
    keyDecisions: string[];
    /** Bounded (<= 10) list of active entities (files touched / referenced). */
    activeEntities: string[];
    /** Bounded (<= 400 chars) progress + remaining-work descriptor. */
    taskProgress: string;
    /** Creation timestamp (epoch ms). */
    createdAt: number;
    /** Creation timestamp (ISO 8601). */
    createdAtIso: string;
}
export interface HandoffBuildOptions {
    /** Injectable clock (epoch ms) for deterministic output. Defaults to now. */
    now?: number;
}
export interface ContextHandoffStoreOptions {
    /** Time-to-live in ms. Defaults to 2 hours. */
    ttlMs?: number;
    /** Maximum cached records before LRU eviction. Defaults to 100. */
    maxEntries?: number;
    /** Injectable clock (epoch ms) for deterministic tests. */
    now?: () => number;
}
/**
 * Redact API keys / Bearer tokens / JWTs and mask local absolute paths. Safe to
 * apply repeatedly (idempotent for already-masked content).
 */
export declare function sanitizeHandoffText(value: unknown): string;
/**
 * Deterministically distill a structured, secret-free `HandoffRecord` from the
 * provided inputs — no LLM round-trip. `reason` and the latest user prompt feed
 * the summary; explicit `keyDecisions` (or assistant bullet lines) are preserved;
 * `modifiedFiles` + referenced path tokens become `activeEntities`; explicit
 * `pendingSteps` + touched files feed `taskProgress`.
 */
export declare function buildDeterministicHandoff(input: HandoffInput, options?: HandoffBuildOptions): HandoffRecord;
/**
 * Render a record as a compact `[Context Handoff]` block that can be appended to
 * the next candidate provider's context. Strings are re-sanitized defensively so
 * externally constructed records cannot leak secrets or absolute paths.
 */
export declare function formatHandoffPromptBlock(record: HandoffRecord): string;
/**
 * Lightweight in-memory LRU cache for `HandoffRecord`s keyed by `sessionId`.
 * Expired entries are pruned automatically on every access, and the cache is
 * bounded to `maxEntries` (least-recently-used eviction).
 */
export declare class ContextHandoffStore {
    private readonly ttlMs;
    private readonly maxEntries;
    private readonly now;
    private readonly entries;
    constructor(options?: ContextHandoffStoreOptions);
    private isExpired;
    /** Drop every expired entry; returns the number of records evicted. */
    sweep(): number;
    /** Store (or replace) a record; prunes expired entries and evicts the LRU tail. */
    put(record: HandoffRecord): HandoffRecord;
    /** Fetch a live record (marks it as most-recently-used) or `undefined`. */
    get(sessionId: string): HandoffRecord | undefined;
    /** Whether a live record exists (does not affect LRU ordering). */
    has(sessionId: string): boolean;
    delete(sessionId: string): boolean;
    clear(): void;
    /** Number of live (non-expired) records; prunes expired entries first. */
    size(): number;
    /** Live records in least-recently-used to most-recently-used order. */
    values(): HandoffRecord[];
    /** Live session ids in least-recently-used to most-recently-used order. */
    keys(): string[];
}
/** Process-wide shared handoff cache. */
export declare const sharedContextHandoffStore: ContextHandoffStore;
//# sourceMappingURL=contextHandoff.d.ts.map