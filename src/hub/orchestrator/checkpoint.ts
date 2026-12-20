/**
 * Plan A Step 3 — Provider-agnostic checkpoint and handoff relay core.
 *
 * Deterministic helpers plus injectable filesystem persistence:
 *  - `handoff.md` is strictly three single-line entries: DONE / BLOCKER / NEXT.
 *  - `checkpoint.messages.jsonl` stores only provider-neutral message fields
 *    (`role`, `content`, `tool_calls`, `tool_call_id`, `name`) with private
 *    provider fields removed and secrets redacted.
 *  - Same model family resumes by replaying neutral messages; cross-family
 *    resumes from original task + handoff + last 3 tool results + disk tree.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { sanitizeContractText } from '../contractV1';
import {
  ORCH_TASK_SPEC_INVALID,
  ORCH_WRITE_DOMAIN_INVALID,
  OrchestratorValidationError,
  type CheckpointPaths,
  type HandoffFields,
  type HandoffIssue,
  type HandoffParseResult,
  type HandoffSource,
  type LogCompressionOutput,
  type LogCompressionRequest,
  type ModelIdentity,
  type NeutralMessageRole,
  type OrchestratorCheckpointMessage,
  type ResumeContextInput,
  type ResumeContextResult,
} from './types';

export const CHECKPOINT_MESSAGE_KEYS = [
  'role',
  'content',
  'tool_calls',
  'tool_call_id',
  'name',
] as const;

export const HANDOFF_PREFIXES = {
  done: 'DONE:',
  blocker: 'BLOCKER:',
  next: 'NEXT:',
} as const;

export const DEFAULT_RECENT_TOOL_RESULT_LIMIT = 3;
export const DEFAULT_MAX_FILE_TREE_ENTRIES = 200;
export const DEFAULT_MAX_BRIDGE_PROMPT_CHARS = 50000;

const MAX_HANDOFF_FIELD_CHARS = 500;
const MAX_COMPRESSION_LOG_CHARS = 16000;
const SAFE_TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ALLOWED_ROLES: ReadonlySet<string> = new Set(['system', 'user', 'assistant', 'tool']);

const BRIDGE_SYSTEM_PROMPT =
  'You are resuming a task after a model-family switch. Treat the handoff and recent tool results as state, inspect the current disk tree before editing, and continue from NEXT without repeating work marked DONE.';
const COMPRESSION_SYSTEM_PROMPT =
  'You compress incomplete task logs into a strict three-line handoff. Reply with exactly three lines and nothing else: DONE: ..., BLOCKER: ..., NEXT: ...';

function normalizedKeyName(key: string): string {
  return key.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
}

function isPrivateFieldKey(key: string): boolean {
  if (key.startsWith('_')) return true;
  const n = normalizedKeyName(key);
  if (!n) return false;
  if (
    [
      'reasoning',
      'reasoningcontent',
      'thoughtsignature',
      'thinking',
      'signature',
      'providermetadata',
      'providerdata',
      'providerraw',
      'providerstate',
      'providerresponse',
      'providerspecific',
      'extracontent',
      'encryptedcontent',
      'redactedthinking',
      'cachecontrol',
      'internalstate',
      'privatestate',
    ].includes(n)
  ) {
    return true;
  }
  return n.startsWith('private') || n.startsWith('internal');
}

function isSecretFieldKey(key: string): boolean {
  const n = normalizedKeyName(key);
  if (!n) return false;
  if (
    ['secret', 'token', 'password', 'passwd', 'authorization', 'cookie', 'setcookie', 'credential', 'credentials'].includes(
      n,
    )
  ) {
    return true;
  }
  const suffixes = [
    'apikey',
    'accesstoken',
    'refreshtoken',
    'localtoken',
    'authtoken',
    'sessiontoken',
    'idtoken',
    'bearertoken',
    'clientsecret',
    'secretkey',
    'privatekey',
    'password',
    'passwd',
    'encryptionkey',
    'signingkey',
    'credential',
    'authorization',
    'cookie',
  ];
  if (suffixes.some((suffix) => n.endsWith(suffix))) return true;
  return n.includes('cookie') || n.includes('apikey') || n.includes('secret') || n.includes('password');
}

/** Sanitize checkpoint text using Contract v1 redaction plus extra secret patterns. */
export function sanitizeCheckpointText(text: unknown): string {
  if (typeof text !== 'string') return '';
  const base = sanitizeContractText(text);
  return base
    .replace(/\b(authorization|cookie|set-cookie|x-api-key|proxy-authorization)\s*:\s*[^\r\n]+/gi, '$1: [REDACTED]')
    .replace(
      /\b(api[_-]?key|client[_-]?secret|private[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|local[_-]?token|auth[_-]?token|session[_-]?token|id[_-]?token|bearer[_-]?token|password|passwd|secret|token)(["']?\s*[:=]\s*["']?)([^\s"',;}\[\]]+)/gi,
      '$1$2[REDACTED]',
    )
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]');
}

function sanitizeNeutralValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null) return null;
  if (typeof value === 'string') return sanitizeCheckpointText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  if (depth >= 24) return '[truncated]';
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    const out: unknown[] = [];
    for (const item of value) {
      const clean = sanitizeNeutralValue(item, depth + 1, seen);
      if (clean !== undefined) out.push(clean);
    }
    seen.delete(value);
    return out;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (seen.has(obj)) return '[circular]';
    seen.add(obj);
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(obj)) {
      if (isPrivateFieldKey(key)) continue;
      if (isSecretFieldKey(key)) {
        out[key] = '[REDACTED]';
        continue;
      }
      const clean = sanitizeNeutralValue(item, depth + 1, seen);
      if (clean !== undefined) out[key] = clean;
    }
    seen.delete(obj);
    return out;
  }
  return undefined;
}

/**
 * Keep ONLY `{ role, content, tool_calls, tool_call_id, name }` with private
 * provider fields recursively stripped and secrets redacted.
 */
export function neutralizeCheckpointMessage(raw: unknown): OrchestratorCheckpointMessage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const roleRaw = typeof obj.role === 'string' ? obj.role.trim().toLowerCase() : '';
  if (!roleRaw || !ALLOWED_ROLES.has(roleRaw)) return null;

  const out: OrchestratorCheckpointMessage = { role: roleRaw as NeutralMessageRole };
  if ('content' in obj) {
    if (obj.content === null) {
      out.content = null;
    } else {
      const cleanContent = sanitizeNeutralValue(obj.content);
      if (cleanContent !== undefined) out.content = cleanContent;
    }
  }
  if (Array.isArray(obj.tool_calls)) {
    const calls: unknown[] = [];
    for (const call of obj.tool_calls) {
      if (call === null || call === undefined) continue;
      const clean = sanitizeNeutralValue(call);
      if (clean !== undefined) calls.push(clean);
    }
    if (calls.length > 0 || obj.tool_calls.length === 0) out.tool_calls = calls;
  }
  if (typeof obj.tool_call_id === 'string' && obj.tool_call_id.trim() !== '') {
    out.tool_call_id = sanitizeCheckpointText(obj.tool_call_id.trim());
  }
  if (typeof obj.name === 'string' && obj.name.trim() !== '') {
    out.name = sanitizeCheckpointText(obj.name.trim());
  }
  return out;
}

export function neutralizeCheckpointMessages(raw: unknown): OrchestratorCheckpointMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: OrchestratorCheckpointMessage[] = [];
  for (const item of raw) {
    const clean = neutralizeCheckpointMessage(item);
    if (clean) out.push(clean);
  }
  return out;
}

/** Alias used by callers/tests that prefer the sanitize verb. */
export function sanitizeCheckpointMessage(raw: unknown): OrchestratorCheckpointMessage | null {
  return neutralizeCheckpointMessage(raw);
}

