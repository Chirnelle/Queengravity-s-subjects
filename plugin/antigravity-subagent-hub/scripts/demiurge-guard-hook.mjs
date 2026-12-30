#!/usr/bin/env node
/**
 * Architecture strict-restriction guard (PreToolUse).
 *
 * Enforces per-architecture rules only while the effective architecture has
 * `strictRestrictions === true`, the session is not Solo / inside a
 * solo-fallback window, and the local Hub answers `/_hub/health` with
 * `ok: true`. Everything else fails open, except `AGY_DISPATCHER_GUARD=1`,
 * which is fail-closed.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_DATA_DIR = path.join(os.homedir(), '.gemini', 'antigravity');
const HUB_TIMEOUT_MS = 1500;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ACTIVITY_TTL_MS = 90 * 1000;
const ACTIVITY_MAX = 16;
const DISPATCHER_REASON = 'Dispatcher blind guard: direct I/O is blocked; use Hub MCP tools instead.';
const DEMIURGE_WRITE_REASON =
  'Demiurge strict mode: direct source/config/test edits are blocked; use delegate_heavy_subagent or submit_and_wait.';
const DEMIURGE_LOOP_REASON =
  'Demiurge strict mode: repetitive direct tool loop blocked; batch or delegate via submit_and_wait / offload_fast_task.';
const WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);
const DIRECT_IO_TOOLS = new Set([
  'read_file',
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'run_command',
  'run_workflow',
]);
const ALLOW = Object.freeze({ decision: 'allow' });
const deny = (reason) => ({ decision: 'deny', reason });

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8') || '{}') || {};
  } catch {
    return {};
  }
}

function writeJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value), 'utf8');
  } catch {
    /* fail open on activity bookkeeping errors */
  }
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function own(obj, key) {
  return obj && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : null;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function fileDeclaresSolo(content) {
  for (const raw of String(content).split(/\r?\n/)) {
    let line = raw.trim();
    if (!line) continue;
    line = line.replace(/^(?:[-*+]\s+|#{1,6}\s+|\d+[.)]\s+)/, '').trim();
    if (/^AGY_SOLO\s*=\s*1\s*$/i.test(line)) return true;
    const m = line.match(/^(?:solo\s+mode|单人模式)\s*[:：]\s*(.+)$/i);
    if (!m) continue;
    const value = m[1].trim().toLowerCase().replace(/[.;,，。]$/, '');
    if (['on', 'enabled', 'true', '1', 'yes', '开启', '启用', '是'].includes(value)) return true;
  }
  return false;
}

function projectDeclaresSolo(dir) {
  const base = path.basename(dir) === '.agents' ? path.dirname(dir) : dir;
  return ['AGENTS.md', 'GEMINI.md'].some((name) => {
    try {
      return fileDeclaresSolo(fs.readFileSync(path.join(base, name), 'utf8'));
    } catch {
      return false;
    }
  });
}

function isSolo({ payload, env }) {
  if (['1', 'true'].includes(String(env.AGY_SOLO ?? '').trim().toLowerCase())) return true;
  const depth = Number(env.AGY_DELEGATION_DEPTH);
  if (Number.isFinite(depth) && depth >= 1) return true;
  const dirs = [payload.cwd, ...(Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [])].filter(
    (dir) => typeof dir === 'string' && dir,
  );
  return (dirs.length ? dirs : [process.cwd()]).some(projectDeclaresSolo);
}

function probeHealth(runtime, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(Boolean(ok));
    };
    const req = http.get(
      {
        host: '127.0.0.1',
        port: runtime.port,
        path: '/_hub/health',
        timeout: timeoutMs,
        headers: { Authorization: `Bearer ${runtime.token || ''}`, Accept: 'application/json' },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { if (body.length < 4096) body += chunk; });
        res.on('error', () => finish(false));
        res.on('end', () => {
          if (res.statusCode !== 200) return finish(false);
          try { finish(JSON.parse(body)?.ok === true); } catch { finish(false); }
        });
      },
    );
    req.on('timeout', () => { req.destroy(); finish(false); });
    req.on('error', () => finish(false));
  });
}

