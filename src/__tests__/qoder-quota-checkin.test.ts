import { afterEach, describe, expect, it } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  QODER_API_PATHS,
  QODER_REGION_PROFILES,
  QoderProviderError,
  buildQoderDesktopHeaders,
  buildQoderOpenApiHeaders,
  classifyQoderCampaign,
  classifyQoderCampaignAt,
  createQoderCredentialAdapter,
  createQoderDriver,
  decryptQoderCliBlob,
  decryptQoderDesktopAuth,
  deriveQoderId,
  interpretQoderCampaignClaim,
  interpretQoderLegacyClaim,
  isQoderCreditKind,
  isQoderDailyCheckinAt,
  parseQoderAccountRecord,
  parseQoderCampaigns,
  parseQoderNativeIdentity,
  parseQoderQuota,
  parseQoderStateIni,
  qoderNativeIdentityDisabled,
  type QoderCampaignItem,
} from '../hub/providers/qoder';
import type { EphemeralCredential, ProviderFetch, ProviderRegion } from '../hub/providers/types';

const NOW = Date.parse('2026-12-18T04:00:00Z');
const NOW_SEC = Math.floor(NOW / 1000);
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-provider-test-'));
  dirs.push(dir);
  return dir;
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

function makeCred(region: ProviderRegion, overrides: Partial<EphemeralCredential> = {}): EphemeralCredential {
  return {
    providerId: region === 'global' ? 'qoder-global' : 'qoder-cn',
    region,
    uid: 'uid-q-1',
    accessToken: 'dt-synthetic-token',
    ...overrides,
  };
}

function makeCampaign(overrides: Record<string, unknown> = {}, opts: { title?: string; description?: string } = {}) {
  return {
    campaignId: 'camp-1',
    campaignKey: 'daily-checkin',
    actionType: 'CLAIM_BENEFIT',
    claimStatus: 'CLAIMABLE',
    benefit: { kind: 'CREDITS', amount: 10 },
    achievementCompleted: true,
    unavailableReason: '',
    startAt: 0,
    endAt: 0,
    placements: [
      {
        content: {
          zh: {
            title: opts.title ?? '每日签到',
            description: opts.description ?? '每天签到领取积分',
            detailUrl: 'https://qoder.com.cn/campaign',
            buttonText: '领取',
          },
          en: {
            title: 'Daily check-in',
            description: 'english description',
            detailUrl: 'https://qoder.com/campaign',
            buttonText: 'Claim',
          },
        },
      },
    ],
    ...overrides,
  };
}

function makeDesktopFixture(dir: string, account: unknown, key: Buffer = Buffer.alloc(32, 9)) {
  const nonce = Buffer.alloc(12, 3);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(account), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const blob = Buffer.concat([Buffer.from('v10', 'utf8'), nonce, ciphertext, tag]);
  const protectedKey = Buffer.concat([Buffer.from('DPAPI', 'utf8'), Buffer.alloc(8, 1)]);
  const desktopAuthFile = path.join(dir, 'auth.v1.dat');
  const desktopLocalStateFile = path.join(dir, 'Local State');
  fs.writeFileSync(desktopAuthFile, blob);
  fs.writeFileSync(
    desktopLocalStateFile,
    JSON.stringify({ os_crypt: { encrypted_key: protectedKey.toString('base64') } }),
    'utf8',
  );
  return { desktopAuthFile, desktopLocalStateFile, protectedKey, key };
}

function encryptCliJson(obj: unknown, machineId: string): string {
  const key = Buffer.from(machineId.trim(), 'utf8').subarray(0, 16);
  const cipher = crypto.createCipheriv('aes-128-cbc', key, key);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  return encrypted.toString('base64');
}

