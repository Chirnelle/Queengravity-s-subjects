"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isMaxTurnsErrorText = isMaxTurnsErrorText;
exports.isNonInteractivePermissionErrorText = isNonInteractivePermissionErrorText;
exports.classifyCliError = classifyCliError;
exports.extractSafeCliErrorSummary = extractSafeCliErrorSummary;
exports.mapCliErrorCategoryToCode = mapCliErrorCategoryToCode;
/**
 * CLI error classification, max-turns detection, error-code mapping, and safe
 * plain-text error summary extraction. Split out of cliSubagent.ts
 * (Strangler-Fig); cliSubagent.ts re-exports all.
 */
const contextCompactor_1 = require("../../contextCompactor");
/** Detect CLI max-turns exhaustion across structured errors, stderr, and messages. */
function isMaxTurnsErrorText(text) {
    if (!text)
        return false;
    return /(?:max(?:imum)?[\s_-]*turns?[\s\S]{0,60}(?:exceed(?:ed)?|reached|limit)|(?:exceed(?:ed)?|reached)[\s\S]{0,60}max(?:imum)?[\s_-]*turns?|error_max_turns|\bmax_turns\b|max\s*[_-]?turns?\s*\(\s*\d+\s*\)\s*exceeded|failed\s+to\s+create\s+result\s+message[\s\S]{0,80}max\s*[_-]?turns?)/i.test(text);
}
/** Detect non-interactive approval/permission failures that must fail fast. */
function isNonInteractivePermissionErrorText(text) {
    if (!text)
        return false;
    return /(?:approval\s+prompts?[\s\S]{0,80}(?:unavailable|not\s+available|disabled|denied)|non-interactive\s+mode[\s\S]{0,100}(?:approval|permission|denied|unavailable|blocked)|tool\s+permissions?[\s\S]{0,60}(?:denied|blocked|required|unavailable)|permissions?\s+(?:were\s+|was\s+)?denied[\s\S]{0,60}(?:non-interactive|approval|tool|bash|powershell)|(?:requires?|needs?)\s+(?:user\s+)?approval|approval\s+(?:required|denied)|\bpermission\s+required\b)/i.test(text);
}
/**
 * Normalize CLI exit code, stderr, and structured frame error into a
 * WorkBuddy v2 `CliErrorCategory` for health ledger / model cooldown decisions.
 */
