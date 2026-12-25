#!/usr/bin/env node
// REQ-058: read-only TRAE desktop footprint probe.
//
// Default mode never spawns/kills TRAE processes, never modifies profile dirs,
// and never reads contents of cookies / login state / state.vscdb files (stat only).
// The only write is the JSON report (unless --no-write).

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_OUT = 'scratch/trae_probe_report.json';
const DEFAULT_TITLE_KEYWORDS = ['TRAE'];
const CDP_TIMEOUT_MS = 1500;
const MCP_TIMEOUT_MS = 1200;
const PS_TIMEOUT_MS = 15000;
const MAX_ENTRIES = 6000;
const MAX_DEPTH = 4;
const TOP_DIR_LIMIT = 8;
const MB = 1024 * 1024;
const ERROR_MAX_LEN = 200;

const LOGIN_RELATIVE_FILES = [
  'Local State',
  'Network/Cookies',
  'Cookies',
  'User/globalStorage/storage.json',
  'User/globalStorage/state.vscdb',
  'User/settings.json',
  'User/mcp.json',
];

const OFFSCREEN_ARGS = [
  '--window-position=-32000,-32000',
  '--window-size=900,700',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-features=CalculateNativeWinOcclusion',
];

const SLIM_SETTINGS_KEYS = [
  'telemetry.telemetryLevel',
  'telemetry.enableCrashReporter',
  'update.mode',
  'extensions.autoUpdate',
  'extensions.autoCheckUpdates',
  'extensions.ignoreRecommendations',
  'workbench.enableExperiments',
  'workbench.startupEditor',
  'window.restoreWindows',
  'git.autoRepositoryDetection',
  'git.enabled',
  'git.autofetch',
  'editor.minimap.enabled',
  'editor.quickSuggestions',
  'files.watcherExclude',
];

// PowerShell: enumerate Win32_Process matching Trae|ckg; CommandLine is used only
// to derive "kind" and is never emitted.
const PS_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "$procs = @(Get-CimInstance -ClassName Win32_Process | Where-Object { [string]$_.Name -match 'Trae|ckg' } | ForEach-Object {",
  '  $cmd = [string]$_.CommandLine',
  "  $kind = 'main'",
  "  if ($cmd -match '--type=([^\\s\\x22]+)') { $kind = $Matches[1] } elseif ([string]$_.Name -match 'ckg') { $kind = 'ckg' }",
  '  [pscustomobject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = [string]$_.Name; kind = $kind; ws = [long]$_.WorkingSetSize; priv = [long]$_.PrivatePageCount }',
  '})',
  'ConvertTo-Json -InputObject @($procs) -Compress',
].join('\n');

const USAGE = `Usage: node scripts/probe-trae-footprint.mjs [options]

Read-only TRAE desktop footprint probe (REQ-058). Never spawns/kills TRAE
processes or reads profile state contents; only the report JSON is written.

Options:
  --out <path>            Report output path (default: ${DEFAULT_OUT})
  --cdp-port <port>       CDP port to probe (default: $TRAE_CDP_PORT or 9222)
  --mcp-port <port>       MCP bridge port to probe (default: $TRAE_MCP_PORT or 18765)
  --title-keyword <kw>    CDP target title keyword (repeatable; default: TRAE)
  --dry-run-profile       Include slim_plan (planning only; nothing is created)
  --no-write              Do not write the report file; print summary only
  --help, -h              Show this help and exit 0

Ports must be integers in 1..65535; invalid values exit 1.
`;

class UsageError extends Error {}

function toMb(bytes) {
  return Math.round((Number(bytes) || 0) / MB * 10) / 10;
}

function errText(err) {
  let msg = (err && err.message) ? err.message : String(err);
  if (err && err.name === 'AbortError') msg = 'request timed out';
  if (err && err.cause && err.cause.code) msg = `${msg}: ${err.cause.code}`;
  return msg.replace(/\s+/g, ' ').slice(0, ERROR_MAX_LEN);
}