function handoffValue(raw: unknown): string {
  let text = typeof raw === 'string' ? raw : raw === null || raw === undefined ? '' : String(raw);
  text = sanitizeCheckpointText(text).replace(/\r\n?|\n/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return 'none';
  return text.slice(0, MAX_HANDOFF_FIELD_CHARS);
}

/** Render strict three-line `handoff.md` text without a trailing newline. */
export function renderHandoff(fields: Partial<HandoffFields> | null | undefined): string {
  const f = fields && typeof fields === 'object' ? fields : {};
  return [
    `${HANDOFF_PREFIXES.done} ${handoffValue(f.done)}`,
    `${HANDOFF_PREFIXES.blocker} ${handoffValue(f.blocker)}`,
    `${HANDOFF_PREFIXES.next} ${handoffValue(f.next)}`,
  ].join('\n');
}

/** Parse strict three-line `handoff.md`. Accepts BOM/CRLF and trailing newlines. */
export function parseHandoff(raw: unknown): HandoffParseResult {
  if (typeof raw !== 'string') {
    return {
      ok: false,
      issues: [{ code: 'HANDOFF_NOT_TEXT', message: 'handoff content must be a string' }],
    };
  }
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  const issues: HandoffIssue[] = [];
  if (lines.length !== 3) {
    issues.push({
      code: 'HANDOFF_LINE_COUNT',
      message: `handoff.md must contain exactly 3 lines (DONE:/BLOCKER:/NEXT:), got ${lines.length}`,
    });
  }
  const expected: Array<[keyof HandoffFields, string]> = [
    ['done', HANDOFF_PREFIXES.done],
    ['blocker', HANDOFF_PREFIXES.blocker],
    ['next', HANDOFF_PREFIXES.next],
  ];
  const parsed: Partial<Record<keyof HandoffFields, string>> = {};
  for (let i = 0; i < Math.min(lines.length, 3); i += 1) {
    const [key, prefix] = expected[i];
    const line = lines[i].trim();
    if (!line.startsWith(prefix)) {
      issues.push({
        code: 'HANDOFF_INVALID_LINE',
        message: `handoff line ${i + 1} must start with ${prefix}`,
      });
      continue;
    }
    const value = line.slice(prefix.length).trim();
    if (!value) {
      issues.push({
        code: 'HANDOFF_VALUE_EMPTY',
        message: `handoff line ${i + 1} (${prefix}) must not be empty`,
      });
      continue;
    }
    parsed[key] = handoffValue(value);
  }
  if (issues.length > 0 || !parsed.done || !parsed.blocker || !parsed.next) {
    return { ok: false, issues };
  }
  return {
    ok: true,
    handoff: { done: parsed.done, blocker: parsed.blocker, next: parsed.next },
    issues: [],
  };
}

export function parseHandoffFields(raw: unknown): HandoffFields | null {
  const parsed = parseHandoff(raw);
  return parsed.ok && parsed.handoff ? parsed.handoff : null;
}

function lstatIfExists(filePath: string): fs.Stats | null {
  try {
    return fs.lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function assertSafeTargetPath(filePath: string): void {
  const resolved = path.resolve(filePath);
  const targetStat = lstatIfExists(resolved);
  if (targetStat && targetStat.isSymbolicLink()) {
    throw new OrchestratorValidationError(
      ORCH_WRITE_DOMAIN_INVALID,
      `Refusing to access symlink checkpoint path: ${path.basename(resolved)}`,
    );
  }
  const dirStat = lstatIfExists(path.dirname(resolved));
  if (dirStat && dirStat.isSymbolicLink()) {
    throw new OrchestratorValidationError(
      ORCH_WRITE_DOMAIN_INVALID,
      `Refusing to access symlink checkpoint directory: ${path.basename(path.dirname(resolved))}`,
    );
  }
}

function ensureDirSafe(dirPath: string): void {
  const resolved = path.resolve(dirPath);
  const existing = lstatIfExists(resolved);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new OrchestratorValidationError(
        ORCH_WRITE_DOMAIN_INVALID,
        `Checkpoint directory is not a safe directory: ${path.basename(resolved)}`,
      );
    }
    return;
  }
  assertSafeTargetPath(path.dirname(resolved));
  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  const created = lstatIfExists(resolved);
  if (!created || created.isSymbolicLink() || !created.isDirectory()) {
    throw new OrchestratorValidationError(
      ORCH_WRITE_DOMAIN_INVALID,
      `Failed to create safe checkpoint directory: ${path.basename(resolved)}`,
    );
  }
}

function atomicWriteTextFile(filePath: string, content: string): void {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  ensureDirSafe(dir);
  assertSafeTargetPath(resolved);
  const tmp = path.join(
    dir,
    `.${path.basename(resolved)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, resolved);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore cleanup failure */
    }
    throw err;
  }
}

function readTextFileIfExists(filePath: string): string | null {
  const resolved = path.resolve(filePath);
  assertSafeTargetPath(resolved);
  try {
    return fs.readFileSync(resolved, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function assertSafeTaskId(taskId: unknown): string {
  if (typeof taskId !== 'string' || !SAFE_TASK_ID.test(taskId) || taskId.includes('..')) {
    throw new OrchestratorValidationError(
      ORCH_TASK_SPEC_INVALID,
      `Unsafe taskId for checkpoint: ${String(taskId)}`,
    );
  }
  return taskId;
}

/** Resolve `<tasksRoot>/<taskId>/{handoff.md,checkpoint.messages.jsonl}` safely. */
export function getCheckpointPaths(tasksRoot: string, taskId: string): CheckpointPaths {
  if (typeof tasksRoot !== 'string' || tasksRoot.trim() === '') {
    throw new OrchestratorValidationError(ORCH_TASK_SPEC_INVALID, 'tasksRoot is required');
  }
  const safeTaskId = assertSafeTaskId(taskId);
  const root = path.resolve(tasksRoot);
  const taskDir = path.resolve(root, safeTaskId);
  if (taskDir !== root && !taskDir.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`)) {
    throw new OrchestratorValidationError(
      ORCH_TASK_SPEC_INVALID,
      `Task checkpoint path escapes tasksRoot: ${safeTaskId}`,
    );
  }
  return {
    taskDir,
    handoffFile: path.join(taskDir, 'handoff.md'),
    checkpointFile: path.join(taskDir, 'checkpoint.messages.jsonl'),
  };
}

