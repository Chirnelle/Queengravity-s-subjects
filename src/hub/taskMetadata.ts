import { randomUUID } from 'node:crypto';
import {
  sanitizeHistoryLogLine,
  sanitizeZeroBodyPayload,
} from './contextCompactor';
import type { TaskContextUsage, TaskMessage, TaskSnapshot } from './types';

export const TASK_TITLE_MAX_CHARS = 60;
export const TASK_PROMPT_MAX_CHARS = 4000;
export const TASK_THINKING_MAX_CHARS = 4000;
export const TASK_MESSAGE_MAX_CHARS = 2000;
export const MAX_TASK_MESSAGES = 20;
export const THINKING_UNAVAILABLE_REASON = 'Thinking process not returned by this provider';

function clipText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const marker = '…[truncated]';
  const keep = Math.max(0, maxChars - marker.length);
  return { text: `${text.slice(0, keep)}${marker}`, truncated: true };
}

/** Redact secrets line-by-line without truncating (shared by body text + titles). */
function redactTaskText(value: string): string {
  const lines: string[] = [];
  for (const line of value.split(/\r?\n/)) {
    const clean = sanitizeHistoryLogLine(line);
    if (clean === null) continue;
    lines.push(
      clean
        .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/gi, '[REDACTED]')
        .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, '[REDACTED]')
        .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]')
        .replace(
          /\b(api_key|access_token|refresh_token|local_token|password|secret|authorization)(\s*[:=]\s*)(["']?)([^\s"',;}\[\]]+)\3/gi,
          '$1$2$3[REDACTED]$3',
        ),
    );
  }
  return lines.join('\n');
}

/** Redact secrets and bound free-form task text (prompt/thinking/messages). */
export function redactAndBoundTaskText(
  value: unknown,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (typeof value !== 'string') return { text: '', truncated: false };
  return clipText(redactTaskText(value).trim(), maxChars);
}

function stripInlineMarkdown(line: string): string {
  return line
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s+|\d+[.)]\s+)/, '')
    .replace(/`{1,3}([^`]*)`{1,3}/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|\*|_|~~)(.*?)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateTitle(text: string): string {
  const chars = Array.from(text);
  if (chars.length <= TASK_TITLE_MAX_CHARS) return text;
  return `${chars.slice(0, TASK_TITLE_MAX_CHARS - 1).join('').trimEnd()}…`;
}

/** Derive a concise human-readable task title; never falls back to the raw taskId. */
export function deriveTaskTitle(input: {
  prompt?: string;
  explicitTitle?: string;
  isFollowUp?: boolean;
  fallback?: string;
}): string {
  const explicit =
    typeof input.explicitTitle === 'string'
      ? stripInlineMarkdown(redactTaskText(input.explicitTitle))
      : '';
  let title = '';
  if (explicit) {
    title = truncateTitle(explicit);
  } else if (typeof input.prompt === 'string') {
    for (const rawLine of input.prompt.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || /^```/.test(trimmed)) continue;
      const cleaned = stripInlineMarkdown(redactTaskText(trimmed));
      if (!cleaned || /^[\p{P}\p{S}\s]+$/u.test(cleaned)) continue;
      title = truncateTitle(cleaned);
      break;
    }
  }
  if (!title) {
    const fallback = typeof input.fallback === 'string' ? redactTaskText(input.fallback).trim() : '';
    title = fallback || 'Untitled task';
  }
  if (input.isFollowUp && !/^Re:\s*/i.test(title)) {
    title = truncateTitle(`Re: ${title}`);
  }
  return title;
}

