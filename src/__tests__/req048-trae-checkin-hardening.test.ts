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
  deriveTraeDeviceEntry,
  deriveTraeTcKeys,
  isTraeClientDeviceId,
} from '../hub/providers/trae';
import type { EphemeralCredential, ProviderFetch } from '../hub/providers/types';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-req048-test-'));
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
      deviceId: '1234567890123456',
      deviceIdSource: 'client',
      marketUserId: 'market-uuid',
      sessionId: 'sess-1',
    },
    ...overrides,
  };
}

describe('REQ-048 device id handling', () => {
  it('accepts 12-20 digit client device ids and rejects 11/21', () => {
    expect(isTraeClientDeviceId('123456789012')).toBe(true);
    expect(isTraeClientDeviceId('1234567890123456')).toBe(true);
    expect(isTraeClientDeviceId('12345678901234567890')).toBe(true);
    expect(isTraeClientDeviceId('12345678901')).toBe(false);
    expect(isTraeClientDeviceId('123456789012345678901')).toBe(false);
  });

  it('derives a client device entry verbatim and falls back deterministically', () => {
    const client = deriveTraeDeviceEntry('uid-1', '1234567890123456');
    expect(client.deviceId).toBe('1234567890123456');
    expect(client.deviceIdSource).toBe('client');
    expect(client.marketUserId).toMatch(/^[0-9a-f-]{36}$/);
    expect(client.sessionId).toMatch(/^[0-9a-f]{64}$/);

    const derivedA = deriveTraeDeviceEntry('uid-1');
    const derivedB = deriveTraeDeviceEntry('uid-1', '12345');
    const derivedC = deriveTraeDeviceEntry('uid-1', null);
    expect(derivedA.deviceIdSource).toBe('derived');
    expect(derivedA.deviceId).toMatch(/^\d{15}$/);
    expect(derivedB.deviceId).toBe(derivedA.deviceId);
    expect(derivedB.deviceIdSource).toBe('derived');
    expect(derivedC.deviceId).toBe(derivedA.deviceId);
    expect(deriveTraeDeviceEntry('uid-1').deviceId).toBe(derivedA.deviceId);
  });
});

describe('REQ-048 credential extraction', () => {
  it('extracts a 16-digit icube-dc id from storage.json and records meta source', async () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'storage.json');
    const token = makeJwt({ data: { id: 'uid-cn' }, exp: Math.floor(NOW / 1000) + 3600 });
    writeStorage(file, { token }, '1234567890123456');

    const adapter = createTraeCredentialAdapter('cn', { storagePaths: { cn: file } });
    const cred = await adapter.getAccessCredential();
    expect(cred?.meta?.deviceId).toBe('1234567890123456');
    expect(cred?.meta?.deviceIdSource).toBe('client');

    const headers = buildTraeHeaders(cred!);
    expect(headers['x-device-id']).toBe('1234567890123456');

    const fallbackFile = path.join(dir, 'fallback.json');
    writeStorage(fallbackFile, { token });
    const fallbackAdapter = createTraeCredentialAdapter('cn', {
      storagePaths: { cn: fallbackFile },
    });
    const fallbackCred = await fallbackAdapter.getAccessCredential();
    expect(fallbackCred?.meta?.deviceId).toMatch(/^\d{15}$/);
    expect(fallbackCred?.meta?.deviceIdSource).toBe('derived');
  });
});