export function serializeCheckpointJsonl(messages: unknown[]): string {
  const neutral = neutralizeCheckpointMessages(messages);
  if (neutral.length === 0) return '';
  return `${neutral.map((message) => JSON.stringify(message)).join('\n')}\n`;
}

export function parseCheckpointJsonl(raw: unknown): OrchestratorCheckpointMessage[] {
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  const out: OrchestratorCheckpointMessage[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const clean = neutralizeCheckpointMessage(JSON.parse(trimmed));
      if (clean) out.push(clean);
    } catch {
      /* skip malformed/corrupt JSONL line */
    }
  }
  return out;
}

export function writeCheckpointFile(filePath: string, messages: unknown[]): void {
  atomicWriteTextFile(filePath, serializeCheckpointJsonl(messages));
}

export function appendCheckpointFile(filePath: string, messages: unknown[]): void {
  const neutral = neutralizeCheckpointMessages(messages);
  if (neutral.length === 0) return;
  const resolved = path.resolve(filePath);
  ensureDirSafe(path.dirname(resolved));
  assertSafeTargetPath(resolved);
  const payload = `${neutral.map((message) => JSON.stringify(message)).join('\n')}\n`;
  fs.appendFileSync(resolved, payload, { encoding: 'utf8', mode: 0o600 });
}

export function readCheckpointFile(filePath: string): OrchestratorCheckpointMessage[] {
  const raw = readTextFileIfExists(filePath);
  return raw === null ? [] : parseCheckpointJsonl(raw);
}

export function writeHandoffFile(filePath: string, fields: Partial<HandoffFields>): void {
  atomicWriteTextFile(filePath, renderHandoff(fields));
}

export function readHandoffFile(filePath: string): HandoffParseResult | null {
  const raw = readTextFileIfExists(filePath);
  return raw === null ? null : parseHandoff(raw);
}

export function writeTaskHandoff(
  tasksRoot: string,
  taskId: string,
  fields: Partial<HandoffFields>,
): string {
  const paths = getCheckpointPaths(tasksRoot, taskId);
  writeHandoffFile(paths.handoffFile, fields);
  return paths.handoffFile;
}

export function readTaskHandoff(tasksRoot: string, taskId: string): HandoffParseResult | null {
  const paths = getCheckpointPaths(tasksRoot, taskId);
  return readHandoffFile(paths.handoffFile);
}

export function writeTaskCheckpoint(tasksRoot: string, taskId: string, messages: unknown[]): string {
  const paths = getCheckpointPaths(tasksRoot, taskId);
  writeCheckpointFile(paths.checkpointFile, messages);
  return paths.checkpointFile;
}

