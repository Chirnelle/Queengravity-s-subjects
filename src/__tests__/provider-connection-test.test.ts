import { describe, expect, it, vi } from 'vitest';
import { testProviderConnectionForHub } from '../hub/providerConnectionTest';
import { AgyOfficialCatalog } from '../hub/agyOfficialCatalog';
import { AgyOfficialCoordinator } from '../hub/agyOfficialCoordinator';
import { renderAgyOfficialCard, renderCapabilityCard, renderDeepseekCard } from '../hud/providerCards';
import type { ProviderConfig } from '../hub/types';

function mockStore(providers: ProviderConfig[]) {
  return {
    getConfigs: () => ({
      providers: { version: 1 as const, providers },
      tiers: { version: 1 as const, tiers: {} },
    }),
  } as never;
}

describe('testProviderConnectionForHub — all provider kinds', () => {
  it('tests API providers with real 16-token inference + tool probe across Multi-API Key Pool slots', async () => {
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const auth = headers.authorization || headers.Authorization || '';
      if (auth.includes('bad-key')) {
        return {
          status: 401,
          text: async () => JSON.stringify({ error: { message: 'Invalid API key' } }),
        } as unknown as Response;
      }
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'pong' } }],
          }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const store = mockStore([
      {
        id: 'deepseek',
        label: 'DeepSeek',
        driver: 'api_agent',
        quota_driver: 'balance_api',
        api_format: 'openai',
        base_url: 'https://api.deepseek.com',
        apiKey: 'sk-good-key',
        apiKeys: [
          { id: 'backup', label: 'Backup', apiKey: 'sk-bad-key', enabled: true },
        ],
        models: [{ id: 'deepseek-chat', context_window: 65536 }],
      },
    ]);

    const res = await testProviderConnectionForHub(
      { store, providerId: 'deepseek' },
      { fetchImpl },
    );
    expect(res.ok).toBe(true);
    expect(res.kind).toBe('api');
    expect(res.details?.supportsTools).toBe(true);
    expect(res.details?.keySlotResults?.length).toBe(2);
    expect(res.details?.warning).toContain('Backup');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('supports unsaved apiKey/baseUrl override and surfaces real 401 failures', async () => {
    const fetchImpl = vi.fn(async () => ({
      status: 401,
      text: async () => JSON.stringify({ error: { message: 'Unauthorized' } }),
    })) as unknown as typeof fetch;

    const store = mockStore([
      {
        id: 'custom_relay',
        label: 'Custom Relay',
        driver: 'api_agent',
        quota_driver: 'rate_limit',
        api_format: 'openai',
        base_url: 'https://relay.example.com/v1',
        models: [{ id: 'gpt-4o-mini', context_window: 128000 }],
      },
    ]);

    const res = await testProviderConnectionForHub(
      { store, providerId: 'custom_relay', apiKey: 'sk-unsaved-bad' },
      { fetchImpl },
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe('auth');
    expect(res.details?.statusCode).toBe(401);
  });

  it('tests Local/Ollama endpoints via /api/tags with loaded model warning', async () => {
    const fetchImpl = vi.fn(async () => ({
      status: 200,
      text: async () => JSON.stringify({ models: [{ name: 'qwen2.5:7b' }] }),
    })) as unknown as typeof fetch;

    const store = mockStore([
      {
        id: 'ollama',
        label: 'Ollama',
        category: 'local',
        driver: 'api_agent',
        quota_driver: 'local_ledger',
        base_url: 'http://localhost:11434',
        models: [{ id: 'llama3.3:70b', context_window: 65536 }],
      },
    ]);

    const res = await testProviderConnectionForHub(
      { store, providerId: 'ollama' },
      { fetchImpl },
    );
    expect(res.ok).toBe(true);
    expect(res.kind).toBe('local');
    expect(res.details?.modelsCount).toBe(1);
    expect(res.details?.warning).toContain('llama3.3:70b');
  });

  it('tests WorkBuddy via real ACP probe', async () => {
    const store = mockStore([
      {
        id: 'workbuddy-cn',
        label: 'WorkBuddy CN',
        driver: 'cli_subagent',
        quota_driver: 'oauth_credits',
        models: [],
      },
    ]);
    const workbuddyAuth = {
      probe: vi.fn(async () => ({
        ok: true,
        outcome: 'ok',
        models: { availableModels: [{ id: 'm1' }, { id: 'm2' }] },
      })),
    };

    const res = await testProviderConnectionForHub(
      { store, providerId: 'workbuddy-cn' },
      { workbuddyAuth: workbuddyAuth as never },
    );
    expect(res.ok).toBe(true);
    expect(res.kind).toBe('cli');
    expect(res.details?.modelsCount).toBe(2);
    expect(workbuddyAuth.probe).toHaveBeenCalledWith('workbuddy-cn');
  });

  it('tests IDE provider by verifying listening bridge reachability', async () => {
    const fetchImpl = vi.fn(async () => ({ status: 200, text: async () => 'ok' })) as unknown as typeof fetch;
    const store = mockStore([
      {
        id: 'trae_ide',
        label: 'TRAE IDE',
        driver: 'ide',
        category: 'ide',
        quota_driver: 'rate_limit',
        ideType: 'trae',
        models: [],
      },
    ]);

    const res = await testProviderConnectionForHub(
      { store, providerId: 'trae_ide' },
      {
        fetchImpl,
        traeWorker: {
          getStatus: () => ({ state: 'ready', listening: true, bridgeUrl: 'http://127.0.0.1:41234/health' }),
        },
      },
    );
    expect(res.ok).toBe(true);
    expect(res.kind).toBe('ide');
    expect(res.details?.bridgeUrl).toBe('http://127.0.0.1:41234/health');
  });

  it('tests Agy Official with zero quota spend and dynamic catalog discovery', async () => {
    const catalog = new AgyOfficialCatalog({
      discoverFn: async () => ({
        available: true,
        models: [{ slug: 'official-dynamic-pro', tier: 'pro' }],
      }),
    });
    const coordinator = new AgyOfficialCoordinator({ catalog });
    const store = mockStore([
      {
        id: 'agy_official',
        label: 'Agy Official',
        driver: 'agy_official_native',
        quota_driver: 'agy_official_ledger',
        enabled: false,
        escalation_only: true,
        models: [],
      },
    ]);

    const res = await testProviderConnectionForHub(
      { store, providerId: 'agy_official' },
      { agyOfficialCatalog: catalog, agyOfficialCoordinator: coordinator },
    );
    expect(res.ok).toBe(true);
    expect(res.kind).toBe('agy_official');
    expect(res.details?.modelId).toBe('official-dynamic-pro');
    expect(res.details?.warning).toContain('disabled by default');
  });

  it('renders Test connection button and live feedback across API, DeepSeek, Local, IDE, CLI, and Agy Official cards', () => {
    const tests = {
      deepseek: { status: 'ok' as const, summary: '✓ Connected (120ms · deepseek-chat · tools OK)' },
      agy_official: { status: 'ok' as const, summary: '✓ Official CLI ready' },
      ollama: { status: 'error' as const, summary: '✗ Connection failed (ECONNREFUSED)' },
    };

    const dsHtml = renderDeepseekCard({
      selectedProviderId: 'deepseek',
      now: Date.now(),
      subagentConfig: null,
      stats: null,
      providerConnectionTests: tests,
      snapshot: {
        providers: [
          {
            id: 'deepseek',
            label: 'DeepSeek',
            driver: 'api_agent',
            quota_driver: 'balance_api',
            configured: true,
            hasApiKey: true,
            models: [],
          },
        ],
        state: {},
      },
    } as never);
    expect(dsHtml).toContain('data-agy-hub-control="test-provider-connection"');
    expect(dsHtml).toContain('Connected (120ms');

    const agyHtml = renderAgyOfficialCard({
      selectedProviderId: 'agy_official',
      now: Date.now(),
      providerConnectionTests: tests,
      snapshot: {
        providers: [
          {
            id: 'agy_official',
            label: 'Agy Official',
            driver: 'agy_official_native',
            quota_driver: 'agy_official_ledger',
            configured: false,
            models: [],
          },
        ],
        state: {},
      },
    } as never);
    expect(agyHtml).toContain('data-agy-hub-control="test-provider-connection"');
    expect(agyHtml).toContain('Official CLI ready');

    const ollamaHtml = renderCapabilityCard({
      selectedProviderId: 'ollama',
      now: Date.now(),
      providerConnectionTests: tests,
      snapshot: {
        providers: [
          {
            id: 'ollama',
            label: 'Ollama',
            category: 'local',
            driver: 'api_agent',
            quota_driver: 'local_ledger',
            configured: true,
            baseUrl: 'http://localhost:11434',
            models: [],
          },
        ],
        state: {},
      },
    } as never);
    expect(ollamaHtml).toContain('data-agy-hub-control="test-provider-connection"');
    expect(ollamaHtml).toContain('ECONNREFUSED');
  });

  it('renders a SINGLE API key input and unified Imported API Keys list with masked preview, rename, and delete', () => {
    const html = renderCapabilityCard({
      selectedProviderId: 'openrouter_free',
      now: Date.now(),
      snapshot: {
        providers: [
          {
            id: 'openrouter_free',
            label: 'OpenRouter (Free)',
            driver: 'api_agent',
            quota_driver: 'rate_limit',
            configured: true,
            hasApiKey: true,
            apiKeySlots: [
              { id: 'default', label: 'API #1', enabled: true, configured: true, maskedKey: 'sk-o...1111', isPrimary: true },
              { id: 'key-2', label: 'Work Key', enabled: true, configured: true, maskedKey: 'sk-w...2222' },
            ],
            models: [],
          },
        ],
        state: {},
      },
    } as never);

    // Exactly ONE API key input field (no legacy duplicate extra-key-value input)
    expect(html.match(/data-agy-hub-input="provider-api-key"/g)?.length).toBe(1);
    expect(html).not.toContain('provider-extra-key-value');
    // Unified Imported API Keys list with masked preview, rename, and delete
    expect(html).toContain('Imported API Keys (2)');
    expect(html).toContain('sk-o...1111');
    expect(html).toContain('sk-w...2222');
    expect(html).toContain('data-agy-hub-control="provider-rename-api-key"');
    expect(html).toContain('data-agy-hub-control="provider-remove-api-key"');
  });
});
