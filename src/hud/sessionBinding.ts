/**
 * REQ-029 Slice 29-D — Read-only renderer host sessionId binder for HUD.
 *
 * Reuses the proven Antigravity conversationId extraction heuristics from
 * `src/contextUsagePreload.ts` (React Fiber named conversation props +
 * `[data-conversation-id]` / `[data-cascade-id]` DOM attributes) plus URL
 * fallback. Strictly read-only: never mutates host DOM and pauses observers
 * while `document.hidden` is true (REQ-007).
 */

export type HudScopeMode = 'session' | 'global';

export type HostSessionSource = 'dom' | 'fiber' | 'url' | 'none';

export interface ResolvedHostSession {
  sessionId: string | null;
  source: HostSessionSource;
}

export interface SessionBinderOptions {
  window: Window & typeof globalThis;
  document: Document;
  onSessionChange: (resolved: ResolvedHostSession) => void;
  throttleMs?: number;
  isPaused?: () => boolean;
}

export interface SessionBinderHandle {
  start(): void;
  stop(): void;
  refresh(): ResolvedHostSession;
  getCurrent(): ResolvedHostSession;
}

const MAX_SESSION_ID_LENGTH = 128;
const FORBIDDEN_SESSION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const UUID_IN_URL_RE = /\b([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\b/i;

const COMPOSER_SELECTOR =
  '[data-testid="agent-input-box"], .no-focus-agent-input, ' +
  '[role="combobox"][contenteditable="true"][aria-label="Message input"]';
const PANEL_SELECTOR =
  '[data-testid="conversation-view"], [data-testid="cascade-view"], ' +
  '[data-conversation-id], [data-cascade-id], [data-session-id]';
const HUD_IGNORED_SELECTOR =
  '#agy-deepseek-hud, #agy-deepseek-popover, #agy-hub-analytics-popover, [data-agy-context-ring]';

interface ConversationProps {
  conversationId?: unknown;
  cascadeId?: unknown;
  activeConversationId?: unknown;
  currentConversationId?: unknown;
  conversation?: { id?: unknown };
  cascade?: { id?: unknown };
}

interface ConversationFiber {
  memoizedProps?: ConversationProps;
  return?: ConversationFiber;
}

export function normalizeHudSessionId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SESSION_ID_LENGTH) return null;
  if (FORBIDDEN_SESSION_KEYS.has(trimmed)) return null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  return trimmed;
}

function uuidFrom(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return UUID_RE.test(trimmed) ? trimmed : null;
}

function extractFromDomAttributes(el: Element | null): string | null {
  let cur: Element | null = el;
  for (let depth = 0; cur && depth < 12; depth += 1, cur = cur.parentElement) {
    if (cur.closest?.(HUD_IGNORED_SELECTOR)) return null;
    for (const attr of ['data-conversation-id', 'data-cascade-id', 'data-session-id']) {
      const val = normalizeHudSessionId(cur.getAttribute?.(attr));
      if (val) return val;
    }
  }
  return null;
}

function extractFromReactFiber(el: Element | null): string | null {
  if (!el || typeof el !== 'object') return null;
  try {
    const key = Object.keys(el).find(
      (name) => name.startsWith('__reactFiber') || name.startsWith('__reactInternalInstance'),
    );
    let fiber = key
      ? (el as unknown as Record<string, ConversationFiber | undefined>)[key]
      : undefined;
    for (let depth = 0; fiber && depth < 80; depth += 1, fiber = fiber.return) {
      const props = fiber.memoizedProps;
      if (!props || typeof props !== 'object') continue;
      for (const candidate of [
        props.conversationId,
        props.cascadeId,
        props.activeConversationId,
        props.currentConversationId,
        props.conversation?.id,
        props.cascade?.id,
      ]) {
        const id = uuidFrom(candidate);
        if (id) return id;
      }
    }
  } catch {
    // Unknown React layout: fail closed to none.
  }
  return null;
}

function extractFromUrl(win: Window & typeof globalThis): string | null {
  try {
    const href = typeof win?.location?.href === 'string' ? win.location.href : '';
    if (!href) return null;
    const parsed = new URL(href);
    for (const key of ['session_id', 'sessionId', 'conversation_id', 'conversationId', 'cascade_id']) {
      const val = normalizeHudSessionId(parsed.searchParams.get(key));
      if (val) return val;
    }
    const pathMatch = UUID_IN_URL_RE.exec(parsed.pathname);
    if (pathMatch?.[1]) return normalizeHudSessionId(pathMatch[1]);
    if (parsed.hash) {
      const hashMatch = UUID_IN_URL_RE.exec(parsed.hash);
      if (hashMatch?.[1]) return normalizeHudSessionId(hashMatch[1]);
    }
  } catch {
    // Non-standard location URL (e.g. about:blank / data:).
  }
  return null;
}

