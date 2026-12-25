import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildCheckinHeaders,
  checkinWorkbuddySource,
  performWorkbuddyCheckin,
  readWorkbuddyCheckinCredential,
  type CheckinFetch,
} from '../hub/workbuddyCheckin';
import { getWorkbuddyProfileAuthPath, getWorkbuddyProfileDir } from '../hub/workbuddyProfiles';

const cred = { accessToken: 'tok', uid: 'u1', domain: 'www.codebuddy.cn' };
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function mockFetch(
  routes: Record<string, { status?: number; body: unknown | (() => unknown) }>,
): { fn: CheckinFetch; calls: string[] } {
  const calls: string[] = [];
  const fn: CheckinFetch = async (url, init) => {
    const key = url.split('/v2/billing/meter/')[1];
    calls.push(`${url}|${init.method}|${init.headers.Authorization}`);
    const r = routes[key] ?? { status: 404, body: {} };
    const body = typeof r.body === 'function' ? (r.body as () => unknown)() : r.body;
    return { status: r.status ?? 200, text: async () => JSON.stringify(body) };
  };
  return { fn, calls };
}

describe('workbuddy check-in', () => {
  it('submits daily-checkin when status says not checked in (CN base, Bearer + headers)', async () => {
    const state = { today_checked_in: false };
    const { fn, calls } = mockFetch({
      'checkin-activity-status': {
        body: () => ({ code: 0, data: { today_checked_in: state.today_checked_in, daily_credit: 5 } }),
      },
      'daily-checkin': {
        body: () => {
          state.today_checked_in = true;
          return { code: 0, data: {} };
        },
      },
    });
    const r = await performWorkbuddyCheckin('cn', cred, fn);
    expect(r).toMatchObject({ ok: true, outcome: 'checked_in_now', dailyCredit: 5 });
    expect(calls[0]).toContain('https://www.codebuddy.cn/v2/billing/meter/checkin-activity-status|POST|Bearer tok');
    expect(calls[1]).toContain('/daily-checkin');
    expect(calls[2]).toContain('/checkin-activity-status');
  });

  it('treats server-reported already-checked-in as success without posting', async () => {
    const { fn, calls } = mockFetch({
      'checkin-activity-status': { body: { code: 200, data: { today_checked_in: true } } },
    });
    const r = await performWorkbuddyCheckin('cn', cred, fn);
    expect(r).toMatchObject({ ok: true, outcome: 'already_checked_in' });
    expect(calls).toHaveLength(1);
  });

  it('treats a duplicate-sign business message as success', async () => {
    const { fn } = mockFetch({
      'checkin-activity-status': { body: { code: 0, data: { today_checked_in: false } } },
      'daily-checkin': { body: { code: 1001, message: '今日已签到' } },
    });
    expect(await performWorkbuddyCheckin('cn', cred, fn)).toMatchObject({ ok: true, outcome: 'already_checked_in' });
  });

  it('classifies 401 as auth_required, 404 as unsupported, 5xx as retryable', async () => {
    expect(
      await performWorkbuddyCheckin('cn', cred, mockFetch({ 'checkin-activity-status': { status: 401, body: {} } }).fn),
    ).toMatchObject({ ok: false, outcome: 'auth_required' });
    expect(await performWorkbuddyCheckin('intl', cred, mockFetch({}).fn)).toMatchObject({
      ok: false,
      outcome: 'unsupported',
    });
    expect(
      await performWorkbuddyCheckin(
        'cn',
        cred,
        mockFetch({
          'checkin-activity-status': { body: { code: 0, data: {} } },
          'daily-checkin': { status: 503, body: {} },
        }).fn,
      ),
    ).toMatchObject({ ok: false, outcome: 'retryable' });
  });

  it('uses the INTL base for the intl region and never mixes regions', async () => {
    const { fn, calls } = mockFetch({
      'checkin-activity-status': { body: { code: 0, data: { today_checked_in: true } } },
    });
    await performWorkbuddyCheckin('intl', cred, fn);
    expect(calls[0]).toContain('https://www.workbuddy.ai/v2/billing/meter/');
  });

  it('fails fast with auth_required when no credential or token expired', async () => {
    expect(await performWorkbuddyCheckin('cn', null)).toMatchObject({ outcome: 'auth_required' });
    expect(await performWorkbuddyCheckin('cn', { ...cred, expiresAt: 1 }, mockFetch({}).fn)).toMatchObject({
      outcome: 'auth_required',
    });
  });

  it('reads credentials read-only from the isolated profile and builds headers', async () => {
    const hub = fs.mkdtempSync(path.join(os.tmpdir(), 'wbck-'));
    dirs.push(hub);
    const profile = getWorkbuddyProfileDir(hub, 'workbuddy-intl');
    const file = getWorkbuddyProfileAuthPath(profile);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        account: { uid: 'uid-1', sso: { enterpriseId: 'ent-1' } },
        auth: { accessToken: 'abc', domain: 'www.workbuddy.ai', expiresAt: Date.now() + 3600_000 },
      }),
    );
    const c = readWorkbuddyCheckinCredential(profile)!;
    expect(c).toMatchObject({ accessToken: 'abc', uid: 'uid-1', enterpriseId: 'ent-1', domain: 'www.workbuddy.ai' });
    const h = buildCheckinHeaders(c);
    expect(h).toMatchObject({ 'X-User-Id': 'uid-1', 'X-Enterprise-Id': 'ent-1', 'X-Tenant-Id': 'ent-1', 'X-Domain': 'www.workbuddy.ai' });
    const { fn, calls } = mockFetch({ 'checkin-activity-status': { body: { code: 0, data: { today_checked_in: true } } } });
    expect(await checkinWorkbuddySource(hub, 'workbuddy-intl', fn)).toMatchObject({ ok: true, region: 'intl' });
    expect(calls[0]).toContain('workbuddy.ai');
    expect(await checkinWorkbuddySource(hub, 'workbuddy-cn', fn)).toMatchObject({ outcome: 'auth_required', region: 'cn' });
  });
});
