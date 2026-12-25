import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HubStateStore } from '../hub/stateStore';
import { resolveEffectiveStateForSession } from '../hub/types';
import { discoverProviderModelsForHub } from '../hub/providerDiscovery';
import { renderCapabilityCard } from '../hud/providerCards';
import { HUD_FREE_BLUEPRINTS, parseHudFreeBatchKeys, renderOverviewPanel } from '../hud/overviewPanel';
import { getProviderLoginUrl } from '../hub/iconResolver';

function mkTmpHubDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-req039-'));
}

describe('REQ-039 & End-to-End Audit Fixes', () => {
  it('REQ-039: isolates disabledProviders and providerPriority per session with persistence', () => {
    const dir = mkTmpHubDir();
    try {
      const store = new HubStateStore({ dataDir: dir });
      store.setProviderDisabled('deepseek', true, 'sess-alpha');
      store.setProviderPriority({ enabled: true, order: ['openrouter', 'deepseek'] }, 'sess-alpha');

      const globalState = store.getState();
      expect(globalState.disabledProviders ?? []).not.toContain('deepseek');
      expect(globalState.providerPriority?.enabled).not.toBe(true);

      const alphaEffective = store.getEffectiveState('sess-alpha');
      expect(alphaEffective.disabledProviders).toContain('deepseek');
      expect(alphaEffective.providerPriority).toEqual({
        enabled: true,
        order: ['openrouter', 'deepseek'],
      });

      const betaEffective = store.getEffectiveState('sess-beta');
      expect(betaEffective.disabledProviders ?? []).not.toContain('deepseek');
      expect(betaEffective.providerPriority?.enabled).not.toBe(true);

      // Reload from disk to verify persistence migration keeps session disabledProviders & providerPriority
      const reloaded = new HubStateStore({ dataDir: dir });
      const alphaReloaded = resolveEffectiveStateForSession(reloaded.getState(), 'sess-alpha');
      expect(alphaReloaded.disabledProviders).toContain('deepseek');
      expect(alphaReloaded.providerPriority?.order).toEqual(['openrouter', 'deepseek']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('REQ-032: preserves model available=false and unavailableReason on config update and supports Qoder/Trae discovery', async () => {
    const dir = mkTmpHubDir();
    try {
      const store = new HubStateStore({ dataDir: dir });
      const snap = store.updateProviderConfig('qoder-cn', {
        models: [
          { id: 'qoder-pro', context_window: 200000, available: true },
          { id: 'qoder-ultra', context_window: 200000, available: false, unavailableReason: 'plan_restricted' },
        ],
        mergeMode: 'replace',
      });
      const qoder = snap.providers.find((p) => p.id === 'qoder-cn');
      expect(qoder?.models.find((m) => m.id === 'qoder-ultra')?.available).toBe(false);
      expect(qoder?.models.find((m) => m.id === 'qoder-ultra')?.unavailableReason).toBe('plan_restricted');

      // discoverProviderModelsForHub should not throw "CLI providers do not expose an HTTP model list" for qoder-cn
      const disc = await discoverProviderModelsForHub({ store, providerId: 'qoder-cn' });
      expect(disc.resolvedFormat).toBe('cli');
      expect(disc.error?.code).not.toBe('unsupported_provider');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  it('REQ-033: Qoder card renders CN/Global switch, Refresh Models button, and real checkin quota in Quota Hero', () => {
    const html = renderCapabilityCard({
      selectedProviderId: 'qoder-cn',
      now: Date.now(),
      snapshot: {
        providers: [
          {
            id: 'qoder-cn',
            label: 'Qoder CN',
            driver: 'cli_subagent',
            quotaDriver: 'local_ledger',
            configured: true,
            category: 'cli',
            models: [
              { id: 'auto', context_window: 200000, available: true },
              { id: 'claude-opus-4', context_window: 200000, available: false, unavailableReason: 'pro_only' },
            ],
            thinkingKinds: 'none',
            hasApiKey: false,
          } as any,
          {
            id: 'qoder-global',
            label: 'Qoder Global',
            driver: 'cli_subagent',
            quotaDriver: 'local_ledger',
            configured: true,
            category: 'cli',
            models: [{ id: 'auto', context_window: 200000 }],
            thinkingKinds: 'none',
            hasApiKey: false,
          } as any,
        ],
        providerCheckins: {
          'qoder-cn': {
            providerId: 'qoder-cn',
            label: 'Qoder CN',
            status: 'checked_in',
            quota: { remaining: 420, total: 500, planName: 'Free Monthly' },
          } as any,
        },
        state: {
          quotas: {},
          providerSettings: {},
          disabledProviders: [],
          routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
        } as any,
      } as any,
    });
    expect(html).toContain('data-agy-region-switch="qoder"');
    expect(html).toContain('国内版 CN');
    expect(html).toContain('国际版 Global');
    expect(html).toContain('420 / 500');
    expect(html).toContain('Free Monthly');
    expect(html).toContain('data-agy-hub-control="provider-fetch-models"');
    expect(html).toContain('[pro_only]');
  });

  it('REQ-035 & REQ-036 / REQ-055: Overview panel renders 19 clickable free blueprints (incl. FreeAI.com) and group Check button', () => {
    expect(HUD_FREE_BLUEPRINTS.length).toBe(19);
    const html = renderOverviewPanel({
      selectedProviderId: 'overview',
      now: Date.now(),
      groupProbeStatus: { 'free-pool': '2/2 healthy' },
      snapshot: {
        providers: [],
        state: {
          routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
          architecture: { mode: 'demiurge' },
          providerGroups: {
            'free-pool': {
              id: 'free-pool',
              name: 'Free Pool',
              providerIds: ['groq_free', 'openrouter_free'],
              enabled: true,
              taskScope: 'readonly_and_simple',
              autoBalance: true,
            },
          },
        } as any,
      } as any,
    });
    expect(html).toContain('data-agy-hub-control="pick-free-blueprint"');
    expect(html).toContain('data-agy-hub-control="open-free-key-url"');
    expect(html).toContain('data-agy-hub-control="batch-import-free-keys"');
    expect(html).toContain('Google AI Studio');
    expect(html).toContain('OVH AI Endpoints');
    expect(html).toContain('data-agy-hub-control="probe-provider-group"');
    expect(html).toContain('2/2 healthy');
  });

  it('Plan A: all 19 free blueprints have HTTPS Key console URLs and parseHudFreeBatchKeys parses flexible formats', () => {
    for (const bp of HUD_FREE_BLUEPRINTS) {
      const url = getProviderLoginUrl(bp.id);
      expect(url, `missing console URL for ${bp.id}`).toMatch(/^https:\/\//);
    }
    const parsed = parseHudFreeBatchKeys(`
      # comment line
      groq_free=gsk_test_123
      Google AI Studio: AIza_test_456
      openrouter, sk-or-test-789
      unknown_vendor=xyz
    `);
    expect(parsed.items.map((i) => i.id)).toEqual(['groq_free', 'google_gemini', 'openrouter_free']);
    expect(parsed.unmatched).toEqual(['unknown_vendor']);
  });
});