function parsePort(raw, label) {
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) throw new UsageError(`${label} must be an integer in 1..65535 (got "${raw}")`);
  const n = Number(s);
  if (n < 1 || n > 65535) throw new UsageError(`${label} must be an integer in 1..65535 (got "${raw}")`);
  return n;
}

function parseArgs(argv) {
  const opts = {
    out: DEFAULT_OUT,
    cdpPort: Number(process.env.TRAE_CDP_PORT || 9222),
    mcpPort: Number(process.env.TRAE_MCP_PORT || 18765),
    titleKeywords: [],
    dryRunProfile: false,
    noWrite: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    let key = arg;
    let inline;
    if (arg.startsWith('--') && arg.indexOf('=') > 0) {
      key = arg.slice(0, arg.indexOf('='));
      inline = arg.slice(arg.indexOf('=') + 1);
    }
    const takeValue = () => {
      if (inline !== undefined) return inline;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new UsageError(`${key} requires a value`);
      i++;
      return next;
    };

    switch (key) {
      case '--out': {
        const v = takeValue().trim();
        if (!v) throw new UsageError('--out requires a non-empty path');
        opts.out = v;
        break;
      }
      case '--cdp-port':
        opts.cdpPort = parsePort(takeValue(), '--cdp-port');
        break;
      case '--mcp-port':
        opts.mcpPort = parsePort(takeValue(), '--mcp-port');
        break;
      case '--title-keyword': {
        const v = takeValue().trim();
        if (!v) throw new UsageError('--title-keyword requires a non-empty value');
        opts.titleKeywords.push(v);
        break;
      }
      case '--dry-run-profile':
        opts.dryRunProfile = true;
        break;
      case '--no-write':
        opts.noWrite = true;
        break;
      case '--help':
      case '-h':
        process.stdout.write(USAGE);
        process.exit(0);
        break;
      default:
        throw new UsageError(`unknown argument: ${arg}`);
    }
  }

  // Validate env-derived defaults too (NaN etc.).
  if (inlineUnset(argv, '--cdp-port')) opts.cdpPort = parsePort(opts.cdpPort, '--cdp-port (TRAE_CDP_PORT)');
  if (inlineUnset(argv, '--mcp-port')) opts.mcpPort = parsePort(opts.mcpPort, '--mcp-port (TRAE_MCP_PORT)');
  if (opts.titleKeywords.length === 0) opts.titleKeywords = [...DEFAULT_TITLE_KEYWORDS];
  return opts;
}

function inlineUnset(argv, flag) {
  return !argv.some((a) => a === flag || a.startsWith(`${flag}=`));
}

// ---------- 1) Windows process tree ----------

function buildGroups(rows) {
  const acc = {};
  for (const r of rows) {
    if (!acc[r.kind]) acc[r.kind] = { count: 0, ws: 0, priv: 0 };
    acc[r.kind].count += 1;
    acc[r.kind].ws += r.ws;
    acc[r.kind].priv += r.priv;
  }
  const groups = {};
  for (const [kind, g] of Object.entries(acc)) {
    groups[kind] = { count: g.count, working_set_mb: toMb(g.ws), private_mb: toMb(g.priv) };
  }
  return groups;
}

function collectProcesses() {
  const result = { rows: [], process_error: null };
  if (process.platform !== 'win32') {
    result.process_error = `non-windows platform (${process.platform}); process probe skipped`;
    return result;
  }
  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT],
      { encoding: 'utf8', timeout: PS_TIMEOUT_MS, windowsHide: true },
    );
    const text = String(out).trim();
    const parsed = text ? JSON.parse(text) : [];
    const list = Array.isArray(parsed) ? parsed : [parsed];
    result.rows = list
      .filter((p) => p && Number.isFinite(Number(p.pid)))
      .map((p) => ({
        pid: Number(p.pid),
        ppid: Number(p.ppid) || 0,
        name: String(p.name ?? ''),
        kind: String(p.kind || 'main'),
        ws: Number(p.ws) || 0,
        priv: Number(p.priv) || 0,
      }));
  } catch (err) {
    result.rows = [];
    result.process_error = errText(err);
  }
  return result;
}

