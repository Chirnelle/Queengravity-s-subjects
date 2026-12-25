import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  acquireGuardianLock,
  guardianStatus,
  isPidAlive,
  parseGuardianArgs,
  probeDaemonHealth,
  reconcileOnce,
  runGuardian,
  runHook,
  spawnDaemonDetached,
} from '../../plugin/antigravity-subagent-hub/scripts/hub-daemon-guardian.mjs';
import { bootstrapGuardian as daemonBootstrapGuardian } from '../../plugin/antigravity-subagent-hub/scripts/hub-daemon.mjs';

const TOKEN = 'a'.repeat(64);
const INSTANCE = '12345678-1234-1234-1234-123456789abc';
const OTHER_INSTANCE = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-guardian-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function runtimeValue(port = 45123) {
  return { version: 1, port, token: TOKEN, instance: INSTANCE, pid: process.pid };
}

function writeRuntime(hubDir: string, value = runtimeValue()): void {
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(path.join(hubDir, 'runtime.json'), JSON.stringify(value));
}

function writeLock(hubDir: string, name: string, pid: number): void {
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(path.join(hubDir, name), JSON.stringify({ pid, startedAt: new Date().toISOString() }));
}

describe('parseGuardianArgs', () => {
  it('parses hook, guardian and status modes with flags', () => {
    expect(parseGuardianArgs(['--hook', '--data-dir', tmp])).toMatchObject({
      mode: 'hook',
      dataDir: path.resolve(tmp),
    });
    expect(
      parseGuardianArgs([
        '--guardian',
        '--check-interval-ms',
        '250',
        '--restart-cooldown-ms',
        '500',
        '--daemon-script',
        path.join(tmp, 'daemon.mjs'),
      ]),
    ).toMatchObject({
      mode: 'guardian',
      checkIntervalMs: 250,
      restartCooldownMs: 500,
      daemonScript: path.resolve(tmp, 'daemon.mjs'),
    });
    expect(parseGuardianArgs(['--status']).mode).toBe('status');
    expect(parseGuardianArgs([]).mode).toBe('status');
  });

  it('rejects invalid arguments', () => {
    expect(() => parseGuardianArgs(['--hook', '--status'])).toThrow(/Usage/);
    expect(() => parseGuardianArgs(['--guardian', '--data-dir'])).toThrow(/Usage/);
    expect(() => parseGuardianArgs(['--guardian', '--check-interval-ms', '1'])).toThrow(/Usage/);
    expect(() => parseGuardianArgs(['--bogus'])).toThrow(/Usage/);
  });
});

describe('runHook', () => {
  it('spawns one detached guardian and returns immediately when none is alive', () => {
    const calls: any[] = [];
    let unreffed = false;
    const spawnFn = (cmd: string, args: string[], options: any) => {
      calls.push({ cmd, args, options });
      return { pid: 4242, unref() { unreffed = true; } };
    };
    const result = runHook({ dataDir: tmp }, { spawnFn });
    expect(result).toEqual({ started: true, pid: 4242 });
    expect(unreffed).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0]).toMatch(/hub-daemon-guardian\.mjs$/);
    expect(calls[0].args.slice(1)).toEqual(['--guardian', '--data-dir', path.resolve(tmp)]);
    expect(calls[0].options).toMatchObject({ detached: true, stdio: 'ignore', windowsHide: true });
  });

  it('does not spawn when a guardian lock already has a live PID', () => {
    const hubDir = path.join(tmp, 'hub');
    writeLock(hubDir, 'guardian.lock', process.pid);
    let spawned = 0;
    const result = runHook({ dataDir: tmp }, { spawnFn: () => { spawned++; return { pid: 1, unref() {} }; } });
    expect(result).toEqual({ started: false, guardianPid: process.pid });
    expect(spawned).toBe(0);
  });

  it('replaces a stale guardian lock', () => {
    const hubDir = path.join(tmp, 'hub');
    const deadPid = 2147483646;
    expect(isPidAlive(deadPid)).toBe(false);
    writeLock(hubDir, 'guardian.lock', deadPid);
    const result = runHook({ dataDir: tmp }, { spawnFn: () => ({ pid: 4243, unref() {} }) });
    expect(result).toEqual({ started: true, pid: 4243 });
  });
});

