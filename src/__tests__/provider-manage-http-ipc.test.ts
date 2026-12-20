import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { handleHubRequest } from '../hub/httpRoutes';
import { HubStateStore } from '../hub/stateStore';
import { PricingCatalog, type PricingFs } from '../hub/pricingCatalog';
import type { DnsLookup, HttpResponse, RequestFn } from '../shared/modelDiscovery';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) { try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } }
});

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hub-prov-http-'));
  roots.push(root);
  mkdirSync(path.join(root, 'hub'), { recursive: true });
  const store = new HubStateStore({ dataDir: root, watch: false } as any);
  return { root, hubDir: path.join(root, 'hub'), store };
}

async function callHub(ctx: any, method: string, pathname: string, body?: unknown, extra: Record<string, unknown> = {}, token = 'test-token') {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const req: any = Readable.from(payload ? [Buffer.from(payload)] : []);
  req.method = method;
  req.url = pathname;
  req.headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  let status = 0;
  let text = '';
  const res: any = {
    writableEnded: false,
    destroyed: false,
    writeHead(code: number) { status = code; return this; },
    end(chunk?: unknown) { if (chunk !== undefined) text += String(chunk); this.writableEnded = true; },
    on() { return this; },
    once() { return this; },
  };
  const abortTask = vi.fn((id: string) => ({ taskId: id, status: 'aborted' }));
  const handled = handleHubRequest(req, res, {
    store: ctx.store,
    tasks: { abortTask } as any,
    quota: {} as any,
    token: 'test-token',
    instance: 'test',
    hubDir: ctx.hubDir,
    ...extra,
  });
  const started = Date.now();
  while (!res.writableEnded && Date.now() - started < 3000) {
    await new Promise((r) => setTimeout(r, 2));
  }
  let json: any;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
  return { handled, status, json, text, abortTask };
}

function makePricingCatalog(payload: unknown, fail = false) {
  const files = new Map<string, string>();
  const fs: PricingFs = {
    readFile: async (f) => { const v = files.get(f); if (v === undefined) throw new Error('ENOENT'); return v; },
    writeFile: async (f, d) => { files.set(f, d); },
    mkdir: async () => {},
    rename: async (a, b) => { const v = files.get(a); if (v === undefined) throw new Error('ENOENT'); files.delete(a); files.set(b, v); },
    unlink: async (f) => { files.delete(f); },
    exists: async (f) => files.has(f),
  };
  const requestFn: RequestFn = async () => {
    if (fail) throw new Error('network down');
    const res: HttpResponse = { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) };
    return res;
  };
  const dnsLookup: DnsLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  return new PricingCatalog('/test-hub', { fs, requestFn, dnsLookup, now: () => 1_700_000_000_000 });
}

