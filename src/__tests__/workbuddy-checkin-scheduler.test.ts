import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CheckinFetch } from '../hub/workbuddyCheckin';
import { bizDateIn, WorkbuddyCheckinScheduler } from '../hub/workbuddyCheckinScheduler';
import {
  getWorkbuddyProfileAuthPath,
  getWorkbuddyProfileDir,
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
  type WorkbuddySourceId,
} from '../hub/workbuddyProfiles';

const NOW = Date.parse('2026-12-18T04:00:00Z');
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeHubDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-checkin-sched-'));
  dirs.push(dir);
  return dir;
}

function writeAuth(
  hubDir: string,
  sourceId: WorkbuddySourceId,
  opts: { token?: string; expiresAt?: number } = {},
): string {
  const authPath = getWorkbuddyProfileAuthPath(getWorkbuddyProfileDir(hubDir, sourceId));
  fs.mkdirSync(path.dirname(authPath), { recursive: true });
  fs.writeFileSync(
    authPath,
    JSON.stringify({
      auth: {
        accessToken: opts.token ?? 'secret-token-never-persist',
        domain: sourceId === WORKBUDDY_SOURCE_INTL ? 'www.workbuddy.ai' : 'www.codebuddy.cn',
        expiresAt: opts.expiresAt ?? NOW + 24 * 3600_000,
      },
      account: { uid: 'uid-test' },
    }),
  );
  return authPath;
}

interface MockRoute {
  status?: number;
  body: unknown;
}

function makeFetch(
  handler: (url: string, index: number) => MockRoute,
): { fn: CheckinFetch; calls: string[] } {
  const calls: string[] = [];
  const fn: CheckinFetch = async (url) => {
    const idx = calls.length;
    calls.push(url);
    const route = handler(url, idx);
    return {
      status: route.status ?? 200,
      text: async () => JSON.stringify(route.body),
    };
  };
  return { fn, calls };
}