// ---------- 2) CDP probe ----------

async function withTimeout(timeoutMs, fn) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

function sanitizeUrl(raw) {
  try {
    const u = new URL(raw);
    u.search = '';
    u.hash = '';
    u.username = '';
    u.password = '';
    return u.toString();
  } catch {
    return String(raw).split(/[?#]/)[0].slice(0, 300);
  }
}

async function probeCdp(port, keywords) {
  const out = { cdp_ok: false, cdp_targets: [], cdp_error: null, title_keyword_matches: 0 };
  try {
    const url = `http://127.0.0.1:${port}/json/list`;
    const data = await withTimeout(CDP_TIMEOUT_MS, async (signal) => {
      const res = await fetch(url, { method: 'GET', signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    });
    if (!Array.isArray(data)) throw new Error('json/list did not return an array');

    out.cdp_targets = data
      .filter((t) => t && typeof t.webSocketDebuggerUrl === 'string')
      .map((t) => ({
        id: String(t.id ?? ''),
        type: String(t.type ?? ''),
        title: String(t.title ?? ''),
        url: sanitizeUrl(String(t.url ?? '')),
      }));

    const lowered = keywords.map((k) => k.toLowerCase());
    out.title_keyword_matches = out.cdp_targets.filter((t) => {
      const title = t.title.toLowerCase();
      return lowered.some((k) => title.includes(k));
    }).length;
    out.cdp_ok = true;
  } catch (err) {
    out.cdp_ok = false;
    out.cdp_error = errText(err);
    out.cdp_targets = [];
    out.title_keyword_matches = 0;
  }
  return out;
}

// ---------- 3) MCP bridge reachability ----------

async function probeMcp(port) {
  const out = { mcp_ok: false, mcp_status: null, mcp_error: null };
  try {
    const url = `http://127.0.0.1:${port}/mcp`;
    const status = await withTimeout(MCP_TIMEOUT_MS, async (signal) => {
      const res = await fetch(url, { method: 'GET', signal });
      try {
        await res.body?.cancel();
      } catch {
        // ignore body cancel errors
      }
      return res.status;
    });
    out.mcp_ok = true;
    out.mcp_status = status;
  } catch (err) {
    out.mcp_ok = false;
    out.mcp_error = errText(err);
  }
  return out;
}

// ---------- 4) Profile candidates (stat / bounded readdir only) ----------

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function profileCandidatePaths(env) {
  const home = env.HOME || os.homedir();
  const raw = [];
  if (env.APPDATA) {
    raw.push(path.join(env.APPDATA, 'Trae CN'));
    raw.push(path.join(env.APPDATA, 'Trae'));
  }
  if (home) {
    raw.push(path.join(home, '.config', 'Trae CN'));
    raw.push(path.join(home, '.config', 'Trae'));
    raw.push(path.join(home, 'Library', 'Application Support', 'Trae CN'));
    raw.push(path.join(home, 'Library', 'Application Support', 'Trae'));
    raw.push(path.join(home, '.trae-cn'));
  }
  const seen = new Set();
  const out = [];
  for (const p of raw) {
    const resolved = path.resolve(p);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (isDirectory(resolved)) out.push(resolved);
  }
  return out;
}

// Single bounded walk. Entries visited are capped by a shared budget; symlinks skipped;
// per-entry errors swallowed. Top-level child dirs get their own accumulators.
function walkDir(dir, depth, acc, budget) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (budget.remaining <= 0) {
      budget.truncated = true;
      return;
    }
    budget.remaining -= 1;
    try {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (depth < MAX_DEPTH) walkDir(full, depth + 1, acc, budget);
      } else if (ent.isFile()) {
        acc.bytes += fs.lstatSync(full).size;
        acc.files += 1;
      }
    } catch {
      // per-entry failure: skip
    }
  }
}

function measureProfileDir(rootDir) {
  const budget = { remaining: MAX_ENTRIES, truncated: false };
  const total = { bytes: 0, files: 0 };
  const children = [];
  let entries = [];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const ent of entries) {
    if (budget.remaining <= 0) {
      budget.truncated = true;
      break;
    }
    budget.remaining -= 1;
    try {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(rootDir, ent.name);
      if (ent.isDirectory()) {
        const acc = { name: ent.name, bytes: 0, files: 0 };
        walkDir(full, 1, acc, budget);
        children.push(acc);
        total.bytes += acc.bytes;
        total.files += acc.files;
      } else if (ent.isFile()) {
        total.bytes += fs.lstatSync(full).size;
        total.files += 1;
      }
    } catch {
      // per-entry failure: skip
    }
  }
  const top_dirs = children
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, TOP_DIR_LIMIT)
    .map((c) => ({ name: c.name, total_mb: toMb(c.bytes), file_count: c.files }));
  return {
    path: rootDir,
    total_mb: toMb(total.bytes),
    file_count: total.files,
    truncated: budget.truncated,
    top_dirs,
  };
}