describe('spawnDaemonDetached', () => {
  it('starts hub-daemon detached with idle timeout disabled', () => {
    const calls: any[] = [];
    let unreffed = false;
    const daemonScript = path.join(tmp, 'scripts', 'hub-daemon.mjs');
    const pid = spawnDaemonDetached(
      { dataDir: tmp, daemonScript },
      {
        spawnFn: (cmd: string, args: string[], options: any) => {
          calls.push({ cmd, args, options });
          return { pid: 5151, unref() { unreffed = true; } };
        },
        nodePath: 'C:\\node\\node.exe',
      },
    );
    expect(pid).toBe(5151);
    expect(unreffed).toBe(true);
    expect(calls[0].cmd).toBe('C:\\node\\node.exe');
    expect(calls[0].args).toEqual([daemonScript, '--data-dir', path.resolve(tmp), '--idle-timeout-ms', '0']);
    expect(calls[0].options).toMatchObject({ detached: true, stdio: 'ignore', windowsHide: true });
    expect(calls[0].options.env.AGY_HUB_MANAGED_BY_GUARDIAN).toBe('1');
  });
});

describe('daemon guardian bootstrap', () => {
  it('spawns a detached guardian unless the daemon is already guardian-managed', () => {
    const calls: any[] = [];
    let unreffed = false;
    const guardianScript = fileURLToPath(new URL('../../plugin/antigravity-subagent-hub/scripts/hub-daemon-guardian.mjs', import.meta.url));
    const spawnFn = (cmd: string, args: string[], options: any) => {
      calls.push({ cmd, args, options });
      return { pid: 8181, unref() { unreffed = true; } };
    };
    const pid = daemonBootstrapGuardian(tmp, { spawnFn, guardianScript, env: {} });
    expect(pid).toBe(8181);
    expect(unreffed).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual([guardianScript, '--guardian', '--data-dir', path.resolve(tmp)]);
    expect(calls[0].options).toMatchObject({
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: path.dirname(guardianScript),
    });
    expect(daemonBootstrapGuardian(tmp, {
      spawnFn,
      guardianScript,
      env: { AGY_HUB_MANAGED_BY_GUARDIAN: '1' },
    })).toBeNull();
    expect(daemonBootstrapGuardian(tmp, {
      spawnFn,
      guardianScript,
      env: { AGY_HUB_SKIP_GUARDIAN: '1' },
    })).toBeNull();
    expect(calls).toHaveLength(1);
  });
});

describe('reconcileOnce', () => {
  it('does not spawn when the runtime health probe succeeds', async () => {
    const hubDir = path.join(tmp, 'hub');
    writeRuntime(hubDir);
    let spawned = 0;
    const result = await reconcileOnce({
      hubDir,
      dataDir: tmp,
      probe: async () => true,
      spawnDaemon: () => { spawned++; return 1; },
      now: 10_000,
      cooldownMs: 5_000,
      state: { lastRestartAt: 0 },
    });
    expect(result).toMatchObject({ action: 'healthy', healthy: true, daemonPid: process.pid });
    expect(spawned).toBe(0);
  });

  it('spawns a missing daemon and honors the restart cooldown', async () => {
    const hubDir = path.join(tmp, 'hub');
    const calls: any[] = [];
    const state = { lastRestartAt: 0, restarts: 0, lastError: null };
    const spawnDaemon = (options: any) => { calls.push(options); return 6000; };
    const first = await reconcileOnce({
      hubDir, dataDir: tmp, daemonScript: path.join(tmp, 'daemon.mjs'),
      spawnDaemon, now: 10_000, cooldownMs: 5_000, state,
    });
    expect(first).toMatchObject({ action: 'spawned', daemonPid: 6000 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ dataDir: tmp, daemonScript: path.join(tmp, 'daemon.mjs') });
    expect(state.restarts).toBe(1);
    expect(state.lastRestartAt).toBe(10_000);

    const cooled = await reconcileOnce({
      hubDir, dataDir: tmp, spawnDaemon, now: 12_000, cooldownMs: 5_000, state,
    });
    expect(cooled.action).toBe('cooldown');
    expect(calls).toHaveLength(1);

    const later = await reconcileOnce({
      hubDir, dataDir: tmp, spawnDaemon, now: 15_001, cooldownMs: 5_000, state,
    });
    expect(later.action).toBe('spawned');
    expect(calls).toHaveLength(2);
  });

  it('waits when a live daemon lock exists and records spawn errors', async () => {
    const hubDir = path.join(tmp, 'hub');
    writeLock(hubDir, 'daemon.lock', process.pid);
    let spawned = 0;
    const locked = await reconcileOnce({
      hubDir, dataDir: tmp, probe: async () => true,
      spawnDaemon: () => { spawned++; return 1; }, state: {},
    });
    expect(locked.action).toBe('daemon_locked');
    expect(spawned).toBe(0);

    fs.rmSync(path.join(hubDir, 'daemon.lock'), { force: true });
    const state = { lastRestartAt: 0, restarts: 0, lastError: null };
    const failed = await reconcileOnce({
      hubDir, dataDir: tmp,
      spawnDaemon: () => { throw new Error('spawn failed'); },
      now: 20_000, cooldownMs: 5_000, state,
    });
    expect(failed.action).toBe('spawn_error');
    expect(failed.error).toBe('spawn failed');
    expect(state.lastError).toBe('spawn failed');
    expect(state.lastRestartAt).toBe(20_000);
  });
});

