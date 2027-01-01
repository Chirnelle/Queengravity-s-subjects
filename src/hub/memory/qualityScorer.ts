/**
 * Objective, zero-LLM proxy-signal quality scorer.
 *
 * Evaluates coding, retrieval, context control, and tool stability from deterministic
 * execution artifacts (verify status, diff scope, empty searches, SNR, peak utilization,
 * tool schema errors, repeated call loops) plus delayed rework / citation signals.
 */
import type { RunTelemetryRecord } from './types';

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

export interface ImmediateScoreInput {
  run: RunTelemetryRecord;
  outputText?: string;
  modifiedFilesCount?: number;
  allowedPathsProvided?: boolean;
  allModifiedWithinScope?: boolean;
}

export interface ImmediateScoreResult {
  score: number | null; // null when infra_transient / policy_guard
  signals: Record<string, number | boolean | string>;
}

/** Extract top file paths and code identifiers from retrieval output for delayed citation detection. */
export function extractRetrievalAnchors(text: string): string[] {
  if (!text) return [];
  const anchors = new Set<string>();
  const pathRe = /(?:^|[\s`'("])((?:[a-zA-Z0-9._-]+\/)+[a-zA-Z0-9._-]+\.[a-zA-Z0-9]{1,8})(?::\d+)?/g;
  let m: RegExpExecArray | null;
  while ((m = pathRe.exec(text)) !== null) {
    if (m[1]) anchors.add(m[1].toLowerCase());
    if (anchors.size >= 10) break;
  }
  return Array.from(anchors);
}

function computeRetrievalSnr(outputText: string): number {
  const trimmed = (outputText || '').trim();
  if (!trimmed) return 0;
  const kChars = Math.max(0.5, trimmed.length / 1000);
  const pathMatches = (trimmed.match(/(?:[a-zA-Z0-9._-]+\/)+[a-zA-Z0-9._-]+\.[a-zA-Z0-9]{1,8}/g) || []).length;
  const lineRefs = (trimmed.match(/(?::L?\d+|line\s+\d+)/gi) || []).length;
  const codeSpans = (trimmed.match(/`[^`\n]{2,60}`/g) || []).length;
  const density = (pathMatches * 2 + lineRefs + codeSpans * 0.5) / kChars;
  return clamp01(0.35 + Math.min(0.65, density * 0.08));
}

export function scoreRunImmediately(input: ImmediateScoreInput): ImmediateScoreResult {
  const { run } = input;

  // L1 infra / transient and policy guard runs NEVER pollute long-term capability score
  if (run.faultLayer === 'infra_transient' || run.faultLayer === 'policy_guard') {
    return {
      score: null,
      signals: { skippedReason: run.faultLayer },
    };
  }

  // 1. Context control score S_ctx
  const peakUtil = run.contextLimit > 0 ? run.peakContextTokens / run.contextLimit : 0;
  let sCtx: number;
  if (run.errorType === 'context_overflow' || run.outcome === 'overflow') {
    sCtx = 0;
  } else {
    const baseCtx = Math.max(0.2, Math.min(1.0, 1 - Math.max(0, peakUtil - 0.65) / 0.35));
    const compactPen = run.compactionCount > 0 ? 0.08 : 0;
    const truncPen = 0.05 * Math.min(2, run.toolTruncationCount);
    sCtx = clamp01(baseCtx - compactPen - truncPen);
  }

  // 2. Tool stability score S_tool
  let sTool: number;
  if (run.toolCalls <= 0) {
    sTool = run.errorType === 'tool_schema' || run.errorType === 'tool_loop' ? 0.1 : 1.0;
  } else {
    const errRatio = (run.toolErrorCount + 1.5 * run.toolSchemaErrorCount) / Math.max(1, run.toolCalls);
    const loopPen = run.repeatedCallCount >= 2 || run.errorType === 'tool_loop' ? 0.35 : 0;
    sTool = clamp01(1 - errRatio - loopPen);
  }

  const signals: Record<string, number | boolean | string> = {
    sCtx: Math.round(sCtx * 1000) / 1000,
    sTool: Math.round(sTool * 1000) / 1000,
    peakUtil: Math.round(peakUtil * 1000) / 1000,
  };

  // Hard capability failures get low base score
  if (run.faultLayer === 'capability_failure') {
    const capBase = run.errorType === 'verify_failed' ? 0.2 : run.outcome === 'partial' ? 0.35 : 0.05;
    const score = clamp01(0.6 * capBase + 0.2 * sCtx + 0.2 * sTool);
    signals.capBase = capBase;
    return { score: Math.round(score * 1000) / 1000, signals };
  }

  // 3. Task-specific objective proxy signals
  if (run.taskType === 'coding' || run.taskType === 'refactoring') {
    let sCode = 0.80;
    if (run.verifyStatus === 'passed') sCode = 1.0;
    else if (run.verifyStatus === 'failed') sCode = 0.20;
    else if ((input.modifiedFilesCount ?? 0) > 0) sCode = 0.82;

    if (input.allowedPathsProvided && input.allModifiedWithinScope !== false && (input.modifiedFilesCount ?? 0) > 0) {
      sCode = Math.min(1.0, sCode + 0.08);
    }
    signals.sCode = Math.round(sCode * 1000) / 1000;
    const score = clamp01(0.60 * sCode + 0.20 * sCtx + 0.20 * sTool);
    return { score: Math.round(score * 1000) / 1000, signals };
  }

  if (run.taskType === 'retrieval' || run.taskType === 'analysis') {
    const emptyRatio = run.toolCalls > 0 ? Math.min(1, run.emptySearchCount / Math.max(1, run.toolCalls)) : 0;
    const sHit = clamp01(1 - 0.7 * emptyRatio);
    const sSnr = input.outputText ? computeRetrievalSnr(input.outputText) : 0.75;
    signals.sHit = Math.round(sHit * 1000) / 1000;
    signals.sSnr = Math.round(sSnr * 1000) / 1000;
    const score = clamp01(0.45 * sSnr + 0.20 * sHit + 0.20 * sCtx + 0.15 * sTool);
    return { score: Math.round(score * 1000) / 1000, signals };
  }

  const base = run.outcome === 'success' ? 0.85 : run.outcome === 'partial' ? 0.50 : 0.10;
  signals.base = base;
  const score = clamp01(0.60 * base + 0.20 * sCtx + 0.20 * sTool);
  return { score: Math.round(score * 1000) / 1000, signals };
}