function statPathInfo(p) {
  try {
    const st = fs.statSync(p);
    return { path: p, exists: true, size_mb: toMb(st.size) };
  } catch {
    return { path: p, exists: false, size_mb: null };
  }
}

function installCandidates(env) {
  const local = env.LOCALAPPDATA;
  if (!local) return [];
  return [
    statPathInfo(path.join(local, 'Programs', 'Trae CN', 'Trae CN.exe')),
    statPathInfo(path.join(local, 'Programs', 'Trae', 'Trae.exe')),
  ];
}

function loginStateForProfile(profileDir) {
  const files = LOGIN_RELATIVE_FILES.map((rel) => {
    const p = path.join(profileDir, rel);
    try {
      const st = fs.statSync(p);
      return { path: p, exists: true, size_bytes: st.isFile() ? st.size : null };
    } catch {
      return { path: p, exists: false, size_bytes: null };
    }
  });

  // Names + sizes only; never open or read file contents.
  const ldbDir = path.join(profileDir, 'Local Storage', 'leveldb');
  const leveldb = { path: ldbDir, exists: false, file_count: 0, total_mb: 0 };
  try {
    if (isDirectory(ldbDir)) {
      leveldb.exists = true;
      const names = fs.readdirSync(ldbDir).slice(0, MAX_ENTRIES);
      let bytes = 0;
      let count = 0;
      for (const name of names) {
        try {
          const st = fs.statSync(path.join(ldbDir, name));
          if (st.isFile()) {
            count += 1;
            bytes += st.size;
          }
        } catch {
          // skip
        }
      }
      leveldb.file_count = count;
      leveldb.total_mb = toMb(bytes);
    }
  } catch {
    // leave defaults
  }
  return { profile_path: profileDir, files, local_storage_leveldb: leveldb };
}

// ---------- dry-run slim plan (planning only; creates nothing) ----------

function buildSlimPlan(outPath) {
  const base = path.dirname(outPath);
  return {
    enabled: true,
    note: 'planning placeholders only; dry-run creates nothing',
    wouldCreate: [
      path.join(base, 'trae-slim', 'user-data'),
      path.join(base, 'trae-slim', 'extensions'),
      path.join(os.homedir(), '.trae-hub', 'slim-profiles', 'default'),
    ],
    lifecycleDefault: 'on_demand',
    idleTtlDefaultMs: 180000,
    offscreenArgs: [...OFFSCREEN_ARGS],
    slimSettingsKeys: [...SLIM_SETTINGS_KEYS],
  };
}

// ---------- main ----------

async function safeAsync(label, fn, fallback) {
  try {
    return await fn();
  } catch (err) {
    process.stderr.write(`warn: ${label} failed: ${errText(err)}\n`);
    return fallback;
  }
}

