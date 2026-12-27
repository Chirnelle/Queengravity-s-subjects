#!/usr/bin/env node
/**
 * Auto architecture mode hook (PreToolUse on file writes, PostToolUse on run_command).
 *
 * Reduces the Antigravity hook payload to a few facts and reports them to the
 * local Hub, which owns the decision. Prompt text, file contents and command
 * output never leave this process. Anything unexpected lets the tool call through.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const DEFAULT_DATA_DIR = path.join(os.homedir(), '.gemini', 'antigravity');
const HUB_TIMEOUT_MS = 1500;
const HUB_TELEMETRY_TIMEOUT_MS = 300;
const MAX_RUNTIME_BYTES = 8192;
const TOKEN = /^[a-f0-9]{64}$/;
/** Current tool names plus the ones older Antigravity versions report. */
const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'mcp_agy-fast_fast_apply_edits']);
const TASK_VERBS = new Set(['test', 'build', 'lint', 'typecheck', 'type-check', 'check', 'verify']);
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const RUNNER_WRAPPERS = new Set(['npx', 'pnpx', 'bunx']);
const DIRECT_CHECK_BINS = new Set(['vitest', 'jest', 'mocha', 'pytest', 'unittest', 'tox', 'tsc', 'eslint', 'ruff', 'mypy', 'ctest', 'phpunit', 'rspec']);
const SUBCOMMAND_CHECK_BINS = new Set(['cargo', 'go', 'dotnet', 'swift']);
const CHECK_SUBCOMMANDS = new Set(['test', 'build', 'check', 'vet', 'clippy']);
const BUILD_TOOL_BINS = new Set(['mvn', 'mvnw', 'gradle', 'gradlew']);
const PACKAGE_SUBCOMMANDS = new Set(['test', 'build', 'verify', 'check', 'package']);
const MAKE_TARGETS = new Set(['test', 'check', 'build', 'all']);

