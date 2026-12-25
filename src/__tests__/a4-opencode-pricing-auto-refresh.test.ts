/**
 * Contract v1 A4 — OpenCode models.dev opencode_go alias pricing and
 * best-effort, TTL-aware automatic pricing refresh (no real network).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { handleHubRequest } from '../hub/httpRoutes';
import { HubStateStore } from '../hub/stateStore';
import { PricingCatalog, type PricingFs } from '../hub/pricingCatalog';
import { autoRefreshProviderPricingForHub } from '../hub/providerPricing';
import type { DnsLookup, HttpResponse, RequestFn } from '../shared/modelDiscovery';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function setupStore() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agy-a4-pricing-'));
  roots.push(root);
  mkdirSync(path.join(root, 'hub'), { recursive: true });
  const store = new HubStateStore({ dataDir: root, watch: false } as any);
  return { root, hubDir: path.join(root, 'hub'), store };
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

async function callHub(ctx: any, method: string, pathname: string, body: unknown, extra: Record<string, unknown> = {}) {
  const payload = JSON.stringify(body);
  const req: any = Readable.from([Buffer.from(payload)]);
  req.method = method;
  req.url = pathname;
  req.headers = { authorization: 'Bearer test-token', 'content-type': 'application/json' };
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
  handleHubRequest(req, res, {
    store: ctx.store,
    tasks: {} as any,
    quota: {} as any,
    token: 'test-token',
    instance: 'test',
    hubDir: ctx.hubDir,
    ...extra,
  });
  const started = Date.now();
  while (!res.writableEnded && Date.now() - started < 3000) await new Promise((r) => setTimeout(r, 2));
  return { status, json: text ? JSON.parse(text) : undefined, text };
}

const OPENCODE_KEY_ENV = { OPENCODE_A4_TEST_KEY: 'oc_test_key', NODE_ENV: 'test' };

describe('A4 — OpenCode opencode_go alias pricing + auto refresh', () => {
  it('auto refresh maps opencode_go models.dev prices onto OpenCode models', async () => {
    const ctx = setupStore();
    try {
      ctx.store.addProvider({
        id: 'opencode', label: 'OpenCode', kind: 'api', baseUrl: 'https://opencode.ai/inference/go/v1',
        apiFormat: 'openai', apiKey: 'oc_test_key',
        models: [{ id: 'deepseek-v4.1-flash', context_window: 1000000 }],
      });
      const catalog = makePricingCatalog({
        opencode_go: { models: { 'deepseek-v4.1-flash': { cost: { input: 0.0005, output: 0.002 } } } },
      });
      const result = await autoRefreshProviderPricingForHub(
        { store: ctx.store, hubDir: ctx.hubDir, providerId: 'opencode', trigger: 'models_update' },
        { env: OPENCODE_KEY_ENV, pricingCatalog: catalog, allowAutoRefresh: true },
      );
      expect(result.attempted).toBe(true);
      expect(result.ok).toBe(true);
      expect(result.updatedModels).toBe(1);
      const models = ctx.store.getConfigs().providers.providers.find((p) => p.id === 'opencode')?.models ?? [];
      const model = models.find((m) => m.id === 'deepseek-v4.1-flash');
      expect(model).toMatchObject({
        price_source: 'models_dev',
        price_per_1m_in: 0.0005,
        price_per_1m_out: 0.002,
        price_currency: 'USD',
      });
    } finally {
      ctx.store.dispose();
    }
  });

  it('surfaces stale warnings without throwing when pricing catalog refresh fails', async () => {
    const ctx = setupStore();
    try {
      ctx.store.addProvider({
        id: 'opencode', label: 'OpenCode', kind: 'api', baseUrl: 'https://opencode.ai/inference/go/v1',
        apiFormat: 'openai', apiKey: 'oc_test_key',
        models: [{ id: 'deepseek-v4.1-flash', context_window: 1000000 }],
      });
      const catalog = makePricingCatalog({}, true);
      const result = await autoRefreshProviderPricingForHub(
        { store: ctx.store, hubDir: ctx.hubDir, providerId: 'opencode', trigger: 'discovery' },
        { env: OPENCODE_KEY_ENV, pricingCatalog: catalog, allowAutoRefresh: true },
      );
      expect(result.attempted).toBe(true);
      expect(result.ok).toBe(false);
      expect(result.stale).toBe(true);
      expect(result.warnings).toContain('pricing stale');
      const model = ctx.store.getConfigs().providers.providers.find((p) => p.id === 'opencode')?.models?.[0];
      expect(model?.price_per_1m_in).toBeUndefined();
    } finally {
      ctx.store.dispose();
    }
  });

  it('skips auto refresh under test without injected seams', async () => {
    const ctx = setupStore();
    try {
      ctx.store.addProvider({
        id: 'opencode', label: 'OpenCode', kind: 'api', baseUrl: 'https://opencode.ai/inference/go/v1',
        apiFormat: 'openai', apiKey: 'oc_test_key',
        models: [{ id: 'deepseek-v4.1-flash', context_window: 1000000 }],
      });
      const result = await autoRefreshProviderPricingForHub(
        { store: ctx.store, hubDir: ctx.hubDir, providerId: 'opencode', trigger: 'startup' },
        { env: OPENCODE_KEY_ENV, timeoutMs: 50 },
      );
      expect(result.attempted).toBe(false);
      expect(result.skipped).toBe('test_guard');
    } finally {
      ctx.store.dispose();
    }
  });

  it('runs auto pricing refresh after HTTP model discovery and populates prices', async () => {
    const ctx = setupStore();
    try {
      ctx.store.addProvider({
        id: 'opencode', label: 'OpenCode', kind: 'api', baseUrl: 'https://opencode.ai/inference/go/v1',
        apiFormat: 'openai', apiKey: 'oc_test_key',
        models: [{ id: 'deepseek-v4.1-flash', context_window: 1000000 }],
      });
      const catalog = makePricingCatalog({
        opencode_go: { models: { 'deepseek-v4.1-flash': { cost: { input: 0.0005, output: 0.002 } } } },
      });
      const res = await callHub(ctx, 'POST', '/_hub/provider/discover-models', { providerId: 'opencode' }, {
        providerDiscoveryDeps: {
          env: OPENCODE_KEY_ENV,
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
          requestFn: async () => ({
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [{ id: 'deepseek-v4.1-flash' }] }),
          }),
        },
        providerPricingDeps: { env: OPENCODE_KEY_ENV, allowAutoRefresh: true },
        pricingCatalog: catalog,
      });
      expect(res.status).toBe(200);
      expect(res.json.ok).toBe(true);
      expect(res.json.pricingRefresh?.attempted).toBe(true);
      const model = ctx.store.getConfigs().providers.providers.find((p) => p.id === 'opencode')?.models?.[0];
      expect(model).toMatchObject({ price_source: 'models_dev', price_per_1m_in: 0.0005, price_per_1m_out: 0.002 });
    } finally {
      ctx.store.dispose();
    }
  });
});
