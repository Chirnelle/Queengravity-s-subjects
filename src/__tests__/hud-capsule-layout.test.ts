import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import type { Stats } from '../hud/types';
import { createFloatingHub } from '../hud/floatingHub';
import { HUD_BASE_CSS } from '../hud/stylesBase';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch {
      /* ignore cleanup failures */
    }
  }
  vi.restoreAllMocks();
});

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function makeStats(): Stats {
  return {
    success: true,
    configured: true,
    active: false,
    activeSince: null,
    session: {
      inputTokens: 1000,
      outputTokens: 500,
      cacheHitTokens: 600,
      cacheMissTokens: 400,
      reasoningTokens: 0,
      totalTokens: 1500,
      requests: 2,
    },
    today: {
      inputTokens: 8000,
      outputTokens: 4000,
      cacheHitTokens: 5000,
      cacheMissTokens: 3000,
      reasoningTokens: 0,
      totalTokens: 12000,
      requests: 10,
    },
    balance: {
      isAvailable: true,
      currency: 'CNY',
      totalBalance: '42.50',
      grantedBalance: null,
      toppedUpBalance: null,
      fetchedAt: null,
      refreshing: false,
    },
    recent: [],
    sessionEffort: null,
    orchestrator: { model: 'deepseek-reasoner', isDeepseek: true },
    orchestratorEffort: 'medium',
    subagentEffort: 'low',
    subagentModel: 'ds-sub',
  } as unknown as Stats;
}

const SHELL_HTML =
  '<!doctype html><html><body>' +
  '<div data-testid="agent-input-box" id="shell"><textarea id="composer"></textarea></div>' +
  '</body></html>';
const EMPTY_HTML = '<!doctype html><html><body></body></html>';

