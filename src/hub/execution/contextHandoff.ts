/**
 * Track 3A (Agent 1) — cross-account / cross-provider context handoff.
 *
 * When a task is bounced from one provider (or account) to the next candidate,
 * the new executor has no memory of the work already done. This module produces
 * a compact, deterministic, secret-free `HandoffRecord` that can be re-injected
 * into the next candidate's context so it can resume seamlessly.
 *
 * Design constraints:
 *   - Node stdlib only; no I/O, no Electron, no extra dependencies.
 *   - `buildDeterministicHandoff` never calls an LLM: it distills the provided
 *     structured inputs + recent messages into a bounded record.
 *   - Every emitted string is passed through `sanitizeHandoffText`, which
 *     redacts keys / Bearer tokens / JWTs and masks local absolute paths.
 *   - `ContextHandoffStore` is a lightweight in-memory LRU with a TTL and
 *     automatic expiration so it can never grow unbounded.
 */

// ───────────────────────────── Bounds & defaults ─────────────────────────────

/** Default time-to-live for a cached handoff record (2 hours). */
export const DEFAULT_HANDOFF_TTL_MS = 2 * 60 * 60 * 1000;
/** Default maximum number of cached handoff records (LRU-evicted). */
export const DEFAULT_HANDOFF_MAX_ENTRIES = 100;
/** `summary` character budget. */
export const HANDOFF_SUMMARY_MAX_CHARS = 600;
/** Maximum number of `keyDecisions` entries. */
export const HANDOFF_KEY_DECISIONS_MAX = 6;
/** Maximum number of `activeEntities` entries. */
export const HANDOFF_ACTIVE_ENTITIES_MAX = 10;
/** `taskProgress` character budget. */
export const HANDOFF_TASK_PROGRESS_MAX_CHARS = 400;

const TRUNCATION_MARKER = '…[truncated]';

// ───────────────────────────── Input / output types ─────────────────────────────

export interface HandoffMessage {
  role?: string;
  content?: unknown;
  [key: string]: unknown;
}

export interface HandoffInput {
  /** Conversation / session being handed off (also the store key). */
  sessionId: string;
  /** Provider being abandoned (e.g. `google`, `workbuddy`, `api`). */
  fromProvider: string;
  /** Optional concrete model id being abandoned. */
  fromModel?: string;
  /** Why the switch is happening (quota, error, manual, ...). */
  reason: string;
  /** Latest user prompt / task instruction. */
  prompt?: string;
  /** Recent conversation messages used for deterministic distillation. */
  messages?: HandoffMessage[];
  /** Files already touched by the previous provider. */
  modifiedFiles?: string[];
  /** Explicit decisions worth preserving (redacted, capped at 6). */
  keyDecisions?: string[];
  /** Explicit remaining steps (folded into `taskProgress`). */
  pendingSteps?: string[];
}

export interface HandoffRecord {
  sessionId: string;
  fromProvider: string;
  fromModel?: string;
  reason: string;
  /** Bounded (<= 600 chars) task-level summary. */
  summary: string;
  /** Bounded (<= 6) list of preserved decisions. */
  keyDecisions: string[];
  /** Bounded (<= 10) list of active entities (files touched / referenced). */
  activeEntities: string[];
  /** Bounded (<= 400 chars) progress + remaining-work descriptor. */
  taskProgress: string;
  /** Creation timestamp (epoch ms). */
  createdAt: number;
  /** Creation timestamp (ISO 8601). */
  createdAtIso: string;
}

export interface HandoffBuildOptions {
  /** Injectable clock (epoch ms) for deterministic output. Defaults to now. */
  now?: number;
}

export interface ContextHandoffStoreOptions {
  /** Time-to-live in ms. Defaults to 2 hours. */
  ttlMs?: number;
  /** Maximum cached records before LRU eviction. Defaults to 100. */
  maxEntries?: number;
  /** Injectable clock (epoch ms) for deterministic tests. */
  now?: () => number;
}

