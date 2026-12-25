import { afterEach, describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { handleHubRequest, type HubRoutesOptions } from '../hub/httpRoutes';
import { FreeProviderAuthManager, type FreeProviderAuthDeps } from '../hub/freeProviderAuth';

const managers: FreeProviderAuthManager[] = [];

afterEach(() => {
  while (managers.length) managers.pop()!.dispose();
  vi.restoreAllMocks();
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

function makeOptions(manager?: FreeProviderAuthManager | null, extra: Record<string, unknown> = {}): HubRoutesOptions {
  return {
    store: {
      getPublicSnapshot: () => ({ version: 1, state: {}, providers: [], tiers: {}, cliReady: false }),
      getEffectiveState: () => ({}),
      getState: () => ({}),
      getWorkbuddyActiveSource: () => undefined,
    } as any,
    tasks: {} as any,
    quota: {} as any,
    token: 'test-token',
    instance: 'test',
    ...(manager !== undefined ? { freeProviderAuth: manager } : {}),
    ...extra,
  };
}

async function callHub(
  options: HubRoutesOptions,
  method: string,
  pathname: string,
  body?: unknown,
  opts: { token?: string; auth?: boolean } = {},
): Promise<{ status: number; json: any; text: string }> {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const req: any = Readable.from(payload ? [Buffer.from(payload)] : []);
  req.method = method;
  req.url = pathname;
  req.headers = {
    ...(opts.auth === false ? {} : { authorization: `Bearer ${opts.token ?? 'test-token'}` }),
    'content-type': 'application/json',
  };
  let status = 0;
  let text = '';
  const res: any = {
    writableEnded: false,
    destroyed: false,
    writeHead(code: number) {
      status = code;
      return this;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) text += String(chunk);
      this.writableEnded = true;
    },
    on() {
      return this;
    },
    once() {
      return this;
    },
  };
  handleHubRequest(req, res, options);
  const started = Date.now();
  while (!res.writableEnded && Date.now() - started < 5000) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  let json: any;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status, json, text };
}

describe('REQ-052 free-provider auth HTTP integration', () => {
  it('requires Bearer auth and returns null status when idle', async () => {
    const manager = makeManager();
    const options = makeOptions(manager);

    const unauth = await callHub(options, 'GET', '/_hub/free-pool/auth/status', undefined, {
      auth: false,
    });
    expect(unauth.status).toBe(401);

    const status = await callHub(options, 'GET', '/_hub/free-pool/auth/status');
    expect(status.status).toBe(200);
    expect(status.json).toMatchObject({ ok: true, session: null });

    const unavailable = await callHub(makeOptions(), 'GET', '/_hub/free-pool/auth/status');
    expect(unavailable.status).toBe(503);
    expect(unavailable.json).toMatchObject({ ok: false, error: 'free_auth_unavailable' });
  });

  it('starts a guided groq session with console openUrl and no secret fields', async () => {
    const manager = makeManager();
    const options = makeOptions(manager);

    const started = await callHub(options, 'POST', '/_hub/free-pool/auth/start', {
      providerId: 'groq_free',
    });
    expect(started.status).toBe(200);
    expect(started.json.ok).toBe(true);
    expect(started.json.openUrl).toBe('https://console.groq.com/keys');
    expect(started.json.session).toMatchObject({
      providerId: 'groq_free',
      phase: 'awaiting_user',
      promptUser: true,
    });
    expect(started.text).not.toMatch(/apiKey|verifier|code_verifier|pkceVerifier/);
  });

  it('submits keys, maps verify/enroll results, and never echoes apiKey', async () => {
    const testKey = 'gsk-test-super-secret-key-123';
    const verifyKey = vi.fn(async () => ({
      ok: true,
      models: [{ id: 'llama-3.3-70b-versatile', contextWindow: 131072, isFree: true }],
    }));
    const enroll = vi.fn(async () => ({ ok: true }));
    const manager = makeManager({ verifyKey, enroll });
    const options = makeOptions(manager);

    const started = await callHub(options, 'POST', '/_hub/free-pool/auth/start', {
      providerId: 'groq_free',
    });
    const sessionId = started.json.session.sessionId;

    const missing = await callHub(options, 'POST', '/_hub/free-pool/auth/submit', { sessionId });
    expect(missing.status).toBe(400);
    expect(missing.json).toMatchObject({ ok: false, error: 'api_key_required' });
    expect(verifyKey).not.toHaveBeenCalled();

    const enrolled = await callHub(options, 'POST', '/_hub/free-pool/auth/submit', {
      sessionId,
      apiKey: `  ${testKey}  `,
    });
    expect(enrolled.status).toBe(200);
    expect(enrolled.json.ok).toBe(true);
    expect(enrolled.json.session).toMatchObject({ phase: 'enrolled', promptUser: false });
    expect(verifyKey).toHaveBeenCalledTimes(1);
    expect(enroll).toHaveBeenCalledTimes(1);
    expect(enrolled.text).not.toContain(testKey);

    const failKey = 'gsk-test-another-secret-key-456';
    const failManager = makeManager({
      verifyKey: vi.fn(async () => ({
        ok: false,
        errorCode: 'upstream_401',
        errorMessage: `bad key ${failKey}`,
      })),
    });
    const failOptions = makeOptions(failManager);
    const failStart = await callHub(failOptions, 'POST', '/_hub/free-pool/auth/start', {
      providerId: 'groq_free',
    });
    const failed = await callHub(failOptions, 'POST', '/_hub/free-pool/auth/submit', {
      sessionId: failStart.json.session.sessionId,
      apiKey: failKey,
    });
    expect(failed.status).toBe(422);
    expect(failed.json).toMatchObject({ ok: false, error: 'verify_failed' });
    expect(failed.json.session).toMatchObject({ phase: 'failed', promptUser: true });
    expect(failed.text).not.toContain(failKey);
  });

  it('cancels an active session', async () => {
    const manager = makeManager();
    const options = makeOptions(manager);

    const started = await callHub(options, 'POST', '/_hub/free-pool/auth/start', {
      providerId: 'groq_free',
    });
    const cancelled = await callHub(options, 'POST', '/_hub/free-pool/auth/cancel', {
      sessionId: started.json.session.sessionId,
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.json.ok).toBe(true);
    expect(cancelled.json.session).toMatchObject({ phase: 'cancelled', promptUser: false });

    const notFound = await callHub(options, 'POST', '/_hub/free-pool/auth/cancel', {
      sessionId: 'missing-session-id',
    });
    expect(notFound.status).toBe(404);
  });

  it('exposes sanitized freeAuthSession on GET /_hub/state while a session exists', async () => {
    const testKey = 'gsk-state-secret-key-789';
    const verifyKey = vi.fn(async () => ({
      ok: true,
      models: [{ id: 'model-a', contextWindow: 131072, isFree: true }],
    }));
    const enroll = vi.fn(async () => ({ ok: true }));
    const manager = makeManager({ verifyKey, enroll });
    const options = makeOptions(manager);

    const started = await callHub(options, 'POST', '/_hub/free-pool/auth/start', {
      providerId: 'groq_free',
    });
    await callHub(options, 'POST', '/_hub/free-pool/auth/submit', {
      sessionId: started.json.session.sessionId,
      apiKey: testKey,
    });

    const state = await callHub(options, 'GET', '/_hub/state');
    expect(state.status).toBe(200);
    expect(state.json.freeAuthSession).toMatchObject({
      sessionId: started.json.session.sessionId,
      providerId: 'groq_free',
      phase: 'enrolled',
    });
    expect(state.text).not.toContain(testKey);
    expect(state.text).not.toMatch(/verifier|code_verifier|pkceVerifier/);
  });

  it('returns PKCE openUrl for openrouter_free without verifier or code', async () => {
    const manager = makeManager();
    const options = makeOptions(manager);

    const started = await callHub(options, 'POST', '/_hub/free-pool/auth/start', {
      providerId: 'openrouter_free',
    });
    expect(started.status).toBe(200);
    expect(started.json.ok).toBe(true);
    expect(typeof started.json.openUrl).toBe('string');
    expect(started.json.openUrl.startsWith('https://openrouter.ai/auth?')).toBe(true);
    expect(started.json.openUrl).toContain('code_challenge_method=S256');
    expect(started.text).not.toContain('code_verifier');
    expect(started.text).not.toContain('verifier');
    expect(started.json.session).toMatchObject({
      providerId: 'openrouter_free',
      kind: 'oauth_pkce_loopback',
      phase: 'awaiting_user',
      promptUser: true,
    });
  });
});
