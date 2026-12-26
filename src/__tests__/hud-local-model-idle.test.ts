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
  it('renders the compact card only when local providers/status exist and shows countdown + timeout', () => {
    const snapshot = makeSnapshot();
    const html = renderLocalModelIdleCard(snapshot, 1_000_000);
    expect(html).toContain('data-agy-local-idle-card="true"');
    expect(html).toContain('Provider Idle Shutdown');
    expect(html).toContain('data-agy-hub-control="local-model-idle-toggle"');
    expect(html).toContain('data-agy-hub-value="0"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('data-agy-hub-control="local-model-idle-timeout"');
    expect(html).toContain('<option value="10" selected>10 min</option>');
    expect(html).toContain('data-agy-hub-control="local-model-unload"');
    expect(html).toContain('data-agy-hub-control="cli-idle-toggle"');
    expect(html).toContain('data-agy-hub-control="cli-idle-timeout"');
    expect(html).toContain('data-agy-hub-control="ide-idle-toggle"');
    expect(html).toContain('data-agy-hub-control="ide-idle-timeout"');
    expect(html).toContain('unloads in 8m00s');
    expect(html).toContain('qwen4');
    expect(html).toContain('Auto-unload idle providers — Local 10 min · CLI 30 min · IDE 10 min.');
    expect(html).toContain('data-agy-idle-badge="local">LOCAL</span>');

    // Included in the Overview panel body.
    expect(renderHubPanel(makeDeps(snapshot, 'overview', 1_000_000))).toContain(
      'data-agy-local-idle-card="true"',
    );

    // Hidden when no local providers or lifecycle status exist.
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

  it('shows disabled state, busy state and escapes labels', () => {
    const busySnapshot = makeSnapshot({
      providers: [
        makeProvider({
          id: 'ollama',
          label: '<script>alert(1)</script>',
          category: 'local',
          models: [{ id: 'qwen4', context_window: 32768 }],
        }),
      ],
      localModelsStatus: {
        config: { enabled: true, idleTimeoutMs: 1_800_000 },
        providers: [
          {
            providerId: 'ollama',
            models: ['qwen4'],
            inFlight: 2,
            lastActivityAt: 900_000,
            lastUnloadAt: null,
            hasManagedStopper: false,
            nextUnloadAt: null,
          },
        ],
        updatedAt: 1_000_000,
      },
    });
    const busyHtml = renderLocalModelIdleCard(busySnapshot, 1_000_000);
    expect(busyHtml).toContain('busy · 2 in flight');
    expect(busyHtml).toContain('<option value="30" selected>30 min</option>');
    expect(busyHtml).not.toContain('<script>alert(1)</script>');
    expect(busyHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');

    const disabledSnapshot = makeSnapshot({
      providers: [
        makeProvider({
          id: 'ollama',
          label: 'Ollama',
          category: 'local',
          models: [{ id: 'qwen4', context_window: 32768 }],
        }),
      ],
      localModelsStatus: {
        config: { enabled: false, idleTimeoutMs: 600_000 },
        providers: [
          {
            providerId: 'ollama',
            models: ['qwen4'],
            inFlight: 0,
            lastActivityAt: 900_000,
            lastUnloadAt: null,
            hasManagedStopper: false,
            nextUnloadAt: null,
          },
        ],
        updatedAt: 1_000_000,
      },
    });
    const disabledHtml = renderLocalModelIdleCard(disabledSnapshot, 1_000_000);
    expect(disabledHtml).toContain('data-agy-hub-value="1"');
    expect(disabledHtml).toContain('aria-pressed="false"');
    expect(disabledHtml).toContain('auto-unload off');
  });

  it('dispatches toggle, timeout select and manual unload over hub IPC', async () => {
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
    const popover = await openOverview();

    popover.querySelector<HTMLElement>('[data-agy-hub-control="local-model-idle-toggle"]')!.click();
    await flush();
    expect(ipc.invoke).toHaveBeenCalledWith('hub:set-local-model-idle', { enabled: false });

    const select = dom.window.document.querySelector<HTMLSelectElement>(
      'select[data-agy-hub-control="local-model-idle-timeout"]',
    )!;
    expect(select).toBeTruthy();
    select.value = '30';
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await flush();
    expect(ipc.invoke).toHaveBeenCalledWith('hub:set-local-model-idle', { idleTimeoutMinutes: 30 });

    dom.window.document
      .querySelector<HTMLElement>('[data-agy-hub-control="local-model-unload"]')!
      .click();
    await flush();
    expect(ipc.invoke).toHaveBeenCalledWith('hub:unload-local-model', {});

    hub.destroy();
    dom.window.close();
  });
});
