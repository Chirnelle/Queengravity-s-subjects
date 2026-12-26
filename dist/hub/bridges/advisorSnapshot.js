"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.computeWorkspaceSnapshotHash = computeWorkspaceSnapshotHash;
exports.collectWorkspaceEvidence = collectWorkspaceEvidence;
exports.canonicalWorkspacePath = canonicalWorkspacePath;
exports.computeWorkspaceId = computeWorkspaceId;
exports.computeLegacyWorkspaceId = computeLegacyWorkspaceId;
/**
 * REQ-010 — Workspace snapshot hash + sanitized-safe workspace evidence.
 *
 * Snapshot hash contract — must stay identical to Ask-Neon
 * `daemon/snapshot_manager.py` (SnapshotManager.capture_snapshot). The daemon
 * stamps each directive with its own hash and the Hub re-checks it, so both
 * sides must produce the same value for the same working tree:
 *   - entries come from `git status --porcelain=v1 -z` (untracked directories
 *     expanded via `git ls-files --others --exclude-standard`), sorted by path;
 *   - each entry is the line `<path>|<status>|<staged blob sha or "">|<working sha256 or "">`;
 *   - snapshot = sha256(lines joined by "\n", utf-8);
 *   - working sha256: regular file -> sha256(bytes); symlink -> sha256("symlink:" + target);
 *     submodule -> sha256("gitlink:" + HEAD); deleted or missing -> "".
 * Only a Git repository root is accepted (as in Ask-Neon); anything else returns
 * null, which fails closed for write directives. HEAD and mtimes are not hashed,
 * so `touch` or an editor re-save with identical content does not drift.
 * Cross-language vectors: src/__tests__/advisor-snapshot-hash.test.ts.
 *
 * Workspace evidence (BossFacts) keeps its own dirty-summary and planning digest.
 */
const node_child_process_1 = require("node:child_process");
const node_crypto_1 = require("node:crypto");
const fs = __importStar(require("node:fs"));
const os = __importStar(require("node:os"));
const path = __importStar(require("node:path"));
const SNAPSHOT_EXCLUDED_PREFIXES = ['docs/planning/', '.orchestrator/'];
const SNAPSHOT_EXCLUDED_ROOTS = new Set(['docs/planning', '.orchestrator']);
const MAX_DIRTY_SUMMARY_FILES = 20;
const MAX_PLANNING_EXCERPT_CHARS = 800;
// Same ceiling as Ask-Neon's SnapshotManager._run_git.
const SNAPSHOT_GIT_TIMEOUT_MS = 15000;
const SNAPSHOT_GIT_MAX_BUFFER = 64 * 1024 * 1024;
function toPosixRel(rel) {
    return rel.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}
function isExcludedFromSnapshot(rel) {
    const norm = toPosixRel(rel);
    if (!norm)
        return true;
    if (SNAPSHOT_EXCLUDED_ROOTS.has(norm))
        return true;
    return SNAPSHOT_EXCLUDED_PREFIXES.some((prefix) => norm.startsWith(prefix));
}
function runGit(workspacePath, args) {
    try {
        const out = (0, node_child_process_1.execFileSync)('git', args, {
            cwd: workspacePath,
            encoding: 'utf8',
            timeout: 2500,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'ignore'],
            maxBuffer: 4 * 1024 * 1024,
        });
        return typeof out === 'string' ? out : null;
    }
    catch {
        return null;
    }
}
function parsePorcelainZ(raw) {
    const tokens = raw.split('\0');
    const out = [];
    for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i];
        if (!token || token.length < 4)
            continue;
        const status = token.slice(0, 2);
        const rel = toPosixRel(token.slice(3));
        if (rel)
            out.push({ rel, status });
        if (status.includes('R') || status.includes('C')) {
            // Rename/copy entries carry an extra NUL-separated source-path token.
            i += 1;
        }
    }
    return out;
}
// ───────────────────────── snapshot hash (Ask-Neon parity) ─────────────────────────
/** Git call with Ask-Neon's flags. Returns raw bytes, or null on any failure. */
function runGitBytes(cwd, args) {
    try {
        return (0, node_child_process_1.execFileSync)('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', ...args], {
            cwd,
            encoding: 'buffer',
            env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: SNAPSHOT_GIT_TIMEOUT_MS,
            windowsHide: true,
            maxBuffer: SNAPSHOT_GIT_MAX_BUFFER,
        });
    }
    catch {
        return null;
    }
}
/** Split NUL-separated git output into raw tokens (kept as bytes). */
function splitNul(raw) {
    const out = [];
    let start = 0;
    for (let i = 0; i <= raw.length; i += 1) {
        if (i === raw.length || raw[i] === 0) {
            out.push(raw.subarray(start, i));
            start = i + 1;
        }
    }
    return out;
}
/** Mirrors Ask-Neon `_decode_git_path`: utf-8 with replacement, backslashes to slashes. */
function decodeGitPath(raw) {
    return raw.toString('utf8').replace(/\\/g, '/');
}
/** Byte-wise UTF-8 order equals Python's str sort order (code points). */
function compareUtf8(a, b) {
    return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}
