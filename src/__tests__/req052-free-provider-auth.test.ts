import { afterEach, describe, expect, it, vi } from 'vitest';
import * as http from 'node:http';
import {
  FREE_PROVIDER_BLUEPRINTS,
  findFreeProviderBlueprint,
} from '../hub/freeProviderCatalog';
import { FreeProviderAuthManager } from '../hub/freeProviderAuth';
import type { FreeProviderAuthDeps, FreeAuthPublicSession } from '../hub/freeProviderAuth';
import { PROVIDER_LOGIN_URLS } from '../hub/iconResolver';

const managers: FreeProviderAuthManager[] = [];
const originalFetch = globalThis.fetch;

afterEach(() => {
  while (managers.length) managers.pop()!.dispose();
  globalThis.fetch = originalFetch;
});

function makeManager(overrides: Partial<FreeProviderAuthDeps> = {}): FreeProviderAuthManager {
  const manager = new FreeProviderAuthManager({
    verifyKey: vi.fn(async () => ({
      ok: true,
      models: [{ id: 'model-a', contextWindow: 128000, isFree: true }],
    })),
    enroll: vi.fn(async () => ({ ok: true })),
    ...overrides,
  });
  managers.push(manager);
  return manager;
}

function httpGet(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('REQ-052 free provider auth metadata', () => {
  it('all 19 blueprints have authSpec with https consoleUrl, >=2 steps, and expected kinds', () => {
    expect(FREE_PROVIDER_BLUEPRINTS).toHaveLength(19);
    for (const bp of FREE_PROVIDER_BLUEPRINTS) {
      const spec = bp.authSpec;
      expect(spec, `${bp.id} missing authSpec`).toBeTruthy();
      expect(spec!.consoleUrl.startsWith('https://')).toBe(true);
      expect(spec!.consoleUrl).toBe(PROVIDER_LOGIN_URLS[bp.id]);
      expect(Array.isArray(spec!.steps)).toBe(true);
      expect(spec!.steps.length).toBeGreaterThanOrEqual(2);
      expect(spec!.steps.length).toBeLessThanOrEqual(3);
      for (const step of spec!.steps) {
        expect(step.trim().length).toBeGreaterThan(0);
        expect(step).not.toMatch(/<[^>]*>/);
      }
    }

    const openrouter = findFreeProviderBlueprint('openrouter_free')!;
    expect(openrouter.authSpec!.kind).toBe('oauth_pkce_loopback');
    expect(openrouter.authSpec!.pkce).toEqual({
      authUrl: 'https://openrouter.ai/auth',
      tokenUrl: 'https://openrouter.ai/api/v1/auth/keys',
      callbackPath: '/callback',
    });

    const cloudflare = findFreeProviderBlueprint('cloudflare_workers_ai')!;
    expect(cloudflare.authSpec!.kind).toBe('guided_template_console');
    const accountField = cloudflare.authSpec!.extraFields?.find((f) => f.key === 'accountId');
    expect(accountField).toBeTruthy();
    expect(accountField!.label).toContain('Cloudflare');
    expect(new RegExp(accountField!.pattern).test('0123456789abcdef0123456789ABCDEF')).toBe(true);
    expect(new RegExp(accountField!.pattern).test('not-a-valid-id')).toBe(false);

    const guidedIds = FREE_PROVIDER_BLUEPRINTS.map((b) => b.id).filter(
      (id) => id !== 'openrouter_free' && id !== 'cloudflare_workers_ai',
    );
    expect(guidedIds).toHaveLength(17);
    for (const id of guidedIds) {
      expect(findFreeProviderBlueprint(id)!.authSpec!.kind).toBe('guided_console');
    }
  });
});

describe('REQ-052 FreeProviderAuthManager', () => {
  it('OpenRouter start builds PKCE openUrl, enforces single-flight, and hides verifier/key fields', async () => {
    const manager = makeManager();
    const first = await manager.start('openrouter_free');
    expect(first.ok).toBe(true);
    expect(first.session?.phase).toBe('awaiting_user');
    expect(first.session?.promptUser).toBe(true);
    expect(first.session?.kind).toBe('oauth_pkce_loopback');
    expect(first.openUrl?.startsWith('https://openrouter.ai/auth?')).toBe(true);

    const url = new URL(first.openUrl!);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBeTruthy();
    const callbackUrl = url.searchParams.get('callback_url')!;
    expect(callbackUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(first.openUrl).toContain(`callback_url=${encodeURIComponent(callbackUrl)}`);

    const same = await manager.start('openrouter_free');
    expect(same.ok).toBe(true);
    expect(same.session?.sessionId).toBe(first.session?.sessionId);
    expect(same.openUrl).toBe(first.openUrl);

    const other = await manager.start('groq_free');
    expect(other.ok).toBe(false);
    expect(other.errorCode).toBe('auth_busy');
    expect(other.session?.sessionId).toBe(first.session?.sessionId);

    const serialized = JSON.stringify(manager.getPublicSession());
    expect(serialized).not.toContain('verifier');
    expect(serialized).not.toContain('code_verifier');
    expect(serialized).not.toContain('apiKey');
    expect(serialized).not.toContain('pkceVerifier');
    expect(serialized).not.toContain('server');
    expect(manager.getOpenUrl()?.startsWith('https://openrouter.ai/auth?')).toBe(true);

    const cancelled = manager.cancel(first.session!.sessionId);
    expect(cancelled.ok).toBe(true);
    expect(cancelled.session?.phase).toBe('cancelled');
  });

  it('rejects unknown providers with auth_not_supported', async () => {
    const manager = makeManager();
    const result = await manager.start('not_a_real_provider');
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('auth_not_supported');
  });

  it('guided groq flow validates key, enrolls, sanitizes failures, and allows retry', async () => {
    const testKey = 'gsk-test-super-secret-key-123';
    const verifyKey = vi.fn(async () => ({
      ok: true,
      models: [{ id: 'm1', contextWindow: 131072, isFree: true }],
    }));
    const enroll = vi.fn(async () => ({ ok: true }));
    const manager = makeManager({ verifyKey, enroll });

    const started = await manager.start('groq_free');
    expect(started.ok).toBe(true);
    expect(started.openUrl).toBe('https://console.groq.com/keys');
    expect(started.session?.kind).toBe('guided_console');
    const sessionId = started.session!.sessionId;

    const missing = await manager.submitManual(sessionId, {});
    expect(missing.ok).toBe(false);
    expect(missing.errorCode).toBe('api_key_required');
    expect(missing.session?.phase).toBe('awaiting_user');

    const enrolled = await manager.submitManual(sessionId, { apiKey: `  ${testKey}  ` });
    expect(enrolled.ok).toBe(true);
    expect(enrolled.session?.phase).toBe('enrolled');
    expect(enrolled.session?.promptUser).toBe(false);
    expect(enrolled.session?.modelCount).toBe(1);
    expect(verifyKey).toHaveBeenCalledTimes(1);
    expect(verifyKey.mock.calls[0][0]).toMatchObject({
      providerId: 'groq_free',
      baseUrl: 'https://api.groq.com/openai/v1',
      apiFormat: 'openai',
      apiKey: testKey,
    });
    expect(enroll).toHaveBeenCalledTimes(1);
    expect(enroll.mock.calls[0][0]).toMatchObject({
      providerId: 'groq_free',
      apiKey: testKey,
      label: 'Groq (Free)',
    });
    expect(JSON.stringify(enrolled.session)).not.toContain(testKey);
    expect(JSON.stringify(manager.getPublicSession())).not.toContain(testKey);

    // Verify failure: sanitized, no enroll, retry allowed and succeeds.
    const verifyFail = vi.fn(async () => ({
      ok: false,
      errorCode: 'upstream_401',
      errorMessage: `bad key ${testKey}`,
    }));
    const enrollFail = vi.fn(async () => ({ ok: true }));
    const manager2 = makeManager({ verifyKey: verifyFail, enroll: enrollFail });
    const start2 = await manager2.start('groq_free');
    const sessionId2 = start2.session!.sessionId;
    const failed = await manager2.submitManual(sessionId2, { apiKey: testKey });
    expect(failed.ok).toBe(false);
    expect(failed.errorCode).toBe('verify_failed');
    expect(failed.session?.phase).toBe('failed');
    expect(failed.session?.promptUser).toBe(true);
    expect(failed.session?.errorMessage).toBeTruthy();
    expect(failed.session?.errorMessage).not.toContain(testKey);
    expect(JSON.stringify(failed.session)).not.toContain(testKey);
    expect(enrollFail).not.toHaveBeenCalled();

    verifyFail.mockImplementationOnce(async () => ({
      ok: true,
      models: [{ id: 'm1', contextWindow: 131072, isFree: true }],
    }));
    const retried = await manager2.submitManual(sessionId2, { apiKey: testKey });
    expect(retried.ok).toBe(true);
    expect(retried.session?.phase).toBe('enrolled');
    expect(enrollFail).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(retried.session)).not.toContain(testKey);
  });

  it('cloudflare validates/normalizes accountId and replaces baseUrl template', async () => {
    const key = 'cf-test-secret-key-456';
    const accountUpper = '0123456789ABCDEF0123456789ABCDEF';
    const verifyKey = vi.fn(async () => ({
      ok: true,
      models: [{ id: '@cf/model', contextWindow: 128000, isFree: true }],
    }));
    const enroll = vi.fn(async () => ({ ok: true }));
    const manager = makeManager({ verifyKey, enroll });

    const started = await manager.start('cloudflare_workers_ai');
    expect(started.ok).toBe(true);
    expect(started.session?.kind).toBe('guided_template_console');
    expect(started.session?.extraFields?.some((f) => f.key === 'accountId')).toBe(true);
    const sessionId = started.session!.sessionId;

    const missing = await manager.submitManual(sessionId, { apiKey: key });
    expect(missing.ok).toBe(false);
    expect(missing.errorCode).toBe('account_id_invalid');
    expect(missing.session?.phase).toBe('awaiting_user');

    const short = await manager.submitManual(sessionId, { apiKey: key, accountId: 'abc123' });
    expect(short.ok).toBe(false);
    expect(short.errorCode).toBe('account_id_invalid');
    expect(short.session?.phase).toBe('awaiting_user');
    expect(verifyKey).not.toHaveBeenCalled();

    const ok = await manager.submitManual(sessionId, { apiKey: key, accountId: ` ${accountUpper} ` });
    expect(ok.ok).toBe(true);
    expect(ok.session?.phase).toBe('enrolled');
    const lower = accountUpper.toLowerCase();
    expect(verifyKey).toHaveBeenCalledTimes(1);
    expect(verifyKey.mock.calls[0][0]).toMatchObject({
      providerId: 'cloudflare_workers_ai',
      baseUrl: `https://api.cloudflare.com/client/v4/accounts/${lower}/ai/v1`,
      accountId: lower,
    });
    expect(enroll).toHaveBeenCalledTimes(1);
    expect(enroll.mock.calls[0][0].baseUrl).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${lower}/ai/v1`,
    );
    expect(enroll.mock.calls[0][0].accountId).toBe(lower);
  });

  it('PKCE callback exchanges code via fetch, enrolls secret, sanitizes output, closes server', async () => {
    const secret = 'sk-or-test-secret-xyz';
    const verifyKey = vi.fn(async () => ({
      ok: true,
      models: [{ id: 'deepseek/deepseek-r1:free', contextWindow: 163840, isFree: true }],
    }));
    const enroll = vi.fn(async () => ({ ok: true }));
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({ key: secret }),
    }));
    const manager = makeManager({
      verifyKey,
      enroll,
      fetch: fetchMock as unknown as typeof fetch,
    });

    const started = await manager.start('openrouter_free');
    expect(started.ok).toBe(true);
    const openUrl = new URL(started.openUrl!);
    const callbackUrl = openUrl.searchParams.get('callback_url')!;

    const res = await httpGet(`${callbackUrl}?code=test-auth-code-123`);
    expect(res.status).toBe(200);
    expect(res.body).not.toContain('<script');
    expect(res.body).not.toContain(secret);

    await waitFor(() => manager.getPublicSession()?.phase === 'enrolled');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [tokenUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(tokenUrl).toBe('https://openrouter.ai/api/v1/auth/keys');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    const body = JSON.parse(String(init.body));
    expect(body.code).toBe('test-auth-code-123');
    expect(body.code_challenge_method).toBe('S256');
    expect(typeof body.code_verifier).toBe('string');
    expect(body.code_verifier.length).toBeGreaterThanOrEqual(32);

    expect(verifyKey).toHaveBeenCalledTimes(1);
    expect(verifyKey.mock.calls[0][0]).toMatchObject({
      providerId: 'openrouter_free',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiFormat: 'openai',
      apiKey: secret,
    });
    expect(enroll).toHaveBeenCalledTimes(1);
    expect(enroll.mock.calls[0][0].apiKey).toBe(secret);

    const publicSession = manager.getPublicSession();
    expect(publicSession?.phase).toBe('enrolled');
    expect(publicSession?.modelCount).toBe(1);
    const serialized = JSON.stringify(publicSession);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('test-auth-code-123');
    expect(serialized).not.toContain(body.code_verifier);
    expect(serialized).not.toContain('verifier');

    // Second request must fail once the loopback server is closed.
    await expect(httpGet(`${callbackUrl}?code=again`)).rejects.toBeTruthy();
  });

  it('cancel transitions to cancelled and timeout fires timed_out onChange; dispose blocks callbacks', async () => {
    const events: Array<FreeAuthPublicSession | null> = [];
    const manager = makeManager({ onChange: (s) => events.push(s) });
    const started = await manager.start('groq_free');
    const cancelled = manager.cancel(started.session!.sessionId);
    expect(cancelled.ok).toBe(true);
    expect(cancelled.session?.phase).toBe('cancelled');
    expect(cancelled.session?.promptUser).toBe(false);

    const badCancel = manager.cancel('does-not-exist');
    expect(badCancel.ok).toBe(false);
    expect(badCancel.errorCode).toBe('session_not_found');

    const timeoutEvents: Array<FreeAuthPublicSession | null> = [];
    const shortManager = makeManager({
      timeoutMs: 60,
      onChange: (s) => timeoutEvents.push(s),
    });
    const shortStart = await shortManager.start('groq_free');
    expect(shortStart.session?.phase).toBe('awaiting_user');
    await waitFor(() => shortManager.getPublicSession()?.phase === 'timed_out');
    const timedOut = shortManager.getPublicSession();
    expect(timedOut?.phase).toBe('timed_out');
    expect(timedOut?.promptUser).toBe(false);
    expect(timeoutEvents.some((e) => e?.phase === 'timed_out')).toBe(true);

    const disposeEvents: Array<FreeAuthPublicSession | null> = [];
    const disposeManager = makeManager({
      timeoutMs: 40,
      onChange: (s) => disposeEvents.push(s),
    });
    await disposeManager.start('groq_free');
    disposeManager.dispose();
    const countAfterDispose = disposeEvents.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(disposeEvents.length).toBe(countAfterDispose);
    expect(disposeManager.getPublicSession()).toBeNull();
    const afterDispose = await disposeManager.start('groq_free');
    expect(afterDispose.ok).toBe(false);
  });
});