export function appendTaskCheckpoint(tasksRoot: string, taskId: string, messages: unknown[]): void {
  const paths = getCheckpointPaths(tasksRoot, taskId);
  appendCheckpointFile(paths.checkpointFile, messages);
}

export function readTaskCheckpoint(tasksRoot: string, taskId: string): OrchestratorCheckpointMessage[] {
  const paths = getCheckpointPaths(tasksRoot, taskId);
  return readCheckpointFile(paths.checkpointFile);
}

function rawFamilyText(input: string | ModelIdentity | null | undefined): string {
  if (typeof input === 'string') return input;
  if (input && typeof input === 'object') {
    const family = input.modelFamily || input.modelId || input.providerId || '';
    return typeof family === 'string' ? family : '';
  }
  return '';
}

/** Normalize a model identity to a provider/channel-agnostic model family. */
export function normalizeModelFamily(input: string | ModelIdentity | null | undefined): string {
  let value = rawFamilyText(input).trim().toLowerCase();
  if (!value) return '';
  const slash = value.lastIndexOf('/');
  if (slash >= 0) value = value.slice(slash + 1);
  value = value.replace(/:(?:free|latest|beta|alpha|preview)$/i, '');
  value = value.replace(/@\d{8}$/i, '');
  value = value.replace(/[-_]?(?:20\d{2}[-_]?\d{2}[-_]?\d{2})$/i, '');
  value = value.replace(/[-_]?latest$/i, '');
  value = value.replace(/[._\s]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return value;
}

export function isSameModelFamily(
  source: string | ModelIdentity | null | undefined,
  target: string | ModelIdentity | null | undefined,
): boolean {
  const a = normalizeModelFamily(source);
  const b = normalizeModelFamily(target);
  return Boolean(a) && a === b;
}

export function normalizeDiskTree(
  input: string[] | string | null | undefined,
  maxEntries: number = DEFAULT_MAX_FILE_TREE_ENTRIES,
): string[] {
  const rawItems: unknown[] = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/\r?\n/)
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawItems) {
    if (typeof item !== 'string') continue;
    const firstLine = sanitizeCheckpointText(item).split(/\r?\n/)[0] || '';
    const clean = firstLine
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\.\//, '')
      .replace(/\/+$/, '');
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  out.sort((a, b) => a.localeCompare(b));
  const limit = Math.max(0, Math.floor(Number.isFinite(maxEntries) ? maxEntries : DEFAULT_MAX_FILE_TREE_ENTRIES));
  return out.slice(0, limit);
}

function isToolResultMessage(message: OrchestratorCheckpointMessage): boolean {
  if (message.role === 'tool') return true;
  if (Array.isArray(message.content)) {
    return message.content.some(
      (part) =>
        Boolean(part) &&
        typeof part === 'object' &&
        !Array.isArray(part) &&
        String((part as Record<string, unknown>).type || '') === 'tool_result',
    );
  }
  return false;
}

function stringifyBridgeValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null) return 'null';
  if (value === undefined) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function messageContentForBridge(message: OrchestratorCheckpointMessage): string {
  const content = stringifyBridgeValue(message.content);
  if (content !== '') return content;
  if (message.tool_calls && message.tool_calls.length > 0) {
    return `tool_calls: ${stringifyBridgeValue(message.tool_calls)}`;
  }
  return '(empty)';
}

function formatMessageForLog(message: OrchestratorCheckpointMessage, index: number): string {
  const meta = [`#${index + 1}`, message.role];
  if (message.name) meta.push(`name=${message.name}`);
  if (message.tool_call_id) meta.push(`tool_call_id=${message.tool_call_id}`);
  const body = messageContentForBridge(message);
  const calls =
    message.tool_calls && message.tool_calls.length > 0
      ? `\ntool_calls: ${stringifyBridgeValue(message.tool_calls)}`
      : '';
  return `[${meta.join(' ')}]\n${body}${calls}`;
}

function clampRecentLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_RECENT_TOOL_RESULT_LIMIT;
  return Math.min(50, Math.max(0, Math.floor(value)));
}

