/**
 * REQ-055 — FreeAI.com free-provider integration + per-conversation one-click
 * low-privacy provider disable with a user-editable Low-Privacy Group.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runInNewContext } from 'node:vm';
import * as ts from 'typescript';
import { JSDOM } from 'jsdom';
import {
  FREE_PROVIDER_BLUEPRINTS,
  findFreeProviderBlueprint,
  parseBatchProviderImport,
} from '../hub/freeProviderCatalog';
import { PROVIDER_LOGIN_URLS, getProviderLoginUrl } from '../hub/iconResolver';
import { HubStateStore } from '../hub/stateStore';
import { resolveEffectiveStateForSession } from '../hub/types';
import {
  HUD_FREE_BLUEPRINTS,
  parseHudFreeBatchKeys,
  renderArchitectureBar,
  renderOverviewPanel,
} from '../hud/overviewPanel';
import { createFloatingHub } from '../hud/floatingHub';
import type { HubPublicSnapshot, VisibleProviderSummary } from '../hud/types';

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-req055-'));
  tempDirs.push(dir);
  return dir;
}

function makeStore(dataDir = makeTempDir()): HubStateStore {
  return new HubStateStore({
    dataDir,
    watch: false,
    cliReady: true,
    env: {} as NodeJS.ProcessEnv,
    loadCustomModels: () => [],
  });
}

afterEach(() => {
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

function makeProvider(id: string, label = id): VisibleProviderSummary {
  return {
    id,
    label,
    driver: 'api_agent',
    quota_driver: 'rate_limit',
    configured: true,
    models: [{ id: 'm1', context_window: 128000 }],
    thinkingKinds: 'none',
    category: 'official',
    hasApiKey: true,
  } as unknown as VisibleProviderSummary;
}

function makeHudSnapshot(stateOverrides: Record<string, unknown> = {}): HubPublicSnapshot {
  return {
    version: 1,
    cliReady: true,
    tiers: {},
    providers: [
      makeProvider('groq_free', 'Groq (Free)'),
      makeProvider('openrouter_free', 'OpenRouter (:free)'),
      makeProvider('deepseek', 'DeepSeek'),
    ],
    activeSubagents: [],
    errorAgentCount: 0,
    state: {
      version: 1,
      updatedAt: new Date(0).toISOString(),
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
      workbuddy: {},
      providerSettings: {},
      cooldowns: {},
      quotas: {},
      tasks: [],
      ui: { pinnedSlots: [] },
      disabledProviders: ['deepseek'],
      lowPrivacyProviders: ['groq_free', 'openrouter_free'],
      ...stateOverrides,
    },
  } as unknown as HubPublicSnapshot;
}

describe('REQ-055 — FreeAI.com free provider integration', () => {
  it('registers freeai_free in the backend catalog with guided-console auth and aliases', () => {
    expect(FREE_PROVIDER_BLUEPRINTS).toHaveLength(19);
    for (const alias of ['freeai_free', 'FreeAI', 'freeai', 'freeai.com', 'www.freeai.com', 'freeai_com']) {
      const bp = findFreeProviderBlueprint(alias);
      expect(bp, `alias ${alias}`).toBeTruthy();
      expect(bp!.id).toBe('freeai_free');
    }
    const bp = findFreeProviderBlueprint('freeai_free')!;
    expect(bp).toMatchObject({
      label: 'FreeAI.com (Free)',
      protocol: 'openai_compatible',
      apiFormat: 'openai',
      baseUrl: 'https://www.freeai.com/api/v1',
      defaultGroup: 'free-pool',
      tierKind: 'permanent_free',
      noCardRequired: true,
      defaultModels: [{ id: 'auto/coding:free', contextWindow: 128000, isFree: true }],
    });
    expect(bp.authSpec).toBeTruthy();
    expect(bp.authSpec!.kind).toBe('guided_console');
    expect(bp.authSpec!.consoleUrl).toBe('https://www.freeai.com/');
    expect(bp.authSpec!.consoleUrl).toBe(PROVIDER_LOGIN_URLS.freeai_free);
    expect(bp.authSpec!.steps.length).toBeGreaterThanOrEqual(2);
    expect(bp.authSpec!.steps.length).toBeLessThanOrEqual(3);
    expect(getProviderLoginUrl('freeai_free')).toBe('https://www.freeai.com/');
    expect(getProviderLoginUrl('freeai')).toBe('https://www.freeai.com/');
  });

  it('exposes freeai_free in the HUD catalog, batch-key parser, and batch import', () => {
    expect(HUD_FREE_BLUEPRINTS).toHaveLength(19);
    const hudBp = HUD_FREE_BLUEPRINTS.find((b) => b.id === 'freeai_free')!;
    expect(hudBp).toEqual({
      id: 'freeai_free',
      label: 'FreeAI.com (Free)',
      apiFormat: 'openai',
      baseUrl: 'https://www.freeai.com/api/v1',
      defaultModel: 'auto/coding:free',
    });

    const parsedHud = parseHudFreeBatchKeys('freeai_free=sk-test-freeai-fake');
    expect(parsedHud.unmatched).toEqual([]);
    expect(parsedHud.items).toEqual([
      {
        ...hudBp,
        apiKey: 'sk-test-freeai-fake',
      },
    ]);

    const imported = parseBatchProviderImport('freeai_free,sk-test-freeai-fake');
    expect(imported.errors).toEqual([]);
    expect(imported.items).toHaveLength(1);
    expect(imported.items[0].blueprintId).toBe('freeai_free');
    expect(imported.items[0].group).toBe('free-pool');
    expect(imported.items[0].config).toMatchObject({
      id: 'freeai_free',
      label: 'FreeAI.com (Free)',
      driver: 'api_agent',
      api_format: 'openai',
      base_url: 'https://www.freeai.com/api/v1',
      models: [{ id: 'auto/coding:free', context_window: 128000, is_free: true }],
    });
    expect(imported.items[0].apiKey).toBe('sk-test-freeai-fake');

    const html = renderOverviewPanel({
      stats: null,
      snapshot: makeHudSnapshot(),
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'overview',
    });
    expect(html).toContain('data-agy-hub-control="start-free-auth" data-agy-hub-value="freeai_free"');
    expect(html).toContain('data-agy-hub-control="pick-free-blueprint" data-agy-hub-value="freeai_free"');
    expect(html).toContain('data-agy-hub-control="open-free-key-url" data-agy-hub-value="freeai_free"');
    expect(html).toContain('FreeAI.com (Free)');
  });
});

describe('REQ-055 — per-session low-privacy effective state resolution', () => {
  const baseState = {
    routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    disabledProviders: ['deepseek'],
    lowPrivacyProviders: ['openrouter_free', 'groq_free'],
    sessionSettings: {
      'conv-a': { lowPrivacyDisabled: true, updatedAt: 1_000 },
      'conv-b': { disabledProviders: ['deepseek'], updatedAt: 1_000 },
      'conv-c': { disabledProviders: ['deepseek'], lowPrivacyDisabled: true, updatedAt: 1_000 },
      'conv-off': { updatedAt: 1_000 },
    },
  } as any;

  it('unions global low-privacy providers only into sessions with the flag enabled', () => {
    const effA = resolveEffectiveStateForSession(baseState, 'conv-a', 2_000);
    expect(effA.disabledProviders).toEqual(['deepseek', 'groq_free', 'openrouter_free']);
    expect(effA.lowPrivacyDisabledForSession).toBe(true);
    // Global state and the session entry itself remain untouched.
    expect(baseState.disabledProviders).toEqual(['deepseek']);
    expect(baseState.sessionSettings['conv-a']).toEqual({ lowPrivacyDisabled: true, updatedAt: 1_000 });

    const effB = resolveEffectiveStateForSession(baseState, 'conv-b', 2_000);
    expect(effB.disabledProviders).toEqual(['deepseek']);
    expect(effB.lowPrivacyDisabledForSession).toBeUndefined();

    // Session disabled override is still unioned with low-privacy providers.
    const effC = resolveEffectiveStateForSession(baseState, 'conv-c', 2_000);
    expect(effC.disabledProviders).toEqual(['deepseek', 'groq_free', 'openrouter_free']);
    expect(effC.lowPrivacyDisabledForSession).toBe(true);
  });

  it('leaves flag-off entries and unknown sessions on the global baseline', () => {
    const effOff = resolveEffectiveStateForSession(baseState, 'conv-off', 2_000);
    expect(effOff).toBe(baseState);
    const unknown = resolveEffectiveStateForSession(baseState, 'conv-unknown', 2_000);
    expect(unknown).toBe(baseState);
    expect(unknown.disabledProviders).toEqual(['deepseek']);
  });

  it('merges low-privacy providers into global disabled defaults when no session override exists', () => {
    const state = {
      disabledProviders: ['deepseek'],
      lowPrivacyProviders: ['groq_free'],
      sessionSettings: { 'conv-x': { lowPrivacyDisabled: true, updatedAt: 1_000 } },
    } as any;
    const eff = resolveEffectiveStateForSession(state, 'conv-x', 2_000);
    expect(eff.disabledProviders).toEqual(['deepseek', 'groq_free']);
    expect(eff.lowPrivacyDisabledForSession).toBe(true);
  });
});

describe('REQ-055 — HubStateStore low-privacy group and session toggle', () => {
  it('sanitizes, persists, and clears the user-editable Low-Privacy Group', () => {
    const dir = makeTempDir();
    const store = makeStore(dir);

    const updated = store.setLowPrivacyProviders([
      ' groq_free ',
      'groq_free',
      '',
      'openrouter_free',
      'bad\u0000id',
      123 as unknown as string,
      'a'.repeat(129),
    ]);
    expect(updated.lowPrivacyProviders).toEqual(['groq_free', 'openrouter_free']);
    expect(store.getState().lowPrivacyProviders).toEqual(['groq_free', 'openrouter_free']);

    expect(() => store.setLowPrivacyProviders('groq_free')).toThrow();
    try {
      store.setLowPrivacyProviders({} as unknown as string[]);
      throw new Error('expected throw');
    } catch (err: any) {
      expect(err.code).toBe('invalid_low_privacy_providers');
    }

    const reloaded = makeStore(dir);
    expect(reloaded.getState().lowPrivacyProviders).toEqual(['groq_free', 'openrouter_free']);

    const cleared = reloaded.setLowPrivacyProviders([]);
    expect(cleared.lowPrivacyProviders).toBeUndefined();
    expect('lowPrivacyProviders' in reloaded.getState()).toBe(false);
    const reloadedEmpty = makeStore(dir);
    expect(reloadedEmpty.getState().lowPrivacyProviders).toBeUndefined();
  });

  it('toggles low-privacy disable for one conversation only without touching global or other sessions', () => {
    const dir = makeTempDir();
    const store = makeStore(dir);
    store.setProviderDisabled('deepseek', true);
    store.setLowPrivacyProviders(['openrouter_free', 'groq_free']);
    store.setSessionSettings('sess-a', { architecture: { mode: 'solo' } });
    store.setSessionSettings('sess-b', { architecture: { mode: 'demiurge' } });

    store.setLowPrivacyDisabled(true, 'sess-a');
    const effA = store.getEffectiveState('sess-a');
    expect(effA.disabledProviders).toEqual(['deepseek', 'groq_free', 'openrouter_free']);
    expect(effA.lowPrivacyDisabledForSession).toBe(true);
    expect(effA.architecture?.mode).toBe('solo');

    // Global state and sibling sessions are unaffected.
    expect(store.getState().disabledProviders).toEqual(['deepseek']);
    expect(store.getState().lowPrivacyDisabledForSession).toBeUndefined();
    const effB = store.getEffectiveState('sess-b');
    expect(effB.disabledProviders).toEqual(['deepseek']);
    expect(effB.lowPrivacyDisabledForSession).toBeUndefined();
    expect(effB.architecture?.mode).toBe('demiurge');

    // Persisted across reload.
    const reloaded = makeStore(dir);
    expect(reloaded.getEffectiveState('sess-a').disabledProviders).toEqual([
      'deepseek',
      'groq_free',
      'openrouter_free',
    ]);
    expect(reloaded.getEffectiveState('sess-a').lowPrivacyDisabledForSession).toBe(true);
    expect(reloaded.getEffectiveState('sess-b').disabledProviders).toEqual(['deepseek']);

    // Turning it off restores the session baseline while preserving other overrides.
    reloaded.setLowPrivacyDisabled(false, 'sess-a');
    const restoredA = reloaded.getEffectiveState('sess-a');
    expect(restoredA.disabledProviders).toEqual(['deepseek']);
    expect(restoredA.lowPrivacyDisabledForSession).toBeUndefined();
    expect(restoredA.architecture?.mode).toBe('solo');

    // A session whose only override was low-privacy is cleaned up entirely.
    reloaded.setLowPrivacyDisabled(true, 'sess-only');
    expect(reloaded.getEffectiveState('sess-only').lowPrivacyDisabledForSession).toBe(true);
    reloaded.setLowPrivacyDisabled(false, 'sess-only');
    expect(reloaded.getSessionSettings('sess-only')).toBeUndefined();
    expect(reloaded.getEffectiveState('sess-only')).toEqual(reloaded.getState());
  });

  it('rejects invalid session ids and non-boolean disabled flags', () => {
    const store = makeStore();
    expect(() => store.setLowPrivacyDisabled(true, '__proto__')).toThrow();
    expect(() => store.setLowPrivacyDisabled(true, '   ')).toThrow();
    expect(() => store.setLowPrivacyDisabled('yes' as unknown as boolean, 'sess-a')).toThrow();
    try {
      store.setLowPrivacyDisabled(true, 'constructor');
      throw new Error('expected throw');
    } catch (err: any) {
      expect(err.code).toBe('invalid_session_id');
    }
    try {
      store.setLowPrivacyDisabled(false, 'bad\nsession');
      throw new Error('expected throw');
    } catch (err: any) {
      expect(err.code).toBe('invalid_session_id');
    }
  });
});

describe('REQ-055 — HUD low-privacy toggle and editable group rendering', () => {
  it('renders the per-conversation Low-Privacy button state and disables it outside session scope', () => {
    const off = renderArchitectureBar({
      snapshot: makeHudSnapshot(),
      activeSessionId: 'sess-1',
      hudScopeMode: 'session',
      lowPrivacyStatus: '',
    } as any);
    expect(off).toContain('data-agy-hub-control="toggle-low-privacy"');
    expect(off).toContain('aria-pressed="false"');
    expect(off).toContain('data-agy-low-privacy-active="false"');
    expect(off).toContain('data-agy-low-privacy-count="2"');
    expect(off).toContain('Low-Privacy: Off (2)');
    expect(off).toMatch(/data-agy-hub-control="toggle-low-privacy"[^>]*title="[^"]*"[^>]*>Low-Privacy: Off \(2\)/);

    const resolvedOn = renderArchitectureBar({
      snapshot: makeHudSnapshot({ lowPrivacyDisabledForSession: true }),
      activeSessionId: 'sess-1',
      hudScopeMode: 'session',
    } as any);
    expect(resolvedOn).toContain('aria-pressed="true"');
    expect(resolvedOn).toContain('data-agy-low-privacy-active="true"');
    expect(resolvedOn).toContain('Low-Privacy: On (2)');

    // Background global pushes may omit the resolved flag; session settings still light it up.
    const sessionFlagOn = renderArchitectureBar({
      snapshot: makeHudSnapshot({
        sessionSettings: { 'sess-1': { lowPrivacyDisabled: true, updatedAt: 1_000 } },
      }),
      activeSessionId: 'sess-1',
      hudScopeMode: 'session',
    } as any);
    expect(sessionFlagOn).toContain('aria-pressed="true"');
    expect(sessionFlagOn).toContain('Low-Privacy: On (2)');

    // Global scope or missing conversation: button disabled with hint.
    const globalScope = renderArchitectureBar({
      snapshot: makeHudSnapshot({ lowPrivacyDisabledForSession: true }),
      activeSessionId: 'sess-1',
      hudScopeMode: 'global',
    } as any);
    expect(globalScope).toMatch(/data-agy-hub-control="toggle-low-privacy"[^>]*\sdisabled/);
    expect(globalScope).toContain('aria-pressed="false"');
    expect(globalScope).toContain('Low-privacy protection is per conversation');

    const noSession = renderArchitectureBar({
      snapshot: makeHudSnapshot(),
      activeSessionId: null,
      hudScopeMode: 'session',
    } as any);
    expect(noSession).toMatch(/data-agy-hub-control="toggle-low-privacy"[^>]*\sdisabled/);

    const withStatus = renderArchitectureBar({
      snapshot: makeHudSnapshot({ lowPrivacyProviders: [] }),
      activeSessionId: 'sess-1',
      hudScopeMode: 'session',
      lowPrivacyStatus: 'Low-Privacy Group is empty <b>x</b>',
    } as any);
    expect(withStatus).toContain('data-agy-low-privacy-status="true"');
    expect(withStatus).toContain('Low-Privacy Group is empty &lt;b&gt;x&lt;/b&gt;');
    expect(withStatus).not.toContain('Low-Privacy Group is empty <b>x</b>');
  });

  it('renders the editable Low-Privacy Group with checked members, full labels, and escaped labels', () => {
    const snapshot = makeHudSnapshot();
    snapshot.providers = [
      makeProvider('groq_free', 'Groq (Free)'),
      makeProvider('openrouter_free', 'OpenRouter (:free)'),
      makeProvider('deepseek', 'DeepSeek'),
      makeProvider('xss_free', '<img src=x onerror=alert(1)>'),
    ];
    const html = renderOverviewPanel({
      stats: null,
      snapshot,
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'overview',
    });
    expect(html).toContain('data-agy-low-privacy-group="true"');
    expect(html).toContain('Low-Privacy Group (2 providers — check to add)');
    expect(html).toContain('data-agy-low-privacy-full-label="Groq (Free)"');
    expect(html).toContain('title="OpenRouter (:free)"');

    const checkbox = (id: string): string => {
      const marker = `<input type="checkbox" class="agy-hub-group-chk" data-agy-hub-control="toggle-low-privacy-member" data-agy-hub-value="${id}"`;
      const start = html.indexOf(marker);
      expect(start).toBeGreaterThan(-1);
      return html.slice(start, html.indexOf('>', start) + 1);
    };
    expect(checkbox('groq_free')).toContain('checked');
    expect(checkbox('openrouter_free')).toContain('checked');
    expect(checkbox('deepseek')).not.toContain('checked');
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });
});

function makeSnapshotForWiring(stateOverrides: Record<string, unknown> = {}): HubPublicSnapshot {
  return makeHudSnapshot({
    disabledProviders: ['deepseek'],
    lowPrivacyProviders: ['groq_free', 'openrouter_free'],
    providerGroups: {
      'free-pool': {
        id: 'free-pool',
        name: 'free-pool',
        providerIds: ['groq_free', 'openrouter_free'],
        enabled: true,
        taskScope: 'readonly_and_simple',
        autoBalance: true,
      },
    },
    ...stateOverrides,
  });
}

describe('REQ-055 — HUD wiring for low-privacy toggle and group editing', () => {
  it('clicks the per-session toggle and member checkboxes, sending hub:set-low-privacy with sessionId', async () => {
    const uuid = '11111111-1111-1111-1111-111111111111';
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: `https://local.test/c/${uuid}`,
    });
    cleanups.push(() => dom.window.close());
    const win = dom.window as unknown as Window & typeof globalThis;
    if (!win.matchMedia) {
      win.matchMedia = (() => ({
        matches: false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      })) as unknown as typeof win.matchMedia;
    }
    Object.defineProperty(dom.window.document, 'hidden', { configurable: true, get: () => false });

    let currentState = makeSnapshotForWiring().state as unknown as Record<string, unknown>;
    const lowPrivacyCalls: Array<Record<string, unknown>> = [];
    const ipc = {
      invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
        if (channel === 'hub:get-state') {
          return { ...makeSnapshotForWiring(), state: currentState };
        }
        if (channel === 'hub:set-low-privacy') {
          const payload = (args[0] ?? {}) as Record<string, unknown>;
          lowPrivacyCalls.push(payload);
          if (Array.isArray(payload.providerIds)) {
            currentState = { ...currentState, lowPrivacyProviders: payload.providerIds };
            return {
              ok: true,
              success: true,
              lowPrivacyProviders: payload.providerIds,
              state: currentState,
            };
          }
          if (typeof payload.disabled === 'boolean') {
            const members = (currentState.lowPrivacyProviders as string[]) || [];
            const baseDisabled = (currentState.disabledProviders as string[]) || [];
            currentState = payload.disabled
              ? {
                  ...currentState,
                  lowPrivacyDisabledForSession: true,
                  disabledProviders: Array.from(new Set([...baseDisabled, ...members])).sort(),
                }
              : {
                  ...currentState,
                  lowPrivacyDisabledForSession: undefined,
                  disabledProviders: baseDisabled.filter((id) => !members.includes(id)),
                };
            return {
              ok: true,
              success: true,
              disabled: payload.disabled,
              lowPrivacyDisabledForSession: payload.disabled,
              lowPrivacyProviders: members,
              state: currentState,
            };
          }
          return { ok: false, success: false, error: 'invalid_low_privacy_payload' };
        }
        if (channel === 'deepseek:get-stats') return { success: false };
        return { success: true };
      }),
      on: vi.fn(),
      send: vi.fn(),
      removeListener: vi.fn(),
    };

    const hub = createFloatingHub({ ipc: ipc as never, document: dom.window.document, window: win });
    cleanups.push(() => hub.destroy());
    const flush = async (): Promise<void> => {
      for (let i = 0; i < 40; i += 1) await Promise.resolve();
    };
    const doc = dom.window.document;
    await flush();
    hub.badge!.click();
    await flush();
    const keystone = doc.querySelector<HTMLElement>('button.agy-hub-keystone');
    if (keystone) {
      keystone.click();
      await flush();
    }

    const toggle = doc.querySelector<HTMLButtonElement>('[data-agy-hub-control="toggle-low-privacy"]');
    expect(toggle).toBeTruthy();
    expect(toggle!.disabled).toBe(false);
    expect(toggle!.getAttribute('aria-pressed')).toBe('false');
    expect(toggle!.textContent || '').toContain('Low-Privacy: Off (2)');

    toggle!.click();
    await flush();
    expect(lowPrivacyCalls).toContainEqual({ disabled: true, sessionId: uuid });
    const afterOn = doc.querySelector<HTMLButtonElement>('[data-agy-hub-control="toggle-low-privacy"]')!;
    expect(afterOn.getAttribute('aria-pressed')).toBe('true');
    expect(afterOn.textContent || '').toContain('Low-Privacy: On (2)');

    // Uncheck groq_free from the Low-Privacy Group for this conversation.
    const member = doc.querySelector<HTMLInputElement>(
      'input[data-agy-hub-control="toggle-low-privacy-member"][data-agy-hub-value="groq_free"]',
    );
    expect(member).toBeTruthy();
    expect(member!.checked).toBe(true);
    member!.checked = false;
    member!.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await flush();
    expect(lowPrivacyCalls).toContainEqual({
      providerIds: ['openrouter_free'],
      sessionId: uuid,
    });

    // Toggle off again -> disabled false for the conversation.
    const toggleOff = doc.querySelector<HTMLButtonElement>('[data-agy-hub-control="toggle-low-privacy"]');
    if (toggleOff) {
      toggleOff.click();
      await flush();
      expect(lowPrivacyCalls.some((c) => c.disabled === false && c.sessionId === uuid)).toBe(true);
    }
  });
});

describe('REQ-055 — hub:set-low-privacy IPC handler', () => {
  it('validates payloads, edits the group, toggles per session, and broadcasts', async () => {
    const source = fs.readFileSync(path.resolve('src', 'customIpc.ts'), 'utf8');
    const compiled = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        esModuleInterop: true,
      },
    }).outputText;
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const deps: Record<string, unknown> = {
      electron: {
        app: { getPath: () => os.tmpdir(), getFileIcon: undefined },
        ipcMain: {
          handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
            handlers.set(channel, handler),
          on: () => undefined,
        },
        shell: { openExternal: () => undefined },
      },
      path,
      'node:path': path,
      'node:child_process': {
        spawn: () => {
          throw new Error('unexpected spawn');
        },
      },
      './cryptoStore': { encryptString: (v: string) => v, decryptString: (v: string) => v },
      './modelManagement': {
        createModelManager: () => ({ store: { list: () => [] }, get: () => [] }),
      },
      './modelActions': { createModelActions: () => ({}) },
      './hub/iconResolver': {
        createIconResolver: () => ({ resolve: async () => null, clearCache: () => undefined }),
        getProviderLoginUrl: () => undefined,
      },
      './hub/drivers/cliSubagent': {
        launchWorkbuddySilentLogin: async () => ({}),
        resolveCliBinary: () => ({ available: false }),
        resolveCodebuddyBinary: () => ({ available: false }),
      },
      './hub/workbuddyProfiles': {
        isWorkbuddyAuthLoggedIn: () => false,
        reconcileWorkbuddyAuthForProfile: () => ({}),
      },
      './hub/drivers/qoderTraeCli': {
        probeQoderTraeCliModels: () => ({ models: [] }),
        qoderTraeFamilyOf: () => null,
      },
      './hub/providers/types': { parseProviderId: () => ({ providerId: 'deepseek' }) },
      './hub/providerGroups': {
        ProviderGroupManager: class {
          listGroups() {
            return [];
          }
          toRecord() {
            return {};
          }
        },
      },
      './hub/providerDelete': { deleteProviderForHub: () => ({}) },
      './hub/providerDiscovery': { discoverProviderModelsForHub: () => ({}) },
      './hub/providerPricing': { refreshProviderPricingForHub: () => ({}) },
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
        if (!Object.prototype.hasOwnProperty.call(deps, id)) {
          throw new Error(`Unexpected dependency: ${id}`);
        }
        return deps[id];
      },
      process,
      console,
      URL,
      setTimeout,
      clearTimeout,
    });

    const store = makeStore();
    store.setProviderDisabled('deepseek', true);
    let broadcasts = 0;
    const hub = {
      store,
      broadcastState: () => {
        broadcasts += 1;
      },
    };
    moduleObj.exports.registerCustomModelHandlers(() => hub);
    const invoke = (channel: string, ...args: unknown[]) => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`No handler for ${channel}`);
      return handler({}, ...args);
    };

    const badPayload = (await invoke('hub:set-low-privacy', {})) as any;
    expect(badPayload.ok).toBe(false);
    expect(badPayload.success).toBe(false);
    expect(badPayload.error).toBe('invalid_low_privacy_payload');

    const badSid = (await invoke('hub:set-low-privacy', { disabled: true })) as any;
    expect(badSid.ok).toBe(false);
    expect(badSid.error).toBe('invalid_session_id');

    const badSid2 = (await invoke('hub:set-low-privacy', { disabled: true, sessionId: '__proto__' })) as any;
    expect(badSid2.ok).toBe(false);
    expect(badSid2.error).toBe('invalid_session_id');

    const groupRes = (await invoke('hub:set-low-privacy', {
      providerIds: ['openrouter_free', 'groq_free', 'groq_free'],
    })) as any;
    expect(groupRes.ok).toBe(true);
    expect(groupRes.success).toBe(true);
    expect(groupRes.lowPrivacyProviders).toEqual(['groq_free', 'openrouter_free']);
    expect(groupRes.state.lowPrivacyProviders).toEqual(['groq_free', 'openrouter_free']);
    expect(broadcasts).toBe(1);

    const onRes = (await invoke('hub:set-low-privacy', { disabled: true, sessionId: 'ipc-sess-1' })) as any;
    expect(onRes.ok).toBe(true);
    expect(onRes.disabled).toBe(true);
    expect(onRes.lowPrivacyDisabledForSession).toBe(true);
    expect(onRes.state.disabledProviders).toEqual(['deepseek', 'groq_free', 'openrouter_free']);
    expect(store.getState().disabledProviders).toEqual(['deepseek']);
    expect(store.getEffectiveState('ipc-sess-2').disabledProviders).toEqual(['deepseek']);
    expect(broadcasts).toBe(2);

    const offRes = (await invoke('hub:set-low-privacy', { disabled: false, sessionId: 'ipc-sess-1' })) as any;
    expect(offRes.ok).toBe(true);
    expect(offRes.lowPrivacyDisabledForSession).toBe(false);
    expect(offRes.state.disabledProviders).toEqual(['deepseek']);
    expect(store.getEffectiveState('ipc-sess-1').lowPrivacyDisabledForSession).toBeUndefined();
    expect(broadcasts).toBe(3);
  });
});
