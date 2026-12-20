import { afterEach, describe, expect, it } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  TRAE_API_PATHS,
  TRAE_TC_HEADER,
  buildTraeHeaders,
  createTraeCredentialAdapter,
  createTraeDriver,
  deriveTraeTcKeys,
  parseTraeCloudideJson,
  parseTraeQuota,
  traeProviderId,
  traeTcDecrypt,
} from '../hub/providers/trae';
import type { EphemeralCredential, ProviderFetch } from '../hub/providers/types';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-provider-test-'));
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

function writeStorage(file: string, cloudide: unknown, deviceId?: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      'iCubeAuthInfo://icube.cloudide': buildTcEnvelope(cloudide),
      ...(deviceId ? { [`iCubeAuthInfo://icube-dc:${deviceId}`]: '1' } : {}),
    }),
    'utf8',
  );
}

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function makeFetch(
  handler: (call: FetchCall, index: number) => { status?: number; text: string },
): { fn: ProviderFetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fn: ProviderFetch = async (url, init) => {
    const call: FetchCall = {
      url,
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
    };
    const idx = calls.length;
    calls.push(call);
    const reply = handler(call, idx);
    return { status: reply.status ?? 200, text: async () => reply.text };
  };
  return { fn, calls };
}

const json = (value: unknown, status = 200) => ({ status, text: JSON.stringify(value) });

const NOW = Date.parse('2026-12-18T04:00:00Z');

function makeCred(overrides: Partial<EphemeralCredential> = {}): EphemeralCredential {
  const token = makeJwt({ data: { id: 'uid-trae-1' }, exp: Math.floor(NOW / 1000) + 3600 });
  return {
    providerId: 'trae-cn',
    region: 'cn',
    uid: 'uid-trae-1',
    accessToken: token,
    meta: {
      authHeader: `Cloud-IDE-JWT ${token}`,
      deviceId: '123456789012345',
      marketUserId: 'market-uuid',
      sessionId: 'sess-1',
    },
    ...overrides,
  };
}

describe('Trae credential extraction + crypto', () => {
  it('round-trips the tc envelope and rejects tampered payloads', () => {
    const record = { token: 'tok-trae-secret', userId: 'uid-1', refreshToken: 'ref-1', expiredAt: 1_800_000_000 };
    const envelope = buildTcEnvelope(record, 'aes_private');
    const plain = traeTcDecrypt(envelope, 'aes_private');
    expect(parseTraeCloudideJson(plain)).toEqual({
      token: 'tok-trae-secret',
      refreshToken: 'ref-1',
      userId: 'uid-1',
      expiredAtMs: 1_800_000_000_000,
    });
    expect(() => traeTcDecrypt(envelope, 'aes')).toThrow();
    const raw = Buffer.from(envelope, 'base64');
    raw[raw.length - 1] ^= 0xff;
    expect(() => traeTcDecrypt(raw.toString('base64'), 'aes_private')).toThrow();
    expect(() => traeTcDecrypt(Buffer.from('not-tc').toString('base64'), 'aes')).toThrow('trae_tc_envelope_too_short');
  });

  it('reads region-isolated storage files without cross-region fallback', async () => {
    const dir = makeTempDir();
    const cnFile = path.join(dir, 'cn', 'storage.json');
    const globalFile = path.join(dir, 'global', 'storage.json');
    const cnToken = makeJwt({ data: { id: 'uid-cn' }, exp: Math.floor(NOW / 1000) + 3600 });
    const globalToken = makeJwt({ data: { id: 'uid-global' }, exp: Math.floor(NOW / 1000) + 3600 });
    writeStorage(cnFile, { token: cnToken, refreshToken: 'ref-cn' }, '123456789012345');
    writeStorage(globalFile, { token: globalToken, refreshToken: 'ref-global' });

    const cnAdapter = createTraeCredentialAdapter('cn', { storagePaths: { cn: cnFile, global: globalFile } });
    const cnCred = await cnAdapter.getAccessCredential();
    expect(cnCred).toMatchObject({
      providerId: 'trae-cn',
      region: 'cn',
      uid: 'uid-cn',
      accessToken: cnToken,
      refreshToken: 'ref-cn',
    });
    expect(cnCred?.meta?.deviceId).toBe('123456789012345');
    expect(cnCred?.meta?.authHeader).toBe(`Cloud-IDE-JWT ${cnToken}`);
    expect(cnCred?.meta?.marketUserId).toMatch(/^[0-9a-f-]{36}$/);
    expect(cnAdapter.getCredentialMtimeMs()).toBeGreaterThan(0);

    const globalAdapter = createTraeCredentialAdapter('global', {
      storagePaths: { cn: cnFile, global: globalFile },
    });
    const globalCred = await globalAdapter.getAccessCredential();
    expect(globalCred).toMatchObject({
      providerId: 'trae-global',
      region: 'global',
      uid: 'uid-global',
      accessToken: globalToken,
    });
    expect(globalAdapter.getCredentialMtimeMs()).toBeGreaterThan(0);

    const missingCn = createTraeCredentialAdapter('cn', {
      storagePaths: { cn: path.join(dir, 'missing.json'), global: globalFile },
    });
    expect(await missingCn.getAccessCredential()).toBeNull();
    expect(missingCn.getCredentialMtimeMs()).toBeNull();
  });

  it('rejects malformed storage or credentials without a uid', async () => {
    const dir = makeTempDir();
    const badJson = path.join(dir, 'bad.json');
    fs.writeFileSync(badJson, '{not-json', 'utf8');
    const adapterBad = createTraeCredentialAdapter('cn', { storagePaths: { cn: badJson } });
    expect(await adapterBad.getAccessCredential()).toBeNull();

    const noUidFile = path.join(dir, 'nouid.json');
    writeStorage(noUidFile, { token: 'opaque-token-without-dots' });
    const adapterNoUid = createTraeCredentialAdapter('cn', { storagePaths: { cn: noUidFile } });
    expect(await adapterNoUid.getAccessCredential()).toBeNull();
  });

  it('builds required Trae headers', () => {
    const cred = makeCred();
    const headers = buildTraeHeaders(cred, { requestId: 'req-1', traceId: '00-aa-01' });
    expect(headers.authorization).toBe(`Cloud-IDE-JWT ${cred.accessToken}`);
    expect(headers['x-market-user-id']).toBe('market-uuid');
    expect(headers['x-device-id']).toBe('123456789012345');
    expect(headers['x-request-id']).toBe('req-1');
    expect(headers['x-tt-trace-id']).toBe('00-aa-01');
    expect(headers['vscode-sessionid']).toBe('sess-1');
  });
});

