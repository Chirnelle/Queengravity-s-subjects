import { describe, expect, it } from 'vitest';
import { performWorkbuddyCheckin, type WorkbuddyCheckinCredential } from '../hub/workbuddyCheckin';

const cred: WorkbuddyCheckinCredential = {
  accessToken: 'dummy-token',
  uid: 'u-1',
  expiresAt: Date.now() + 3600_000,
};

describe('REQ-034: WorkBuddy check-in truth verification (never falsely report checked in)', () => {
  it('rejects HTTP 200 HTML / non-JSON responses instead of treating them as code=0 success', async () => {
    const htmlFetch = async () => ({
      status: 200,
      text: async () => '<html><body>Please sign in</body></html>',
    });
    const res = await performWorkbuddyCheckin('cn', cred, htmlFetch);
    expect(res.ok).toBe(false);
    expect(res.outcome).not.toBe('checked_in_now');
    expect(res.outcome).not.toBe('already_checked_in');
  });

  it('rejects HTTP 200 JSON with null/empty code or success=false', async () => {
    const nullCodeFetch = async () => ({
      status: 200,
      text: async () => JSON.stringify({ code: null, message: 'invalid' }),
    });
    expect((await performWorkbuddyCheckin('cn', cred, nullCodeFetch)).ok).toBe(false);

    const falseSuccessFetch = async () => ({
      status: 200,
      text: async () => JSON.stringify({ code: 0, success: false, message: 'failed' }),
    });
    expect((await performWorkbuddyCheckin('cn', cred, falseSuccessFetch)).ok).toBe(false);
  });

  it('requires post-checkin readback when daily-checkin returns empty data and rejects if still unchecked', async () => {
    const calls: string[] = [];
    const unverifiedFetch = async (url: string) => {
      calls.push(url);
      if (url.endsWith('/daily-checkin')) {
        return { status: 200, text: async () => JSON.stringify({ code: 0, data: {} }) };
      }
      return {
        status: 200,
        text: async () => JSON.stringify({ code: 0, data: { today_checked_in: false } }),
      };
    };
    const res = await performWorkbuddyCheckin('intl', cred, unverifiedFetch);
    expect(res.ok).toBe(false);
    expect(res.outcome).toBe('retryable');
    expect(calls.filter((u) => u.includes('checkin-activity-status')).length).toBe(2);
  });

  it('succeeds when post-checkin readback confirms today_checked_in=true', async () => {
    let checked = false;
    const verifiedFetch = async (url: string) => {
      if (url.endsWith('/daily-checkin')) {
        checked = true;
        return { status: 200, text: async () => JSON.stringify({ code: 0, data: {} }) };
      }
      return {
        status: 200,
        text: async () =>
          JSON.stringify({ code: 0, data: { today_checked_in: checked, today_credit: checked ? 50 : 0 } }),
      };
    };
    const res = await performWorkbuddyCheckin('intl', cred, verifiedFetch);
    expect(res.ok).toBe(true);
    expect(res.outcome).toBe('checked_in_now');
    expect(res.todayCredit).toBe(50);
  });
});