/** Derive a deterministic three-line handoff when handoff.md is absent. */
export function deriveMechanicalHandoff(messages: unknown[]): HandoffFields {
  const neutral = neutralizeCheckpointMessages(messages);
  let lastAssistant: OrchestratorCheckpointMessage | undefined;
  let lastTool: OrchestratorCheckpointMessage | undefined;
  for (let i = neutral.length - 1; i >= 0; i -= 1) {
    const msg = neutral[i];
    if (!lastAssistant && msg.role === 'assistant' && messageContentForBridge(msg).trim() !== '') {
      lastAssistant = msg;
    }
    if (!lastTool && isToolResultMessage(msg)) lastTool = msg;
    if (lastAssistant && lastTool) break;
  }
  const snippet = (msg: OrchestratorCheckpointMessage): string =>
    messageContentForBridge(msg).replace(/\s+/g, ' ').trim().slice(0, 160);
  const done = lastAssistant
    ? `Mechanically recovered latest assistant progress: ${snippet(lastAssistant)}`
    : 'No completed step recorded in incomplete logs';
  const blocker = 'Unknown (handoff.md missing; compressed mechanically from incomplete logs)';
  const next = lastTool
    ? `Inspect latest tool result and continue: ${snippet(lastTool)}`
    : 'Inspect current disk state and continue remaining work';
  return {
    done: handoffValue(done),
    blocker: handoffValue(blocker),
    next: handoffValue(next),
  };
}

export function buildLogCompressionRequest(
  originalTask: string,
  messages: unknown[],
  fileTree: string[] = [],
): LogCompressionRequest {
  const neutral = neutralizeCheckpointMessages(messages);
  const blocks = neutral.map((message, index) => formatMessageForLog(message, index));
  let logText = blocks.join('\n\n');
  let truncated = false;
  if (logText.length > MAX_COMPRESSION_LOG_CHARS) {
    logText = logText.slice(-MAX_COMPRESSION_LOG_CHARS);
    truncated = true;
  }
  const treeSection = fileTree.length > 0 ? fileTree.join('\n') : '(empty)';
  const prompt = [
    'Compress the incomplete task log into exactly three single-line entries and nothing else.',
    'Required format:\nDONE: <completed work>\nBLOCKER: <current blocker or none>\nNEXT: <single next action>',
    `## Original task\n${sanitizeCheckpointText(originalTask).trim() || '(not provided)'}`,
    `## Incomplete log${truncated ? ' (tail; truncated)' : ''}\n${logText || '(none)'}`,
    `## Current disk file tree\n${treeSection}`,
  ].join('\n\n');
  const userPrompt = sanitizeCheckpointText(prompt);
  return {
    originalTask: sanitizeCheckpointText(originalTask).trim(),
    prompt: userPrompt,
    messages: [
      { role: 'system', content: COMPRESSION_SYSTEM_PROMPT },
      { role: 'user', content: userPrompt },
    ],
    sourceMessageCount: neutral.length,
    truncated,
  };
}

interface CrossFamilyPromptInput {
  originalTask: string;
  handoff: HandoffFields;
  handoffSource: HandoffSource;
  recentToolResults: OrchestratorCheckpointMessage[];
  fileTree: string[];
  maxPromptChars?: number;
}

function buildCrossFamilyPrompt(input: CrossFamilyPromptInput): string {
  const sections: string[] = [];
  sections.push(
    'Resume this task after a model-family switch. Use the handoff, recent tool results, and current disk file tree below. Inspect the current workspace before editing and continue from NEXT; do not repeat work already marked DONE.',
  );
  sections.push(`## Original task\n${sanitizeCheckpointText(input.originalTask).trim() || '(not provided)'}`);
  let handoffSection = `## Handoff (handoff.md)\n${renderHandoff(input.handoff)}`;
  if (input.handoffSource === 'compressed') {
    handoffSection += '\nNote: handoff was synthesized from incomplete logs by a log compressor.';
  } else if (input.handoffSource === 'mechanical_fallback') {
    handoffSection +=
      '\nNote: handoff.md was missing; this mechanical fallback was derived from incomplete logs and should be verified against the disk.';
  }
  sections.push(handoffSection);
  const toolBlocks = input.recentToolResults.map((message, index) => {
    const labels = [`Recent tool result ${index + 1}`, message.role];
    if (message.name) labels.push(`name=${message.name}`);
    if (message.tool_call_id) labels.push(`tool_call_id=${message.tool_call_id}`);
    return `### ${labels.join(' | ')}\n${messageContentForBridge(message)}`;
  });
  sections.push(
    `## Recent tool results (last ${input.recentToolResults.length})\n${
      toolBlocks.length > 0 ? toolBlocks.join('\n\n') : '(none)'
    }`,
  );
  sections.push(
    `## Current disk file tree\n${input.fileTree.length > 0 ? input.fileTree.join('\n') : '(empty)'}`,
  );
  let prompt = sections.join('\n\n');
  const maxChars = Math.max(
    1000,
    Math.floor(
      typeof input.maxPromptChars === 'number' && Number.isFinite(input.maxPromptChars)
        ? input.maxPromptChars
        : DEFAULT_MAX_BRIDGE_PROMPT_CHARS,
    ),
  );
  if (prompt.length > maxChars) {
    prompt = `${prompt.slice(0, Math.max(0, maxChars - 40))}\n…[bridge prompt truncated]`;
  }
  return prompt;
}