function firstString(source, keys) {
  if (!isObject(source)) return '';
  for (const key of keys) {
    const value = own(source, key);
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function extractTool(payload) {
  const toolName = firstString(payload, ['tool_name', 'toolName']) ||
    (isObject(payload.toolCall) ? firstString(payload.toolCall, ['name', 'tool_name', 'toolName']) : '');
  const rawArgs =
    own(payload, 'tool_input') ?? own(payload, 'toolInput') ?? own(payload, 'input') ??
    own(payload, 'arguments') ?? (isObject(payload.toolCall) ? own(payload.toolCall, 'args') : null);
  let args = rawArgs;
  if (typeof args === 'string') {
    const trimmed = args.trim();
    let parsed = null;
    if (trimmed.startsWith('{')) {
      try { parsed = JSON.parse(trimmed); } catch { parsed = null; }
    }
    args = isObject(parsed) ? parsed : { command: args };
  }
  if (!isObject(args)) args = {};
  const targetPath = firstString(args, [
    'Path', 'path', 'TargetFile', 'targetFile', 'targetPath', 'target_path', 'target_file',
    'AbsolutePath', 'absolutePath', 'file_path', 'filePath', 'file',
  ]);
  const command = firstString(args, [
    'CommandLine', 'commandLine', 'command_line', 'command', 'Command', 'cmd',
  ]);
  return { toolName: String(toolName || '').trim(), targetPath, command };
}

function isDirectIoTool(name) {
  return DIRECT_IO_TOOLS.has(name) || name.startsWith('mcp_agy-fast_fast_');
}

function normalizeCommand(command) {
  return String(command || '').trim().replace(/\s+/g, ' ');
}

/** Track recent direct tool calls per session; true when this call closes a repetitive loop. */
function recordAndDetectLoop({ dataDir, sessionKey, category, command, now }) {
  const file = path.join(dataDir, 'hub', 'guard-activity.json');
  const data = readJson(file);
  const sessions = isObject(data.sessions) ? data.sessions : {};
  const rawEntries = Array.isArray(sessions[sessionKey]) ? sessions[sessionKey] : [];
  const entries = rawEntries
    .filter((entry) => {
      if (!isObject(entry)) return false;
      const at = Number(entry.at);
      return Number.isFinite(at) && at > now - ACTIVITY_TTL_MS && at <= now + 60_000;
    })
    .slice(-ACTIVITY_MAX);

  let streak = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i].cat !== category) break;
    streak += 1;
  }
  let blocked = streak >= 2;
  if (!blocked && category === 'run_command') {
    const cmd = normalizeCommand(command);
    if (cmd) {
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i];
        if (entry.cat !== 'run_command') break;
        if (normalizeCommand(entry.cmd) === cmd) {
          blocked = true;
          break;
        }
      }
    }
  }

  // Do not append blocked attempts; otherwise retries self-poison the window indefinitely.
  if (!blocked) {
    const nextEntry = { cat: category, at: now };
    if (category === 'run_command') {
      const cmd = normalizeCommand(command);
      if (cmd) nextEntry.cmd = cmd;
    }
    entries.push(nextEntry);
  }
  const bounded = entries.slice(-ACTIVITY_MAX);
  sessions[sessionKey] = bounded;
  const keys = Object.keys(sessions);
  for (const key of keys.slice(0, Math.max(0, keys.length - 64))) {
    if (key !== sessionKey) delete sessions[key];
  }
  writeJson(file, { version: 1, sessions });
  return blocked;
}

function evaluateStrictTool({ payload, mode, autoLevel, sessionKey, dataDir, now }) {
  const { toolName, targetPath, command } = extractTool(payload);
  const name = toolName.toLowerCase();
  if (!name) return ALLOW;

  if (mode === 'orchestrator' || mode === 'boss') {
    if (!isDirectIoTool(name) || (name === 'run_command' && mode !== 'boss')) return ALLOW;
    if (mode === 'boss') {
      return deny(
        `Boss mode: direct I/O (${toolName}) is blocked; dispatch all recon/read/edit/test work ` +
          'to Hub MCP subagents under Contract v1 with the verification gate ' +
          '(delegate_heavy_subagent / submit_and_wait).',
      );
    }
    return deny(
      `Orchestrator mode: direct I/O (${toolName}) is blocked; delegate all recon/read/edit/test work ` +
        'to Hub MCP subagents (offload_fast_task / delegate_heavy_subagent / submit_and_wait).',
    );
  }

  const demiurgeActive = mode === 'demiurge' || (mode === 'auto' && autoLevel === 'project');
  if (!demiurgeActive) return ALLOW;
  if (name === 'run_command') return ALLOW;

  const isWriteTool = WRITE_TOOLS.has(name);
  if (isWriteTool && !String(targetPath || '').toLowerCase().endsWith('.md')) {
    return deny(DEMIURGE_WRITE_REASON);
  }
  const category = name === 'read_file' ? 'read_file' : name === 'run_command' ? 'run_command' : isWriteTool ? 'write' : null;
  if (!category) return ALLOW;
  const blocked = recordAndDetectLoop({ dataDir, sessionKey, category, command, now });
  return blocked ? deny(DEMIURGE_LOOP_REASON) : ALLOW;
}