describe('REQ-048 region headers and round device consistency', () => {
  it('uses region-specific headers in CN and global', () => {
    const cn = buildTraeHeaders(makeCred());
    expect(cn['user-agent']).toBe('VSCode 1.107.1 (TRAE SOLO CN)');
    expect(cn['package-type']).toBe('stable_cn');
    expect(cn['x-user-region']).toBe('CN');
    expect(cn['accept-language']).toBe('zh-CN');

    const globalCred = makeCred({ providerId: 'trae-global', region: 'global' });
    const global = buildTraeHeaders(globalCred);
    expect(global['user-agent']).toBe('VSCode 1.107.1 (TRAE SOLO)');
    expect(global['package-type']).toBe('stable');
    expect(global['x-user-region']).toBe('US');
    expect(global['accept-language']).toBe('en-US');

    // Request region override wins over credential region.
    const overridden = buildTraeHeaders(globalCred, { region: 'cn' });
    expect(overridden['user-agent']).toBe('VSCode 1.107.1 (TRAE SOLO CN)');
    expect(overridden['package-type']).toBe('stable_cn');
    expect(overridden['x-user-region']).toBe('CN');
    expect(overridden['accept-language']).toBe('zh-CN');
  });

  it('shares one x-device-id across every call in a check-in round', async () => {
    const statuses = [
      { code: 0, data: { checked_in: false } },
      { code: 0, data: { extra_credits: 50 } },
      { code: 0, data: { checked_in: true, extra_credits: 50 } },
    ];
    const { fn, calls } = makeFetch((_call, idx) => json(statuses[Math.min(idx, statuses.length - 1)]));
    const cred = makeCred({ providerId: 'trae-global', region: 'global' });
    const res = await createTraeDriver('global').checkin(cred, fn, NOW);
    expect(res).toMatchObject({ ok: true, outcome: 'checked_in_now', code: 'claimed' });
    expect(calls).toHaveLength(3);
    expect(new Set(calls.map((c) => c.headers['x-device-id']))).toEqual(
      new Set(['1234567890123456']),
    );
    for (const call of calls) {
      expect(call.headers['user-agent']).toBe('VSCode 1.107.1 (TRAE SOLO)');
      expect(call.headers['package-type']).toBe('stable');
      expect(call.headers['x-user-region']).toBe('US');
      expect(call.headers['accept-language']).toBe('en-US');
    }
    expect(calls[1]!.body).toBe('{}');
  });
});

describe('REQ-048 status pre-check and claim code handling', () => {
  it('maps status pre-check 9095 to already_checked_in with only one request', async () => {
    const { fn, calls } = makeFetch(() => json({ code: 9095 }));
    const res = await createTraeDriver('cn').checkin(makeCred(), fn, NOW);
    expect(res).toMatchObject({ ok: true, outcome: 'already_checked_in', code: 'already_9095' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`https://api.trae.cn${TRAE_API_PATHS.checkinStatus}`);
  });

  it('maps status pre-check 9074 to fatal without sending a claim', async () => {
    const { fn, calls } = makeFetch(() => json({ code: 9074 }));
    const res = await createTraeDriver('cn').checkin(makeCred(), fn, NOW);
    expect(res).toMatchObject({ ok: false, outcome: 'fatal', code: 'device_rejected_9074' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`https://api.trae.cn${TRAE_API_PATHS.checkinStatus}`);
  });

  it('maps claim 9074 to fatal without read-back and claim 9095 to already success', async () => {
    const rejected = makeFetch((call) =>
      call.url.endsWith('/status') ? json({ code: 0, data: { checked_in: false } }) : json({ code: 9074 }),
    );
    const resRejected = await createTraeDriver('cn').checkin(makeCred(), rejected.fn, NOW);
    expect(resRejected).toMatchObject({ ok: false, outcome: 'fatal', code: 'device_rejected_9074' });
    expect(rejected.calls).toHaveLength(2);
    expect(rejected.calls[1]!.url).toBe(`https://api.trae.cn${TRAE_API_PATHS.checkinClaim}`);

    const already = makeFetch((call) =>
      call.url.endsWith('/status') ? json({ code: 0, data: { checked_in: false } }) : json({ code: 9095 }),
    );
    const resAlready = await createTraeDriver('cn').checkin(makeCred(), already.fn, NOW);
    expect(resAlready).toMatchObject({ ok: true, outcome: 'already_checked_in', code: 'already_9095' });
    expect(already.calls).toHaveLength(2);
  });

  it('never leaks token or device id in result messages', async () => {
    const cred = makeCred();
    const rawToken = cred.accessToken;
    const deviceId = String(cred.meta?.deviceId);
    const scenarios: Array<{ fn: ProviderFetch }> = [
      makeFetch(() => json({ code: 9074 })),
      makeFetch(() => json({ code: 1234, message: `echo ${rawToken} ${deviceId}` })),
      makeFetch(() => json({ code: 500, message: 'server error' }, 500)),
      makeFetch(() => {
        throw new Error(`boom ${rawToken} ${deviceId}`);
      }),
    ];
    for (const scenario of scenarios) {
      const res = await createTraeDriver('cn').checkin(cred, scenario.fn, NOW);
      const text = JSON.stringify(res);
      expect(text).not.toContain(rawToken);
      expect(text).not.toContain(deviceId);
    }
  });
});
