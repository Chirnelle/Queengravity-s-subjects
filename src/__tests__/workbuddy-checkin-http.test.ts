import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import {
  getWorkbuddyProfileAuthPath,
  getWorkbuddyProfileDir,
} from '../hub/workbuddyProfiles';

const tmpDirs: string[] = [];
const runtimes: HubRuntime[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wb-checkin-http-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    await rt.stop();
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function hubFetch(
  port: number,
  token: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(payload !== undefined
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) });
          } catch {
            resolve({ status: res.statusCode ?? 0, json: text });
          }
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function writeWorkbuddyAuth(hubDir: string, sourceId: string): void {
  const authPath = getWorkbuddyProfileAuthPath(getWorkbuddyProfileDir(hubDir, sourceId));
  fs.mkdirSync(path.dirname(authPath), { recursive: true });
  fs.writeFileSync(
    authPath,
    JSON.stringify({
      auth: {
        accessToken: 'test-secret-token',
        domain: sourceId === 'workbuddy-intl' ? 'workbuddy.ai' : 'codebuddy.cn',
        expiresAt: Date.now() + 24 * 3600 * 1000,
      },
      account: { uid: 'test-uid', sso: { enterpriseId: 'test-enterprise' } },
    }),
    'utf8',
  );
}

describe('WorkBuddy check-in HTTP + scheduler integration', () => {
  it('runs manual claim through the scheduler, persists sanitized state, and exposes status', async () => {
    const dataDir = makeTempDir();
    const hubDir = path.join(dataDir, 'hub');
    writeWorkbuddyAuth(hubDir, 'workbuddy-cn');
    const calls: string[] = [];
    const runtime = await createHubRuntime({
      dataDir,
      cliReady: true,
      watch: false,
      checkinFetch: async (url) => {
        calls.push(url);
        if (url.includes('/checkin-activity-status')) {
          return {
            status: 200,
            text: async () => JSON.stringify({ code: 0, data: { today_checked_in: false } }),
          };
        }
        return {
          status: 200,
          text: async () =>
            JSON.stringify({
              code: 0,
              data: {
                daily_credit: 100,
                today_credit: 100,
                total_credits: 175,
                streak_days: 3,
              },
            }),
        };
      },
    });
    runtimes.push(runtime);

    const claim = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/workbuddy/checkin/claim', {
      sourceId: 'workbuddy-cn',
    });
    expect(claim.status).toBe(200);
    expect(claim.json.ok).toBe(true);
    expect(claim.json.result.outcome).toBe('checked_in_now');
    expect(claim.json.result.dailyCredit).toBe(100);
    expect(calls[0]).toContain('https://www.codebuddy.cn/v2/billing/meter/checkin-activity-status');
    expect(calls[1]).toContain('https://www.codebuddy.cn/v2/billing/meter/daily-checkin');

    const statusRes = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/workbuddy/checkin/status');
    expect(statusRes.status).toBe(200);
    const record = statusRes.json.records.find((r: any) => r.sourceId === 'workbuddy-cn');
    expect(record.status).toBe('signed');
    expect(typeof record.lastBizDate).toBe('string');
    expect(record.running).toBe(false);

    const snapshot = runtime.getPublicSnapshot();
    expect(snapshot.workbuddyCheckinStates?.['workbuddy-cn']?.status).toBe('signed');

    const statePath = path.join(hubDir, 'checkin-state.json');
    const rawState = fs.readFileSync(statePath, 'utf8');
    expect(rawState).not.toContain('test-secret-token');
    expect(rawState).not.toContain('test-uid');
    expect(rawState).not.toContain('test-enterprise');
  });

  it('maps missing credentials to auth_required through HTTP and status', async () => {
    const dataDir = makeTempDir();
    const runtime = await createHubRuntime({ dataDir, cliReady: true, watch: false });
    runtimes.push(runtime);

    const claim = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/workbuddy/checkin/claim', {
      sourceId: 'workbuddy-intl',
    });
    expect(claim.status).toBe(200);
    expect(claim.json.ok).toBe(false);
    expect(claim.json.result.outcome).toBe('auth_required');

    const statusRes = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/workbuddy/checkin/status');
    const record = statusRes.json.records.find((r: any) => r.sourceId === 'workbuddy-intl');
    expect(record.status).toBe('auth_required');
  });
});