// ───────────────────────────── Redaction ─────────────────────────────

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[REDACTED_PRIVATE_KEY]',
  ],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED_JWT]'],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{6,}\b/gi, '[REDACTED]'],
  [/\bgh[pousr]_[A-Za-z0-9]{10,}\b/g, '[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, '[REDACTED]'],
  [/\bAIza[0-9A-Za-z_-]{10,}\b/g, '[REDACTED]'],
  [/\bAKIA[0-9A-Z]{12,}\b/g, '[REDACTED]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]'],
  [
    /\b(api_key|apikey|access_token|refresh_token|client_secret|local_token|password|secret|authorization)(\s*[:=]\s*)(["']?)([^\s"',;}\[\]]+)\3/gi,
    '$1$2$3[REDACTED]$3',
  ],
];

/**
 * Mask a single local absolute-path token so no user name / drive root leaks.
 * The leading home segment (POSIX home directory prefix or Windows
 * `Users` prefix) is replaced by the `<home>` placeholder, and any remaining
 * Windows drive root (a single letter followed by a colon and backslash) is
 * replaced by the `<drive>` placeholder, keeping the rest of the path intact.
 */
function maskAbsolutePaths(text: string): string {
  return text
    .replace(/(?:\/home\/|\/Users\/)[^/\s"'`]+/gi, '<home>')
    .replace(/[A-Za-z]:[\\]Users[\\][^\\\s"'`]+/gi, '<home>')
    .replace(/[A-Za-z]:[\\]/g, '<drive>\\');
}

/**
 * Redact API keys / Bearer tokens / JWTs and mask local absolute paths. Safe to
 * apply repeatedly (idempotent for already-masked content).
 */
export function sanitizeHandoffText(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  let out = value;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return maskAbsolutePaths(out);
}

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const keep = Math.max(0, maxChars - TRUNCATION_MARKER.length);
  return `${text.slice(0, keep)}${TRUNCATION_MARKER}`;
}

/** Sanitize then bound to `maxChars`. */
function sanitizeAndClip(value: unknown, maxChars: number): string {
  return clipText(sanitizeHandoffText(value).trim(), maxChars);
}

// ───────────────────────────── Deterministic distillation ─────────────────────────────

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === 'string') {
        parts.push(item);
      } else if (item && typeof item === 'object') {
        const block = item as Record<string, unknown>;
        if (typeof block.text === 'string') parts.push(block.text);
        else if (typeof block.content === 'string') parts.push(block.content);
      }
    }
    return parts.join('\n');
  }
  if (content && typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (typeof obj.content === 'string') return obj.content;
    if (typeof obj.text === 'string') return obj.text;
  }
  return '';
}

function messageRole(message: HandoffMessage | undefined): string {
  return String(message?.role ?? '').trim().toLowerCase();
}

function safeMessages(messages: HandoffMessage[] | undefined): HandoffMessage[] {
  return Array.isArray(messages) ? messages.filter((m) => m && typeof m === 'object') : [];
}

function lastMessageText(messages: HandoffMessage[], role: string): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messageRole(messages[i]) !== role) continue;
    const text = extractMessageText(messages[i].content).trim();
    if (text) return text;
  }
  return '';
}

/** Dedupe while preserving first-seen order; drop empties; cap count. */
function dedupeBounded(values: string[], max: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const value = raw.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
    if (out.length >= max) break;
  }
  return out;
}

const PATH_TOKEN_RE = /[A-Za-z0-9_@.-]+(?:[/\\][A-Za-z0-9_@.-]+)+/g;

function deriveKeyDecisions(messages: HandoffMessage[]): string[] {
  const bullets: string[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messageRole(messages[i]) !== 'assistant') continue;
    for (const line of extractMessageText(messages[i].content).split(/\r?\n/)) {
      const match = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.+)$/);
      if (match) bullets.push(sanitizeHandoffText(match[1]).trim());
    }
    if (bullets.length >= HANDOFF_KEY_DECISIONS_MAX) break;
  }
  return dedupeBounded(bullets, HANDOFF_KEY_DECISIONS_MAX);
}

/**
 * Deterministically distill a structured, secret-free `HandoffRecord` from the
 * provided inputs — no LLM round-trip. `reason` and the latest user prompt feed
 * the summary; explicit `keyDecisions` (or assistant bullet lines) are preserved;
 * `modifiedFiles` + referenced path tokens become `activeEntities`; explicit
 * `pendingSteps` + touched files feed `taskProgress`.
 */
