import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import type { HubPublicSnapshot, Stats, VisibleProviderSummary } from '../hud/types';
import { HUD_CSS } from '../hud/styles';
import {
  activeArchitectureState,
  renderArchitectureBar,
  renderCustomArchitectureEditor,
  renderPeerReviewRow,
  renderSoloShortcut,
} from '../hud/overviewPanel';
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
  return {
    version: 1,
    cliReady: true,
    tiers: {},
    providers: [
      makeProvider({ id: 'deepseek', label: 'DeepSeek', category: 'official' }),
      makeProvider({
        id: 'workbuddy',
        label: 'WorkBuddy',
        driver: 'cli_subagent',
        quota_driver: 'oauth_credits',
        category: 'cli',
        thinkingKinds: 'none',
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
    },
    activeSubagents: [],
    errorAgentCount: 0,
    ...overrides,
  };
}

function makeDeps(snapshot: HubPublicSnapshot | null, selectedProviderId = 'overview') {
  return {
    stats: makeStats(),
    snapshot,
    subagentConfig: null,
    now: Date.now(),
    selectedProviderId,
  };
}

function makeHub(overrides: Partial<Record<string, any>> = {}) {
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
      if (channel === 'hub:get-state') return makeSnapshot();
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

describe('Batch 1 — HUD architecture bar rendering', () => {
  it('renders Solo shortcut, 5 architecture modes, custom editor and peer review switch (legacy state defaults to Demiurge)', () => {
    const snapshot = makeSnapshot();
    expect(activeArchitectureState(snapshot).mode).toBe('demiurge');

    const html = renderArchitectureBar(snapshot);
    expect(html).toContain('data-agy-arch-bar="true"');
    expect(html).toContain('data-agy-arch-mode="demiurge"');
    expect(html).toContain('data-agy-hub-control="toggle-solo"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('>Solo<');
    // No duplicate Solo mode button and no manual BOSS start button (Gemini Lead starts only from Gemini-Advisor).
    expect(html).not.toContain('data-agy-hub-control="architecture-mode" data-agy-hub-value="solo"');
    expect(html).not.toContain('data-agy-hub-control="architecture-mode" data-agy-hub-value="boss"');
    for (const mode of ['demiurge', 'orchestrator', 'auto', 'custom']) {
      expect(html).toContain(`data-agy-hub-control="architecture-mode" data-agy-hub-value="${mode}"`);
    }
    const dropdownPos = html.indexOf('data-agy-arch-dropdown="true"');
    expect(dropdownPos).toBeGreaterThan(html.indexOf('data-agy-hub-value="orchestrator"'));
    expect(html.indexOf('data-agy-hub-value="custom"')).toBeGreaterThan(dropdownPos);
    expect(html.indexOf('data-agy-hub-control="peer-review-toggle"')).toBeGreaterThan(dropdownPos);
    expect(html.indexOf('data-agy-hub-arch-custom="demiurge"')).toBeGreaterThan(dropdownPos);
    const activeBtn = html.match(/class="agy-hub-arch-mode-btn agy-hub-active"[^>]*data-agy-hub-value="demiurge"/);
    expect(activeBtn).toBeTruthy();
    expect(html).toContain('data-agy-hub-arch-custom="demiurge"');
    expect(html).toContain('data-agy-hub-input="arch-allow-subagents"');
    expect(html).toContain('data-agy-hub-input="arch-allow-dag"');
    expect(html).toContain('data-agy-hub-input="arch-blind-main"');
    expect(html).toContain('data-agy-hub-input="arch-max-turns"');
    expect(html).toContain('data-agy-hub-input="arch-allowed-tiers"');
    expect(html).toContain('data-agy-hub-input="arch-prompt-snippet"');
    expect(html).toContain('data-agy-hub-control="arch-custom-save"');
    expect(html).toContain('data-agy-hub-control="peer-review-toggle"');
    expect(html).toContain('data-agy-peer-review-disabled="false"');
    expect(html).not.toContain('data-agy-pr-hint="solo"');

    expect(HUD_CSS).toContain('.agy-hub-arch-bar{');
    expect(HUD_CSS).toContain('.agy-hub-solo-btn--active');
    expect(HUD_CSS).toContain('.agy-hub-arch-mode-btn{');
    expect(HUD_CSS).toContain('.agy-hub-pr-switch:disabled');
  });

  it('honors session-scoped architecture overrides and falls back to global mode in global/raw scope', () => {
    const base = makeSnapshot();
    const snapshot = makeSnapshot({
      state: {
        ...base.state,
        architecture: { mode: 'demiurge' },
        sessionSettings: {
          'sess-boss-1': { architecture: { mode: 'boss' } },
        },
      } as HubPublicSnapshot['state'],
    } as Partial<HubPublicSnapshot>);

    const sessionOpts = { activeSessionId: 'sess-boss-1', hudScopeMode: 'session' as const };
    expect(activeArchitectureState(snapshot, sessionOpts).mode).toBe('boss');
    expect(activeArchitectureState(snapshot, { activeSessionId: 'sess-boss-1', hudScopeMode: 'global' }).mode).toBe(
      'demiurge',
    );

    const sessionBar = renderArchitectureBar({ snapshot, ...sessionOpts });
    expect(sessionBar).toContain('data-agy-arch-mode="boss"');
    expect(sessionBar).toContain('data-agy-arch-current="boss"');

    const globalBar = renderArchitectureBar({
      snapshot,
      activeSessionId: 'sess-boss-1',
      hudScopeMode: 'global',
    });
    expect(globalBar).toContain('data-agy-arch-mode="demiurge"');
    expect(globalBar).toContain('data-agy-arch-current="demiurge"');

    const rawBar = renderArchitectureBar(snapshot);
    expect(rawBar).toContain('data-agy-arch-mode="demiurge"');
  });

  it('renders Solo state highlighted with one-click restore label and disabled peer review', () => {
    const snapshot = makeSnapshot({
      state: {
        ...makeSnapshot().state,
        architecture: { mode: 'solo', previousNonSoloMode: 'orchestrator' },
        peerReview: {
          enabled: true,
          maxRounds: 1,
          reviewerStrategy: 'different_provider',
          maxReviewCostUsd: 0.1,
          stopOnPassOrNoDiff: true,
          onExhausted: 'escalate',
        },
      },
    });
    const soloHtml = renderSoloShortcut(snapshot);
    expect(soloHtml).toContain('agy-hub-solo-btn--active');
    expect(soloHtml).toContain('aria-pressed="true"');
    expect(soloHtml).toContain('>Solo</button>');
    expect(soloHtml).toContain('Restore Orchestrator');
    expect(soloHtml).toContain('data-agy-hub-value="restore"');

    const peerHtml = renderPeerReviewRow(snapshot);
    expect(peerHtml).toContain('data-agy-peer-review-disabled="true"');
    expect(peerHtml).toContain(' disabled aria-disabled="true"');
    expect(peerHtml).toContain('data-agy-pr-hint="solo"');
    expect(peerHtml).toContain('aria-checked="false"');

    const bar = renderArchitectureBar(snapshot);
    expect(bar).toContain('data-agy-arch-mode="solo"');
    expect(bar).toContain('data-agy-arch-current="solo"');
  });

  it('prefills the collapsed Custom rule editor and escapes user content', () => {
    const snapshot = makeSnapshot({
      state: {
        ...makeSnapshot().state,
        architecture: {
          mode: 'custom',
          customRule: {
            version: 1,
            allowSubagents: false,
            allowDagOrchestrator: true,
            blindMainAgent: true,
            maxSubagentTurns: 14,
            allowedTiers: ['tier_fast', 'tier_standard'],
            customPromptSnippet: 'Use <strict> & "safe" checks',
          },
        },
      },
    });
    const html = renderCustomArchitectureEditor(snapshot, 'custom');
    expect(html).toContain('<details class="agy-hub-arch-custom" data-agy-hub-arch-custom="custom" open>');
    expect(html).toContain('value="14"');
    expect(html).toContain('value="tier_fast, tier_standard"');
    expect(html).toContain('Use &lt;strict&gt; &amp; &quot;safe&quot; checks');
    expect(html).not.toContain('data-agy-hub-input="arch-allow-subagents" checked');
    expect(html).toContain('data-agy-hub-input="arch-allow-dag" checked');
    expect(html).toContain('data-agy-hub-input="arch-blind-main" checked');
  });

  it('places the compact architecture bar only in Overview directly above the metrics/stats card (omitted in single-provider panels)', () => {
    const snapshot = makeSnapshot();
    const overviewHtml = renderHubPanel(makeDeps(snapshot, 'overview'));
    const headerPos = overviewHtml.indexOf('class="agy-hub-panel-head');
    const barPos = overviewHtml.indexOf('data-agy-arch-bar="true"');
    const metricsPos = overviewHtml.indexOf('agy-hub-metrics-card');
    expect(headerPos).toBeGreaterThanOrEqual(0);
    expect(barPos).toBeGreaterThan(headerPos);
    expect(metricsPos).toBeGreaterThan(barPos);

    for (const selectedId of ['deepseek', 'workbuddy']) {
      const html = renderHubPanel(makeDeps(snapshot, selectedId));
      expect(html).not.toContain('data-agy-arch-bar="true"');
    }
  });
});

describe('Batch 1 — floatingHub architecture control dispatch', () => {
  it('dispatches toggle-solo, architecture-mode and peer-review-toggle over IPC', async () => {
    const snapshot = makeSnapshot({
      state: {
        ...makeSnapshot().state,
        architecture: { mode: 'orchestrator' },
        peerReview: {
          enabled: false,
          maxRounds: 1,
          reviewerStrategy: 'different_provider',
          maxReviewCostUsd: 0.1,
          stopOnPassOrNoDiff: true,
          onExhausted: 'escalate',
        },
      },
    });
    const { dom, hub, ipc, flush, openOverview } = makeHub({
      'hub:get-state': () => snapshot,
      'hub:set-architecture': () => ({ success: true }),
      'hub:set-peer-review': () => ({ success: true }),
    });
    await flush();
    const popover = await openOverview();

    popover.querySelector<HTMLElement>('[data-agy-hub-control="toggle-solo"]')!.click();
    await flush();
    expect(ipc.invoke).toHaveBeenCalledWith('hub:set-architecture', { mode: 'solo' });

    popover.querySelector<HTMLElement>(
      '[data-agy-hub-control="architecture-mode"][data-agy-hub-value="orchestrator"]',
    )!.click();
    await flush();
    expect(ipc.invoke).toHaveBeenCalledWith('hub:set-architecture', { mode: 'orchestrator' });

    popover.querySelector<HTMLElement>('[data-agy-hub-control="peer-review-toggle"]')!.click();
    await flush();
    expect(ipc.invoke).toHaveBeenCalledWith('hub:set-peer-review', { enabled: true });

    hub.destroy();
    dom.window.close();
  });

  it('restores the previous mode from Solo and ignores peer-review clicks while Solo disables it', async () => {
    const snapshot = makeSnapshot({
      state: {
        ...makeSnapshot().state,
        architecture: { mode: 'solo', previousNonSoloMode: 'custom' },
        peerReview: {
          enabled: false,
          maxRounds: 1,
          reviewerStrategy: 'different_provider',
          maxReviewCostUsd: 0.1,
          stopOnPassOrNoDiff: true,
          onExhausted: 'escalate',
        },
      },
    });
    const { dom, hub, ipc, flush, openOverview } = makeHub({
      'hub:get-state': () => snapshot,
      'hub:set-architecture': () => ({ success: true }),
      'hub:set-peer-review': () => ({ success: true }),
    });
    await flush();
    const popover = await openOverview();

    const prSwitch = popover.querySelector<HTMLButtonElement>('[data-agy-hub-control="peer-review-toggle"]')!;
    expect(prSwitch.disabled).toBe(true);
    prSwitch.click();
    await flush();
    expect(ipc.invoke).not.toHaveBeenCalledWith('hub:set-peer-review', expect.anything());

    const soloBtn = popover.querySelector<HTMLElement>('[data-agy-hub-control="toggle-solo"]')!;
    expect(soloBtn.textContent).toBe('Solo');
    expect(soloBtn.getAttribute('title')).toContain('Restore Custom');
    soloBtn.click();
    await flush();
    expect(ipc.invoke).toHaveBeenCalledWith('hub:set-architecture', { restorePrevious: true });

    hub.destroy();
    dom.window.close();
  });

  it('reads structured Custom rule inputs on Save and sends mode=custom with the rule', async () => {
    const snapshot = makeSnapshot({
      state: {
        ...makeSnapshot().state,
        architecture: {
          mode: 'custom',
          customRule: {
            version: 1,
            allowSubagents: true,
            allowDagOrchestrator: true,
            blindMainAgent: false,
          },
        },
      },
    });
    const { dom, hub, ipc, flush, openOverview } = makeHub({
      'hub:get-state': () => snapshot,
      'hub:set-architecture': () => ({ success: true }),
    });
    await flush();
    const popover = await openOverview();

    const allowSub = popover.querySelector<HTMLInputElement>('[data-agy-hub-input="arch-allow-subagents"]')!;
    allowSub.checked = false;
    popover.querySelector<HTMLInputElement>('[data-agy-hub-input="arch-blind-main"]')!.checked = true;
    popover.querySelector<HTMLInputElement>('[data-agy-hub-input="arch-max-turns"]')!.value = '15';
    popover.querySelector<HTMLInputElement>('[data-agy-hub-input="arch-allowed-tiers"]')!.value =
      'tier_fast, tier_standard';
    popover.querySelector<HTMLTextAreaElement>('[data-agy-hub-input="arch-prompt-snippet"]')!.value =
      'Review every diff';
    popover.querySelector<HTMLElement>('[data-agy-hub-control="arch-custom-save"]')!.click();
    await flush();

    expect(ipc.invoke).toHaveBeenCalledWith('hub:set-architecture', {
      mode: 'custom',
      customRule: {
        version: 1,
        allowSubagents: false,
        allowDagOrchestrator: true,
        blindMainAgent: true,
        maxSubagentTurns: 15,
        allowedTiers: ['tier_fast', 'tier_standard'],
        customPromptSnippet: 'Review every diff',
      },
    });

    hub.destroy();
    dom.window.close();
  });

  it('re-renders the architecture bar when hub state switches mode', async () => {
    const base = makeSnapshot();
    const soloSnapshot = makeSnapshot({
      state: {
        ...base.state,
        architecture: { mode: 'solo', previousNonSoloMode: 'demiurge' },
        peerReview: {
          enabled: false,
          maxRounds: 1,
          reviewerStrategy: 'different_provider',
          maxReviewCostUsd: 0.1,
          stopOnPassOrNoDiff: true,
          onExhausted: 'escalate',
        },
      },
    });
    let current = base;
    const { dom, hub, flush, openOverview } = makeHub({ 'hub:get-state': () => current });
    await flush();
    const badge = dom.window.document.getElementById('agy-deepseek-hud') as HTMLElement;
    badge.click();
    await flush();
    const popover = await openOverview();
    expect(popover.classList.contains('agy-ds-pop-open')).toBe(true);
    expect(popover.querySelector('[data-agy-arch-bar]')?.getAttribute('data-agy-arch-mode')).toBe('demiurge');

    current = soloSnapshot;
    hub.setSnapshot(soloSnapshot);
    await flush();

    expect(popover.querySelector('[data-agy-arch-bar]')?.getAttribute('data-agy-arch-mode')).toBe('solo');
    expect(popover.querySelector<HTMLButtonElement>('[data-agy-hub-control="peer-review-toggle"]')?.disabled).toBe(
      true,
    );

    hub.destroy();
    dom.window.close();
  });
});