function parseHandoffInput(input: ResumeContextInput): {
  handoff: HandoffFields | null;
  source: HandoffSource;
} {
  if (input.handoffFields && typeof input.handoffFields === 'object' && !Array.isArray(input.handoffFields)) {
    const parsed = parseHandoff(renderHandoff(input.handoffFields));
    if (parsed.ok && parsed.handoff) return { handoff: parsed.handoff, source: 'provided' };
  }
  if (typeof input.handoffText === 'string' && input.handoffText.trim() !== '') {
    const parsed = parseHandoff(input.handoffText);
    if (parsed.ok && parsed.handoff) return { handoff: parsed.handoff, source: 'provided' };
  }
  if (typeof input.compressionHandoffText === 'string' && input.compressionHandoffText.trim() !== '') {
    const parsed = parseHandoff(input.compressionHandoffText);
    if (parsed.ok && parsed.handoff) return { handoff: parsed.handoff, source: 'compressed' };
  }
  return { handoff: null, source: 'missing' };
}

/**
 * Build a deterministic relay plan:
 *  - Same model family: replay neutral checkpoint messages unchanged.
 *  - Cross model family: compose original task + handoff + last 3 tool results + disk tree.
 *  - Missing handoff on cross-family: mark `needsLogCompression` with a cheap/local
 *    compressor request plus a mechanical 3-line fallback for immediate safety.
 */
export function buildResumeContext(input: ResumeContextInput): ResumeContextResult {
  if (!input || typeof input !== 'object') {
    throw new OrchestratorValidationError(ORCH_TASK_SPEC_INVALID, 'ResumeContextInput is required');
  }
  const neutralMessages = neutralizeCheckpointMessages(input.messages);
  const originalTask = sanitizeCheckpointText(typeof input.originalTask === 'string' ? input.originalTask : '').trim();
  const sourceFamily = normalizeModelFamily(input.fromModel);
  const targetFamily = normalizeModelFamily(input.toModel);
  const sameModelFamily = isSameModelFamily(input.fromModel, input.toModel);
  const fileTree = normalizeDiskTree(input.diskTree, input.maxFileTreeEntries);
  const recentLimit = clampRecentLimit(input.recentToolResultLimit);
  const recentToolResults =
    recentLimit === 0
      ? []
      : neutralMessages.filter(isToolResultMessage).slice(-recentLimit);
  const handoffInfo = parseHandoffInput(input);

  if (sameModelFamily) {
    return {
      strategy: 'same_family_replay',
      sameModelFamily: true,
      sourceFamily,
      targetFamily,
      originalTask,
      handoff: handoffInfo.handoff,
      handoffSource: handoffInfo.source,
      needsLogCompression: false,
      messages: neutralMessages,
      recentToolResults,
      fileTree,
    };
  }

  let handoff = handoffInfo.handoff;
  let handoffSource = handoffInfo.source;
  let needsLogCompression = false;
  let logCompression: LogCompressionRequest | undefined;
  if (!handoff) {
    needsLogCompression = true;
    handoff = deriveMechanicalHandoff(neutralMessages);
    handoffSource = 'mechanical_fallback';
    logCompression = buildLogCompressionRequest(originalTask, neutralMessages, fileTree);
  }
  const prompt = buildCrossFamilyPrompt({
    originalTask,
    handoff,
    handoffSource,
    recentToolResults,
    fileTree,
    maxPromptChars: input.maxPromptChars,
  });
  const messages: OrchestratorCheckpointMessage[] = [
    { role: 'system', content: BRIDGE_SYSTEM_PROMPT },
    { role: 'user', content: prompt },
  ];
  return {
    strategy: needsLogCompression ? 'cross_family_compress_logs' : 'cross_family_bridge',
    sameModelFamily: false,
    sourceFamily,
    targetFamily,
    originalTask,
    handoff,
    handoffSource,
    needsLogCompression,
    ...(logCompression ? { logCompression } : {}),
    messages,
    recentToolResults,
    fileTree,
  };
}