function binName(token) {
  const base = String(token).replace(/^["'`(]+|["'`)]+$/g, '').split(/[\\/]/).pop() || '';
  return base.toLowerCase().replace(/\.(?:cmd|exe|bat)$/i, '');
}

function splitCommandSegments(command) {
  const segments = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '&' && command[i + 1] === '&') {
      segments.push(current);
      current = '';
      i += 1;
      continue;
    }
    if (ch === '|') {
      segments.push(current);
      current = '';
      if (command[i + 1] === '|') i += 1;
      continue;
    }
    if (ch === ';' || ch === '\n') {
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments;
}

/** True only when a shell segment actually runs a test/build command (not commit/echo text). */
function isCheckCommand(command) {
  if (typeof command !== 'string') return false;
  return splitCommandSegments(command).some((rawSegment) => {
    let segment = rawSegment.trim().replace(/^[({]+/, '');
    segment = segment.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)\s+)+/, '');
    const tokens = segment.split(/\s+/).filter(Boolean);
    if (!tokens.length) return false;
    let head = binName(tokens[0]);
    let rest = tokens.slice(1);
    while (RUNNER_WRAPPERS.has(head)) {
      const idx = rest.findIndex((tok) => !tok.startsWith('-'));
      if (idx < 0) return false;
      head = binName(rest[idx]);
      rest = rest.slice(idx + 1);
    }
    if (PACKAGE_MANAGERS.has(head)) {
      let args = rest;
      if (args[0] && binName(args[0]) === 'run') args = args.slice(1);
      if (args[0] && ['exec', 'dlx'].includes(args[0].toLowerCase())) {
        const idx = args.findIndex((tok, i) => i > 0 && !tok.startsWith('-'));
        if (idx < 0) return false;
        head = binName(args[idx]);
        rest = args.slice(idx + 1);
      } else {
        return Boolean(args[0]) && TASK_VERBS.has(binName(args[0]));
      }
    }
    if (DIRECT_CHECK_BINS.has(head)) return true;
    if (head === 'playwright' && rest[0] && rest[0].toLowerCase() === 'test') return true;
    if (head === 'node' && rest.includes('--test')) return true;
    if (/^python(?:\d+(?:\.\d+)?)?$/.test(head)) {
      const m = rest.indexOf('-m');
      return m >= 0 && Boolean(rest[m + 1]) && DIRECT_CHECK_BINS.has(binName(rest[m + 1]));
    }
    if (SUBCOMMAND_CHECK_BINS.has(head)) return rest.some((tok) => CHECK_SUBCOMMANDS.has(tok.toLowerCase()));
    if (BUILD_TOOL_BINS.has(head)) return rest.some((tok) => PACKAGE_SUBCOMMANDS.has(tok.toLowerCase()));
    if (head === 'make') return rest.some((tok) => MAKE_TARGETS.has(tok.toLowerCase()));
    return false;
  });
}

const PROJECT_REQUEST = [
  /(?:按照?|用|切换?到?|换到|开启|打开|进入|启用|升级?到|改成)\s*(?:大工程|大项目|工程档|工程模式|项目模式|项目档)/,
  /\b(?:use|switch to|enter|enable|go to)\s+(?:the\s+)?(?:big[- ])?project\s+(?:mode|level)\b/i,
  /\btreat (?:this|it) as a (?:big|large) project\b/i,
];
const LIGHT_REQUEST = [
  /(?:按照?|用|切换?到?|切回|换到|换回|回到|改回|开启|打开|进入|启用|降到|改成)\s*(?:轻量|随便玩)/,
  /\b(?:use|switch(?: back)? to|enter|enable|go back to)\s+(?:the\s+)?light\s+(?:mode|level)\b/i,
];
const NEGATED = /(?:不要|不用|不必|不想|不是|无需|没必要|别|勿|don't|do not|not|never|without)\s*(?:再|去|给我|you\s+)?\s*$/i;

function matchesRequest(patterns, prompt) {
  return patterns.some((pattern) => {
    const match = pattern.exec(prompt);
    return Boolean(match) && !NEGATED.test(prompt.slice(Math.max(0, match.index - 16), match.index));
  });
}

/** Level the user explicitly asked for, or null when there is no request or it is ambiguous. */
export function detectLevelRequest(prompt) {
  if (typeof prompt !== 'string' || !prompt) return null;
  const project = matchesRequest(PROJECT_REQUEST, prompt);
  const light = matchesRequest(LIGHT_REQUEST, prompt);
  if (project === light) return null;
  return project ? 'project' : 'light';
}

/** 'passed' | 'failed' for a finished test/build command, null when it is neither or still running. */
export function readCheckOutcome(command, result, error) {
  if (typeof command !== 'string' || !isCheckCommand(command)) return null;
  if (typeof error === 'string' && error.trim()) return 'failed';
  const output = typeof result === 'string' ? result : '';
  if (!output.trim()) return null;
  // The tool reports the exit status around the output, not inside it.
  const edges = output.length > 800 ? `${output.slice(0, 400)}\n${output.slice(-400)}` : output;
  const exit = /\bexit(?:ed)?(?:\s+with)?(?:\s+(?:code|status))\s*[:=]?\s*(-?\d+)/i.exec(edges);
  if (exit) return Number(exit[1]) === 0 ? 'passed' : 'failed';
  if (/\b(?:running (?:in|as) (?:the |a )?background|still running|background (?:command|task))\b/i.test(edges)) return null;
  if (/\b(?:command completed successfully|all tests passed|tests passed|build succeeded)\b/i.test(edges)) return 'passed';
  if (/\b(?:command failed|build failed|tests? failed|failed with exit)\b/i.test(edges)) return 'failed';
  return null;
}

/** Facts for `POST /_hub/auto/activity`, or null when the call says nothing about the level. */
export function buildActivity(payload) {
  const call = payload?.toolCall ?? {};
  const args = call.args && typeof call.args === 'object' ? call.args : {};
  const sessionId = payload?.rootConversationId || payload?.conversationId;
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const isPost = payload.hookEventName === 'PostToolUse';
  const facts = {};
  if (!isPost && WRITE_TOOLS.has(call.name)) {
    const firstEditPath = Array.isArray(args.edits)
      ? args.edits.find((e) => e && typeof e.path === 'string' && e.path.trim())?.path
      : undefined;
    facts.writePath = args.Path ?? args.TargetFile ?? args.AbsolutePath ?? firstEditPath;
  }
  if (isPost && call.name === 'run_command') {
    const check = readCheckOutcome(args.CommandLine, payload.result, payload.error);
    if (check) facts.check = check;
  }
  const prompt = typeof payload.lastUserInput === 'string' ? payload.lastUserInput : '';
  const request = detectLevelRequest(prompt);
  if (request) facts.request = request;
  if (Object.keys(facts).length === 0) return null;
  return {
    ...facts,
    sessionId,
    ...(prompt ? { promptId: createHash('sha256').update(prompt).digest('hex').slice(0, 16) } : {}),
    ...(call.id !== undefined || payload.stepIdx !== undefined ? { callId: String(call.id ?? payload.stepIdx) } : {}),
    cwd: payload.cwd,
    workspacePaths: payload.workspacePaths,
    artifactDir: payload.artifactDirectoryPath,
  };
}

function readRuntime(dataDir) {
  const file = path.join(dataDir, 'hub', 'runtime.json');
  if (fs.statSync(file).size > MAX_RUNTIME_BYTES) return null;
  const runtime = JSON.parse(fs.readFileSync(file, 'utf8'));
  const valid = TOKEN.test(runtime?.token) && Number.isInteger(runtime.port) && runtime.port > 0 && runtime.port < 65536;
  return valid ? runtime : null;
}

function report(runtime, activity, timeoutMs = HUB_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const body = JSON.stringify(activity);
    const request = http.request(
      {
        host: '127.0.0.1',
        port: runtime.port,
        path: '/_hub/auto/activity',
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          authorization: `Bearer ${runtime.token}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { text += chunk; });
        response.on('error', () => resolve(null));
        response.on('end', () => {
          try { resolve(JSON.parse(text)); } catch { resolve(null); }
        });
      },
    );
    request.on('timeout', () => {
      request.destroy();
      resolve(null);
    });
    request.on('error', () => resolve(null));
    request.end(body);
  });
}

/** JSON object to print for one hook payload. */
export async function runAutoModeHook(input, { dataDir = DEFAULT_DATA_DIR, env = process.env } = {}) {
  try {
    if (['1', 'true'].includes(String(env.AGY_SOLO ?? '').trim().toLowerCase()) || Number(env.AGY_DELEGATION_DEPTH) >= 1) return {};
    const activity = buildActivity(JSON.parse(input));
    const runtime = activity && readRuntime(dataDir);
    if (!runtime) return {};
    // Only write calls can be denied; other events are fire-and-forget telemetry.
    const timeoutMs = activity.writePath ? HUB_TIMEOUT_MS : HUB_TELEMETRY_TIMEOUT_MS;
    const answer = await report(runtime, activity, timeoutMs);
    return activity.writePath && answer?.ok === true && answer.decision === 'deny'
      ? { decision: 'deny', reason: String(answer.reason ?? '') }
      : {};
  } catch {
    return {};
  }
}

function samePath(a, b) {
  const normalize = (value) => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(a) === normalize(b);
}

if (process.argv[1] && samePath(process.argv[1], fileURLToPath(import.meta.url))) {
  const flag = process.argv.indexOf('--data-dir');
  const dataDir = flag > 0 && process.argv[flag + 1] ? path.resolve(process.argv[flag + 1]) : DEFAULT_DATA_DIR;
  let input = '';
  try { input = fs.readFileSync(0, 'utf8'); } catch { /* no stdin: allow */ }
  process.stdout.write(JSON.stringify(await runAutoModeHook(input, { dataDir })));
}
