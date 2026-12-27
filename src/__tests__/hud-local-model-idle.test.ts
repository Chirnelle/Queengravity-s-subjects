import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import type { HubPublicSnapshot, Stats, VisibleProviderSummary } from '../hud/types';
import { renderLocalModelIdleCard } from '../hud/overviewPanel';
import { renderHubPanel } from '../hud/providerCards';
import { createFloatingHub } from '../hud/floatingHub';

function makeProvider(overrides: Partial<VisibleProviderSummary> = {}): VisibleProviderSummary {
  return {
    id: 'deepseek',
    label: 'DeepSeek',
    driver: 'api_agent',
    quota_driver: 'balance_api',
    configured: true,
    models: [],
    thinkingKinds: 'field',
    hasApiKey: true,
    ...overrides,
  };
}

function makeStats(): Stats {
  return {
    success: true,
    configured: true,
    active: false,
    activeSince: null,
    session: {
      inputTokens: 0,
      outputTokens: 0,
      cacheHitTokens: 0,
      cacheMissTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      requests: 0,
    },
    today: {
      inputTokens: 0,
      outputTokens: 0,
      cacheHitTokens: 0,
      cacheMissTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      requests: 0,
    },
    balance: {
      isAvailable: true,
      currency: 'CNY',
      totalBalance: '10',
      grantedBalance: null,
      toppedUpBalance: null,
      fetchedAt: null,
      refreshing: false,
    },
    recent: [],
    sessionEffort: null,
    orchestrator: { model: 'deepseek-chat', isDeepseek: true },
    orchestratorEffort: 'medium',
    subagentEffort: 'low',
    subagentModel: 'ds-sub',
  } as unknown as Stats;
}

function makeSnapshot(overrides: Partial<HubPublicSnapshot> = {}): HubPublicSnapshot {
  const now = 1_000_000;
  const base: HubPublicSnapshot = {
    version: 1,
    cliReady: true,
    tiers: {},
    providers: [
      makeProvider({ id: 'deepseek', label: 'DeepSeek', category: 'official' }),
      makeProvider({
        id: 'ollama',
        label: 'Ollama',
        category: 'local',
        endpoint: 'http://127.0.0.1:11434/v1',
        models: [{ id: 'qwen4', context_window: 32768 }],
      }),
    ],
    state: {
      version: 1,
      updatedAt: new Date(0).toISOString(),
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: 10 },
      workbuddy: {
        enabled: false,
        selectedModel: 'workbuddy-default',
        allowAutoModelSwitch: true,
        autoSwitchScope: 'per_task',
        allowedAutoModels: [],
        maxTurns: 15,
        creditFuseLimit: 0,
        officialCredits: null,
        activeTaskSpentCredits: 0,
        expiringSoon: [],
        quotaSource: 'unconfigured',
        lastSyncAt: null,
      },
      providerSettings: {},
      cooldowns: {},
      quotas: {},
      tasks: [],
      ui: { pinnedSlots: ['deepseek'] },
      localModelLifecycle: { enabled: true, idleTimeoutMs: 600_000 },
    },
    localModelsStatus: {
      config: { enabled: true, idleTimeoutMs: 600_000 },
      providers: [
        {
          providerId: 'ollama',
          endpoint: 'http://127.0.0.1:11434/v1',
          models: ['qwen4'],
          inFlight: 0,
          lastActivityAt: now - 120_000,
          lastUnloadAt: null,
          hasManagedStopper: false,
          nextUnloadAt: now + 480_000,
        },
      ],
      updatedAt: now,
    },
    activeSubagents: [],
    errorAgentCount: 0,
  };
  return { ...base, ...overrides };
}

function makeDeps(snapshot: HubPublicSnapshot | null, selectedProviderId = 'overview', now = 1_000_000) {
  return {
    stats: makeStats(),
    snapshot,
    subagentConfig: null,
    now,
    selectedProviderId,
  };
}

function makeHub(overrides: Partial<Record<string, any>> = {}, snapshot: HubPublicSnapshot = makeSnapshot()) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const win = dom.window as unknown as Window & typeof globalThis;
  if (!win.matchMedia) {
    win.matchMedia = (() => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof win.matchMedia;
  }
  const ipc = {
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
      if (overrides[channel] !== undefined) {
        return typeof overrides[channel] === 'function' ? overrides[channel](...args) : overrides[channel];
      }
      if (channel === 'deepseek:get-stats') return makeStats();
      if (channel === 'hub:get-state') return snapshot;
      return { success: true };
    }),
    on: vi.fn(),
    send: vi.fn(),
    removeListener: vi.fn(),
  };
  const hub = createFloatingHub({
    ipc: ipc as never,
    document: dom.window.document,
    window: win,
  });
  const flush = async (ms = 25) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  };
  const openOverview = async () => {
    const popover = dom.window.document.getElementById('agy-deepseek-popover')!;
    const overviewBtn = popover.querySelector<HTMLElement>(
      'button.agy-hub-keystone[data-agy-hub-control="select-provider"][data-agy-hub-value="overview"]',
    );
    if (overviewBtn) {
      overviewBtn.click();
      await flush();
    }
    return popover;
  };
  return { dom, win, hub, ipc, flush, openOverview };
}

