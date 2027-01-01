#!/usr/bin/env node
/**
 * Plugin-managed Subject Harness daemon guardian.
 *
 * The `antigravity-subagent-hub` plugin SessionStart hook invokes `--hook`.
 * That entrypoint is fast and non-blocking: it starts one detached `--guardian`
 * process when needed and exits. The guardian keeps the standalone Hub daemon
 * alive (restarting it with no idle timeout if it exits) and holds a single
 * `<dataDir>/hub/guardian.lock` while running.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DAEMON_SCRIPT = fileURLToPath(new URL('./hub-daemon.mjs', import.meta.url));
const DEFAULT_DATA_DIR = path.join(os.homedir(), '.gemini', 'antigravity');
const DEFAULT_CHECK_INTERVAL_MS = 5_000;
const DEFAULT_RESTART_COOLDOWN_MS = 15_000;
const DEFAULT_STATE_REFRESH_MS = 60_000;
const HEALTH_TIMEOUT_MS = 1_500;
const MAX_RUNTIME_BYTES = 8_192;
const TOKEN = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function parseGuardianArgs(args) {
  const usage =
    'Usage: node scripts/hub-daemon-guardian.mjs (--hook|--guardian|--status) [--data-dir DIR] [--check-interval-ms MS] [--restart-cooldown-ms MS] [--daemon-script PATH]';
  const options = {
    mode: 'status',
    dataDir: DEFAULT_DATA_DIR,
    checkIntervalMs: DEFAULT_CHECK_INTERVAL_MS,
    restartCooldownMs: DEFAULT_RESTART_COOLDOWN_MS,
    daemonScript: DAEMON_SCRIPT,
  };
  let explicitMode = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const next = args[i + 1];
    if (arg === '--hook' || arg === '--guardian' || arg === '--status') {
      if (explicitMode) throw new Error(usage);
      explicitMode = true;
      options.mode = arg.slice(2);
      continue;
    }
    if (arg === '--data-dir' || arg === '--daemon-script') {
      if (!next || next.startsWith('--')) throw new Error(usage);
      if (arg === '--data-dir') options.dataDir = path.resolve(next);
      else options.daemonScript = path.resolve(next);
      i++;
      continue;
    }
    if (arg === '--check-interval-ms' || arg === '--restart-cooldown-ms') {
      const ms = Number(next);
      if (!Number.isFinite(ms) || ms < 50) throw new Error(usage);
      if (arg === '--check-interval-ms') options.checkIntervalMs = Math.floor(ms);
      else options.restartCooldownMs = Math.floor(ms);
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

function readPidFile(lockPath) {
  try {
    const stat = fs.lstatSync(lockPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) return null;
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const pid = Number(parsed?.pid);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return { pid, startedAt: typeof parsed?.startedAt === 'string' ? parsed.startedAt : null };
  } catch {
    return null;
  }
}

export function acquireGuardianLock(hubDir, pid = process.pid) {
  fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(hubDir, 'guardian.lock');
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
        pid,
        release() {
          try {
            const existing = readPidFile(lockPath);
            if (existing?.pid === pid) fs.rmSync(lockPath, { force: true });
          } catch {
            /* best-effort */
          }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      const existing = readPidFile(lockPath);
      if (existing && isPidAlive(existing.pid)) {
        return { acquired: false, lockPath, existingPid: existing.pid, release() {} };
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

export function readRuntimeState(hubDir) {
  try {
    const filename = path.join(hubDir, 'runtime.json');
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_RUNTIME_BYTES) return null;
    const value = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (
      value?.version !== 1 ||
      typeof value.token !== 'string' || !TOKEN.test(value.token) ||
      typeof value.instance !== 'string' || !UUID.test(value.instance) ||
      !Number.isInteger(value.port) || value.port < 1 || value.port > 65535 ||
      !Number.isInteger(value.pid) || value.pid < 1
    ) return null;
    return value;
  } catch {
    return null;
  }
}

