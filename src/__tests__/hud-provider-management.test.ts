import { describe, it, expect, vi, afterEach } from 'vitest';
import { JSDOM } from 'jsdom';
import { renderOverviewPanel, renderProviderContextMenu, type ProviderCardDeps } from '../hud/overviewPanel';
import { renderCapabilityCard } from '../hud/providerCards';
import { createFloatingHub } from '../hud/floatingHub';
import type { HubPublicSnapshot, VisibleProviderSummary, ProviderModelSpec } from '../hud/types';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function makeModel(over: Partial<ProviderModelSpec> = {}): ProviderModelSpec {
  return { id: 'm-default', context_window: 128000, ...over };
}
function makeProvider(over: Partial<VisibleProviderSummary> = {}): VisibleProviderSummary {
  return {
    id: 'custom_relay',
    label: 'My Relay',
    driver: 'api_agent',
    quota_driver: 'rate_limit',
    configured: true,
    models: [makeModel({ id: 'gpt-x', price_per_1m_in: 1.5, price_per_1m_out: 4, price_currency: 'CNY', price_raw_in: 10.8, price_raw_out: 28.8, price_source: 'models_dev' })],
    thinkingKinds: 'none',
    category: 'relay',
    baseUrl: 'https://api.example.com/v1',
    hasApiKey: true,
    source: 'custom_config',
    deletable: true,
    userAdded: true,
    ...over,
  };
}
function baseSnapshot(providers: VisibleProviderSummary[] = [makeProvider()], extraState: Record<string, unknown> = {}): HubPublicSnapshot {
  return {
    version: 1,
    providers,
    activeSubagents: [],
    errorAgentCount: 0,
    state: {
      version: 1,
      updatedAt: new Date(0).toISOString(),
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: 100 },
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
      providerPriority: { enabled: true, order: [] },
      disabledProviders: [],
      cooldowns: {},
      quotas: {},
      tasks: [],
      ui: { pinnedSlots: [] },
      ...extraState,
    } as HubPublicSnapshot['state'],
    tiers: {},
    cliReady: true,
  };
}
function baseDeps(snapshot: HubPublicSnapshot, over: Partial<ProviderCardDeps> = {}): ProviderCardDeps {
  return { stats: null, snapshot, subagentConfig: null, now: 1700000000000, selectedProviderId: 'overview', ...over };
}
function makeDomHub(ipcOverrides: Record<string, unknown> = {}, snapshot = baseSnapshot()) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const win = dom.window as unknown as Window & typeof globalThis;
  if (!win.matchMedia) {
    win.matchMedia = (() => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof win.matchMedia;
  }
  Object.defineProperty(dom.window.document, 'hidden', { configurable: true, get: () => false });
  const ipc = {
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
      if (ipcOverrides[channel] !== undefined) {
        return typeof ipcOverrides[channel] === 'function' ? (ipcOverrides[channel] as Function)(...args) : ipcOverrides[channel];
      }
      if (channel === 'deepseek:get-stats') return { success: false };
      if (channel === 'hub:get-state') return snapshot;
      return { success: true };
    }),
    on: vi.fn(),
    send: vi.fn(),
    removeListener: vi.fn(),
  };
  const hub = createFloatingHub({ ipc: ipc as never, document: dom.window.document, window: win });
  cleanups.push(() => { hub.destroy(); dom.window.close(); });
  const flush = async (): Promise<void> => { for (let i = 0; i < 25; i++) await Promise.resolve(); };
  return { dom, win, ipc, hub, flush, snapshot };
}
describe('provider management renderers', () => {
  it('renders API format, fetch button, status, and model picker with price tags', () => {
    const snap = baseSnapshot();
    const deps = baseDeps(snap, {
      addProviderOpen: true,
      addProviderKind: 'api',
      addProviderDraft: { name: 'Relay', baseUrl: 'https://api.example.com/v1', defaultModel: 'claude-3', apiKey: 'sk-test' },
      addProviderApiFormat: 'anthropic',
      addProviderDiscoveredModels: [
        { id: 'claude-3', context_window: 200000, price_per_1m_in: 3, price_per_1m_out: 15, price_source: 'models_dev' },
        { id: 'free-model', context_window: 8192, is_free: true },
      ],
      addProviderSelectedModels: ['claude-3'],
    });
    const html = renderOverviewPanel(deps);
    expect(html).toContain('data-agy-hub-control="add-provider-api-format"');
    expect(html).toContain('<option value="anthropic" selected>anthropic</option>');
    expect(html).toContain('data-agy-hub-control="add-provider-fetch-models"');
    expect(html).toContain('2 model(s) discovered, 1 selected');
    expect(html).toContain('data-agy-hub-control="add-provider-toggle-model" data-agy-hub-value="claude-3"');
    expect(html).toContain('($3/$15)');
    expect(html).toContain('(free)');
    expect(html).toContain('agy-hub-model-default-badge');
    expect(html).toContain('value="sk-test"');
  });

  it('renders CNY raw price tags and pricing card source/edit controls', () => {
    const provider = makeProvider();
    const snap = baseSnapshot([provider], { providerSettings: { custom_relay: { selectedModel: 'gpt-x' } } });
    const deps = baseDeps(snap, {
      selectedProviderId: 'custom_relay',
      providerPricingStatus: { providerId: 'custom_relay', status: 'ok', message: 'Pricing refreshed', stale: true },
      providerPriceEditOpen: true,
      providerPriceEditModelId: 'gpt-x',
    });
    const html = renderCapabilityCard(deps as unknown as Parameters<typeof renderCapabilityCard>[0]);
    expect(html).toContain('gpt-x (¥10.8/¥28.8)');
    expect(html).toContain('data-agy-pricing-provider="custom_relay"');
    expect(html).toContain('data-agy-pricing-model="gpt-x"');
    expect(html).toContain('models.dev');
    expect(html).toContain('Pricing refreshed (stale)');
    expect(html).toContain('data-agy-hub-control="provider-refresh-pricing"');
    expect(html).toContain('data-agy-hub-input="price-edit-in"');
    expect(html).toContain('data-agy-hub-control="provider-save-price"');
    expect(html).toContain('data-agy-hub-control="provider-clear-price"');
    expect(html).toContain('data-agy-hub-control="provider-fetch-models"');
  });
});
describe('provider context menu', () => {
  it('renders source-aware items and inline delete confirmation', () => {
    const custom = makeProvider();
    const builtinApi = makeProvider({ id: 'deepseek', label: 'DeepSeek', source: 'builtin', deletable: false, category: 'official', driver: 'api_agent' });
    const wb = makeProvider({ id: 'workbuddy-cn', label: 'WorkBuddy', source: 'builtin', deletable: false, category: 'cli', driver: 'cli_subagent' });
    const pseudo = makeProvider({ id: 'custom_models_grp', label: 'Custom Models', source: 'custom_models', deletable: false });
    const snap = baseSnapshot([custom, builtinApi, wb, pseudo]);
    const customHtml = renderProviderContextMenu(baseDeps(snap, { providerContextMenu: { providerId: 'custom_relay', source: 'custom_config', label: 'My Relay', x: 20, y: 30 } }));
    expect(customHtml).toContain('agy-hub-context-menu');
    expect(customHtml).toContain('Fetch Models');
    expect(customHtml).toContain('Refresh Pricing');
    expect(customHtml).toContain('Delete Provider...');
    expect(customHtml).toContain('agy-hub-context-item--danger');
    const builtinHtml = renderProviderContextMenu(baseDeps(snap, { providerContextMenu: { providerId: 'deepseek', source: 'builtin', label: 'DeepSeek', isCli: false, x: 10, y: 10 } }));
    expect(builtinHtml).toContain('Fetch Models');
    expect(builtinHtml).toContain('Reset to Default');
    expect(builtinHtml).not.toContain('Delete Provider');
    const wbHtml = renderProviderContextMenu(baseDeps(snap, { providerContextMenu: { providerId: 'workbuddy-cn', source: 'builtin', label: 'WorkBuddy', isCli: true, x: 10, y: 10 } }));
    expect(wbHtml).toContain('Disable Provider');
    expect(wbHtml).not.toContain('Fetch Models');
    expect(wbHtml).not.toContain('Reset to Default');
    expect(wbHtml).not.toContain('Delete Provider');
    const pseudoHtml = renderProviderContextMenu(baseDeps(snap, { providerContextMenu: { providerId: 'custom_models_grp', source: 'custom_models', label: 'Custom Models', x: 10, y: 10 } }));
    expect(pseudoHtml).toContain('Disable in Hub');
    expect(pseudoHtml).toContain('Promote to Hub Provider');
    expect(pseudoHtml).not.toContain('Delete Provider');
    const confirmHtml = renderProviderContextMenu(baseDeps(snap, { providerContextMenu: { providerId: 'custom_relay', source: 'custom_config', label: 'My Relay', confirmDelete: true, runningTasks: 2, x: 10, y: 10 } }));
    expect(confirmHtml).toContain('Delete My Relay (custom_relay)?');
    expect(confirmHtml).toContain('2 running task(s) will be aborted.');
    expect(confirmHtml).toContain('data-agy-hub-control="provider-menu-confirm-delete"');
    expect(confirmHtml).toContain('data-agy-hub-control="provider-menu-cancel-delete"');
  });
});
describe('floatingHub provider management actions', () => {
  it('opens context menu and confirms delete with force when provider has running tasks', async () => {
    const runningTask = { taskId: 't1', tool: 'delegate_heavy_subagent', status: 'running', provider: 'custom_relay:gpt-x', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), logs: [] };
    const snap = baseSnapshot([makeProvider()], { tasks: [runningTask] });
    const { dom, hub, ipc, flush } = makeDomHub({ 'hub:delete-provider': () => ({ success: true, providerId: 'custom_relay' }) }, snap);
    await flush();
    hub.badge!.click();
    await flush();
    const doc = dom.window.document;
    const keystone = doc.querySelector<HTMLElement>('button.agy-hub-keystone');
    if (keystone) { keystone.click(); await flush(); }
    const row = doc.querySelector<HTMLElement>('.agy-hub-prov-row[data-agy-hub-provider-id="custom_relay"]');
    expect(row).toBeTruthy();
    row!.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 }));
    await flush();
    expect(doc.querySelector('.agy-hub-context-menu')).toBeTruthy();
    expect(doc.querySelector('.agy-hub-menu-layer .agy-hub-context-menu')).toBeTruthy();
    doc.querySelector<HTMLElement>('[data-agy-hub-control="provider-menu-delete"]')!.click();
    await flush();
    expect(doc.querySelector('.agy-hub-context-confirm')?.textContent || '').toContain('1 running task(s) will be aborted.');
    doc.querySelector<HTMLElement>('[data-agy-hub-control="provider-menu-confirm-delete"]')!.click();
    await flush();
    const call = ipc.invoke.mock.calls.find((c: unknown[]) => c[0] === 'hub:delete-provider');
    expect(call).toBeTruthy();
    expect(call![1]).toMatchObject({ providerId: 'custom_relay', source: 'custom_config', force: true });
  });
  it('deletes provider without force when no task is running', async () => {
    const { dom, hub, ipc, flush } = makeDomHub({ 'hub:delete-provider': () => ({ success: true, providerId: 'custom_relay' }) }, baseSnapshot());
    await flush();
    hub.badge!.click();
    await flush();
    const doc = dom.window.document;
    const keystone = doc.querySelector<HTMLElement>('button.agy-hub-keystone');
    if (keystone) { keystone.click(); await flush(); }
    const row = doc.querySelector<HTMLElement>('.agy-hub-prov-row[data-agy-hub-provider-id="custom_relay"]');
    expect(row).toBeTruthy();
    row!.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 30 }));
    await flush();
    doc.querySelector<HTMLElement>('[data-agy-hub-control="provider-menu-delete"]')!.click();
    await flush();
    expect(doc.querySelector('.agy-hub-context-confirm-warn')).toBeNull();
    doc.querySelector<HTMLElement>('[data-agy-hub-control="provider-menu-confirm-delete"]')!.click();
    await flush();
    const call = ipc.invoke.mock.calls.find((c: unknown[]) => c[0] === 'hub:delete-provider');
    expect(call).toBeTruthy();
    expect(call![1]).not.toHaveProperty('force');
  });
});
describe('floatingHub add provider flow', () => {
  it('fetches models in add form and submits apiFormat and selected models', async () => {
    const { dom, hub, ipc, flush } = makeDomHub({
      'hub:discover-provider-models': () => ({ success: true, ok: true, models: [{ id: 'm1', context_window: 8192, is_free: true, price_source: 'provider_api' }] }),
      'hub:add-provider': () => ({ success: true, snapshot: baseSnapshot() }),
    }, baseSnapshot());
    await flush();
    hub.badge!.click();
    await flush();
    const doc = dom.window.document;
    const keystone = doc.querySelector<HTMLElement>('button.agy-hub-keystone');
    if (keystone) { keystone.click(); await flush(); }
    doc.querySelector<HTMLElement>('[data-agy-hub-control="toggle-add-provider"]')!.click();
    await flush();
    doc.querySelector<HTMLInputElement>('[data-agy-hub-input="add-provider-name"]')!.value = 'My API';
    doc.querySelector<HTMLInputElement>('[data-agy-hub-input="add-provider-base-url"]')!.value = 'https://api.example.com/v1';
    doc.querySelector<HTMLInputElement>('[data-agy-hub-input="add-provider-api-key"]')!.value = 'sk-123';
    const fmt = doc.querySelector<HTMLSelectElement>('[data-agy-hub-control="add-provider-api-format"]')!;
    fmt.value = 'openai';
    fmt.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await flush();
    expect(doc.querySelector<HTMLInputElement>('[data-agy-hub-input="add-provider-api-key"]')!.value).toBe('sk-123');
    doc.querySelector<HTMLElement>('[data-agy-hub-control="add-provider-fetch-models"]')!.click();
    await flush();
    const discoverCall = ipc.invoke.mock.calls.find((c: unknown[]) => c[0] === 'hub:discover-provider-models');
    expect(discoverCall).toBeTruthy();
    expect(discoverCall![1]).toMatchObject({ baseUrl: 'https://api.example.com/v1', apiFormat: 'openai', apiKey: 'sk-123', kind: 'api' });
    expect(doc.querySelector('.agy-hub-model-option')).toBeTruthy();
    expect(doc.querySelector<HTMLInputElement>('[data-agy-hub-input="add-provider-default-model"]')!.value).toBe('m1');
    doc.querySelector<HTMLElement>('[data-agy-hub-control="add-provider-submit"]')!.click();
    await flush();
    const addCall = ipc.invoke.mock.calls.find((c: unknown[]) => c[0] === 'hub:add-provider');
    expect(addCall).toBeTruthy();
    expect(addCall![1]).toMatchObject({ label: 'My API', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-123', apiFormat: 'openai', defaultModel: 'm1' });
    expect((addCall![1] as { models?: unknown[] }).models).toEqual([expect.objectContaining({ id: 'm1', is_free: true })]);
  });
});
// __APPEND_HERE__
