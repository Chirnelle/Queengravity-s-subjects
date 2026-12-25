import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  fetchWorkbuddyResourceSummary,
  fetchWorkbuddyResourceSummaryForSource,
  type CheckinFetch,
  type WorkbuddyCheckinCredential,
} from '../hub/workbuddyCheckin';
import {
  getWorkbuddyProfileAuthPath,
  getWorkbuddyProfileDir,
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
} from '../hub/workbuddyProfiles';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import { QuotaManager } from '../hub/quota/index';
import { OAuthCreditsQuota } from '../hub/quota/oauthCredits';
import { HubStateStore } from '../hub/stateStore';

const NOW = Date.parse('2026-12-23T12:00:00Z');
const cred: WorkbuddyCheckinCredential = {
  accessToken: 'tok-intl-secret',
  uid: 'uid-intl',
  domain: 'www.workbuddy.ai',
  enterpriseId: 'ent-intl',
};

const dirs: string[] = [];
const runtimes: HubRuntime[] = [];
afterEach(async () => {
  while (runtimes.length) {
    try {
      await runtimes.pop()!.stop();
    } catch {
      /* ignore stop errors */
    }
  }
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 5000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function tempHub(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'req049-'));
  dirs.push(dir);
  return dir;
}

function jsonFetch(body: unknown, status = 200): CheckinFetch {
  return async () => ({ status, text: async () => JSON.stringify(body) });
}

function writeProfileAuth(
  hub: string,
  sourceId: string,
  token: string,
  uid: string,
  expiresAt = NOW + 3600_000,
): void {
  const file = getWorkbuddyProfileAuthPath(getWorkbuddyProfileDir(hub, sourceId));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      account: { uid },
      auth: { accessToken: token, domain: 'www.workbuddy.ai', expiresAt },
    }),
  );
}

const INTL_PACKAGES = [
  { PackageCode: 'pkg-a', CycleTotalCapacity: '500', CycleRemainCapacity: '21.55', CycleUsedCapacity: '478.45', CapacityUnit: 'credits' },
  { PackageCode: 'pkg-b', CycleTotalCapacity: 300, CycleRemainCapacity: '30', CycleUsedCapacity: 270 },
  { PackageCode: 'pkg-c', CycleTotalCapacity: '200', CycleRemainCapacity: '10', CycleUsedCapacity: '190' },
];

const CN_PACKAGES = [
  { PackageCode: 'cn-base', CycleTotalCapacity: '1000', CycleRemainCapacity: '0', CycleUsedCapacity: '1000' },
  { PackageCode: 'cn-bonus', CycleTotalCapacity: '1600', CycleRemainCapacity: '0', CycleUsedCapacity: '1600' },
];

const INTL_MAPPED = INTL_PACKAGES.map((p) => ({
  packageCode: p.PackageCode,
  cycleTotalCapacity: Number(p.CycleTotalCapacity),
  cycleRemainCapacity: Number(p.CycleRemainCapacity),
  cycleUsedCapacity: Number(p.CycleUsedCapacity),
  capacityUnit: (p as { CapacityUnit?: string }).CapacityUnit,
}));