export function probeDaemonHealth(runtime, options = {}) {
  return new Promise((resolve) => {
    if (!runtime || !isPidAlive(runtime.pid)) return resolve(false);
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(Boolean(ok));
    };
    const timeoutMs = options.timeoutMs || HEALTH_TIMEOUT_MS;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: runtime.port,
        path: '/_hub/health',
        method: 'GET',
        headers: { Authorization: `Bearer ${runtime.token}`, Accept: 'application/json' },
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (body.length < 4096) body += chunk;
        });
        res.on('end', () => {
          if (res.statusCode !== 200) return finish(false);
          try {
            const parsed = JSON.parse(body);
            finish(parsed?.ok === true && parsed?.instance === runtime.instance);
          } catch {
            finish(false);
          }
        });
        res.on('error', () => finish(false));
      },
    );
    req.on('timeout', () => {
      req.destroy();
      finish(false);
    });
    req.on('error', () => finish(false));
    req.end();
  });
}

function isNodeBinaryName(candidate) {
  if (typeof candidate !== 'string') return false;
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  const base = trimmed.split(/[\\/]/).pop().toLowerCase();
  return base === 'node' || base === 'node.exe';
}

function recordSpawnError(hubDir, message, state = null) {
  if (!hubDir) return;
  if (state) {
    state.lastError = message;
    writeGuardianState(hubDir, state);
    return;
  }
  let existing = null;
  try {
    existing = JSON.parse(fs.readFileSync(path.join(hubDir, 'guardian-state.json'), 'utf8'));
  } catch {
    existing = null;
  }
  writeGuardianState(hubDir, {
    pid: existing?.pid ?? process.pid,
    startedAt: existing?.startedAt ?? new Date().toISOString(),
    restarts: existing?.restarts ?? 0,
    lastRestartAt: existing?.lastRestartAt ?? null,
    lastError: message,
  });
}

export function spawnDetached(scriptPath, args, deps = {}) {
  const spawnFn = deps.spawnFn || spawn;
  const nodePath = deps.nodePath || process.execPath;
  const env = { ...(deps.env || process.env) };
  if (!isNodeBinaryName(nodePath)) {
    env.ELECTRON_RUN_AS_NODE = '1';
  }
  const child = spawnFn(nodePath, [scriptPath, ...args], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: deps.cwd || path.dirname(scriptPath),
    env,
  });
  child?.on?.('error', (err) => {
    const message = err?.message || String(err);
    if (typeof deps.onError === 'function') {
      deps.onError(err, message);
    }
    if (deps.hubDir) {
      recordSpawnError(deps.hubDir, message, deps.state);
    }
  });
  child?.unref?.();
  return child?.pid ?? null;
}

export function spawnGuardianDetached(options = {}, deps = {}) {
  const guardianScript = path.resolve(options.guardianScript || deps.guardianScript || SCRIPT_PATH);
  const dataDir = path.resolve(options.dataDir || DEFAULT_DATA_DIR);
  const hubDir = deps.hubDir || path.join(dataDir, 'hub');
  return spawnDetached(guardianScript, ['--guardian', '--data-dir', dataDir], {
    ...deps,
    hubDir,
    cwd: path.dirname(guardianScript),
  });
}

export function spawnDaemonDetached(options = {}, deps = {}) {
  const daemonScript = path.resolve(options.daemonScript || deps.daemonScript || DAEMON_SCRIPT);
  const dataDir = path.resolve(options.dataDir || DEFAULT_DATA_DIR);
  const hubDir = deps.hubDir || path.join(dataDir, 'hub');
  const env = { ...(deps.env || process.env), AGY_HUB_MANAGED_BY_GUARDIAN: '1' };
  return spawnDetached(
    daemonScript,
    ['--data-dir', dataDir, '--idle-timeout-ms', '0'],
    { ...deps, hubDir, env, cwd: path.dirname(daemonScript) },
  );
}

export function runHook(options = {}, deps = {}) {
  const dataDir = path.resolve(options.dataDir || DEFAULT_DATA_DIR);
  const hubDir = path.join(dataDir, 'hub');
  try {
    const existing = readPidFile(path.join(hubDir, 'guardian.lock'));
    if (existing && isPidAlive(existing.pid)) return { started: false, guardianPid: existing.pid };
    const pid = spawnGuardianDetached(
      { dataDir, guardianScript: deps.guardianScript },
      { spawnFn: deps.spawnFn, nodePath: deps.nodePath, env: deps.env, hubDir, onError: deps.onError },
    );
    return { started: true, pid };
  } catch (err) {
    const message = err?.message || String(err);
    recordSpawnError(hubDir, message);
    return { started: false, error: message };
  }
}