describe('Qoder credentials + crypto + parsing', () => {
  it('decrypts v10 desktop blobs (AES-256-GCM) and CLI AES-128-CBC blobs', () => {
    const key = Buffer.alloc(32, 7);
    const nonce = Buffer.alloc(12, 4);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
    const ciphertext = Buffer.concat([cipher.update('{"uid":"u-1","token":"dt-x"}', 'utf8'), cipher.final()]);
    const blob = Buffer.concat([Buffer.from('v10'), nonce, ciphertext, cipher.getAuthTag()]);
    expect(decryptQoderDesktopAuth(blob, key)).toBe('{"uid":"u-1","token":"dt-x"}');
    expect(decryptQoderDesktopAuth(blob, Buffer.alloc(32, 8))).toBeNull();
    expect(decryptQoderDesktopAuth(Buffer.from('v11' + 'x'.repeat(40)), key)).toBeNull();

    const machineId = 'machine-1234567890abcdef';
    const encrypted = encryptCliJson({ uid: 'u-1', token: 'dt-x' }, machineId);
    expect(decryptQoderCliBlob(encrypted, machineId)).toBe('{"uid":"u-1","token":"dt-x"}');
    expect(decryptQoderCliBlob(encrypted, 'short')).toBeNull();
    expect(decryptQoderCliBlob(encrypted, 'another-machine-123456')).toBeNull();
  });

  it('parses account records with recognized token prefixes, uid, and expiry units', () => {
    expect(parseQoderAccountRecord({ token: 'pt-personal-only', uid: 'u-1' })).toEqual({
      uid: 'u-1',
      accessToken: 'pt-personal-only',
    });
    expect(
      parseQoderAccountRecord({
        access_token: 'dt-abc',
        refresh_token: 'drt-ref',
        user: { id: 12345 },
        expires_at: 1_800_000_000,
      }),
    ).toEqual({
      uid: '12345',
      accessToken: 'dt-abc',
      refreshToken: 'drt-ref',
      expiresAt: 1_800_000_000_000,
    });
    expect(parseQoderAccountRecord({ token: 'random-prefix', uid: 'u-1' })).toBeNull();
    expect(parseQoderAccountRecord({ token: 'dt-abc' })).toBeNull();
    expect(parseQoderAccountRecord(null)).toBeNull();
  });

  it('reads desktop credentials first (with injected DPAPI key), then encrypted/plain CLI fallback', async () => {
    const dir = makeTempDir();
    const desktopDir = path.join(dir, 'desktop');
    const cliDir = path.join(dir, 'cli');
    fs.mkdirSync(desktopDir, { recursive: true });
    fs.mkdirSync(cliDir, { recursive: true });
    const desktop = makeDesktopFixture(desktopDir, {
      uid: 'uid-desktop',
      token: 'dt-desktop-token',
      refreshToken: 'drt-refresh',
      expiresAt: NOW + 3600_000,
    });
    const cliAuthFile = path.join(cliDir, 'user');
    const cliMachineIdFile = path.join(cliDir, 'machine_id');
    fs.writeFileSync(cliAuthFile, JSON.stringify({ uid: 'uid-cli', token: 'jt-cli-token' }), 'utf8');
    fs.writeFileSync(cliMachineIdFile, 'machine-1234567890abcdef', 'utf8');

    let dpapiInput: Buffer | null = null;
    const adapter = createQoderCredentialAdapter('cn', {
      pathOverrides: {
        cn: {
          desktopAuthFile: desktop.desktopAuthFile,
          desktopLocalStateFile: desktop.desktopLocalStateFile,
          cliAuthFile,
          cliMachineIdFile,
        },
      },
      dpapiUnprotect: async (enc) => {
        dpapiInput = enc;
        return desktop.key;
      },
    });
    const cred = await adapter.getAccessCredential();
    expect(dpapiInput?.equals(Buffer.alloc(8, 1))).toBe(true);
    expect(cred).toMatchObject({
      providerId: 'qoder-cn',
      region: 'cn',
      uid: 'uid-desktop',
      accessToken: 'dt-desktop-token',
      refreshToken: 'drt-refresh',
      meta: { source: 'desktop' },
    });
    expect(adapter.getCredentialMtimeMs()).toBeGreaterThan(0);

    // Missing desktop files -> CLI plaintext JSON (starts with '{').
    const cliOnly = createQoderCredentialAdapter('cn', {
      pathOverrides: {
        cn: {
          desktopAuthFile: path.join(dir, 'none.dat'),
          desktopLocalStateFile: path.join(dir, 'none-state.json'),
          cliAuthFile,
          cliMachineIdFile,
        },
      },
    });
    expect(await cliOnly.getAccessCredential()).toMatchObject({
      uid: 'uid-cli',
      accessToken: 'jt-cli-token',
      meta: { source: 'cli' },
    });

    // Encrypted CLI blob requires a >=16-byte machine_id.
    const encryptedCli = path.join(cliDir, 'enc-user');
    fs.writeFileSync(
      encryptedCli,
      encryptCliJson({ uid: 'uid-enc', token: 'dt-encrypted', personalToken: 'pt-x' }, 'machine-1234567890abcdef'),
      'utf8',
    );
    const encAdapter = createQoderCredentialAdapter('cn', {
      pathOverrides: {
        cn: {
          desktopAuthFile: path.join(dir, 'none.dat'),
          desktopLocalStateFile: path.join(dir, 'none-state.json'),
          cliAuthFile: encryptedCli,
          cliMachineIdFile,
        },
      },
    });
    expect(await encAdapter.getAccessCredential()).toMatchObject({
      uid: 'uid-enc',
      accessToken: 'dt-encrypted',
    });

    const missingMachine = createQoderCredentialAdapter('cn', {
      pathOverrides: {
        cn: {
          desktopAuthFile: path.join(dir, 'none.dat'),
          desktopLocalStateFile: path.join(dir, 'none-state.json'),
          cliAuthFile: encryptedCli,
          cliMachineIdFile: path.join(dir, 'missing-machine-id'),
        },
      },
    });
    expect(await missingMachine.getAccessCredential()).toBeNull();
  });

  it('isolates credential paths per region and fails closed on cross-region overrides', async () => {
    const dir = makeTempDir();
    const cnFile = path.join(dir, 'cn-user');
    fs.writeFileSync(cnFile, JSON.stringify({ uid: 'uid-cn', token: 'dt-cn' }), 'utf8');
    const cnAdapter = createQoderCredentialAdapter('cn', {
      pathOverrides: {
        cn: {
          desktopAuthFile: path.join(dir, 'none.dat'),
          desktopLocalStateFile: path.join(dir, 'none-state.json'),
          cliAuthFile: cnFile,
          cliMachineIdFile: path.join(dir, 'none-mid'),
        },
      },
    });
    expect(await cnAdapter.getAccessCredential()).toMatchObject({ uid: 'uid-cn', accessToken: 'dt-cn' });

    // Stay hermetic: with cn-only overrides, resolveQoderPaths('global') would fall
    // back to real host paths and could pick up the machine's actual Global creds.
    // Point global at nonexistent temp paths so the cross-region assertion is deterministic.
    const globalWithCnOnly = createQoderCredentialAdapter('global', {
      pathOverrides: {
        cn: {
          desktopAuthFile: path.join(dir, 'none.dat'),
          desktopLocalStateFile: path.join(dir, 'none-state.json'),
          cliAuthFile: cnFile,
          cliMachineIdFile: path.join(dir, 'none-mid'),
        },
        global: {
          desktopAuthFile: path.join(dir, 'global-none.dat'),
          desktopLocalStateFile: path.join(dir, 'global-none-state.json'),
          cliAuthFile: path.join(dir, 'global-none-user'),
          cliMachineIdFile: path.join(dir, 'global-none-mid'),
        },
      },
    });
    expect(await globalWithCnOnly.getAccessCredential()).toBeNull();
  });

  it('parses state.ini in UTF-8/BOM/UTF-16LE/UTF-16BE with quoted installDir', () => {
    expect(parseQoderStateIni('a=1\nInstallDir = "C:\\Qoder\\App"\n')).toBe('C:\\Qoder\\App');
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('installdir=C:\\Q\\CN', 'utf8')]);
    expect(parseQoderStateIni(bom)).toBe('C:\\Q\\CN');
    const text = 'x=1\r\nInstallDir=C:\\Q\\LE';
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
    expect(parseQoderStateIni(le)).toBe('C:\\Q\\LE');
    const be = Buffer.alloc(2 + text.length * 2);
    be[0] = 0xfe;
    be[1] = 0xff;
    for (let i = 0; i < text.length; i += 1) be.writeUInt16BE(text.charCodeAt(i), 2 + i * 2);
    expect(parseQoderStateIni(be)).toBe('C:\\Q\\LE');
    expect(parseQoderStateIni('no-equals')).toBeNull();
  });
});