describe('provider management HTTP routes', () => {
  it('requires bearer auth', async () => {
    const ctx = setup();
    const res = await callHub(ctx, 'POST', '/_hub/provider/delete', { providerId: 'x' }, {}, 'wrong-token');
    expect(res.status).toBe(401);
    expect(res.json).toMatchObject({ ok: false, error: 'unauthorized' });
  });

  it('protects builtin and custom_models providers', async () => {
    const ctx = setup();
    const b = await callHub(ctx, 'POST', '/_hub/provider/delete', { providerId: 'deepseek' });
    expect(b.status).toBe(403);
    expect(b.json).toMatchObject({ ok: false, code: 'builtin_provider_protected' });
    const c = await callHub(ctx, 'POST', '/_hub/provider/delete', { providerId: 'whatever', source: 'custom_models' });
    expect(c.status).toBe(403);
    expect(c.json).toMatchObject({ ok: false, code: 'custom_models_readonly' });
  });

  it('returns 404 for missing custom provider', async () => {
    const ctx = setup();
    const r = await callHub(ctx, 'POST', '/_hub/provider/delete', { providerId: 'does_not_exist' });
    expect(r.status).toBe(404);
    expect(r.json.ok).toBe(false);
  });

  it('deletes a custom provider and returns snapshot', async () => {
    const ctx = setup();
    ctx.store.addProvider({ id: 'custom_del', label: 'Custom Del', kind: 'api', baseUrl: 'https://del.example/v1' });
    const r = await callHub(ctx, 'POST', '/_hub/provider/delete', { providerId: 'custom_del' });
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(true);
    expect(r.json.providerId).toBe('custom_del');
    expect(r.json.snapshot).toBeTruthy();
    expect(ctx.store.getVisibleProviders().some((p) => p.id === 'custom_del')).toBe(false);
  });

  it('guards running tasks and supports force abort-delete', async () => {
    const ctx = setup();
    ctx.store.addProvider({ id: 'custom_relay', label: 'Custom Relay', kind: 'api', baseUrl: 'https://relay.example/v1', apiFormat: 'openai' });
    const now = new Date().toISOString();
    ctx.store.upsertTask({ taskId: 'task-run-1', tool: 'delegate_heavy_subagent', status: 'running', provider: 'custom_relay', startedAt: now, updatedAt: now, logs: [] } as any);
    const blocked = await callHub(ctx, 'POST', '/_hub/provider/delete', { providerId: 'custom_relay' });
    expect(blocked.status).toBe(409);
    expect(blocked.json).toMatchObject({ ok: false, code: 'provider_has_running_tasks' });
    const forced = await callHub(ctx, 'POST', '/_hub/provider/delete', { providerId: 'custom_relay', force: true });
    expect(forced.status).toBe(200);
    expect(forced.json.ok).toBe(true);
    expect(forced.json.abortedTaskIds).toEqual(['task-run-1']);
    expect(forced.abortTask).toHaveBeenCalledWith('task-run-1');
    expect(ctx.store.getVisibleProviders().some((p) => p.id === 'custom_relay')).toBe(false);
  });

  it('accepts extended add/config fields and validates input', async () => {
    const ctx = setup();
    const add = await callHub(ctx, 'POST', '/_hub/provider/add', {
      id: 'http_added', label: 'HTTP Added', kind: 'api', baseUrl: 'https://http-add.example/v1',
      apiFormat: 'google', models: [{ id: 'gemini-x', context_window: 1000000 }], pricing: { price_per_1m_out: 2 },
    });
    expect(add.status).toBe(200);
    expect(add.json.ok).toBe(true);
    let cfg = ctx.store.getConfigs().providers.providers.find((p) => p.id === 'http_added');
    expect(cfg?.api_format).toBe('google');
    expect(cfg?.models?.some((m) => m.id === 'gemini-x')).toBe(true);

    const upd = await callHub(ctx, 'POST', '/_hub/provider/config', {
      providerId: 'http_added', apiFormat: 'openai', models: [{ id: 'm-new', context_window: 8192, price_source: 'manual', price_per_1m_in: 3 }], mergeMode: 'replace',
    });
    expect(upd.status).toBe(200);
    expect(upd.json.ok).toBe(true);
    cfg = ctx.store.getConfigs().providers.providers.find((p) => p.id === 'http_added');
    expect(cfg?.api_format).toBe('openai');
    expect(cfg?.models?.map((m) => m.id)).toEqual(['m-new']);

    expect((await callHub(ctx, 'POST', '/_hub/provider/config', { providerId: 'http_added', apiFormat: 123 })).status).toBe(400);
    expect((await callHub(ctx, 'POST', '/_hub/provider/config', { providerId: 'http_added', models: {} })).status).toBe(400);
    expect((await callHub(ctx, 'POST', '/_hub/provider/config', { providerId: 'http_added', mergeMode: 'bad' })).status).toBe(400);
    expect((await callHub(ctx, 'POST', '/_hub/provider/config', { providerId: 'http_added', pricing: [] })).status).toBe(400);
    expect((await callHub(ctx, 'POST', '/_hub/provider/config', { providerId: 'http_added' })).status).toBe(400);
  });

  it('blocks SSRF targets during model discovery', async () => {
    const ctx = setup();
    const r = await callHub(ctx, 'POST', '/_hub/provider/discover-models', { baseUrl: 'http://169.254.169.254/latest', kind: 'api' });
    expect(r.status).toBe(403);
    expect(r.json).toMatchObject({ ok: false, code: 'blocked_target' });
  });

  it('discovers models via injected deps and redacts secrets', async () => {
    const ctx = setup();
    const deps = {
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      requestFn: async () => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [{ id: 'relay-a' }, { id: 'relay-b' }] }),
      }),
    };
    const ok = await callHub(ctx, 'POST', '/_hub/provider/discover-models', {
      baseUrl: 'https://relay.example/v1', apiFormat: 'openai', apiKey: 'sk-secret-123', kind: 'api',
    }, { providerDiscoveryDeps: deps });
    expect(ok.status).toBe(200);
    expect(ok.json.ok).toBe(true);
    expect(ok.json.models.map((m: any) => m.id)).toEqual(expect.arrayContaining(['relay-a', 'relay-b']));
    expect(ok.text).not.toContain('sk-secret-123');

    const bad = await callHub(ctx, 'POST', '/_hub/provider/discover-models', {
      baseUrl: 'https://relay.example/v1', apiFormat: 'openai', apiKey: 'sk-secret-123', kind: 'api',
    }, { providerDiscoveryDeps: { ...deps, requestFn: async () => { throw new Error('boom sk-secret-123'); } } });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(bad.json.ok).toBe(false);
    expect(bad.text).not.toContain('sk-secret-123');
  });

  it('refreshes models.dev pricing preserving manual and provider_api', async () => {
    const ctx = setup();
    ctx.store.addProvider({ id: 'custom_price', label: 'Price Relay', kind: 'api', baseUrl: 'https://relay.example/v1', apiFormat: 'openai', models: [
      { id: 'gpt-4o', context_window: 128000, price_source: 'manual', price_per_1m_in: 9.9, price_per_1m_out: 19.9, price_currency: 'USD' },
      { id: 'gpt-4o-mini', context_window: 128000 },
      { id: 'claude-api-model', context_window: 128000, price_source: 'provider_api', price_per_1m_in: 1.1, price_per_1m_out: 2.2 },
    ] });
    const payload = { custom_price: { models: {
      'gpt-4o': { cost: { input: 0.0025, output: 0.01 }, limit: { context: 128000 } },
      'gpt-4o-mini': { cost: { input: 0.00015, output: 0.0006 }, limit: { context: 128000 } },
      'claude-api-model': { cost: { input: 99, output: 99 } },
    } } };
    const r = await callHub(ctx, 'POST', '/_hub/provider/refresh-pricing', { providerId: 'custom_price', force: true }, { pricingCatalog: makePricingCatalog(payload) });
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(true);
    expect(r.json.updatedModels).toBe(1);
    const models = r.json.models as any[];
    expect(models.find((m) => m.id === 'gpt-4o')).toMatchObject({ price_source: 'manual', price_per_1m_in: 9.9 });
    const mini = models.find((m) => m.id === 'gpt-4o-mini');
    expect(mini.price_source).toBe('models_dev');
    expect(mini.price_per_1m_in).toBeGreaterThan(0);
    expect(models.find((m) => m.id === 'claude-api-model')).toMatchObject({ price_source: 'provider_api', price_per_1m_in: 1.1 });
    expect(ctx.store.getConfigs().providers.providers.find((p) => p.id === 'custom_price')?.models?.find((m) => m.id === 'gpt-4o-mini')?.price_source).toBe('models_dev');
  });

  it('returns stale warning when pricing catalog refresh fails, and 503 without hubDir', async () => {
    const ctx = setup();
    ctx.store.addProvider({ id: 'custom_stale', label: 'Stale Relay', kind: 'api', baseUrl: 'https://stale.example/v1', models: [{ id: 'gpt-4o-mini', context_window: 128000 }] });
    const r = await callHub(ctx, 'POST', '/_hub/provider/refresh-pricing', { providerId: 'custom_stale', force: true }, { pricingCatalog: makePricingCatalog({}, true) });
    expect(r.status).toBe(200);
    expect(r.json.stale).toBe(true);
    expect(r.json.warnings.join(' ').toLowerCase()).toContain('stale');
    const noDir = await callHub({ store: ctx.store, hubDir: undefined }, 'POST', '/_hub/provider/refresh-pricing', { providerId: 'custom_stale' });
    expect(noDir.status).toBe(503);
    expect(noDir.json).toMatchObject({ ok: false, error: 'hub_dir_unavailable' });
  });
});