function classifyCliError(_exitCode, stderr, frameError) {
    const combined = `${frameError?.message ?? ''}\n${stderr ?? ''}`;
    const codeStr = frameError?.code !== undefined ? String(frameError.code) : '';
    const authText = combined
        .split(/\r?\n/)
        .filter((line) => !/\bmismatches?\s+session\s+domain\b/i.test(line))
        .join('\n');
    if (codeStr === '11140' || /\b11140\b/.test(combined)) {
        return 'account_restricted';
    }
    if (frameError?.kind === 'quota_exhausted' ||
        codeStr === '14018' ||
        codeStr === '402' ||
        /14018|insufficient\s+credits?|credits?\s+exhausted|quota[_\s-]?balance[_\s-]?exhausted|quota\s+exhausted|额度(?:已)?用尽|余额不足/i.test(combined)) {
        return 'quota_exhausted';
    }
    if (/pro\s+only|pro\s+required|upgrade\s+to\s+pro|subscription\s+required|plan\s+upgrade/i.test(combined)) {
        return 'pro_required';
    }
    if (frameError?.kind === 'auth' ||
        codeStr === '401' ||
        /401|unauthorized|authentication\s+failed|invalid\s+token|token\s+expired|login\s+required|authentication\s+required|use\s+\/login|not\s+logged\s+in/i.test(authText)) {
        return 'auth_expired';
    }
    if (frameError?.kind === 'rate_limit' ||
        codeStr === '429' ||
        /429|rate\s*limit|too\s+many\s+requests|overloaded/i.test(combined)) {
        return 'model_rate_limited';
    }
    if (isMaxTurnsErrorText(combined)) {
        return 'max_turns';
    }
    if (isNonInteractivePermissionErrorText(combined)) {
        return 'permission_required';
    }
    if (/context\s*(length|window|limit)|too\s+many\s+tokens|max(?:imum)?\s+tokens?\s+exceeded/i.test(combined)) {
        return 'context_overflow';
    }
    if (/econnreset|econnrefused|etimedout|enotfound|eai_again|socket hang up|network\s+error|fetch\s+failed|connection\s+(?:reset|closed|refused)|dns|offline|网络断开|连接断开/i.test(combined)) {
        return 'network_error';
    }
    return 'cli_error';
}
const MAX_SAFE_ERROR_SUMMARY_CHARS = 240;
function normalizeSafeSummaryText(value) {
    return (0, contextCompactor_1.stripAnsi)(value)
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .replace(/:\s*undefined\b/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
}
function truncateSafeSummary(value) {
    if (value.length <= MAX_SAFE_ERROR_SUMMARY_CHARS)
        return value;
    return `${value.slice(0, MAX_SAFE_ERROR_SUMMARY_CHARS - 3)}...`;
}
function looksLikeRawStreamJson(value) {
    const trimmed = value.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('['))
        return false;
    return /"type"\s*:\s*"/.test(trimmed) || /"(?:session_id|sessionId|stream_json|stream-json)"/.test(trimmed);
}
function scalarText(value) {
    if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed || undefined;
    }
    if (typeof value === 'number' && Number.isFinite(value))
        return String(value);
    return undefined;
}
function extractJsonErrorCandidates(parsed, depth = 0) {
    if (depth > 3 || parsed === null || parsed === undefined)
        return [];
    if (typeof parsed === 'string') {
        const trimmed = parsed.trim();
        if (!trimmed)
            return [];
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try {
                return extractJsonErrorCandidates(JSON.parse(trimmed), depth + 1);
            }
            catch {
                return [];
            }
        }
        return [trimmed];
    }
    if (Array.isArray(parsed)) {
        return parsed.flatMap((item) => extractJsonErrorCandidates(item, depth + 1));
    }
    if (typeof parsed !== 'object')
        return [];
    const obj = parsed;
    const out = [];
    const err = obj.error;
    if (typeof err === 'string') {
        out.push(err);
    }
    else if (err && typeof err === 'object') {
        const errObj = err;
        const nested = errObj.error;
        if (nested && typeof nested === 'object') {
            const nestedMsg = scalarText(nested.message);
            if (nestedMsg)
                out.push(nestedMsg);
        }
        const errMsg = scalarText(errObj.message);
        if (errMsg)
            out.push(errMsg);
        const errDetail = scalarText(errObj.detail);
        if (errDetail)
            out.push(errDetail);
    }
    for (const key of ['errors', 'errors_info', 'details']) {
        const value = obj[key];
        if (value === undefined || value === null)
            continue;
        if (typeof value === 'string' || typeof value === 'number') {
            const text = scalarText(value);
            if (text)
                out.push(text);
        }
        else if (typeof value === 'object') {
            out.push(...extractJsonErrorCandidates(value, depth + 1));
        }
    }
    for (const key of [
        'message',
        'error_message',
        'detail',
        'result',
        'subtype',
        'stop_reason',
        'stopReason',
        'reason',
        'text',
        'content',
    ]) {
        const value = obj[key];
        if (value === undefined || value === null)
            continue;
        if (typeof value === 'string' || typeof value === 'number') {
            const text = scalarText(value);
            if (text)
                out.push(text);
        }
        else if (typeof value === 'object') {
            out.push(...extractJsonErrorCandidates(value, depth + 1));
        }
    }
    return out;
}
function extractCandidateFromTruncatedJson(raw) {
    const arrMatch = /"(?:errors|errors_info)"\s*:\s*\[\s*(?:\{[^}]*?"(?:details|message)"\s*:\s*)?"((?:[^"\\]|\\.)*)"/.exec(raw);
    if (arrMatch?.[1]) {
        try {
            const decoded = JSON.parse(`"${arrMatch[1]}"`);
            const text = scalarText(decoded);
            if (text)
                return text;
        }
        catch {
            const fallback = scalarText(arrMatch[1]);
            if (fallback)
                return fallback;
        }
    }
    const keyRe = /"(?:error_message|message|result|subtype|stop_reason|stopReason|reason|detail|details|errors)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
    let match;
    while ((match = keyRe.exec(raw)) !== null) {
        const encoded = match[1];
        if (!encoded)
            continue;
        try {
            const decoded = JSON.parse(`"${encoded}"`);
            const text = scalarText(decoded);
            if (text)
                return text;
        }
        catch {
            const fallback = scalarText(encoded);
            if (fallback)
                return fallback;
        }
    }
    return undefined;
}
/**
 * Pure extractor for the last raw CLI stdout line: always returns a short
 * plain-text error summary (<=240 chars) and never returns raw `stream-json`
 * JSON/NDJSON structure, so `sanitizeZeroBodyPayload` keeps it verbatim and
 * never rewrites it to `[omitted stream-json chunk]`.
 */
function extractSafeCliErrorSummary(rawLine) {
    if (typeof rawLine !== 'string')
        return '';
    const trimmed = rawLine.trim();
    if (!trimmed)
        return '';
    const finish = (candidate) => {
        if (!candidate)
            return '';
        const normalized = normalizeSafeSummaryText(candidate);
        if (!normalized)
            return '';
        if (looksLikeRawStreamJson(normalized))
            return '';
        return truncateSafeSummary(normalized);
    };
    const startsJson = trimmed.startsWith('{') || trimmed.startsWith('[');
    if (startsJson) {
        try {
            const parsed = JSON.parse(trimmed);
            const candidates = extractJsonErrorCandidates(parsed);
            for (const candidate of candidates) {
                const summary = finish(candidate);
                if (summary)
                    return summary;
            }
            return '';
        }
        catch {
            // Possibly truncated JSON (e.g. an old 300-char lastRawLine buffer):
            // fall back to extracting a quoted field value.
            const recovered = extractCandidateFromTruncatedJson(trimmed);
            const summary = finish(recovered);
            if (summary)
                return summary;
            return '';
        }
    }
    // Plain non-JSON stderr/stdout line.
    const summary = finish(trimmed);
    return summary;
}
function mapCliErrorCategoryToCode(category) {
    switch (category) {
        case 'account_restricted':
            return 'ACCOUNT_RESTRICTED';
        case 'quota_exhausted':
            return 'QUOTA_EXHAUSTED';
        case 'auth_expired':
            return 'AUTH_ERROR';
        case 'max_turns':
            return 'MAX_TURNS_EXCEEDED';
        case 'permission_required':
            return 'APPROVAL_REQUIRED';
        default:
            return 'CLI_FAILED';
    }
}
//# sourceMappingURL=errorClassifier.js.map