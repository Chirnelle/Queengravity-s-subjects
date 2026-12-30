import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { HubStateStore } from '../hub/stateStore';
import { handleHubRequest } from '../hub/httpRoutes';
import { findFreeProviderBlueprint, FREE_PROVIDER_BLUEPRINTS } from '../hub/freeProviderCatalog';
import {
  FREE_PROVIDER_ENV_VARS,
  parseFreeProviderOnboardingInput,
  runFreeProviderAutoOnboard,
  type FreeProviderOnboardDeps,
} from '../hub/freeProviderOnboarding';
import { resolveProviderApiKeys } from '../hub/config';
import {
  hudProviderMatchesFreeBlueprint,
  renderOverviewPanel,
} from '../hud/overviewPanel';
import { getProviderLoginUrl } from '../hub/iconResolver';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks();
});

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hub-free-onboard-'));
  roots.push(root);
  const hubDir = path.join(root, 'hub');
  mkdirSync(hubDir, { recursive: true });
  const store = new HubStateStore({ dataDir: root, watch: false } as any);
  return { root, hubDir, store };
}

function makeDiscover(models: Array<{ id: string; context_window?: number; is_free?: boolean }> = [
  { id: 'model-a', context_window: 128000, is_free: true },
  { id: 'model-b', context_window: 64000, is_free: true },
]) {
  return vi.fn(async (_params: any, _deps?: any) => ({
    ok: true,
    models: models.map((m) => ({
      id: m.id,
      context_window: m.context_window ?? 131072,
      is_free: m.is_free ?? true,
    })),
    resolvedFormat: 'openai',
    hasPricing: false,
    warnings: [],
  }));
}

function providerById(store: HubStateStore, id: string) {
  return store.getConfigs().providers.providers.find((p) => p.id === id);
}

function apiKeyOf(provider: any): string | undefined {
  if (!provider) return undefined;
  return resolveProviderApiKeys(provider, { env: {} })[0]?.apiKey;
}

