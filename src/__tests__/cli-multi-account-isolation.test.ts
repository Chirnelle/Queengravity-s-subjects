import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildWorkbuddyProfileEnv,
  getWorkbuddyProfileDir,
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
} from '../hub/workbuddyProfiles';
import { ProviderAccountError, ProviderAccountStore } from '../hub/providers/accounts';
import { launchQoderTraeOneClickAuth, quoteWinCmdArg } from '../hub/drivers/qoderTraeCli';
import type { ProviderId } from '../hub/providers/types';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-multi-acct-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore cleanup errors */
    }
  }
});

const MANAGED: ProviderId[] = ['workbuddy-cn', 'workbuddy-intl', 'qoder-global', 'trae-cn'];

describe('getWorkbuddyProfileDir', () => {
  it('returns legacy profile dirs for default/undefined accountId', () => {
    const hub = makeTempDir();
    expect(getWorkbuddyProfileDir(hub, WORKBUDDY_SOURCE_CN)).toBe(
      path.join(hub, 'profiles', 'wb-cn'),
    );
    expect(getWorkbuddyProfileDir(hub, WORKBUDDY_SOURCE_CN, 'default')).toBe(
      path.join(hub, 'profiles', 'wb-cn'),
    );
    expect(getWorkbuddyProfileDir(hub, WORKBUDDY_SOURCE_INTL)).toBe(
      path.join(hub, 'profiles', 'wb-intl'),
    );
    expect(getWorkbuddyProfileDir(hub, WORKBUDDY_SOURCE_INTL, 'default')).toBe(
      path.join(hub, 'profiles', 'wb-intl'),
    );
  });

  it('returns per-account isolated dirs for non-default accountIds', () => {
    const hub = makeTempDir();
    expect(getWorkbuddyProfileDir(hub, WORKBUDDY_SOURCE_CN, 'acct-2')).toBe(
      path.join(hub, 'profiles', 'workbuddy-cn', 'acct-2'),
    );
    expect(getWorkbuddyProfileDir(hub, WORKBUDDY_SOURCE_INTL, 'acct-2')).toBe(
      path.join(hub, 'profiles', 'workbuddy-intl', 'acct-2'),
    );
  });
});

describe('ProviderAccountStore.createIsolatedAccount', () => {
  it.each(['workbuddy-intl', 'qoder-global', 'trae-cn'] as ProviderId[])(
    'auto-creates default + acct-2, then acct-3 without overwriting, and persists (%s)',
    (providerId) => {
      const hub = makeTempDir();
      const store = new ProviderAccountStore({ hubDir: hub, managedProviderIds: MANAGED });
      const defaultAcct = store.listAccounts().find(
        (a) => a.providerId === providerId && a.accountId === 'default',
      );
      expect(defaultAcct).toBeDefined();

      const first = store.createIsolatedAccount({ providerId, label: 'Work Account' });
      expect(first.accountId).toBe('acct-2');
      expect(first.label).toBe('Work Account');
      expect(store.getActiveAccount(providerId)?.accountId).toBe('acct-2');
      const firstDir = path.join(hub, 'profiles', providerId, 'acct-2');
      expect(fs.existsSync(firstDir)).toBe(true);

      // Default label when omitted.
      const second = store.createIsolatedAccount({ providerId });
      expect(second.accountId).toBe('acct-3');
      expect(second.label).toBe('Account 3');
      expect(store.getActiveAccount(providerId)?.accountId).toBe('acct-3');
      expect(fs.existsSync(path.join(hub, 'profiles', providerId, 'acct-3'))).toBe(true);

      // Existing accounts untouched.
      const accounts = store.listAccounts().filter((a) => a.providerId === providerId);
      expect(accounts.map((a) => a.accountId).sort()).toEqual(['acct-2', 'acct-3', 'default']);
      expect(accounts.find((a) => a.accountId === 'default')?.label).toBe('Default');
      expect(accounts.find((a) => a.accountId === 'acct-2')?.label).toBe('Work Account');

      // Persistence across a new store instance on the same hubDir.
      const reloaded = new ProviderAccountStore({ hubDir: hub, managedProviderIds: MANAGED });
      expect(reloaded.getAccount(first.accountKey)?.label).toBe('Work Account');
      expect(reloaded.getAccount(second.accountKey)?.label).toBe('Account 3');
      expect(reloaded.getActiveAccount(providerId)?.accountId).toBe('acct-3');
    },
  );
});

