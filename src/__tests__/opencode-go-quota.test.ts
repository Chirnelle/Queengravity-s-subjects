import { describe, expect, it, vi } from 'vitest';
import { runApiAgentTask } from '../hub/drivers/apiAgent';
import {
  isOpenCodeProvider,
  parseOpenCodeGoQuotaPayload,
  refreshBalanceApiQuota,
  refreshOpenCodeGoQuota,
} from '../hub/quota/balanceApi';
import { HUD_CSS } from '../hud/styles';
import type { ProviderConfig } from '../hub/types';

const opencodeProvider: ProviderConfig = {
  id: 'opencode_go',
  label: 'OpenCode Go',
  driver: 'api_agent',
  quota_driver: 'balance_api',
  api_format: 'openai',
  base_url: 'https://opencode.ai/zen/v1',
  models: [{ id: 'opencode-go-default', context_window: 200000 }],
};

describe('REQ-027 — 4-row provider list height and OpenCode Go 5-hour rolling quota', () => {
  it('expands .agy-hub-prov-list max-height to 184px so 4 providers fit simultaneously', () => {
    expect(HUD_CSS).toContain('.agy-hub-prov-list{display:flex;flex-direction:column;gap:2px;max-height:184px;');
  });

  it('parses OpenCode Console Go 5h rolling window percentage, spend, and remaining balance', async () => {
    expect(isOpenCodeProvider(opencodeProvider)).toBe(true);
    const parsed = parseOpenCodeGoQuotaPayload({
      window_5h: { used_percent: 35, spent_usd: 1.4, limit_usd: 4.0, reset_at: '2026-12-20T18:00:00Z' },
    });
    expect(parsed).toEqual({
      usedPercent: 35,
      remainingPercent: 65,
      spentUsd: 1.4,
      limitUsd: 4.0,
      remainingUsd: 2.6,
      resetAt: '2026-12-20T18:00:00Z',
    });

    const snap = await refreshBalanceApiQuota(opencodeProvider, 'test-key', async () => ({
      status: 200,
      body: JSON.stringify({ window_5h: { used_percent: 80, spent_usd: 3.2, limit_usd: 4.0 } }),
    }));
    expect(snap.status).toBe('warn');
    expect(snap.window5hRemainingPct).toBe(20);
    expect(snap.spentTodayUsd).toBe(3.2);
    expect(snap.balance).toBeCloseTo(0.8, 5);
    expect(snap.currency).toBe('USD');
  });

  it('falls back to local 5h percentage window when OpenCode console API requires browser session', async () => {
    const snap = await refreshOpenCodeGoQuota(
      opencodeProvider,
      'test-key',
      async () => ({ status: 401, body: '{"error":"cookie_required"}' }),
      22.5,
    );
    expect(snap.status).toBe('ok');
    expect(snap.source).toBe('opencode_go_5h_local');
    expect(snap.window5hRemainingPct).toBe(77.5);
    expect(snap.balance).toBe(77.5);
    expect(snap.currency).toBe('%');
  });

  it('normalizes opencode.ai/inference/go to /v1/chat/completions and attaches x-opencode-session header', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    const mockFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'pong' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const res = await runApiAgentTask({
      provider: {
        id: 'opencode',
        label: 'Opencode',
        driver: 'api_agent',
        quota_driver: 'rate_limit',
        api_format: 'openai',
        base_url: 'https://opencode.ai/inference/go',
        models: [{ id: 'deepseek-v4.1-flash', context_window: 1000000 }],
      },
      model: { id: 'deepseek-v4.1-flash', context_window: 1000000 },
      apiKey: 'oc_test_key',
      prompt: 'ping',
      fetch: mockFetch,
    });

    expect(res.text).toBe('pong');
    expect(capturedUrl).toBe('https://opencode.ai/inference/go/v1/chat/completions');
    expect(capturedHeaders['x-opencode-session']).toMatch(/^ses_[a-f0-9]{16}$/);
    expect(capturedHeaders['x-opencode-request']).toMatch(/^req_[a-f0-9]{16}$/);
  });

  it('dispatches OpenCode balance_api quota even when provider quota_driver is rate_limit', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { HubStateStore } = await import('../hub/stateStore');
    const { QuotaManager } = await import('../hub/quota');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-oc-balance-'));
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    fs.writeFileSync(path.join(hubDir, 'providers.json'), JSON.stringify({
      version: 1,
      providers: [{
        id: 'opencode', label: 'OpenCode', driver: 'api_agent', quota_driver: 'rate_limit',
        api_format: 'openai', base_url: 'https://opencode.ai/inference/go',
        api_key_ref: 'env:OPENCODE_BALANCE_TEST_KEY',
        models: [{ id: 'test-model', context_window: 100000 }],
      }],
    }), 'utf8');
    const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env: { OPENCODE_BALANCE_TEST_KEY: 'oc_test_key' } });
    const resolveDeps = { env: { OPENCODE_BALANCE_TEST_KEY: 'oc_test_key' } };
    const quotaOk = new QuotaManager({ store, hubDir, resolveDeps, fetchImpl: async () => ({ status: 200, body: JSON.stringify({ window_5h: { used_percent: 42, spent_usd: 1.2, limit_usd: 4 } }) }) });
    const snapOk = await quotaOk.refreshProvider('opencode');
    expect(snapOk.driver).toBe('balance_api');
    expect(snapOk.source).toBe('opencode_go_5h');
    const quotaFail = new QuotaManager({ store, hubDir, resolveDeps, fetchImpl: async () => ({ status: 401, body: '{"error":"cookie_required"}' }) });
    const snapFail = await quotaFail.refreshProvider('opencode');
    expect(snapFail.driver).toBe('balance_api');
    expect(snapFail.source).toBe('opencode_go_5h_unavailable');
    expect(snapFail.source).not.toBe('rate_limit');
    expect(snapFail.status).toBe('unavailable');
    expect(snapFail.balance).toBeUndefined();
    expect(snapFail.window5hRemainingPct).toBeUndefined();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('reports explicit unavailable state without fabricated 100% balance when API fails and no local usage exists', async () => {
    const failFetch = async () => ({ status: 401, body: '{"error":"cookie_required"}' });
    const snap = await refreshOpenCodeGoQuota(opencodeProvider, 'test-key', failFetch);
    expect(snap.status).toBe('unavailable');
    expect(snap.source).toBe('opencode_go_5h_unavailable');
    expect(snap.cooldownReason).toBe('quota_api_unavailable');
    expect(snap.balance).toBeUndefined();
    expect(snap.currency).toBeUndefined();
    expect(snap.window5hRemainingPct).toBeUndefined();

    const viaBalance = await refreshBalanceApiQuota(opencodeProvider, 'test-key', failFetch);
    expect(viaBalance.status).toBe('unavailable');
    expect(viaBalance.balance).toBeUndefined();
  });

  it('uses real local 5h usage only when explicitly provided', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { HubStateStore } = await import('../hub/stateStore');
    const { QuotaManager } = await import('../hub/quota');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-oc-local5h-'));
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    fs.writeFileSync(path.join(hubDir, 'providers.json'), JSON.stringify({
      version: 1,
      providers: [{
        id: 'opencode', label: 'OpenCode', driver: 'api_agent', quota_driver: 'rate_limit',
        api_format: 'openai', base_url: 'https://opencode.ai/inference/go',
        api_key_ref: 'env:OPENCODE_LOCAL5H_TEST_KEY',
        models: [{ id: 'test-model', context_window: 100000 }],
      }],
    }), 'utf8');
    const env = { OPENCODE_LOCAL5H_TEST_KEY: 'oc_test_key' };
    const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env });
    const failFetch = async () => ({ status: 401, body: '{"error":"cookie_required"}' });
    const quotaLocal = new QuotaManager({
      store, hubDir, resolveDeps: { env }, fetchImpl: failFetch,
      localOpenCodeUsage5hPct: (provider) => (provider.id === 'opencode' ? 22.5 : undefined),
    });
    const snap = await quotaLocal.refreshProvider('opencode');
    expect(snap.status).toBe('ok');
    expect(snap.source).toBe('opencode_go_5h_local');
    expect(snap.balance).toBe(77.5);
    expect(snap.window5hRemainingPct).toBe(77.5);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});
