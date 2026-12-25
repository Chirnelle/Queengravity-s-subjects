import { afterEach, describe, expect, it, vi } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createQoderCredentialAdapter } from '../hub/providers/qoder';
import {
  launchQoderTraeOneClickAuth,
  prepareQoderRegionConfigDir,
} from '../hub/drivers/qoderTraeCli';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix = 'req049-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeDesktopFixture(dir: string, account: unknown, key: Buffer = Buffer.alloc(32, 9)) {
  fs.mkdirSync(dir, { recursive: true });
  const nonce = Buffer.alloc(12, 3);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(account), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const blob = Buffer.concat([Buffer.from('v10', 'utf8'), nonce, ciphertext, tag]);
  const protectedKey = Buffer.concat([Buffer.from('DPAPI', 'utf8'), Buffer.alloc(8, 1)]);
  const desktopAuthFile = path.join(dir, 'auth.v1.dat');
  const desktopLocalStateFile = path.join(dir, 'Local State');
  fs.writeFileSync(desktopAuthFile, blob);
  fs.writeFileSync(
    desktopLocalStateFile,
    JSON.stringify({ os_crypt: { encrypted_key: protectedKey.toString('base64') } }),
    'utf8',
  );
  return { desktopAuthFile, desktopLocalStateFile, protectedKey, key };
}

function qoderLaunchDeps(
  home: string,
  overrides: Partial<Parameters<typeof launchQoderTraeOneClickAuth>[1]> = {},
) {
  return {
    env: { ...process.env, USERPROFILE: home, HOME: home },
    resolveBinary: () => ({
      family: 'qoder' as const,
      command: '/fake/qodercli',
      argsPrefix: [],
      available: true,
      source: 'override' as const,
    }),
    probeCliLoginHelp: () => true,
    timeoutMs: 3_000,
    pollMs: 1_000,
    sleep: async () => {},
    ...overrides,
  };
}