describe('ProviderAccountStore.renameAccount', () => {
  it('renames and persists across reload; rejects empty/whitespace labels', () => {
    const hub = makeTempDir();
    const store = new ProviderAccountStore({ hubDir: hub, managedProviderIds: MANAGED });
    const created = store.createIsolatedAccount({ providerId: 'qoder-global', label: 'Work' });
    expect(created.accountId).toBe('acct-2');

    const renamed = store.renameAccount(created.accountKey, '  Team Secondary  ');
    expect(renamed.label).toBe('Team Secondary');

    const reloaded = new ProviderAccountStore({ hubDir: hub, managedProviderIds: MANAGED });
    expect(reloaded.getAccount(created.accountKey)?.label).toBe('Team Secondary');

    for (const bad of ['', '   ', '\t\n']) {
      let err: unknown;
      try {
        store.renameAccount(created.accountKey, bad);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ProviderAccountError);
      expect((err as ProviderAccountError).code).toBe('INVALID_LABEL');
    }
    // Failed renames must not mutate persisted label.
    expect(reloaded.getAccount(created.accountKey)?.label).toBe('Team Secondary');
  });
});

describe('getLaunchDescriptor & resolveAccountCliEnv isolation', () => {
  it('WorkBuddy isolated account env points HOME/APPDATA/XDG to its isolated profileDir', () => {
    const hub = makeTempDir();
    const store = new ProviderAccountStore({ hubDir: hub, managedProviderIds: MANAGED });
    const created = store.createIsolatedAccount({ providerId: 'workbuddy-intl', label: 'WB 2' });

    const defaultDesc = store.getLaunchDescriptor('workbuddy:intl:default')!;
    const desc = store.getLaunchDescriptor(created.accountKey)!;
    expect(desc).not.toBeNull();
    expect(desc.profileDir).toBe(path.join(hub, 'profiles', 'workbuddy-intl', 'acct-2'));
    expect(desc.profileDir).not.toBe(defaultDesc.profileDir);

    expect(desc.env.HOME).toBe(desc.profileDir);
    expect(desc.env.USERPROFILE).toBe(desc.profileDir);
    expect(desc.env.APPDATA).toBe(path.join(desc.profileDir, 'AppData', 'Roaming'));
    expect(desc.env.LOCALAPPDATA).toBe(path.join(desc.profileDir, 'AppData', 'Local'));
    if (process.platform !== 'win32') {
      expect(desc.env.XDG_CONFIG_HOME).toBe(path.join(desc.profileDir, '.config'));
    }
  });

  it('Qoder isolated account gets --config-dir and QODER_CONFIG_DIR; resolveAccountCliEnv uses profile auth', () => {
    const hub = makeTempDir();
    const store = new ProviderAccountStore({ hubDir: hub, managedProviderIds: MANAGED });
    const created = store.createIsolatedAccount({ providerId: 'qoder-global', label: 'Q2' });
    const desc = store.getLaunchDescriptor(created.accountKey)!;
    const profileDir = path.join(hub, 'profiles', 'qoder-global', 'acct-2');
    expect(desc.profileDir).toBe(profileDir);
    expect(desc.args).toEqual(['--config-dir', profileDir]);
    expect(desc.env.QODER_CONFIG_DIR).toBe(profileDir);

    expect(store.resolveAccountCliEnv('qoder-global').hasProfileAuth).toBe(false);
    fs.mkdirSync(path.join(profileDir, '.auth'), { recursive: true });
    fs.writeFileSync(path.join(profileDir, '.auth', 'user'), '{"uid":"acct-2"}', 'utf8');
    expect(store.resolveAccountCliEnv('qoder-global')).toMatchObject({
      configDir: profileDir,
      hasProfileAuth: true,
      accountKey: created.accountKey,
    });
  });

  it('Trae isolated account gets TRAE_HOME and TRAECLI_HOME; resolveAccountCliEnv uses profile auth', () => {
    const hub = makeTempDir();
    const store = new ProviderAccountStore({ hubDir: hub, managedProviderIds: MANAGED });
    const created = store.createIsolatedAccount({ providerId: 'trae-cn', label: 'T2' });
    const desc = store.getLaunchDescriptor(created.accountKey)!;
    const profileDir = path.join(hub, 'profiles', 'trae-cn', 'acct-2');
    expect(desc.profileDir).toBe(profileDir);
    expect(desc.env).toEqual({ TRAE_HOME: profileDir, TRAECLI_HOME: profileDir });

    expect(store.resolveAccountCliEnv('trae-cn').hasProfileAuth).toBe(false);
    fs.writeFileSync(path.join(profileDir, 'auth.json'), '{"uid":"acct-2"}', 'utf8');
    expect(store.resolveAccountCliEnv('trae-cn')).toMatchObject({
      traeHome: profileDir,
      hasProfileAuth: true,
      accountKey: created.accountKey,
    });
  });
});