describe('Qoder headers + native identity guardrails', () => {
  it('builds region-isolated OpenAPI headers', () => {
    const cn = buildQoderOpenApiHeaders('cn', 'uid-q-1', 'dt-tok', NOW);
    expect(cn['User-Agent']).toBe('QoderWork/1.1.64');
    expect(cn.Origin).toBe('https://qoder.com.cn');
    expect(cn.Referer).toBe('https://qoder.com.cn/');
    expect(cn.Authorization).toBe('Bearer dt-tok');
    expect(cn['X-Machine-ID']).toBe(deriveQoderId('uid-q-1', 'machine'));
    expect(cn['X-Session-ID']).toBe(deriveQoderId('uid-q-1', 'session'));
    expect(cn['X-Request-ID']).toBe(
      `${deriveQoderId('uid-q-1', 'req')}-${String(NOW % 1_000_000).padStart(6, '0')}`,
    );
    const global = buildQoderOpenApiHeaders('global', 'uid-q-1', 'dt-tok', NOW);
    expect(global['User-Agent']).toBe('Qoder/1.1.64');
    expect(global.Origin).toBe('https://qoder.com');
    expect(global.Referer).toBe('https://qoder.com/');
  });

  it('omits all cosy-machine* headers unless a complete native identity exists', () => {
    const withoutIdentity = buildQoderDesktopHeaders('cn', 'uid-q-1', 'dt-tok', null, NOW);
    expect(withoutIdentity['User-Agent']).toBe('Qoder');
    expect(withoutIdentity['cosy-clienttype']).toBe('10');
    expect(withoutIdentity['cosy-version']).toBe('0.4.3');
    expect(Object.keys(withoutIdentity).some((k) => k.toLowerCase().startsWith('cosy-machine'))).toBe(false);

    const partial = parseQoderNativeIdentity({ machineToken: 't', machineType: 'ty' });
    expect(partial).toBeNull();
    const identity = parseQoderNativeIdentity({ machineToken: 'tok', machineType: 'type', machineCode: 'code' });
    expect(identity).toEqual({ machineToken: 'tok', machineType: 'type', machineCode: 'code' });
    const withIdentity = buildQoderDesktopHeaders('cn', 'uid-q-1', 'dt-tok', identity, NOW);
    expect(withIdentity['cosy-machineid']).toBe(deriveQoderId('uid-q-1', 'machine'));
    expect(withIdentity['cosy-machinetoken']).toBe('tok');
    expect(withIdentity['cosy-machinetype']).toBe('type');
    expect(withIdentity['cosy-machinecode']).toBe('code');
    expect(withIdentity['cosy-machineos']).toBe('x86_64_win32');
    expect(withIdentity['cosy-machinehostname']).toBe('DESKTOP-QODER');
  });

  it('respects the native identity disable switch', () => {
    expect(qoderNativeIdentityDisabled({ QODER_NATIVE_IDENTITY: '0' } as NodeJS.ProcessEnv)).toBe(true);
    expect(qoderNativeIdentityDisabled({ QODER_NATIVE_IDENTITY: 'false' } as NodeJS.ProcessEnv)).toBe(true);
    expect(qoderNativeIdentityDisabled({} as NodeJS.ProcessEnv)).toBe(false);
  });
});

