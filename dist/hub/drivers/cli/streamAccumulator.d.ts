import { type SanitizedFieldEntry, type ServerFreeQuotaExtraction } from '../../workbuddyFreeQuota';
import type { WorkbuddyFreeQuota } from '../../types';
export interface CliUsageTotals {
    input: number;
    output: number;
    cached: number;
    cacheWrite?: number;
    reasoning: number;
    creditsUsed: number;
    costUsd: number;
}
export type CliStructuredErrorKind = 'quota_exhausted' | 'auth' | 'rate_limit' | 'cli_error';
export interface CliStructuredError {
    kind: CliStructuredErrorKind;
    code?: number | string;
    message: string;
}
export interface CliFrameAccumulator {
    push(frame: unknown): void;
    pushLine(line: string): boolean;
    getSessionId(): string | undefined;
    getModel(): string | undefined;
    getText(): string;
    getTotals(): CliUsageTotals;
    getError(): CliStructuredError | undefined;
    getFreeQuota(): WorkbuddyFreeQuota | undefined;
    /** Mode A server free-quota extraction from the latest stream-json frame. */
    getServerFreeQuota(): ServerFreeQuotaExtraction | undefined;
    /** Sanitized field-name entries collected from stream-json frames (no values). */
    getFreeQuotaFieldEntries(): SanitizedFieldEntry[];
    /** True when stream-json reports hitting `--max-turns`. */
    getMaxTurnsReached(): boolean;
    getStopReason(): string | undefined;
    /** Last raw stdout line seen by the accumulator (truncated, for error diagnostics). */
    getLastRawLine?(): string | undefined;
}
/**
 * Creates a pure NDJSON `stream-json` frame accumulator with idempotent
 * upsert deduplication for token, credit, and USD cost accounting.
 */
export declare function createStreamJsonAccumulator(options?: {
    resetTimezone?: string;
    timezone?: string;
}): CliFrameAccumulator;
//# sourceMappingURL=streamAccumulator.d.ts.map