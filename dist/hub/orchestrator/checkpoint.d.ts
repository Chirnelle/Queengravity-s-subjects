import { type CheckpointPaths, type HandoffFields, type HandoffParseResult, type LogCompressionOutput, type LogCompressionRequest, type ModelIdentity, type OrchestratorCheckpointMessage, type ResumeContextInput, type ResumeContextResult } from './types';
export declare const CHECKPOINT_MESSAGE_KEYS: readonly ["role", "content", "tool_calls", "tool_call_id", "name"];
export declare const HANDOFF_PREFIXES: {
    readonly done: "DONE:";
    readonly blocker: "BLOCKER:";
    readonly next: "NEXT:";
};
export declare const DEFAULT_RECENT_TOOL_RESULT_LIMIT = 3;
export declare const DEFAULT_MAX_FILE_TREE_ENTRIES = 200;
export declare const DEFAULT_MAX_BRIDGE_PROMPT_CHARS = 50000;
/** Sanitize checkpoint text using Contract v1 redaction plus extra secret patterns. */
export declare function sanitizeCheckpointText(text: unknown): string;
/**
 * Keep ONLY `{ role, content, tool_calls, tool_call_id, name }` with private
 * provider fields recursively stripped and secrets redacted.
 */
export declare function neutralizeCheckpointMessage(raw: unknown): OrchestratorCheckpointMessage | null;
export declare function neutralizeCheckpointMessages(raw: unknown): OrchestratorCheckpointMessage[];
/** Alias used by callers/tests that prefer the sanitize verb. */
export declare function sanitizeCheckpointMessage(raw: unknown): OrchestratorCheckpointMessage | null;
/** Render strict three-line `handoff.md` text without a trailing newline. */
export declare function renderHandoff(fields: Partial<HandoffFields> | null | undefined): string;
/** Parse strict three-line `handoff.md`. Accepts BOM/CRLF and trailing newlines. */
export declare function parseHandoff(raw: unknown): HandoffParseResult;
export declare function parseHandoffFields(raw: unknown): HandoffFields | null;
/** Resolve `<tasksRoot>/<taskId>/{handoff.md,checkpoint.messages.jsonl}` safely. */
export declare function getCheckpointPaths(tasksRoot: string, taskId: string): CheckpointPaths;
export declare function serializeCheckpointJsonl(messages: unknown[]): string;
export declare function parseCheckpointJsonl(raw: unknown): OrchestratorCheckpointMessage[];
export declare function writeCheckpointFile(filePath: string, messages: unknown[]): void;
export declare function appendCheckpointFile(filePath: string, messages: unknown[]): void;
export declare function readCheckpointFile(filePath: string): OrchestratorCheckpointMessage[];
export declare function writeHandoffFile(filePath: string, fields: Partial<HandoffFields>): void;
export declare function readHandoffFile(filePath: string): HandoffParseResult | null;
export declare function writeTaskHandoff(tasksRoot: string, taskId: string, fields: Partial<HandoffFields>): string;
export declare function readTaskHandoff(tasksRoot: string, taskId: string): HandoffParseResult | null;
export declare function writeTaskCheckpoint(tasksRoot: string, taskId: string, messages: unknown[]): string;
export declare function appendTaskCheckpoint(tasksRoot: string, taskId: string, messages: unknown[]): void;
export declare function readTaskCheckpoint(tasksRoot: string, taskId: string): OrchestratorCheckpointMessage[];
/** Normalize a model identity to a provider/channel-agnostic model family. */
export declare function normalizeModelFamily(input: string | ModelIdentity | null | undefined): string;
export declare function isSameModelFamily(source: string | ModelIdentity | null | undefined, target: string | ModelIdentity | null | undefined): boolean;
export declare function normalizeDiskTree(input: string[] | string | null | undefined, maxEntries?: number): string[];
/** Derive a deterministic three-line handoff when handoff.md is absent. */
export declare function deriveMechanicalHandoff(messages: unknown[]): HandoffFields;
export declare function buildLogCompressionRequest(originalTask: string, messages: unknown[], fileTree?: string[]): LogCompressionRequest;
/**
 * Build a deterministic relay plan:
 *  - Same model family: replay neutral checkpoint messages unchanged.
 *  - Cross model family: compose original task + handoff + last 3 tool results + disk tree.
 *  - Missing handoff on cross-family: mark `needsLogCompression` with a cheap/local
 *    compressor request plus a mechanical 3-line fallback for immediate safety.
 */
export declare function buildResumeContext(input: ResumeContextInput): ResumeContextResult;
export type LogCompressor = (request: LogCompressionRequest) => Promise<LogCompressionOutput> | LogCompressionOutput;
/**
 * Async relay with a cheap/local log compressor hook. When cross-family relay
 * has no valid handoff.md, invoke `compressLogs` with the bounded request, parse
 * its strict 3-line handoff, then rebuild the bridge prompt. Failures keep the
 * deterministic mechanical fallback and record a sanitized compressionError.
 */
export declare function buildResumeContextWithCompressor(input: ResumeContextInput, compressLogs?: LogCompressor): Promise<ResumeContextResult>;
//# sourceMappingURL=checkpoint.d.ts.map