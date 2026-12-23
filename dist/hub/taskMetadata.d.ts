import type { TaskContextUsage, TaskMessage, TaskSnapshot } from './types';
export declare const TASK_TITLE_MAX_CHARS = 60;
export declare const TASK_PROMPT_MAX_CHARS = 4000;
export declare const TASK_THINKING_MAX_CHARS = 4000;
export declare const TASK_MESSAGE_MAX_CHARS = 2000;
export declare const MAX_TASK_MESSAGES = 20;
export declare const THINKING_UNAVAILABLE_REASON = "\u8BE5\u4F9B\u5E94\u5546\u672A\u8FD4\u56DE\u601D\u8003\u8FC7\u7A0B";
/** Redact secrets and bound free-form task text (prompt/thinking/messages). */
export declare function redactAndBoundTaskText(value: unknown, maxChars: number): {
    text: string;
    truncated: boolean;
};
/** Derive a concise human-readable task title; never falls back to the raw taskId. */
export declare function deriveTaskTitle(input: {
    prompt?: string;
    explicitTitle?: string;
    isFollowUp?: boolean;
    fallback?: string;
}): string;
export declare function buildTaskContextUsage(tokens: {
    input?: number;
    output?: number;
    cached?: number;
    reasoning?: number;
} | undefined, limitTokens?: number): TaskContextUsage | undefined;
export declare function appendTaskMessage(existing: TaskMessage[] | undefined, role: TaskMessage['role'], text: string, at: string): TaskMessage[];
/**
 * Legacy-safe normalization of a persisted/loaded task snapshot:
 * redacts + bounds prompt/thinking/messages, derives a title when missing,
 * fills terminal endedAt, and guarantees thinking unavailability is explicit.
 */
export declare function normalizeTaskSnapshot(task: TaskSnapshot, opts?: {
    nowIso?: string;
    fallbackTitle?: string;
}): TaskSnapshot;
/**
 * Persistence/load guard: apply the zero-body secret/stream-json sanitizer, then
 * re-attach bounded redacted task metadata fields (`messages` is stripped by the
 * zero-body guard, so it is restored from the normalized snapshot).
 */
export declare function sanitizeTaskForStorage(task: TaskSnapshot, opts?: {
    nowIso?: string;
}): TaskSnapshot;
//# sourceMappingURL=taskMetadata.d.ts.map