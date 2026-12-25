import { describe, expect, it, vi } from 'vitest';
import {
  createSessionBinder,
  formatShortSessionId,
  normalizeHudSessionId,
  resolveRendererSessionId,
} from '../hud/sessionBinding';
import { renderArchitectureBar } from '../hud/overviewPanel';

function createMockElement(opts: {
  attrs?: Record<string, string>;
  fiberProps?: Record<string, unknown>;
  parent?: any;
  inHud?: boolean;
}) {
  const el: any = {
    parentElement: opts.parent ?? null,
    getAttribute: (name: string) => opts.attrs?.[name] ?? null,
    closest: (sel: string) => (opts.inHud && sel.includes('#agy-deepseek-hud') ? el : null),
  };
  if (opts.fiberProps) {
    el.__reactFiber$test = { memoizedProps: opts.fiberProps, return: undefined };
  }
  return el;
}

describe('REQ-029 Slice 29-D: HUD host sessionId binding', () => {
  it('validates and normalizes sessionId safely (rejects control chars and proto keys)', () => {
    expect(normalizeHudSessionId('  67d9c262-90ca-4665-b327-1fd4713c5c81  ')).toBe(
      '67d9c262-90ca-4665-b327-1fd4713c5c81',
    );
    expect(normalizeHudSessionId('')).toBeNull();
    expect(normalizeHudSessionId('__proto__')).toBeNull();
    expect(normalizeHudSessionId('constructor')).toBeNull();
    expect(normalizeHudSessionId('bad\x00id')).toBeNull();
    expect(normalizeHudSessionId('a'.repeat(129))).toBeNull();
    expect(formatShortSessionId('67d9c262-90ca-4665-b327-1fd4713c5c81')).toBe('67d9c2');
  });

  it('resolves sessionId with priority DOM attr > React Fiber > URL and ignores HUD nodes', () => {
    const uuidDom = '11111111-1111-1111-1111-111111111111';
    const uuidFiber = '22222222-2222-2222-2222-222222222222';
    const uuidUrl = '33333333-3333-3333-3333-333333333333';

    const domComposer = createMockElement({
      attrs: { 'data-conversation-id': uuidDom },
      fiberProps: { conversationId: uuidFiber },
    });
    const docDom: any = {
      querySelector: (sel: string) => (sel.includes('agent-input-box') ? domComposer : null),
    };
    const winUrl: any = { location: { href: `https://local.test/chat/${uuidUrl}` } };
    expect(resolveRendererSessionId(winUrl, docDom)).toEqual({
      sessionId: uuidDom,
      source: 'dom',
    });

    const fiberComposer = createMockElement({
      fiberProps: { activeConversationId: uuidFiber },
    });
    const docFiber: any = {
      querySelector: (sel: string) => (sel.includes('agent-input-box') ? fiberComposer : null),
    };
    expect(resolveRendererSessionId(winUrl, docFiber)).toEqual({
      sessionId: uuidFiber,
      source: 'fiber',
    });

    const hudNode = createMockElement({
      attrs: { 'data-conversation-id': uuidDom },
      inHud: true,
    });
    const docUrlOnly: any = {
      querySelector: () => hudNode,
    };
    expect(resolveRendererSessionId(winUrl, docUrlOnly)).toEqual({
      sessionId: uuidUrl,
      source: 'url',
    });
  });

  it('pauses binder checks when document.hidden is true and resumes on visibilitychange', () => {
    const uuid1 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const uuid2 = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    let currentHref = `https://local.test/c/${uuid1}`;
    const winListeners: Record<string, Array<() => void>> = {};
    const docListeners: Record<string, Array<() => void>> = {};

    const win: any = {
      location: {
        get href() {
          return currentHref;
        },
      },
      addEventListener: (ev: string, fn: () => void) => {
        (winListeners[ev] ??= []).push(fn);
      },
      removeEventListener: vi.fn(),
    };
    const doc: any = {
      hidden: false,
      body: null,
      querySelector: () => null,
      addEventListener: (ev: string, fn: () => void) => {
        (docListeners[ev] ??= []).push(fn);
      },
      removeEventListener: vi.fn(),
    };

    const changes: Array<string | null> = [];
    const binder = createSessionBinder({
      window: win,
      document: doc,
      onSessionChange: (resolved) => changes.push(resolved.sessionId),
    });
    binder.start();
    expect(changes).toEqual([uuid1]);

    // Hidden: navigation event should be ignored
    doc.hidden = true;
    currentHref = `https://local.test/c/${uuid2}`;
    for (const fn of winListeners['popstate'] ?? []) fn();
    expect(changes).toEqual([uuid1]);

    // Visible again: immediately picks up new session
    doc.hidden = false;
    for (const fn of docListeners['visibilitychange'] ?? []) fn();
    expect(changes).toEqual([uuid1, uuid2]);

    binder.stop();
  });

  it('renders compact session scope pill and Reset control in architecture bar when session active', () => {
    const htmlSession = renderArchitectureBar({
      snapshot: null,
      activeSessionId: '67d9c262-90ca-4665-b327-1fd4713c5c81',
      hudScopeMode: 'session',
    });
    expect(htmlSession).toContain('data-agy-session-scope="session"');
    expect(htmlSession).toContain('Session: 67d9c2');
    expect(htmlSession).toContain('data-agy-hub-control="toggle-session-scope"');
    expect(htmlSession).toContain('data-agy-hub-control="reset-session-scope"');

    const htmlGlobal = renderArchitectureBar({
      snapshot: null,
      activeSessionId: '67d9c262-90ca-4665-b327-1fd4713c5c81',
      hudScopeMode: 'global',
    });
    expect(htmlGlobal).toContain('data-agy-session-scope="global"');
    expect(htmlGlobal).toContain('>Global</button>');
    expect(htmlGlobal).not.toContain('reset-session-scope');
  });
});
