import { afterEach, describe, expect, it } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import { TRAE_TC_HEADER, deriveTraeTcKeys } from '../hub/providers/trae';
import type { ProviderFetch, ProviderFetchResponse } from '../hub/providers/types';
import { renderProviderCheckinSection } from '../hud/providerCheckinCards';
import { renderOverviewPanel } from '../hud/overviewPanel';
import { renderCapabilityCard } from '../hud/providerCards';
import type { HubPublicSnapshot as HudHubPublicSnapshot } from '../hud/types';

const tmpDirs: string[] = [];
const runtimes: HubRuntime[] = [];

afterEach(async () => {
  for (const rt of runtimes.splice(0)) await rt.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeJwt(payload: Record<string, unknown>): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64url');
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64(payload)}.sig`;
}

function buildTcEnvelope(obj: unknown): string {
  const random = Buffer.alloc(32, 11);
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const padded = Buffer.concat([crypto.createHash('sha512').update(body).digest(), body]);
  const { key, iv } = deriveTraeTcKeys(random, 'aes');
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([
    Buffer.from(TRAE_TC_HEADER),
    random,
    Buffer.concat([cipher.update(padded), cipher.final()]),
  ]).toString('base64');
}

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

interface CapturedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function makeProviderFetch() {
  const calls: CapturedCall[] = [];
  let traeClaimed = false;
  let traeQuotaStatus = 200;
  let traeQuotaLimit = 100;
  const respond = (status: number, payload: unknown): Promise<ProviderFetchResponse> =>
    Promise.resolve({ status, text: async () => JSON.stringify(payload) });

  const fn: ProviderFetch = async (url, init) => {
    calls.push({
      url,
      method: init.method,
      headers: { ...init.headers },
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
    if (url.startsWith('https://api.trae.cn')) {
      if (url.endsWith('/trae/api/v2/ug/checkin_credits/status')) {
        return respond(200, {
          code: 0,
          data: traeClaimed ? { checked_in: true, extra_credits: 50 } : { checked_in: false },
        });
      }
      if (url.endsWith('/trae/api/v2/ug/checkin_credits/claim')) {
        traeClaimed = true;
        return respond(200, { code: 0, data: { extra_credits: 50 } });
      }
      if (url.endsWith('/trae/api/v2/pay/ide_user_ent_usage')) {
        if (traeQuotaStatus !== 200) return respond(traeQuotaStatus, {});
        return respond(200, {
          user_entitlement_pack_list: [
            {
              entitlement_base_info: { quota: { credits_limit: traeQuotaLimit } },
              usage: { credits_amount: 20 },
            },
          ],
        });
      }
      throw new Error(`unexpected Trae CN URL: ${url}`);
    }
    if (url.startsWith('https://openapi.qoder.sh')) {
      if (url.endsWith('/sash/api/v1/me/campaigns')) {
        return respond(200, {
          showCampaign: true,
          claimable: true,
          campaigns: [
            {
              campaignId: 'camp-http-1',
              campaignKey: 'daily-checkin',
              actionType: 'CLAIM_BENEFIT',
              claimStatus: 'CLAIMABLE',
              benefit: { kind: 'CREDITS', amount: 12 },
              achievementCompleted: true,
              unavailableReason: '',
              startAt: 0,
              endAt: 0,
              placements: [
                {
                  content: {
                    zh: {
                      title: '每日签到',
                      description: '每天签到领取积分',
                      detailUrl: 'https://qoder.com/campaign',
                      buttonText: '领取',
                    },
                  },
                },
              ],
            },
          ],
        });
      }
      if (url.endsWith('/sash/api/v1/me/campaigns/camp-http-1/claim')) {
        return respond(200, { status: 'CLAIMED', benefit: { amount: 12 } });
      }
      if (url.endsWith('/api/v2/quota/usage')) {
        return respond(200, { userQuota: { remaining: 40, total: 100, used: 60 } });
      }
      if (url.endsWith('/api/v2/user/plan')) {
        return respond(200, { planName: 'Free Plan' });
      }
      throw new Error(`unexpected Qoder URL: ${url}`);
    }
    throw new Error(`unexpected cross-region URL: ${url}`);
  };

  return {
    fn,
    calls,
    setQuotaStatus(status: number) {
      traeQuotaStatus = status;
    },
    setQuotaLimit(limit: number) {
      traeQuotaLimit = limit;
    },
  };
}

describe('Provider check-in HTTP + snapshot + HUD integration', () => {
  it('runs Trae CN check-in and Qoder Global check-in through the runtime with sanitized state and HUD cards', async () => {
    const dataDir = makeTempDir('agy-provider-http-data-');
    const envRoot = makeTempDir('agy-provider-http-env-');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      APPDATA: path.join(envRoot, 'Roaming'),
      LOCALAPPDATA: path.join(envRoot, 'Local'),
      USERPROFILE: path.join(envRoot, 'home'),
      HOME: path.join(envRoot, 'home'),
      QODER_NATIVE_IDENTITY: '0',
    };
    fs.mkdirSync(env.APPDATA!, { recursive: true });
    fs.mkdirSync(env.LOCALAPPDATA!, { recursive: true });
    fs.mkdirSync(env.USERPROFILE!, { recursive: true });

    const uidTrae = 'SYNTH_UID_TRAE_HTTP';
    const uidQoder = 'SYNTH_UID_QODER_HTTP';
    const traeToken = makeJwt({ data: { id: uidTrae }, exp: Math.floor(Date.now() / 1000) + 86400 });
    const qoderToken = 'dt-SYNTH_QODER_TOKEN_HTTP';
    const traeStorage = path.join(env.APPDATA!, 'Trae CN', 'User', 'globalStorage', 'storage.json');
    fs.mkdirSync(path.dirname(traeStorage), { recursive: true });
    fs.writeFileSync(
      traeStorage,
      JSON.stringify({
        'iCubeAuthInfo://icube.cloudide': buildTcEnvelope({
          token: traeToken,
          userId: uidTrae,
          refreshToken: 'SYNTH_REFRESH_TRAE_HTTP',
          expiredAt: Math.floor(Date.now() / 1000) + 86400,
        }),
      }),
      'utf8',
    );
    const qoderCliFile = path.join(env.USERPROFILE!, '.qoder', '.auth', 'user');
    fs.mkdirSync(path.dirname(qoderCliFile), { recursive: true });
    fs.writeFileSync(
      qoderCliFile,
      JSON.stringify({ uid: uidQoder, token: qoderToken, expiresAt: Date.now() + 86400_000 }),
      'utf8',
    );

    const providerFetch = makeProviderFetch();
    const runtime = await createHubRuntime({
      dataDir,
      cliReady: true,
      watch: false,
      env,
      providerCheckinFetch: providerFetch.fn,
    });
    runtimes.push(runtime);

    // 1) Trae CN manual claim.
    const traeClaim = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/providers/checkin/claim', {
      providerId: 'trae-cn',
    });
    expect(traeClaim.status).toBe(200);
    expect(traeClaim.json.ok).toBe(true);
    expect(traeClaim.json.providerId).toBe('trae-cn');
    expect(traeClaim.json.result).toMatchObject({
      ok: true,
      outcome: 'checked_in_now',
      providerId: 'trae-cn',
      region: 'cn',
      dailyCredit: 50,
      quota: { remaining: 80, total: 100, used: 20 },
    });
    expect(traeClaim.json.record).toMatchObject({
      providerId: 'trae-cn',
      accountKey: 'trae:cn:default',
      status: 'signed',
      running: false,
      quota: { remaining: 80, total: 100, used: 20 },
    });
    expect(providerFetch.calls.map((c) => c.url)).toEqual([
      'https://api.trae.cn/trae/api/v2/ug/checkin_credits/status',
      'https://api.trae.cn/trae/api/v2/ug/checkin_credits/claim',
      'https://api.trae.cn/trae/api/v2/ug/checkin_credits/status',
      'https://api.trae.cn/trae/api/v2/pay/ide_user_ent_usage',
    ]);

    // 2) Quota refresh failure + success.
    providerFetch.setQuotaStatus(401);
    const quotaFail = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/providers/quota/refresh', {
      providerId: 'trae-cn',
    });
    expect(quotaFail.status).toBe(200);
    expect(quotaFail.json).toMatchObject({ ok: false, providerId: 'trae-cn', code: 'auth_required' });

    providerFetch.setQuotaStatus(200);
    providerFetch.setQuotaLimit(140);
    const quotaOk = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/providers/quota/refresh', {
      providerId: 'trae-cn',
    });
    expect(quotaOk.status).toBe(200);
    expect(quotaOk.json).toMatchObject({
      ok: true,
      providerId: 'trae-cn',
      quota: { remaining: 120, total: 140, used: 20 },
    });

    // 3) Qoder Global manual claim via alias/query route.
    const callsBeforeQoder = providerFetch.calls.length;
    const qoderClaim = await hubFetch(
      runtime.port,
      runtime.token,
      'POST',
      '/_hub/providers/checkin/trigger',
      { accountKey: 'qoder:global:default' },
    );
    expect(qoderClaim.status).toBe(200);
    expect(qoderClaim.json.ok).toBe(true);
    expect(qoderClaim.json.providerId).toBe('qoder-global');
    expect(qoderClaim.json.result).toMatchObject({
      ok: true,
      outcome: 'checked_in_now',
      providerId: 'qoder-global',
      region: 'global',
      dailyCredit: 12,
      quota: { remaining: 40, total: 100, used: 60, planName: 'Free Plan' },
    });
    const qoderCalls = providerFetch.calls.slice(callsBeforeQoder);
    expect(qoderCalls.map((c) => c.url)).toEqual([
      'https://openapi.qoder.sh/sash/api/v1/me/campaigns',
      'https://openapi.qoder.sh/sash/api/v1/me/campaigns/camp-http-1/claim',
      'https://openapi.qoder.sh/api/v2/quota/usage',
      'https://openapi.qoder.sh/api/v2/user/plan',
    ]);
    for (const call of qoderCalls) {
      expect(Object.keys(call.headers).some((k) => k.toLowerCase().startsWith('cosy-machine'))).toBe(false);
    }
    expect(qoderCalls[0]!.headers['cosy-clienttype']).toBe('10');
    expect(qoderCalls[0]!.headers.Origin).toBe('https://qoder.com');

    // 4) Status endpoint + snapshot + sanitized state file.
    const statusRes = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/providers/checkin/status');
    expect(statusRes.status).toBe(200);
    expect(statusRes.json.ok).toBe(true);
    expect(statusRes.json.records).toHaveLength(4);
    expect(statusRes.json.records.find((r: any) => r.providerId === 'trae-cn')).toMatchObject({
      status: 'signed',
      running: false,
    });
    expect(statusRes.json.records.find((r: any) => r.providerId === 'qoder-global')).toMatchObject({
      status: 'signed',
      running: false,
    });
    const statusRaw = JSON.stringify(statusRes.json);
    expect(statusRaw).not.toContain(traeToken);
    expect(statusRaw).not.toContain(qoderToken);
    expect(statusRaw).not.toContain(uidTrae);
    expect(statusRaw).not.toContain(uidQoder);

    const snapshot = runtime.getPublicSnapshot();
    expect(snapshot.providerCheckins?.['trae-cn']).toMatchObject({
      providerId: 'trae-cn',
      accountKey: 'trae:cn:default',
      provider: 'trae',
      region: 'cn',
      label: 'Trae CN',
      loggedIn: true,
      routable: false,
      capabilities: { supportsQuota: true, supportsCheckin: true, routable: false, engineKind: 'none' },
      status: 'signed',
      running: false,
      quota: { remaining: 120, total: 140, used: 20 },
    });
    expect(snapshot.providerCheckins?.['qoder-global']).toMatchObject({
      providerId: 'qoder-global',
      accountKey: 'qoder:global:default',
      provider: 'qoder',
      region: 'global',
      label: 'Qoder Global',
      loggedIn: true,
      routable: false,
      status: 'signed',
      quota: { remaining: 40, total: 100, used: 60, planName: 'Free Plan' },
    });
    expect(snapshot.providerCheckins?.['trae-global']).toMatchObject({ loggedIn: false, status: 'idle' });
    expect(snapshot.providerCheckins?.['qoder-cn']).toMatchObject({ loggedIn: false, status: 'idle' });
    const snapshotRaw = JSON.stringify(snapshot);
    expect(snapshotRaw).not.toContain(traeToken);
    expect(snapshotRaw).not.toContain(qoderToken);
    expect(snapshotRaw).not.toContain('SYNTH_REFRESH_TRAE_HTTP');
    expect(snapshotRaw).not.toContain(uidTrae);
    expect(snapshotRaw).not.toContain(uidQoder);

    const statePath = path.join(dataDir, 'hub', 'provider-checkin-state.json');
    const rawState = fs.readFileSync(statePath, 'utf8');
    expect(rawState).not.toContain(traeToken);
    expect(rawState).not.toContain(qoderToken);
    expect(rawState).not.toContain('SYNTH_REFRESH_TRAE_HTTP');
    expect(rawState).not.toContain(uidTrae);
    expect(rawState).not.toContain(uidQoder);
    expect(rawState).not.toContain('accessToken');
    expect(rawState).not.toContain('refreshToken');
    const persisted = JSON.parse(rawState) as Array<Record<string, unknown>>;
    expect(persisted).toHaveLength(4);

    // 5) Invalid / unmanaged provider validation.
    const invalid = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/providers/checkin/claim', {
      providerId: 'bogus',
    });
    expect(invalid.status).toBe(400);
    expect(invalid.json).toMatchObject({ ok: false, error: 'invalid_provider' });
    expect(typeof invalid.json.hint).toBe('string');
    const workbuddyManagedElsewhere = await hubFetch(
      runtime.port,
      runtime.token,
      'POST',
      '/_hub/providers/checkin/claim',
      { providerId: 'workbuddy-cn' },
    );
    expect(workbuddyManagedElsewhere.status).toBe(400);
    expect(workbuddyManagedElsewhere.json.error).toBe('invalid_provider');
    const invalidQuota = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/providers/quota/refresh', {
      providerId: 'nope',
    });
    expect(invalidQuota.status).toBe(400);
    expect(invalidQuota.json.error).toBe('invalid_provider');

    // 6) HUD cards render from the snapshot.
    const hudSnapshot = snapshot as unknown as HudHubPublicSnapshot;
    const now = Date.now();
    const section = renderProviderCheckinSection(hudSnapshot, now);
    expect(section).toContain('data-agy-hub-card="provider-checkins"');
    expect(section).toContain('data-agy-provider-checkin="trae-cn"');
    expect(section).toContain('data-agy-provider-checkin="qoder-global"');
    expect(section).toContain('Trae CN');
    expect(section).toContain('Qoder Global');
    expect(section).toContain('Signed today');
    expect(section).toContain('Quota: 40 / 100 · Free Plan');
    expect(section).toContain('data-agy-hub-control="provider-checkin-claim" data-agy-hub-value="trae-cn"');
    expect(section).not.toContain('disabled>Signing');

    const runningSnapshot = {
      ...hudSnapshot,
      providerCheckins: {
        ...hudSnapshot.providerCheckins,
        'trae-cn': {
          ...hudSnapshot.providerCheckins!['trae-cn']!,
          running: true,
          label: '<img src=x onerror=alert(1)>',
        },
      },
    };
    const runningHtml = renderProviderCheckinSection(runningSnapshot, now);
    expect(runningHtml).toContain('Signing…');
    expect(runningHtml).toMatch(/data-agy-hub-value="trae-cn" disabled/);
    expect(runningHtml).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(runningHtml).not.toContain('<img src=x');
    expect(renderProviderCheckinSection(null, now)).toBe('');
    expect(renderProviderCheckinSection({ ...hudSnapshot, providerCheckins: {} }, now)).toBe('');

    const overviewHtml = renderOverviewPanel({
      stats: null,
      snapshot: hudSnapshot,
      subagentConfig: null,
      now,
      selectedProviderId: '',
    });
    expect(overviewHtml).not.toContain('data-agy-hub-card="provider-checkins"');
    expect(overviewHtml).toContain('data-agy-hub-control="select-provider" data-agy-hub-value="trae-cn"');
    expect(overviewHtml).toContain('data-agy-hub-control="select-provider" data-agy-hub-value="qoder-global"');
    const traeCard = renderCapabilityCard({ stats: null, snapshot: hudSnapshot, subagentConfig: null, now, selectedProviderId: 'trae-cn' });
    expect(traeCard).toContain('data-agy-provider-checkin="trae-cn"');
    expect(traeCard).not.toContain('data-agy-hub-control="open-login"');
  });
});
