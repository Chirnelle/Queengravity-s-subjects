/**
 * Completion evidence for orchestrator workers.
 *
 * A worker saying "done" is not proof. Two independent signals decide whether
 * an attempt may be recorded as DONE:
 *  - the worker's own `<subagent_report>` status (Contract v1 trailer), and
 *  - for write tasks, what actually changed on disk inside `allowedPaths`.
 *
 * The baseline is taken before a task's FIRST attempt and reused by later
 * attempts, so work finished by an interrupted attempt still counts.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isChangedPathAllowed, parseSubagentReportTrailer } from '../contractV1';
import type { DagTaskNode } from './types';

export interface WorkspaceBaseline {
  version: 1;
  root: string;
  /** Display path -> `sha256:<hex>` | `stat:<size>:<mtimeMs>` | `link:<target>`. */
  files: Record<string, string>;
  /** True when the scan could not cover everything in scope. */
  truncated: boolean;
}

export interface WorkspaceChanges {
  changedPaths: string[];
  /** Hash of the changed contents; empty when nothing changed. */
  diffHash: string;
  truncated: boolean;
}

export interface EvidenceLimits {
  maxFiles?: number;
  maxHashBytes?: number;
  maxHashFileBytes?: number;
}

type EvidenceScope = Pick<DagTaskNode, 'writeDomain' | 'allowedPaths'>;

const DEFAULT_MAX_FILES = 20_000;
const DEFAULT_MAX_HASH_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_HASH_FILE_BYTES = 2 * 1024 * 1024;
/** Not walked when nested below an allowed path; still scanned when named explicitly. */
const SKIPPED_DIRS = new Set(['.git', 'node_modules']);
/** A file's mtime is racy when it changed within the same filesystem tick as the baseline. */
const RACY_WINDOW_MS = 1000;
const RACY_LARGE_FILE_BYTES = 64 * 1024;

interface HashEntry {
  hash: string;
  size?: number;
  mtimeMs?: number;
}

function formatHashEntry(hash: string, size: number, mtimeMs: number): string {
  return `sha256:${hash}|${size}|${mtimeMs}`;
}

function parseHashEntry(entry: string | undefined): HashEntry | null {
  if (!entry?.startsWith('sha256:')) return null;
  const rest = entry.slice('sha256:'.length);
  const sep = rest.indexOf('|');
  if (sep === -1) return { hash: rest };
  const hash = rest.slice(0, sep);
  const parts = rest.slice(sep + 1).split('|');
  const size = Number(parts[0]);
  const mtimeMs = Number(parts[1]);
  if (!Number.isFinite(size) || !Number.isFinite(mtimeMs)) return { hash };
  return { hash, size, mtimeMs };
}

/** Identity used for diffing: hashes compare by digest, everything else verbatim. */
function entryKey(entry: string): string {
  const hashed = parseHashEntry(entry);
  return hashed ? `sha256:${hashed.hash}` : entry;
}

function rootKey(root: string): string {
  const resolved = path.resolve(root);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function toPosix(value: string): string {
  return value.replace(/\\/g, '/');
}

function hasGlob(value: string): boolean {
  return /[*?]/.test(value);
}

function staticPrefix(pattern: string): string {
  const segments = toPosix(pattern).split('/');
  const firstGlob = segments.findIndex(hasGlob);
  if (firstGlob === -1) return pattern;
  return segments.slice(0, firstGlob).join('/') || (pattern.startsWith('/') ? '/' : '.');
}

function errorCode(error: unknown): string {
  return String((error as NodeJS.ErrnoException | null)?.code ?? '');
}

class Scanner {
  readonly files = new Map<string, string>();
  truncated = false;
  private count = 0;
  private hashedBytes = 0;
  private readonly maxFiles: number;
  private readonly maxHashBytes: number;
  private readonly maxHashFileBytes: number;
  private readonly previous: Map<string, string>;

  constructor(
    private readonly root: string,
    private readonly scope: EvidenceScope,
    previous: Record<string, string>,
    limits: EvidenceLimits,
  ) {
    this.maxFiles = limits.maxFiles ?? DEFAULT_MAX_FILES;
    this.maxHashBytes = limits.maxHashBytes ?? DEFAULT_MAX_HASH_BYTES;
    this.maxHashFileBytes = limits.maxHashFileBytes ?? DEFAULT_MAX_HASH_FILE_BYTES;
    this.previous = new Map(Object.entries(previous));
  }

  async scan(): Promise<void> {
    for (const allowed of this.scope.allowedPaths) {
      await this.visit(path.resolve(this.root, staticPrefix(allowed)), allowed);
    }
  }

  /** Report paths in the same style (absolute / relative) as the allowed path that covers them. */
  private display(abs: string, allowed: string): string {
    return toPosix(path.isAbsolute(allowed) ? abs : path.relative(this.root, abs));
  }

  private async visit(abs: string, allowed: string): Promise<void> {
    if (this.truncated) return;
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(abs);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT' && errorCode(error) !== 'ENOTDIR') this.truncated = true;
      return;
    }
    if (stat.isDirectory()) {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(abs, { withFileTypes: true });
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') this.truncated = true;
        return;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        if (entry.isDirectory() && SKIPPED_DIRS.has(entry.name)) continue;
        await this.visit(path.join(abs, entry.name), allowed);
      }
      return;
    }
    const display = this.display(abs, allowed);
    if (this.files.has(display)) return;
    if (hasGlob(allowed) && !isChangedPathAllowed(display, this.scope.writeDomain, [allowed])) return;
    if (this.count >= this.maxFiles) {
      this.truncated = true;
      return;
    }
    this.count += 1;
    const fingerprint = await this.fingerprint(abs, stat, this.previous.get(display));
    if (fingerprint) this.files.set(display, fingerprint);
  }

  private async fingerprint(abs: string, stat: fs.Stats, before?: string): Promise<string | undefined> {
    try {
      if (stat.isSymbolicLink()) return `link:${await fs.promises.readlink(abs)}`;
      const statPrint = `stat:${stat.size}:${stat.mtimeMs}`;
      if (!stat.isFile()) return statPrint;
      // Compare like with like: reuse whichever method produced the baseline entry.
      const beforeHash = parseHashEntry(before);
      const mustHash = before?.startsWith('sha256:') === true;
      const mustStat = before?.startsWith('stat:') === true;
      if (mustStat) return statPrint;
      const sameMeta =
        beforeHash?.size === stat.size && beforeHash?.mtimeMs === stat.mtimeMs ? beforeHash : null;
      if (sameMeta) {
        // Only trust mtime when it is not racy: large files, or stable by >= 1s.
        const stable = stat.size > RACY_LARGE_FILE_BYTES || Date.now() - stat.mtimeMs >= RACY_WINDOW_MS;
        if (stable) return formatHashEntry(sameMeta.hash, stat.size, stat.mtimeMs);
      }
      const withinBudget =
        stat.size <= this.maxHashFileBytes && this.hashedBytes + stat.size <= this.maxHashBytes;
      if (!withinBudget) {
        // Over cap: never read the file; fall back to size+mtime comparison.
        if (mustHash && sameMeta) return formatHashEntry(sameMeta.hash, stat.size, stat.mtimeMs);
        return statPrint;
      }
      this.hashedBytes += stat.size;
      const content = await fs.promises.readFile(abs);
      return formatHashEntry(createHash('sha256').update(content).digest('hex'), stat.size, stat.mtimeMs);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') this.truncated = true;
      return undefined;
    }
  }
}

