import type { CliStructuredError } from './streamAccumulator';
export type CliErrorCategory = 'account_restricted' | 'auth_expired' | 'pro_required' | 'model_rate_limited' | 'context_overflow' | 'max_turns' | 'permission_required' | 'quota_exhausted' | 'network_error' | 'cli_error';
/** Detect CLI max-turns exhaustion across structured errors, stderr, and messages. */
export declare function isMaxTurnsErrorText(text: string | undefined): boolean;
/** Detect non-interactive approval/permission failures that must fail fast. */
export declare function isNonInteractivePermissionErrorText(text: string | undefined): boolean;
/**
 * Normalize CLI exit code, stderr, and structured frame error into a
 * WorkBuddy v2 `CliErrorCategory` for health ledger / model cooldown decisions.
 */
export declare function classifyCliError(_exitCode: number | undefined, stderr: string, frameError?: CliStructuredError): CliErrorCategory;
/**
 * Pure extractor for the last raw CLI stdout line: always returns a short
 * plain-text error summary (<=240 chars) and never returns raw `stream-json`
 * JSON/NDJSON structure, so `sanitizeZeroBodyPayload` keeps it verbatim and
 * never rewrites it to `[omitted stream-json chunk]`.
 */
export declare function extractSafeCliErrorSummary(rawLine: string): string;
export type CliSubagentErrorCode = 'CLI_NOT_CONFIGURED' | 'CREDIT_FUSE_TRIPPED' | 'ABORTED' | 'TIMEOUT' | 'QUOTA_EXHAUSTED' | 'ACCOUNT_RESTRICTED' | 'AUTH_ERROR' | 'MAX_TURNS_EXCEEDED' | 'APPROVAL_REQUIRED' | 'CLI_FAILED';
export declare function mapCliErrorCategoryToCode(category: CliErrorCategory): CliSubagentErrorCode;
//# sourceMappingURL=errorClassifier.d.ts.map