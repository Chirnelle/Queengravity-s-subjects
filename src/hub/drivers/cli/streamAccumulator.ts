/**
 * NDJSON stream-json frame accumulator: idempotent usage upsert accounting,
 * free-quota extraction, structured error capture and max-turns detection.
 * Split out of cliSubagent.ts (Strangler-Fig); cliSubagent.ts re-exports all.
 */
import { extractFreeQuotaFromStreamFrame } from '../../workbuddyModels';
import {
  collectSanitizedFieldEntries,
  extractServerFreeQuota,
  type SanitizedFieldEntry,
  type ServerFreeQuotaExtraction,
} from '../../workbuddyFreeQuota';
import type { WorkbuddyFreeQuota } from '../../types';
import { normalizeResetTimezone } from '../../timezone';
import { extractSafeCliErrorSummary, isMaxTurnsErrorText } from './errorClassifier';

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

interface FrameUsage {
  input: number;
  output: number;
  cached: number;
  cacheWrite: number;
  reasoning: number;
  creditsUsed: number;
  costUsd: number;
}

function asObj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNum(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}

function extractContentBlocksText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const item of content) {
    const obj = asObj(item);
    if (!obj) continue;
    if ((obj.type === 'text' || obj.type === undefined) && typeof obj.text === 'string') {
      out += obj.text;
    }
  }
  return out;
}

function collectNestedFrameText(value: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > 4 || value === null || value === undefined) return out;
  if (typeof value === 'string') {
    if (value) out.push(value);
    return out;
  }
  if (typeof value === 'number') {
    out.push(String(value));
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectNestedFrameText(item, depth + 1, out);
    return out;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    for (const key of [
      'error',
      'message',
      'result',
      'subtype',
      'stop_reason',
      'stopReason',
      'reason',
      'type',
      'code',
      'text',
      'content',
      'detail',
      'error_message',
      'errors',
      'errors_info',
      'details',
    ]) {
      if (key in obj) collectNestedFrameText(obj[key], depth + 1, out);
    }
  }
  return out;
}

function frameMaxTurnsText(frame: Record<string, unknown>): string {
  const out: string[] = [];
  for (const key of ['error', 'message', 'result', 'subtype', 'stop_reason', 'stopReason', 'reason', 'errors', 'errors_info']) {
    if (key in frame) collectNestedFrameText(frame[key], 0, out);
  }
  return out.join('\n');
}

function classifyStructuredError(
  code: number | string | undefined,
  message: string,
  categoryHint?: string,
): CliStructuredErrorKind {
  const codeStr = code !== undefined ? String(code) : '';
  const hint = (categoryHint ?? '').toLowerCase();
  if (
    code === 14018 ||
    codeStr === '14018' ||
    code === 402 ||
    codeStr === '402' ||
    hint === 'quota' ||
    hint === 'quota_exhausted' ||
    /insufficient\s+credits?|credits?\s+exhausted|quota[_\s-]?balance[_\s-]?exhausted|quota\s+exhausted|14018|额度(?:已)?用尽|余额不足/i.test(message)
  ) {
    return 'quota_exhausted';
  }
  if (
    code === 401 ||
    codeStr === '401' ||
    hint === 'auth' ||
    hint === 'auth_expired' ||
    hint === 'unauthorized' ||
    /unauthorized|authentication\s+failed|authentication\s+required|invalid\s+token|use\s+\/login|not\s+logged\s+in/i.test(message)
  ) {
    return 'auth';
  }
  if (
    code === 429 ||
    codeStr === '429' ||
    hint === 'rate' ||
    hint === 'rate_limit' ||
    /rate\s*limit|too\s+many\s+requests/i.test(message)
  ) {
    return 'rate_limit';
  }
  return 'cli_error';
}

/**
 * Creates a pure NDJSON `stream-json` frame accumulator with idempotent
 * upsert deduplication for token, credit, and USD cost accounting.
 */