export function resolveRendererSessionId(
  win: Window & typeof globalThis,
  doc: Document,
): ResolvedHostSession {
  const roots: Element[] = [];
  try {
    const composer = doc.querySelector(COMPOSER_SELECTOR);
    if (composer && !composer.closest?.(HUD_IGNORED_SELECTOR)) roots.push(composer);
    const panel = doc.querySelector(PANEL_SELECTOR);
    if (panel && !panel.closest?.(HUD_IGNORED_SELECTOR) && !roots.includes(panel)) {
      roots.push(panel);
    }
  } catch {
    // Selector not supported in minimal DOM mocks.
  }

  for (const el of roots) {
    const domId = extractFromDomAttributes(el);
    if (domId) return { sessionId: domId, source: 'dom' };
  }
  for (const el of roots) {
    const fiberId = extractFromReactFiber(el);
    if (fiberId) return { sessionId: fiberId, source: 'fiber' };
  }

  const urlId = extractFromUrl(win);
  if (urlId) return { sessionId: urlId, source: 'url' };

  return { sessionId: null, source: 'none' };
}

export function formatShortSessionId(sessionId: string | null | undefined): string {
  const clean = normalizeHudSessionId(sessionId);
  if (!clean) return '';
  return clean.length <= 8 ? clean : clean.slice(0, 6);
}

export function createSessionBinder(options: SessionBinderOptions): SessionBinderHandle {
  const { window: win, document: doc, onSessionChange, isPaused } = options;
  const throttleMs = Math.max(100, options.throttleMs ?? 800);
  let stopped = false;
  let started = false;
  let current: ResolvedHostSession = { sessionId: null, source: 'none' };
  let timer: ReturnType<typeof setTimeout> | null = null;
  let observer: MutationObserver | null = null;

  const isCurrentlyPaused = (): boolean => stopped || Boolean(doc.hidden) || Boolean(isPaused?.());

  const evaluate = (): ResolvedHostSession => {
    const next = resolveRendererSessionId(win, doc);
    if (next.sessionId !== current.sessionId || next.source !== current.source) {
      current = next;
      try {
        onSessionChange(next);
      } catch {
        // Isolate callback failures from observer loop.
      }
    }
    return current;
  };

  const scheduleCheck = (): void => {
    if (isCurrentlyPaused() || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      if (isCurrentlyPaused()) return;
      evaluate();
    }, throttleMs);
  };

  const onNavOrFocus = (): void => {
    if (isCurrentlyPaused()) return;
    evaluate();
  };

  const onVisibilityChange = (): void => {
    if (doc.hidden) {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      return;
    }
    if (!stopped) evaluate();
  };

  return {
    start(): void {
      if (started || stopped) return;
      started = true;
      evaluate();
      win.addEventListener?.('popstate', onNavOrFocus);
      win.addEventListener?.('hashchange', onNavOrFocus);
      win.addEventListener?.('focus', onNavOrFocus);
      doc.addEventListener?.('visibilitychange', onVisibilityChange);
      if (typeof MutationObserver === 'function' && doc.body) {
        try {
          observer = new MutationObserver((records) => {
            if (isCurrentlyPaused()) return;
            const relevant = records.some((rec) => {
              const target = rec.target as Element | null;
              if (!target || typeof target.closest !== 'function') return true;
              return !target.closest(HUD_IGNORED_SELECTOR);
            });
            if (relevant) scheduleCheck();
          });
          observer.observe(doc.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['data-conversation-id', 'data-cascade-id', 'data-session-id'],
          });
        } catch {
          observer = null;
        }
      }
    },
    stop(): void {
      stopped = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      observer?.disconnect();
      observer = null;
      win.removeEventListener?.('popstate', onNavOrFocus);
      win.removeEventListener?.('hashchange', onNavOrFocus);
      win.removeEventListener?.('focus', onNavOrFocus);
      doc.removeEventListener?.('visibilitychange', onVisibilityChange);
    },
    refresh(): ResolvedHostSession {
      if (stopped) return current;
      return evaluate();
    },
    getCurrent(): ResolvedHostSession {
      return current;
    },
  };
}
