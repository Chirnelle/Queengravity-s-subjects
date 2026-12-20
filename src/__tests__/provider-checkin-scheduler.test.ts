import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ProviderCheckinScheduler, type ProviderCheckinSchedulerOptions } from '../hub/providers/providerCheckinScheduler';
import {
  ProviderRegistry,
  bizDateIn,
  providerCapabilities,
  providerFamilyOf,
  providerRegionOf,
  type CredentialAdapter,
  type EphemeralCredential,
  type ProviderCheckinResult,
  type ProviderId,
  type ProviderQuota,
  type QuotaCheckinDriver,
} from '../hub/providers/types';
import {
  createWorkbuddyCredentialAdapter,
  createWorkbuddyDriver,
} from '../hub/providers/workbuddy';
import {
  getWorkbuddyProfileAuthPath,
  getWorkbuddyProfileDir,
} from '../hub/workbuddyProfiles';
import type { ProviderFetch } from '../hub/providers/types';

const NOW = Date.parse('2026-12-18T04:00:00Z');
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeHubDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-checkin-sched-'));
  dirs.push(dir);
  return dir;
}

interface FakeProviderState {
  cred: EphemeralCredential | null;
  mtime: number | null;
  checkinImpl: (cred: EphemeralCredential, nowMs: number) => Promise<ProviderCheckinResult>;
  quotaImpl: (cred: EphemeralCredential, nowMs: number) => Promise<ProviderQuota>;
  checkinCalls: Array<{ providerId: ProviderId; nowMs: number }>;
  quotaCalls: Array<{ providerId: ProviderId; nowMs: number }>;
}

function credFor(id: ProviderId): EphemeralCredential {
  return {
    providerId: id,
    region: providerRegionOf(id),
    uid: 'uid-secret-1',
    accessToken: 'tok-secret-1',
    meta: { private: 'meta-secret' },
  };
}

function makeFakeState(id: ProviderId, overrides: Partial<FakeProviderState> = {}): FakeProviderState {
  return {
    cred: credFor(id),
    mtime: 1000,
    checkinImpl: async () => ({
      ok: true,
      outcome: 'checked_in_now',
      providerId: id,
      region: providerRegionOf(id),
      code: 'claimed',
      dailyCredit: 5,
    }),
    quotaImpl: async (_cred, nowMs) => ({ remaining: 80, total: 100, used: 20, updatedAt: nowMs }),
    checkinCalls: [],
    quotaCalls: [],
    ...overrides,
  };
}

function registerFake(registry: ProviderRegistry, id: ProviderId, state: FakeProviderState): void {
  const region = providerRegionOf(id);
  const driver: QuotaCheckinDriver = {
    id,
    provider: providerFamilyOf(id),
    region,
    capabilities: providerCapabilities(id),
    getBizDate: (nowMs: number = NOW) =>
      bizDateIn(region === 'global' ? 'UTC' : 'Asia/Shanghai', nowMs),
    async fetchQuota(cred, _fetch, nowMs = NOW) {
      state.quotaCalls.push({ providerId: id, nowMs });
      return state.quotaImpl(cred, nowMs);
    },
    async checkin(cred, _fetch, nowMs = NOW) {
      state.checkinCalls.push({ providerId: id, nowMs });
      return state.checkinImpl(cred, nowMs);
    },
  };
  const adapter: CredentialAdapter = {
    providerId: id,
    region,
    async getAccessCredential() {
      return state.cred;
    },
    getCredentialMtimeMs() {
      return state.mtime;
    },
  };
  registry.registerDriver(driver).registerCredentialAdapter(adapter);
}

interface SchedulerHarness {
  scheduler: ProviderCheckinScheduler;
  clock: { now: number };
  sleeps: number[];
}

function makeScheduler(
  registry: ProviderRegistry,
  hubDir: string,
  extras: {
    providerIds?: ProviderId[];
    random?: () => number;
    onSettled?: ProviderCheckinSchedulerOptions['onSettled'];
  } = {},
): SchedulerHarness {
  const clock = { now: NOW };
  const sleeps: number[] = [];
  const scheduler = new ProviderCheckinScheduler({
    hubDir,
    registry,
    providerIds: extras.providerIds ?? ['trae-cn'],
    now: () => clock.now,
    random: extras.random ?? (() => 0.5),
    sleepFn: async (ms) => {
      sleeps.push(ms);
    },
    ...(extras.onSettled ? { onSettled: extras.onSettled } : {}),
  });
  return { scheduler, clock, sleeps };
}