async function callHub(
  store: HubStateStore,
  hubDir: string,
  method: string,
  pathname: string,
  body?: unknown,
  extra: Record<string, unknown> = {},
  token = 'test-token',
  auth = true,
): Promise<{ status: number; json: any; text: string }> {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const req: any = Readable.from(payload ? [Buffer.from(payload)] : []);
  req.method = method;
  req.url = pathname;
  req.headers = {
    ...(auth ? { authorization: `Bearer ${token}` } : {}),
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
  handleHubRequest(req, res, {
    store,
    tasks: { getBusyChannels: () => [], abortTask: vi.fn() } as any,
    quota: {} as any,
    token: 'test-token',
    instance: 'test',
    hubDir,
    ...extra,
  });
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

describe('REQ-063 — free-provider catalog matching and input parsing', () => {
  it('matches blueprint aliases such as opencode-go without matching keyless opencode', () => {
    expect(findFreeProviderBlueprint('opencode-go')?.id).toBe('opencode_go');
    expect(findFreeProviderBlueprint('OpenCode Go')?.id).toBe('opencode_go');
    expect(findFreeProviderBlueprint('OpenRouter (:free)')?.id).toBe('openrouter_free');
    expect(findFreeProviderBlueprint('openrouter')?.id).toBe('openrouter_free');
    expect(findFreeProviderBlueprint('Groq (Free)')?.id).toBe('groq_free');
    expect(findFreeProviderBlueprint('groq')?.id).toBe('groq_free');
    expect(findFreeProviderBlueprint('opencode')).toBeUndefined();
    expect(findFreeProviderBlueprint('unknown-vendor')).toBeUndefined();
    expect(FREE_PROVIDER_BLUEPRINTS).toHaveLength(19);
  });

  it('covers all 19 blueprints for env discovery and never reads GITHUB_TOKEN', () => {
    expect(Object.keys(FREE_PROVIDER_ENV_VARS).sort()).toEqual(
      FREE_PROVIDER_BLUEPRINTS.map((b) => b.id).sort(),
    );
    expect(FREE_PROVIDER_ENV_VARS.github_models).not.toContain('GITHUB_TOKEN');
    expect(FREE_PROVIDER_ENV_VARS.opencode_go).toContain('OPENCODE_API_KEY');
  });

  it('parses lines, CSV and JSON without echoing secrets in errors', () => {
    const raw = [
      '# comment',
      'groq_free=gsk-secret-abc',
      'OpenRouter (:free): sk-or-secret-def',
      'cloudflare_workers_ai,cf-secret-key,0123456789abcdef0123456789abcdef,fast-pool',
    ].join('\n');
    const parsed = parseFreeProviderOnboardingInput(raw);
    expect(parsed.errors).toEqual([]);
    expect(parsed.rows.map((r) => r.blueprintId)).toEqual([
      'groq_free',
      'openrouter_free',
      'cloudflare_workers_ai',
    ]);
    expect(parsed.rows[0]?.apiKey).toBe('gsk-secret-abc');
    expect(parsed.rows[1]?.apiKey).toBe('sk-or-secret-def');
    expect(parsed.rows[2]?.accountId).toBe('0123456789abcdef0123456789abcdef');
    expect(parsed.rows[2]?.group).toBe('fast-pool');
    expect(parsed.secrets).toEqual(
      expect.arrayContaining(['gsk-secret-abc', 'sk-or-secret-def', 'cf-secret-key']),
    );

    const json = parseFreeProviderOnboardingInput(
      JSON.stringify([{ providerId: 'groq_free', apiKey: 'gsk-json-secret' }]),
    );
    expect(json.errors).toEqual([]);
    expect(json.rows[0]?.apiKey).toBe('gsk-json-secret');

    const invalid = parseFreeProviderOnboardingInput('{not-json gsk-secret-zzz');
    expect(invalid.rows).toEqual([]);
    expect(invalid.errors).toEqual(['Invalid JSON input']);
    expect(JSON.stringify(invalid)).not.toContain('gsk-secret-zzz');

    const unknown = parseFreeProviderOnboardingInput('secret-vendor=gsk-secret-unknown');
    expect(unknown.rows).toEqual([]);
    expect(unknown.errors).toEqual(['Row 1: unknown provider']);
    expect(JSON.stringify(unknown.errors)).not.toContain('gsk-secret-unknown');
    expect(JSON.stringify(unknown.errors)).not.toContain('secret-vendor');
  });
});

describe('REQ-063 — runFreeProviderAutoOnboard', () => {
  it('dry-run plans all 19 blueprints using env/input/existing config with priority and no leaks', async () => {
    const { store } = setup();
    store.addProvider({
      id: 'opencode-go',
      label: 'OpenCode Go',
      kind: 'api',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      apiFormat: 'openai',
      apiKey: 'existing-secret-opencode',
      defaultModel: 'glm-5',
      models: [{ id: 'glm-5', context_window: 128000, is_free: true }],
    });
    const discover = makeDiscover();
    const deps: FreeProviderOnboardDeps = {
      store,
      env: {
        GROQ_API_KEY: 'env-groq-secret',
        OPENCODE_API_KEY: 'env-opencode-secret',
        CLOUDFLARE_API_TOKEN: 'env-cf-secret',
      },
      discoverModels: discover as any,
    };

    const beforeCount = store.getConfigs().providers.providers.length;
    const report = await runFreeProviderAutoOnboard({ dryRun: true }, deps);
    expect(report.dryRun).toBe(true);
    expect(report.items).toHaveLength(19);
    expect(discover).not.toHaveBeenCalled();
    expect(store.getConfigs().providers.providers).toHaveLength(beforeCount);

    const groq = report.items.find((i) => i.providerId === 'groq_free')!;
    expect(groq.status).toBe('ready');
    expect(groq.keySource).toBe('env');
    expect(groq.envVarName).toBe('GROQ_API_KEY');

    const cloudflare = report.items.find((i) => i.providerId === 'cloudflare_workers_ai')!;
    expect(cloudflare.status).toBe('needs_account_id');
    expect(cloudflare.hasAccountId).toBe(false);

    const opencode = report.items.find((i) => i.providerId === 'opencode_go')!;
    expect(opencode.configured).toBe(true);
    expect(opencode.existingProviderId).toBe('opencode-go');
    expect(opencode.matchedBy).toBe('alias');
    expect(opencode.keySource).toBe('hub_config');
    expect(opencode.status).toBe('configured');
    expect(opencode.action).toBe('verify_existing');

    const openrouter = report.items.find((i) => i.providerId === 'openrouter_free')!;
    expect(openrouter.status).toBe('needs_auth');
    expect(openrouter.action).toBe('start_oauth');
    expect(openrouter.consoleUrl).toMatch(/^https:\/\//);

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('env-groq-secret');
    expect(serialized).not.toContain('env-opencode-secret');
    expect(serialized).not.toContain('env-cf-secret');
    expect(serialized).not.toContain('existing-secret-opencode');

    const withInput = await runFreeProviderAutoOnboard(
      { dryRun: true, input: 'groq_free=input-groq-secret', providerIds: ['groq_free'] },
      deps,
    );
    expect(withInput.items[0]?.keySource).toBe('input');
    expect(JSON.stringify(withInput)).not.toContain('input-groq-secret');

    const noEnv = await runFreeProviderAutoOnboard(
      { dryRun: true, providerIds: ['groq_free'], useEnv: false },
      deps,
    );
    expect(noEnv.items[0]?.status).toBe('needs_auth');
    expect(noEnv.items[0]?.keyAvailable).toBe(false);
  });

  it('verifies and enrolls an env-key provider, adds it to free-pool, and broadcasts once', async () => {
    const { store } = setup();
    const discover = makeDiscover([{ id: 'llama-3.3-70b-versatile' }]);
    const broadcastState = vi.fn();
    const report = await runFreeProviderAutoOnboard(
      { providerIds: ['groq_free'], enable: true },
      {
        store,
        env: { GROQ_API_KEY: 'gsk-exec-secret-1' },
        discoverModels: discover as any,
        broadcastState,
      },
    );
    expect(discover).toHaveBeenCalledTimes(1);
    const [params, deps] = discover.mock.calls[0]!;
    expect(params.providerHint).toBe('groq_free');
    expect(params.apiKey).toBe('gsk-exec-secret-1');
    expect(params.baseUrl).toBe('https://api.groq.com/openai/v1');
    expect(deps.env).toMatchObject({ GROQ_API_KEY: 'gsk-exec-secret-1' });

    const item = report.items[0]!;
    expect(item.status).toBe('enrolled');
    expect(item.result).toBe('enrolled');
    expect(item.configProviderId).toBe('groq_free');
    expect(item.modelCount).toBe(1);
    expect(item.grouped).toBe(true);
    expect(item.groupId).toBe('free-pool');
    expect(report.summary.enrolled).toBe(1);
    expect(broadcastState).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(report)).not.toContain('gsk-exec-secret-1');

    const provider = providerById(store, 'groq_free');
    expect(provider).toBeTruthy();
    expect(provider?.models.map((m) => m.id)).toEqual(['llama-3.3-70b-versatile']);
    expect(apiKeyOf(provider)).toBe('gsk-exec-secret-1');
    expect(store.getProviderGroups()['free-pool']?.providerIds).toContain('groq_free');
  });

  it('verifies existing alias config, preserves baseUrl/models, enables, and clears cooldowns', async () => {
    const { store } = setup();
    store.addProvider({
      id: 'opencode-go',
      label: 'OpenCode Go',
      kind: 'api',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      apiFormat: 'openai',
      apiKey: 'existing-opencode-secret',
      defaultModel: 'glm-5',
      models: [
        { id: 'glm-5', context_window: 128000, is_free: true },
        { id: 'kimi-k2', context_window: 128000, is_free: true },
      ],
    });
    store.setProviderDisabled('opencode-go', true);
    store.setCooldown('opencode-go:glm-5', {
      until: new Date(Date.now() + 600_000).toISOString(),
      reason: 'rate_limit',
    });
    const discover = makeDiscover([{ id: 'discovered-only' }]);
    const report = await runFreeProviderAutoOnboard(
      { providerIds: ['opencode_go'], enable: true, clearCooldowns: true },
      {
        store,
        env: {},
        discoverModels: discover as any,
      },
    );
    expect(discover).toHaveBeenCalledTimes(1);
    const [params] = discover.mock.calls[0]!;
    expect(params.baseUrl).toBe('https://opencode.ai/inference/go/openai/v1');
    expect(params.providerHint).toBe('opencode_go');
    expect(params.apiKey).toBe('existing-opencode-secret');

    const item = report.items[0]!;
    expect(item.status).toBe('verified_existing');
    expect(item.result).toBe('verified_existing');
    expect(item.configProviderId).toBe('opencode-go');
    expect(item.grouped).toBe(true);
    expect(item.enabled).toBe(true);
    expect(item.cooldownsCleared).toBe(1);
    expect(item.disabled).toBe(false);
    expect(item.coolingDown).toBe(false);
    expect(JSON.stringify(report)).not.toContain('existing-opencode-secret');

    const providers = store.getConfigs().providers.providers;
    expect(providers.filter((p) => p.id.includes('opencode'))).toHaveLength(1);
    const provider = providerById(store, 'opencode-go')!;
    expect(provider.base_url).toBe('https://opencode.ai/inference/go/openai/v1');
    expect(provider.models.map((m) => m.id)).toEqual(['glm-5', 'kimi-k2']);
    expect(apiKeyOf(provider)).toBe('existing-opencode-secret');
    expect(store.getState().disabledProviders || []).not.toContain('opencode-go');
    expect(store.getState().cooldowns?.['opencode-go:glm-5']).toBeUndefined();
    expect(store.getProviderGroups()['free-pool']?.providerIds).toContain('opencode-go');
  });

  it('redacts verification failures and never overwrites existing config', async () => {
    const { store } = setup();
    store.addProvider({
      id: 'opencode-go',
      label: 'OpenCode Go',
      kind: 'api',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      apiFormat: 'openai',
      apiKey: 'existing-secret-keep-me',
      defaultModel: 'glm-5',
      models: [{ id: 'glm-5', context_window: 128000, is_free: true }],
    });
    const failing = vi.fn(async () => ({
      ok: false,
      models: [],
      resolvedFormat: 'openai',
      hasPricing: false,
      error: { code: 'unauthorized', message: 'bad key existing-secret-keep-me' },
      warnings: ['warning existing-secret-keep-me'],
    }));
    const broadcastState = vi.fn();
    const report = await runFreeProviderAutoOnboard(
      { providerIds: ['opencode_go'] },
      {
        store,
        env: {},
        discoverModels: failing as any,
        broadcastState,
      },
    );
    const item = report.items[0]!;
    expect(item.status).toBe('failed');
    expect(item.result).toBe('failed');
    expect(item.verified).toBe(false);
    expect(item.errorCode).toBe('unauthorized');
    expect(item.errorMessage).not.toContain('existing-secret-keep-me');
    expect(item.warnings.join(' ')).not.toContain('existing-secret-keep-me');
    expect(JSON.stringify(report)).not.toContain('existing-secret-keep-me');
    expect(report.ok).toBe(false);
    expect(broadcastState).not.toHaveBeenCalled();

    const provider = providerById(store, 'opencode-go')!;
    expect(apiKeyOf(provider)).toBe('existing-secret-keep-me');
    expect(store.getProviderGroups()['free-pool']).toBeUndefined();
  });

  it('uses input accountId for Cloudflare, honors custom group, and can update an alias in place', async () => {
    const { store } = setup();
    const discover = makeDiscover([{ id: 'cf-model' }]);
    const cf = await runFreeProviderAutoOnboard(
      {
        providerIds: ['cloudflare_workers_ai'],
        input:
          'cloudflare_workers_ai,cf-input-secret,0123456789abcdef0123456789abcdef,fast-pool',
      },
      { store, env: {}, discoverModels: discover as any },
    );
    const cfItem = cf.items[0]!;
    expect(cfItem.status).toBe('enrolled');
    expect(cfItem.groupId).toBe('fast-pool');
    expect(discover.mock.calls[0]?.[0].baseUrl).toBe(
      'https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/ai/v1',
    );
    expect(providerById(store, 'cloudflare_workers_ai')?.base_url).toBe(
      'https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/ai/v1',
    );
    expect(store.getProviderGroups()['fast-pool']?.providerIds).toContain('cloudflare_workers_ai');
    expect(JSON.stringify(cf)).not.toContain('cf-input-secret');

    const invalidCf = await runFreeProviderAutoOnboard(
      {
        providerIds: ['cloudflare_workers_ai'],
        input: 'cloudflare_workers_ai,cf-input-secret-2,not-an-account',
      },
      { store, env: {}, discoverModels: discover as any },
    );
    expect(invalidCf.items[0]?.status).toBe('needs_account_id');
    expect(invalidCf.items[0]?.errorCode).toBe('account_id_invalid');
    expect(discover).toHaveBeenCalledTimes(1);

    store.addProvider({
      id: 'opencode-go',
      label: 'OpenCode Go',
      kind: 'api',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      apiFormat: 'openai',
      apiKey: 'old-opencode-secret',
      defaultModel: 'old-model',
      models: [{ id: 'old-model', context_window: 128000, is_free: true }],
    });
    const discover2 = makeDiscover([{ id: 'new-model' }]);
    const updated = await runFreeProviderAutoOnboard(
      {
        providerIds: ['opencode_go'],
        input: 'opencode-go=new-opencode-secret',
      },
      { store, env: {}, discoverModels: discover2 as any },
    );
    expect(updated.items[0]?.status).toBe('updated');
    expect(updated.items[0]?.configProviderId).toBe('opencode-go');
    expect(JSON.stringify(updated)).not.toContain('new-opencode-secret');
    const providers = store.getConfigs().providers.providers.filter((p) => p.id.includes('opencode'));
    expect(providers).toHaveLength(1);
    expect(providers[0]?.models.map((m) => m.id)).toContain('new-model');
    expect(updated.items[0]?.modelCount).toBe(providers[0]?.models.length);
    expect(apiKeyOf(providers[0])).toBe('new-opencode-secret');
  });

  it('supports verify:false enrollment with blueprint defaults and starts PKCE auth only', async () => {
    const { store } = setup();
    const discover = makeDiscover();
    const enrolled = await runFreeProviderAutoOnboard(
      {
        providerIds: ['groq_free'],
        input: 'groq_free=gsk-unverified-secret',
        verify: false,
      },
      { store, env: {}, discoverModels: discover as any },
    );
    expect(discover).not.toHaveBeenCalled();
    expect(enrolled.items[0]?.status).toBe('enrolled');
    expect(enrolled.items[0]?.verified).toBe(false);
    expect((providerById(store, 'groq_free')?.models.length ?? 0)).toBeGreaterThan(0);

    const start = vi.fn(async (providerId: string) => ({
      ok: true,
      session: {
        sessionId: 'sess-or-1',
        providerId,
        label: 'OpenRouter (:free)',
        kind: 'oauth_pkce_loopback',
        phase: 'awaiting_user',
        promptUser: true,
        steps: ['Complete authorization'],
        expiresAt: Date.now() + 180_000,
      },
      openUrl: 'https://openrouter.ai/auth?state=abc',
    }));
    const { store: authStore } = setup();
    const authReport = await runFreeProviderAutoOnboard(
      { providerIds: ['openrouter_free', 'groq_free'], startAuth: true },
      {
        store: authStore,
        env: {},
        discoverModels: discover as any,
        freeProviderAuth: { start } as any,
      },
    );
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith('openrouter_free');
    const orItem = authReport.items.find((i) => i.providerId === 'openrouter_free')!;
    expect(orItem.status).toBe('auth_started');
    expect(orItem.sessionId).toBe('sess-or-1');
    expect(orItem.openUrl).toBe('https://openrouter.ai/auth?state=abc');
    expect(authReport.summary.authStarted).toBe(1);
    expect(authReport.items.find((i) => i.providerId === 'groq_free')?.status).toBe('needs_auth');

    const busyReport = await runFreeProviderAutoOnboard(
      { providerIds: ['openrouter_free'], startAuth: true },
      {
        store: authStore,
        env: {},
        discoverModels: discover as any,
        freeProviderAuth: {
          start: vi.fn(async () => ({ ok: false, errorCode: 'auth_busy' })),
        } as any,
      },
    );
    expect(busyReport.items[0]?.status).toBe('needs_auth');
    expect(busyReport.items[0]?.errorCode).toBe('auth_busy');
    expect(busyReport.warnings.join(' ')).toContain('another provider sign-in is already active');
  });
});

describe('REQ-063 — HTTP route and batch import wiring', () => {
  it('requires auth, serves the plan, validates input, and executes filtered onboarding', async () => {
    const { store, hubDir } = setup();
    const unauth = await callHub(store, hubDir, 'GET', '/_hub/free-pool/onboard/plan', undefined, {}, 'test-token', false);
    expect(unauth.status).toBe(401);

    const plan = await callHub(
      store,
      hubDir,
      'GET',
      '/_hub/free-pool/onboard/plan',
      undefined,
      { env: { GEMINI_API_KEY: 'http-plan-secret-1' } },
    );
    expect(plan.status).toBe(200);
    expect(plan.json.dryRun).toBe(true);
    expect(plan.json.items).toHaveLength(19);
    expect(
      plan.json.items.find((i: any) => i.providerId === 'google_gemini')?.status,
    ).toBe('ready');
    expect(plan.text).not.toContain('http-plan-secret-1');

    const badIds = await callHub(store, hubDir, 'POST', '/_hub/free-pool/onboard', {
      providerIds: [123],
    });
    expect(badIds.status).toBe(400);
    expect(badIds.json.error).toBe('invalid_provider_ids');
    const badInput = await callHub(store, hubDir, 'POST', '/_hub/free-pool/onboard', {
      providerIds: ['groq_free'],
      input: 7,
    });
    expect(badInput.status).toBe(400);
    expect(badInput.json.error).toBe('invalid_input');
    const badGroup = await callHub(store, hubDir, 'POST', '/_hub/free-pool/onboard', {
      providerIds: ['groq_free'],
      group: 'bad group!',
    });
    expect(badGroup.status).toBe(400);
    expect(badGroup.json.error).toBe('invalid_group');
    const badBool = await callHub(store, hubDir, 'POST', '/_hub/free-pool/onboard', {
      providerIds: ['groq_free'],
      verify: 'yes',
    });
    expect(badBool.status).toBe(400);
    expect(badBool.json.error).toBe('invalid_request');

    const discoveryDeps = {
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      requestFn: async () => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [{ id: 'llama-3.3-70b-versatile' }] }),
      }),
    };
    const exec = await callHub(
      store,
      hubDir,
      'POST',
      '/_hub/free-pool/onboard',
      {
        providerIds: ['groq_free'],
        input: 'groq_free=http-exec-secret-2',
        verify: true,
      },
      { env: {}, providerDiscoveryDeps: discoveryDeps as any },
    );
    expect(exec.status).toBe(200);
    expect(exec.json.ok).toBe(true);
    expect(exec.json.dryRun).toBe(false);
    expect(exec.json.items[0]).toMatchObject({
      providerId: 'groq_free',
      status: 'enrolled',
      verified: true,
      groupId: 'free-pool',
    });
    expect(exec.text).not.toContain('http-exec-secret-2');
    expect(providerById(store, 'groq_free')?.models.map((m) => m.id)).toContain(
      'llama-3.3-70b-versatile',
    );
  });

  it('persists legacy batch import rows, reports errors safely, and never enumerates all blueprints', async () => {
    const { store, hubDir } = setup();
    const imported = await callHub(
      store,
      hubDir,
      'POST',
      '/_hub/free-pool/batch',
      {
        action: 'import',
        input: 'groq_free=batch-secret-3\nnvidia_nim=nv-secret-4',
      },
      { env: {} },
    );
    expect(imported.status).toBe(200);
    expect(imported.json.ok).toBe(true);
    expect(imported.json.action).toBe('import');
    expect(imported.json.importedCount).toBe(2);
    expect(imported.json.providerIds).toEqual(expect.arrayContaining(['groq_free', 'nvidia_nim']));
    expect(imported.json.errors).toEqual([]);
    expect(imported.json.summary.enrolled).toBe(2);
    expect(imported.text).not.toContain('batch-secret-3');
    expect(imported.text).not.toContain('nv-secret-4');
    expect(providerById(store, 'groq_free')).toBeTruthy();
    expect(providerById(store, 'nvidia_nim')).toBeTruthy();
    expect(store.getProviderGroups()['free-pool']?.providerIds).toEqual(
      expect.arrayContaining(['groq_free', 'nvidia_nim']),
    );

    const empty = await callHub(store, hubDir, 'POST', '/_hub/free-pool/batch', {
      action: 'import',
      input: '',
    });
    expect(empty.status).toBe(200);
    expect(empty.json.importedCount).toBe(0);
    expect(empty.json.providerIds).toEqual([]);
    expect(empty.json.report).toBeUndefined();

    const unknown = await callHub(store, hubDir, 'POST', '/_hub/free-pool/batch', {
      action: 'import',
      input: 'unknown_vendor=super-secret-key',
    });
    expect(unknown.status).toBe(200);
    expect(unknown.json.ok).toBe(false);
    expect(unknown.json.importedCount).toBe(0);
    expect(unknown.json.errors).toEqual(['Row 1: unknown provider']);
    expect(unknown.text).not.toContain('super-secret-key');
  });
});

