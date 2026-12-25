#!/usr/bin/env node
/**
 * REQ-051 — Standalone TRAE IDE CDP CLI + stdio MCP server.
 *
 * Wraps the compiled Hub TRAE CDP + Bridge + SlimProfile engine
 * (`dist/hub/ide/traeWorkerManager.js`) so TRAE IDE desktop can be driven
 * directly from the command line or via an MCP stdio client without relying on
 * the account-gated Trae CLI (`code=1005`).
 */
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const DEFAULT_DATA_DIR = path.join(os.homedir(), '.gemini', 'antigravity');
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const TRAE_PROVIDER_ID = 'trae-ide';
const TRAE_MODEL_ID = 'trae-ide';

export const TRAE_CLI_USAGE = [
  'Usage: node scripts/trae-cdp-cli.mjs <command> [options]',
  '',
  'Commands:',
  '  status  [--data-dir DIR] [--cdp-port PORT]',
  '          Print TRAE CDP worker public status as JSON.',
  '  probe   [--data-dir DIR] [--cdp-port PORT]',
  '          Run CDP + MCP bridge + selectors self-check and print JSON.',
  '  launch  [--data-dir DIR] [--cwd DIR] [--cdp-port PORT]',
  '          Launch TRAE IDE with CDP enabled and print JSON.',
  '  exec    --prompt "..." [--cwd DIR] [--data-dir DIR] [--cdp-port PORT]',
  '          [--timeout-ms MS] [--allowed-file PATH ...] [--json]',
  '          Start bridge, dispatch task to TRAE IDE via CDP, and stop cleanly.',
  '  --mcp   [--data-dir DIR] [--cdp-port PORT] [--cwd DIR]',
  '          Run as a stdio MCP server exposing trae_status, trae_probe, trae_exec.',
  '  -h, --help',
  '          Show this help message and exit 0.',
].join('\n');

const SAFE_TOKEN_METADATA_KEYS = new Set(['hasLocalToken', 'tokenMasked', 'tokens']);
const SENSITIVE_KEY_RE = /(?:^localToken$|token|api[_-]?key|secret|password|authorization|credential)/i;

export function resolveTraeHubDir(dataDir = DEFAULT_DATA_DIR) {
  return path.join(path.resolve(dataDir), 'hub');
}

