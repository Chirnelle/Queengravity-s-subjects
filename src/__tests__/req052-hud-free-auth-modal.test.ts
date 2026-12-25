/**
 * REQ-052 — HUD free-provider one-click auth interaction tests
 * Covers auto-popup, catalog start, explicit paste/submit, accountId guard,
 * PKCE reopen/cancel, dismissal, clipboard isolation, and active-only timer.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { createFloatingHub } from '../hud/floatingHub';
import type { HubPublicSnapshot, HudFreeAuthSession } from '../hud/types';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function makeSession(over: Partial<HudFreeAuthSession> = {}): HudFreeAuthSession {
  return {
    sessionId: 'sess-1',
    providerId: 'groq_free',
    label: 'Groq',
    kind: 'guided_console',
    phase: 'awaiting_user',
    promptUser: true,
    steps: ['Open console', 'Create API key', 'Paste key here'],
    expiresAt: Date.now() + 180_000,
    ...over,
  };
}

function baseSnapshot(session: HudFreeAuthSession | null = null): HubPublicSnapshot {
  const snap: HubPublicSnapshot = {
    version: 1,
    revision: 1,
    providers: [],
    activeSubagents: [],
    errorAgentCount: 0,
    cliReady: true,
    tiers: {},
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
    } as unknown as HubPublicSnapshot['state'],
  };
  if (session) snap.freeAuthSession = session;
  return snap;
}

interface DomHubOpts {
  initial?: HubPublicSnapshot;
  overrides?: Record<string, (args: unknown[]) => unknown>;
  clipboard?: { readText: () => Promise<string> } | undefined;
}

function makeDomHub(opts: DomHubOpts = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const win = dom.window as unknown as Window & typeof globalThis;
  if (!win.matchMedia) {
    win.matchMedia = (() => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof win.matchMedia;
  }
  let hidden = false;
  Object.defineProperty(dom.window.document, 'hidden', {
    configurable: true,
    get: () => hidden,
  });
  Object.defineProperty(win.navigator, 'clipboard', {
    configurable: true,
    value: opts.clipboard,
  });
  let current = opts.initial ?? baseSnapshot();
  const stateListeners: Array<(event: unknown, payload: unknown) => void> = [];
  const ipc = {
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
      const override = opts.overrides?.[channel];
      if (override) {
        return await override(args);
      }
      if (channel === 'deepseek:get-stats') return { success: false };
      if (channel === 'hub:get-state') return current;
      return { success: true };
    }),
    on: vi.fn((channel: string, cb: (event: unknown, payload: unknown) => void) => {
      if (channel === 'hub:state') stateListeners.push(cb);
    }),
    send: vi.fn(),
    removeListener: vi.fn(),
  };
  const hub = createFloatingHub({ ipc: ipc as never, document: dom.window.document, window: win });
  cleanups.push(() => {
    hub.destroy();
    dom.window.close();
  });
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 40; i += 1) await Promise.resolve();
  };
  const setCurrent = (snap: HubPublicSnapshot): void => {
    current = snap;
  };
  const push = async (snap: HubPublicSnapshot): Promise<void> => {
    current = snap;
    for (const cb of stateListeners) cb({}, snap);
    await flush();
  };
  const setHidden = (value: boolean): void => {
    hidden = value;
    dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));
  };
  const click = async (selector: string): Promise<HTMLElement> => {
    const el = dom.window.document.querySelector<HTMLElement>(selector);
    if (!el) throw new Error(`missing element: ${selector}`);
    el.click();
    await flush();
    return el;
  };
  return {
    dom,
    win,
    doc: dom.window.document,
    ipc,
    hub,
    flush,
    push,
    setCurrent,
    setHidden,
    click,
  };
}

function freeAuthCalls(ipc: { invoke: ReturnType<typeof vi.fn> }, action?: string) {
  return ipc.invoke.mock.calls.filter((call: unknown[]) => {
    if (call[0] !== 'hub:open-provider-login') return false;
    const payload = call[1] as Record<string, unknown> | undefined;
    if (!payload || payload.mode !== 'free_auth') return false;
    return action ? payload.action === action : true;
  });
}

describe('REQ-052 HUD free-provider one-click auth', () => {
  it('auto-opens the popover and guided modal when a session needs user action', async () => {
    const io = makeDomHub({ initial: baseSnapshot() });
    await io.flush();
    expect(io.doc.querySelector('[data-agy-free-auth-modal="open"]')).toBeNull();

    const session = makeSession();
    await io.push(baseSnapshot(session));

    const modal = io.doc.querySelector('[data-agy-free-auth-modal="open"]');
    expect(modal).toBeTruthy();
    expect(modal!.getAttribute('data-agy-free-auth-provider')).toBe('groq_free');
    expect(modal!.getAttribute('data-agy-free-auth-phase')).toBe('awaiting_user');
    expect(io.doc.querySelector('.agy-ds-pop-open')).toBeTruthy();
  });

  it('starts free auth from the catalog and calls hub:open-provider-login with free_auth payload', async () => {
    let io!: ReturnType<typeof makeDomHub>;
    const awaiting = makeSession();
    io = makeDomHub({
      initial: baseSnapshot(),
      overrides: {
        'hub:open-provider-login': (args: unknown[]) => {
          const payload = args[0] as Record<string, unknown>;
          if (payload?.action === 'start') {
            const next = baseSnapshot(awaiting);
            io.setCurrent(next);
            return { ok: true, mode: 'free_auth', action: 'start', session: awaiting };
          }
          return { ok: true };
        },
      },
    });
    await io.flush();
    (io.hub as unknown as { badge?: HTMLElement }).badge?.click();
    await io.flush();
    io.doc.querySelector<HTMLElement>('button.agy-hub-keystone')?.click();
    await io.flush();

    await io.click('[data-agy-hub-control="start-free-auth"][data-agy-hub-value="groq_free"]');

    const calls = freeAuthCalls(io.ipc, 'start');
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls[0][1]).toMatchObject({
      providerId: 'groq_free',
      mode: 'free_auth',
      action: 'start',
    });
    expect(io.doc.querySelector('[data-agy-free-auth-modal="open"]')).toBeTruthy();
  });

  it('submits the pasted key once, clears the input, and never leaks the secret into DOM or console', async () => {
    const secret = 'sk-test-secret-123';
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);

    let io!: ReturnType<typeof makeDomHub>;
    const awaiting = makeSession();
    io = makeDomHub({
      initial: baseSnapshot(awaiting),
      overrides: {
        'hub:open-provider-login': (args: unknown[]) => {
          const payload = args[0] as Record<string, unknown>;
          if (payload?.action === 'submit') {
            const verifying = makeSession({ phase: 'verifying', promptUser: false });
            const next = baseSnapshot(verifying);
            io.setCurrent(next);
            return { ok: true, mode: 'free_auth', action: 'submit', session: verifying };
          }
          return { ok: true, mode: 'free_auth', action: payload?.action };
        },
      },
    });
    await io.flush();

    const keyInput = io.doc.querySelector<HTMLInputElement>('[data-agy-hub-input="free-auth-key"]');
    expect(keyInput).toBeTruthy();
    expect(keyInput!.type).toBe('password');
    expect(keyInput!.value).toBe('');
    keyInput!.value = secret;
    await io.click('[data-agy-hub-control="submit-free-auth"]');

    const calls = freeAuthCalls(io.ipc, 'submit');
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({
      providerId: 'groq_free',
      sessionId: awaiting.sessionId,
      mode: 'free_auth',
      action: 'submit',
      apiKey: secret,
    });
    expect(calls[0][1]).not.toHaveProperty('accountId');
    expect(io.doc.querySelector<HTMLInputElement>('[data-agy-hub-input="free-auth-key"]')?.value ?? '').toBe('');
    expect(io.doc.body.innerHTML).not.toContain(secret);
    for (const spy of [logSpy, errSpy, warnSpy, infoSpy]) {
      for (const call of spy.mock.calls) {
        expect(JSON.stringify(call)).not.toContain(secret);
      }
    }
  });

  it('blocks empty submit and renders sanitized failed state without repopulating the input', async () => {
    const io = makeDomHub({ initial: baseSnapshot(makeSession()) });
    await io.flush();

    await io.click('[data-agy-hub-control="submit-free-auth"]');
    expect(freeAuthCalls(io.ipc, 'submit')).toHaveLength(0);

    await io.push(
      baseSnapshot(
        makeSession({
          phase: 'failed',
          promptUser: true,
          errorCode: 'verify_failed',
          errorMessage: '<b>verify failed</b>',
        }),
      ),
    );
    const errEl = io.doc.querySelector('[data-agy-free-auth-error]');
    expect(errEl).toBeTruthy();
    expect(errEl!.textContent).toContain('<b>verify failed</b>');
    expect(errEl!.querySelector('b')).toBeNull();
    expect(io.doc.querySelector<HTMLInputElement>('[data-agy-hub-input="free-auth-key"]')?.value ?? '').toBe('');
  });

  it('reads clipboard only on explicit click and handles clipboard rejection safely', async () => {
    const readText = vi.fn(async () => 'sk-from-clipboard-456');
    const io = makeDomHub({ initial: baseSnapshot(makeSession()), clipboard: { readText } });
    await io.flush();
    expect(readText).not.toHaveBeenCalled();

    await io.click('[data-agy-hub-control="paste-free-auth-key"]');
    expect(readText).toHaveBeenCalledTimes(1);
    expect(io.doc.querySelector<HTMLInputElement>('[data-agy-hub-input="free-auth-key"]')!.value).toBe(
      'sk-from-clipboard-456',
    );
    expect(freeAuthCalls(io.ipc, 'submit')).toHaveLength(0);

    const failing = vi.fn(async () => {
      throw new Error('denied');
    });
    const io2 = makeDomHub({ initial: baseSnapshot(makeSession()), clipboard: { readText: failing } });
    await io2.flush();
    await io2.click('[data-agy-hub-control="paste-free-auth-key"]');
    expect(failing).toHaveBeenCalledTimes(1);
    expect(io2.doc.querySelector<HTMLInputElement>('[data-agy-hub-input="free-auth-key"]')!.value).toBe('');
    expect(freeAuthCalls(io2.ipc, 'submit')).toHaveLength(0);
  });

  it('requires Cloudflare accountId before submitting and forwards both fields when present', async () => {
    let io!: ReturnType<typeof makeDomHub>;
    const cfSession = makeSession({
      providerId: 'cloudflare_workers_ai',
      label: 'Cloudflare Workers AI',
      kind: 'guided_template_console',
      extraFields: [{ key: 'accountId', label: 'Account ID', pattern: '^[a-fA-F0-9]{32}$' }],
    });
    io = makeDomHub({
      initial: baseSnapshot(cfSession),
      overrides: {
        'hub:open-provider-login': (args: unknown[]) => {
          const payload = args[0] as Record<string, unknown>;
          if (payload?.action === 'submit') {
            const verifying = makeSession({
              ...cfSession,
              phase: 'verifying',
              promptUser: false,
            });
            io.setCurrent(baseSnapshot(verifying));
            return { ok: true, mode: 'free_auth', action: 'submit', session: verifying };
          }
          return { ok: true };
        },
      },
    });
    await io.flush();

    const keyInput = io.doc.querySelector<HTMLInputElement>('[data-agy-hub-input="free-auth-key"]');
    const accountInput = io.doc.querySelector<HTMLInputElement>(
      '[data-agy-hub-input="free-auth-extra-accountId"]',
    );
    expect(accountInput).toBeTruthy();
    keyInput!.value = 'sk-cf-test';
    await io.click('[data-agy-hub-control="submit-free-auth"]');
    expect(freeAuthCalls(io.ipc, 'submit')).toHaveLength(0);

    accountInput!.value = 'a'.repeat(32);
    await io.click('[data-agy-hub-control="submit-free-auth"]');
    const calls = freeAuthCalls(io.ipc, 'submit');
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({
      providerId: 'cloudflare_workers_ai',
      mode: 'free_auth',
      action: 'submit',
      apiKey: 'sk-cf-test',
      accountId: 'a'.repeat(32),
    });
  });

  it('PKCE modal shows reopen/cancel without key input and dispatches reopen/cancel actions', async () => {
    let io!: ReturnType<typeof makeDomHub>;
    const pkce = makeSession({
      providerId: 'openrouter_free',
      label: 'OpenRouter',
      kind: 'oauth_pkce_loopback',
    });
    io = makeDomHub({
      initial: baseSnapshot(pkce),
      overrides: {
        'hub:open-provider-login': (args: unknown[]) => {
          const payload = args[0] as Record<string, unknown>;
          if (payload?.action === 'cancel') {
            const cancelled = makeSession({ ...pkce, phase: 'cancelled', promptUser: false });
            io.setCurrent(baseSnapshot(cancelled));
            return { ok: true, mode: 'free_auth', action: 'cancel', session: cancelled };
          }
          return { ok: true, mode: 'free_auth', action: payload?.action };
        },
      },
    });
    await io.flush();
    expect(io.doc.querySelector('[data-agy-hub-input="free-auth-key"]')).toBeNull();

    await io.click('[data-agy-hub-control="reopen-free-auth"]');
    expect(freeAuthCalls(io.ipc, 'reopen')[0]?.[1]).toMatchObject({
      providerId: 'openrouter_free',
      sessionId: pkce.sessionId,
      mode: 'free_auth',
      action: 'reopen',
    });

    await io.click('[data-agy-hub-control="cancel-free-auth"]');
    expect(freeAuthCalls(io.ipc, 'cancel')[0]?.[1]).toMatchObject({
      providerId: 'openrouter_free',
      sessionId: pkce.sessionId,
      mode: 'free_auth',
      action: 'cancel',
    });
    expect(
      io.doc.querySelector('[data-agy-free-auth-modal="open"]')?.getAttribute('data-agy-free-auth-phase'),
    ).toBe('cancelled');
  });

  it('dismisses an enrolled modal on close-free-auth and does not reopen for the same session', async () => {
    const awaiting = makeSession({
      providerId: 'openrouter_free',
      label: 'OpenRouter',
      kind: 'oauth_pkce_loopback',
    });
    const io = makeDomHub({ initial: baseSnapshot(awaiting) });
    await io.flush();
    expect(io.doc.querySelector('[data-agy-free-auth-modal="open"]')).toBeTruthy();

    const enrolledSnap = baseSnapshot(
      makeSession({ ...awaiting, phase: 'enrolled', promptUser: false, modelCount: 3 }),
    );
    await io.push(enrolledSnap);
    expect(io.doc.querySelector('[data-agy-free-auth-success="true"]')?.textContent || '').toContain('3');
    await io.click('[data-agy-hub-control="close-free-auth"]');
    expect(io.doc.querySelector('[data-agy-free-auth-modal="open"]')).toBeNull();

    await io.push(enrolledSnap);
    expect(io.doc.querySelector('[data-agy-free-auth-modal="open"]')).toBeNull();
  });

  it('runs the 1s countdown timer only while active and visible, and clears it on terminal/hidden/destroy', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');

    const active = makeSession({ expiresAt: Date.now() + 180_000 });
    const io = makeDomHub({ initial: baseSnapshot(active) });
    await io.flush();
    await vi.advanceTimersByTimeAsync(0);
    await io.flush();

    const countdownText = () =>
      io.doc.querySelector('[data-agy-free-auth-countdown="true"]')?.textContent ?? '';
    expect(countdownText()).toMatch(/^\d+s$/);
    const first = countdownText();

    await vi.advanceTimersByTimeAsync(1000);
    await io.flush();
    expect(countdownText()).not.toBe(first);
    expect(countdownText()).toBe('179s');

    const getStateCalls = () =>
      io.ipc.invoke.mock.calls.filter(([channel]) => channel === 'hub:get-state').length;
    const callsBeforeIdle = getStateCalls();
    await vi.advanceTimersByTimeAsync(6000);
    await io.flush();
    expect(countdownText()).toBe('173s');
    expect(getStateCalls()).toBe(callsBeforeIdle);

    clearSpy.mockClear();
    await io.push(
      baseSnapshot(makeSession({ ...active, phase: 'enrolled', promptUser: false, modelCount: 1 })),
    );
    expect(io.doc.querySelector('[data-agy-free-auth-countdown="true"]')).toBeNull();
    expect(clearSpy).toHaveBeenCalled();

    const io2 = makeDomHub({ initial: baseSnapshot(active) });
    await io2.flush();
    await vi.advanceTimersByTimeAsync(0);
    await io2.flush();
    const beforeHide = io2.doc.querySelector('[data-agy-free-auth-countdown="true"]')?.textContent ?? '';
    clearSpy.mockClear();
    io2.setHidden(true);
    expect(clearSpy).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(io2.doc.querySelector('[data-agy-free-auth-countdown="true"]')?.textContent ?? '').toBe(
      beforeHide,
    );

    const io3 = makeDomHub({ initial: baseSnapshot(active) });
    await io3.flush();
    await vi.advanceTimersByTimeAsync(0);
    await io3.flush();
    clearSpy.mockClear();
    io3.hub.destroy();
    expect(clearSpy).toHaveBeenCalled();
  });

  it('shows inline error for invalid Cloudflare accountId without submitting or clearing inputs', async () => {
    const cfSession = makeSession({
      providerId: 'cloudflare_workers_ai',
      label: 'Cloudflare Workers AI',
      kind: 'guided_template_console',
      extraFields: [{ key: 'accountId', label: 'Account ID', pattern: '^[a-fA-F0-9]{32}$' }],
    });
    const io = makeDomHub({ initial: baseSnapshot(cfSession) });
    await io.flush();

    const keyInput = io.doc.querySelector<HTMLInputElement>('[data-agy-hub-input="free-auth-key"]')!;
    const accountInput = io.doc.querySelector<HTMLInputElement>(
      '[data-agy-hub-input="free-auth-extra-accountId"]',
    )!;
    keyInput.value = 'sk-cf-test';
    accountInput.value = 'abc';
    await io.click('[data-agy-hub-control="submit-free-auth"]');

    expect(io.doc.querySelector('[data-agy-free-auth-error="true"]')?.textContent).toContain(
      '32-character',
    );
    expect(freeAuthCalls(io.ipc, 'submit')).toHaveLength(0);
    expect(keyInput.value).toBe('sk-cf-test');
    expect(accountInput.value).toBe('abc');
  });

  it('shows pending Verifying feedback while submit IPC is in flight', async () => {
    const cfSession = makeSession({
      providerId: 'cloudflare_workers_ai',
      label: 'Cloudflare Workers AI',
      kind: 'guided_template_console',
      extraFields: [{ key: 'accountId', label: 'Account ID', pattern: '^[a-fA-F0-9]{32}$' }],
    });
    const verifying = makeSession({ ...cfSession, phase: 'verifying', promptUser: false });
    let resolveSubmit!: (value: unknown) => void;
    const deferred = new Promise<unknown>((resolve) => {
      resolveSubmit = resolve;
    });
    let io!: ReturnType<typeof makeDomHub>;
    io = makeDomHub({
      initial: baseSnapshot(cfSession),
      overrides: {
        'hub:open-provider-login': (args: unknown[]) => {
          if ((args[0] as Record<string, unknown>)?.action === 'submit') return deferred;
          return { ok: true };
        },
      },
    });
    await io.flush();

    const keyInput = io.doc.querySelector<HTMLInputElement>('[data-agy-hub-input="free-auth-key"]')!;
    const accountInput = io.doc.querySelector<HTMLInputElement>(
      '[data-agy-hub-input="free-auth-extra-accountId"]',
    )!;
    keyInput.value = 'sk-cf-test';
    accountInput.value = 'a'.repeat(32);
    const submitBtn = await io.click('[data-agy-hub-control="submit-free-auth"]');

    expect(submitBtn.hasAttribute('disabled')).toBe(true);
    expect(submitBtn.textContent).toContain('Verifying');
    expect(
      io.doc.querySelector('[data-agy-free-auth-status="true"] span')?.textContent,
    ).toContain('Verifying key');

    resolveSubmit({ ok: true, mode: 'free_auth', action: 'submit', session: verifying });
    await io.flush();
    const calls = freeAuthCalls(io.ipc, 'submit');
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({
      apiKey: 'sk-cf-test',
      accountId: 'a'.repeat(32),
    });
  });

  it('shows inline Verification failed error and retains inputs on IPC failure or throw', async () => {
    const cfSession = makeSession({
      providerId: 'cloudflare_workers_ai',
      label: 'Cloudflare Workers AI',
      kind: 'guided_template_console',
      extraFields: [{ key: 'accountId', label: 'Account ID', pattern: '^[a-fA-F0-9]{32}$' }],
    });
    for (const mode of ['result', 'throw'] as const) {
      const io = makeDomHub({
        initial: baseSnapshot(cfSession),
        overrides: {
          'hub:open-provider-login': () => {
            if (mode === 'throw') throw new Error('secret-bearing IPC failure');
            return { ok: false, error: 'verify_failed' };
          },
        },
      });
      await io.flush();
      const keyInput = io.doc.querySelector<HTMLInputElement>(
        '[data-agy-hub-input="free-auth-key"]',
      )!;
      const accountInput = io.doc.querySelector<HTMLInputElement>(
        '[data-agy-hub-input="free-auth-extra-accountId"]',
      )!;
      keyInput.value = 'sk-cf-test';
      accountInput.value = 'a'.repeat(32);
      await io.click('[data-agy-hub-control="submit-free-auth"]');

      expect(io.doc.querySelector('[data-agy-free-auth-error="true"]')?.textContent).toContain(
        'Verification failed',
      );
      expect(freeAuthCalls(io.ipc, 'submit')).toHaveLength(1);
      expect(keyInput.value).toBe('sk-cf-test');
      expect(accountInput.value).toBe('a'.repeat(32));
    }
  });
});
