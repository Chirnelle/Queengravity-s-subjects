import { afterEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as cp from 'node:child_process';
import {
  parseWorkbuddyCliModelsFromHelp,
  probeWorkbuddyCliModels,
} from '../hub/drivers/cliSubagent';
import {
  DEFAULT_WORKBUDDY_MODELS,
  WorkbuddyModelsManager,
  type WorkbuddyModelsManagerOptions,
} from '../hub/workbuddyModels';
import { createHubRuntime, type HubRuntime } from '../hub/index';

const tmpDirs: string[] = [];
const runtimes: HubRuntime[] = [];
const FIXED_NOW_MS = Date.parse('2026-03-04T05:06:07.000Z');
const FIXED_NOW_ISO = new Date(FIXED_NOW_MS).toISOString();

const CN_MODEL_HELP = [
  'Usage: workbuddy [options] [command]',
  'SECRET_HELP_MARKER_9F3A',
  '',
  'Options:',
  '  -m, --model <model>  Model to use (choices: hy4flash-free, hy4std, foo-bar-v1, HY4FLASH-FREE)',
  '  --other <value>      Other option',
  '',
].join('\n');

const INTL_MODEL_HELP = [
  'Usage: workbuddy [options]',
  'Options:',
  '  -m, --model <model>  Model (choices: hy4flash-free, hy4-preview, fast-model, minimax-m3.1-flash, foo-bar-v1, HY4FLASH-FREE)',
  '',
].join('\n');

function makeTempDir(prefix = 'agy-wb-models-probe-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function stubFreeQuota(): { remainingPercent: null; source: 'unavailable' } {
  return { remainingPercent: null, source: 'unavailable' };
}

function makeManager(
  hubDir: string,
  snapshotDir: string,
  options: Partial<WorkbuddyModelsManagerOptions> = {},
  nowMs: number = FIXED_NOW_MS,
): WorkbuddyModelsManager {
  return new WorkbuddyModelsManager(hubDir, () => nowMs, stubFreeQuota, {
    sourceId: 'workbuddy-cn',
    snapshotDir,
    ...options,
  });
}

function writeLocalModels(snapshotDir: string, models: unknown[]): void {
  const dir = path.join(snapshotDir, '.codebuddy');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ models }), 'utf8');
}

function isInsideTemp(target: string): boolean {
  const root = path.resolve(os.tmpdir()).toLowerCase();
  const resolved = path.resolve(target).toLowerCase();
  return resolved === root || resolved.startsWith(root + path.sep);
}

function hubFetch(
  port: number,
  token: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(payload !== undefined
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) });
          } catch {
            resolve({ status: res.statusCode ?? 0, json: text });
          }
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed = false;

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

type FakeSpawnMode = 'ok' | 'nonzero' | 'error' | 'hang' | 'throw';

interface CapturedSpawn {
  command: string;
  args: string[];
  options: any;
  tempDirsExisted: boolean;
}

function createFakeSpawn(helpText: string, mode: FakeSpawnMode = 'ok') {
  let captured: CapturedSpawn | null = null;
  let childRef: FakeChild | null = null;
  let calls = 0;
  const spawnImpl = ((command: string, args: string[], options: any) => {
    calls += 1;
    if (mode === 'throw') throw new Error('spawn failed');
    const child = new FakeChild();
    childRef = child;
    const env = (options?.env ?? {}) as NodeJS.ProcessEnv;
    const tempDirsExisted =
      typeof env.USERPROFILE === 'string' &&
      typeof env.HOME === 'string' &&
      typeof env.APPDATA === 'string' &&
      typeof env.LOCALAPPDATA === 'string' &&
      fs.existsSync(env.USERPROFILE) &&
      fs.existsSync(env.HOME) &&
      fs.existsSync(env.APPDATA) &&
      fs.existsSync(env.LOCALAPPDATA);
    captured = { command, args, options, tempDirsExisted };
    if (mode === 'ok' || mode === 'nonzero') {
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from(helpText));
        child.emit('close', mode === 'ok' ? 0 : 1);
      });
    } else if (mode === 'error') {
      setImmediate(() => {
        child.emit('error', new Error('ENOENT'));
      });
    }
    return child;
  }) as unknown as typeof cp.spawn;
  return {
    spawnImpl,
    getCaptured: () => captured,
    getChild: () => childRef,
    getCalls: () => calls,
  };
}

afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    try {
      await rt.stop();
    } catch {
      /* settle best-effort */
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('parseWorkbuddyCliModelsFromHelp', () => {
  it('maps known CN slugs to preset metadata, preserves unmatched slugs and dedupes', () => {
    const models = parseWorkbuddyCliModelsFromHelp(CN_MODEL_HELP, 'workbuddy-cn', FIXED_NOW_ISO);
    expect(models.map((m) => m.id)).toEqual(['Hy4 flash', 'Hy4', 'foo-bar-v1']);
    expect(models[0]).toMatchObject({
      id: 'Hy4 flash',
      label: 'Hy4 flash',
      multiplier: 0,
      badge: 'free_now',
      iconKey: 'hunyuan',
      source: 'cli',
      fetchedAt: FIXED_NOW_ISO,
    });
    expect(models[1]).toMatchObject({
      id: 'Hy4',
      label: 'Hy4',
      multiplier: 0.29,
      iconKey: 'hunyuan',
      source: 'cli',
      fetchedAt: FIXED_NOW_ISO,
    });
    expect(models[2]).toEqual({
      id: 'foo-bar-v1',
      label: 'foo-bar-v1',
      multiplier: 1,
      source: 'cli',
      fetchedAt: FIXED_NOW_ISO,
    });
    expect(models[2].badge).toBeUndefined();
  });

  it('maps INTL slugs using edition-specific aliases', () => {
    const models = parseWorkbuddyCliModelsFromHelp(INTL_MODEL_HELP, 'workbuddy-intl', FIXED_NOW_ISO);
    expect(models.map((m) => m.id)).toEqual([
      'Hy4 flash',
      'Hy4',
      'Fast',
      'MiniMax-M4',
      'foo-bar-v1',
    ]);
    expect(models.find((m) => m.id === 'Hy4 flash')).toMatchObject({
      label: 'Hy4 flash',
      multiplier: 0,
      badge: 'free_now',
      source: 'cli',
      fetchedAt: FIXED_NOW_ISO,
    });
    expect(models.find((m) => m.id === 'Hy4')?.multiplier).toBe(0.29);
    expect(models.find((m) => m.id === 'Fast')?.multiplier).toBe(0.15);
    expect(models.find((m) => m.id === 'MiniMax-M4')?.multiplier).toBe(0.35);
    expect(models.find((m) => m.id === 'foo-bar-v1')).toEqual({
      id: 'foo-bar-v1',
      label: 'foo-bar-v1',
      multiplier: 1,
      source: 'cli',
      fetchedAt: FIXED_NOW_ISO,
    });
  });

  it('returns [] for missing or malformed --model help', () => {
    expect(parseWorkbuddyCliModelsFromHelp('', 'workbuddy-cn', FIXED_NOW_ISO)).toEqual([]);
    expect(
      parseWorkbuddyCliModelsFromHelp('Usage: workbuddy\n  --model-x foo\n', 'workbuddy-cn', FIXED_NOW_ISO),
    ).toEqual([]);
    expect(
      parseWorkbuddyCliModelsFromHelp(
        'Options:\n  -m, --model <model> Model (choices: "bad slug", !!!)\n',
        'workbuddy-cn',
        FIXED_NOW_ISO,
      ),
    ).toEqual([]);
  });
});

describe('probeWorkbuddyCliModels', () => {
  it('returns null without spawning when binary unavailable or unrunnable', async () => {
    const fake = createFakeSpawn(CN_MODEL_HELP);
    const resUnavailable = await probeWorkbuddyCliModels({
      binary: { available: false },
      spawnImpl: fake.spawnImpl,
    });
    const resUnrunnable = await probeWorkbuddyCliModels({
      binary: { available: true },
      spawnImpl: fake.spawnImpl,
    });
    expect(resUnavailable).toBeNull();
    expect(resUnrunnable).toBeNull();
    expect(fake.getCalls()).toBe(0);
  });

  it('spawns read-only --help with isolated CN env, sanitizes result and cleans temp dirs', async () => {
    const fake = createFakeSpawn(CN_MODEL_HELP, 'ok');
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      CODEBUDDY_INTERNET_ENVIRONMENT: 'external',
      CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: 'external',
      KEEP_ME: '1',
    };
    const beforeProcessEnv = process.env.CODEBUDDY_INTERNET_ENVIRONMENT;
    const res = await probeWorkbuddyCliModels({
      binary: { available: true, command: 'workbuddy' },
      env: baseEnv,
      sourceId: 'workbuddy-cn',
      timeoutMs: 1000,
      now: () => FIXED_NOW_MS,
      spawnImpl: fake.spawnImpl,
    });
    expect(res).not.toBeNull();
    expect(res?.source).toBe('cli');
    expect(res?.fetchedAt).toBe(FIXED_NOW_ISO);
    expect(res?.rawSnapshot).toEqual({ modelIds: ['Hy4 flash', 'Hy4', 'foo-bar-v1'] });
    expect(JSON.stringify(res)).not.toContain('SECRET_HELP_MARKER_9F3A');
    expect(res?.models.some((m) => m.id === 'foo-bar-v1' && m.source === 'cli' && m.multiplier === 1)).toBe(true);

    const captured = fake.getCaptured();
    expect(captured).not.toBeNull();
    expect(captured?.command).toBe('workbuddy');
    expect(captured?.args).toEqual(['--help']);
    expect(captured?.options.windowsHide).toBe(true);
    expect(captured?.tempDirsExisted).toBe(true);
    const env = captured?.options.env as NodeJS.ProcessEnv;
    expect(env.CODEBUDDY_INTERNET_ENVIRONMENT).toBe('internal');
    expect(env.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBe('internal');
    expect(env.KEEP_ME).toBe('1');
    expect(env.USERPROFILE).toBe(env.HOME);
    expect(env.USERPROFILE).not.toBe(env.APPDATA);
    expect(env.USERPROFILE).not.toBe(env.LOCALAPPDATA);
    for (const key of ['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA'] as const) {
      expect(typeof env[key]).toBe('string');
      expect(isInsideTemp(env[key]!)).toBe(true);
      expect(env[key]).not.toBe(baseEnv[key]);
    }
    expect(baseEnv.CODEBUDDY_INTERNET_ENVIRONMENT).toBe('external');
    expect(baseEnv.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBe('external');
    expect(baseEnv.USERPROFILE).toBeUndefined();
    expect(process.env.CODEBUDDY_INTERNET_ENVIRONMENT).toBe(beforeProcessEnv);
    expect(fs.existsSync(env.USERPROFILE!)).toBe(false);
    expect(fs.existsSync(path.dirname(env.USERPROFILE!))).toBe(false);
  });

  it('uses entryJs argv, INTL env overrides and resolveBinary fallback', async () => {
    const fake = createFakeSpawn(INTL_MODEL_HELP, 'ok');
    const baseEnv: NodeJS.ProcessEnv = {
      CODEBUDDY_INTERNET_ENVIRONMENT: 'internal',
      CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: 'internal',
    };
    const fakeEntry = path.join('fake-cli', 'cli.js');
    const fakeNode = path.join('fake-node', 'node.exe');
    const res = await probeWorkbuddyCliModels({
      resolveBinary: () => ({ available: true, entryJs: fakeEntry, nodePath: fakeNode }),
      env: baseEnv,
      sourceId: 'workbuddy-intl',
      now: () => FIXED_NOW_MS,
      spawnImpl: fake.spawnImpl,
    });
    expect(res?.models.map((m) => m.id)).toEqual([
      'Hy4 flash',
      'Hy4',
      'Fast',
      'MiniMax-M4',
      'foo-bar-v1',
    ]);
    const captured = fake.getCaptured();
    expect(captured?.command).toBe(fakeNode);
    expect(captured?.args).toEqual([fakeEntry, '--help']);
    const env = captured?.options.env as NodeJS.ProcessEnv;
    expect(env.CODEBUDDY_INTERNET_ENVIRONMENT).toBeUndefined();
    expect(env.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBeUndefined();
    expect(baseEnv.CODEBUDDY_INTERNET_ENVIRONMENT).toBe('internal');
    expect(baseEnv.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBe('internal');
  });

  it('returns null on non-zero exit, spawn error, timeout, thrown spawn or empty help', async () => {
    const nonzero = createFakeSpawn(CN_MODEL_HELP, 'nonzero');
    const errored = createFakeSpawn(CN_MODEL_HELP, 'error');
    const timeout = createFakeSpawn(CN_MODEL_HELP, 'hang');
    const thrown = createFakeSpawn(CN_MODEL_HELP, 'throw');
    const empty = createFakeSpawn('Usage: workbuddy\nOptions:\n  --help\n', 'ok');
    const base = { binary: { available: true, command: 'workbuddy' }, sourceId: 'workbuddy-cn' };
    await expect(probeWorkbuddyCliModels({ ...base, spawnImpl: nonzero.spawnImpl })).resolves.toBeNull();
    await expect(probeWorkbuddyCliModels({ ...base, spawnImpl: errored.spawnImpl })).resolves.toBeNull();
    await expect(probeWorkbuddyCliModels({ ...base, spawnImpl: thrown.spawnImpl })).resolves.toBeNull();
    await expect(probeWorkbuddyCliModels({ ...base, spawnImpl: empty.spawnImpl })).resolves.toBeNull();
    await expect(
      probeWorkbuddyCliModels({ ...base, timeoutMs: 25, spawnImpl: timeout.spawnImpl }),
    ).resolves.toBeNull();
    expect(timeout.getChild()?.killed).toBe(true);
  });
});

describe('WorkbuddyModelsManager refresh priority and fallbacks', () => {
  it('prefers explicit probeFn over options.probeFn and local cache, then uses options.probeFn', async () => {
    const hubDir = makeTempDir();
    const snapshotDir = makeTempDir();
    writeLocalModels(snapshotDir, [{ id: 'cache-model', label: 'Cache Model', multiplier: 2 }]);
    const optionsCalls: string[] = [];
    const mgr = makeManager(hubDir, snapshotDir, {
      probeFn: async () => {
        optionsCalls.push('options');
        return {
          source: 'cli' as const,
          fetchedAt: '2026-01-01T00:00:00.000Z',
          models: [{ id: 'opt-model', label: 'Opt Model', multiplier: 1.5, source: 'cli' as const }],
        };
      },
    });
    const first = await mgr.refresh(async () => ({
      source: 'cli' as const,
      fetchedAt: '2026-01-02T00:00:00.000Z',
      models: [{ id: 'arg-model', label: 'Arg Model', multiplier: 0.5, source: 'cli' as const }],
    }));
    expect(optionsCalls).toEqual([]);
    expect(first.syncSource).toBe('cli');
    expect(first.stale).toBe(false);
    expect(first.lastSyncedAt).toBe('2026-01-02T00:00:00.000Z');
    expect(first.models.some((m) => m.id === 'arg-model' && m.source === 'cli')).toBe(true);
    expect(first.models.some((m) => m.id === 'opt-model')).toBe(false);
    expect(first.models.some((m) => m.id === 'cache-model')).toBe(false);

    const second = await mgr.refresh();
    expect(optionsCalls).toEqual(['options']);
    expect(second.syncSource).toBe('cli');
    expect(second.stale).toBe(false);
    expect(second.lastSyncedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(second.models.some((m) => m.id === 'opt-model' && m.source === 'cli')).toBe(true);
    expect(second.models.some((m) => m.id === 'arg-model')).toBe(false);
  });

  it('falls back to read-only local cache when probes throw or return null', async () => {
    const hubDir = makeTempDir();
    const snapshotDir = makeTempDir();
    writeLocalModels(snapshotDir, [{ id: 'cache-model-1', label: 'Cache One', multiplier: 2.5 }]);
    const mgr = makeManager(hubDir, snapshotDir, {
      probeFn: async () => {
        throw new Error('probe failed');
      },
    });
    const snap = await mgr.refresh();
    expect(snap.syncSource).toBe('local_cache');
    expect(snap.stale).toBe(false);
    expect(snap.lastSyncedAt).toBe(FIXED_NOW_ISO);
    expect(snap.models.find((m) => m.id === 'cache-model-1')).toMatchObject({
      multiplier: 2.5,
      source: 'local_cache',
    });
    expect(snap.models.some((m) => m.id === 'Fast' && m.source === 'preset')).toBe(true);

    const snapNull = await mgr.refresh(async () => null);
    expect(snapNull.syncSource).toBe('local_cache');
    expect(snapNull.stale).toBe(false);
    expect(snapNull.models.some((m) => m.id === 'cache-model-1')).toBe(true);
  });

  it('merges missing presets on CLI probe and preserves overrides and selection', async () => {
    const hubDir = makeTempDir();
    const snapshotDir = makeTempDir();
    const mgr = makeManager(hubDir, snapshotDir);
    mgr.selectModel('Max');
    mgr.setOverride('Fast', { multiplier: 0.42 });
    const snap = await mgr.refresh(async () => ({
      source: 'cli' as const,
      fetchedAt: '2026-01-05T12:00:00.000Z',
      models: [
        {
          id: 'foo-bar-v1',
          label: 'Foo Bar',
          multiplier: 1.2,
          source: 'cli' as const,
          fetchedAt: '2026-01-05T12:00:00.000Z',
        },
        { id: 'hy4flash-free', label: 'Hy4 flash (CLI)', multiplier: 0, source: 'cli' as const },
      ],
    }));
    expect(snap.syncSource).toBe('cli');
    expect(snap.stale).toBe(false);
    expect(snap.lastSyncedAt).toBe('2026-01-05T12:00:00.000Z');
    expect(snap.selectedModelId).toBe('Max');
    expect(snap.models.find((m) => m.id === 'foo-bar-v1')).toMatchObject({
      label: 'Foo Bar',
      multiplier: 1.2,
      source: 'cli',
    });
    expect(snap.models.find((m) => m.id === 'hy4flash-free')).toMatchObject({
      label: 'Hy4 flash (CLI)',
      source: 'cli',
    });
    const fast = snap.models.find((m) => m.id === 'Fast');
    expect(fast).toMatchObject({ source: 'preset', multiplier: 0.42, overridden: true });
    expect(snap.models.some((m) => m.id === 'Hy4 flash')).toBe(false);
    expect(snap.models.filter((m) => m.id === 'Fast')).toHaveLength(1);
    expect(snap.models.length).toBeGreaterThanOrEqual(DEFAULT_WORKBUDDY_MODELS.length);
  });

  it('marks stale without losing prior snapshot, and marks fresh presets stale on failed refresh', async () => {
    const hubDir = makeTempDir();
    const snapshotDir = makeTempDir();
    const firstMgr = makeManager(hubDir, snapshotDir);
    await firstMgr.refresh(async () => ({
      source: 'cli' as const,
      fetchedAt: '2026-01-03T08:00:00.000Z',
      models: [{ id: 'persisted-model', label: 'Persisted', multiplier: 1.1, source: 'cli' as const }],
    }));
    const secondMgr = makeManager(hubDir, snapshotDir);
    const persistedSnap = await secondMgr.refresh();
    expect(persistedSnap.stale).toBe(true);
    expect(persistedSnap.syncSource).toBe('cli');
    expect(persistedSnap.lastSyncedAt).toBe('2026-01-03T08:00:00.000Z');
    expect(persistedSnap.models.some((m) => m.id === 'persisted-model' && m.source === 'cli')).toBe(true);

    const freshHubDir = makeTempDir();
    const freshSnapshotDir = makeTempDir();
    const freshMgr = makeManager(freshHubDir, freshSnapshotDir);
    const freshSnap = await freshMgr.refresh();
    expect(freshSnap.stale).toBe(true);
    expect(freshSnap.syncSource).toBe('preset');
    expect(freshSnap.lastSyncedAt).toBe(FIXED_NOW_ISO);
    expect(freshSnap.models.length).toBeGreaterThanOrEqual(DEFAULT_WORKBUDDY_MODELS.length);
  });

  it('uses observed CLI models as fallback with cli source and stale false', async () => {
    const hubDir = makeTempDir();
    const snapshotDir = makeTempDir();
    const mgr = makeManager(hubDir, snapshotDir, {}, FIXED_NOW_MS);
    mgr.recordObservedModel('   ');
    mgr.recordObservedModel('obs-model-1', '2026-01-07T00:00:00.000Z');
    mgr.recordObservedModel('OBS-MODEL-1');
    const snap = await mgr.refresh();
    expect(snap.syncSource).toBe('cli');
    expect(snap.stale).toBe(false);
    expect(snap.lastSyncedAt).toBe(FIXED_NOW_ISO);
    const observed = snap.models.find((m) => m.id.toLowerCase() === 'obs-model-1');
    expect(observed).toMatchObject({
      id: 'OBS-MODEL-1',
      label: 'OBS-MODEL-1',
      multiplier: 1,
      source: 'cli',
      fetchedAt: FIXED_NOW_ISO,
    });
    expect(snap.models.filter((m) => m.id.toLowerCase() === 'obs-model-1')).toHaveLength(1);
    expect(snap.models.some((m) => m.id === 'Fast' && m.source === 'preset')).toBe(true);
  });

  it('isolates persisted model files per accountKey using hashed filenames', async () => {
    const hubDir = makeTempDir();
    const snapshotDirA = makeTempDir();
    const snapshotDirB = makeTempDir();
    const mgrA = makeManager(hubDir, snapshotDirA, { accountKey: 'secret-account-A' });
    await mgrA.refresh(async () => ({
      source: 'cli' as const,
      fetchedAt: '2026-01-08T00:00:00.000Z',
      models: [{ id: 'model-A', label: 'Model A', multiplier: 1, source: 'cli' as const }],
    }));
    const mgrB = makeManager(hubDir, snapshotDirB, { accountKey: 'secret-account-B' });
    await mgrB.refresh(async () => ({
      source: 'cli' as const,
      fetchedAt: '2026-01-09T00:00:00.000Z',
      models: [{ id: 'model-B', label: 'Model B', multiplier: 1, source: 'cli' as const }],
    }));
    const files = fs.readdirSync(hubDir).filter((f) => f.endsWith('-models.json'));
    expect(files).toHaveLength(2);
    for (const file of files) {
      expect(file).toMatch(/^workbuddy-cn-[a-f0-9]{12}-models\.json$/);
      expect(file).not.toContain('secret-account');
      const content = fs.readFileSync(path.join(hubDir, file), 'utf8');
      expect(content).not.toContain('secret-account-A');
      expect(content).not.toContain('secret-account-B');
    }
    const reopenedA = makeManager(hubDir, makeTempDir(), { accountKey: 'secret-account-A' });
    const reopenedB = makeManager(hubDir, makeTempDir(), { accountKey: 'secret-account-B' });
    const snapA = reopenedA.getSnapshot();
    const snapB = reopenedB.getSnapshot();
    expect(snapA.models.some((m) => m.id === 'model-A')).toBe(true);
    expect(snapA.models.some((m) => m.id === 'model-B')).toBe(false);
    expect(snapB.models.some((m) => m.id === 'model-B')).toBe(true);
    expect(snapB.models.some((m) => m.id === 'model-A')).toBe(false);

    const defaultMgr = makeManager(hubDir, makeTempDir());
    await defaultMgr.refresh(async () => ({
      source: 'cli' as const,
      fetchedAt: '2026-01-10T00:00:00.000Z',
      models: [{ id: 'model-default', label: 'Model Default', multiplier: 1, source: 'cli' as const }],
    }));
    expect(fs.existsSync(path.join(hubDir, 'workbuddy-cn-models.json'))).toBe(true);
  });
});

describe('POST /_hub/workbuddy/models/refresh response contract', () => {
  it('returns source/lastSyncedAt/stale/models and keeps nested snapshot', async () => {
    const dataDir = makeTempDir();
    const runtime = await createHubRuntime({
      dataDir,
      cliReady: false,
      watch: false,
      workbuddyModelsProbe: () => async () => ({
        source: 'cli',
        fetchedAt: '2026-01-01T00:00:00.000Z',
        models: [{ id: 'probe-model-1', label: 'Probe One', multiplier: 1.25, source: 'cli' }],
      }),
    });
    runtimes.push(runtime);
    const res = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/workbuddy/models/refresh', {});
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.source).toBe('cli');
    expect(res.json.lastSyncedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(res.json.stale).toBe(false);
    expect(Array.isArray(res.json.models)).toBe(true);
    expect(res.json.models.some((m: any) => m.id === 'probe-model-1')).toBe(true);
    expect(res.json.snapshot).toBeTruthy();
    expect(res.json.snapshot.syncSource).toBe('cli');
    expect(res.json.snapshot.stale).toBe(false);
    expect(res.json.snapshot.lastSyncedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(res.json.snapshot.models.some((m: any) => m.id === 'probe-model-1')).toBe(true);
  });

  it('returns stale true when probe returns null and no local cache exists', async () => {
    const dataDir = makeTempDir();
    const runtime = await createHubRuntime({
      dataDir,
      cliReady: false,
      watch: false,
      workbuddyModelsProbe: () => async () => null,
    });
    runtimes.push(runtime);
    const res = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/workbuddy/models/refresh', {});
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.stale).toBe(true);
    expect(res.json.source).toBe('preset');
    expect(typeof res.json.lastSyncedAt).toBe('string');
    expect(res.json.lastSyncedAt).toBeTruthy();
    expect(Array.isArray(res.json.models)).toBe(true);
    expect(res.json.models.length).toBeGreaterThanOrEqual(DEFAULT_WORKBUDDY_MODELS.length);
    expect(res.json.snapshot.stale).toBe(true);
    expect(res.json.snapshot.syncSource).toBe('preset');
  });
});