export function redactTraeSecrets(value, secrets = []) {
  let out = typeof value === 'string' ? value : '';
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 8) {
      out = out.split(secret).join('[redacted]');
    }
  }
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]');
  out = out.replace(/("localToken"\s*:\s*")[^"]+(")/gi, '$1[redacted]$2');
  return out;
}

export function sanitizeTraeValue(value, secrets = [], depth = 0) {
  if (depth > 8) return undefined;
  if (typeof value === 'string') return redactTraeSecrets(value, secrets);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) {
    return value
      .map((item) => sanitizeTraeValue(item, secrets, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (!SAFE_TOKEN_METADATA_KEYS.has(key) && SENSITIVE_KEY_RE.test(key)) continue;
      const safe = sanitizeTraeValue(item, secrets, depth + 1);
      if (safe !== undefined) out[key] = safe;
    }
    return out;
  }
  return undefined;
}

function collectSecretsFromManager(manager) {
  const secrets = [];
  const token = manager?.config?.localToken;
  if (typeof token === 'string' && token.length >= 8) secrets.push(token);
  return secrets;
}

function parsePositiveInt(raw, flagName, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    throw new Error(`Missing value for ${flagName}`);
  }
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Invalid ${flagName}: expected an integer between ${min} and ${max}`);
  }
  return n;
}

function takeFlagValue(argv, index, flagName) {
  const next = argv[index + 1];
  if (next === undefined || (next.startsWith('--') && next.length > 2)) {
    throw new Error(`Missing value for ${flagName}`);
  }
  return next;
}

/**
 * Parse CLI arguments for `scripts/trae-cdp-cli.mjs`.
 */
export function parseTraeCliArgs(argv = [], { defaultDataDir = DEFAULT_DATA_DIR, defaultCwd = process.cwd() } = {}) {
  const args = Array.isArray(argv) ? argv : [];
  const parsed = {
    command: 'help',
    mcp: false,
    help: false,
    dataDir: path.resolve(defaultDataDir),
    cwd: path.resolve(defaultCwd),
    cwdExplicit: false,
    cdpPort: undefined,
    prompt: undefined,
    timeoutMs: undefined,
    allowedFiles: [],
    json: false,
  };

  if (args.length === 0) {
    parsed.help = true;
    return parsed;
  }

  let commandSet = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '-h' || token === '--help') {
      parsed.command = 'help';
      parsed.help = true;
      return parsed;
    }
    if (token === '--mcp') {
      if (commandSet && parsed.command !== 'mcp') {
        throw new Error(`Cannot combine --mcp with subcommand "${parsed.command}"`);
      }
      parsed.command = 'mcp';
      parsed.mcp = true;
      commandSet = true;
      continue;
    }
    if (token === '--data-dir') {
      parsed.dataDir = path.resolve(takeFlagValue(args, i, '--data-dir'));
      i += 1;
      continue;
    }
    if (token === '--cwd') {
      parsed.cwd = path.resolve(takeFlagValue(args, i, '--cwd'));
      parsed.cwdExplicit = true;
      i += 1;
      continue;
    }
    if (token === '--cdp-port') {
      parsed.cdpPort = parsePositiveInt(takeFlagValue(args, i, '--cdp-port'), '--cdp-port', { min: 1, max: 65535 });
      i += 1;
      continue;
    }
    if (token === '--prompt') {
      parsed.prompt = takeFlagValue(args, i, '--prompt');
      i += 1;
      continue;
    }
    if (token === '--timeout-ms') {
      parsed.timeoutMs = parsePositiveInt(takeFlagValue(args, i, '--timeout-ms'), '--timeout-ms', {
        min: 1000,
        max: 3_600_000,
      });
      i += 1;
      continue;
    }
    if (token === '--allowed-file') {
      const value = takeFlagValue(args, i, '--allowed-file').trim();
      if (value) parsed.allowedFiles.push(value);
      i += 1;
      continue;
    }
    if (token === '--json') {
      parsed.json = true;
      continue;
    }
    if (!token.startsWith('-') && !commandSet) {
      if (token === 'help') {
        parsed.command = 'help';
        parsed.help = true;
        return parsed;
      }
      if (token === 'probe' || token === 'status' || token === 'launch' || token === 'exec') {
        parsed.command = token;
        commandSet = true;
        continue;
      }
      throw new Error(`Unknown command: ${token}`);
    }
    throw new Error(`Unknown option or unexpected argument: ${token}`);
  }

  if (!commandSet) {
    parsed.command = 'help';
    parsed.help = true;
    return parsed;
  }

  if (parsed.command === 'exec') {
    if (typeof parsed.prompt !== 'string' || !parsed.prompt.trim()) {
      throw new Error('exec requires a non-empty --prompt "..." argument');
    }
  }

  return parsed;
}

export function createDefaultTraeManager({ dataDir = DEFAULT_DATA_DIR, cdpPort } = {}) {
  const require = createRequire(import.meta.url);
  let mod;
  try {
    mod = require('../dist/hub/ide/traeWorkerManager.js');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Failed to load compiled TraeWorkerManager from dist/hub/ide/traeWorkerManager.js (run "npm run build" first): ${detail}`,
    );
  }
  const TraeWorkerManager = mod?.TraeWorkerManager;
  if (typeof TraeWorkerManager !== 'function') {
    throw new Error('dist/hub/ide/traeWorkerManager.js does not export TraeWorkerManager');
  }
  const configOverrides = {};
  if (cdpPort !== undefined) configOverrides.cdpPort = cdpPort;
  return new TraeWorkerManager({
    hubDir: resolveTraeHubDir(dataDir),
    ...(Object.keys(configOverrides).length ? { configOverrides } : {}),
  });
}

function getOrCreateManager(parsed, deps = {}) {
  if (deps.manager) return deps.manager;
  const factory = typeof deps.createManager === 'function' ? deps.createManager : createDefaultTraeManager;
  return factory({
    dataDir: parsed.dataDir,
    ...(parsed.cdpPort !== undefined ? { cdpPort: parsed.cdpPort } : {}),
  });
}

/**
 * Execute a parsed CLI subcommand (`help`, `status`, `probe`, `launch`, `exec`).
 * Returns `{ exitCode, stdout, stderr, data }` and optionally writes to `deps.stdout`/`deps.stderr`.
 */
