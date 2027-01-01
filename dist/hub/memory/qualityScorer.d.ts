/**
 * Objective, zero-LLM proxy-signal quality scorer.
 *
 * Evaluates coding, retrieval, context control, and tool stability from deterministic
 * execution artifacts (verify status, diff scope, empty searches, SNR, peak utilization,
 * tool schema errors, repeated call loops) plus delayed rework / citation signals.
 */
import type { RunTelemetryRecord } from './types';
export interface ImmediateScoreInput {
    run: RunTelemetryRecord;
    outputText?: string;
    modifiedFilesCount?: number;
    allowedPathsProvided?: boolean;
    allModifiedWithinScope?: boolean;
}
export interface ImmediateScoreResult {
    score: number | null;
    signals: Record<string, number | boolean | string>;
}
/** Extract top file paths and code identifiers from retrieval output for delayed citation detection. */
export declare function extractRetrievalAnchors(text: string): string[];
export declare function scoreRunImmediately(input: ImmediateScoreInput): ImmediateScoreResult;
//# sourceMappingURL=qualityScorer.d.ts.map