describe('Qoder campaigns parsing, classification, and claim interpretation', () => {
  it('parses campaigns from root or data wrapper with zh/en placements', () => {
    const payload = {
      data: {
        showCampaign: true,
        claimable: true,
        campaignUrl: 'https://qoder.com.cn/promo',
        campaigns: [
          makeCampaign({ campaignId: 123, benefit: { kind: 'CREDITS', amount: '15.6' }, claimStatus: 'claimable' }, { title: '' }),
        ],
      },
    };
    const parsed = parseQoderCampaigns(payload);
    expect(parsed.showCampaign).toBe(true);
    expect(parsed.claimable).toBe(true);
    expect(parsed.campaignUrl).toBe('https://qoder.com.cn/promo');
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]).toMatchObject({
      campaignId: '123',
      campaignKey: 'daily-checkin',
      title: 'Daily check-in',
      description: '每天签到领取积分',
      detailUrl: 'https://qoder.com.cn/campaign',
      buttonText: '领取',
      claimStatus: 'CLAIMABLE',
      benefitAmount: 16,
    });
    expect(parseQoderCampaigns(null).items).toEqual([]);
  });

  it('classifies daily check-in campaigns including claimed-after-downgrade, promos, and duration heuristics', () => {
    const parsedItem = (overrides: Record<string, unknown>, opts?: { title?: string; description?: string }): QoderCampaignItem => {
      const p = parseQoderCampaigns({ campaigns: [makeCampaign(overrides, opts)] });
      return p.items[0]!;
    };
    const daily = parsedItem({});
    expect(isQoderCreditKind(daily)).toBe(true);
    expect(isQoderDailyCheckinAt(daily, NOW_SEC)).toBe(true);
    expect(classifyQoderCampaignAt(daily, NOW_SEC)).toBe('claimable');

    const claimedDowngraded = parsedItem({ claimStatus: 'CLAIMED', actionType: 'VIEW_DETAILS' });
    expect(classifyQoderCampaignAt(claimedDowngraded, NOW_SEC)).toBe('already');

    const claimedNonDaily = parsedItem(
      { claimStatus: 'CLAIMED', actionType: 'VIEW_DETAILS', campaignKey: 'anniversary' },
      { title: '周年庆活动', description: '一次性奖励' },
    );
    expect(classifyQoderCampaignAt(claimedNonDaily, NOW_SEC)).toBe('view');

    const promo = parsedItem({}, { title: '新人体检包', description: '限时体验 每日领取' });
    expect(isQoderDailyCheckinAt(promo, NOW_SEC)).toBe(false);

    const durationDaily = parsedItem(
      { startAt: NOW_SEC - 1000, endAt: NOW_SEC - 1000 + 86400, campaignKey: 'lucky-box' },
      { title: 'Lucky box', description: 'claim reward' },
    );
    expect(isQoderDailyCheckinAt(durationDaily, NOW_SEC)).toBe(true);
    const longDuration = parsedItem(
      { startAt: NOW_SEC - 1000, endAt: NOW_SEC - 1000 + 120000, campaignKey: 'lucky-box' },
      { title: 'Lucky box', description: 'claim reward' },
    );
    expect(isQoderDailyCheckinAt(longDuration, NOW_SEC)).toBe(false);

    const nonCredit = parsedItem({ benefit: { kind: 'COUPON', amount: 1 } });
    expect(isQoderCreditKind(nonCredit)).toBe(false);
    expect(isQoderDailyCheckinAt(nonCredit, NOW_SEC)).toBe(false);
    const emptyKind = parsedItem({ benefit: { kind: '', amount: 1 } });
    expect(isQoderCreditKind(emptyKind)).toBe(true);

    const inactive = parsedItem({ startAt: NOW_SEC + 3600, endAt: NOW_SEC + 7200 });
    expect(classifyQoderCampaignAt(inactive, NOW_SEC)).toBe('view');
    const viewOnly = parsedItem({ actionType: 'VIEW_DETAILS' });
    expect(classifyQoderCampaignAt(viewOnly, NOW_SEC)).toBe('view');
    const pending = parsedItem({
      claimStatus: 'UNAVAILABLE',
      unavailableReason: 'REDEMPTION_CODE_OUT_OF_STOCK',
    });
    expect(classifyQoderCampaignAt(pending, NOW_SEC)).toBe('pending');
    const lockedReason = parsedItem({
      claimStatus: 'UNAVAILABLE',
      unavailableReason: 'ACHIEVEMENT_NOT_COMPLETED',
    });
    expect(classifyQoderCampaignAt(lockedReason, NOW_SEC)).toBe('locked');
    const lockedAchievement = parsedItem({ claimStatus: 'LOCKED', achievementCompleted: false });
    expect(classifyQoderCampaignAt(lockedAchievement, NOW_SEC)).toBe('locked');
    expect(classifyQoderCampaign({ ...daily, endAt: 1 }, NOW)).toBe('view');
  });

  it('interprets campaign claim responses across success, replayed, blocked, and failure codes', () => {
    expect(interpretQoderCampaignClaim({ status: 'CLAIMED', benefit: { amount: 25 } }, 'cn')).toMatchObject({
      ok: true,
      outcome: 'checked_in_now',
      code: 'claimed',
      providerId: 'qoder-cn',
      region: 'cn',
      dailyCredit: 25,
      todayCredit: 25,
    });
    expect(interpretQoderCampaignClaim({ status: 'GRANTED' }, 'global', 12)).toMatchObject({
      ok: true,
      outcome: 'checked_in_now',
      dailyCredit: 12,
      todayCredit: 12,
    });
    expect(interpretQoderCampaignClaim({ status: 'CLAIMED', replayed: true }, 'cn')).toMatchObject({
      ok: true,
      outcome: 'already_checked_in',
      code: 'already_replayed',
    });
    expect(interpretQoderCampaignClaim({ status: 'BLOCKED' }, 'cn')).toMatchObject({
      ok: false,
      outcome: 'fatal',
      code: 'blocked_same_person',
    });
    expect(interpretQoderCampaignClaim({ failureCode: 'SAME_PERSON_ALREADY_CLAIMED' }, 'cn')).toMatchObject({
      ok: false,
      outcome: 'fatal',
      code: 'blocked_same_person',
    });
    expect(interpretQoderCampaignClaim({ success: false }, 'cn')).toMatchObject({
      ok: false,
      outcome: 'fatal',
      code: 'claim_failed',
    });
    expect(interpretQoderCampaignClaim({ failureCode: 'REDEMPTION_CODE_OUT_OF_STOCK' }, 'cn')).toMatchObject({
      ok: false,
      outcome: 'fatal',
      code: 'out_of_stock',
    });
    expect(interpretQoderCampaignClaim({ failureCode: 'ACHIEVEMENT_NOT_COMPLETED' }, 'cn')).toMatchObject({
      ok: false,
      outcome: 'fatal',
      code: 'achievement_not_completed',
    });
    expect(interpretQoderCampaignClaim({ failureCode: 'CAMPAIGN_NOT_ACTIVE' }, 'cn')).toMatchObject({
      outcome: 'fatal',
      code: 'campaign_not_active',
    });
    expect(interpretQoderCampaignClaim({ failureCode: 'RISK_BLOCKED' }, 'cn')).toMatchObject({
      outcome: 'fatal',
      code: 'risk_blocked',
    });
    expect(interpretQoderCampaignClaim({ failureCode: 'RISK_DEPENDENCY_UNAVAILABLE' }, 'cn')).toMatchObject({
      ok: false,
      outcome: 'retryable',
      code: 'risk_dependency_unavailable',
    });
    expect(interpretQoderCampaignClaim({ status: 'WEIRD' }, 'cn')).toMatchObject({
      ok: false,
      outcome: 'fatal',
      code: 'unexpected_status',
    });
  });

  it('interprets legacy claim responses', () => {
    expect(interpretQoderLegacyClaim({ success: false }, 'cn')).toMatchObject({
      ok: false,
      outcome: 'fatal',
      code: 'legacy_claim_failed',
    });
    expect(interpretQoderLegacyClaim({ replayed: true }, 'cn')).toMatchObject({
      ok: true,
      outcome: 'already_checked_in',
      code: 'already_claimed',
    });
    expect(interpretQoderLegacyClaim({ status: 'OK', rewardCredits: 30 }, 'cn')).toMatchObject({
      ok: true,
      outcome: 'checked_in_now',
      code: 'claimed_legacy',
      dailyCredit: 30,
      todayCredit: 30,
    });
    expect(interpretQoderLegacyClaim({ status: 'FAILED' }, 'cn')).toMatchObject({
      ok: false,
      outcome: 'fatal',
      code: 'legacy_claim_failed',
    });
    expect(interpretQoderLegacyClaim({ failureCode: 'RISK_BLOCKED' }, 'cn')).toMatchObject({
      ok: false,
      outcome: 'fatal',
      code: 'risk_blocked',
    });
  });
});

