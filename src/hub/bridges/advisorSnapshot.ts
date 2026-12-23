/**
 * REQ-010 — Deterministic workspace snapshot hash + sanitized-safe workspace evidence.
 *
 * Snapshot hash contract (§4.2 / §6):
 *   sha256("agy-snap-v1\n" + git HEAD + "\n" + sorted status rel + size + mtime)
 * Excludes `docs/planning/` and `.orchestrator/`. Non-git workspaces degrade to
 * a bounded manifest hash (writeDomain when provided, otherwise workspace root).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface WorkspaceDirtySummary {
  count: number;
  files: string[];
}

export interface WorkspacePlanningDigest {
  brief: string | null;
  currentPhase: string | null;
}

export interface WorkspaceEvidence {
  snapshotHash: string;
  gitBranch: string | null;
  gitHeadShort: string | null;
  dirtySummary: WorkspaceDirtySummary;
  planningDigest: WorkspacePlanningDigest;
}

const SNAPSHOT_EXCLUDED_PREFIXES = ['docs/planning/', '.orchestrator/'];
const SNAPSHOT_EXCLUDED_ROOTS = new Set(['docs/planning', '.orchestrator']);
const MAX_DIRTY_SUMMARY_FILES = 20;
const MAX_PLANNING_EXCERPT_CHARS = 800;
const MAX_MANIFEST_FILES = 500;

function toPosixRel(rel: string): string {
  return rel.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function isExcludedFromSnapshot(rel: string): boolean {
  const norm = toPosixRel(rel);
  if (!norm) return true;
  if (SNAPSHOT_EXCLUDED_ROOTS.has(norm)) return true;
  return SNAPSHOT_EXCLUDED_PREFIXES.some((prefix) => norm.startsWith(prefix));
}

function runGit(workspacePath: string, args: string[]): string | null {
  try {
    const out = execFileSync('git', args, {
      cwd: workspacePath,
      encoding: 'utf8',
      timeout: 2500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 4 * 1024 * 1024,
    });
    return typeof out === 'string' ? out : null;
  } catch {
    return null;
  }
}

function parsePorcelainZ(raw: string): Array<{ rel: string; status: string }> {
  const tokens = raw.split('\0');
  const out: Array<{ rel: string; status: string }> = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const status = token.slice(0, 2);
    const rel = toPosixRel(token.slice(3));
    if (rel) out.push({ rel, status });
    if (status.includes('R') || status.includes('C')) {
      // Rename/copy entries carry an extra NUL-separated source-path token.
      i += 1;
    }
  }
  return out;
}

function fileFingerprint(absPath: string): { size: number; mtime: number; link: string } {
  try {
    const st = fs.lstatSync(absPath);
    if (st.isSymbolicLink()) {
      let target = '';
      try {
        target = fs.readlinkSync(absPath);
      } catch {
        /* ignore */
      }
      return { size: 0, mtime: 0, link: `link:${target}` };
    }
    return { size: st.size, mtime: Math.floor(st.mtimeMs), link: '' };
  } catch {
    // Deleted/missing working-tree entry: deterministic tombstone.
    return { size: 0, mtime: 0, link: '' };
  }
}

function normalizeRelativeDomain(domain: string | undefined): string | undefined {
  if (typeof domain !== 'string') return undefined;
  const cleaned = domain.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!cleaned || cleaned === '.') return '.';
  if (cleaned.includes('\0') || cleaned.startsWith('/') || /^[a-zA-Z]:/.test(cleaned)) return undefined;
  if (cleaned.split('/').includes('..')) return undefined;
  return cleaned;
}