export async function runTraeCliCommand(parsed, deps = {}) {
  const writeStdout = (text) => {
    if (deps.stdout && typeof deps.stdout.write === 'function') {
      deps.stdout.write(text);
    }
  };

  if (parsed.help || parsed.command === 'help') {
    const out = `${TRAE_CLI_USAGE}\n`;
    writeStdout(out);
    return { exitCode: 0, stdout: out, stderr: '', data: null };
  }

  const manager = getOrCreateManager(parsed, deps);
  const secrets = [...collectSecretsFromManager(manager), ...(Array.isArray(deps.secrets) ? deps.secrets : [])];

  if (parsed.command === 'status') {
    const rawStatus = await manager.getPublicStatus();
    const data = sanitizeTraeValue(rawStatus, secrets);
    const out = `${JSON.stringify(data, null, 2)}\n`;
    writeStdout(out);
    return { exitCode: 0, stdout: out, stderr: '', data };
  }

  if (parsed.command === 'probe') {
    const rawProbe = await manager.selfCheck();
    const data = sanitizeTraeValue(rawProbe, secrets);
    const out = `${JSON.stringify(data, null, 2)}\n`;
    writeStdout(out);
    return { exitCode: data?.ok === false ? 1 : 0, stdout: out, stderr: '', data };
  }

  if (parsed.command === 'launch') {
    const launchCwd = parsed.cwdExplicit ? parsed.cwd : undefined;
    const rawLaunch = await manager.launchTrae(launchCwd);
    const data = sanitizeTraeValue(rawLaunch, secrets);
    const out = `${JSON.stringify(data, null, 2)}\n`;
    writeStdout(out);
    return { exitCode: 0, stdout: out, stderr: '', data };
  }

  if (parsed.command === 'exec') {
    if (typeof parsed.prompt !== 'string' || !parsed.prompt.trim()) {
      throw new Error('exec requires a non-empty --prompt "..." argument');
    }
    const taskId = typeof deps.taskId === 'string' && deps.taskId.trim()
      ? deps.taskId.trim()
      : `trae-cli-${randomUUID().slice(0, 8)}`;

    await manager.start();
    let rawResult;
    try {
      rawResult = await manager.runTask({
        taskId,
        providerId: TRAE_PROVIDER_ID,
        modelId: TRAE_MODEL_ID,
        prompt: parsed.prompt,
        workspacePath: parsed.cwd,
        ...(parsed.allowedFiles?.length ? { allowedFiles: parsed.allowedFiles } : {}),
        ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
      });
    } finally {
      if (typeof manager.stop === 'function') {
        await manager.stop();
      }
    }

    const data = sanitizeTraeValue(rawResult, secrets);
    const failed = data?.status === 'failed' || data?.status === 'blocked';
    const out = parsed.json
      ? `${JSON.stringify(data, null, 2)}\n`
      : `${redactTraeSecrets(String(data?.text || data?.summary || ''), secrets)}\n`;
    writeStdout(out);
    return { exitCode: failed ? 1 : 0, stdout: out, stderr: '', data };
  }

  throw new Error(`Unsupported CLI command: ${parsed.command}`);
}

/**
 * Tool definitions exposed by the standalone TRAE CDP stdio MCP server.
 */
export function buildTraeMcpTools() {
  return [
    {
      name: 'trae_status',
      description: 'Inspect TRAE IDE CDP worker configuration, health, queue, and lifecycle status.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: 'trae_probe',
      description: 'Run a TRAE IDE CDP, MCP callback bridge, and DOM selectors self-check.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: 'trae_exec',
      description: 'Dispatch a coding or analysis task to TRAE IDE desktop via Chrome DevTools Protocol (CDP) and return the structured result.',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            description: 'Task instructions to send to TRAE IDE.',
          },
          workspace_path: {
            type: 'string',
            description: 'Optional workspace directory path for TRAE IDE.',
          },
          allowed_files: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional list of file paths the task is allowed to touch.',
          },
          timeout_ms: {
            type: 'integer',
            minimum: 1000,
            maximum: 3600000,
            description: 'Optional task timeout in milliseconds.',
          },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
    },
  ];
}

function mcpTextResult(payload, isError = false) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * Create an MCP `Server` backed by a `TraeWorkerManager` (injectable for tests).
 */