export function buildDeterministicHandoff(
  input: HandoffInput,
  options: HandoffBuildOptions = {},
): HandoffRecord {
  const source = input ?? ({} as HandoffInput);
  const messages = safeMessages(source.messages);
  const modifiedFiles = Array.isArray(source.modifiedFiles)
    ? source.modifiedFiles.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
    : [];
  const pendingSteps = Array.isArray(source.pendingSteps)
    ? source.pendingSteps.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : [];

  const reason = sanitizeHandoffText(source.reason).trim();
  const prompt = sanitizeHandoffText(source.prompt).trim();
  const latestUser = prompt || sanitizeHandoffText(lastMessageText(messages, 'user')).trim();
  const latestAssistant = sanitizeHandoffText(lastMessageText(messages, 'assistant')).trim();

  // ── summary (<= 600) ──
  const summaryParts: string[] = [];
  if (reason) summaryParts.push(`reason: ${reason}`);
  if (latestUser) summaryParts.push(`latest: ${clipText(latestUser, 240)}`);
  if (messages.length > 0) summaryParts.push(`history: ${messages.length} messages`);
  const summary = clipText(summaryParts.join(' | '), HANDOFF_SUMMARY_MAX_CHARS);

  // ── keyDecisions (<= 6) ──
  const explicitDecisions = Array.isArray(source.keyDecisions)
    ? source.keyDecisions
        .filter((d): d is string => typeof d === 'string')
        .map((d) => sanitizeHandoffText(d).trim())
    : [];
  const keyDecisions =
    explicitDecisions.length > 0
      ? dedupeBounded(explicitDecisions, HANDOFF_KEY_DECISIONS_MAX)
      : deriveKeyDecisions(messages);

  // ── activeEntities (<= 10) ──
  const entityCandidates: string[] = modifiedFiles.map((f) => sanitizeHandoffText(f).trim());
  const referenceBlob = [sanitizeHandoffText(source.prompt), ...messages.map((m) => sanitizeHandoffText(extractMessageText(m.content)))]
    .filter(Boolean)
    .join('\n');
  const pathTokens = referenceBlob.match(PATH_TOKEN_RE) ?? [];
  for (const token of pathTokens) entityCandidates.push(sanitizeHandoffText(token).trim());
  const activeEntities = dedupeBounded(entityCandidates, HANDOFF_ACTIVE_ENTITIES_MAX);

  // ── taskProgress (<= 400) ──
  const progressParts: string[] = [];
  if (pendingSteps.length > 0) {
    progressParts.push(`pending: ${pendingSteps.map((s) => sanitizeHandoffText(s).trim()).join('; ')}`);
  }
  if (modifiedFiles.length > 0) progressParts.push(`modified: ${modifiedFiles.length} file(s)`);
  if (latestAssistant) progressParts.push(`last: ${clipText(latestAssistant, 160)}`);
  if (progressParts.length === 0 && reason) progressParts.push(`reason: ${reason}`);
  const taskProgress = clipText(progressParts.join(' | '), HANDOFF_TASK_PROGRESS_MAX_CHARS);

  const createdAt = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now();

  return {
    sessionId: String(source.sessionId ?? '').trim(),
    fromProvider: sanitizeHandoffText(source.fromProvider).trim(),
    ...(source.fromModel !== undefined ? { fromModel: sanitizeHandoffText(source.fromModel).trim() } : {}),
    reason,
    summary,
    keyDecisions,
    activeEntities,
    taskProgress,
    createdAt,
    createdAtIso: new Date(createdAt).toISOString(),
  };
}

/**
 * Render a record as a compact `[Context Handoff]` block that can be appended to
 * the next candidate provider's context. Strings are re-sanitized defensively so
 * externally constructed records cannot leak secrets or absolute paths.
 */