describe('REQ-063 — HUD catalog and custom IPC', () => {
  it('marks matched alias providers (opencode-go) configured and renders Auto-Onboard', () => {
    expect(hudProviderMatchesFreeBlueprint('opencode_go', 'opencode-go')).toBe(true);
    expect(hudProviderMatchesFreeBlueprint('groq_free', 'groq')).toBe(true);
    expect(hudProviderMatchesFreeBlueprint('google_gemini', 'gemini')).toBe(true);
    expect(hudProviderMatchesFreeBlueprint('groq_free', 'unrelated')).toBe(false);

    for (const bp of FREE_PROVIDER_BLUEPRINTS) {
      expect(getProviderLoginUrl(bp.id)).toMatch(/^https:\/\//);
    }

    const html = renderOverviewPanel({
      selectedProviderId: 'overview',
      now: Date.now(),
      snapshot: {
        providers: [{ id: 'opencode-go', label: 'OpenCode Go' }],
        state: {
          routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
          providerGroups: {},
        } as any,
      } as any,
    });
    expect(html).toContain('data-agy-hub-control="auto-onboard-free"');
    expect(html).toContain('Auto-Onboard');
    expect((html.match(/data-agy-hub-control="pick-free-blueprint"/g) || []).length).toBe(19);
    expect((html.match(/data-agy-hub-control="open-free-key-url"/g) || []).length).toBe(19);
    expect((html.match(/data-agy-hub-control="start-free-auth"/g) || []).length).toBe(19);
    const idx = html.indexOf('data-agy-hub-control="pick-free-blueprint" data-agy-hub-value="opencode_go"');
    expect(idx).toBeGreaterThan(-1);
    expect(html.slice(idx, idx + 300)).toContain('✓ OpenCode Go');
  });

  it('routes hub:add-provider autoOnboardFreeProviders and fixes batch label persistence', async () => {
    const customIpcSource = fs.readFileSync(path.resolve('src', 'customIpc.ts'), 'utf8');
    const compiled = ts.transpileModule(customIpcSource, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        esModuleInterop: true,
      },
    }).outputText;

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const runFreeProviderAutoOnboard = vi.fn(async () => ({
      ok: true,
      dryRun: false,
      generatedAt: '2026-01-01T00:00:00.000Z',
      summary: {
        total: 1,
        configured: 0,
        ready: 1,
        needsAuth: 0,
        needsAccountId: 0,
        enrolled: 1,
        updated: 0,
        verifiedExisting: 0,
        authStarted: 0,
        failed: 0,
        skipped: 0,
      },
      items: [
        {
          providerId: 'groq_free',
          blueprintId: 'groq_free',
          label: 'Groq (Free)',
          status: 'enrolled',
          result: 'enrolled',
          configProviderId: 'groq_free',
        },
      ],
      warnings: [],
      errors: [],
    }));
    const deps: Record<string, unknown> = {
      electron: {
        app: { getPath: () => os.tmpdir(), getFileIcon: undefined },
        ipcMain: {
          handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler),
          on: () => undefined,
        },
        shell: { openExternal: vi.fn(async () => undefined) },
      },
      path,
      'node:path': path,
      'node:child_process': { spawn: vi.fn() },
      './cryptoStore': { encryptString: (v: string) => v, decryptString: (v: string) => v },
      './modelManagement': { createModelManager: () => ({ store: { list: () => [] }, get: () => [] }) },
      './modelActions': { createModelActions: () => ({}) },
      './hub/iconResolver': { createIconResolver: () => ({ resolve: async () => null, clearCache: () => undefined }), getProviderLoginUrl },
      './hub/drivers/cliSubagent': {
        launchWorkbuddySilentLogin: vi.fn(),
        resolveCliBinary: vi.fn(() => ({ available: false })),
        resolveCodebuddyBinary: vi.fn(() => ({ available: false })),
      },
      './hub/workbuddyProfiles': {
        isWorkbuddyAuthLoggedIn: vi.fn(() => false),
        reconcileWorkbuddyAuthForProfile: vi.fn(),
      },
      './hub/providers/types': { parseProviderId: () => ({}) },
      './hub/drivers/qoderTraeCli': {
        buildQoderTraeCliProbeEnv: vi.fn(() => ({})),
        launchQoderTraeOneClickAuth: vi.fn(),
        probeQoderTraeCliModels: vi.fn(),
        qoderTraeFamilyOf: vi.fn(() => undefined),
        resolveQoderTraeCliBinary: vi.fn(() => ({ available: false })),
      },
      './hub/providerDelete': { deleteProviderForHub: vi.fn() },
      './hub/providerDiscovery': { discoverProviderModelsForHub: vi.fn() },
      './hub/providerPricing': { autoRefreshProviderPricingForHub: vi.fn(), refreshProviderPricingForHub: vi.fn() },
      './hub/providerGroups': {
        ProviderGroupManager: class {
          getGroup() { return undefined; }
          upsertGroup(input: any) { return input; }
          toRecord() { return {}; }
        },
      },
      './hub/freeProviderOnboarding': { runFreeProviderAutoOnboard },
      './proxy/deepseekMonitor': {
        getDeepseekStats: () => ({ balance: null }),
        getReasoningEffort: () => ({}),
        getSubagentModel: () => null,
        isDeepseekModel: () => false,
        refreshDeepseekBalance: async () => ({ isAvailable: true, balances: [], fetchedAt: 1 }),
        resetDeepseekSession: () => undefined,
        setReasoningEffort: () => undefined,
        setSessionReasoningEffort: () => undefined,
        setSubagentModel: () => undefined,
        consumeOverlayDumpRequest: () => false,
        recordOverlayDump: () => undefined,
      },
    };
    const moduleObj = { exports: {} as Record<string, any> };
    runInNewContext(compiled, {
      module: moduleObj,
      exports: moduleObj.exports,
      require: (id: string) => {
        if (!Object.prototype.hasOwnProperty.call(deps, id)) throw new Error(`Unexpected dependency: ${id}`);
        return deps[id];
      },
      process,
      console: { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      URL,
    });

    const providerGroups: Record<string, any> = {};
    const storeMock = {
      addProvider: vi.fn(),
      updateProviderConfig: vi.fn(),
      getVisibleProviders: () => [],
      getProviderGroups: () => providerGroups,
      setProviderGroups: vi.fn(),
      getPublicSnapshot: () => ({ version: 1, providers: [], state: {} }),
      getConfigs: () => ({ providers: { providers: [] } }),
    };
    const broadcastState = vi.fn();
    const hubDir = os.tmpdir();
    const hub = {
      store: storeMock,
      env: { GROQ_API_KEY: 'env-only-secret' },
      providerDiscoveryDeps: { dnsLookup: vi.fn() },
      providerAccounts: { listAccounts: () => [] },
      freeProviderAuth: { start: vi.fn() },
      broadcastState,
      getPublicSnapshot: () => ({ version: 1, providers: [], state: {} }),
      hubDir,
    };
    moduleObj.exports.registerCustomModelHandlers(() => hub);
    const invoke = async (channel: string, ...args: unknown[]) => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`No handler for ${channel}`);
      return handler({}, ...args);
    };

    const auto = await invoke('hub:add-provider', {
      autoOnboardFreeProviders: true,
      providerIds: 'groq_free',
      input: 'groq_free=ipc-secret-key-9',
      verify: false,
    });
    expect(runFreeProviderAutoOnboard).toHaveBeenCalledTimes(1);
    const [params, onboardDeps] = runFreeProviderAutoOnboard.mock.calls[0] as any[];
    expect(params.providerIds).toEqual(['groq_free']);
    expect(params.input).toBe('groq_free=ipc-secret-key-9');
    expect(params.verify).toBe(false);
    expect(onboardDeps.store).toBe(storeMock);
    expect(onboardDeps.env).toBe(hub.env);
    expect(onboardDeps.providerDiscoveryDeps.providerAccounts).toBe(hub.providerAccounts);
    expect(auto).toMatchObject({
      success: true,
      ok: true,
      importedIds: ['groq_free'],
      updatedIds: [],
      failed: [],
    });
    expect(JSON.stringify(auto)).not.toContain('ipc-secret-key-9');

    const invalid = await invoke('hub:add-provider', {
      autoOnboardFreeProviders: true,
      providerIds: '',
    });
    expect(invalid).toMatchObject({ success: false, ok: false, error: 'invalid_provider_ids' });

    const legacy = await invoke('hub:add-provider', {
      batchFreeImport: true,
      items: [{ id: 'custom_free', label: 'Custom Free', apiKey: 'legacy-secret', defaultModel: 'm1' }],
      addToFreePool: false,
    });
    expect(legacy).toMatchObject({ success: true, importedIds: ['custom_free'] });
    expect(storeMock.addProvider).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'custom_free', label: 'Custom Free', kind: 'api' }),
    );
    const addArg = storeMock.addProvider.mock.calls[0]?.[0] as any;
    expect(addArg).not.toHaveProperty('name');
  });
});