describe('launchQoderTraeOneClickAuth with isolated profileDir', () => {
  const spawnBase = () => ({
    ok: true as const,
    waitExit: async () => 0,
    cancel: () => {},
  });

  it('does not short-circuit for a fresh isolated Qoder profile even when global credential is logged in', async () => {
    const isolatedDir = path.join(makeTempDir(), 'profiles', 'qoder-global', 'acct-2');
    const checkCredential = vi.fn(async () => ({ loggedIn: true, status: 'valid' }));
    const spawns: Array<{ cmd: string; args: string[]; env: NodeJS.ProcessEnv }> = [];

    const res = await launchQoderTraeOneClickAuth(
      { providerId: 'qoder-global', profileDir: isolatedDir, mode: 'cli' },
      {
        env: { HOME: '/tmp/fake-home', PATH: '/usr/bin' },
        checkCredential,
        resolveBinary: () => ({
          family: 'qoder',
          command: '/fake/qoder',
          argsPrefix: [],
          available: true,
          source: 'override' as const,
        }),
        probeCliLoginHelp: () => true,
        spawnLogin: (cmd, args, opts) => {
          spawns.push({ cmd, args, env: opts.env ?? {} });
          if (args.includes('login')) {
            fs.mkdirSync(path.join(isolatedDir, '.auth'), { recursive: true });
            fs.writeFileSync(path.join(isolatedDir, '.auth', 'user'), '{"uid":"isolated"}', 'utf8');
          }
          return spawnBase();
        },
        verifyLogin: async () => ({ ok: true }),
        sleep: async () => {},
        pollMs: 1,
        timeoutMs: 1000,
      },
    );

    expect(checkCredential).not.toHaveBeenCalled();
    expect(spawns.some((s) => s.args.includes('login'))).toBe(true);
    const loginSpawn = spawns.find((s) => s.args.includes('login'))!;
    expect(loginSpawn.args).toEqual(['--config-dir', isolatedDir, 'login']);
    expect(loginSpawn.env.QODER_CONFIG_DIR).toBe(isolatedDir);
    expect(res).toMatchObject({ ok: true, loggedIn: true, mode: 'cli_login' });
  });

  it('does not short-circuit for a fresh isolated Trae profile and passes isolated TRAE_HOME', async () => {
    const isolatedDir = path.join(makeTempDir(), 'profiles', 'trae-cn', 'acct-2');
    const checkCredential = vi.fn(async () => ({ loggedIn: true, status: 'valid' }));
    const spawns: Array<{ cmd: string; args: string[]; env: NodeJS.ProcessEnv }> = [];

    const res = await launchQoderTraeOneClickAuth(
      { providerId: 'trae-cn', profileDir: isolatedDir, mode: 'cli' },
      {
        env: { HOME: '/tmp/fake-home', PATH: '/usr/bin' },
        checkCredential,
        resolveBinary: () => ({
          family: 'trae',
          command: '/fake/trae',
          argsPrefix: [],
          available: true,
          source: 'override' as const,
        }),
        probeCliLoginHelp: () => true,
        spawnLogin: (cmd, args, opts) => {
          spawns.push({ cmd, args, env: opts.env ?? {} });
          if (args.includes('login')) {
            fs.writeFileSync(path.join(isolatedDir, 'auth.json'), '{"uid":"isolated"}', 'utf8');
          }
          return spawnBase();
        },
        verifyLogin: async () => ({ ok: true }),
        sleep: async () => {},
        pollMs: 1,
        timeoutMs: 1000,
      },
    );

    expect(checkCredential).not.toHaveBeenCalled();
    const loginSpawn = spawns.find((s) => s.args.includes('login'))!;
    expect(loginSpawn.env.TRAE_HOME).toBe(isolatedDir);
    expect(loginSpawn.env.TRAECLI_HOME).toBe(isolatedDir);
    expect(res).toMatchObject({ ok: true, loggedIn: true, mode: 'cli_login' });
  });
});