describe('REQ-049 WorkBuddy resource summary fetch', () => {
  it('posts to the non-/v2 endpoint with auth headers and parses numeric strings across 3 packages', async () => {
    const calls: Array<{ url: string; init: Parameters<CheckinFetch>[1] }> = [];
    const fn: CheckinFetch = async (url, init) => {
      calls.push({ url, init });
      return {
        status: 200,
        text: async () => JSON.stringify({ code: 0, data: { Packages: INTL_PACKAGES } }),
      };
    };
    const r = await fetchWorkbuddyResourceSummary('intl', cred, fn, NOW);
    expect(r).toMatchObject({ ok: true, outcome: 'ok', region: 'intl' });
    expect(r.remainingCredits).toBe(61.55);
    expect(r.totalCredits).toBe(1000);
    expect(r.usedCredits).toBe(938.45);
    expect(r.packages).toEqual([
      { packageCode: 'pkg-a', cycleTotalCapacity: 500, cycleRemainCapacity: 21.55, cycleUsedCapacity: 478.45, capacityUnit: 'credits' },
      { packageCode: 'pkg-b', cycleTotalCapacity: 300, cycleRemainCapacity: 30, cycleUsedCapacity: 270 },
      { packageCode: 'pkg-c', cycleTotalCapacity: 200, cycleRemainCapacity: 10, cycleUsedCapacity: 190 },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://www.workbuddy.ai/billing/meter/get-user-resource-summary');
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.body).toBe('{}');
    expect(calls[0].init.headers).toMatchObject({
      Authorization: 'Bearer tok-intl-secret',
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-User-Id': 'uid-intl',
      'X-Enterprise-Id': 'ent-intl',
      'X-Tenant-Id': 'ent-intl',
      'X-Domain': 'www.workbuddy.ai',
    });
    expect(calls[0].init.signal).toBeDefined();
  });

  it('accepts lowercase packages/fields, skips entries without a code, clamps negatives, and sums CN zeros', async () => {
    const fn = jsonFetch({
      code: 200,
      data: {
        packages: [
          { packageCode: 'cn-base', cycleTotalCapacity: '1000', cycleRemainCapacity: '-5', cycleUsedCapacity: '1000' },
          { Id: 'cn-bonus', cycleTotalCapacity: '1600', cycleRemainCapacity: 0, cycleUsedCapacity: '1600' },
          { cycleRemainCapacity: 99 },
        ],
      },
    });
    const r = await fetchWorkbuddyResourceSummary('cn', cred, fn, NOW);
    expect(r).toMatchObject({ ok: true, outcome: 'ok', region: 'cn', remainingCredits: 0, totalCredits: 2600, usedCredits: 2600 });
    expect(r.packages.map((p) => p.packageCode)).toEqual(['cn-base', 'cn-bonus']);
    expect(r.packages[0].cycleRemainCapacity).toBe(0);
  });

  it('classifies missing/expired credentials and HTTP/envelope auth errors as auth_required', async () => {
    let called = 0;
    const fn: CheckinFetch = async () => {
      called += 1;
      return { status: 200, text: async () => '{}' };
    };
    expect(await fetchWorkbuddyResourceSummary('cn', null, fn, NOW)).toMatchObject({
      ok: false, outcome: 'auth_required', region: 'cn', message: 'WorkBuddy login required.',
    });
    expect(await fetchWorkbuddyResourceSummary('cn', { ...cred, expiresAt: NOW }, fn, NOW)).toMatchObject({
      ok: false, outcome: 'auth_required',
    });
    expect(called).toBe(0);

    const http401 = await fetchWorkbuddyResourceSummary('intl', cred, jsonFetch({}, 401), NOW);
    expect(http401).toMatchObject({ ok: false, outcome: 'auth_required', region: 'intl' });
    expect(http401.message).not.toContain('tok-intl-secret');

    expect(
      await fetchWorkbuddyResourceSummary('intl', cred, jsonFetch({ code: 403, message: 'forbidden' }), NOW),
    ).toMatchObject({ ok: false, outcome: 'auth_required', code: 403 });
  });

  it('classifies 404/405 as unsupported, 429/5xx/throw as retryable, and invalid bodies as fatal', async () => {
    expect(await fetchWorkbuddyResourceSummary('intl', cred, jsonFetch({}, 404), NOW)).toMatchObject({
      ok: false, outcome: 'unsupported',
    });
    expect(await fetchWorkbuddyResourceSummary('intl', cred, jsonFetch({}, 405), NOW)).toMatchObject({
      ok: false, outcome: 'unsupported',
    });
    expect(await fetchWorkbuddyResourceSummary('intl', cred, jsonFetch({}, 429), NOW)).toMatchObject({
      ok: false, outcome: 'retryable',
    });
    expect(await fetchWorkbuddyResourceSummary('intl', cred, jsonFetch({}, 500), NOW)).toMatchObject({
      ok: false, outcome: 'retryable',
    });
    const throwing: CheckinFetch = async () => {
      throw new Error('Authorization: Bearer tok-intl-secret failed');
    };
    const netErr = await fetchWorkbuddyResourceSummary('intl', cred, throwing, NOW);
    expect(netErr).toMatchObject({ ok: false, outcome: 'retryable' });
    expect(netErr.message).not.toContain('tok-intl-secret');

    const nonJson: CheckinFetch = async () => ({ status: 200, text: async () => '<html>error</html>' });
    expect(await fetchWorkbuddyResourceSummary('intl', cred, nonJson, NOW)).toMatchObject({ ok: false, outcome: 'fatal' });
    expect(await fetchWorkbuddyResourceSummary('intl', cred, jsonFetch({ code: 1001, message: 'bad' }), NOW)).toMatchObject({
      ok: false, outcome: 'fatal', code: 1001,
    });
    expect(await fetchWorkbuddyResourceSummary('intl', cred, jsonFetch({ code: 0 }), NOW)).toMatchObject({
      ok: false, outcome: 'fatal',
    });
    expect(await fetchWorkbuddyResourceSummary('intl', cred, jsonFetch({ code: 0, success: false, data: {} }), NOW)).toMatchObject({
      ok: false, outcome: 'fatal',
    });
  });

  it('uses isolated workbuddy-intl and workbuddy-cn profiles for source lookup', async () => {
    const hub = tempHub();
    writeProfileAuth(hub, 'workbuddy-intl', 'tok-intl', 'uid-intl');
    writeProfileAuth(hub, 'workbuddy-cn', 'tok-cn', 'uid-cn');
    const calls: string[] = [];
    const fn: CheckinFetch = async (url, init) => {
      calls.push(`${url}|${init.headers.Authorization}`);
      return {
        status: 200,
        text: async () => JSON.stringify({ code: 0, data: { Packages: url.includes('workbuddy.ai') ? INTL_PACKAGES : CN_PACKAGES } }),
      };
    };
    const intl = await fetchWorkbuddyResourceSummaryForSource(hub, 'workbuddy-intl', fn, NOW);
    const cn = await fetchWorkbuddyResourceSummaryForSource(hub, 'workbuddy-cn', fn, NOW);
    expect(intl).toMatchObject({ ok: true, region: 'intl', remainingCredits: 61.55, totalCredits: 1000, usedCredits: 938.45 });
    expect(cn).toMatchObject({ ok: true, region: 'cn', remainingCredits: 0, totalCredits: 2600, usedCredits: 2600 });
    expect(calls).toEqual([
      'https://www.workbuddy.ai/billing/meter/get-user-resource-summary|Bearer tok-intl',
      'https://www.codebuddy.cn/billing/meter/get-user-resource-summary|Bearer tok-cn',
    ]);
    const emptyHub = tempHub();
    expect(await fetchWorkbuddyResourceSummaryForSource(emptyHub, 'workbuddy-unknown-source', fn, NOW)).toMatchObject({
      outcome: 'auth_required', region: 'cn',
    });
  });
});

describe('REQ-049 applyResourceSummary', () => {
  it('persists INTL packages and credits (61.55 remaining) without touching spend counters', () => {
    const hub = tempHub();
    const quota = new OAuthCreditsQuota(hub, () => NOW, undefined, { sourceId: 'workbuddy-intl' });
    quota.recordCliFrameCredits(3.5, { remainingCredits: 500, expiringSoon: [{ amount: 10, daysLeft: 1 }] });
    quota.markCreditSource('jsonl_ledger');
    const before = quota.getData();

    const data = quota.applyResourceSummary(
      {
        packages: INTL_MAPPED,
        remainingCredits: 61.55,
        totalCredits: 1000,
        usedCredits: 938.45,
      },
      NOW,
    );
    expect(data).toMatchObject({
      version: 1,
      source: 'oauth_api',
      remainingCredits: 61.55,
      reconciledAt: new Date(NOW).toISOString(),
      updatedAt: new Date(NOW).toISOString(),
      creditSource: 'jsonl_ledger',
      spentTodayCredits: before.spentTodayCredits,
      spentTodayOriginalCredits: before.spentTodayOriginalCredits,
      spentMonthCredits: before.spentMonthCredits,
      dayKey: before.dayKey,
      monthKey: before.monthKey,
      expiringSoon: before.expiringSoon,
    });

    const creditsFile = path.join(hub, 'workbuddy-intl-credits.json');
    const stateFile = path.join(hub, 'workbuddy-intl-state.json');
    expect(JSON.parse(fs.readFileSync(creditsFile, 'utf8'))).toMatchObject({
      source: 'oauth_api', remainingCredits: 61.55,
    });
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    expect(state.packages).toEqual([
      { id: 'pkg-a', label: 'credits', remaining: 21.55, total: 500, exhausted: false },
      { id: 'pkg-b', remaining: 30, total: 300, exhausted: false },
      { id: 'pkg-c', remaining: 10, total: 200, exhausted: false },
    ]);
    expect(quota.getQuadState(NOW).totalRemaining).toBe(61.55);
  });

  it('persists CN zero-remaining packages and reports totalRemaining 0', () => {
    const hub = tempHub();
    const quota = new OAuthCreditsQuota(hub, () => NOW, undefined, { sourceId: 'workbuddy-cn' });
    quota.recordCliFrameCredits(1.25);
    const before = quota.getData();
    const data = quota.applyResourceSummary({
      packages: [
        { packageCode: 'cn-base', cycleTotalCapacity: 1000, cycleRemainCapacity: 0, cycleUsedCapacity: 1000 },
        { packageCode: 'cn-bonus', cycleTotalCapacity: 1600, cycleRemainCapacity: 0, cycleUsedCapacity: 1600 },
      ],
    }, NOW);
    expect(data).toMatchObject({
      source: 'oauth_api',
      remainingCredits: 0,
      spentTodayCredits: before.spentTodayCredits,
      spentMonthCredits: before.spentMonthCredits,
      dayKey: before.dayKey,
      monthKey: before.monthKey,
    });
    const state = JSON.parse(fs.readFileSync(path.join(hub, 'workbuddy-cn-state.json'), 'utf8'));
    expect(state.packages).toEqual([
      { id: 'cn-base', remaining: 0, total: 1000, exhausted: true },
      { id: 'cn-bonus', remaining: 0, total: 1600, exhausted: true },
    ]);
    expect(quota.getQuadState(NOW).totalRemaining).toBe(0);
  });
});

describe('REQ-049 QuotaManager.refreshWorkbuddyResourceSummary', () => {
  it('applies INTL summary and leaves CN untouched, then refreshes CN without clobbering INTL', async () => {
    const dataDir = tempHub();
    const hubDir = path.join(dataDir, 'hub');
    writeProfileAuth(hubDir, 'workbuddy-intl', 'tok-intl', 'uid-intl');
    writeProfileAuth(hubDir, 'workbuddy-cn', 'tok-cn', 'uid-cn');
    const store = new HubStateStore({
      dataDir,
      watch: false,
      cliReady: true,
      env: {} as NodeJS.ProcessEnv,
    });
    const quota = new QuotaManager({ store, hubDir, now: () => NOW });
    const fn: CheckinFetch = async (url) => ({
      status: 200,
      text: async () =>
        JSON.stringify({
          code: 0,
          data: { Packages: url.includes('workbuddy.ai') ? INTL_PACKAGES : CN_PACKAGES },
        }),
    });

    const intl = await quota.refreshWorkbuddyResourceSummary(WORKBUDDY_SOURCE_INTL, fn, NOW);
    expect(intl.ok).toBe(true);
    expect(intl.data).toMatchObject({ source: 'oauth_api', remainingCredits: 61.55 });
    expect(intl.snapshot).toMatchObject({ providerId: 'workbuddy-intl', balance: 61.55 });
    expect(store.getWorkbuddySourceState('workbuddy-intl')).toMatchObject({
      officialCredits: 61.55,
      quotaSource: 'oauth',
      lastSyncAt: new Date(NOW).toISOString(),
    });
    expect(store.getState().quotas['workbuddy-intl']?.balance).toBe(61.55);
    expect(store.getWorkbuddySourceState('workbuddy-cn').officialCredits).toBeNull();
    expect(store.getWorkbuddySourceState('workbuddy-cn').quotaSource).toBe('unconfigured');
    expect(store.getState().quotas['workbuddy-cn']).toBeUndefined();
    expect(quota.getOAuthCredits('workbuddy-cn').getData().source).toBe('unconfigured');
    expect(quota.getOAuthCredits('workbuddy-cn').getData().remainingCredits).toBeUndefined();

    const cn = await quota.refreshWorkbuddyResourceSummary(WORKBUDDY_SOURCE_CN, fn, NOW);
    expect(cn.ok).toBe(true);
    expect(cn.data).toMatchObject({ source: 'oauth_api', remainingCredits: 0 });
    expect(cn.snapshot).toMatchObject({ providerId: 'workbuddy-cn', balance: 0, status: 'exhausted' });
    expect(store.getWorkbuddySourceState('workbuddy-cn')).toMatchObject({
      officialCredits: 0,
      quotaSource: 'oauth',
    });
    expect(store.getState().quotas['workbuddy-cn']?.balance).toBe(0);
    expect(store.getWorkbuddySourceState('workbuddy-intl').officialCredits).toBe(61.55);
    expect(store.getState().quotas['workbuddy-intl']?.balance).toBe(61.55);
  });
});

describe('REQ-049 runtime check-in settle resource summary refresh', () => {
  it('triggers a resource summary fetch after a successful check-in settle and updates state', async () => {
    const dataDir = tempHub();
    const hubDir = path.join(dataDir, 'hub');
    writeProfileAuth(hubDir, 'workbuddy-cn', 'tok-cn', 'uid-cn', Date.now() + 3600_000);
    let resourceCalls = 0;
    let remaining = 10;
    const fn: CheckinFetch = async (url) => {
      if (url.includes('get-user-resource-summary')) {
        resourceCalls += 1;
        return {
          status: 200,
          text: async () =>
            JSON.stringify({
              code: 0,
              data: {
                Packages: [
                  {
                    PackageCode: 'cn-base',
                    CycleTotalCapacity: '1000',
                    CycleRemainCapacity: String(remaining),
                    CycleUsedCapacity: String(1000 - remaining),
                  },
                ],
              },
            }),
        };
      }
      if (url.includes('/daily-checkin')) {
        return {
          status: 200,
          text: async () => JSON.stringify({ code: 0, data: { today_checked_in: true, daily_credit: 5 } }),
        };
      }
      return {
        status: 200,
        text: async () => JSON.stringify({ code: 0, data: { today_checked_in: false } }),
      };
    };

    const runtime = await createHubRuntime({
      dataDir,
      cliReady: true,
      watch: false,
      checkinFetch: fn,
      autoPricingRefresh: false,
    });
    runtimes.push(runtime);

    await waitFor(() => runtime.store.getWorkbuddySourceState('workbuddy-cn').officialCredits === 10);
    const callsAfterStartup = resourceCalls;
    expect(callsAfterStartup).toBeGreaterThanOrEqual(1);

    remaining = 42;
    const result = await runtime.checkinScheduler!.trigger(WORKBUDDY_SOURCE_CN);
    expect(result.ok).toBe(true);
    await waitFor(() => runtime.store.getWorkbuddySourceState('workbuddy-cn').officialCredits === 42);
    expect(resourceCalls).toBeGreaterThan(callsAfterStartup);
    expect(runtime.store.getWorkbuddySourceState('workbuddy-cn').quotaSource).toBe('oauth');
    expect(runtime.store.getState().quotas['workbuddy-cn']?.balance).toBe(42);
  });
});
