import { afterEach, describe, expect, it, vi } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  TRAE_TC_HEADER,
  createTraeCredentialAdapter,
  deriveTraeTcKeys,
} from '../hub/providers/trae';
import { createQoderCredentialAdapter } from '../hub/providers/qoder';
import { ProviderCheckinScheduler } from '../hub/providers/providerCheckinScheduler';
import { projectProviderCheckins } from '../hub/providers/providerCheckinSnapshot';
import { ProviderRegistry, type ProviderCheckinStateRecord } from '../hub/providers/types';
import { launchQoderTraeOneClickAuth } from '../hub/drivers/qoderTraeAuth';
import { PROVIDER_LOGIN_URLS } from '../hub/iconResolver';
import { renderProviderCheckinCard } from '../hud/providerCheckinCards';
import { renderCapabilityCard } from '../hud/providerCards';
import { renderOverviewPanel } from '../hud/overviewPanel';
import type { HubPublicSnapshot } from '../hud/types';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix = 'req045-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeJwt(payload: Record<string, unknown>): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64url');
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64(payload)}.sig`;
}

function sha512(data: Buffer): Buffer {
  return crypto.createHash('sha512').update(data).digest();
}

function buildTcEnvelope(obj: unknown, mode: 'aes' | 'aes_private' = 'aes'): string {
  const random = Buffer.alloc(32, 7);
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const padded = Buffer.concat([sha512(body), body]);
  const { key, iv } = deriveTraeTcKeys(random, mode);
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final()]);
  return Buffer.concat([Buffer.from(TRAE_TC_HEADER), random, encrypted]).toString('base64');
}

function writeTraeStorage(
  file: string,
  cloudide: unknown,
  overrides: Record<string, unknown> = {},
): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      'iCubeAuthInfo://icube.cloudide': buildTcEnvelope(cloudide),
      ...overrides,
    }),
    'utf8',
  );
}

function qoderCliPaths(dir: string, fileName = 'user') {
  fs.mkdirSync(dir, { recursive: true });
  return {
    desktopAuthFile: path.join(dir, 'none-desktop.dat'),
    desktopLocalStateFile: path.join(dir, 'none-local-state.json'),
    cliAuthFile: path.join(dir, fileName),
    cliMachineIdFile: path.join(dir, 'none-machine-id'),
  };
}

function makeDesktopFixture(dir: string, account: unknown, key: Buffer = Buffer.alloc(32, 5)) {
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

describe('REQ-045 credential status (Trae)', () => {
  it('reports logged_in for a valid future credential and expired for a past expiresAt', () => {
    const dir = makeTempDir('trae-status-');
    const future = Date.now() + 3600_000;
    const past = Date.now() - 60_000;
    const futureFile = path.join(dir, 'future.json');
    const pastFile = path.join(dir, 'past.json');
    writeTraeStorage(futureFile, {
      token: makeJwt({ data: { id: 'uid-future' }, exp: Math.floor(future / 1000) }),
      userId: 'uid-future',
    });
    writeTraeStorage(pastFile, {
      token: makeJwt({ data: { id: 'uid-past' }, exp: Math.floor(past / 1000) }),
      userId: 'uid-past',
      expiredAt: Math.floor(past / 1000),
    });

    const futureAdapter = createTraeCredentialAdapter('cn', { storagePaths: { cn: futureFile } });
    const futureStatus = futureAdapter.getCredentialStatus();
    expect(futureStatus).toMatchObject({ loggedIn: true, status: 'logged_in' });
    expect(futureStatus.expiresAt).toBeGreaterThan(Date.now());

    const pastAdapter = createTraeCredentialAdapter('cn', { storagePaths: { cn: pastFile } });
    const pastStatus = pastAdapter.getCredentialStatus();
    expect(pastStatus).toMatchObject({ loggedIn: false, status: 'expired' });
    expect(pastStatus.expiresAt).toBeLessThanOrEqual(Date.now());
  });

  it('reports missing for absent storage and invalid for undecryptable storage', async () => {
    const dir = makeTempDir('trae-invalid-');
    const missingAdapter = createTraeCredentialAdapter('cn', {
      storagePaths: { cn: path.join(dir, 'does-not-exist.json') },
    });
    expect(missingAdapter.getCredentialStatus()).toEqual({ loggedIn: false, status: 'missing' });

    const badFile = path.join(dir, 'bad.json');
    fs.writeFileSync(
      badFile,
      JSON.stringify({ 'iCubeAuthInfo://icube.cloudide': Buffer.from('not-a-tc-envelope').toString('base64') }),
      'utf8',
    );
    const invalidAdapter = createTraeCredentialAdapter('cn', { storagePaths: { cn: badFile } });
    expect(invalidAdapter.getCredentialStatus()).toEqual({ loggedIn: false, status: 'invalid' });
  });
});

describe('REQ-045 credential status (Qoder)', () => {
  it('reports logged_in, expired, invalid and missing from CLI/desktop readers', () => {
    const dir = makeTempDir('qoder-status-');
    const future = Date.now() + 3600_000;
    const past = Date.now() - 60_000;

    const cliDir = path.join(dir, 'cli');
    const cliPaths = qoderCliPaths(cliDir);
    fs.writeFileSync(
      cliPaths.cliAuthFile,
      JSON.stringify({ uid: 'uid-cli', token: 'dt-valid-token', expiresAt: future }),
      'utf8',
    );
    const validAdapter = createQoderCredentialAdapter('cn', { pathOverrides: { cn: cliPaths } });
    expect(validAdapter.getCredentialStatus()).toMatchObject({
      loggedIn: true,
      status: 'logged_in',
    });

    const expiredPaths = qoderCliPaths(path.join(dir, 'expired'));
    fs.writeFileSync(
      expiredPaths.cliAuthFile,
      JSON.stringify({ uid: 'uid-exp', token: 'jt-expired-token', expiresAt: past }),
      'utf8',
    );
    const expiredAdapter = createQoderCredentialAdapter('cn', { pathOverrides: { cn: expiredPaths } });
    expect(expiredAdapter.getCredentialStatus()).toMatchObject({
      loggedIn: false,
      status: 'expired',
    });

    const invalidPaths = qoderCliPaths(path.join(dir, 'invalid'));
    fs.writeFileSync(invalidPaths.cliAuthFile, '{not-json', 'utf8');
    const invalidAdapter = createQoderCredentialAdapter('cn', { pathOverrides: { cn: invalidPaths } });
    expect(invalidAdapter.getCredentialStatus()).toEqual({ loggedIn: false, status: 'invalid' });

    const missingPaths = qoderCliPaths(path.join(dir, 'missing'));
    const missingAdapter = createQoderCredentialAdapter('cn', { pathOverrides: { cn: missingPaths } });
    expect(missingAdapter.getCredentialStatus()).toEqual({ loggedIn: false, status: 'missing' });

    const desktopDir = path.join(dir, 'desktop');
    const desktop = makeDesktopFixture(desktopDir, {
      uid: 'uid-desktop',
      token: 'dt-desktop-token',
      expiresAt: future,
    });
    const desktopAdapter = createQoderCredentialAdapter('cn', {
      pathOverrides: {
        cn: {
          desktopAuthFile: desktop.desktopAuthFile,
          desktopLocalStateFile: desktop.desktopLocalStateFile,
          cliAuthFile: path.join(dir, 'no-cli-user'),
          cliMachineIdFile: path.join(dir, 'no-machine-id'),
        },
      },
      dpapiUnprotect: () => desktop.key,
    });
    expect(desktopAdapter.getCredentialStatus()).toMatchObject({
      loggedIn: true,
      status: 'logged_in',
    });
  });
});

function makeTraeProjectionFixtures() {
  const dir = makeTempDir('req045-proj-');
  const storage = path.join(dir, 'storage.json');
  const future = Date.now() + 3600_000;
  const token = makeJwt({ data: { id: 'uid-proj' }, exp: Math.floor(future / 1000) });
  writeTraeStorage(storage, { token, userId: 'uid-proj' });
  const adapter = createTraeCredentialAdapter('cn', { storagePaths: { cn: storage } });
  const registry = new ProviderRegistry().registerCredentialAdapter(adapter);
  return { dir, storage, adapter, registry };
}

function baseRecord(overrides: Partial<ProviderCheckinStateRecord> = {}): ProviderCheckinStateRecord {
  return {
    providerId: 'trae-cn',
    accountKey: 'trae:cn:default',
    lastBizDate: '2026-12-23',
    status: 'idle',
    lastAttemptAt: null,
    nextRetryAt: null,
    retryCountToday: 0,
    lastErrorCode: null,
    authMtimeMs: null,
    quota: null,
    ...overrides,
  };
}

function projectOne(
  hubDir: string,
  registry: ProviderRegistry,
  record: ProviderCheckinStateRecord,
): NonNullable<ReturnType<typeof projectProviderCheckins>[string]> | undefined {
  fs.writeFileSync(
    path.join(hubDir, 'provider-checkin-state.json'),
    JSON.stringify([record]),
    'utf8',
  );
  const scheduler = new ProviderCheckinScheduler({
    hubDir,
    registry,
    providerIds: ['trae-cn'],
  });
  return projectProviderCheckins(scheduler, registry)['trae-cn'];
}

describe('REQ-045 projectProviderCheckins truth', () => {
  it('forces loggedIn false for stale credential mtime with auth_required record', () => {
    const { dir, adapter, registry } = makeTraeProjectionFixtures();
    const mtime = adapter.getCredentialMtimeMs();
    expect(mtime).toBeGreaterThan(0);
    const projected = projectOne(
      dir,
      registry,
      baseRecord({ status: 'auth_required', authMtimeMs: mtime }),
    );
    expect(projected?.loggedIn).toBe(false);
    expect(projected?.loginStatus).not.toBe('logged_in');
  });

  it('keeps loggedIn true for valid unexpired credentials and signed records', () => {
    const { dir, registry } = makeTraeProjectionFixtures();
    const idle = projectOne(dir, registry, baseRecord({ status: 'idle' }));
    expect(idle).toMatchObject({ loggedIn: true, loginStatus: 'logged_in' });

    const signed = projectOne(dir, registry, baseRecord({ status: 'signed' }));
    expect(signed).toMatchObject({ loggedIn: true, loginStatus: 'logged_in' });
  });

  it('re-enables login when the credential mtime is newer than the failed auth attempt', () => {
    const { dir, adapter, registry } = makeTraeProjectionFixtures();
    const mtime = adapter.getCredentialMtimeMs()!;
    const projected = projectOne(
      dir,
      registry,
      baseRecord({ status: 'auth_required', authMtimeMs: mtime - 10_000 }),
    );
    expect(projected).toMatchObject({ loggedIn: true, loginStatus: 'logged_in' });
  });

  it('never overrides an explicit expired credential file even with a signed record', () => {
    const dir = makeTempDir('req045-proj-expired-');
    const storage = path.join(dir, 'storage.json');
    const past = Date.now() - 60_000;
    writeTraeStorage(storage, {
      token: makeJwt({ data: { id: 'uid-old' }, exp: Math.floor(past / 1000) }),
      userId: 'uid-old',
      expiredAt: Math.floor(past / 1000),
    });
    const registry = new ProviderRegistry().registerCredentialAdapter(
      createTraeCredentialAdapter('cn', { storagePaths: { cn: storage } }),
    );
    const projected = projectOne(dir, registry, baseRecord({ status: 'signed' }));
    expect(projected).toMatchObject({ loggedIn: false, loginStatus: 'expired' });
  });
});

describe('REQ-045 one-click authorization orchestrator', () => {
  it('rejects unsupported providers', async () => {
    const res = await launchQoderTraeOneClickAuth(
      { providerId: 'workbuddy-cn' },
      {},
    );
    expect(res.ok).toBe(false);
    expect(res.error).toBe('unsupported_provider');
  });

  it('completes CLI login and requires a real verifyLogin probe before success', async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    let loggedIn = false;
    const verifyLogin = vi.fn(async () => ({ ok: true }));
    const res = await launchQoderTraeOneClickAuth(
      { providerId: 'trae-cn' },
      {
        resolveBinary: () => ({
          family: 'trae',
          command: '/fake/trae-cli',
          argsPrefix: [],
          available: true,
          source: 'override',
        }),
        probeCliLoginHelp: () => true,
        spawnLogin: (cmd, args) => {
          calls.push({ cmd, args });
          loggedIn = true;
          return { ok: true, waitExit: async () => 0, cancel: () => {} };
        },
        checkCredential: () => ({ loggedIn, status: loggedIn ? 'logged_in' : 'missing' }),
        verifyLogin,
        timeoutMs: 5_000,
        pollMs: 1_000,
        sleep: async () => {},
      },
    );
    expect(res).toMatchObject({
      ok: true,
      loggedIn: true,
      providerId: 'trae-cn',
      family: 'trae',
      region: 'cn',
      mode: 'cli_login',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toContain('login');
    expect(verifyLogin).toHaveBeenCalledTimes(1);
  });

  it('runs a best-effort CLI logout first when the credential is expired', async () => {
    const home = makeTempDir('req045-qoder-home-');
    const calls: string[][] = [];
    let loggedIn = false;
    let credentialStatus = 'expired';
    const openExternal = vi.fn(async () => {});
    const res = await launchQoderTraeOneClickAuth(
      { providerId: 'qoder-global' },
      {
        env: { ...process.env, USERPROFILE: home, HOME: home },
        resolveBinary: () => ({
          family: 'qoder',
          command: '/fake/qodercli',
          argsPrefix: [],
          available: true,
          source: 'override',
        }),
        probeCliLoginHelp: () => true,
        spawnLogin: (_cmd, args) => {
          calls.push(args);
          if (args.includes('logout')) {
            return { ok: true, waitExit: async () => 0, cancel: () => {} };
          }
          loggedIn = true;
          credentialStatus = 'logged_in';
          return { ok: true, waitExit: async () => 0, cancel: () => {} };
        },
        openExternal,
        checkCredential: () => ({
          loggedIn,
          status: loggedIn ? credentialStatus : 'expired',
        }),
        verifyLogin: async () => ({ ok: true }),
        timeoutMs: 3_000,
        pollMs: 1_000,
        sleep: async () => {},
      },
    );
    expect(res).toMatchObject({ ok: true, loggedIn: true, providerId: 'qoder-global', mode: 'cli_login' });
    expect(calls[0]).toContain('logout');
    expect(calls[1]).toContain('login');
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('falls back to the official HTTPS browser login page when CLI is missing', async () => {
    const opened: string[] = [];
    let loggedIn = false;
    let tick = 0;
    const res = await launchQoderTraeOneClickAuth(
      { providerId: 'qoder-cn' },
      {
        resolveBinary: () => ({
          family: 'qoder',
          command: 'qodercli',
          argsPrefix: [],
          available: false,
          source: 'missing',
        }),
        openExternal: async (url) => {
          opened.push(url);
          loggedIn = true;
        },
        checkCredential: () => ({ loggedIn, status: loggedIn ? 'logged_in' : 'missing' }),
        verifyLogin: async () => ({ ok: true }),
        timeoutMs: 5_000,
        pollMs: 1_000,
        now: () => tick,
        sleep: async (ms) => {
          tick += ms;
        },
      },
    );
    expect(res).toMatchObject({
      ok: true,
      loggedIn: true,
      providerId: 'qoder-cn',
      family: 'qoder',
      region: 'cn',
      mode: 'browser',
    });
    expect(opened).toEqual(['https://qoder.com.cn']);
    expect(opened[0]!.startsWith('https://')).toBe(true);
  });

  it('returns cli_missing when no CLI exists and no browser fallback is available', async () => {
    const res = await launchQoderTraeOneClickAuth(
      { providerId: 'trae-global' },
      {
        resolveBinary: () => ({
          family: 'trae',
          command: 'trae-cli',
          argsPrefix: [],
          available: false,
          source: 'missing',
        }),
        checkCredential: () => ({ loggedIn: false, status: 'missing' }),
        timeoutMs: 1_000,
        pollMs: 500,
      },
    );
    expect(res.ok).toBe(false);
    expect(res.error).toBe('cli_missing');
  });

  it('returns login_timeout and never ok:true when login never completes', async () => {
    let tick = 0;
    const res = await launchQoderTraeOneClickAuth(
      { providerId: 'trae-cn' },
      {
        resolveBinary: () => ({
          family: 'trae',
          command: 'trae-cli',
          argsPrefix: [],
          available: false,
          source: 'missing',
        }),
        openExternal: async () => {},
        checkCredential: () => ({ loggedIn: false, status: 'missing' }),
        verifyLogin: async () => ({ ok: true }),
        timeoutMs: 2_000,
        pollMs: 1_000,
        now: () => tick,
        sleep: async (ms) => {
          tick += ms;
        },
      },
    );
    expect(res.ok).toBe(false);
    expect(res.error).toBe('login_timeout');
    expect(res.loggedIn).toBe(false);
  });

  it('returns probe_failed and never ok:true when verifyLogin rejects the credential', async () => {
    let tick = 0;
    const res = await launchQoderTraeOneClickAuth(
      { providerId: 'trae-global' },
      {
        resolveBinary: () => ({
          family: 'trae',
          command: 'trae-cli',
          argsPrefix: [],
          available: false,
          source: 'missing',
        }),
        openExternal: async () => {},
        checkCredential: () => ({ loggedIn: true, status: 'logged_in' }),
        verifyLogin: async () => ({ ok: false, error: 'auth_required' }),
        timeoutMs: 1_500,
        pollMs: 1_000,
        now: () => tick,
        sleep: async (ms) => {
          tick += ms;
        },
      },
    );
    expect(res.ok).toBe(false);
    expect(res.error).toBe('probe_failed');
  });

  it('falls back to browser when the CLI login command fails to spawn', async () => {
    const opened: string[] = [];
    let loggedIn = false;
    let tick = 0;
    const res = await launchQoderTraeOneClickAuth(
      { providerId: 'trae-cn' },
      {
        resolveBinary: () => ({
          family: 'trae',
          command: 'trae-cli',
          argsPrefix: [],
          available: true,
          source: 'override',
        }),
        probeCliLoginHelp: () => true,
        spawnLogin: () => ({
          ok: false,
          error: 'spawn_failed',
          waitExit: async () => null,
          cancel: () => {},
        }),
        openExternal: async (url) => {
          opened.push(url);
          loggedIn = true;
        },
        checkCredential: () => ({ loggedIn, status: loggedIn ? 'logged_in' : 'missing' }),
        verifyLogin: async () => ({ ok: true }),
        timeoutMs: 3_000,
        pollMs: 1_000,
        now: () => tick,
        sleep: async (ms) => {
          tick += ms;
        },
      },
    );
    expect(res).toMatchObject({ ok: true, mode: 'browser' });
    expect(opened).toEqual(['https://www.trae.cn']);
  });

  it('does not mutate desktop credential files', async () => {
    const dir = makeTempDir('req045-mut-');
    const storage = path.join(dir, 'storage.json');
    const original = JSON.stringify({ keep: 'unchanged' });
    fs.writeFileSync(storage, original, 'utf8');
    const before = fs.statSync(storage).mtimeMs;
    const res = await launchQoderTraeOneClickAuth(
      { providerId: 'trae-cn' },
      {
        env: { ...process.env, APPDATA: dir },
        resolveBinary: () => ({
          family: 'trae',
          command: 'trae-cli',
          argsPrefix: [],
          available: false,
          source: 'missing',
        }),
        openExternal: async () => {},
        checkCredential: () => ({ loggedIn: true, status: 'logged_in' }),
        verifyLogin: async () => ({ ok: true }),
        timeoutMs: 1_000,
        pollMs: 500,
      },
    );
    expect(res.ok).toBe(true);
    expect(fs.readFileSync(storage, 'utf8')).toBe(original);
    expect(fs.statSync(storage).mtimeMs).toBe(before);
  });
});

describe('REQ-045 HUD accuracy and re-auth entry', () => {
  function baseSnapshot(overrides: Record<string, unknown> = {}): HubPublicSnapshot {
    return {
      providers: [
        {
          id: 'trae-cn',
          label: 'Trae CN',
          driver: 'cli_subagent',
          quota_driver: 'provider_checkin',
          configured: true,
          models: [],
          thinkingKinds: 'none',
          category: 'cli',
          hasApiKey: false,
        },
        {
          id: 'qoder-global',
          label: 'Qoder Global',
          driver: 'cli_subagent',
          quota_driver: 'provider_checkin',
          configured: true,
          models: [],
          thinkingKinds: 'none',
          category: 'cli',
          hasApiKey: false,
        },
        {
          id: 'deepseek',
          label: 'DeepSeek',
          driver: 'api_agent',
          quota_driver: 'balance_api',
          configured: true,
          models: [],
          thinkingKinds: 'field',
          category: 'official',
          hasApiKey: true,
        },
      ],
      providerAccounts: {},
      providerCheckins: {
        'trae-cn': {
          providerId: 'trae-cn',
          accountKey: 'trae:cn:default',
          provider: 'trae',
          region: 'cn',
          label: 'Trae CN',
          loggedIn: false,
          loginStatus: 'expired',
          routable: true,
          capabilities: { supportsQuota: true, supportsCheckin: true, routable: true, engineKind: 'cli' },
          lastBizDate: null,
          status: 'auth_required',
          lastAttemptAt: null,
          nextRetryAt: null,
          retryCountToday: 0,
          lastErrorCode: 'no_credential',
          running: false,
          quota: null,
        },
        'qoder-global': {
          providerId: 'qoder-global',
          accountKey: 'qoder:global:default',
          provider: 'qoder',
          region: 'global',
          label: 'Qoder Global',
          loggedIn: false,
          loginStatus: 'missing',
          routable: true,
          capabilities: { supportsQuota: true, supportsCheckin: true, routable: true, engineKind: 'cli' },
          lastBizDate: null,
          status: 'idle',
          lastAttemptAt: null,
          nextRetryAt: null,
          retryCountToday: 0,
          lastErrorCode: null,
          running: false,
          quota: null,
        },
      },
      state: {
        quotas: {},
        providerSettings: {},
        cooldowns: {},
        ui: { pinnedSlots: [] },
        // WorkBuddy shows logged in, but Trae/Qoder must ignore this block.
        workbuddy: { loggedIn: true, quotaSource: 'workbuddy', edition: 'cn' },
      },
      activeSubagents: [],
      ...overrides,
    } as unknown as HubPublicSnapshot;
  }

  it('renders expired/invalid/loggedIn login text, login-status attr and auth button', () => {
    const expired = baseSnapshot();
    const expiredHtml = renderProviderCheckinCard('trae-cn', expired, Date.now());
    expect(expiredHtml).toContain('Login expired \u2014 re-authorize');
    expect(expiredHtml).toContain('data-agy-login-status="expired"');
    expect(expiredHtml).toContain('data-agy-hub-control="open-login" data-agy-hub-value="trae-cn"');
    expect(expiredHtml).toContain('Authorize \u2197');

    const invalid = baseSnapshot();
    (invalid.providerCheckins as any)['trae-cn'].loginStatus = 'invalid';
    const invalidHtml = renderProviderCheckinCard('trae-cn', invalid, Date.now());
    expect(invalidHtml).toContain('Login invalid \u2014 re-authorize');
    expect(invalidHtml).toContain('data-agy-login-status="invalid"');

    const loggedIn = baseSnapshot();
    Object.assign((loggedIn.providerCheckins as any)['trae-cn'], {
      loggedIn: true,
      loginStatus: 'logged_in',
      status: 'signed',
    });
    const loggedInHtml = renderProviderCheckinCard('trae-cn', loggedIn, Date.now());
    expect(loggedInHtml).toContain('Local login detected');
    expect(loggedInHtml).toContain('data-agy-login-status="logged_in"');
    expect(loggedInHtml).toContain('Re-login \u2197');
  });

  it('renders auth status flash and disables the button while busy', () => {
    const snapshot = baseSnapshot();
    const html = renderProviderCheckinCard('trae-cn', snapshot, Date.now(), {
      authStatus: { 'trae-cn': 'Browser launched, waiting for login' },
      authBusy: 'trae-cn',
    });
    expect(html).toContain('Browser launched, waiting for login');
    expect(html).toContain('Authorizing…');
    expect(html).toContain('data-agy-hub-control="open-login" data-agy-hub-value="trae-cn" disabled');
  });

  it('derives the checkin connection card from providerCheckins, not workbuddy state', () => {
    const snapshot = baseSnapshot();
    const html = renderCapabilityCard({
      stats: null,
      snapshot,
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'trae-cn',
    });
    expect(html).toContain('data-agy-provider-kind="cli"');
    expect(html).toContain('data-agy-login-status="expired"');
    expect(html).toContain('Login expired');
    expect(html).toContain('data-agy-hub-control="open-login" data-agy-hub-value="trae-cn"');
    expect(html).toContain('Re-authorize \u2197');
    expect(html).not.toContain('Connected (verified)');
    expect(html).not.toContain('Switch Account');
  });

  it('keeps deepseek without an open-login button', () => {
    const snapshot = baseSnapshot();
    const html = renderCapabilityCard({
      stats: null,
      snapshot,
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'deepseek',
    });
    expect(html).not.toContain('data-agy-hub-control="open-login"');
  });

  it('does not show Ready for overview checkin rows when login is expired/invalid', () => {
    const snapshot = baseSnapshot();
    const html = renderOverviewPanel({
      stats: null,
      snapshot,
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'overview',
    });
    expect(html).toContain('Login required');
    const start = html.indexOf('data-agy-hub-provider-id="trae-cn"');
    expect(start).toBeGreaterThanOrEqual(0);
    const next = html.indexOf('data-agy-hub-provider-id="', start + 1);
    const traeRow = html.slice(start, next === -1 ? undefined : next);
    expect(traeRow).toContain('agy-hub-dot--warn');
    expect(traeRow).not.toContain('agy-hub-dot--ok');
  });

  it('exposes official HTTPS login URLs for trae and qoder providers', () => {
    expect(PROVIDER_LOGIN_URLS['trae-cn']).toBe('https://www.trae.cn');
    expect(PROVIDER_LOGIN_URLS['trae-global']).toBe('https://www.trae.ai');
    expect(PROVIDER_LOGIN_URLS['qoder-cn']).toBe('https://qoder.com.cn');
    expect(PROVIDER_LOGIN_URLS['qoder-global']).toBe('https://qoder.com');
  });
});
