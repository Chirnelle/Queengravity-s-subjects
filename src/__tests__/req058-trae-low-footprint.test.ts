/**
 * REQ-058 — Ultra-low-footprint TRAE IDE Worker: lifecycle config defaults,
 * slim isolated profile builder, off-screen launch args, on-demand cold start,
 * idle TTL reaper and cooldown process-tree cleanup.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import {
  generateTraeLocalToken,
  loadOrCreateTraeWorkerConfig,
  traeWorkerConfigPath,
  updateTraeWorkerConfigFile,
  validateTraeWorkerConfig,
} from '../hub/ide/config';
import {
  buildTraeOffscreenArgs,
  buildTraeProfileArgs,
  buildTraeSlimSettings,
  defaultTraeSlimProfilePaths,
  detectDefaultTraeProfileDir,
  prepareTraeSlimProfile,
} from '../hub/ide/traeSlimProfile';
import { TraeWorkerManager, type TraeWorkerManagerOptions } from '../hub/ide/traeWorkerManager';
import {
  TRAE_DEFAULT_IDLE_TTL_MS,
  TRAE_DEFAULT_LIFECYCLE_MODE,
  TRAE_DEFAULT_OFFSCREEN_WINDOW,
  TRAE_DEFAULT_SLIM_PROFILE,
  TRAE_MAX_IDLE_TTL_MS,
  TRAE_MIN_IDLE_TTL_MS,
  TraeWorkerError,
  resolveTraeLifecycleSettings,
} from '../hub/ide/types';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const tempDirs: string[] = [];
const managers: TraeWorkerManager[] = [];

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    try {
      await manager.stop();
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks();
});

function makeTempDir(prefix = 'agy-req058-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeHubDir(overrides: Record<string, unknown> = {}): { hubDir: string; token: string } {
  const hubDir = makeTempDir('agy-req058-hub-');
  const token = generateTraeLocalToken();
  fs.writeFileSync(
    path.join(hubDir, 'trae-worker.json'),
    JSON.stringify(
      {
        exePath: '',
        cdpPort: 9222,
        mcpPort: 0,
        localToken: token,
        selectorsPath: path.join(hubDir, 'trae-selectors.json'),
        ...overrides,
      },
      null,
      2,
    ),
    'utf8',
  );
  return { hubDir, token };
}

function catchTraeError(fn: () => unknown): TraeWorkerError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(TraeWorkerError);
    return err as TraeWorkerError;
  }
  throw new Error('Expected TraeWorkerError to be thrown');
}

function makeCdpFetch(getTargets: () => unknown[]): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(getTargets()), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
}

function makeSpawn(pidOrPids: number | number[] = 5001) {
  const pids = Array.isArray(pidOrPids) ? [...pidOrPids] : [pidOrPids];
  const calls: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
  const spawnImpl = (cmd: string, args: string[], opts: Record<string, unknown>) => {
    calls.push({ cmd, args: [...args], opts });
    const pid = pids.length > 1 ? pids.shift()! : pids[0];
    return { pid, on: vi.fn(), unref: vi.fn() } as unknown as ReturnType<typeof nodeSpawn>;
  };
  return {
    calls,
    spawnImpl: spawnImpl as unknown as typeof nodeSpawn,
  };
}

function makeManager(
  hubDir: string,
  extra: Partial<TraeWorkerManagerOptions> = {},
): TraeWorkerManager {
  const manager = new TraeWorkerManager({
    hubDir,
    fetchImpl: makeCdpFetch(() => []),
    processEnv: {},
    idleKillGraceMs: 0,
    killProcessTreeImpl: vi.fn(),
    ...extra,
  });
  managers.push(manager);
  return manager;
}

interface ManagerInternals {
  active: unknown;
  onIdleReaperFired(): Promise<void>;
  setCooldown(retryAfterSec: number, reason: string, taskId?: string): void;
  runColdStart(workspacePath: string, signal?: AbortSignal): Promise<void>;
}

function internalsOf(manager: TraeWorkerManager): ManagerInternals {
  return manager as unknown as ManagerInternals;
}

describe('REQ-058 TRAE low-footprint lifecycle and slim profile', () => {
  it('applies lifecycle defaults, validates/clamps config, and persists new fields without losing the token', () => {
    expect(resolveTraeLifecycleSettings({})).toEqual({
      lifecycleMode: TRAE_DEFAULT_LIFECYCLE_MODE,
      idleTtlMs: TRAE_DEFAULT_IDLE_TTL_MS,
      offscreenWindow: TRAE_DEFAULT_OFFSCREEN_WINDOW,
      slimProfile: TRAE_DEFAULT_SLIM_PROFILE,
    });
    expect(resolveTraeLifecycleSettings({ lifecycleMode: 'bogus' as never }).lifecycleMode).toBe(
      TRAE_DEFAULT_LIFECYCLE_MODE,
    );
    expect(resolveTraeLifecycleSettings({ idleTtlMs: Number.NaN }).idleTtlMs).toBe(
      TRAE_DEFAULT_IDLE_TTL_MS,
    );

    const { hubDir, token } = makeHubDir();

    const badMode = catchTraeError(() => validateTraeWorkerConfig({ lifecycleMode: 'always' }, hubDir));
    expect(badMode.code).toBe('INVALID_CONFIG');
    expect(badMode.status).toBe(400);

    const badTtl = catchTraeError(() => validateTraeWorkerConfig({ idleTtlMs: -1 }, hubDir));
    expect(badTtl.code).toBe('INVALID_CONFIG');

    const badBool = catchTraeError(() => validateTraeWorkerConfig({ offscreenWindow: 'yes' }, hubDir));
    expect(badBool.code).toBe('INVALID_CONFIG');

    expect(validateTraeWorkerConfig({ idleTtlMs: 1 }, hubDir).idleTtlMs).toBe(TRAE_MIN_IDLE_TTL_MS);
    expect(validateTraeWorkerConfig({ idleTtlMs: 99_999_999 }, hubDir).idleTtlMs).toBe(
      TRAE_MAX_IDLE_TTL_MS,
    );

    const valid = validateTraeWorkerConfig(
      {
        offscreenWindow: false,
        slimProfile: true,
        profileSeedDir: '  seed-profile  ',
        localToken: token,
      },
      hubDir,
    );
    expect(valid.offscreenWindow).toBe(false);
    expect(valid.slimProfile).toBe(true);
    expect(valid.profileSeedDir).toBe('seed-profile');
    expect(valid.localToken).toBe(token);

    const loaded = loadOrCreateTraeWorkerConfig(hubDir);
    expect(loaded.changed).toBe(true);
    expect(loaded.config.lifecycleMode).toBe('on_demand');
    expect(loaded.config.idleTtlMs).toBe(180000);
    expect(loaded.config.offscreenWindow).toBe(true);
    expect(loaded.config.slimProfile).toBe(false);
    expect(loaded.config.localToken).toBe(token);

    const updated = updateTraeWorkerConfigFile(hubDir, {
      lifecycleMode: 'persistent',
      idleTtlMs: 60000,
      offscreenWindow: false,
      slimProfile: true,
      profileSeedDir: 'seed-profile',
    });
    expect(updated.config.lifecycleMode).toBe('persistent');
    expect(updated.config.idleTtlMs).toBe(60000);
    expect(updated.config.offscreenWindow).toBe(false);
    expect(updated.config.slimProfile).toBe(true);
    expect(updated.config.profileSeedDir).toBe('seed-profile');
    expect(updated.config.localToken).toBe(token);

    const savedRaw = JSON.parse(fs.readFileSync(traeWorkerConfigPath(hubDir), 'utf8'));
    expect(savedRaw.lifecycleMode).toBe('persistent');
    expect(savedRaw.idleTtlMs).toBe(60000);
    expect(savedRaw.offscreenWindow).toBe(false);
    expect(savedRaw.slimProfile).toBe(true);
    expect(savedRaw.profileSeedDir).toBe('seed-profile');
    expect(savedRaw.localToken).toBe(token);

    const cleared = updateTraeWorkerConfigFile(hubDir, { profileSeedDir: '' });
    expect(cleared.config.profileSeedDir).toBeUndefined();
    expect('profileSeedDir' in JSON.parse(fs.readFileSync(traeWorkerConfigPath(hubDir), 'utf8'))).toBe(
      false,
    );
    expect(cleared.config.localToken).toBe(token);

    const badPatch = catchTraeError(() => updateTraeWorkerConfigFile(hubDir, { idleTtlMs: -10 }));
    expect(badPatch.code).toBe('INVALID_CONFIG');
  });

  it('builds off-screen/profile args and slim settings consistently', () => {
    expect(buildTraeOffscreenArgs(false)).toEqual([]);
    expect(buildTraeOffscreenArgs(true)).toEqual([
      '--window-position=-32000,-32000',
      '--window-size=900,700',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion',
    ]);

    expect(buildTraeProfileArgs({}, {})).toEqual([]);
    expect(
      buildTraeProfileArgs(
        { userDataDir: 'profile-a', extensionsDir: 'ext-a' },
        { userDataDir: 'profile-b', extensionsDir: 'ext-b' },
      ),
    ).toEqual(['--user-data-dir=profile-a', '--extensions-dir=ext-a']);
    expect(buildTraeProfileArgs({}, { userDataDir: 'profile-b', extensionsDir: 'ext-b' })).toEqual([
      '--user-data-dir=profile-b',
      '--extensions-dir=ext-b',
    ]);

    const settings = buildTraeSlimSettings();
    expect(settings['telemetry.telemetryLevel']).toBe('off');
    expect(settings['update.mode']).toBe('none');
    expect(settings['git.enabled']).toBe(false);
    expect(settings['git.autofetch']).toBe(false);
    expect(settings['editor.quickSuggestions']).toBe(false);
    expect(settings['files.watcherExclude']).toEqual({
      '**/node_modules/**': true,
      '**/.git/objects/**': true,
    });
  });

  it('detects the default TRAE profile directory, preferring Trae CN', () => {
    const appData = makeTempDir('agy-req058-appdata-');
    expect(detectDefaultTraeProfileDir({ APPDATA: appData }, 'win32')).toBeUndefined();

    fs.mkdirSync(path.join(appData, 'Trae'), { recursive: true });
    expect(detectDefaultTraeProfileDir({ APPDATA: appData }, 'win32')).toBe(path.join(appData, 'Trae'));

    fs.mkdirSync(path.join(appData, 'Trae CN'), { recursive: true });
    expect(detectDefaultTraeProfileDir({ APPDATA: appData }, 'win32')).toBe(
      path.join(appData, 'Trae CN'),
    );

    const home = makeTempDir('agy-req058-home-');
    const macDir = path.join(home, 'Library', 'Application Support', 'Trae');
    fs.mkdirSync(macDir, { recursive: true });
    expect(detectDefaultTraeProfileDir({ HOME: home }, 'darwin')).toBe(macDir);

    const xdg = makeTempDir('agy-req058-xdg-');
    const linuxDir = path.join(xdg, 'Trae');
    fs.mkdirSync(linuxDir, { recursive: true });
    expect(detectDefaultTraeProfileDir({ HOME: home, XDG_CONFIG_HOME: xdg }, 'linux')).toBe(linuxDir);
  });

  it('prepareTraeSlimProfile is a no-op when disabled and builds an isolated profile when enabled', () => {
    const hubDir = makeTempDir('agy-req058-slim-off-');
    const token = generateTraeLocalToken();
    const baseConfig = validateTraeWorkerConfig(
      {
        exePath: 'C:\\Fake\\Trae.exe',
        mcpPort: 18765,
        localToken: token,
      },
      hubDir,
    );
    const disabled = prepareTraeSlimProfile({ hubDir, config: baseConfig, env: {} });
    expect(disabled).toEqual({ enabled: false });
    expect(fs.existsSync(defaultTraeSlimProfilePaths(hubDir).profileDir)).toBe(false);

    const seedDir = makeTempDir('agy-req058-seed-');
    fs.mkdirSync(path.join(seedDir, 'Network'), { recursive: true });
    fs.mkdirSync(path.join(seedDir, 'User', 'globalStorage'), { recursive: true });
    fs.mkdirSync(path.join(seedDir, 'Local Storage', 'leveldb'), { recursive: true });
    fs.writeFileSync(path.join(seedDir, 'Local State'), '{"os_crypt":{"encrypted_key":"dummy"}}');
    fs.writeFileSync(path.join(seedDir, 'Network', 'Cookies'), 'cookie-test-bytes');
    fs.writeFileSync(
      path.join(seedDir, 'User', 'globalStorage', 'storage.json'),
      '{"telemetry.machineId":"x"}',
    );
    fs.writeFileSync(path.join(seedDir, 'Local Storage', 'leveldb', '000001.ldb'), 'leveldb-data');

    const enabledHub = makeTempDir('agy-req058-slim-on-');
    const paths = defaultTraeSlimProfilePaths(enabledHub);
    fs.mkdirSync(path.join(paths.profileDir, 'User'), { recursive: true });
    fs.writeFileSync(path.join(paths.profileDir, 'User', 'settings.json'), '{"editor.fontSize":16}');

    const slimConfig = {
      ...validateTraeWorkerConfig(
        {
          exePath: 'C:\\Fake\\Trae.exe',
          mcpPort: 18765,
          localToken: token,
          slimProfile: true,
          profileSeedDir: seedDir,
        },
        enabledHub,
      ),
    };
    const enabled = prepareTraeSlimProfile({ hubDir: enabledHub, config: slimConfig, env: {} });
    expect(enabled.enabled).toBe(true);
    expect(enabled.userDataDir).toBe(paths.profileDir);
    expect(enabled.extensionsDir).toBe(paths.extensionsDir);
    expect(fs.statSync(paths.extensionsDir).isDirectory()).toBe(true);
    expect(enabled.seeded).toEqual(
      expect.arrayContaining([
        'Local State',
        'Network/Cookies',
        'User/globalStorage/storage.json',
        'Local Storage/leveldb/000001.ldb',
      ]),
    );

    const userSettings = JSON.parse(
      fs.readFileSync(path.join(paths.profileDir, 'User', 'settings.json'), 'utf8'),
    );
    expect(userSettings['editor.fontSize']).toBe(16);
    expect(userSettings['telemetry.telemetryLevel']).toBe('off');
    expect(userSettings['git.enabled']).toBe(false);
    expect(userSettings['editor.quickSuggestions']).toBe(false);

    const mcpJson = JSON.parse(
      fs.readFileSync(path.join(paths.profileDir, 'User', 'mcp.json'), 'utf8'),
    );
    const bridge = mcpJson.mcpServers.ag_trae_bridge;
    expect(bridge.url).toBe('http://127.0.0.1:18765/mcp');
    expect(bridge.headers.Authorization).toBe(`Bearer ${token}`);

    expect(fs.readFileSync(path.join(paths.profileDir, 'Local State'), 'utf8')).toBe(
      '{"os_crypt":{"encrypted_key":"dummy"}}',
    );
    expect(fs.readFileSync(path.join(paths.profileDir, 'Network', 'Cookies'), 'utf8')).toBe(
      'cookie-test-bytes',
    );
    expect(fs.readFileSync(path.join(paths.profileDir, 'Local Storage', 'leveldb', '000001.ldb'), 'utf8')).toBe(
      'leveldb-data',
    );
    expect(JSON.stringify(enabled)).not.toContain(token);
    expect(JSON.stringify(enabled)).not.toContain('cookie-test-bytes');

    // Oversized seed files are skipped with a warning, never truncated/copied.
    const bigSeed = makeTempDir('agy-req058-big-seed-');
    fs.writeFileSync(path.join(bigSeed, 'Local State'), Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));
    const bigHub = makeTempDir('agy-req058-big-hub-');
    const bigConfig = {
      ...validateTraeWorkerConfig(
        {
          exePath: 'C:\\Fake\\Trae.exe',
          mcpPort: 18765,
          localToken: token,
          slimProfile: true,
          profileSeedDir: bigSeed,
        },
        bigHub,
      ),
    };
    const bigResult = prepareTraeSlimProfile({ hubDir: bigHub, config: bigConfig, env: {} });
    expect(bigResult.seeded).not.toContain('Local State');
    expect(bigResult.warnings).toContain('seed skipped (too large): Local State');
    expect(
      fs.existsSync(path.join(defaultTraeSlimProfilePaths(bigHub).profileDir, 'Local State')),
    ).toBe(false);
  });

  it('launches TRAE with base, lightweight, off-screen and slim profile args in order and exposes lifecycle status', async () => {
    const { hubDir, token } = makeHubDir({
      exePath: 'C:\\Fake\\Trae.exe',
      lifecycleMode: 'on_demand',
      idleTtlMs: 60000,
      offscreenWindow: true,
      slimProfile: false,
      lightweightMode: false,
      profileSeedDir: 'seed-profile',
    });
    const spawn = makeSpawn([5001, 5002, 5003]);
    const kill = vi.fn();
    const manager = makeManager(hubDir, {
      spawnImpl: spawn.spawnImpl,
      killProcessTreeImpl: kill,
      now: () => 1_700_000_000_000,
    });

    const initialStatus = manager.getPublicStatus();
    expect(initialStatus).toMatchObject({
      lifecycleMode: 'on_demand',
      idleTtlMs: 60000,
      offscreenWindow: true,
      slimProfile: false,
      profileSeedDir: 'seed-profile',
      managedPid: null,
      idleDeadlineAt: null,
      lastIdleKill: null,
      lastColdStart: null,
    });
    expect(initialStatus.effectiveProfileDir).toBeUndefined();
    expect(initialStatus.effectiveExtensionsDir).toBeUndefined();

    const configPublic = manager.getConfigPublic();
    expect(configPublic).toMatchObject({
      exePath: 'C:\\Fake\\Trae.exe',
      lifecycleMode: 'on_demand',
      idleTtlMs: 60000,
      offscreenWindow: true,
      slimProfile: false,
      profileSeedDir: 'seed-profile',
      hasLocalToken: true,
    });
    expect(configPublic).not.toHaveProperty('localToken');
    expect(JSON.stringify(configPublic)).not.toContain(token);

    const launch1 = manager.launchTrae();
    expect(launch1.ok).toBe(true);
    expect(spawn.calls[0].args).toEqual([
      '--remote-debugging-port=9222',
      '--remote-debugging-address=127.0.0.1',
      '--remote-allow-origins=*',
      '--window-position=-32000,-32000',
      '--window-size=900,700',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion',
    ]);
    expect(manager.getPublicStatus().managedPid).toBe(5001);

    await manager.updateConfig({ lightweightMode: true, offscreenWindow: false });
    const launch2 = manager.launchTrae();
    expect(launch2.pid).toBe(5002);
    expect(spawn.calls[1].args).toEqual([
      '--remote-debugging-port=9222',
      '--remote-debugging-address=127.0.0.1',
      '--remote-allow-origins=*',
      '--disable-gpu',
      '--js-flags="--max-old-space-size=512"',
    ]);

    await manager.updateConfig({
      slimProfile: true,
      lightweightMode: false,
      offscreenWindow: true,
      profileSeedDir: '',
    });
    const slimDirs = defaultTraeSlimProfilePaths(hubDir);
    const slimStatus = manager.getPublicStatus();
    expect(slimStatus.profileSeedDir).toBeUndefined();
    expect(slimStatus.effectiveProfileDir).toBe(slimDirs.profileDir);
    expect(slimStatus.effectiveExtensionsDir).toBe(slimDirs.extensionsDir);

    const launch3 = manager.launchTrae();
    expect(launch3.pid).toBe(5003);
    expect(spawn.calls[2].args).toEqual([
      '--remote-debugging-port=9222',
      '--remote-debugging-address=127.0.0.1',
      '--remote-allow-origins=*',
      '--window-position=-32000,-32000',
      '--window-size=900,700',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion',
      `--user-data-dir=${slimDirs.profileDir}`,
      `--extensions-dir=${slimDirs.extensionsDir}`,
    ]);
    expect(fs.existsSync(path.join(slimDirs.profileDir, 'User', 'settings.json'))).toBe(true);
    expect(fs.existsSync(path.join(slimDirs.profileDir, 'User', 'mcp.json'))).toBe(true);
  });

  it('reaps idle on-demand TRAE processes, respects active/persistent guards, and kills on stop', async () => {
    const { hubDir } = makeHubDir({
      exePath: 'C:\\Fake\\Trae.exe',
      lifecycleMode: 'on_demand',
      idleTtlMs: 60000,
    });
    const nowValue = 1_700_000_000_000;
    const spawn = makeSpawn([7001, 7002]);
    const kill = vi.fn();
    const manager = makeManager(hubDir, {
      spawnImpl: spawn.spawnImpl,
      killProcessTreeImpl: kill,
      now: () => nowValue,
    });
    const internals = internalsOf(manager);

    manager.launchTrae();
    expect(manager.getPublicStatus().managedPid).toBe(7001);

    await manager.updateConfig({ lifecycleMode: 'on_demand', idleTtlMs: 60000 });
    expect(manager.getPublicStatus().idleDeadlineAt).toBe(new Date(nowValue + 60000).toISOString());

    // Active task guard.
    internals.active = {
      taskId: 'busy-task',
      providerId: 'trae_local',
      modelId: 'trae-ide',
      startedAt: nowValue,
      stage: 'running',
      input: {},
      pending: null,
    };
    await internals.onIdleReaperFired();
    expect(kill).not.toHaveBeenCalled();
    expect(manager.getPublicStatus().managedPid).toBe(7001);
    internals.active = null;

    // Persistent mode guard.
    await manager.updateConfig({ lifecycleMode: 'persistent' });
    expect(manager.getPublicStatus().idleDeadlineAt).toBeNull();
    await internals.onIdleReaperFired();
    expect(kill).not.toHaveBeenCalled();
    expect(manager.getPublicStatus().managedPid).toBe(7001);

    // Back to on-demand and let the idle reaper fire.
    await manager.updateConfig({ lifecycleMode: 'on_demand', idleTtlMs: 60000 });
    expect(manager.getPublicStatus().idleDeadlineAt).not.toBeNull();
    await internals.onIdleReaperFired();
    expect(kill.mock.calls).toEqual([
      [7001, false],
      [7001, true],
    ]);
    const reaped = manager.getPublicStatus();
    expect(reaped.managedPid).toBeNull();
    expect(reaped.idleDeadlineAt).toBeNull();
    expect(reaped.lastIdleKill).toEqual({
      at: new Date(nowValue).toISOString(),
      pid: 7001,
      reason: 'idle_ttl',
    });

    // stop() also cleans up integer-managed processes.
    const { hubDir: hubDir2 } = makeHubDir({
      exePath: 'C:\\Fake\\Trae.exe',
      lifecycleMode: 'on_demand',
    });
    const kill2 = vi.fn();
    const manager2 = makeManager(hubDir2, {
      spawnImpl: spawn.spawnImpl,
      killProcessTreeImpl: kill2,
      now: () => nowValue,
    });
    manager2.launchTrae();
    expect(manager2.getPublicStatus().managedPid).toBe(7002);
    await manager2.stop();
    expect(kill2.mock.calls).toEqual([
      [7002, false],
      [7002, true],
    ]);
    expect(manager2.getPublicStatus().lastIdleKill).toMatchObject({ pid: 7002, reason: 'stop' });
  });

  it('cooldown immediately terminates the managed process tree and clearCooldown resets state', async () => {
    const { hubDir } = makeHubDir({
      exePath: 'C:\\Fake\\Trae.exe',
      lifecycleMode: 'on_demand',
    });
    const nowValue = 1_700_000_000_000;
    const spawn = makeSpawn(8001);
    const kill = vi.fn();
    const manager = makeManager(hubDir, {
      spawnImpl: spawn.spawnImpl,
      killProcessTreeImpl: kill,
      now: () => nowValue,
    });
    const internals = internalsOf(manager);

    manager.launchTrae();
    internals.setCooldown(120, 'quota_exhausted');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(kill.mock.calls).toEqual([
      [8001, false],
      [8001, true],
    ]);
    const status = manager.getPublicStatus();
    expect(status.managedPid).toBeNull();
    expect(status.lastIdleKill).toEqual({
      at: new Date(nowValue).toISOString(),
      pid: 8001,
      reason: 'cooldown',
    });
    expect(status.cooldown).toEqual({
      until: new Date(nowValue + 120000).toISOString(),
      reason: 'quota_exhausted',
      retryAfterSec: 120,
    });

    const cleared = manager.clearCooldown();
    expect(cleared.cooldown).toBeNull();
    expect(cleared.timeoutStreak).toBe(0);
  });

  it('cold start polls CDP for a workspace-matching TRAE target and cleans up timeouts/failures', async () => {
    const matchingTarget = {
      id: 'target-trae',
      type: 'page',
      title: 'TRAE - my-workspace',
      url: 'file:///C:/work/my-workspace',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/trae',
    };

    const { hubDir } = makeHubDir({
      exePath: 'C:\\Fake\\Trae.exe',
      lifecycleMode: 'on_demand',
    });
    const spawn = makeSpawn(6001);
    const kill = vi.fn();
    const manager = makeManager(hubDir, {
      spawnImpl: spawn.spawnImpl,
      fetchImpl: makeCdpFetch(() => [matchingTarget]),
      coldStartTimeoutMs: 200,
      coldStartPollMs: 5,
      killProcessTreeImpl: kill,
    });
    await internalsOf(manager).runColdStart('C:\\work\\my-workspace');
    expect(spawn.calls).toHaveLength(1);
    expect(spawn.calls[0].args[spawn.calls[0].args.length - 1]).toBe('C:\\work\\my-workspace');
    const started = manager.getPublicStatus();
    expect(started.managedPid).toBe(6001);
    expect(started.lastColdStart?.pid).toBe(6001);
    expect(kill).not.toHaveBeenCalled();

    // Workspace mismatch: target references another workspace -> timeout + process cleanup.
    const { hubDir: mismatchHub } = makeHubDir({
      exePath: 'C:\\Fake\\Trae.exe',
      lifecycleMode: 'on_demand',
    });
    const mismatchSpawn = makeSpawn(6002);
    const mismatchKill = vi.fn();
    const mismatchManager = makeManager(mismatchHub, {
      spawnImpl: mismatchSpawn.spawnImpl,
      fetchImpl: makeCdpFetch(() => [
        {
          ...matchingTarget,
          id: 'target-other-ws',
          title: 'TRAE - other-workspace',
          url: 'file:///C:/work/other-workspace',
        },
      ]),
      coldStartTimeoutMs: 20,
      coldStartPollMs: 2,
      killProcessTreeImpl: mismatchKill,
    });
    await expect(
      internalsOf(mismatchManager).runColdStart('C:\\work\\target-workspace'),
    ).rejects.toMatchObject({ code: 'COLD_START_TIMEOUT', status: 503 });
    expect(mismatchKill.mock.calls).toEqual([
      [6002, false],
      [6002, true],
    ]);
    const timedOut = mismatchManager.getPublicStatus();
    expect(timedOut.managedPid).toBeNull();
    expect(timedOut.lastColdStart?.pid).toBeNull();
    expect(timedOut.lastIdleKill).toMatchObject({ pid: 6002, reason: 'cold_start_timeout' });

    // Missing executable: launch failure bubbles as COLD_START_FAILED without spawning.
    const { hubDir: noExeHub } = makeHubDir({ exePath: '', lifecycleMode: 'on_demand' });
    const noExeSpawn = makeSpawn(6003);
    const noExeManager = makeManager(noExeHub, {
      spawnImpl: noExeSpawn.spawnImpl,
      fetchImpl: makeCdpFetch(() => [matchingTarget]),
      coldStartTimeoutMs: 50,
      coldStartPollMs: 2,
    });
    await expect(
      internalsOf(noExeManager).runColdStart('C:\\work\\my-workspace'),
    ).rejects.toMatchObject({ code: 'COLD_START_FAILED', status: 503 });
    expect(noExeSpawn.calls).toHaveLength(0);
  });
});
