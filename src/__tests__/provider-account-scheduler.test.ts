/**
 * Hermetic tests for account-key-aware ProviderCheckinScheduler scheduling.
 * All state is rooted in a fresh temp hubDir; no host credentials or network.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ProviderCheckinScheduler } from '../hub/providers/providerCheckinScheduler';
import { ProviderAccountStore, getProfileDir } from '../hub/providers/accounts';
import {
  ProviderRegistry,
  bizDateIn,
  providerCapabilities,
  providerFamilyOf,
  providerRegionOf,
  type CredentialAdapter,
  type EphemeralCredential,
  type ProviderId,
  type ProviderQuota,
  type QuotaCheckinDriver,
} from '../hub/providers/types';

const NOW = Date.parse('2026-12-18T04:00:00Z');
const dirs: string[] = [];

function makeHubDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-acct-sched-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) {
    try {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function stateFile(hubDir: string): string {
  return path.join(hubDir, 'provider-checkin-state.json');
}

function readState(hubDir: string): Array<Record<string, unknown>> {
  return JSON.parse(fs.readFileSync(stateFile(hubDir), 'utf8')) as Array<Record<string, unknown>>;
}

interface Stub {
  cred: EphemeralCredential | null;
  mtime: number | null;
  accessProfiles: Array<string | undefined>;
  mtimeProfiles: Array<string | undefined>;
  checkinCalls: number;
}

function makeStub(id: ProviderId, overrides: Partial<Stub> = {}): Stub {
  return {
    cred: {
      providerId: id,
      region: providerRegionOf(id),
      uid: 'test-uid',
      accessToken: 'test-token',
      meta: { private: 'test-meta' },
    },
    mtime: 1000,
    accessProfiles: [],
    mtimeProfiles: [],
    checkinCalls: 0,
    ...overrides,
  };
}

function registerStub(registry: ProviderRegistry, id: ProviderId, stub: Stub): void {
  const region = providerRegionOf(id);
  const driver: QuotaCheckinDriver = {
    id,
    provider: providerFamilyOf(id),
    region,
    capabilities: providerCapabilities(id),
    getBizDate: (nowMs: number = NOW) =>
      bizDateIn(region === 'global' ? 'UTC' : 'Asia/Shanghai', nowMs),
    async checkin(_cred, _fetch, _nowMs = NOW) {
      stub.checkinCalls += 1;
      return {
        ok: true,
        outcome: 'checked_in_now',
        providerId: id,
        region,
        dailyCredit: 5,
      };
    },
    async fetchQuota(_cred, _fetch, nowMs = NOW): Promise<ProviderQuota> {
      return { remaining: 80, total: 100, used: 20, updatedAt: nowMs };
    },
  };
  const adapter: CredentialAdapter = {
    providerId: id,
    region,
    async getAccessCredential(profileId?: string) {
      stub.accessProfiles.push(profileId);
      return stub.cred;
    },
    getCredentialMtimeMs(profileId?: string) {
      stub.mtimeProfiles.push(profileId);
      return stub.mtime;
    },
  };
  registry.registerDriver(driver).registerCredentialAdapter(adapter);
}

function makeScheduler(
  registry: ProviderRegistry,
  hubDir: string,
  accountStore?: ProviderAccountStore,
  providerIds: ProviderId[] = ['trae-cn'],
): ProviderCheckinScheduler {
  return new ProviderCheckinScheduler({
    hubDir,
    registry,
    providerIds,
    now: () => NOW,
    random: () => 0.5,
    sleepFn: async () => undefined,
    ...(accountStore ? { accountStore } : {}),
  });
}

describe('ProviderCheckinScheduler account slots', () => {
  it('passes undefined profileId for the default account', async () => {
    const hubDir = makeHubDir();
    const store = new ProviderAccountStore({ hubDir, now: () => 1000 });
    const registry = new ProviderRegistry();
    const stub = makeStub('trae-cn');
    registerStub(registry, 'trae-cn', stub);
    const scheduler = makeScheduler(registry, hubDir, store);

    expect(await scheduler.trigger('trae-cn')).toMatchObject({ ok: true, outcome: 'checked_in_now' });
    expect(stub.accessProfiles).toEqual([undefined]);
    expect(scheduler.getRecords()[0]).toMatchObject({
      providerId: 'trae-cn',
      accountKey: 'trae:cn:default',
      status: 'signed',
    });
  });

  it('uses the active non-default account profile for trigger, records and persistence', async () => {
    const hubDir = makeHubDir();
    const store = new ProviderAccountStore({ hubDir, now: () => 1000 });
    store.addAccount({ providerId: 'trae-cn', accountId: 'alice' });
    store.setActive('trae-cn', 'alice');
    const registry = new ProviderRegistry();
    const stub = makeStub('trae-cn');
    registerStub(registry, 'trae-cn', stub);
    const scheduler = makeScheduler(registry, hubDir, store);

    expect(await scheduler.trigger('trae-cn')).toMatchObject({ ok: true, providerId: 'trae-cn' });
    const aliceProfile = getProfileDir(hubDir, 'trae-cn', 'alice');
    expect(stub.accessProfiles).toEqual([aliceProfile]);
    expect(scheduler.getRecords()[0]).toMatchObject({ accountKey: 'trae:cn:alice' });
    expect(readState(hubDir)).toEqual([
      expect.objectContaining({ providerId: 'trae-cn', accountKey: 'trae:cn:alice', status: 'signed' }),
    ]);

    // Switching back keeps the previously persisted account record.
    store.setActive('trae-cn', 'default');
    expect(await scheduler.trigger('trae-cn')).toMatchObject({ ok: true });
    expect(stub.accessProfiles[1]).toBeUndefined();
    expect(readState(hubDir).map((r) => r.accountKey).sort()).toEqual([
      'trae:cn:alice',
      'trae:cn:default',
    ]);
  });

  it('triggers an explicit accountKey without changing the active account', async () => {
    const hubDir = makeHubDir();
    const store = new ProviderAccountStore({ hubDir, now: () => 1000 });
    store.addAccount({ providerId: 'trae-cn', accountId: 'alice' });
    store.addAccount({ providerId: 'trae-cn', accountId: 'bob' });
    store.setActive('trae-cn', 'alice');
    const registry = new ProviderRegistry();
    const stub = makeStub('trae-cn');
    registerStub(registry, 'trae-cn', stub);
    const scheduler = makeScheduler(registry, hubDir, store);

    expect(await scheduler.trigger('trae:cn:bob')).toMatchObject({ ok: true, providerId: 'trae-cn' });
    expect(stub.accessProfiles).toEqual([getProfileDir(hubDir, 'trae-cn', 'bob')]);
    expect(scheduler.getRecords()[0]).toMatchObject({ accountKey: 'trae:cn:alice' });
    expect(store.getActiveAccount('trae-cn')?.accountId).toBe('alice');
    expect(await scheduler.trigger('trae:cn:ghost')).toMatchObject({
      ok: false,
      code: 'invalid_account',
    });
    expect(await scheduler.refreshQuota('trae:cn:ghost')).toMatchObject({
      ok: false,
      code: 'invalid_account',
    });
  });

  it('loads legacy arrays without accountKey and preserves known account records', async () => {
    const hubDir = makeHubDir();
    const store = new ProviderAccountStore({ hubDir, now: () => 1000 });
    store.addAccount({ providerId: 'trae-cn', accountId: 'alice' });
    fs.writeFileSync(
      stateFile(hubDir),
      JSON.stringify([
        { providerId: 'trae-cn', status: 'signed', lastBizDate: '2026-12-18' },
        { providerId: 'trae-cn', accountKey: 'trae:cn:alice', status: 'signed', lastBizDate: '2026-12-18' },
        { providerId: 'qoder-cn', accountKey: 'evil:key', status: 'signed' },
      ]),
      'utf8',
    );
    const registry = new ProviderRegistry();
    registerStub(registry, 'trae-cn', makeStub('trae-cn'));
    const scheduler = makeScheduler(registry, hubDir, store);

    expect(scheduler.getRecords()[0]).toMatchObject({
      accountKey: 'trae:cn:default',
      status: 'signed',
      lastBizDate: '2026-12-18',
    });
    // Explicitly touching the legacy alice account keeps its record on persist.
    await scheduler.trigger('trae:cn:alice');
    const persisted = readState(hubDir);
    expect(persisted.map((r) => r.accountKey).sort()).toEqual([
      'trae:cn:alice',
      'trae:cn:default',
    ]);
    expect(JSON.stringify(persisted)).not.toContain('evil:key');
  });

  it('keeps legacy behaviour when no accountStore is provided', async () => {
    const hubDir = makeHubDir();
    const registry = new ProviderRegistry();
    const stub = makeStub('trae-cn');
    registerStub(registry, 'trae-cn', stub);
    const scheduler = makeScheduler(registry, hubDir);

    expect(await scheduler.trigger('trae-cn')).toMatchObject({ ok: true });
    expect(stub.accessProfiles).toEqual([undefined]);
    expect(scheduler.getRecords()[0]).toMatchObject({
      accountKey: 'trae:cn:default',
      status: 'signed',
    });
    const persisted = readState(hubDir);
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({ accountKey: 'trae:cn:default' });
    expect(JSON.stringify(persisted)).not.toContain('test-token');
    expect(await scheduler.trigger('trae:cn:alice')).toMatchObject({
      ok: false,
      code: 'invalid_account',
    });
  });
});