export async function evaluateDemiurgeGuard(
  input,
  { dataDir = DEFAULT_DATA_DIR, env = process.env, now = Date.now(), timeoutMs = HUB_TIMEOUT_MS } = {},
) {
  const guarded = String(env.AGY_DISPATCHER_GUARD ?? '') === '1';
  try {
    if (guarded) return deny(DISPATCHER_REASON);
    const payload = typeof input === 'string' ? (input.trim() ? JSON.parse(input) : {}) : input || {};
    const statePath = env.AGY_HUB_STATE_PATH || path.join(dataDir, 'hub', 'hub-state.json');
    const hubDir = path.dirname(statePath);
    const state = readJson(statePath);
    const id = String(
      payload.conversationId || payload.conversation_id || payload.sessionId || payload.session_id ||
      env.AGY_SESSION_ID || env.AGY_CONVERSATION_ID || '',
    ).trim();
    const session = id ? own(state.sessionSettings, id) : null;
    const fresh = isObject(session) && Number(session.updatedAt) > 0 && now - Number(session.updatedAt) <= SESSION_TTL_MS;
    const globalArch = isObject(state.architecture) ? state.architecture : {};
    const globalMode = String(globalArch.mode || 'demiurge').trim().toLowerCase();
    // Global Solo overrides session mode to avoid blocking local tools while Hub MCP rejects with 409 SOLO_MODE_ACTIVE.
    if (globalMode === 'solo') return ALLOW;
    const sessionArch = fresh && isObject(session.architecture) ? session.architecture : null;
    const mode = String(
      (sessionArch && sessionArch.mode) || globalMode || 'demiurge',
    ).trim().toLowerCase();
    const strict = sessionArch && typeof sessionArch.strictRestrictions === 'boolean'
      ? sessionArch.strictRestrictions
      : globalArch.strictRestrictions === true;
    if (mode === 'solo' || mode === 'custom' || strict !== true) return ALLOW;
    if (isSolo({ payload, env })) return ALLOW;
    const sessions = readJson(path.join(hubDir, 'solo-fallback.json')).sessions || {};
    const fallbackOpen = Object.keys(sessions).some(
      (key) => sessions[key] && Number(sessions[key].until) > now && (id === '' || key === id || key === 'default'),
    );
    if (fallbackOpen) return ALLOW;
    const runtime = readJson(path.join(hubDir, 'runtime.json'));
    const port = Number(runtime.port);
    if (!Number.isInteger(runtime.pid) || runtime.pid <= 0 || !isPidAlive(runtime.pid)) return ALLOW;
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return ALLOW;
    if (!(await probeHealth(runtime, timeoutMs))) return ALLOW;
    const autoLevel = String(
      (fresh && isObject(session.auto) && session.auto.level) ||
      (sessionArch && sessionArch.autoLevel) ||
      (isObject(state.auto) && state.auto.level) ||
      globalArch.autoLevel ||
      'light',
    ).trim().toLowerCase();
    return evaluateStrictTool({
      payload,
      mode,
      autoLevel,
      sessionKey: id || 'default',
      dataDir,
      now,
    });
  } catch (err) {
    return guarded
      ? deny(`Dispatcher guard fail-closed: ${String(err?.message ?? err)}`)
      : ALLOW;
  }
}

function samePath(a, b) {
  const norm = (value) => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
}

export async function runDemiurgeGuardHook(argv = process.argv.slice(2), options = {}) {
  let dataDir = options.dataDir ?? DEFAULT_DATA_DIR;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--data-dir' && argv[i + 1]) {
      dataDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i].startsWith('--data-dir=')) {
      dataDir = path.resolve(argv[i].slice('--data-dir='.length));
    }
  }
  let input = '';
  try { input = fs.readFileSync(0, 'utf8'); } catch { /* no stdin */ }
  return evaluateDemiurgeGuard(input, { ...options, dataDir });
}

if (process.argv[1] && samePath(process.argv[1], fileURLToPath(import.meta.url))) {
  process.stdout.write(JSON.stringify(await runDemiurgeGuardHook(process.argv.slice(2))));
}