export async function captureWorkspaceBaseline(
  root: string,
  scope: EvidenceScope,
  limits: EvidenceLimits = {},
): Promise<WorkspaceBaseline> {
  const resolved = path.resolve(root);
  const scanner = new Scanner(resolved, scope, {}, limits);
  await scanner.scan();
  return {
    version: 1,
    root: resolved,
    files: Object.fromEntries(scanner.files) as Record<string, string>,
    truncated: scanner.truncated,
  };
}

export async function diffWorkspaceBaseline(
  baseline: WorkspaceBaseline,
  scope: EvidenceScope,
  limits: EvidenceLimits = {},
): Promise<WorkspaceChanges> {
  const scanner = new Scanner(baseline.root, scope, baseline.files, limits);
  await scanner.scan();
  const truncated = baseline.truncated || scanner.truncated;
  const changes: string[] = [];
  const changedPaths: string[] = [];
  const beforeFiles = new Map<string, string>(Object.entries(baseline.files));
  const candidates = new Set<string>([...beforeFiles.keys(), ...scanner.files.keys()]);
  for (const file of [...candidates].sort()) {
    const before = beforeFiles.get(file);
    const after = scanner.files.get(file);
    if (before === after) continue;
    if (before !== undefined && after !== undefined && entryKey(before) === entryKey(after)) continue;
    // A partial scan cannot tell "deleted"/"added" apart from "not reached".
    if (truncated && (before === undefined || after === undefined)) continue;
    changedPaths.push(file);
    changes.push(`${file}\0${after === undefined ? 'deleted' : entryKey(after)}`);
  }
  return {
    changedPaths,
    diffHash:
      changes.length > 0 ? createHash('sha256').update(changes.join('\n'), 'utf8').digest('hex') : '',
    truncated,
  };
}

export function parseWorkspaceBaseline(raw: string | null | undefined, root: string): WorkspaceBaseline | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<WorkspaceBaseline> | null;
    if (!parsed || parsed.version !== 1 || typeof parsed.root !== 'string') return null;
    if (rootKey(parsed.root) !== rootKey(root)) return null;
    if (!parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) return null;
    const files: Record<string, string> = Object.create(null);
    for (const [name, value] of Object.entries(parsed.files)) {
      if (typeof value === 'string') files[name] = value;
    }
    return {
      version: 1,
      root: parsed.root,
      files,
      truncated: parsed.truncated === true,
    };
  } catch {
    return null;
  }
}

export interface CompletionReport {
  status: 'completed' | 'failed' | 'needs_input';
  summary: string;
}

const REPORT_OPEN = '<subagent_report>';

/**
 * Read the worker's explicit outcome. Tolerates malformed JSON or a missing
 * closing tag as long as a single status is readable; returns null when the
 * worker never stated an outcome.
 */
export function parseCompletionReport(text: string): CompletionReport | null {
  const open = text.lastIndexOf(REPORT_OPEN);
  if (open === -1) return null;
  const trailer = parseSubagentReportTrailer(text);
  const rawStatus =
    typeof trailer?.status === 'string'
      ? trailer.status
      : /"status"\s*:\s*"([^"]+)"/.exec(text.slice(open))?.[1];
  const status = (rawStatus ?? '').trim().toLowerCase();
  // Empty, or the prompt's own `completed|failed|needs_input` template echoed back.
  if (!status || status.includes('|')) return null;
  const summary = typeof trailer?.summary === 'string' ? trailer.summary.trim() : '';
  if (/^(?:completed|complete|done|success|succeeded)$/.test(status)) return { status: 'completed', summary };
  if (/^(?:needs[_ -]?input|blocked)$/.test(status)) return { status: 'needs_input', summary };
  return { status: 'failed', summary };
}

/** The reply without its report trailer: the text handed to dependent tasks. */
export function stripCompletionReport(text: string): string {
  const open = text.lastIndexOf(REPORT_OPEN);
  return (open === -1 ? text : text.slice(0, open)).trim();
}