describe('Qoder quota parsing', () => {
  it('sums user, add-on, and usable dedicated packages with expiry/status filtering', () => {
    const quota = parseQoderQuota(
      {
        userQuota: { remaining: 100, total: 200, used: 100 },
        addOnQuota: { remaining: 5, total: 10, used: 5 },
        dedicatedResourcePackages: [
          { available: true, remaining: 7, total: 8, used: 1 },
          { available: true, expired: true, remaining: 100, total: 100, used: 0 },
          { available: false, remaining: 100, total: 100, used: 0 },
          { available: true, status: 'EXPIRED', remaining: 100, total: 100, used: 0 },
          { available: true, expiresAt: 1_000_000_000, remaining: 100, total: 100, used: 0 },
          { available: true, expiresAt: NOW_SEC + 3600, remaining: 3, total: 4, used: 1 },
        ],
      },
      NOW,
    );
    expect(quota).toEqual({ remaining: 115, total: 222, used: 107, updatedAt: NOW });
  });

  it('accepts the data wrapper and string numbers with rounding', () => {
    const quota = parseQoderQuota(
      { data: { userQuota: { remaining: '10.4', total: '20.6', used: '10.2' } } },
      NOW,
    );
    expect(quota).toEqual({ remaining: 10, total: 21, used: 10, updatedAt: NOW });
  });

  it('rejects missing keys, non-objects, and degenerate exceeded-zero responses', () => {
    expect(() => parseQoderQuota({}, NOW)).toThrow(QoderProviderError);
    try {
      parseQoderQuota({}, NOW);
    } catch (err) {
      expect((err as QoderProviderError).code).toBe('invalid_quota_response');
    }
    expect(() => parseQoderQuota(null, NOW)).toThrow(QoderProviderError);
    try {
      parseQoderQuota({ isQuotaExceeded: true, userQuota: { remaining: 0, total: 0, used: 0 } }, NOW);
    } catch (err) {
      expect((err as QoderProviderError).code).toBe('degenerate_quota_response');
    }
  });
});

