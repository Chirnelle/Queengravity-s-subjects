#!/usr/bin/env node
/**
 * Standalone out-of-process Subject Harness daemon (P0).
 *
 * Runs the pure-Node Hub runtime (`dist/hub/index.js`) outside Antigravity's
 * `app.asar` so `subagent-hub` MCP calls keep working even right after an
 * Antigravity auto-update wipes the Electron patch.
 *
 * Lifecycle:
 * - Acquires `<dataDir>/hub/daemon.lock` (single-flight; cleans stale PID locks).
 * - Binds loopback `127.0.0.1:<port>` (ephemeral port 0 by default) and writes
 *   `<dataDir>/hub/runtime.json` with a unique `instance` UUID.
 * - Watches `<dataDir>/hub/runtime.json`: if Antigravity Desktop's in-app Hub
 *   takes over (different `instance`) and no tasks are active, exits cleanly
 *   without touching Desktop's `runtime.json`.
 * - Shuts down cleanly after `--idle-timeout-ms` of inactivity (default 30 min).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUARDIAN_SCRIPT = fileURLToPath(new URL('./hub-daemon-guardian.mjs', import.meta.url));
const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_CHECK_INTERVAL_MS = 5_000;

export function resolveHubRuntimeModule(options = {}) {
  const env = options.env || process.env;
  const explicit = options.runtimeModule || env.AGY_HUB_RUNTIME_MODULE;
  if (explicit) return path.resolve(explicit);
  const pluginRoot = path.resolve(options.pluginRoot || PLUGIN_ROOT);
  const candidates = [];
  if (options.runtimeRoot) candidates.push(path.join(path.resolve(options.runtimeRoot), 'hub', 'index.js'));
  candidates.push(path.join(pluginRoot, 'runtime', 'hub', 'index.js'));
  candidates.push(path.resolve(pluginRoot, '..', '..', 'dist', 'hub', 'index.js'));
  return candidates.find((candidate) => fs.existsSync(candidate)) || candidates[0];
}

export function parseDaemonArgs(args) {
  const usage =
    'Usage: node scripts/hub-daemon.mjs [--data-dir DIRECTORY] [--port PORT] [--idle-timeout-ms MS] [--check-interval-ms MS]';
  const options = {
    dataDir: path.join(os.homedir(), '.gemini', 'antigravity'),
    port: 0,
    idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
    checkIntervalMs: DEFAULT_CHECK_INTERVAL_MS,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const next = args[i + 1];
    if (arg === '--data-dir') {
      if (!next || next.startsWith('--')) throw new Error(usage);
      options.dataDir = path.resolve(next);
      i++;
      continue;
    }
    if (arg === '--port') {
      const port = Number(next);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(usage);
      options.port = port;
      i++;
      continue;
    }
    if (arg === '--idle-timeout-ms') {
      const ms = Number(next);
      if (!Number.isFinite(ms) || ms < 0) throw new Error(usage);
      options.idleTimeoutMs = Math.floor(ms);
      i++;
      continue;
    }
    if (arg === '--check-interval-ms') {
      const ms = Number(next);
      if (!Number.isFinite(ms) || ms < 50) throw new Error(usage);
      options.checkIntervalMs = Math.floor(ms);
      i++;
      continue;
    }
    throw new Error(usage);
  }
  return options;
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function acquireDaemonLock(hubDir, pid = process.pid) {
  fs.mkdirSync(hubDir, { recursive: true });
  const lockPath = path.join(hubDir, 'daemon.lock');
  const payload = JSON.stringify({ pid, startedAt: new Date().toISOString() }) + '\n';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, payload, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return {
        acquired: true,
        lockPath,
        release() {
          try {
            const raw = fs.readFileSync(lockPath, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed?.pid === pid) fs.rmSync(lockPath, { force: true });
          } catch {
            /* best-effort */
          }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let existingPid = null;
      try {
        const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        existingPid = Number(parsed?.pid);
      } catch {
        existingPid = null;
      }
      if (existingPid && existingPid !== pid && isPidAlive(existingPid)) {
        return { acquired: false, lockPath, existingPid, release() {} };
      }
      try {
        fs.rmSync(lockPath, { force: true });
      } catch {
        /* retry once */
      }
    }
  }
  return { acquired: false, lockPath, existingPid: null, release() {} };
}