export function createTraeMcpServer(options = {}) {
  const manager = options.manager || (
    typeof options.createManager === 'function'
      ? options.createManager(options)
      : createDefaultTraeManager(options)
  );
  const defaultCwd = path.resolve(options.cwd || process.cwd());
  const extraSecrets = Array.isArray(options.secrets) ? options.secrets : [];
  const getSecrets = () => [...collectSecretsFromManager(manager), ...extraSecrets];

  let started = false;
  let startingPromise = null;
  const ensureStarted = async () => {
    if (started || typeof manager.start !== 'function') return;
    if (!startingPromise) {
      startingPromise = Promise.resolve(manager.start())
        .then(() => {
          started = true;
        })
        .finally(() => {
          startingPromise = null;
        });
    }
    await startingPromise;
  };

  const server = new Server(
    { name: 'trae-cdp-mcp', version: '0.3.1' },
    { capabilities: { tools: {} } },
  );

  const tools = buildTraeMcpTools();

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const name = request?.params?.name;
    const args = request?.params?.arguments && typeof request.params.arguments === 'object'
      ? request.params.arguments
      : {};
    const secrets = getSecrets();

    try {
      if (name === 'trae_status') {
        const status = await manager.getPublicStatus();
        return mcpTextResult(sanitizeTraeValue(status, secrets));
      }

      if (name === 'trae_probe') {
        const probe = await manager.selfCheck();
        const safe = sanitizeTraeValue(probe, secrets);
        return mcpTextResult(safe, safe?.ok === false);
      }

      if (name === 'trae_exec') {
        const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
        if (!prompt) {
          return mcpTextResult({ ok: false, code: 'INVALID_ARGS', error: 'prompt must be a non-empty string' }, true);
        }
        const workspacePath = typeof args.workspace_path === 'string' && args.workspace_path.trim()
          ? path.resolve(args.workspace_path.trim())
          : defaultCwd;
        const allowedFiles = Array.isArray(args.allowed_files)
          ? args.allowed_files.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim())
          : undefined;
        let timeoutMs;
        if (args.timeout_ms !== undefined) {
          const parsedTimeout = Number(args.timeout_ms);
          if (!Number.isInteger(parsedTimeout) || parsedTimeout < 1000 || parsedTimeout > 3_600_000) {
            return mcpTextResult(
              { ok: false, code: 'INVALID_ARGS', error: 'timeout_ms must be an integer between 1000 and 3600000' },
              true,
            );
          }
          timeoutMs = parsedTimeout;
        }

        await ensureStarted();
        const taskId = typeof options.generateTaskId === 'function'
          ? options.generateTaskId()
          : `trae-mcp-${randomUUID().slice(0, 8)}`;

        const result = await manager.runTask({
          taskId,
          providerId: TRAE_PROVIDER_ID,
          modelId: TRAE_MODEL_ID,
          prompt,
          workspacePath,
          ...(allowedFiles?.length ? { allowedFiles } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(extra?.signal ? { signal: extra.signal } : {}),
        });
        const safe = sanitizeTraeValue(result, secrets);
        const isError = safe?.status === 'failed' || safe?.status === 'blocked';
        return mcpTextResult(safe, isError);
      }

      return mcpTextResult({ ok: false, code: 'UNKNOWN_TOOL', error: `Unknown tool: ${String(name)}` }, true);
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'TRAE_MCP_ERROR';
      const rawMessage = error instanceof Error ? error.message : String(error);
      const message = redactTraeSecrets(rawMessage, secrets);
      return mcpTextResult({ ok: false, code, error: message }, true);
    }
  });

  return server;
}

async function main() {
  const parsed = parseTraeCliArgs(process.argv.slice(2));
  if (parsed.mcp) {
    const manager = createDefaultTraeManager({
      dataDir: parsed.dataDir,
      ...(parsed.cdpPort !== undefined ? { cdpPort: parsed.cdpPort } : {}),
    });
    const server = createTraeMcpServer({
      manager,
      cwd: parsed.cwd,
    });
    server.onerror = () => process.stderr.write('TRAE CDP MCP protocol error.\n');

    let closing = false;
    const shutdown = async () => {
      if (closing) return;
      closing = true;
      try {
        await manager.stop();
      } catch {
        /* best-effort shutdown */
      }
      try {
        await server.close();
      } catch {
        /* best-effort shutdown */
      }
    };

    const transport = new StdioServerTransport(process.stdin, process.stdout, {
      maxBufferSize: MAX_RESPONSE_BYTES,
    });
    transport.onclose = () => {
      void shutdown();
    };
    process.stdin.once('end', () => {
      void shutdown();
    });
    process.once('SIGINT', () => {
      void shutdown();
    });
    process.once('SIGTERM', () => {
      void shutdown();
    });

    await server.connect(transport);
    return;
  }

  const result = await runTraeCliCommand(parsed, {
    stdout: process.stdout,
    stderr: process.stderr,
  });
  process.exitCode = result.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    const message = redactTraeSecrets(error instanceof Error ? error.message : String(error));
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