describe('WorkbuddyCheckinScheduler', () => {
  it('manual trigger checks in and persists sanitized state without tokens', async () => {
    const hubDir = makeHubDir();
    writeAuth(hubDir, WORKBUDDY_SOURCE_CN);
    const { fn, calls } = makeFetch((url) =>
      url.endsWith('/daily-checkin')
        ? { body: { code: 0, data: {} } }
        : { body: { code: 0, data: { today_checked_in: false, daily_credit: 100 } } },
    );
    const onSettled = vi.fn();
    const s = new WorkbuddyCheckinScheduler({
      hubDir,
      sourceIds: [WORKBUDDY_SOURCE_CN],
      fetchFn: fn,
      now: () => NOW,
      random: () => 0.5,
      sleepFn: async () => {},
      onSettled,
    });
    const res = await s.trigger(WORKBUDDY_SOURCE_CN);
    expect(res).toMatchObject({ ok: true, outcome: 'checked_in_now', dailyCredit: 100 });
    expect(calls).toHaveLength(2);
    expect(onSettled).toHaveBeenCalledWith(WORKBUDDY_SOURCE_CN, expect.objectContaining({ ok: true }));
    expect(s.getRecords()).toHaveLength(1);
    expect(s.getRecords()[0]).toMatchObject({
      sourceId: WORKBUDDY_SOURCE_CN,
      status: 'signed',
      lastBizDate: '2026-12-18',
      retryCountToday: 0,
      lastErrorCode: null,
    });
    const raw = fs.readFileSync(path.join(hubDir, 'checkin-state.json'), 'utf8');
    expect(raw).not.toContain('secret-token-never-persist');
    expect(raw).not.toContain('Bearer');
    expect(raw).toContain(WORKBUDDY_SOURCE_CN);
  });

  it('deduplicates concurrent triggers into one in-flight promise and one request', async () => {
    const hubDir = makeHubDir();
    writeAuth(hubDir, WORKBUDDY_SOURCE_CN);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let fetchCount = 0;
    const fn: CheckinFetch = async (url) => {
      fetchCount += 1;
      await gate;
      return {
        status: 200,
        text: async () =>
          JSON.stringify(
            url.endsWith('/daily-checkin')
              ? { code: 0, data: {} }
              : { code: 0, data: { today_checked_in: false } },
          ),
      };
    };
    const s = new WorkbuddyCheckinScheduler({
      hubDir,
      sourceIds: [WORKBUDDY_SOURCE_CN],
      fetchFn: fn,
      now: () => NOW,
      random: () => 0.5,
      sleepFn: async () => {},
    });
    const p1 = s.trigger(WORKBUDDY_SOURCE_CN);
    const p2 = s.trigger(WORKBUDDY_SOURCE_CN);
    expect(p1).toBe(p2);
    expect(s.isRunning(WORKBUDDY_SOURCE_CN)).toBe(true);
    await Promise.resolve();
    expect(fetchCount).toBe(1);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(r2);
    expect(r1.outcome).toBe('checked_in_now');
    expect(fetchCount).toBe(2);
    expect(s.isRunning(WORKBUDDY_SOURCE_CN)).toBe(false);
  });

  it('tick runs both regions serially and skips already-signed sources on repeat tick', async () => {
    const hubDir = makeHubDir();
    writeAuth(hubDir, WORKBUDDY_SOURCE_CN);
    writeAuth(hubDir, WORKBUDDY_SOURCE_INTL);
    const { fn, calls } = makeFetch((url) => {
      if (url.includes('codebuddy.cn')) {
        return { body: { code: 0, data: { today_checked_in: true } } };
      }
      if (url.endsWith('/daily-checkin')) {
        return { body: { code: 0, data: {} } };
      }
      return { body: { code: 0, data: { today_checked_in: false } } };
    });
    const s = new WorkbuddyCheckinScheduler({
      hubDir,
      sourceIds: [WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL],
      fetchFn: fn,
      now: () => NOW,
      random: () => 0.5,
      sleepFn: async () => {},
    });
    await s.tick();
    const records = s.getRecords();
    expect(records.find((r) => r.sourceId === WORKBUDDY_SOURCE_CN)?.status).toBe('already_signed');
    expect(records.find((r) => r.sourceId === WORKBUDDY_SOURCE_INTL)?.status).toBe('signed');
    expect(calls[0]).toContain('https://www.codebuddy.cn/v2/billing/meter/');
    expect(calls.some((u) => u.includes('https://www.workbuddy.ai/v2/billing/meter/'))).toBe(true);
    expect(calls.filter((u) => u.includes('codebuddy.cn'))).toHaveLength(1);
    const before = calls.length;
    await s.tick();
    expect(calls.length).toBe(before);
  });

  it('retries retryable failures with backoff, caps at four auto attempts, and allows manual trigger', async () => {
    const hubDir = makeHubDir();
    writeAuth(hubDir, WORKBUDDY_SOURCE_CN);
    const { fn, calls } = makeFetch((url) =>
      url.endsWith('/daily-checkin')
        ? { status: 503, body: {} }
        : { body: { code: 0, data: { today_checked_in: false } } },
    );
    let now = NOW;
    const onSettled = vi.fn();
    const s = new WorkbuddyCheckinScheduler({
      hubDir,
      sourceIds: [WORKBUDDY_SOURCE_CN],
      fetchFn: fn,
      now: () => now,
      random: () => 0.5,
      sleepFn: async () => {},
      onSettled,
    });
    await s.tick();
    let rec = s.getRecords()[0]!;
    expect(rec).toMatchObject({
      status: 'retry_waiting',
      retryCountToday: 1,
      nextRetryAt: NOW + 5 * 60_000,
    });
    const callsAfterFirst = calls.length;
    expect(callsAfterFirst).toBe(2);
    expect(onSettled).toHaveBeenCalledTimes(1);
    await s.tick();
    expect(calls.length).toBe(callsAfterFirst);
    for (let attempt = 2; attempt <= 4; attempt += 1) {
      now = rec.nextRetryAt!;
      await s.tick();
      rec = s.getRecords()[0]!;
      expect(rec.retryCountToday).toBe(attempt);
      expect(rec.status).toBe('retry_waiting');
    }
    expect(rec.nextRetryAt).toBeNull();
    expect(calls).toHaveLength(8);
    now += 2 * 3600_000; // still same Shanghai business day (14:00 local)
    await s.tick();
    expect(calls).toHaveLength(8);
    await s.trigger(WORKBUDDY_SOURCE_CN);
    expect(calls.length).toBeGreaterThan(8);
    expect(onSettled).toHaveBeenCalledTimes(5);
  });

  it('pauses auth_required and re-arms only after the auth file changes', async () => {
    const hubDir = makeHubDir();
    const authPath = writeAuth(hubDir, WORKBUDDY_SOURCE_CN, { expiresAt: NOW - 1000 });
    const { fn, calls } = makeFetch(() => ({ body: { code: 0, data: { today_checked_in: true } } }));
    let now = NOW;
    const s = new WorkbuddyCheckinScheduler({
      hubDir,
      sourceIds: [WORKBUDDY_SOURCE_CN],
      fetchFn: fn,
      now: () => now,
      random: () => 0.5,
      sleepFn: async () => {},
    });
    await s.tick();
    expect(s.getRecords()[0]?.status).toBe('auth_required');
    expect(calls).toHaveLength(0);
    await s.tick();
    expect(calls).toHaveLength(0);
    writeAuth(hubDir, WORKBUDDY_SOURCE_CN, { token: 'fresh-token', expiresAt: NOW + 3600_000 });
    const bumped = Date.now() + 60_000;
    fs.utimesSync(authPath, new Date(bumped), new Date(bumped));
    now += 10_000;
    await s.tick();
    expect(s.getRecords()[0]?.status).toBe('already_signed');
    expect(calls.length).toBeGreaterThan(0);
  });

  it('stops auto retries for unsupported/fatal during the same day and resets next business day', async () => {
    const hubDir = makeHubDir();
    writeAuth(hubDir, WORKBUDDY_SOURCE_INTL, { expiresAt: Date.parse('2026-12-20T00:00:00Z') });
    let notFound = true;
    const { fn, calls } = makeFetch((url) => {
      if (notFound) return { status: 404, body: {} };
      return { body: { code: 0, data: { today_checked_in: true } } };
    });
    let now = NOW;
    const s = new WorkbuddyCheckinScheduler({
      hubDir,
      sourceIds: [WORKBUDDY_SOURCE_INTL],
      fetchFn: fn,
      now: () => now,
      random: () => 0.5,
      sleepFn: async () => {},
    });
    await s.tick();
    expect(s.getRecords()[0]?.status).toBe('unsupported');
    expect(calls).toHaveLength(3); // status + fallback status + daily-checkin
    await s.tick();
    expect(calls).toHaveLength(3);
    notFound = false;
    now = Date.parse('2026-12-19T00:10:00Z'); // next UTC day
    await s.tick();
    expect(s.getRecords()[0]?.status).toBe('already_signed');
    expect(calls.length).toBeGreaterThan(3);
  });

  it('uses region timezones for business-day boundaries', () => {
    const instant = Date.parse('2026-12-18T16:30:00Z');
    expect(bizDateIn('UTC', instant)).toBe('2026-12-18');
    expect(bizDateIn('Asia/Shanghai', instant)).toBe('2026-12-19');
  });

  it('schedules the first tick after 20s and clears the timer on stop', () => {
    const hubDir = makeHubDir();
    let handle: { unref: () => void; rec: { fn: () => unknown; ms: number; cleared: boolean } } | null = null;
    const setTimeoutFn = ((fn: () => unknown, ms: number) => {
      const h = {
        unref: vi.fn(),
        rec: { fn, ms, cleared: false },
      };
      handle = h;
      return h;
    }) as unknown as typeof setTimeout;
    const clearTimeoutFn = ((h: { rec?: { cleared: boolean } }) => {
      if (h?.rec) h.rec.cleared = true;
    }) as unknown as typeof clearTimeout;
    const s = new WorkbuddyCheckinScheduler({
      hubDir,
      sourceIds: [WORKBUDDY_SOURCE_CN],
      setTimeoutFn,
      clearTimeoutFn,
      random: () => 0.5,
      sleepFn: async () => {},
    });
    s.start();
    expect(handle).not.toBeNull();
    expect(handle!.rec.ms).toBe(20_000);
    expect(handle!.unref).toHaveBeenCalled();
    s.stop();
    expect(handle!.rec.cleared).toBe(true);
  });
});