export function buildTaskContextUsage(
  tokens: { input?: number; output?: number; cached?: number; reasoning?: number } | undefined,
  limitTokens?: number,
): TaskContextUsage | undefined {
  if (!tokens) return undefined;
  const input = Number.isFinite(tokens.input) ? Math.max(0, Number(tokens.input)) : 0;
  const output = Number.isFinite(tokens.output) ? Math.max(0, Number(tokens.output)) : 0;
  const cached = Number.isFinite(tokens.cached) ? Math.max(0, Number(tokens.cached)) : undefined;
  const reasoning = Number.isFinite(tokens.reasoning) ? Math.max(0, Number(tokens.reasoning)) : undefined;
  const usedTokens = input + output;
  if (usedTokens <= 0 && cached === undefined && reasoning === undefined) return undefined;
  const out: TaskContextUsage = { usedTokens };
  if (input > 0 || output > 0) {
    out.inputTokens = input;
    out.outputTokens = output;
  }
  if (cached !== undefined) out.cachedTokens = cached;
  if (reasoning !== undefined) out.reasoningTokens = reasoning;
  const limit = Number.isFinite(limitTokens) && (limitTokens as number) > 0 ? Number(limitTokens) : undefined;
  if (limit !== undefined) {
    out.limitTokens = limit;
    out.pct = Math.round(Math.min(999, (usedTokens / limit) * 100) * 10) / 10;
  }
  return out;
}

export function appendTaskMessage(
  existing: TaskMessage[] | undefined,
  role: TaskMessage['role'],
  text: string,
  at: string,
): TaskMessage[] {
  const bounded = redactAndBoundTaskText(text, TASK_MESSAGE_MAX_CHARS);
  if (!bounded.text) return Array.isArray(existing) ? existing : [];
  const next = Array.isArray(existing) ? [...existing] : [];
  next.push({
    role,
    text: bounded.text,
    at,
    ...(bounded.truncated ? { truncated: true } : {}),
  });
  return next.slice(-MAX_TASK_MESSAGES);
}

function normalizeMessages(raw: unknown): TaskMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: TaskMessage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    if (entry.role !== 'user' && entry.role !== 'assistant') continue;
    const bounded = redactAndBoundTaskText(entry.text, TASK_MESSAGE_MAX_CHARS);
    if (!bounded.text) continue;
    out.push({
      role: entry.role,
      text: bounded.text,
      at: typeof entry.at === 'string' && entry.at ? entry.at : new Date(0).toISOString(),
      ...(bounded.truncated || entry.truncated === true ? { truncated: true } : {}),
    });
  }
  return out.slice(-MAX_TASK_MESSAGES);
}

function normalizeContextUsage(raw: unknown): TaskContextUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const e = raw as Record<string, unknown>;
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
  const out: TaskContextUsage = {};
  const usedTokens = num(e.usedTokens);
  const limitTokens = num(e.limitTokens);
  const pct = num(e.pct);
  const inputTokens = num(e.inputTokens);
  const outputTokens = num(e.outputTokens);
  const cachedTokens = num(e.cachedTokens);
  const reasoningTokens = num(e.reasoningTokens);
  if (usedTokens !== undefined) out.usedTokens = usedTokens;
  if (lingTokensValid(limitTokens)) out.limitTokens = limitTokens;
  if (pct !== undefined && out.limitTokens !== undefined) out.pct = pct;
  if (inputTokens !== undefined) out.inputTokens = inputTokens;
  if (outputTokens !== undefined) out.outputTokens = outputTokens;
  if (cachedTokens !== undefined) out.cachedTokens = cachedTokens;
  if (reasoningTokens !== undefined) out.reasoningTokens = reasoningTokens;
  if (Object.keys(out).length === 0) return undefined;
  if (out.usedTokens === undefined) {
    out.usedTokens = (inputTokens ?? 0) + (outputTokens ?? 0);
  }
  if (out.limitTokens !== undefined && out.pct === undefined) {
    out.pct =
      Math.round(Math.min(999, (out.usedTokens / out.limitTokens) * 100) * 10) / 10;
  }
  return out;
}

function lingTokensValid(v: number | undefined): v is number {
  return v !== undefined && v > 0;
}

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'aborted', 'interrupted']);