export type LogCompressor = (
  request: LogCompressionRequest,
) => Promise<LogCompressionOutput> | LogCompressionOutput;

function normalizeModelHandoffCandidate(raw: string): string | null {
  const direct = parseHandoff(raw);
  if (direct.ok && direct.handoff) return renderHandoff(direct.handoff);
  const lines = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  const picked: string[] = [];
  for (const prefix of [HANDOFF_PREFIXES.done, HANDOFF_PREFIXES.blocker, HANDOFF_PREFIXES.next]) {
    const found = lines.find((line) => line.trim().startsWith(prefix));
    if (!found) return null;
    picked.push(found.trim());
  }
  const assembled = picked.join('\n');
  const parsed = parseHandoff(assembled);
  return parsed.ok && parsed.handoff ? renderHandoff(parsed.handoff) : null;
}

function extractHandoffTextFromModelOutput(output: LogCompressionOutput): string | null {
  if (typeof output === 'string') return normalizeModelHandoffCandidate(output);
  if (!output || typeof output !== 'object' || Array.isArray(output)) return null;
  const obj = output as Record<string, unknown>;
  if (typeof obj.handoffText === 'string') {
    const candidate = normalizeModelHandoffCandidate(obj.handoffText);
    if (candidate) return candidate;
  }
  if (obj.handoff && typeof obj.handoff === 'object' && !Array.isArray(obj.handoff)) {
    const candidate = normalizeModelHandoffCandidate(renderHandoff(obj.handoff as Partial<HandoffFields>));
    if (candidate) return candidate;
  }
  if ('done' in obj || 'blocker' in obj || 'next' in obj) {
    const candidate = normalizeModelHandoffCandidate(renderHandoff(obj as Partial<HandoffFields>));
    if (candidate) return candidate;
  }
  if (typeof obj.summary === 'string') {
    const candidate = normalizeModelHandoffCandidate(obj.summary);
    if (candidate) return candidate;
  }
  return null;
}

/**
 * Async relay with a cheap/local log compressor hook. When cross-family relay
 * has no valid handoff.md, invoke `compressLogs` with the bounded request, parse
 * its strict 3-line handoff, then rebuild the bridge prompt. Failures keep the
 * deterministic mechanical fallback and record a sanitized compressionError.
 */
export async function buildResumeContextWithCompressor(
  input: ResumeContextInput,
  compressLogs?: LogCompressor,
): Promise<ResumeContextResult> {
  const base = buildResumeContext(input);
  if (!base.needsLogCompression || !base.logCompression || typeof compressLogs !== 'function') {
    return base;
  }
  const request = base.logCompression;
  try {
    const output = await compressLogs(request);
    const handoffText = extractHandoffTextFromModelOutput(output);
    if (!handoffText) {
      return {
        ...base,
        compressionAttempted: true,
        compressionError: 'Log compressor did not return a valid 3-line handoff (DONE:/BLOCKER:/NEXT:)',
      };
    }
    const rebuilt = buildResumeContext({
      ...input,
      handoffText: null,
      compressionHandoffText: handoffText,
    });
    if (!rebuilt.handoff || rebuilt.handoffSource !== 'compressed') {
      return {
        ...base,
        compressionAttempted: true,
        compressionError: 'Compressed handoff failed validation',
      };
    }
    return {
      ...rebuilt,
      compressionAttempted: true,
      handoffSource: 'compressed',
      needsLogCompression: false,
      logCompression: request,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ...base,
      compressionAttempted: true,
      compressionError: sanitizeCheckpointText(message).slice(0, 300),
    };
  }
}