function makeLayoutHub(opts: {
  html: string;
  width: number;
  height: number;
  setup?: (win: any, doc: Document) => void;
}) {
  const dom = new JSDOM(opts.html, { url: 'http://localhost/' });
  const win = dom.window as unknown as Window & typeof globalThis & Record<string, any>;
  const doc = dom.window.document;
  Object.defineProperty(win, 'innerWidth', { configurable: true, value: opts.width });
  Object.defineProperty(win, 'innerHeight', { configurable: true, value: opts.height });
  win.matchMedia = vi.fn(() => ({
    matches: false,
    media: '',
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as any;
  opts.setup?.(win, doc);
  const ipc = {
    invoke: vi.fn(async (channel: string) => {
      if (channel === 'deepseek:get-stats' || channel === 'hub:get-state') {
        return { success: false };
      }
      if (channel.includes('subagent-config')) return { success: true, models: [] };
      return { success: true };
    }),
    on: vi.fn(),
    send: vi.fn(),
    removeListener: vi.fn(),
  };
  const hub = createFloatingHub({
    ipc: ipc as never,
    document: doc,
    window: win,
  });
  hub.setStats(makeStats());
  cleanups.push(() => {
    hub.destroy();
    dom.window.close();
  });
  const reposition = () => win.dispatchEvent(new win.Event('resize'));
  return { dom, win, doc, hub, reposition };
}

// Mock the composer rect on every element so whichever candidate the impl queries
// (shell, textarea, ...) resolves to the same explicit rect. Runs before hub creation,
// so the badge/popover created afterwards are unaffected.
function setComposerRect(doc: Document, rect: DOMRect): void {
  Array.from(doc.querySelectorAll('*')).forEach((el) => {
    (el as HTMLElement).getBoundingClientRect = () => rect;
  });
}

function setOffsets(el: HTMLElement, w: number, h: number): void {
  Object.defineProperty(el, 'offsetWidth', { configurable: true, value: w });
  Object.defineProperty(el, 'offsetHeight', { configurable: true, value: h });
}

const px = (v: string): number => parseFloat(v);

describe('REQ-016 capsule responsive anchor layout', () => {
  it('1920x1080: right-anchors with default fallback sizes and does not center', () => {
    const { hub, reposition } = makeLayoutHub({
      width: 1920,
      height: 1080,
      html: SHELL_HTML,
      setup: (_win, doc) => setComposerRect(doc, makeRect(400, 800, 1120, 160)),
    });
    reposition();
    const badge = hub.badge!;
    expect(badge.getAttribute('data-agy-anchor')).toBe('right');
    expect(px(badge.style.right)).toBeCloseTo(506.1667, 3);
    expect(px(badge.style.top)).toBeCloseTo(961.6667, 3);
    expect(badge.style.left).toBe('auto');
    expect(badge.style.bottom).toBe('auto');

    // Actual left edge is 1920 - right - 120 (~1293.833), not the centered ~900.
    const actualLeft = 1920 - px(badge.style.right) - 120;
    expect(actualLeft).toBeCloseTo(1293.833, 2);
    expect(actualLeft).not.toBeCloseTo(900, 0);
  });

  const resolutions = [
    { name: '1366x768', w: 1366, h: 768, rect: makeRect(342, 576, 751, 90), right: 354.6667, top: 667.6667 },
    { name: '2560x1440', w: 2560, h: 1440, rect: makeRect(640, 1080, 1408, 198), right: 654.9167, top: 1280.1667 },
    { name: '3440x1440', w: 3440, h: 1440, rect: makeRect(860, 1080, 1720, 198), right: 1002.9167, top: 1280.1667 },
    { name: '3840x2160', w: 3840, h: 2160, rect: makeRect(960, 1620, 2112, 297), right: 927.25, top: 1919.5 },
    { name: '500x700', w: 500, h: 700, rect: makeRect(50, 500, 430, 80), right: 101.6667, top: 581.6667 },
  ];
  for (const c of resolutions) {
    it(`${c.name}: scales metrics and right-aligns off the composer rect`, () => {
      const { hub, reposition } = makeLayoutHub({
        width: c.w,
        height: c.h,
        html: SHELL_HTML,
        setup: (_win, doc) => setComposerRect(doc, c.rect),
      });
      reposition();
      const badge = hub.badge!;
      expect(badge.getAttribute('data-agy-anchor')).toBe('right');
      expect(px(badge.style.right)).toBeCloseTo(c.right, 2);
      expect(px(badge.style.top)).toBeCloseTo(c.top, 2);
      expect(badge.style.left).toBe('auto');
    });
  }

  it('500x700: clamps right edge when composer or capsule overflows', () => {
    const composerOverflow = makeLayoutHub({
      width: 500,
      height: 700,
      html: SHELL_HTML,
      setup: (_win, doc) => setComposerRect(doc, makeRect(50, 500, 550, 80)), // right = 600
    });
    composerOverflow.reposition();
    expect(px(composerOverflow.hub.badge!.style.right)).toBeCloseTo(9, 0);

    const capsuleOverflow = makeLayoutHub({
      width: 500,
      height: 700,
      html: SHELL_HTML,
      setup: (_win, doc) => setComposerRect(doc, makeRect(50, 500, 430, 80)),
    });
    setOffsets(capsuleOverflow.hub.badge!, 490, 20);
    capsuleOverflow.reposition();
    expect(px(capsuleOverflow.hub.badge!.style.right)).toBeCloseTo(9, 0);
  });

  it('1920x1080: flips above on bottom overflow and clamps when neither side fits', () => {
    const flip = makeLayoutHub({
      width: 1920,
      height: 1080,
      html: SHELL_HTML,
      setup: (_win, doc) => setComposerRect(doc, makeRect(0, 500, 1000, 550)), // bottom = 1050
    });
    flip.reposition();
    expect(px(flip.hub.badge!.style.top)).toBeCloseTo(468, 0);

    const clamp = makeLayoutHub({
      width: 1920,
      height: 1080,
      html: SHELL_HTML,
      setup: (_win, doc) => setComposerRect(doc, makeRect(0, 0, 1000, 1060)), // bottom = 1060
    });
    clamp.reposition();
    expect(px(clamp.hub.badge!.style.top)).toBeCloseTo(1042, 0);
  });

  it('no composer: CSS-clamp fallback edges, and resize updates position', () => {
    const { hub, reposition } = makeLayoutHub({ width: 800, height: 600, html: EMPTY_HTML });
    reposition();
    const badge = hub.badge!;
    expect(badge.getAttribute('data-agy-anchor')).toBe('left');
    expect(badge.style.left).toBe('');
    expect(badge.style.bottom).toBe('');
    expect(badge.style.right).toBe('auto');
    expect(badge.style.top).toBe('auto');

    const hudRule = HUD_BASE_CSS.match(/#agy-deepseek-hud\{[^}]*\}/)?.[0] ?? '';
    expect(hudRule).toContain('bottom:clamp(8px,1.11vmin,24px)');
    expect(hudRule).toContain('left:clamp(8px,1.11vmin,24px)');

    const r = makeLayoutHub({
      width: 1920,
      height: 1080,
      html: SHELL_HTML,
      setup: (_win, doc) => setComposerRect(doc, makeRect(400, 800, 1120, 160)),
    });
    r.reposition();
    const before = px(r.hub.badge!.style.right);
    Object.defineProperty(r.win, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(r.win, 'innerHeight', { configurable: true, value: 720 });
    r.reposition();
    expect(px(r.hub.badge!.style.right)).not.toBeCloseTo(before, 0);
  });

  it('1920x1080: popover right-aligns above the badge without centering', () => {
    const { hub, reposition } = makeLayoutHub({
      width: 1920,
      height: 1080,
      html: SHELL_HTML,
      setup: (_win, doc) => setComposerRect(doc, makeRect(400, 800, 1120, 160)),
    });
    reposition();
    const badge = hub.badge!;
    const popover = hub.popover!;
    badge.getBoundingClientRect = () => makeRect(1293.833, 961.667, 120, 26);
    badge.click();
    expect(popover.style.left).toBe('auto');
    expect(px(popover.style.right)).toBeCloseTo(506.1667, 1);
    expect(popover.style.top).toBe('auto');
    expect(px(popover.style.bottom)).toBeCloseTo(128.3333, 1);
  });

  it('1920x1080: default 482px popover width bounds the right clamp', () => {
    const { hub, reposition } = makeLayoutHub({
      width: 1920,
      height: 1080,
      html: SHELL_HTML,
      setup: (_win, doc) => setComposerRect(doc, makeRect(400, 800, 1120, 160)),
    });
    reposition();
    const badge = hub.badge!;
    const popover = hub.popover!;
    badge.getBoundingClientRect = () => makeRect(0, 961.667, 120, 26); // right = 120
    badge.click();
    // right = clamp(1920-120, 12, 1920-482-12 = 1426) -> confirms width fallback 482
    expect(popover.style.left).toBe('auto');
    expect(px(popover.style.right)).toBeCloseTo(1426, 0);
  });

  it('popover falls below the badge when there is no room above', () => {
    const { hub, reposition } = makeLayoutHub({
      width: 1920,
      height: 1080,
      html: SHELL_HTML,
      setup: (_win, doc) => setComposerRect(doc, makeRect(400, 800, 1120, 160)),
    });
    reposition();
    const badge = hub.badge!;
    const popover = hub.popover!;
    badge.getBoundingClientRect = () => makeRect(1293.833, 200, 120, 26);
    badge.click();
    // Placement stays right-aligned; only vertical side flips.
    expect(popover.style.left).toBe('auto');
    expect(px(popover.style.right)).toBeCloseTo(506.1667, 1);
    expect(popover.style.bottom).toBe('auto');
    expect(px(popover.style.top)).toBeCloseTo(236, 0);
  });

  it('fallback anchor: popover left-aligns to the badge edge without centering', () => {
    const { hub } = makeLayoutHub({ width: 1920, height: 1080, html: EMPTY_HTML });
    const badge = hub.badge!;
    const popover = hub.popover!;
    badge.getBoundingClientRect = () => makeRect(12, 500, 120, 26);
    badge.click();
    expect(popover.style.right).toBe('auto');
    expect(px(popover.style.left)).toBeCloseTo(12, 0);
  });

  it('500x700: popover width falls back to 362px and stays within margins', () => {
    const { hub } = makeLayoutHub({ width: 500, height: 700, html: EMPTY_HTML });
    const badge = hub.badge!;
    const popover = hub.popover!;
    badge.getBoundingClientRect = () => makeRect(200, 100, 90, 20); // left = 200
    badge.click();
    // Width fallback = round(482*0.75) = 362; clamp upper = 500-362-9 = 129.
    expect(popover.style.right).toBe('auto');
    expect(px(popover.style.left)).toBeCloseTo(129, 0);
    expect(px(popover.style.left)).toBeLessThanOrEqual(500 - 9);
    expect(px(popover.style.left)).not.toBeCloseTo((500 - 362) / 2, 0); // not centered
  });

  it('ignores .no-focus-agent-input model toolbar without an editor even when wider and lower than composer', () => {
    const html =
      '<!doctype html><html><body>' +
      '<div class="no-focus-agent-input">' +
      '<div data-testid="agent-input-box" id="shell">' +
      '<div id="composer" role="combobox" contenteditable="true" aria-label="Message input"></div>' +
      '<div id="model-toolbar" class="min-w-0 no-focus-agent-input">' +
      '<button data-testid="model-selector-trigger">Gemini Neon High</button>' +
      '<span>75.1%</span><span>114.4 tok/s</span>' +
      '</div></div></div>' +
      '</body></html>';
    const { hub, reposition } = makeLayoutHub({
      width: 1440,
      height: 900,
      html,
      setup: (_win, doc) => {
        const editor = doc.getElementById('composer') as HTMLElement;
        const toolbar = doc.getElementById('model-toolbar') as HTMLElement;
        editor.getBoundingClientRect = () => makeRect(280, 760, 880, 52);
        toolbar.getBoundingClientRect = () => makeRect(280, 824, 340, 28);
      },
    });
    reposition();
    const badge = hub.badge!;
    expect(badge.getAttribute('data-agy-anchor')).toBe('right');
    expect(px(badge.style.right)).toBeLessThan(450);
    expect(px(badge.style.top)).toBeGreaterThan(800);
  });
});