export function formatHandoffPromptBlock(record: HandoffRecord): string {
  const src = record ?? ({} as HandoffRecord);
  const lines: string[] = ['[Context Handoff]'];
  lines.push(`session: ${sanitizeHandoffText(src.sessionId)}`);

  const provider = sanitizeHandoffText(src.fromProvider);
  const model = src.fromModel ? sanitizeHandoffText(src.fromModel) : '';
  lines.push(`from: ${provider}${model ? ` (${model})` : ''}`);
  lines.push(`reason: ${sanitizeHandoffText(src.reason)}`);

  const summary = sanitizeAndClip(src.summary, HANDOFF_SUMMARY_MAX_CHARS);
  if (summary) lines.push(`summary: ${summary}`);

  const decisions = Array.isArray(src.keyDecisions)
    ? dedupeBounded(
        src.keyDecisions.map((d) => sanitizeHandoffText(d).trim()),
        HANDOFF_KEY_DECISIONS_MAX,
      )
    : [];
  if (decisions.length > 0) {
    lines.push('keyDecisions:');
    for (const decision of decisions) lines.push(`- ${decision}`);
  }

  const entities = Array.isArray(src.activeEntities)
    ? dedupeBounded(
        src.activeEntities.map((e) => sanitizeHandoffText(e).trim()),
        HANDOFF_ACTIVE_ENTITIES_MAX,
      )
    : [];
  if (entities.length > 0) lines.push(`activeEntities: ${entities.join(', ')}`);

  const progress = sanitizeAndClip(src.taskProgress, HANDOFF_TASK_PROGRESS_MAX_CHARS);
  if (progress) lines.push(`taskProgress: ${progress}`);

  lines.push(
    'Resume seamlessly from the previous provider: do not repeat completed work, continue from the pending steps above.',
  );
  return lines.join('\n');
}

// ───────────────────────────── In-memory store ─────────────────────────────

/**
 * Lightweight in-memory LRU cache for `HandoffRecord`s keyed by `sessionId`.
 * Expired entries are pruned automatically on every access, and the cache is
 * bounded to `maxEntries` (least-recently-used eviction).
 */
export class ContextHandoffStore {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, HandoffRecord>();

  constructor(options: ContextHandoffStoreOptions = {}) {
    this.ttlMs = Number.isFinite(options.ttlMs) && (options.ttlMs as number) > 0
      ? Math.floor(options.ttlMs as number)
      : DEFAULT_HANDOFF_TTL_MS;
    this.maxEntries = Number.isFinite(options.maxEntries) && (options.maxEntries as number) >= 1
      ? Math.floor(options.maxEntries as number)
      : DEFAULT_HANDOFF_MAX_ENTRIES;
    this.now = options.now ?? (() => Date.now());
  }

  private isExpired(record: HandoffRecord, now: number): boolean {
    return now - record.createdAt >= this.ttlMs;
  }

  /** Drop every expired entry; returns the number of records evicted. */
  sweep(): number {
    const now = this.now();
    let evicted = 0;
    for (const [key, record] of this.entries) {
      if (this.isExpired(record, now)) {
        this.entries.delete(key);
        evicted += 1;
      }
    }
    return evicted;
  }

  /** Store (or replace) a record; prunes expired entries and evicts the LRU tail. */
  put(record: HandoffRecord): HandoffRecord {
    this.sweep();
    const key = record.sessionId;
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, record);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
    }
    return record;
  }

  /** Fetch a live record (marks it as most-recently-used) or `undefined`. */
  get(sessionId: string): HandoffRecord | undefined {
    const record = this.entries.get(sessionId);
    if (!record) return undefined;
    if (this.isExpired(record, this.now())) {
      this.entries.delete(sessionId);
      return undefined;
    }
    this.entries.delete(sessionId);
    this.entries.set(sessionId, record);
    return record;
  }

  /** Whether a live record exists (does not affect LRU ordering). */
  has(sessionId: string): boolean {
    const record = this.entries.get(sessionId);
    if (!record) return false;
    if (this.isExpired(record, this.now())) {
      this.entries.delete(sessionId);
      return false;
    }
    return true;
  }

  delete(sessionId: string): boolean {
    return this.entries.delete(sessionId);
  }

  clear(): void {
    this.entries.clear();
  }

  /** Number of live (non-expired) records; prunes expired entries first. */
  size(): number {
    this.sweep();
    return this.entries.size;
  }

  /** Live records in least-recently-used to most-recently-used order. */
  values(): HandoffRecord[] {
    this.sweep();
    return Array.from(this.entries.values());
  }

  /** Live session ids in least-recently-used to most-recently-used order. */
  keys(): string[] {
    this.sweep();
    return Array.from(this.entries.keys());
  }
}

/** Process-wide shared handoff cache. */
export const sharedContextHandoffStore = new ContextHandoffStore();