export function createStreamJsonAccumulator(
  options: { resetTimezone?: string; timezone?: string } = {},
): CliFrameAccumulator {
  const resetTimezone = normalizeResetTimezone(options.resetTimezone ?? options.timezone);
  let sessionId: string | undefined;
  let model: string | undefined;
  let finalText: string | undefined;
  const deltaChunks: string[] = [];
  const usageByKey = new Map<string, FrameUsage>();
  let structuredError: CliStructuredError | undefined;
  let lastRawLine: string | undefined;
  let freeQuota: WorkbuddyFreeQuota | undefined;
  let serverFreeQuota: ServerFreeQuotaExtraction | undefined;
  const fieldEntryMap = new Map<string, SanitizedFieldEntry>();
  let maxTurnsReached = false;
  let stopReason: string | undefined;

  function push(rawFrame: unknown): void {
    const f = asObj(rawFrame);
    if (!f) return;
    const frameFreeQuota = extractFreeQuotaFromStreamFrame(f);
    if (frameFreeQuota) freeQuota = frameFreeQuota;
    for (const entry of collectSanitizedFieldEntries(f, 'stream_json')) {
      if (fieldEntryMap.size >= 400 && !fieldEntryMap.has(entry.path)) continue;
      fieldEntryMap.set(entry.path, entry);
    }

    const message = asObj(f.message);
    const stage = asObj(f.stage);
    const delta = asObj(f.delta);

    // 1. Session & model metadata
    const sid = asStr(f.session_id) ?? asStr(f.sessionId);
    if (sid) sessionId = sid;
    const mdl = asStr(f.model) ?? asStr(message?.model);
    if (mdl) model = mdl;
    const frameServerQuota = extractServerFreeQuota(f, {
      source: 'stream_json',
      ...(model ? { modelId: model } : {}),
      nowMs: Date.now(),
      resetTimezone,
    });
    if (frameServerQuota) serverFreeQuota = frameServerQuota;

    // 2. Text deltas & authoritative final result
    const frameType = asStr(f.type);
    const rawSubtype = asStr(f.subtype);
    const rawStopReason = asStr(f.stop_reason) ?? asStr(f.stopReason) ?? asStr(f.reason);
    if (rawStopReason) stopReason = rawStopReason;
    else if (rawSubtype && /max[_-]?turns/i.test(rawSubtype)) stopReason = rawSubtype;
    const maxTurnsText = frameMaxTurnsText(f);
    if (
      rawSubtype === 'error_max_turns' ||
      rawStopReason === 'max_turns' ||
      rawStopReason === 'maxTurns' ||
      (rawSubtype !== undefined && /max[_-]?turns/i.test(rawSubtype)) ||
      isMaxTurnsErrorText(maxTurnsText)
    ) {
      maxTurnsReached = true;
    }
    if (maxTurnsReached && !stopReason) stopReason = 'max_turns';

    // Tool frames carry raw tool payloads — never append them to visible text.
    const isToolFrame =
      frameType !== undefined &&
      /^(?:content_block_start|content_block_stop|tool_use|tool_result|tool|tool_call|function_call|function_response|input_json_delta)$/i.test(
        frameType,
      );

    if (frameType === 'result') {
      const resultText = asStr(f.result) ?? asStr(f.text) ?? asStr(f.output);
      if (resultText !== undefined && !maxTurnsReached) finalText = resultText;
    } else if (!isToolFrame) {
      if (frameType === 'content_block_delta') {
        const piece = asStr(delta?.text) ?? asStr(f.text);
        if (piece) deltaChunks.push(piece);
      } else if (frameType === 'assistant') {
        const piece =
          asStr(delta?.text) ||
          asStr(f.text) ||
          extractContentBlocksText(message?.content) ||
          extractContentBlocksText(f.content);
        if (piece) deltaChunks.push(piece);
      } else if (frameType === 'text' || frameType === 'delta') {
        const piece = asStr(delta?.text) ?? asStr(f.text);
        if (piece) deltaChunks.push(piece);
      }
    }

    // 3. Upsert usage deduplication
    const u = asObj(f.usage) ?? asObj(message?.usage) ?? asObj(stage?.usage);
    const promptDetails = asObj(u?.prompt_tokens_details);
    const completionDetails = asObj(u?.completion_tokens_details);

    const input =
      asNum(u?.input_tokens) ??
      asNum(u?.prompt_tokens) ??
      asNum(u?.inputTokens) ??
      asNum(u?.promptTokens) ??
      asNum(f.input_tokens) ??
      asNum(f.prompt_tokens);
    const output =
      asNum(u?.output_tokens) ??
      asNum(u?.completion_tokens) ??
      asNum(u?.outputTokens) ??
      asNum(u?.completionTokens) ??
      asNum(f.output_tokens) ??
      asNum(f.completion_tokens);
    const cached =
      asNum(u?.cache_read_input_tokens) ??
      asNum(u?.cached_tokens) ??
      asNum(u?.cacheReadInputTokens) ??
      asNum(u?.cachedTokens) ??
      asNum(promptDetails?.cached_tokens) ??
      asNum(f.cache_read_input_tokens) ??
      asNum(f.cached_tokens);
    const cacheWrite =
      asNum(u?.cache_creation_input_tokens) ??
      asNum(u?.cache_write_input_tokens) ??
      asNum(u?.cacheCreationInputTokens) ??
      asNum(u?.cacheWriteInputTokens) ??
      asNum(u?.cache_write_tokens) ??
      asNum(u?.cacheWrite) ??
      asNum(f.cache_creation_input_tokens) ??
      asNum(f.cache_write_input_tokens);
    const reasoning =
      asNum(u?.reasoning_tokens) ??
      asNum(u?.reasoningTokens) ??
      asNum(u?.thinking_tokens) ??
      asNum(completionDetails?.reasoning_tokens) ??
      asNum(f.reasoning_tokens);
    const creditsUsed =
      asNum(u?.credits_used) ??
      asNum(u?.creditsUsed) ??
      asNum(u?.credits) ??
      asNum(f.credits_used) ??
      asNum(f.creditsUsed) ??
      asNum(f.credits);
    const costUsd =
      asNum(u?.cost_usd) ??
      asNum(u?.costUsd) ??
      asNum(u?.total_cost_usd) ??
      asNum(u?.totalCostUsd) ??
      asNum(f.cost_usd) ??
      asNum(f.costUsd) ??
      asNum(f.total_cost_usd) ??
      asNum(f.totalCostUsd);

    const hasUsage =
      input !== undefined ||
      output !== undefined ||
      cached !== undefined ||
      cacheWrite !== undefined ||
      reasoning !== undefined ||
      creditsUsed !== undefined ||
      costUsd !== undefined;

    if (hasUsage) {
      const turn = f.turn;
      const key =
        asStr(f.request_id) ||
        asStr(f.requestId) ||
        asStr(stage?.id) ||
        asStr(message?.id) ||
        (sid && turn != null ? `${sid}:${turn}` : undefined) ||
        asStr(f.id) ||
        '__single__';

      const prev = usageByKey.get(key);
      usageByKey.set(key, {
        input: input ?? prev?.input ?? 0,
        output: output ?? prev?.output ?? 0,
        cached: cached ?? prev?.cached ?? 0,
        cacheWrite: cacheWrite ?? prev?.cacheWrite ?? 0,
        reasoning: reasoning ?? prev?.reasoning ?? 0,
        creditsUsed: creditsUsed ?? prev?.creditsUsed ?? 0,
        costUsd: costUsd ?? prev?.costUsd ?? 0,
      });
    }

    // 4. Structured error detection
    const errorsArr = Array.isArray(f.errors) ? f.errors : undefined;
    const errorsInfoArr = Array.isArray(f.errors_info) ? f.errors_info : undefined;
    const errorsInfoObj = asObj(errorsInfoArr?.[0]) ?? asObj(f.errors_info);
    const firstErrorRaw = errorsArr?.[0];
    const firstErrorObj = asObj(firstErrorRaw);
    const firstErrorStr =
      asStr(firstErrorRaw) ?? asStr(firstErrorObj?.message) ?? asStr(firstErrorObj?.details);
    const infoDetails = asStr(errorsInfoObj?.details) ?? asStr(errorsInfoObj?.message);
    const infoCategory = asStr(errorsInfoObj?.category);
    const infoCode = errorsInfoObj?.code ?? errorsInfoObj?.status;
    const errRaw = f.error;
    const errObj = asObj(errRaw);
    const nestedObj = asObj(errObj?.error);
    const rawCode = (f.code ?? errObj?.code ?? nestedObj?.code ?? f.status ?? errObj?.status ?? nestedObj?.status ?? infoCode) as number | string | undefined;
    const isErrFrame =
      frameType === 'error' ||
      f.is_error === true ||
      rawCode === 14018 ||
      String(rawCode) === '14018' ||
      errObj !== undefined ||
      (typeof errRaw === 'string' && errRaw.trim().length > 0) ||
      (errorsArr !== undefined && errorsArr.length > 0) ||
      (frameType === 'result' && /^error/i.test(asStr(f.subtype) ?? ''));

    if (isErrFrame) {
      let safeFrameSummary = '';
      try {
        const serialized = JSON.stringify(f);
        if (serialized && serialized !== '{}') {
          safeFrameSummary = extractSafeCliErrorSummary(serialized);
        }
      } catch {
        safeFrameSummary = '';
      }
      const rawErrMsg =
        firstErrorStr ??
        infoDetails ??
        asStr(nestedObj?.message) ??
        asStr(errObj?.message) ??
        asStr(f.message) ??
        asStr(f.error_message) ??
        asStr(f.detail) ??
        asStr(errObj?.detail) ??
        asStr(f.reason) ??
        (typeof errRaw === 'string' && errRaw ? errRaw : undefined) ??
        asStr(f.result);
      const sanitizedErrMsg =
        rawErrMsg && (rawErrMsg.trim().startsWith('{') || rawErrMsg.trim().startsWith('['))
          ? extractSafeCliErrorSummary(rawErrMsg)
          : rawErrMsg;
      const errMsg =
        sanitizedErrMsg ||
        (safeFrameSummary ? `CLI reported an error: ${safeFrameSummary}` : 'CLI reported an error');
      structuredError = {
        kind: classifyStructuredError(rawCode, errMsg, infoCategory),
        ...(rawCode !== undefined ? { code: rawCode } : {}),
        message: errMsg.slice(0, 300),
      };
    }
  }

  function pushLine(line: string): boolean {
    const trimmed = line.trim();
    if (!trimmed) return false;
    lastRawLine = trimmed.slice(0, 16_384);
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!asObj(parsed)) return false;
      push(parsed);
      return true;
    } catch {
      return false;
    }
  }

  function getTotals(): CliUsageTotals {
    const totals: CliUsageTotals = {
      input: 0,
      output: 0,
      cached: 0,
      reasoning: 0,
      creditsUsed: 0,
      costUsd: 0,
    };
    let totalCacheWrite = 0;
    for (const entry of usageByKey.values()) {
      totals.input += entry.input;
      totals.output += entry.output;
      totals.cached += entry.cached;
      totalCacheWrite += entry.cacheWrite;
      totals.reasoning += entry.reasoning;
      totals.creditsUsed += entry.creditsUsed;
      totals.costUsd += entry.costUsd;
    }
    if (totalCacheWrite > 0) {
      totals.cacheWrite = totalCacheWrite;
    }
    return totals;
  }

  return {
    push,
    pushLine,
    getSessionId: () => sessionId,
    getModel: () => model,
    getText: () => (finalText !== undefined ? finalText : deltaChunks.join('')),
    getTotals,
    getError: () => structuredError,
    getFreeQuota: () => (freeQuota ? { ...freeQuota } : undefined),
    getServerFreeQuota: () => (serverFreeQuota ? { ...serverFreeQuota } : undefined),
    getFreeQuotaFieldEntries: () => [...fieldEntryMap.values()].map((entry) => ({ ...entry })),
    getMaxTurnsReached: () => maxTurnsReached,
    getStopReason: () => stopReason,
    getLastRawLine: () => lastRawLine,
  };
}