function recordOf(scheduler: ProviderCheckinScheduler, id: ProviderId) {
  const rec = scheduler.getRecords().find((r) => r.providerId === id);
  if (!rec) throw new Error(`missing record for ${id}`);
  return rec;
}

describe('ProviderCheckinScheduler', () => {
  it('manual trigger checks in, refreshes quota, persists sanitized state, and notifies onSettled', async () => {
    const hubDir = makeHubDir();
    const registry = new ProviderRegistry();
    const state = makeFakeState('trae-cn');
    registerFake(registry, 'trae-cn', state);
    const onSettled = vi.fn();
    const { scheduler } = makeScheduler(registry, hubDir, { onSettled });

    const result = await scheduler.trigger('trae-cn');
    expect(result).toMatchObject({
      ok: true,
      outcome: 'checked_in_now',
      dailyCredit: 5,
      quota: { remaining: 80, total: 100, used: 20 },
    });
    expect(state.checkinCalls).toHaveLength(1);
    expect(state.quotaCalls).toHaveLength(1);
    expect(onSettled).toHaveBeenCalledWith(
      'trae-cn',
      expect.objectContaining({ ok: true }),
      expect.objectContaining({ providerId: 'trae-cn', status: 'signed' }),
    );
    expect(recordOf(scheduler, 'trae-cn')).toMatchObject({
      providerId: 'trae-cn',
      accountKey: 'trae:cn:default',
      status: 'signed',
      lastBizDate: '2026-12-18',
      retryCountToday: 0,
      lastErrorCode: null,
      quota: { remaining: 80, total: 100, used: 20 },
    });

    const stateFile = path.join(hubDir, 'provider-checkin-state.json');
    const raw = fs.readFileSync(stateFile, 'utf8');
    expect(raw).not.toContain('tok-secret-1');
    expect(raw).not.toContain('uid-secret-1');
    expect(raw).not.toContain('meta-secret');
    const persisted = JSON.parse(raw) as Array<Record<string, unknown>>;
    expect(persisted).toHaveLength(1);
    expect(Object.keys(persisted[0]!).sort()).toEqual([
      'accountKey',
      'authMtimeMs',
      'lastAttemptAt',
      'lastBizDate',
      'lastErrorCode',
      'nextRetryAt',
      'providerId',
      'quota',
      'retryCountToday',
      'status',
    ]);
  });

  it('maps missing credentials to auth_required and re-arms only when credential mtime changes', async () => {
    const hubDir = makeHubDir();
    const registry = new ProviderRegistry();
    const state = makeFakeState('qoder-cn', { cred: null, mtime: null });
    registerFake(registry, 'qoder-cn', state);
    const { scheduler, clock } = makeScheduler(registry, hubDir, { providerIds: ['qoder-cn'] });

    const first = await scheduler.trigger('qoder-cn');
    expect(first).toMatchObject({ ok: false, outcome: 'auth_required', code: 'no_credential' });
    expect(state.checkinCalls).toHaveLength(0);
    expect(recordOf(scheduler, 'qoder-cn')).toMatchObject({
      status: 'auth_required',
      authMtimeMs: null,
      lastErrorCode: 'no_credential',
    });

    clock.now += 60_000;
    await scheduler.tick();
    expect(state.checkinCalls).toHaveLength(0);

    state.mtime = 2000;
    state.cred = credFor('qoder-cn');
    await scheduler.tick();
    expect(state.checkinCalls).toHaveLength(1);
    expect(recordOf(scheduler, 'qoder-cn').status).toBe('signed');
  });

  it('re-arms auth_required from driver failure after file mtime changes', async () => {
    const hubDir = makeHubDir();
    const registry = new ProviderRegistry();
    const state = makeFakeState('trae-cn', {
      mtime: 5000,
      checkinImpl: async () => ({
        ok: false,
        outcome: 'auth_required',
        providerId: 'trae-cn',
        region: 'cn',
        code: 'auth_required',
      }),
    });
    registerFake(registry, 'trae-cn', state);
    const { scheduler, clock } = makeScheduler(registry, hubDir);

    await scheduler.trigger('trae-cn');
    expect(recordOf(scheduler, 'trae-cn')).toMatchObject({
      status: 'auth_required',
      authMtimeMs: 5000,
    });
    expect(state.quotaCalls).toHaveLength(0);
    clock.now += 60_000;
    await scheduler.tick();
    expect(state.checkinCalls).toHaveLength(1);

    state.mtime = 6000;
    state.checkinImpl = async () => ({
      ok: true,
      outcome: 'checked_in_now',
      providerId: 'trae-cn',
      region: 'cn',
    });
    await scheduler.tick();
    expect(state.checkinCalls).toHaveLength(2);
    expect(recordOf(scheduler, 'trae-cn').status).toBe('signed');
  });

  it('runs due providers serially with a 2-5s random gap', async () => {
    const hubDir = makeHubDir();
    const registry = new ProviderRegistry();
    const order: ProviderId[] = [];
    for (const id of ['trae-cn', 'qoder-cn'] as ProviderId[]) {
      const state = makeFakeState(id, {
        checkinImpl: async () => {
          order.push(id);
          return { ok: true, outcome: 'checked_in_now', providerId: id, region: 'cn' };
        },
      });
      registerFake(registry, id, state);
    }
    const { scheduler, sleeps } = makeScheduler(registry, hubDir, {
      providerIds: ['trae-cn', 'qoder-cn'],
      random: () => 0.5,
    });
    await scheduler.tick();
    expect(order).toEqual(['trae-cn', 'qoder-cn']);
    expect(sleeps).toEqual([3500]);
  });

  it('shares one in-flight promise per provider (single-flight)', async () => {
    const hubDir = makeHubDir();
    const registry = new ProviderRegistry();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const state = makeFakeState('trae-cn', {
      checkinImpl: async () => {
        await gate;
        return { ok: true, outcome: 'checked_in_now', providerId: 'trae-cn', region: 'cn' };
      },
    });
    registerFake(registry, 'trae-cn', state);
    const { scheduler } = makeScheduler(registry, hubDir);

    const p1 = scheduler.trigger('trae-cn');
    const p2 = scheduler.trigger('trae-cn');
    expect(p1).toBe(p2);
    expect(scheduler.isRunning('trae-cn')).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(state.checkinCalls).toHaveLength(1);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toMatchObject({ ok: true });
    expect(r2).toBe(r1);
    expect(state.checkinCalls).toHaveLength(1);
    expect(scheduler.isRunning('trae-cn')).toBe(false);
  });

  it('backs off retryable failures 5m -> 15m -> 45m, caps automatic retries, and bypasses on manual trigger', async () => {
    const hubDir = makeHubDir();
    const registry = new ProviderRegistry();
    const state = makeFakeState('trae-cn', {
      checkinImpl: async () => ({
        ok: false,
        outcome: 'retryable',
        providerId: 'trae-cn',
        region: 'cn',
        code: 'http_500',
      }),
    });
    registerFake(registry, 'trae-cn', state);
    const { scheduler, clock } = makeScheduler(registry, hubDir);

    await scheduler.tick();
    expect(state.checkinCalls).toHaveLength(1);
    expect(recordOf(scheduler, 'trae-cn')).toMatchObject({
      status: 'retry_waiting',
      retryCountToday: 1,
      nextRetryAt: NOW + 5 * 60_000,
      lastErrorCode: 'http_500',
    });

    clock.now += 5 * 60_000 - 1;
    await scheduler.tick();
    expect(state.checkinCalls).toHaveLength(1);

    clock.now += 1;
    await scheduler.tick();
    expect(state.checkinCalls).toHaveLength(2);
    expect(recordOf(scheduler, 'trae-cn')).toMatchObject({
      retryCountToday: 2,
      nextRetryAt: clock.now + 15 * 60_000,
    });

    clock.now = recordOf(scheduler, 'trae-cn').nextRetryAt!;
    await scheduler.tick();
    expect(state.checkinCalls).toHaveLength(3);
    expect(recordOf(scheduler, 'trae-cn')).toMatchObject({
      retryCountToday: 3,
      nextRetryAt: clock.now + 45 * 60_000,
    });

    clock.now = recordOf(scheduler, 'trae-cn').nextRetryAt!;
    await scheduler.tick();
    expect(state.checkinCalls).toHaveLength(4);
    expect(recordOf(scheduler, 'trae-cn')).toMatchObject({
      retryCountToday: 4,
      nextRetryAt: null,
      status: 'retry_waiting',
    });

    clock.now += 60 * 60_000;
    await scheduler.tick();
    expect(state.checkinCalls).toHaveLength(4);

    const manual = await scheduler.trigger('trae-cn');
    expect(manual.outcome).toBe('retryable');
    expect(state.checkinCalls).toHaveLength(5);
    expect(recordOf(scheduler, 'trae-cn')).toMatchObject({
      retryCountToday: 5,
      nextRetryAt: clock.now + 2 * 3600_000,
    });
  });

  it('stops fatal/unsupported providers for the day and resets on the next business day', async () => {
    const hubDir = makeHubDir();
    const registry = new ProviderRegistry();
    let mode: 'fatal' | 'ok' = 'fatal';
    const state = makeFakeState('trae-cn', {
      checkinImpl: async () =>
        mode === 'fatal'
          ? {
              ok: false,
              outcome: 'fatal',
              providerId: 'trae-cn',
              region: 'cn',
              code: 'blocked_same_person',
            }
          : { ok: true, outcome: 'checked_in_now', providerId: 'trae-cn', region: 'cn' },
    });
    registerFake(registry, 'trae-cn', state);
    const { scheduler, clock } = makeScheduler(registry, hubDir);

    await scheduler.tick();
    expect(state.checkinCalls).toHaveLength(1);
    expect(recordOf(scheduler, 'trae-cn')).toMatchObject({
      status: 'fatal',
      lastErrorCode: 'blocked_same_person',
      lastBizDate: '2026-12-18',
    });
    clock.now += 60 * 60_000;
    await scheduler.tick();
    expect(state.checkinCalls).toHaveLength(1);

    mode = 'ok';
    clock.now += 24 * 3600_000;
    await scheduler.tick();
    expect(state.checkinCalls).toHaveLength(2);
    expect(recordOf(scheduler, 'trae-cn')).toMatchObject({
      status: 'signed',
      lastBizDate: '2026-12-19',
      retryCountToday: 0,
      lastErrorCode: null,
    });
  });

  it('ignores quota failures during checkin and supports refreshQuota success/failure', async () => {
    const hubDir = makeHubDir();
    const registry = new ProviderRegistry();
    let quotaFail = true;
    let quotaValue = 80;
    const state = makeFakeState('trae-cn', {
      quotaImpl: async (_c, nowMs) => {
        if (quotaFail) throw Object.assign(new Error('quota down'), { code: 'http_503' });
        return { remaining: quotaValue, total: 100, used: 100 - quotaValue, updatedAt: nowMs };
      },
    });
    registerFake(registry, 'trae-cn', state);
    const { scheduler } = makeScheduler(registry, hubDir);

    const res = await scheduler.trigger('trae-cn');
    expect(res).toMatchObject({ ok: true, outcome: 'checked_in_now' });
    expect(res.quota).toBeUndefined();
    expect(recordOf(scheduler, 'trae-cn').quota).toBeNull();

    const failed = await scheduler.refreshQuota('trae-cn');
    expect(failed).toEqual({ ok: false, providerId: 'trae-cn', code: 'http_503' });

    quotaFail = false;
    quotaValue = 65;
    const refreshed = await scheduler.refreshQuota('trae-cn');
    expect(refreshed).toMatchObject({
      ok: true,
      providerId: 'trae-cn',
      quota: { remaining: 65, total: 100, used: 35 },
    });
    expect(recordOf(scheduler, 'trae-cn').quota).toMatchObject({ remaining: 65, total: 100 });
  });

  it('rejects invalid/unmanaged providers and reports unsupported drivers', async () => {
    const hubDir = makeHubDir();
    const registry = new ProviderRegistry();
    const { scheduler } = makeScheduler(registry, hubDir);

    expect(await scheduler.trigger('bogus')).toMatchObject({
      ok: false,
      outcome: 'fatal',
      code: 'invalid_provider',
    });
    expect(await scheduler.trigger('workbuddy-cn')).toMatchObject({
      ok: false,
      outcome: 'fatal',
      code: 'invalid_provider',
    });
    expect(await scheduler.trigger('trae-cn')).toMatchObject({
      ok: false,
      outcome: 'fatal',
      code: 'unsupported_provider',
    });
    expect(await scheduler.refreshQuota('bogus')).toMatchObject({ ok: false, providerId: null, code: 'invalid_provider' });
    expect(await scheduler.refreshQuota('trae-cn')).toMatchObject({
      ok: false,
      providerId: 'trae-cn',
      code: 'unsupported_provider',
    });
    expect(scheduler.getRecords()).toHaveLength(1);
  });

  it('sanitizes persisted state on load and drops unknown fields/providers', async () => {
    const hubDir = makeHubDir();
    const stateFile = path.join(hubDir, 'provider-checkin-state.json');
    fs.writeFileSync(
      stateFile,
      JSON.stringify([
        {
          providerId: 'trae-cn',
          accountKey: 'evil:key',
          lastBizDate: '2026-12-18',
          status: 'signed',
          lastAttemptAt: 123,
          nextRetryAt: null,
          retryCountToday: 2,
          lastErrorCode: 'ok',
          authMtimeMs: 555,
          quota: { remaining: 10, total: 20, used: 10, planName: 'Pro\nX', updatedAt: 999, raw: 'drop' },
          token: 'secret-token',
          uid: 'secret-uid',
          accessToken: 'secret-access',
        },
        { providerId: 'unknown-x', status: 'signed' },
        {
          providerId: 'qoder-cn',
          status: 'hacked-status',
          lastBizDate: 'not-a-date',
          quota: { remaining: -5, total: 'bad' },
          extra: 'secret-extra',
        },
      ]),
      'utf8',
    );
    const registry = new ProviderRegistry();
    registerFake(registry, 'trae-cn', makeFakeState('trae-cn'));
    registerFake(registry, 'qoder-cn', makeFakeState('qoder-cn'));
    const { scheduler } = makeScheduler(registry, hubDir, { providerIds: ['trae-cn', 'qoder-cn'] });

    expect(scheduler.getRecords().map((r) => r.providerId)).toEqual(['trae-cn', 'qoder-cn']);
    const trae = recordOf(scheduler, 'trae-cn');
    expect(trae.accountKey).toBe('trae:cn:default');
    expect(trae.quota).toEqual({ remaining: 10, total: 20, used: 10, planName: 'Pro X', updatedAt: 999 });
    expect('token' in (trae as unknown as Record<string, unknown>)).toBe(false);
    const qoder = recordOf(scheduler, 'qoder-cn');
    expect(qoder).toMatchObject({
      accountKey: 'qoder:cn:default',
      status: 'idle',
      lastBizDate: null,
      quota: null,
    });

    await scheduler.trigger('trae-cn');
    const raw = fs.readFileSync(stateFile, 'utf8');
    expect(raw).not.toContain('secret-token');
    expect(raw).not.toContain('secret-uid');
    expect(raw).not.toContain('secret-access');
    expect(raw).not.toContain('secret-extra');
    expect(raw).not.toContain('unknown-x');
    expect(raw).not.toContain('evil:key');
  });
});