describe('Windows compatibility guards', () => {
  it('quoteWinCmdArg leaves simple args untouched and quotes args with spaces', () => {
    expect(quoteWinCmdArg('--config-dir')).toBe('--config-dir');
    expect(quoteWinCmdArg('C:\\Users\\alice\\.qoder')).toBe('C:\\Users\\alice\\.qoder');
    expect(quoteWinCmdArg('C:\\Users\\John Doe\\.gemini\\profiles\\qoder-global\\acct-2')).toBe(
      '"C:\\Users\\John Doe\\.gemini\\profiles\\qoder-global\\acct-2"',
    );
    // Already-quoted args must not be double-quoted.
    expect(quoteWinCmdArg('"C:\\Users\\John Doe\\app"')).toBe('"C:\\Users\\John Doe\\app"');
  });

  it('buildWorkbuddyProfileEnv sets HOMEDRIVE/HOMEPATH for Windows profiles and dedupes PATH', () => {
    const profileDir = 'C:\\Users\\John Doe\\.gemini\\hub\\profiles\\workbuddy-intl\\acct-2';
    const env = buildWorkbuddyProfileEnv(profileDir, 'intl', {
      Path: 'C:\\Windows\\System32',
    } as NodeJS.ProcessEnv);
    expect(env.HOMEDRIVE).toBe('C:');
    expect(env.HOMEPATH).toBe(
      '\\Users\\John Doe\\.gemini\\hub\\profiles\\workbuddy-intl\\acct-2',
    );
    const pathKeys = Object.keys(env).filter((k) => /^path$/i.test(k));
    expect(pathKeys.length).toBe(1);
  });

  it('rejects Windows reserved device names as account ids', () => {
    const hub = makeTempDir();
    const store = new ProviderAccountStore({ hubDir: hub, managedProviderIds: MANAGED });
    for (const bad of ['CON', 'nul', 'COM1']) {
      let err: unknown;
      try {
        store.addAccount({ providerId: 'qoder-global', accountId: bad });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ProviderAccountError);
      expect((err as ProviderAccountError).code).toBe('INVALID_ACCOUNT_ID');

      let createErr: unknown;
      try {
        store.createIsolatedAccount({ providerId: 'qoder-global', accountId: bad });
      } catch (e2) {
        createErr = e2;
      }
      expect(createErr).toBeInstanceOf(ProviderAccountError);
      expect((createErr as ProviderAccountError).code).toBe('INVALID_ACCOUNT_ID');
    }
  });
});