describe('REQ-011 — HUD local model idle shutdown controls', () => {
  it('renders compact single-line selects with OFF at bottom and omits provider list/toggles', () => {
    const snapshot = makeSnapshot();
    const html = renderLocalModelIdleCard(snapshot, 1_000_000);
    expect(html).toContain('data-agy-local-idle-card="true"');
    expect(html).toContain('Idle Shutdown');
    expect(html).not.toContain('data-agy-hub-control="local-model-idle-toggle"');
    expect(html).not.toContain('data-agy-hub-control="cli-idle-toggle"');
    expect(html).not.toContain('data-agy-hub-control="ide-idle-toggle"');
    expect(html).not.toContain('agy-hub-local-idle-list');
    expect(html).toContain('data-agy-hub-control="local-model-idle-timeout"');
    expect(html).toContain('<option value="10" selected>10m</option>');
    expect(html).toContain('<option value="0">OFF</option></select>');
    expect(html).toContain('data-agy-hub-control="local-model-unload"');
    expect(html).toContain('data-agy-hub-control="cli-idle-timeout"');
    expect(html).toContain('data-agy-hub-control="ide-idle-timeout"');

    // Included in Overview; Check-in, Subagent Overrides, and TRAE Worker are omitted from Overview.
    const overviewHtml = renderHubPanel(makeDeps(snapshot, 'overview', 1_000_000));
    expect(overviewHtml).toContain('data-agy-local-idle-card="true"');
    expect(overviewHtml).not.toContain('data-agy-hub-control="subagent-override"');
    expect(overviewHtml).not.toContain('TRAE IDE Worker');

    // Hidden when no local/CLI/IDE providers or lifecycle status exist.
    const officialOnly = makeSnapshot({
      providers: [makeProvider({ id: 'deepseek', label: 'DeepSeek', category: 'official' })],
      localModelsStatus: undefined,
      state: {
        ...snapshot.state,
        localModelLifecycle: undefined,
      },
    });
    expect(renderLocalModelIdleCard(officialOnly, 1_000_000)).toBe('');
    expect(renderHubPanel(makeDeps(officialOnly, 'overview', 1_000_000))).not.toContain(
      'data-agy-local-idle-card="true"',
    );
  });

  it('selects OFF option when category is disabled and shows selected minutes when enabled', () => {
    const enabledSnapshot = makeSnapshot({
      localModelsStatus: {
        config: { enabled: true, idleTimeoutMs: 1_800_000, cliEnabled: true, cliIdleTimeoutMs: 1_800_000, ideEnabled: true, ideIdleTimeoutMs: 600_000 },
        providers: [],
        updatedAt: 1_000_000,
      },
    });
    const enabledHtml = renderLocalModelIdleCard(enabledSnapshot, 1_000_000);
    expect(enabledHtml).toContain('<option value="30" selected>30m</option>');

    const disabledSnapshot = makeSnapshot({
      localModelsStatus: {
        config: { enabled: false, idleTimeoutMs: 600_000, cliEnabled: false, cliIdleTimeoutMs: 1_800_000, ideEnabled: false, ideIdleTimeoutMs: 600_000 },
        providers: [],
        updatedAt: 1_000_000,
      },
    });
    const disabledHtml = renderLocalModelIdleCard(disabledSnapshot, 1_000_000);
    expect(disabledHtml).toContain('<option value="0" selected>OFF</option>');
  });

  it('dispatches enabled+timeout on time select, disabled on OFF select, and manual unload over hub IPC', async () => {
    const snapshot = makeSnapshot();
    const { dom, hub, ipc, flush, openOverview } = makeHub(
      {
        'hub:get-state': () => snapshot,
        'hub:set-local-model-idle': () => ({ success: true }),
        'hub:unload-local-model': () => ({ success: true, results: [] }),
      },
      snapshot,
    );
    await flush();
    await openOverview();

    const select = dom.window.document.querySelector<HTMLSelectElement>(
      'select[data-agy-hub-control="local-model-idle-timeout"]',
    )!;
    expect(select).toBeTruthy();

    select.value = '0';
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await flush();
    expect(ipc.invoke).toHaveBeenCalledWith('hub:set-local-model-idle', { enabled: false });

    select.value = '30';
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await flush();
    expect(ipc.invoke).toHaveBeenCalledWith('hub:set-local-model-idle', {
      enabled: true,
      idleTimeoutMinutes: 30,
    });

    dom.window.document
      .querySelector<HTMLElement>('[data-agy-hub-control="local-model-unload"]')!
      .click();
    await flush();
    expect(ipc.invoke).toHaveBeenCalledWith('hub:unload-local-model', {});

    hub.destroy();
    dom.window.close();
  });
});