describe('Qoder driver campaign + legacy flows', () => {
  it('claims the first claimable daily campaign using desktop headers and region host', async () => {
    const { fn, calls } = makeFetch((call) => {
      if (call.url.endsWith(QODER_API_PATHS.campaigns)) {
        return json({ showCampaign: true, claimable: true, campaigns: [makeCampaign()] });
      }
      if (call.url.endsWith('/sash/api/v1/me/campaigns/camp-1/claim')) {
        return json({ status: 'CLAIMED', benefit: { amount: 10 } });
      }
      throw new Error(`unexpected url ${call.url}`);
    });
    const driver = createQoderDriver('cn', { resolveNativeIdentity: async () => null });
    const res = await driver.checkin(makeCred('cn'), fn, NOW);
    expect(res).toMatchObject({
      ok: true,
      outcome: 'checked_in_now',
      code: 'claimed',
      providerId: 'qoder-cn',
      region: 'cn',
      dailyCredit: 10,
      todayCredit: 10,
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      url: 'https://openapi.qoder.com.cn/sash/api/v1/me/campaigns',
      method: 'GET',
    });
    expect(calls[0]!.headers['User-Agent']).toBe('Qoder');
    expect(calls[0]!.headers['cosy-clienttype']).toBe('10');
    expect(calls[0]!.headers['cosy-version']).toBe('0.4.3');
    expect(calls[0]!.headers.Origin).toBe('https://qoder.com.cn');
    expect(calls[0]!.headers.Authorization).toBe('Bearer dt-synthetic-token');
    expect(Object.keys(calls[0]!.headers).some((k) => k.toLowerCase().startsWith('cosy-machine'))).toBe(false);
    expect(calls[1]).toMatchObject({
      url: 'https://openapi.qoder.com.cn/sash/api/v1/me/campaigns/camp-1/claim',
      method: 'POST',
      body: '{}',
    });
    expect(calls[1]!.headers['cosy-clienttype']).toBe('10');
  });

  it('adds cosy-machine* headers only with a complete injected native identity', async () => {
    const identity = { machineToken: 'mt-secret', machineType: 'type-1', machineCode: 'code-1' };
    const { fn, calls } = makeFetch(() => json({ campaigns: [] }));
    const res = await createQoderDriver('cn', {
      resolveNativeIdentity: async () => identity,
    }).checkin(makeCred('cn'), fn, NOW);
    expect(res).toMatchObject({ ok: false, outcome: 'unsupported', code: 'checkin_not_available' });
    expect(res.message).not.toContain('Native Qoder identity component');
    expect(calls[0]!.headers['cosy-machineid']).toBe(deriveQoderId('uid-q-1', 'machine'));
    expect(calls[0]!.headers['cosy-machinetoken']).toBe('mt-secret');
    expect(calls[0]!.headers['cosy-machinetype']).toBe('type-1');
    expect(calls[0]!.headers['cosy-machinecode']).toBe('code-1');
    expect(calls[0]!.headers['cosy-machineos']).toBe('x86_64_win32');
    expect(calls[0]!.headers['cosy-machinehostname']).toBe('DESKTOP-QODER');
  });

  it('uses the global host and adds the native identity hint when no daily campaign is visible', async () => {
    const { fn, calls } = makeFetch(() => json({ campaigns: [] }));
    const driver = createQoderDriver('global', { resolveNativeIdentity: async () => null });
    const res = await driver.checkin(makeCred('global'), fn, NOW);
    expect(res).toMatchObject({ ok: false, outcome: 'unsupported', code: 'checkin_not_available' });
    expect(res.message).toContain('Native Qoder identity component');
    expect(calls[0]!.url).toBe('https://openapi.qoder.sh/sash/api/v1/me/campaigns');
    expect(calls[0]!.headers.Origin).toBe('https://qoder.com');
    expect(Object.keys(calls[0]!.headers).some((k) => k.toLowerCase().startsWith('cosy-machine'))).toBe(false);
  });

  it('maps claimed, out-of-stock, and locked daily campaigns without claiming', async () => {
    const runCase = async (overrides: Record<string, unknown>) => {
      const { fn, calls } = makeFetch(() => json({ campaigns: [makeCampaign(overrides)] }));
      const res = await createQoderDriver('cn', { resolveNativeIdentity: async () => null }).checkin(
        makeCred('cn'),
        fn,
        NOW,
      );
      return { res, calls };
    };
    const already = await runCase({ claimStatus: 'CLAIMED', actionType: 'VIEW_DETAILS' });
    expect(already.res).toMatchObject({ ok: true, outcome: 'already_checked_in', code: 'already_claimed' });
    expect(already.calls).toHaveLength(1);

    const pending = await runCase({
      claimStatus: 'UNAVAILABLE',
      unavailableReason: 'REDEMPTION_CODE_OUT_OF_STOCK',
    });
    expect(pending.res).toMatchObject({ ok: false, outcome: 'fatal', code: 'out_of_stock' });
    expect(pending.calls).toHaveLength(1);

    const locked = await runCase({
      claimStatus: 'UNAVAILABLE',
      unavailableReason: 'ACHIEVEMENT_NOT_COMPLETED',
    });
    expect(locked.res).toMatchObject({ ok: false, outcome: 'fatal', code: 'achievement_not_completed' });
    expect(locked.calls).toHaveLength(1);
  });

  it('falls back to legacy check-in after two 404 campaign responses, then claims and rechecks success:false', async () => {
    let phase: 'first' | 'second' = 'first';
    let recheckDone = false;
    let legacyStatus = 0;
    const { fn, calls } = makeFetch((call) => {
      if (call.url.endsWith(QODER_API_PATHS.campaigns)) return json({}, 404);
      if (call.url.endsWith(QODER_API_PATHS.checkinStatus)) {
        legacyStatus += 1;
        if (phase === 'second' && recheckDone) return json({ status: 'CLAIMED', lastClaimedAt: NOW_SEC });
        return json({ status: 'CLAIMABLE', lastClaimedAt: 0 });
      }
      if (call.url.endsWith(QODER_API_PATHS.checkinClaim)) {
        if (phase === 'second') {
          recheckDone = true;
          return json({ success: false });
        }
        return json({ success: true, rewardCredits: 15 });
      }
      throw new Error(`unexpected url ${call.url}`);
    });
    const driver = createQoderDriver('cn', { resolveNativeIdentity: async () => null });

    const res = await driver.checkin(makeCred('cn'), fn, NOW);
    expect(res).toMatchObject({
      ok: true,
      outcome: 'checked_in_now',
      code: 'claimed_legacy',
      dailyCredit: 15,
      todayCredit: 15,
    });
    expect(calls.map((c) => c.url)).toEqual([
      'https://openapi.qoder.com.cn/sash/api/v1/me/campaigns',
      'https://openapi.qoder.com.cn/sash/api/v1/me/campaigns',
      'https://openapi.qoder.com.cn/sash/api/v1/me/daily-check-in/status',
      'https://openapi.qoder.com.cn/sash/api/v1/me/daily-check-in/claim',
    ]);
    expect(calls[2]!.headers['User-Agent']).toBe('QoderWork/1.1.64');
    expect(calls[3]!.method).toBe('POST');
    expect(calls[3]!.body).toBe('{}');
    expect(legacyStatus).toBe(1);

    // success:false triggers one status recheck; CLAIMED today => already_checked_in.
    const callsStart = calls.length;
    phase = 'second';
    const retried = await driver.checkin(makeCred('cn'), fn, NOW);
    expect(retried).toMatchObject({ ok: true, outcome: 'already_checked_in', code: 'already_claimed' });
    expect(calls.length - callsStart).toBe(5);
  });

  it('maps legacy status already/disabled and failed recheck', async () => {
    const legacyFetch = (status: string, lastClaimedAt: number) =>
      makeFetch((call) => {
        if (call.url.endsWith(QODER_API_PATHS.campaigns)) return json({}, 404);
        if (call.url.endsWith(QODER_API_PATHS.checkinStatus)) return json({ status, lastClaimedAt });
        if (call.url.endsWith(QODER_API_PATHS.checkinClaim)) return json({ success: false });
        throw new Error(`unexpected url ${call.url}`);
      });
    const driver = createQoderDriver('cn', { resolveNativeIdentity: async () => null });

    const today = legacyFetch('CLAIMED', NOW_SEC);
    expect(await driver.checkin(makeCred('cn'), today.fn, NOW)).toMatchObject({
      ok: true,
      outcome: 'already_checked_in',
      code: 'already_claimed',
    });
    expect(today.calls.some((c) => c.url.endsWith(QODER_API_PATHS.checkinClaim))).toBe(false);

    const disabled = legacyFetch('INACTIVE', 0);
    expect(await driver.checkin(makeCred('cn'), disabled.fn, NOW)).toMatchObject({
      ok: false,
      outcome: 'unsupported',
      code: 'checkin_disabled',
    });

    const failed = legacyFetch('CLAIMABLE', 0);
    expect(await driver.checkin(makeCred('cn'), failed.fn, NOW)).toMatchObject({
      ok: false,
      outcome: 'fatal',
      code: 'legacy_claim_failed',
    });
  });

  it('maps campaign and claim HTTP/network failures', async () => {
    const driver = createQoderDriver('cn', { resolveNativeIdentity: async () => null });
    const cred = makeCred('cn');

    const cases: Array<{ handler: (call: FetchCall) => { status?: number; text: string }; expected: Record<string, unknown> }> = [
      { handler: () => json({}, 401), expected: { outcome: 'auth_required', code: 'auth_required' } },
      { handler: () => json({}, 500), expected: { outcome: 'retryable', code: 'http_500' } },
      { handler: () => ({ status: 200, text: 'not json' }), expected: { outcome: 'fatal', code: 'campaigns_invalid_json' } },
    ];
    for (const c of cases) {
      const { fn } = makeFetch(c.handler);
      expect(await driver.checkin(cred, fn, NOW)).toMatchObject({ ok: false, ...c.expected });
    }
    const net = makeFetch(() => {
      throw new Error('offline');
    });
    expect(await driver.checkin(cred, net.fn, NOW)).toMatchObject({
      ok: false,
      outcome: 'retryable',
      code: 'network_error',
    });

    const claimCases: Array<{ reply: { status?: number; text: string }; expected: Record<string, unknown> }> = [
      { reply: json({}, 409), expected: { ok: true, outcome: 'already_checked_in', code: 'already_claimed' } },
      { reply: json({}, 401), expected: { ok: false, outcome: 'auth_required', code: 'auth_required' } },
      { reply: json({}, 500), expected: { ok: false, outcome: 'retryable', code: 'http_500' } },
      {
        reply: json({ errorCode: 'ALREADY_CLAIMED' }, 400),
        expected: { ok: true, outcome: 'already_checked_in', code: 'already_claimed' },
      },
      { reply: json({ errorCode: 'NOPE' }, 400), expected: { ok: false, outcome: 'fatal', code: 'claim_http_400' } },
      { reply: { status: 200, text: 'bad' }, expected: { ok: false, outcome: 'fatal', code: 'invalid_json' } },
      { reply: json({ status: 'BLOCKED' }), expected: { ok: false, outcome: 'fatal', code: 'blocked_same_person' } },
    ];
    for (const c of claimCases) {
      const { fn } = makeFetch((call) => {
        if (call.url.endsWith(QODER_API_PATHS.campaigns)) {
          return json({ campaigns: [makeCampaign()] });
        }
        return c.reply;
      });
      expect(await driver.checkin(cred, fn, NOW)).toMatchObject(c.expected);
    }
  });

  it('rejects cross-region credentials and fetches quota + plan through region OpenAPI headers', async () => {
    const driver = createQoderDriver('cn', { resolveNativeIdentity: async () => null });
    expect(
      await driver.checkin(makeCred('global'), async () => json({}), NOW),
    ).toMatchObject({ ok: false, outcome: 'fatal', code: 'credential_region_mismatch' });
    await expect(driver.fetchQuota(makeCred('global'), async () => json({}), NOW)).rejects.toMatchObject({
      code: 'credential_region_mismatch',
    });

    const { fn, calls } = makeFetch((call) => {
      if (call.url.endsWith(QODER_API_PATHS.quotaUsage)) {
        return json({ userQuota: { remaining: 40, total: 100, used: 60 } });
      }
      if (call.url.endsWith(QODER_API_PATHS.userPlan)) return json({ data: { planName: 'Pro Plan' } });
      throw new Error(`unexpected url ${call.url}`);
    });
    const quota = await driver.fetchQuota(makeCred('cn'), fn, NOW);
    expect(quota).toEqual({ remaining: 40, total: 100, used: 60, planName: 'Pro Plan', updatedAt: NOW });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      url: 'https://openapi.qoder.com.cn/api/v2/quota/usage',
      method: 'GET',
    });
    expect(calls[0]!.headers['User-Agent']).toBe('QoderWork/1.1.64');
    expect(calls[0]!.headers.Authorization).toBe('Bearer dt-synthetic-token');
    expect(calls[0]!.headers.Origin).toBe('https://qoder.com.cn');

    const globalFetch = makeFetch((call) => {
      if (call.url.endsWith(QODER_API_PATHS.quotaUsage)) {
        return json({ userQuota: { remaining: 1, total: 2, used: 1 } });
      }
      return json({ planName: 'Global' });
    });
    const globalDriver = createQoderDriver('global', {
      resolveNativeIdentity: async () => null,
      fetchPlan: false,
    });
    const globalQuota = await globalDriver.fetchQuota(makeCred('global'), globalFetch.fn, NOW);
    expect(globalQuota).toEqual({ remaining: 1, total: 2, used: 1, updatedAt: NOW });
    expect(globalFetch.calls[0]!.url).toBe('https://openapi.qoder.sh/api/v2/quota/usage');
    expect(globalFetch.calls[0]!.headers['User-Agent']).toBe('Qoder/1.1.64');
    expect(globalFetch.calls).toHaveLength(1);

    const errorFetch = (status: number, body: unknown = {}): ProviderFetch => {
      const text = JSON.stringify(body);
      return async () => ({ status, text: async () => text });
    };
    for (const [status, code] of [
      [401, 'auth_required'],
      [500, 'http_500'],
    ] as const) {
      await expect(
        driver.fetchQuota(makeCred('cn'), errorFetch(status), NOW),
      ).rejects.toMatchObject({ code });
    }
    await expect(
      driver.fetchQuota(
        makeCred('cn'),
        async () => ({ status: 200, text: async () => 'nope' }),
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'invalid_quota_json' });
    await expect(
      driver.fetchQuota(
        makeCred('cn'),
        async () => {
          throw new Error('offline');
        },
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'network_error' });
  });

  it('uses Asia/Shanghai business dates in both regions', () => {
    const instant = Date.parse('2026-12-18T17:00:00Z');
    expect(createQoderDriver('cn').getBizDate(instant)).toBe('2026-12-19');
    expect(createQoderDriver('global').getBizDate(instant)).toBe('2026-12-19');
    expect(QODER_REGION_PROFILES.cn.website).toBe('https://qoder.com.cn');
    expect(QODER_REGION_PROFILES.global.website).toBe('https://qoder.com');
  });
});
