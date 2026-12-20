/**
 * Hermetic tests for isolated provider account slots. Every path is rooted in a
 * fresh temp directory; host credentials are never touched.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildProviderLaunchDescriptor,
  getProfileDir,
  getQoderProfilePathOverrides,
  parseProviderAccountKey,
  ProviderAccountError,
  ProviderAccountStore,
} from '../hub/providers/accounts';
import { accountKeyForProvider } from '../hub/providers/types';
import { QODER_REGION_PROFILES, createQoderCredentialAdapter } from '../hub/providers/qoder';
import { TRAE_REGION_PROFILES, createTraeCredentialAdapter } from '../hub/providers/trae';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-slot-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return (err as ProviderAccountError).code;
  }
  return undefined;
}

describe('provider account store', () => {
  it('seeds default slots with backward-compatible account keys', () => {
    const hub = makeTempDir();
    const store = new ProviderAccountStore({ hubDir: hub, now: () => 1000 });
    const ids = ['trae-cn', 'trae-global', 'qoder-cn', 'qoder-global'] as const;
    expect(store.listAccounts()).toHaveLength(4);
    for (const pid of ids) {
      const account = store.listAccounts().find((a) => a.providerId === pid)!;
      expect(account.accountKey).toBe(accountKeyForProvider(pid));
      expect(account.accountId).toBe('default');
      expect(account.label).toBe('Default');
      expect(store.getActiveAccount(pid)?.accountKey).toBe(account.accountKey);
      expect(getProfileDir(hub, pid, 'default')).toBe(path.join(hub, 'profiles', pid, 'default'));
    }
    expect(accountKeyForProvider('trae-cn', '')).toBe(accountKeyForProvider('trae-cn'));
    expect(parseProviderAccountKey('qoder:intl:acct-1')).toMatchObject({
      family: 'qoder',
      region: 'global',
      providerId: 'qoder-global',
      accountId: 'acct-1',
      accountKey: 'qoder:global:acct-1',
    });
    expect(parseProviderAccountKey('bogus:cn:x')).toBeNull();
  });

  it('validates, activates, removes and persists sanitized metadata only', async () => {
    const hub = makeTempDir();
    const store = new ProviderAccountStore({ hubDir: hub, now: () => 1000 });
    const added = store.addAccount({ providerId: 'trae-cn', accountId: 'alice', label: '  Alice\u0007  ' });
    expect(added.accountKey).toBe('trae:cn:alice');
    expect(added.label).toBe('Alice');
    expect(fs.existsSync(getProfileDir(hub, 'trae-cn', 'alice'))).toBe(true);

    expect(errorCode(() => store.addAccount({ providerId: 'trae-cn', accountId: 'alice' }))).toBe('ACCOUNT_EXISTS');
    expect(errorCode(() => store.addAccount({ providerId: 'trae-cn', accountId: 'default' }))).toBe('ACCOUNT_EXISTS');
    expect(errorCode(() => store.addAccount({ providerId: 'workbuddy-cn', accountId: 'x' }))).toBe('INVALID_PROVIDER');
    expect(errorCode(() => store.addAccount({ providerId: 'trae-cn', accountId: 'bad/id' }))).toBe('INVALID_ACCOUNT_ID');

    store.setActive('trae-cn', 'alice');
    expect(store.getActiveAccount('trae-cn')?.accountId).toBe('alice');
    const file = path.join(hub, 'provider-accounts.json');
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw).not.toMatch(/token|secret|password/i);
    expect(JSON.parse(raw)).toMatchObject({ version: 1 });

    // Reload from disk: active pointer survives, no time travel needed.
    const reloaded = new ProviderAccountStore({ hubDir: hub, now: () => 2000 });
    expect(reloaded.getActiveAccount('trae-cn')?.accountId).toBe('alice');
    expect(reloaded.getAccount('trae:cn:alice')?.label).toBe('Alice');

    reloaded.removeAccount('trae:cn:alice');
    expect(reloaded.getActiveAccount('trae-cn')?.accountId).toBe('default');
    // Metadata removal must not delete the on-disk profile.
    expect(fs.existsSync(getProfileDir(hub, 'trae-cn', 'alice'))).toBe(true);
    expect(errorCode(() => reloaded.removeAccount(accountKeyForProvider('trae-cn')))).toBe('DEFAULT_IMMUTABLE');
  });

  it('recovers from a corrupt file and builds isolated launch descriptors', () => {
    const hub = makeTempDir();
    fs.writeFileSync(path.join(hub, 'provider-accounts.json'), 'not json');
    const store = new ProviderAccountStore({ hubDir: hub });
    expect(store.listAccounts()).toHaveLength(4);

    const qoder = buildProviderLaunchDescriptor(store.getAccount('qoder:cn:default')!, hub);
    const qdir = getProfileDir(hub, 'qoder-cn', 'default');
    expect(qoder).toMatchObject({
      accountKey: 'qoder:cn:default',
      providerId: 'qoder-cn',
      profileDir: qdir,
      args: ['--config-dir', qdir],
      env: { QODER_CONFIG_DIR: qdir },
    });
    const trae = buildProviderLaunchDescriptor(store.getAccount('trae:global:default')!, hub);
    const tdir = getProfileDir(hub, 'trae-global', 'default');
    expect(trae.env).toEqual({ TRAE_HOME: tdir, TRAECLI_HOME: tdir });
    expect(trae.args).toEqual([]);
  });

  it('exposes launch descriptors by account key and returns null for unknown keys', () => {
    const hub = makeTempDir();
    const store = new ProviderAccountStore({ hubDir: hub, now: () => 1000 });
    const qdir = getProfileDir(hub, 'qoder-cn', 'default');
    expect(store.getLaunchDescriptor('qoder:cn:default')).toEqual(
      buildProviderLaunchDescriptor(store.getAccount('qoder:cn:default')!, hub),
    );
    expect(store.getLaunchDescriptor('qoder:cn:default')).toMatchObject({
      accountKey: 'qoder:cn:default',
      providerId: 'qoder-cn',
      profileDir: qdir,
      args: ['--config-dir', qdir],
      env: { QODER_CONFIG_DIR: qdir },
    });
    expect(store.getLaunchDescriptor('qoder:cn:missing')).toBeNull();
    expect(store.getLaunchDescriptor('')).toBeNull();
  });
});

describe('profileId credential isolation', () => {
  it('Qoder uses profile paths only and fails closed for non-absolute ids', async () => {
    const root = makeTempDir();
    const env: NodeJS.ProcessEnv = {
      USERPROFILE: root,
      HOME: root,
      APPDATA: path.join(root, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(root, 'AppData', 'Local'),
    };
    const hostAuthDir = path.join(root, QODER_REGION_PROFILES.cn.cliHomeDir, '.auth');
    fs.mkdirSync(hostAuthDir, { recursive: true });
    fs.writeFileSync(path.join(hostAuthDir, 'user'), JSON.stringify({ uid: 'host-uid', token: 'jt-host' }), 'utf8');
    const adapter = createQoderCredentialAdapter('cn', { env });
    expect(await adapter.getAccessCredential()).toMatchObject({ uid: 'host-uid' });

    const profileDir = path.join(root, 'profiles', 'qoder-cn', 'alice');
    const profileAuthDir = path.join(profileDir, '.auth');
    fs.mkdirSync(profileAuthDir, { recursive: true });
    fs.writeFileSync(path.join(profileAuthDir, 'user'), JSON.stringify({ uid: 'profile-uid', token: 'jt-profile' }), 'utf8');
    expect(await adapter.getAccessCredential(profileDir)).toMatchObject({ uid: 'profile-uid' });
    expect(await adapter.getAccessCredential('relative-profile')).toBeNull();
    expect(adapter.getCredentialMtimeMs('relative-profile')).toBeNull();
    expect(adapter.getCredentialMtimeMs(profileDir)).toBeGreaterThan(0);

    const overrides = getQoderProfilePathOverrides(profileDir);
    expect(overrides.cliAuthFile).toBe(path.join(profileDir, '.auth', 'user'));
    expect(overrides.desktopAuthFile).toContain(`${path.sep}.disabled${path.sep}`);
    expect(overrides.desktopLocalStateFile).toContain(`${path.sep}.disabled${path.sep}`);
  });

  it('Trae never falls back to host storage and reports profile mtime', async () => {
    const root = makeTempDir();
    const env: NodeJS.ProcessEnv = {
      USERPROFILE: root,
      HOME: root,
      APPDATA: path.join(root, 'AppData', 'Roaming'),
    };
    const hostDir = path.join(
      env.APPDATA!,
      TRAE_REGION_PROFILES.cn.dataDirs[0],
      'User',
      'globalStorage',
    );
    fs.mkdirSync(hostDir, { recursive: true });
    const hostFile = path.join(hostDir, 'storage.json');
    fs.writeFileSync(hostFile, '{}', 'utf8');
    fs.utimesSync(hostFile, new Date(1000), new Date(1000));
    const adapter = createTraeCredentialAdapter('cn', { env });
    expect(Math.abs(adapter.getCredentialMtimeMs()! - 1000)).toBeLessThan(5);

    const profileDir = path.join(root, 'profiles', 'trae-cn', 'alice');
    // Profile exists but has no storage.json -> fail closed despite host data.
    expect(adapter.getCredentialMtimeMs(profileDir)).toBeNull();
    expect(await adapter.getAccessCredential(profileDir)).toBeNull();
    expect(adapter.getCredentialMtimeMs('relative')).toBeNull();
    expect(await adapter.getAccessCredential('relative')).toBeNull();

    fs.mkdirSync(profileDir, { recursive: true });
    const profileFile = path.join(profileDir, 'storage.json');
    fs.writeFileSync(profileFile, '{}', 'utf8');
    fs.utimesSync(profileFile, new Date(2000), new Date(2000));
    expect(Math.abs(adapter.getCredentialMtimeMs(profileDir)! - 2000)).toBeLessThan(5);
    // Invalid profile credential must not fall through to host storage.json.
    expect(await adapter.getAccessCredential(profileDir)).toBeNull();
  });
});