function collectManifestFiles(root: string, relDomain?: string): string[] {
  const out: string[] = [];
  const start = relDomain && relDomain !== '.' ? path.resolve(root, relDomain) : root;
  const relCheck = path.relative(root, start);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) return out;
  const walk = (absDir: string): void => {
    if (out.length >= MAX_MANIFEST_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of entries) {
      if (out.length >= MAX_MANIFEST_FILES) break;
      if (d.name === '.git' || d.name === 'node_modules' || d.name === 'dist' || d.name === '.next') continue;
      const abs = path.join(absDir, d.name);
      const rel = toPosixRel(path.relative(root, abs));
      if (isExcludedFromSnapshot(rel)) continue;
      let st: fs.Stats;
      try {
        st = fs.lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        let target = '';
        try {
          target = fs.readlinkSync(abs);
        } catch {
          /* ignore */
        }
        out.push(`${rel}\tSymlink\t0\t0\t${target}`);
        continue;
      }
      if (st.isDirectory()) {
        walk(abs);
      } else if (st.isFile()) {
        out.push(`${rel}\tFile\t${st.size}\t${Math.floor(st.mtimeMs)}`);
      }
    }
  };
  walk(start);
  return out;
}

/**
 * Compute a deterministic SHA-256 workspace snapshot hash.
 * Returns null when the workspace path does not exist / is not a directory.
 */
export function computeWorkspaceSnapshotHash(
  workspacePath: string,
  opts: { writeDomain?: string } = {},
): string | null {
  const root = path.resolve(workspacePath);
  try {
    if (!fs.statSync(root).isDirectory()) return null;
  } catch {
    return null;
  }

  const headRaw = runGit(root, ['rev-parse', 'HEAD']);
  const statusRaw = headRaw !== null ? runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']) : null;
  if (headRaw !== null && statusRaw !== null) {
    const entries = parsePorcelainZ(statusRaw)
      .filter((entry) => !isExcludedFromSnapshot(entry.rel))
      .map((entry) => {
        const abs = path.join(root, ...entry.rel.split('/'));
        const fp = fileFingerprint(abs);
        return `${entry.rel}\t${fp.size}\t${fp.mtime}\t${fp.link}`;
      })
      .sort();
    const material = `agy-snap-v1\n${headRaw.trim()}\n${entries.join('\n')}`;
    return createHash('sha256').update(material, 'utf8').digest('hex');
  }

  const domain = normalizeRelativeDomain(opts.writeDomain) ?? '.';
  const manifest = collectManifestFiles(root, domain).sort();
  const material = `agy-snap-v1-manifest\n${domain}\n${manifest.join('\n')}`;
  return createHash('sha256').update(material, 'utf8').digest('hex');
}

function readPlanningExcerpt(root: string, relPath: string): string | null {
  try {
    const abs = path.join(root, ...relPath.split('/'));
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const raw = fs.readFileSync(abs, 'utf8');
    return raw.slice(0, MAX_PLANNING_EXCERPT_CHARS);
  } catch {
    return null;
  }
}

/**
 * Collect read-only workspace evidence for BossFacts.
 * Returned strings may contain raw workspace planning text; `buildBossFacts`
 * applies redaction + size trimming before anything leaves the Hub.
 */
export function collectWorkspaceEvidence(
  workspacePath: string,
  opts: { snapshotHash?: string | null } = {},
): WorkspaceEvidence {
  const root = path.resolve(workspacePath);
  const snapshotHash = opts.snapshotHash ?? computeWorkspaceSnapshotHash(root) ?? '';
  const branch = runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const headShort = runGit(root, ['rev-parse', '--short', 'HEAD']);
  const statusRaw = runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);

  let dirtySummary: WorkspaceDirtySummary = { count: 0, files: [] };
  if (statusRaw !== null) {
    const entries = parsePorcelainZ(statusRaw).filter((entry) => !isExcludedFromSnapshot(entry.rel));
    const unique = Array.from(new Set(entries.map((entry) => entry.rel)));
    dirtySummary = {
      count: entries.length,
      files: unique.slice(0, MAX_DIRTY_SUMMARY_FILES),
    };
  }

  return {
    snapshotHash,
    gitBranch: branch && branch.trim() ? branch.trim() : null,
    gitHeadShort: headShort && headShort.trim() ? headShort.trim() : null,
    dirtySummary,
    planningDigest: {
      brief: readPlanningExcerpt(root, 'docs/planning/00_PROJECT_BRIEF.md'),
      currentPhase: readPlanningExcerpt(root, 'docs/planning/01_CURRENT_PHASE.md'),
    },
  };
}

export function computeWorkspaceId(workspacePath: string): string {
  const normalized = path.resolve(workspacePath);
  return `ws_${createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 12)}`;
}
