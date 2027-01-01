/**
 * Headless WorkBuddy (`codebuddy`) CLI driver (Contract Slice B v1 §1).
 * Resolves the binary (with Windows npm `.cmd` shim -> Node-direct bypass),
 * streams NDJSON `stream-json` output with idempotent upsert usage tracking,
 * and enforces process-tree kill on abort, timeout, or credit fuse trip.
 *
 * Strangler-Fig split: binary resolution/profile/login/probe live in
 * ./cli/binaryResolver, stream accumulation in ./cli/streamAccumulator, and
 * error classification in ./cli/errorClassifier. This module owns process
 * execution + segmented continuation and re-exports the full legacy surface.
 */
import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import { type WorkbuddyFreeQuota, type WorkbuddyPermissionMode } from '../types';
import { type ContextCompactionConfig, type FoldToolOutputOptions } from '../contextCompactor';
import { type SanitizedFieldEntry, type ServerFreeQuotaExtraction } from '../workbuddyFreeQuota';
import { killProcessTree, type CliSubagentProfileOptions, type ResolvedCliBinary } from './cli/binaryResolver';
import { type CliUsageTotals } from './cli/streamAccumulator';
import { type CliErrorCategory, type CliSubagentErrorCode } from './cli/errorClassifier';
export * from './cli/binaryResolver';
export * from './cli/streamAccumulator';
export * from './cli/errorClassifier';
export declare function normalizeWorkbuddyPermissionMode(value: unknown): WorkbuddyPermissionMode | undefined;
export declare class CliSubagentError extends Error {
    readonly code: CliSubagentErrorCode;
    readonly exitCode?: number;
    readonly usage?: CliUsageTotals;
    readonly sessionId?: string;
    readonly errorCategory?: CliErrorCategory;
    readonly freeQuotaExtraction?: ServerFreeQuotaExtraction;
    readonly freeQuotaFieldEntries?: SanitizedFieldEntry[];
    constructor(code: CliSubagentErrorCode, message: string, options?: {
        exitCode?: number;
        usage?: CliUsageTotals;
        sessionId?: string;
        errorCategory?: CliErrorCategory;
        freeQuotaExtraction?: ServerFreeQuotaExtraction;
        freeQuotaFieldEntries?: SanitizedFieldEntry[];
    });
}
export interface FoldInboundCliPromptResult {
    text: string;
    foldedCount: number;
    savedTokensEst: number;
    changed: boolean;
}
/**
 * Fold oversized embedded blocks (fenced code / tool_result tags / raw long
 * logs) inside an inbound CLI stdin prompt via `foldToolOutput`.
 */
export declare function foldInboundCliPrompt(text: string, opts?: FoldToolOutputOptions & {
    compaction?: Partial<ContextCompactionConfig>;
    foldPlainText?: boolean;
}): FoldInboundCliPromptResult;
export interface CliSegmentPlan {
    segmentMaxTurns: number;
    totalTurnsBudget: number;
    segments: number;
    requiresContinuation: boolean;
}
export declare function planCliSegments(requestedMaxTurns?: number, compaction?: Partial<ContextCompactionConfig>): CliSegmentPlan;
export declare function extractSegmentSummary(text: string, opts?: {
    maxChars?: number;
    maxTokens?: number;
}): string;
export declare function buildSegmentContinuationPrompt(originalPrompt: string, previousSummary: string, segmentIndex: number, totalSegments?: number): string;
export interface CliSubagentTaskOptions extends CliSubagentProfileOptions {
    prompt: string;
    context?: string;
    cwd?: string;
    model?: string;
    permissionMode?: WorkbuddyPermissionMode;
    maxTurns?: number;
    resumeSessionId?: string;
    creditFuseLimit?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    binary?: ResolvedCliBinary;
    spawnImpl?: typeof cp.spawn;
    existsSync?: typeof fs.existsSync;
    killProcessTreeImpl?: typeof killProcessTree;
    /** Contract UI v3.6 §1 — context compaction config overrides. */
    compaction?: Partial<ContextCompactionConfig>;
    /** Fold oversized embedded blocks in inbound stdin prompt (default true). */
    foldInboundPrompt?: boolean;
    /** Maximum segmented CLI runs (default derived from maxTurns / cliSegmentMaxTurns). */
    maxSegments?: number;
    /** Max characters for extracted continuation summary (default ~1600). */
    segmentSummaryMaxChars?: number;
    onProgress?: (info: {
        sessionId?: string;
        totals: CliUsageTotals;
        textPreview?: string;
        freeQuota?: WorkbuddyFreeQuota;
        serverFreeQuota?: ServerFreeQuotaExtraction;
    }) => void;
}
export interface CliSubagentResult {
    text: string;
    /** Optional reasoning text when the CLI stream exposes it. */
    thinking?: string;
    sessionId?: string;
    model?: string;
    usage: CliUsageTotals;
    durationMs: number;
    exitCode: number;
    freeQuota?: WorkbuddyFreeQuota;
    serverFreeQuota?: ServerFreeQuotaExtraction;
    freeQuotaFieldEntries?: SanitizedFieldEntry[];
    /** Contract UI v3.6 §1 — compaction/segmentation observability. */
    compactionCount?: number;
    savedTokensEst?: number;
    segmentsUsed?: number;
    maxTurnsReached?: boolean;
    stopReason?: string;
}
/**
 * Execute a headless WorkBuddy (`codebuddy`) CLI task with NDJSON streaming,
 * stdin prompt delivery, credit fuse enforcement, abort/timeout handling,
 * inbound prompt folding, per-segment `--max-turns` capping and segmented
 * stateless continuation via compacted summaries.
 */
export declare function runCliSubagentTask(options: CliSubagentTaskOptions): Promise<CliSubagentResult>;
//# sourceMappingURL=cliSubagent.d.ts.map