function sha256Hex(data) {
    return (0, node_crypto_1.createHash)('sha256').update(data).digest('hex');
}
function sha256FileHex(abs) {
    const hash = (0, node_crypto_1.createHash)('sha256');
    const fd = fs.openSync(abs, 'r');
    try {
        const buf = Buffer.alloc(65536);
        for (;;) {
            const n = fs.readSync(fd, buf, 0, buf.length, null);
            if (n === 0)
                break;
            hash.update(buf.subarray(0, n));
        }
    }
    finally {
        fs.closeSync(fd);
    }
    return hash.digest('hex');
}
function normCase(p) {
    return process.platform === 'win32' ? p.toLowerCase() : p;
}
function isWithin(child, parent) {
    const rel = path.relative(normCase(parent), normCase(child));
    if (rel === '')
        return true;
    return rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel);
}
/** Mirrors `validate_relative_path`: rejects empty, absolute, drive-qualified and traversal paths. */
function validateRelativePath(rel) {
    if (!rel.trim() || rel.includes('\0'))
        return null;
    const normalized = rel.replace(/\\/g, '/');
    if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized))
        return null;
    const parts = normalized.split('/');
    if (parts.some((part) => part === '' || part === '.' || part === '..'))
        return null;
    return parts.join('/');
}
/** Mirrors `_require_git_root`: the workspace must be the repository top level. */
function resolveGitRoot(root) {
    const top = runGitBytes(root, ['rev-parse', '--show-toplevel']);
    if (top === null)
        return null;
    try {
        const toplevel = fs.realpathSync.native(top.toString('utf8').trim());
        return normCase(toplevel) === normCase(root) ? root : null;
    }
    catch {
        return null;
    }
}
/** Untracked directories show as `dir/`; expand them to the files git would track. */
function expandUntrackedDir(root, dirPath) {
    const raw = runGitBytes(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', dirPath]);
    if (raw === null)
        return null;
    const out = [];
    for (const token of splitNul(raw)) {
        if (token.length === 0)
            continue;
        const p = decodeGitPath(token);
        if (p.endsWith('/'))
            continue;
        out.push({ path: p, status: '??' });
    }
    return out;
}
/** Mirrors `_read_porcelain_entries`: parse, expand untracked dirs, dedupe, sort. */
function readStatusEntries(root) {
    const raw = runGitBytes(root, ['status', '--porcelain=v1', '-z']);
    if (raw === null)
        return null;
    const tokens = splitNul(raw);
    const entries = [];
    let index = 0;
    while (index < tokens.length) {
        const token = tokens[index];
        index += 1;
        if (token.length === 0)
            continue;
        if (token.length < 4 || token[2] !== 0x20)
            return null;
        const status = token.subarray(0, 2).toString('latin1');
        const p = decodeGitPath(token.subarray(3));
        if (status.includes('R') || status.includes('C')) {
            // Rename/copy: the original path is a following token and is not hashed.
            if (index >= tokens.length)
                return null;
            const original = decodeGitPath(tokens[index]);
            index += 1;
            if (validateRelativePath(original) === null)
                return null;
        }
        if (status === '??' && p.endsWith('/')) {
            const expanded = expandUntrackedDir(root, p);
            if (expanded === null)
                return null;
            entries.push(...expanded);
        }
        else {
            entries.push({ path: p, status });
        }
    }
    const dedup = new Map();
    for (const entry of entries) {
        const key = entry.path.replace(/\/+$/, '');
        if (!dedup.has(key))
            dedup.set(key, { path: key, status: entry.status });
    }
    return [...dedup.values()].sort((a, b) => compareUtf8(a.path, b.path));
}
/** Staged blob sha and mode per path (stage 0 only), as `ls-files --stage` reports them. */
function readIndexEntries(root) {
    const raw = runGitBytes(root, ['ls-files', '--stage', '-z']);
    if (raw === null)
        return null;
    const out = new Map();
    for (const token of splitNul(raw)) {
        if (token.length === 0)
            continue;
        const tab = token.indexOf(0x09);
        if (tab < 0)
            continue;
        const meta = token.subarray(0, tab).toString('ascii').split(/\s+/).filter(Boolean);
        if (meta.length < 3 || meta[2] !== '0')
            continue;
        out.set(decodeGitPath(token.subarray(tab + 1)), { mode: meta[0], sha: meta[1] });
    }
    return out;
}
/** Mirrors `_read_submodule_head`. */
function readSubmoduleHead(dir) {
    if (!fs.existsSync(path.join(dir, '.git')))
        return null;
    const out = runGitBytes(dir, ['rev-parse', 'HEAD']);
    if (out === null)
        return null;
    return out.toString('utf8').trim() || null;
}
/**
 * Working-tree hash for one entry (see the header). Returns '' for deleted or
 * missing entries and null when Ask-Neon would refuse the snapshot (symlink
 * escaping the repo, unreadable file).
 */
function workingSha256(repoRoot, rel, stagedMode) {
    const abs = path.join(repoRoot, ...rel.split('/'));
    let st;
    try {
        st = fs.lstatSync(abs);
    }
    catch {
        st = null;
    }
    if (st !== null && st.isSymbolicLink()) {
        const target = fs.readlinkSync(abs);
        let resolved;
        try {
            resolved = fs.realpathSync.native(abs);
        }
        catch {
            resolved = path.resolve(path.dirname(abs), target);
        }
        if (!isWithin(resolved, repoRoot))
            return null;
        return sha256Hex(`symlink:${target}`);
    }
    const isSubmodule = stagedMode === '160000' || (st !== null && st.isDirectory() && fs.existsSync(path.join(abs, '.git')));
    if (isSubmodule) {
        const head = readSubmoduleHead(abs);
        return head ? sha256Hex(`gitlink:${head}`) : '';
    }
    if (st !== null && st.isFile()) {
        try {
            return sha256FileHex(abs);
        }
        catch {
            return null;
        }
    }
    return '';
}
/**
 * Deterministic snapshot hash, identical to Ask-Neon's SnapshotManager.capture_snapshot.
 * Returns null when the path is not a Git repository root or git fails; callers treat
 * null as "no hash" and fail closed for write directives.
 */
function computeWorkspaceSnapshotHash(workspacePath) {
    try {
        const root = fs.realpathSync.native(path.resolve(workspacePath));
        if (!fs.statSync(root).isDirectory())
            return null;
        const repoRoot = resolveGitRoot(root);
        if (repoRoot === null)
            return null;
        const statusEntries = readStatusEntries(repoRoot);
        if (statusEntries === null)
            return null;
        const index = statusEntries.length > 0 ? readIndexEntries(repoRoot) : new Map();
        if (index === null)
            return null;
        const lines = [];
        for (const entry of statusEntries) {
            const rel = validateRelativePath(entry.path);
            if (rel === null)
                return null;
            const staged = index.get(rel);
            const working = workingSha256(repoRoot, rel, staged?.mode ?? '');
            if (working === null)
                return null;
            lines.push({ path: rel, line: `${rel}|${entry.status}|${staged?.sha ?? ''}|${working}` });
        }
        lines.sort((a, b) => compareUtf8(a.path, b.path));
        return sha256Hex(lines.map((l) => l.line).join('\n'));
    }
    catch {
        return null;
    }
}
// ───────────────────────── workspace evidence (BossFacts) ─────────────────────────
function readPlanningExcerpt(root, relPath) {
    try {
        const abs = path.join(root, ...relPath.split('/'));
        const st = fs.lstatSync(abs);
        if (st.isSymbolicLink() || !st.isFile())
            return null;
        const raw = fs.readFileSync(abs, 'utf8');
        return raw.slice(0, MAX_PLANNING_EXCERPT_CHARS);
    }
    catch {
        return null;
    }
}
/**
 * Collect read-only workspace evidence for BossFacts.
 * Returned strings may contain raw workspace planning text; `buildBossFacts`
 * applies redaction + size trimming before anything leaves the Hub.
 */
function collectWorkspaceEvidence(workspacePath, opts = {}) {
    const root = path.resolve(workspacePath);
    const snapshotHash = opts.snapshotHash ?? computeWorkspaceSnapshotHash(root) ?? '';
    const branch = runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const headShort = runGit(root, ['rev-parse', '--short', 'HEAD']);
    const statusRaw = runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    let dirtySummary = { count: 0, files: [] };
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
// ───────────────────────── workspace id (Ask-Neon parity) ─────────────────────────
/**
 * Canonical workspace path, mirroring Ask-Neon `normalize_workspace_path`
 * (daemon/config.py): trim, expand `~`, make absolute (lexical `..` removal),
 * then resolve symlinks/junctions with realpath. Existing paths get their
 * on-disk spelling (including letter case on Windows); a missing tail is
 * appended to the deepest existing ancestor, like Python's non-strict realpath.
 */
function canonicalWorkspacePath(workspacePath) {
    const raw = workspacePath.trim();
    const expanded = raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\') ? path.join(os.homedir(), raw.slice(1)) : raw;
    return realpathNonStrict(path.resolve(expanded), 0);
}
const MAX_SYMLINK_HOPS = 40;
function realpathNonStrict(absolute, hops) {
    const tail = [];
    let current = absolute;
    for (;;) {
        try {
            const real = fs.realpathSync.native(current);
            return tail.length > 0 ? path.join(real, ...[...tail].reverse()) : real;
        }
        catch {
            // A dangling link is still followed, as Python's non-strict realpath does.
            if (hops < MAX_SYMLINK_HOPS) {
                try {
                    if (fs.lstatSync(current).isSymbolicLink()) {
                        const target = path.resolve(path.dirname(current), fs.readlinkSync(current));
                        return realpathNonStrict(path.join(target, ...[...tail].reverse()), hops + 1);
                    }
                }
                catch {
                    /* not a readable link: keep walking up */
                }
            }
            const parent = path.dirname(current);
            if (parent === current)
                return absolute;
            tail.push(path.basename(current));
            current = parent;
        }
    }
}
/**
 * Workspace id shared with Ask-Neon `compute_hub_workspace_id`:
 * "ws_" + first 12 hex chars of sha256(canonical path). Lead scopes, BossFacts
 * and the manager queue are keyed by it on both sides, so the two must agree.
 */
function computeWorkspaceId(workspacePath) {
    return `ws_${sha256Hex(canonicalWorkspacePath(workspacePath)).slice(0, 12)}`;
}
/**
 * Id produced before canonicalization (path.resolve only, no realpath). Only
 * used to read stores written by older Hub builds; never written.
 */
function computeLegacyWorkspaceId(workspacePath) {
    return `ws_${sha256Hex(path.resolve(workspacePath)).slice(0, 12)}`;
}
//# sourceMappingURL=advisorSnapshot.js.map