describe('WorkBuddy provider adapter + driver', () => {
  function writeAuth(hubDir: string, sourceId: 'workbuddy-cn' | 'workbuddy-intl', token: string): void {
    const authPath = getWorkbuddyProfileAuthPath(getWorkbuddyProfileDir(hubDir, sourceId));
    fs.mkdirSync(path.dirname(authPath), { recursive: true });
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        auth: {
          accessToken: token,
          domain: sourceId === 'workbuddy-intl' ? 'workbuddy.ai' : 'codebuddy.cn',
          expiresAt: NOW + 24 * 3600_000,
        },
        account: { uid: 'uid-wb', sso: { enterpriseId: 'ent-wb' } },
      }),
      'utf8',
    );
  }

  it('reads isolated profiles and fails closed across regions', async () => {
    const hubDir = makeHubDir();
    writeAuth(hubDir, 'workbuddy-cn', 'tok-wb-cn');
    writeAuth(hubDir, 'workbuddy-intl', 'tok-wb-intl');
    const cnAdapter = createWorkbuddyCredentialAdapter('cn', { hubDir });
    const intlAdapter = createWorkbuddyCredentialAdapter('global', { hubDir });
    expect(await cnAdapter.getAccessCredential()).toMatchObject({
      providerId: 'workbuddy-cn',
      region: 'cn',
      uid: 'uid-wb',
      accessToken: 'tok-wb-cn',
      meta: { domain: 'codebuddy.cn', enterpriseId: 'ent-wb' },
    });
    expect(await intlAdapter.getAccessCredential()).toMatchObject({
      providerId: 'workbuddy-intl',
      region: 'global',
      accessToken: 'tok-wb-intl',
      meta: { domain: 'workbuddy.ai', enterpriseId: 'ent-wb' },
    });
    expect(cnAdapter.getCredentialMtimeMs()).toBeGreaterThan(0);
    expect(intlAdapter.getCredentialMtimeMs()).toBeGreaterThan(0);

    const emptyDir = makeHubDir();
    const emptyAdapter = createWorkbuddyCredentialAdapter('cn', { hubDir: emptyDir });
    expect(await emptyAdapter.getAccessCredential()).toBeNull();
    expect(emptyAdapter.getCredentialMtimeMs()).toBeNull();
  });

  it('checks in through region endpoints and maps outcomes', async () => {
    const calls: Array<{ url: string; init: Parameters<ProviderFetch>[1] }> = [];
    let todayCheckedIn = false;
    const fetchFn: ProviderFetch = async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/checkin-activity-status')) {
        return {
          status: 200,
          text: async () =>
            JSON.stringify({ code: 0, data: { today_checked_in: todayCheckedIn } }),
        };
      }
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            code: 0,
            data: { daily_credit: 100, today_credit: 100, total_credits: 175, streak_days: 3 },
          }),
      };
    };
    const cnCred = {
      providerId: 'workbuddy-cn' as const,
      region: 'cn' as const,
      uid: 'uid-wb',
      accessToken: 'tok-wb-cn',
      meta: { domain: 'codebuddy.cn', enterpriseId: 'ent-wb' },
    };
    const cnRes = await createWorkbuddyDriver('cn').checkin(cnCred, fetchFn, NOW);
    expect(cnRes).toMatchObject({
      ok: true,
      outcome: 'checked_in_now',
      providerId: 'workbuddy-cn',
      region: 'cn',
      dailyCredit: 100,
      todayCredit: 100,
      totalCredits: 175,
    });
    expect(calls[0]!.url).toBe('https://www.codebuddy.cn/v2/billing/meter/checkin-activity-status');
    expect(calls[1]!.url).toBe('https://www.codebuddy.cn/v2/billing/meter/daily-checkin');
    expect(calls[0]!.init.headers.Authorization).toBe('Bearer tok-wb-cn');
    expect(calls[0]!.init.headers['X-User-Id']).toBe('uid-wb');
    expect(calls[0]!.init.headers['X-Enterprise-Id']).toBe('ent-wb');
    expect(calls[0]!.init.headers['X-Domain']).toBe('codebuddy.cn');

    calls.length = 0;
    todayCheckedIn = true;
    const intlCred = {
      providerId: 'workbuddy-intl' as const,
      region: 'global' as const,
      uid: 'uid-wb',
      accessToken: 'tok-wb-intl',
    };
    const intlRes = await createWorkbuddyDriver('global').checkin(intlCred, fetchFn, NOW);
    expect(intlRes).toMatchObject({ ok: true, outcome: 'already_checked_in' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://www.workbuddy.ai/v2/billing/meter/checkin-activity-status');

    const mismatch = await createWorkbuddyDriver('cn').checkin(intlCred, fetchFn, NOW);
    expect(mismatch).toMatchObject({
      ok: false,
      outcome: 'fatal',
      code: 'credential_region_mismatch',
    });
  });

  it('exposes capabilities, regional business dates, and delegated quota error', async () => {
    const cn = createWorkbuddyDriver('cn');
    const intl = createWorkbuddyDriver('global');
    expect(cn.id).toBe('workbuddy-cn');
    expect(intl.id).toBe('workbuddy-intl');
    expect(cn.capabilities).toMatchObject({ routable: true, engineKind: 'cli', supportsCheckin: true });
    const instant = Date.parse('2026-12-18T17:00:00Z');
    expect(cn.getBizDate(instant)).toBe('2026-12-19');
    expect(intl.getBizDate(instant)).toBe('2026-12-18');
    await expect(
      cn.fetchQuota(
        {
          providerId: 'workbuddy-cn',
          region: 'cn',
          uid: 'uid-wb',
          accessToken: 'tok',
        },
        async () => ({ status: 200, text: async () => '{}' }),
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'workbuddy_quota_managed_by_hub' });
  });
});