export async function reconcileOnce(params = {}) {
  const {
    hubDir,
    dataDir = path.dirname(hubDir),
    daemonScript = DAEMON_SCRIPT,
    probe = probeDaemonHealth,
    spawnDaemon,
    cooldownMs = DEFAULT_RESTART_COOLDOWN_MS,
    staleLockThreshold = 3,
    now = Date.now(),
    state,
  } = params;
  const runtime = readRuntimeState(hubDir);
  const healthy = runtime ? Boolean(await probe(runtime)) : false;
  if (healthy) {
    if (state) {
      if (state.lastError) state.lastError = null;
      state.unhealthyLockPid = null;
      state.unhealthyLockStreak = 0;
    }
    return { action: 'healthy', healthy: true, daemonPid: runtime.pid };
  }

  const daemonLockPath = path.join(hubDir, 'daemon.lock');
  const daemonLock = readPidFile(daemonLockPath);
  if (daemonLock && isPidAlive(daemonLock.pid)) {
    const threshold = Math.max(1, Number(staleLockThreshold) || 3);
    let streak = 1;
    if (state) {
      streak = state.unhealthyLockPid === daemonLock.pid ? (Number(state.unhealthyLockStreak) || 0) + 1 : 1;
      state.unhealthyLockPid = daemonLock.pid;
      state.unhealthyLockStreak = streak;
    }
    if (streak < threshold || daemonLock.pid === process.pid) {
      return { action: 'daemon_locked', healthy: false, daemonPid: daemonLock.pid };
    }
    try {
      process.kill(daemonLock.pid, 'SIGKILL');
    } catch {
      /* already gone or not permitted */
    }
    try {
      fs.unlinkSync(daemonLockPath);
    } catch {
      /* ignore */
    }
    if (state) {
      state.unhealthyLockPid = null;
      state.unhealthyLockStreak = 0;
    }
  }

  const lastRestartAt = Number(state?.lastRestartAt) || 0;
  if (lastRestartAt > 0 && now - lastRestartAt < cooldownMs) {
    return { action: 'cooldown', healthy: false, retryInMs: cooldownMs - (now - lastRestartAt) };
  }

  const spawnFn = spawnDaemon || ((opts) => spawnDaemonDetached(opts, { hubDir, state }));
  let pid = null;
  let error = null;
  try {
    pid = spawnFn({ dataDir, daemonScript });
  } catch (err) {
    error = err?.message || String(err);
  }
  if (state) {
    state.lastRestartAt = now;
    if (error) state.lastError = error;
    else {
      state.restarts = (Number(state.restarts) || 0) + 1;
      state.lastError = null;
    }
  }
  return {
    action: error ? 'spawn_error' : 'spawned',
    healthy: false,
    daemonPid: pid,
    ...(error ? { error } : {}),
  };
}

function writeGuardianState(hubDir, state, nowMs = Date.now()) {
  try {
    fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
    const lastRestartAt =
      typeof state.lastRestartAt === 'string'
        ? state.lastRestartAt
        : state.lastRestartAt
          ? new Date(state.lastRestartAt).toISOString()
          : null;
    const payload = {
      pid: state.pid,
      startedAt: state.startedAt,
      restarts: state.restarts || 0,
      lastRestartAt,
      lastError: state.lastError || null,
      updatedAt: new Date(nowMs).toISOString(),
    };
    fs.writeFileSync(path.join(hubDir, 'guardian-state.json'), JSON.stringify(payload, null, 2) + '\n', {
      mode: 0o600,
    });
  } catch {
    /* best-effort diagnostics only */
  }
}