function safeSync(label, fn, fallback) {
  try {
    return fn();
  } catch (err) {
    process.stderr.write(`warn: ${label} failed: ${errText(err)}\n`);
    return fallback;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const env = process.env;

  // 1) processes
  const procInfo = safeSync('process probe', collectProcesses, { rows: [], process_error: 'process probe crashed' });
  const processes = procInfo.rows.map((r) => ({
    pid: r.pid,
    ppid: r.ppid,
    name: r.name,
    kind: r.kind,
    working_set_mb: toMb(r.ws),
    private_mb: toMb(r.priv),
  }));
  const baselineBytes = procInfo.rows.reduce((sum, r) => sum + r.ws, 0);
  const processGroups = safeSync('process groups', () => buildGroups(procInfo.rows), {});

  // 2) CDP
  const cdp = await safeAsync(
    'cdp probe',
    () => probeCdp(opts.cdpPort, opts.titleKeywords),
    { cdp_ok: false, cdp_targets: [], cdp_error: 'cdp probe crashed', title_keyword_matches: 0 },
  );

  // 3) MCP
  const mcp = await safeAsync(
    'mcp probe',
    () => probeMcp(opts.mcpPort),
    { mcp_ok: false, mcp_status: null, mcp_error: 'mcp probe crashed' },
  );

  // 4) profile candidates / install / login-state (stat-only)
  const profileDirs = safeSync('profile candidates', () => profileCandidatePaths(env), []);
  const profileCandidates = [];
  const loginStates = [];
  for (const dir of profileDirs) {
    const measured = safeSync('profile measure', () => measureProfileDir(dir), null);
    if (measured) profileCandidates.push(measured);
    const login = safeSync('login state', () => loginStateForProfile(dir), null);
    if (login) loginStates.push(login);
  }
  const installs = safeSync('install candidates', () => installCandidates(env), []);

  // 5) constants & optional dry-run plan
  const report = {
    generated_at: new Date().toISOString(),
    read_only: true,
    host_platform: process.platform,
    cdp_port: opts.cdpPort,
    mcp_port: opts.mcpPort,
    process_count: processes.length,
    baseline_mb: toMb(baselineBytes),
    process_groups: processGroups,
    processes,
    process_error: procInfo.process_error,
    cdp_ok: cdp.cdp_ok,
    cdp_targets: cdp.cdp_targets,
    cdp_error: cdp.cdp_ok ? null : cdp.cdp_error,
    title_keywords: opts.titleKeywords,
    title_keyword_matches: cdp.title_keyword_matches,
    mcp_ok: mcp.mcp_ok,
    mcp_status: mcp.mcp_status,
    mcp_error: mcp.mcp_ok ? null : mcp.mcp_error,
    profile_candidates: profileCandidates,
    install_candidates: installs,
    login_state_files: loginStates,
    slim_mb: null,
    cold_start_ms: null,
    ...(opts.dryRunProfile ? { slim_plan: buildSlimPlan(path.resolve(process.cwd(), opts.out)) } : {}),
  };

  // 6) write (only write in the whole script)
  let reportPath = null;
  const summary = {
    generated_at: report.generated_at,
    process_count: report.process_count,
    baseline_mb: report.baseline_mb,
    cdp_ok: report.cdp_ok,
    mcp_ok: report.mcp_ok,
    profile_candidate_count: profileCandidates.length,
    install_candidate_count: installs.length,
    dry_run_profile: opts.dryRunProfile,
  };
  if (!opts.noWrite) {
    const outPath = path.resolve(process.cwd(), opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
    reportPath = outPath;
    summary.report_path = reportPath;
  } else {
    summary.report = null;
  }
  process.stdout.write(`${JSON.stringify(summary)}\n`);
}

main().catch((err) => {
  if (err instanceof UsageError) {
    process.stderr.write(`error: ${err.message}\n\n${USAGE}`);
    process.exit(1);
  }
  process.stderr.write(`error: ${errText(err)}\n`);
  process.exit(1);
});