describe('Trae driver check-in + quota', () => {
  it('maps an already-checked-in status probe to success without claiming', async () => {
    const { fn, calls } = makeFetch(() =>
      json({ code: 0, data: { checked_in: true, extra_credits: 40 } }),
    );
    const res = await createTraeDriver('cn').checkin(makeCred(), fn, NOW);
    expect(res).toMatchObject({
      ok: true,
      outcome: 'already_checked_in',
      providerId: 'trae-cn',
      region: 'cn',
      code: 'already_status',
      dailyCredit: 40,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`https://api.trae.cn${TRAE_API_PATHS.checkinStatus}`);
  });

  it('claims then verifies read-back checked_in before reporting checked_in_now', async () => {
    const statuses = [
      { code: 0, data: { checked_in: false } },
      { code: 0, data: { extra_credits: 50 } },
      { code: 0, data: { checked_in: true, extra_credits: 50 } },
    ];
    const { fn, calls } = makeFetch((_call, idx) => json(statuses[Math.min(idx, statuses.length - 1)]));
    const res = await createTraeDriver('cn').checkin(makeCred(), fn, NOW);
    expect(res).toMatchObject({
      ok: true,
      outcome: 'checked_in_now',
      code: 'claimed',
      dailyCredit: 50,
      todayCredit: 50,
    });
    expect(calls.map((c) => c.url)).toEqual([
      `https://api.trae.cn${TRAE_API_PATHS.checkinStatus}`,
      `https://api.trae.cn${TRAE_API_PATHS.checkinClaim}`,
      `https://api.trae.cn${TRAE_API_PATHS.checkinStatus}`,
    ]);
    expect(calls[1]!.method).toBe('POST');
    expect(calls[1]!.body).toBe('{"req_source":1}');
    expect(calls[1]!.headers.authorization).toMatch(/^Cloud-IDE-JWT /);
  });

  it('maps 9095 to already_checked_in and 9074 to fatal', async () => {
    const already = makeFetch((call) =>
      call.url.endsWith('/status') ? json({ code: 0, data: { checked_in: false } }) : json({ code: 9095 }),
    );
    const res1 = await createTraeDriver('cn').checkin(makeCred(), already.fn, NOW);
    expect(res1).toMatchObject({ ok: true, outcome: 'already_checked_in', code: 'already_9095' });

    const rejected = makeFetch((call) =>
      call.url.endsWith('/status') ? json({ code: 0, data: { checked_in: false } }) : json({ code: 9074 }),
    );
    const res2 = await createTraeDriver('cn').checkin(makeCred(), rejected.fn, NOW);
    expect(res2).toMatchObject({ ok: false, outcome: 'fatal', code: 'device_rejected_9074' });
  });

  it('maps auth, network, non-flipped read-back, and expired token failures', async () => {
    const auth = makeFetch(() => json({ code: 401 }, 401));
    expect(await createTraeDriver('cn').checkin(makeCred(), auth.fn, NOW)).toMatchObject({
      ok: false,
      outcome: 'auth_required',
      code: 'http_401',
    });

    const network = makeFetch(() => {
      throw new Error('socket hang up');
    });
    expect(await createTraeDriver('cn').checkin(makeCred(), network.fn, NOW)).toMatchObject({
      ok: false,
      outcome: 'retryable',
      code: 'network',
    });

    const notFlipped = makeFetch((call) => {
      if (call.url.endsWith('/status')) return json({ code: 0, data: { checked_in: false } });
      return json({ code: 0, data: {} });
    });
    expect(await createTraeDriver('cn').checkin(makeCred(), notFlipped.fn, NOW)).toMatchObject({
      ok: false,
      outcome: 'fatal',
      code: 'not_flipped',
    });

    const expired = makeCred({ expiresAt: NOW - 1000 });
    expect(await createTraeDriver('cn').checkin(expired, network.fn, NOW)).toMatchObject({
      ok: false,
      outcome: 'auth_required',
      code: 'token_expired',
    });
  });

  it('fails closed on credential/driver region mismatch and isolates region endpoints', async () => {
    const cnCred = makeCred({ providerId: 'trae-global', region: 'global' });
    const { fn, calls } = makeFetch(() => json({ code: 0 }));
    expect(await createTraeDriver('cn').checkin(cnCred, fn, NOW)).toMatchObject({
      ok: false,
      outcome: 'fatal',
      code: 'credential_region_mismatch',
    });
    expect(calls).toHaveLength(0);

    const globalCred = makeCred({
      providerId: 'trae-global',
      region: 'global',
    });
    const globalFetch = makeFetch(() => json({ code: 0, data: { checked_in: true } }));
    await createTraeDriver('global').checkin(globalCred, globalFetch.fn, NOW);
    expect(globalFetch.calls[0]!.url).toBe(`https://grow-normal.trae.ai${TRAE_API_PATHS.checkinStatus}`);
    expect(traeProviderId('global')).toBe('trae-global');
  });

  it('parses quota packs and rejects missing or unparseable structures', async () => {
    const quota = parseTraeQuota(
      {
        user_entitlement_pack_list: [
          { entitlement_base_info: { quota: { credits_limit: 100 } }, usage: { credits_amount: 10 } },
          { entitlement_base_info: { quota: { credits_limit: 50 } }, usage: { credits_amount: 60 } },
        ],
      },
      NOW,
    );
    expect(quota).toEqual({ remaining: 90, total: 150, used: 70, updatedAt: NOW });

    const wrapped = parseTraeQuota(
      { data: { user_entitlement_pack_list: [] } },
      NOW,
    );
    expect(wrapped).toEqual({ remaining: 0, total: 0, used: 0, updatedAt: NOW });

    expect(() => parseTraeQuota({}, NOW)).toThrow();
    try {
      parseTraeQuota({}, NOW);
    } catch (err) {
      expect((err as { code?: string }).code).toBe('missing_entitlement_list');
    }
    try {
      parseTraeQuota({ user_entitlement_pack_list: [{ foo: 1 }] }, NOW);
    } catch (err) {
      expect((err as { code?: string }).code).toBe('no_parseable_quota');
    }
  });

  it('fetches quota from the region account base and maps failures', async () => {
    const cred = makeCred();
    const okFetch = makeFetch(() =>
      json({
        user_entitlement_pack_list: [
          { entitlement_base_info: { quota: { credits_limit: 30 } }, usage: { credits_amount: 5 } },
        ],
      }),
    );
    const q = await createTraeDriver('cn').fetchQuota(cred, okFetch.fn, NOW);
    expect(q).toEqual({ remaining: 25, total: 30, used: 5, updatedAt: NOW });
    expect(okFetch.calls[0]!.url).toBe(`https://api.trae.cn${TRAE_API_PATHS.entitlement}`);
    expect(okFetch.calls[0]!.method).toBe('POST');

    const authFetch = makeFetch(() => json({}, 401));
    await expect(createTraeDriver('cn').fetchQuota(cred, authFetch.fn, NOW)).rejects.toMatchObject({
      code: 'auth_required',
    });
    await expect(
      createTraeDriver('cn').fetchQuota(
        makeCred({ providerId: 'trae-global', region: 'global' }),
        okFetch.fn,
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'credential_region_mismatch' });
  });

  it('uses region-specific business dates', () => {
    const instant = Date.parse('2026-12-18T17:00:00Z');
    expect(createTraeDriver('cn').getBizDate(instant)).toBe('2026-12-19');
    expect(createTraeDriver('global').getBizDate(instant)).toBe('2026-12-18');
  });
});
