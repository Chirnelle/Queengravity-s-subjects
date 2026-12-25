import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';
import { createHubRuntime } from '../hub/index';
import {
  acquireDaemonLock,
  parseDaemonArgs,
  resolveHubRuntimeModule,
  startStandaloneHubDaemon,
} from '../../scripts/hub-daemon.mjs';
import {
  ensureHubRuntime,
  parseHubOptions,
  readRuntime,
  shouldAutoStartHub,
} from '../../scripts/hub-mcp-server.mjs';

const roots: string[] = [];
const activeHandles: Array<{ stop: (reason?: string) => Promise<void> }> = [];
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

function tempDir(prefix = 'agy-hub-daemon-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function getJson(port: number, route: string, token?: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: route,
        method: 'GET',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body: any = text;
          try {
            body = JSON.parse(text);
          } catch {
            /* keep raw */
          }
          resolve({ status: res.statusCode || 0, body });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

afterEach(async () => {
  while (activeHandles.length) {
    const h = activeHandles.pop()!;
    await h.stop('test_cleanup').catch(() => {});
  }
  while (roots.length) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe('P0 standalone Hub daemon', () => {
  it('parses daemon CLI flags and rejects invalid options', () => {
    const customDir = path.join(os.tmpdir(), 'hub-daemon-custom');
    const parsed = parseDaemonArgs([
      '--data-dir',
      customDir,
      '--port',
      '0',
      '--idle-timeout-ms',
      '60000',
      '--check-interval-ms',
      '250',
    ]);
    expect(parsed.dataDir).toBe(path.resolve(customDir));
    expect(parsed.port).toBe(0);
    expect(parsed.idleTimeoutMs).toBe(60000);
    expect(parsed.checkIntervalMs).toBe(250);
    expect(() => parseDaemonArgs(['--unknown'])).toThrow('Usage');
    expect(() => parseDaemonArgs(['--port', '99999'])).toThrow('Usage');
  });

  it('resolves plugin-local bundled runtime before repo dist fallback', () => {
    const pluginDir = path.join(tempDir(), 'plugin');
    fs.mkdirSync(path.join(pluginDir, 'runtime', 'hub'), { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'runtime', 'hub', 'index.js'), 'module.exports = {};\n');
    expect(resolveHubRuntimeModule({ pluginRoot: pluginDir, env: {} })).toBe(
      path.join(pluginDir, 'runtime', 'hub', 'index.js'),
    );
    const sourcePluginDir = path.join(REPO_ROOT, 'plugin', 'antigravity-subagent-hub');
    expect(resolveHubRuntimeModule({ pluginRoot: sourcePluginDir, env: {} })).toBe(
      path.join(REPO_ROOT, 'dist', 'hub', 'index.js'),
    );
  });

  it('enforces single-flight lock and cleans stale PID locks', () => {
    const hubDir = path.join(tempDir(), 'hub');
    const first = acquireDaemonLock(hubDir, process.pid);
    expect(first.acquired).toBe(true);

    // Another PID while our live PID holds the lock must not acquire.
    const second = acquireDaemonLock(hubDir, process.pid + 12345);
    expect(second.acquired).toBe(false);
    expect(second.existingPid).toBe(process.pid);
    first.release();
    expect(fs.existsSync(path.join(hubDir, 'daemon.lock'))).toBe(false);

    // Stale lock with dead PID is automatically replaced.
    fs.writeFileSync(
      path.join(hubDir, 'daemon.lock'),
      JSON.stringify({ pid: 999999, startedAt: new Date().toISOString() }),
      'utf8',
    );
    const recovered = acquireDaemonLock(hubDir, process.pid);
    expect(recovered.acquired).toBe(true);
    recovered.release();
  });

  it('serves /_hub/state with Bearer auth and yields cleanly on Desktop takeover', async () => {
    const dataDir = tempDir();
    let stopReason = '';
    let resolveStopped!: () => void;
    const stoppedPromise = new Promise<void>((r) => {
      resolveStopped = r;
    });

    const handle = await startStandaloneHubDaemon(
      {
        dataDir,
        port: 0,
        idleTimeoutMs: 60_000,
        checkIntervalMs: 60,
        onStopped: (reason: string) => {
          stopReason = reason;
          resolveStopped();
        },
      },
      { createHubRuntime },
    );
    expect(handle.started).toBe(true);
    if (!handle.started) return;
    activeHandles.push(handle);

    const runtime = readRuntime(dataDir);
    expect(runtime.port).toBe(handle.port);
    expect(runtime.instance).toBe(handle.instance);

    const unauth = await getJson(runtime.port, '/_hub/state');
    expect(unauth.status).toBe(401);

    const auth = await getJson(runtime.port, '/_hub/state', runtime.token);
    expect(auth.status).toBe(200);
    expect(auth.body.version).toBe(1);
    expect(typeof auth.body.state).toBe('object');

    // Simulate Antigravity Desktop taking over runtime.json with a new instance UUID.
    const desktopInfo = {
      version: 1,
      port: 50999,
      pid: process.pid,
      instance: randomUUID(),
      token: randomBytes(32).toString('hex'),
    };
    fs.writeFileSync(path.join(dataDir, 'hub', 'runtime.json'), JSON.stringify(desktopInfo), 'utf8');

    await stoppedPromise;
    expect(stopReason).toBe('desktop_takeover');
    // Standalone daemon must NOT delete Desktop's runtime.json.
    expect(readRuntime(dataDir).instance).toBe(desktopInfo.instance);
    expect(fs.existsSync(path.join(dataDir, 'hub', 'daemon.lock'))).toBe(false);
  });

  it('shuts down automatically after idleTimeoutMs with 0 active tasks', async () => {
    const dataDir = tempDir();
    let stopReason = '';
    let resolveStopped!: () => void;
    const stoppedPromise = new Promise<void>((r) => {
      resolveStopped = r;
    });

    const handle = await startStandaloneHubDaemon(
      {
        dataDir,
        port: 0,
        idleTimeoutMs: 120,
        checkIntervalMs: 50,
        onStopped: (reason: string) => {
          stopReason = reason;
          resolveStopped();
        },
      },
      { createHubRuntime },
    );
    expect(handle.started).toBe(true);
    if (!handle.started) return;
    activeHandles.push(handle);

    await stoppedPromise;
    expect(stopReason).toBe('idle_timeout');
    expect(fs.existsSync(path.join(dataDir, 'hub', 'runtime.json'))).toBe(false);
  });

  it('auto-starts standalone Hub on demand from MCP server when Hub is offline', async () => {
    const dataDir = tempDir();
    expect(parseHubOptions(['--no-auto-start']).autoStart).toBe(false);
    expect(shouldAutoStartHub({ autoStart: false })).toBe(false);
    expect(shouldAutoStartHub({ autoStart: true })).toBe(true);

    let spawnedCount = 0;
    const fetched = await ensureHubRuntime(
      {
        dataDirectory: dataDir,
        autoStart: true,
        autoStartTimeoutMs: 5000,
        spawnDaemon: async (opts: { dataDirectory: string }) => {
          spawnedCount += 1;
          const handle = await startStandaloneHubDaemon(
            { dataDir: opts.dataDirectory, port: 0, idleTimeoutMs: 60_000, checkIntervalMs: 1000 },
            { createHubRuntime },
          );
          if (handle.started) activeHandles.push(handle);
        },
      },
      AbortSignal.timeout(6000),
    );

    expect(spawnedCount).toBe(1);
    expect(fetched.snapshot.version).toBe(1);
    expect(fetched.runtime.port).toBeGreaterThan(0);

    // Second call reuses the running standalone daemon without spawning again.
    const second = await ensureHubRuntime(
      {
        dataDirectory: dataDir,
        autoStart: true,
        spawnDaemon: async () => {
          spawnedCount += 1;
        },
      },
      AbortSignal.timeout(5000),
    );
    expect(spawnedCount).toBe(1);
    expect(second.runtime.instance).toBe(fetched.runtime.instance);
  });
});