function readRuntimeInstance(hubDir) {
  try {
    const raw = fs.readFileSync(path.join(hubDir, 'runtime.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return typeof parsed?.instance === 'string' ? parsed.instance : null;
  } catch {
    return null;
  }
}

function getActiveTaskCount(runtime) {
  try {
    const state = runtime?.store?.getState?.();
    if (typeof state?.activeTasks === 'number') return state.activeTasks;
    const running = runtime?.tasks?.listActive?.();
    if (Array.isArray(running)) return running.length;
  } catch {
    /* ignore */
  }
  return 0;
}

export async function startStandaloneHubDaemon(options = {}, deps = {}) {
  const dataDir = path.resolve(options.dataDir || path.join(os.homedir(), '.gemini', 'antigravity'));
  const hubDir = path.join(dataDir, 'hub');
  const port = Number.isInteger(options.port) ? options.port : 0;
  const idleTimeoutMs =
    typeof options.idleTimeoutMs === 'number' && options.idleTimeoutMs >= 0
      ? options.idleTimeoutMs
      : DEFAULT_IDLE_TIMEOUT_MS;
  const checkIntervalMs =
    typeof options.checkIntervalMs === 'number' && options.checkIntervalMs >= 50
      ? options.checkIntervalMs
      : DEFAULT_CHECK_INTERVAL_MS;

  const lock = acquireDaemonLock(hubDir);
  if (!lock.acquired) {
    return { started: false, reason: 'already_locked', existingPid: lock.existingPid ?? null };
  }

  let createHubRuntimeFn = deps.createHubRuntime;
  if (!createHubRuntimeFn) {
    const require = createRequire(import.meta.url);
    const hubModPath = resolveHubRuntimeModule({
      runtimeModule: options.runtimeModule || deps.runtimeModule,
      runtimeRoot: options.runtimeRoot || deps.runtimeRoot,
      pluginRoot: options.pluginRoot || deps.pluginRoot,
      env: options.env || deps.env || process.env,
    });
    if (!fs.existsSync(hubModPath)) {
      lock.release();
      throw new Error(`HUB_BUILD_MISSING: ${hubModPath} not found. Run npm run build first.`);
    }
    const mod = require(hubModPath);
    createHubRuntimeFn = mod.createHubRuntime;
  }

  let runtime;
  let lastActivityAt = Date.now();
  let stopped = false;
  let timer = null;

  try {
    runtime = await createHubRuntimeFn({
      dataDir,
      host: '127.0.0.1',
      port,
      onBroadcast: () => {
        lastActivityAt = Date.now();
      },
      onLiveDelta: () => {
        lastActivityAt = Date.now();
      },
    });
  } catch (err) {
    lock.release();
    throw err;
  }

  const stop = async (reason = 'manual') => {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    try {
      await runtime.stop();
    } finally {
      lock.release();
      options.onStopped?.(reason);
    }
  };

  timer = setInterval(() => {
    if (stopped) return;
    const active = getActiveTaskCount(runtime);
    if (active > 0) {
      lastActivityAt = Date.now();
      return;
    }
    const currentInstance = readRuntimeInstance(hubDir);
    if (currentInstance && currentInstance !== runtime.instance) {
      void stop('desktop_takeover');
      return;
    }
    if (idleTimeoutMs > 0 && Date.now() - lastActivityAt >= idleTimeoutMs) {
      void stop('idle_timeout');
    }
  }, checkIntervalMs);
  timer.unref?.();

  return {
    started: true,
    runtime,
    dataDir,
    hubDir,
    port: runtime.port,
    instance: runtime.instance,
    stop,
  };
}

export function bootstrapGuardian(dataDir, deps = {}) {
  const env = deps.env || process.env;
  if (env.VITEST || env.AGY_HUB_SKIP_GUARDIAN === '1') return null;
  if (env.AGY_HUB_MANAGED_BY_GUARDIAN === '1') return null;
  const guardianScript = deps.guardianScript || GUARDIAN_SCRIPT;
  const spawnFn = deps.spawnFn || spawn;
  const nodePath = deps.nodePath || process.execPath;
  try {
    if (!fs.existsSync(guardianScript)) return null;
    const child = spawnFn(
      nodePath,
      [guardianScript, '--guardian', '--data-dir', path.resolve(dataDir)],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        cwd: path.dirname(guardianScript),
        env: { ...env },
      },
    );
    child?.unref?.();
    return child?.pid ?? null;
  } catch {
    return null;
  }
}

export async function runDaemonCli(args = process.argv.slice(2)) {
  const opts = parseDaemonArgs(args);
  const handle = await startStandaloneHubDaemon({
    ...opts,
    onStopped: () => {
      process.exitCode = 0;
    },
  });
  if (!handle.started) {
    process.exitCode = 0;
    return null;
  }
  bootstrapGuardian(opts.dataDir);
  const shutdown = () => {
    void handle.stop('signal').finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return handle;
}

function isEntrypoint(entryPath, moduleUrl) {
  if (!entryPath) return false;
  const selfPath = fileURLToPath(moduleUrl);
  try {
    return fs.realpathSync(entryPath) === fs.realpathSync(selfPath);
  } catch {
    return path.resolve(entryPath) === path.resolve(selfPath);
  }
}

if (isEntrypoint(process.argv[1], import.meta.url)) {
  runDaemonCli().catch((err) => {
    process.stderr.write(`${err?.message || String(err)}\n`);
    process.exitCode = 1;
  });
}