describe('acquireGuardianLock', () => {
  it('holds a single live lock, replaces stale locks, and releases cleanly', async () => {
    const hubDir = path.join(tmp, 'hub');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', () => resolve());
        child.once('error', reject);
      });
      writeLock(hubDir, 'guardian.lock', child.pid!);
      const blocked = acquireGuardianLock(hubDir, process.pid);
      expect(blocked.acquired).toBe(false);
      expect(blocked.existingPid).toBe(child.pid);
    } finally {
      child.kill();
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    }

    writeLock(hubDir, 'guardian.lock', 2147483646);
    const acquired = acquireGuardianLock(hubDir, process.pid);
    expect(acquired.acquired).toBe(true);
    expect(fs.existsSync(path.join(hubDir, 'guardian.lock'))).toBe(true);
    acquired.release();
    expect(fs.existsSync(path.join(hubDir, 'guardian.lock'))).toBe(false);
  });
});

describe('probeDaemonHealth', () => {
  it('validates token, instance, and live pid against the health route', async () => {
    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"ok":false}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, instance: INSTANCE, version: 1 }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as { port: number };
    const runtime = runtimeValue(address.port);
    try {
      expect(await probeDaemonHealth(runtime)).toBe(true);
      expect(await probeDaemonHealth({ ...runtime, instance: OTHER_INSTANCE })).toBe(false);
      expect(await probeDaemonHealth({ ...runtime, token: 'b'.repeat(64) })).toBe(false);
      expect(await probeDaemonHealth({ ...runtime, pid: 2147483646 })).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('runGuardian and guardianStatus', () => {
  it('runs a single guardian loop, blocks duplicates, and releases its lock on stop', async () => {
    const spawned: any[] = [];
    const handle = await runGuardian(
      { dataDir: tmp, checkIntervalMs: 50, restartCooldownMs: 1_000 },
      {
        probe: async () => false,
        spawnDaemon: (options: any) => { spawned.push(options); return 7001; },
      },
    );
    expect(handle.started).toBe(true);
    try {
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(spawned.length).toBeGreaterThanOrEqual(1);
      const second = await runGuardian({ dataDir: tmp }, { spawnDaemon: () => { throw new Error('no'); } });
      expect(second.started).toBe(false);
      expect(second.reason).toBe('already_locked');
    } finally {
      handle.stop();
    }
    expect(fs.existsSync(path.join(tmp, 'hub', 'guardian.lock'))).toBe(false);
  });

  it('reports status without exposing the runtime token', async () => {
    const hubDir = path.join(tmp, 'hub');
    writeRuntime(hubDir);
    writeLock(hubDir, 'guardian.lock', process.pid);
    const status = await guardianStatus({ dataDir: tmp }, { probe: async () => true });
    expect(status.guardian).toMatchObject({ running: true, pid: process.pid });
    expect(status.daemon).toMatchObject({
      healthy: true,
      runtimePresent: true,
      pid: process.pid,
      port: 45123,
      instance: INSTANCE,
      locked: false,
    });
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain(TOKEN);
    expect(serialized).not.toContain('token');
  });
});