describe('REQ-049 Qoder CN one-click login', () => {
  it('prepareQoderRegionConfigDir writes region settings and preserves existing keys', () => {
    const home = makeTempDir();
    const dir = prepareQoderRegionConfigDir('cn', { USERPROFILE: home });
    expect(dir).toBe(path.join(home, '.qoder-cn'));
    const settingsFile = path.join(dir, 'settings.json');
    const first = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    expect(first.security.auth.qoderRegion).toBe('cn');

    fs.writeFileSync(
      settingsFile,
      JSON.stringify({
        security: { auth: { selectedType: 'qoder', qoderRegion: 'global' }, other: 'keep' },
        theme: 'dark',
      }),
      'utf8',
    );
    const dirAgain = prepareQoderRegionConfigDir('cn', { USERPROFILE: home });
    expect(dirAgain).toBe(dir);
    const preserved = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    expect(preserved.security.auth.qoderRegion).toBe('cn');
    expect(preserved.security.auth.selectedType).toBe('qoder');
    expect(preserved.security.other).toBe('keep');
    expect(preserved.theme).toBe('dark');
    expect((JSON.stringify(preserved).match(/qoderRegion/g) ?? []).length).toBe(1);

    const idempotentRaw = fs.readFileSync(settingsFile, 'utf8');
    prepareQoderRegionConfigDir('cn', { USERPROFILE: home });
    expect(fs.readFileSync(settingsFile, 'utf8')).toBe(idempotentRaw);

    fs.writeFileSync(settingsFile, '{invalid-json', 'utf8');
    prepareQoderRegionConfigDir('cn', { USERPROFILE: home });
    const recovered = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    expect(recovered.security.auth.qoderRegion).toBe('cn');
  });

  it('launches qoder-cn login with the CN config dir and env', async () => {
    const home = makeTempDir();
    const expectedDir = path.join(home, '.qoder-cn');
    const calls: Array<{ cmd: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    let loggedIn = false;
    const verifyLogin = vi.fn(async () => ({ ok: true }));
    const res = await launchQoderTraeOneClickAuth(
      { providerId: 'qoder-cn' },
      qoderLaunchDeps(home, {
        spawnLogin: (cmd, args, opts) => {
          calls.push({ cmd, args, env: opts.env });
          if (args.includes('login')) loggedIn = true;
          return { ok: true, waitExit: async () => 0, cancel: () => {} };
        },
        checkCredential: () => ({ loggedIn, status: loggedIn ? 'logged_in' : 'missing' }),
        verifyLogin,
      }),
    );
    expect(res).toMatchObject({
      ok: true,
      providerId: 'qoder-cn',
      region: 'cn',
      mode: 'cli_login',
    });
    expect(verifyLogin).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(['--config-dir', expectedDir, 'login']);
    expect(calls[0]!.env.QODER_CONFIG_DIR).toBe(expectedDir);
    expect(calls[0]!.env.USERPROFILE).toBe(home);
    const settings = JSON.parse(
      fs.readFileSync(path.join(expectedDir, 'settings.json'), 'utf8'),
    );
    expect(settings.security.auth.qoderRegion).toBe('cn');
  });

  it('logs out expired qoder-cn credentials with the same config dir and preserves argsPrefix', async () => {
    const home = makeTempDir();
    const expectedDir = path.join(home, '.qoder-cn');
    const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    let loggedIn = false;
    let credentialStatus = 'expired';
    const res = await launchQoderTraeOneClickAuth(
      { providerId: 'qoder-cn' },
      qoderLaunchDeps(home, {
        resolveBinary: () => ({
          family: 'qoder',
          command: '/fake/qodercli',
          argsPrefix: ['--verbose'],
          available: true,
          source: 'override',
        }),
        spawnLogin: (_cmd, args, opts) => {
          calls.push({ args, env: opts.env });
          if (args.includes('logout')) {
            return { ok: true, waitExit: async () => 0, cancel: () => {} };
          }
          loggedIn = true;
          credentialStatus = 'logged_in';
          return { ok: true, waitExit: async () => 0, cancel: () => {} };
        },
        checkCredential: () => ({
          loggedIn,
          status: loggedIn ? credentialStatus : 'expired',
        }),
        verifyLogin: async () => ({ ok: true }),
      }),
    );
    expect(res).toMatchObject({ ok: true, providerId: 'qoder-cn', region: 'cn', mode: 'cli_login' });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.args).toEqual(['--verbose', '--config-dir', expectedDir, 'logout']);
    expect(calls[1]!.args).toEqual(['--verbose', '--config-dir', expectedDir, 'login']);
    expect(calls[0]!.env.QODER_CONFIG_DIR).toBe(expectedDir);
    expect(calls[1]!.env.QODER_CONFIG_DIR).toBe(expectedDir);
  });

  it('launches qoder-global with the global config dir and env', async () => {
    const home = makeTempDir();
    const expectedDir = path.join(home, '.qoder');
    const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    let loggedIn = false;
    const res = await launchQoderTraeOneClickAuth(
      { providerId: 'qoder-global' },
      qoderLaunchDeps(home, {
        spawnLogin: (_cmd, args, opts) => {
          calls.push({ args, env: opts.env });
          if (args.includes('login')) loggedIn = true;
          return { ok: true, waitExit: async () => 0, cancel: () => {} };
        },
        checkCredential: () => ({ loggedIn, status: loggedIn ? 'logged_in' : 'missing' }),
        verifyLogin: async () => ({ ok: true }),
      }),
    );
    expect(res).toMatchObject({
      ok: true,
      providerId: 'qoder-global',
      region: 'global',
      mode: 'cli_login',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(['--config-dir', expectedDir, 'login']);
    expect(calls[0]!.env.QODER_CONFIG_DIR).toBe(expectedDir);
    const settings = JSON.parse(
      fs.readFileSync(path.join(expectedDir, 'settings.json'), 'utf8'),
    );
    expect(settings.security.auth.qoderRegion).toBe('global');
  });

  it('reads CN desktop credentials from the "Qoder CN" app dir alias', async () => {
    const home = makeTempDir();
    const appData = path.join(home, 'Roaming');
    const appDir = path.join(appData, 'Qoder CN');
    const future = Date.now() + 3600_000;
    const fixture = makeDesktopFixture(appDir, {
      uid: 'uid-cn-desktop',
      token: 'dt-cn-desktop',
      expiresAt: future,
    });
    const adapter = createQoderCredentialAdapter('cn', {
      env: { USERPROFILE: home, HOME: home, APPDATA: appData },
      dpapiUnprotect: () => fixture.key,
    });
    expect(adapter.getCredentialStatus()).toMatchObject({
      loggedIn: true,
      status: 'logged_in',
    });
    expect(adapter.getCredentialMtimeMs()).toBeGreaterThan(0);
    expect(await adapter.getAccessCredential()).toMatchObject({
      providerId: 'qoder-cn',
      region: 'cn',
      uid: 'uid-cn-desktop',
      accessToken: 'dt-cn-desktop',
      meta: { source: 'desktop' },
    });

    const expiredHome = makeTempDir();
    const expiredAppData = path.join(expiredHome, 'Roaming');
    const expiredFixture = makeDesktopFixture(path.join(expiredAppData, 'Qoder CN'), {
      uid: 'uid-cn-expired',
      token: 'dt-cn-expired',
      expiresAt: Date.now() - 60_000,
    });
    const expiredAdapter = createQoderCredentialAdapter('cn', {
      env: { USERPROFILE: expiredHome, HOME: expiredHome, APPDATA: expiredAppData },
      dpapiUnprotect: () => expiredFixture.key,
    });
    expect(expiredAdapter.getCredentialStatus()).toMatchObject({
      loggedIn: false,
      status: 'expired',
    });
  });
});