export async function runGuardian(options = {}, deps = {}) {
  const dataDir = path.resolve(options.dataDir || DEFAULT_DATA_DIR);
  const hubDir = path.join(dataDir, 'hub');
  const lock = acquireGuardianLock(hubDir);
  if (!lock.acquired) {
    return { started: false, reason: 'already_locked', existingPid: lock.existingPid ?? null };
  }
  const intervalMs = Math.max(50, Number(options.checkIntervalMs) || DEFAULT_CHECK_INTERVAL_MS);
  const cooldownMs =
    typeof options.restartCooldownMs === 'number' && options.restartCooldownMs >= 0
      ? options.restartCooldownMs
      : DEFAULT_RESTART_COOLDOWN_MS;
  const stateRefreshMs =
    typeof options.stateRefreshIntervalMs === 'number' && options.stateRefreshIntervalMs >= 0
      ? options.stateRefreshIntervalMs
      : DEFAULT_STATE_REFRESH_MS;
  const daemonScript = path.resolve(options.daemonScript || DAEMON_SCRIPT);
  const getNow = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const startNow = getNow();
  const state = {
    pid: process.pid,
    startedAt: new Date(startNow).toISOString(),
    restarts: 0,
    lastRestartAt: 0,
    lastError: null,
  };
  writeGuardianState(hubDir, state, startNow);

  let stopped = false;
  let ticking = false;
  let timer = null;
  let lastAction = null;
  let lastStateWriteAt = startNow;
  const onSignal = () => stop();
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    lock.release();
  };
  const tick = async () => {
    if (stopped || ticking) return;
    ticking = true;
    try {
      const now = getNow();
      const result = await reconcileOnce({
        hubDir,
        dataDir,
        daemonScript,
        cooldownMs,
        now,
        state,
        probe: deps.probe,
        spawnDaemon: deps.spawnDaemon,
      });
      if (stopped) return;
      const refreshDue = now - lastStateWriteAt >= stateRefreshMs;
      if (
        result.action !== lastAction ||
        result.action === 'spawned' ||
        result.action === 'spawn_error' ||
        refreshDue
      ) {
        writeGuardianState(hubDir, state, now);
        lastStateWriteAt = now;
        lastAction = result.action;
      }
    } catch (err) {
      const now = getNow();
      state.lastError = err?.message || String(err);
      writeGuardianState(hubDir, state, now);
      lastStateWriteAt = now;
    } finally {
      ticking = false;
    }
  };

  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  timer = setInterval(() => {
    void tick();
  }, intervalMs);
  void tick();
  return { started: true, pid: process.pid, dataDir, hubDir, lockPath: lock.lockPath, state, stop, tick };
}

export async function guardianStatus(options = {}, deps = {}) {
  const dataDir = path.resolve(options.dataDir || DEFAULT_DATA_DIR);
  const hubDir = path.join(dataDir, 'hub');
  const guardianLock = readPidFile(path.join(hubDir, 'guardian.lock'));
  const daemonLock = readPidFile(path.join(hubDir, 'daemon.lock'));
  const runtime = readRuntimeState(hubDir);
  const probe = deps.probe || probeDaemonHealth;
  const healthy = runtime ? Boolean(await probe(runtime)) : false;
  let state = null;
  try {
    state = JSON.parse(fs.readFileSync(path.join(hubDir, 'guardian-state.json'), 'utf8'));
  } catch {
    state = null;
  }
  return {
    dataDir,
    guardian: {
      running: Boolean(guardianLock && isPidAlive(guardianLock.pid)),
      pid: guardianLock?.pid ?? null,
    },
    daemon: {
      healthy,
      runtimePresent: Boolean(runtime),
      pid: runtime?.pid ?? (daemonLock && isPidAlive(daemonLock.pid) ? daemonLock.pid : null),
      port: runtime?.port ?? null,
      instance: runtime?.instance ?? null,
      locked: Boolean(daemonLock && isPidAlive(daemonLock.pid)),
    },
    state,
  };
}

export function runGuardianCli(args = process.argv.slice(2)) {
  const options = parseGuardianArgs(args);
  if (options.mode === 'hook') {
    try {
      runHook(options);
    } catch {
      /* SessionStart hook must stay non-blocking and exit 0 */
    }
    process.stdout.write('{}\n');
    process.exitCode = 0;
    return Promise.resolve();
  }
  if (options.mode === 'guardian') {
    return runGuardian(options).catch((err) => {
      process.stderr.write(`${err?.message || String(err)}\n`);
      process.exitCode = 1;
    });
  }
  return guardianStatus(options)
    .then((status) => console.log(JSON.stringify(status, null, 2)))
    .catch((err) => {
      process.stderr.write(`${err?.message || String(err)}\n`);
      process.exitCode = 1;
    });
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
  try {
    const pending = runGuardianCli(process.argv.slice(2));
    pending?.catch?.((err) => {
      process.stderr.write(`${err?.message || String(err)}\n`);
      process.exitCode = 1;
    });
  } catch (err) {
    process.stderr.write(`${err?.message || String(err)}\n`);
    process.exitCode = 1;
  }
}