/**
 * Legacy-safe normalization of a persisted/loaded task snapshot:
 * redacts + bounds prompt/thinking/messages, derives a title when missing,
 * fills terminal endedAt, and guarantees thinking unavailability is explicit.
 */
export function normalizeTaskSnapshot(
  task: TaskSnapshot,
  opts: { nowIso?: string; fallbackTitle?: string } = {},
): TaskSnapshot {
  const nowIso = opts.nowIso ?? new Date().toISOString();
  const out: TaskSnapshot = { ...task };
  const promptInfo =
    typeof task.prompt === 'string' ? redactAndBoundTaskText(task.prompt, TASK_PROMPT_MAX_CHARS) : undefined;
  if (promptInfo?.text) out.prompt = promptInfo.text;
  else delete out.prompt;

  const explicitTitle = typeof task.title === 'string' ? task.title.trim() : '';
  const fallbackPrompt =
    typeof task.prompt === 'string'
      ? task.prompt
      : Array.isArray(task.messages)
        ? [...task.messages].reverse().find((m) => m && m.role === 'user' && typeof m.text === 'string')?.text
        : undefined;
  out.title = deriveTaskTitle({
    ...(explicitTitle ? { explicitTitle } : {}),
    ...(fallbackPrompt ? { prompt: fallbackPrompt } : {}),
    ...(opts.fallbackTitle ? { fallback: opts.fallbackTitle } : {}),
  });

  const thinkingInfo =
    typeof task.thinking === 'string' ? redactAndBoundTaskText(task.thinking, TASK_THINKING_MAX_CHARS) : undefined;
  if (thinkingInfo?.text) {
    out.thinking = thinkingInfo.text;
    delete out.thinkingUnavailableReason;
  } else {
    delete out.thinking;
    out.thinkingUnavailableReason =
      typeof task.thinkingUnavailableReason === 'string' && task.thinkingUnavailableReason.trim()
        ? task.thinkingUnavailableReason.trim()
        : THINKING_UNAVAILABLE_REASON;
  }

  const messages = normalizeMessages(task.messages);
  if (messages.length > 0) out.messages = messages;
  else delete out.messages;

  const contextUsage = normalizeContextUsage(task.contextUsage);
  if (contextUsage) out.contextUsage = contextUsage;
  else delete out.contextUsage;

  if (TERMINAL_STATUSES.has(task.status) && !out.endedAt) {
    out.endedAt = task.updatedAt || task.startedAt || nowIso;
  }
  return out;
}

/**
 * Persistence/load guard: apply the zero-body secret/stream-json sanitizer, then
 * re-attach bounded redacted task metadata fields (`messages` is stripped by the
 * zero-body guard, so it is restored from the normalized snapshot).
 */
export function sanitizeTaskForStorage(task: TaskSnapshot, opts: { nowIso?: string } = {}): TaskSnapshot {
  const normalized = normalizeTaskSnapshot(task, opts);
  const zeroed = sanitizeZeroBodyPayload(task) as TaskSnapshot;
  const out: TaskSnapshot = { ...zeroed };
  out.taskId = typeof task.taskId === 'string' && task.taskId ? task.taskId : randomUUID();
  out.title = normalized.title ?? 'Untitled task';
  if (normalized.prompt !== undefined) out.prompt = normalized.prompt;
  else delete out.prompt;
  if (normalized.thinking !== undefined) out.thinking = normalized.thinking;
  else delete out.thinking;
  if (normalized.thinkingUnavailableReason !== undefined) {
    out.thinkingUnavailableReason = normalized.thinkingUnavailableReason;
  }
  if (normalized.messages !== undefined) out.messages = normalized.messages;
  else delete out.messages;
  if (normalized.contextUsage !== undefined) out.contextUsage = normalized.contextUsage;
  else delete out.contextUsage;
  if (normalized.endedAt !== undefined) out.endedAt = normalized.endedAt;
  if (!Array.isArray(out.logs)) out.logs = [];
  return out;
}
