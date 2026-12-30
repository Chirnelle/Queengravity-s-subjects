/**
 * Phase 3D — HUD lightweight resilience badge.
 *
 * Covers the view-model contract (tone precedence, compact summary, circuit
 * cap/ordering, empty state) and the inline HTML renderer (reset data
 * attributes, XSS escaping, hidden placeholder).
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_RESILIENCE_BADGE_CIRCUITS,
  buildResilienceBadgeViewModel,
  renderResilienceBadgeHtml,
  type ResilienceBadgeInput,
} from '../hud/resilienceBadge';

function cacheSnapshot(overrides: Record<string, number> = {}) {
  return {
    providers: [],
    totals: {
      requests: 10,
      inputTokens: 10_000,
      cachedTokens: 7_200,
      cacheCreationTokens: 0,
      tokensSaved: 7_200,
      hitRate: 0.72,
      estimatedUsdSaved: 0.14,
      ...overrides,
    },
  };
}

describe('buildResilienceBadgeViewModel — empty state', () => {
  it('collapses to an empty view model when there is no alert and no cache data', () => {
    const viewModel = buildResilienceBadgeViewModel({});
    expect(viewModel.isEmpty).toBe(true);
    expect(viewModel.tone).toBe('ok');
    expect(viewModel.label).toBe('');
    expect(viewModel.summary).toBe('');
    expect(viewModel.summaryParts).toEqual([]);
    expect(viewModel.circuits).toEqual([]);
    expect(viewModel.metrics.totalCircuits).toBe(0);
  });

  it('treats zero-request cache snapshots as no cache data', () => {
    const viewModel = buildResilienceBadgeViewModel({
      promptCache: cacheSnapshot({ requests: 0, hitRate: 0, estimatedUsdSaved: 0 }),
      alerts: [],
    });
    expect(viewModel.isEmpty).toBe(true);
  });

  it('renders a hidden placeholder that occupies no visual space', () => {
    const html = renderResilienceBadgeHtml(buildResilienceBadgeViewModel({}));
    expect(html).toContain('agy-resilience-badge--empty');
    expect(html).toContain('hidden');
    expect(html).not.toContain('data-action');
    expect(html).not.toContain('agy-resilience-badge__label');
  });
});

describe('buildResilienceBadgeViewModel — cache + latency summary', () => {
  it('summarises prompt-cache hit rate and USD savings', () => {
    const viewModel = buildResilienceBadgeViewModel({ promptCache: cacheSnapshot() });
    expect(viewModel.isEmpty).toBe(false);
    expect(viewModel.tone).toBe('ok');
    expect(viewModel.label).toBe('Stable');
    expect(viewModel.summary).toBe('Cache 72% · $0.14 saved');
    expect(viewModel.metrics.cacheHitRate).toBeCloseTo(0.72);
    expect(viewModel.metrics.cacheUsdSaved).toBeCloseTo(0.14);
  });

  it('rounds the hit rate and drops negligible savings', () => {
    const viewModel = buildResilienceBadgeViewModel({
      promptCache: cacheSnapshot({ hitRate: 0.719, estimatedUsdSaved: 0 }),
    });
    expect(viewModel.summary).toBe('Cache 72%');
  });

  it('reports the worst provider p95 latency and formats seconds', () => {
    const viewModel = buildResilienceBadgeViewModel({
      promptCache: cacheSnapshot(),
      providerStats: { alpha: { p95LatencyMs: 1_200 }, beta: { p95LatencyMs: 4_200 } },
    });
    expect(viewModel.summary).toBe('Cache 72% · $0.14 saved · p95 4.2s');
    expect(viewModel.metrics.p95LatencyMs).toBe(4_200);
  });

  it('formats sub-second latency in milliseconds', () => {
    const viewModel = buildResilienceBadgeViewModel({
      promptCache: cacheSnapshot(),
      providerStats: { alpha: { p95LatencyMs: 850 } },
    });
    expect(viewModel.summary).toBe('Cache 72% · $0.14 saved · p95 850ms');
  });
});

describe('buildResilienceBadgeViewModel — circuit nodes', () => {
  it('surfaces OPEN circuits as warn with a one-click reset target', () => {
    const viewModel = buildResilienceBadgeViewModel({
      circuitBreaker: {
        tracked: 1,
        open: 1,
        halfOpen: 0,
        incidentMode: false,
        entries: [
          { key: 'openai:gpt-4o', state: 'OPEN', consecutiveFailures: 3, retryAfterMs: 42_000, probing: false },
        ],
      },
    });
    expect(viewModel.tone).toBe('warn');
    expect(viewModel.label).toBe('Degraded');
    expect(viewModel.circuits).toHaveLength(1);
    expect(viewModel.circuits[0]).toMatchObject({
      key: 'openai:gpt-4o',
      state: 'OPEN',
      tone: 'warn',
      label: 'openai:gpt-4o · OPEN',
      hint: 'retry in 42s',
      retryAfterMs: 42_000,
    });
    expect(viewModel.summary).toBe('1 circuit open');
    expect(viewModel.metrics.openCircuits).toBe(1);
  });

  it('marks HALF_OPEN circuits as probing', () => {
    const viewModel = buildResilienceBadgeViewModel({
      circuitBreaker: {
        incidentMode: false,
        entries: [{ key: 'kimi:k2', state: 'HALF_OPEN', retryAfterMs: 0, probing: true }],
      },
    });
    expect(viewModel.tone).toBe('warn');
    expect(viewModel.circuits[0].hint).toBe('probing');
    expect(viewModel.circuits[0].label).toBe('kimi:k2 · HALF_OPEN');
    expect(viewModel.metrics.halfOpenCircuits).toBe(1);
  });

  it('caps clickable circuits at 3 with OPEN nodes first, longest cooldown leading', () => {
    const viewModel = buildResilienceBadgeViewModel({
      circuitBreaker: {
        incidentMode: false,
        entries: [
          { key: 'p:closed', state: 'CLOSED' },
          { key: 'p:open-1s', state: 'OPEN', retryAfterMs: 1_000 },
          { key: 'p:open-90s', state: 'OPEN', retryAfterMs: 90_000 },
          { key: 'p:half', state: 'HALF_OPEN', retryAfterMs: 0 },
          { key: 'p:open-5s', state: 'OPEN', retryAfterMs: 5_000 },
        ],
      },
    });
    expect(viewModel.circuits.map((item) => item.key)).toEqual(['p:open-90s', 'p:open-5s', 'p:open-1s']);
    expect(viewModel.circuits).toHaveLength(MAX_RESILIENCE_BADGE_CIRCUITS);
    expect(viewModel.metrics.openCircuits).toBe(3);
    expect(viewModel.metrics.halfOpenCircuits).toBe(1);
    expect(viewModel.metrics.totalCircuits).toBe(4);
    expect(viewModel.summary).toBe('4 circuits open · +1 more');
  });

  it('honours a smaller maxCircuitItems cap', () => {
    const viewModel = buildResilienceBadgeViewModel({
      circuitBreaker: {
        incidentMode: false,
        entries: [
          { key: 'a:a', state: 'OPEN' },
          { key: 'b:b', state: 'OPEN' },
        ],
      },
      maxCircuitItems: 1,
    });
    expect(viewModel.circuits).toHaveLength(1);
    expect(viewModel.circuits[0].key).toBe('a:a');
    expect(viewModel.summary).toContain('2 circuits open');
    expect(viewModel.summary).toContain('+1 more');
  });

  it('flattens control characters so snapshot keys cannot break the layout', () => {
    const viewModel = buildResilienceBadgeViewModel({
      circuitBreaker: { incidentMode: false, entries: [{ key: 'a\nb\tc', state: 'OPEN' }] },
    });
    expect(viewModel.circuits[0].key).toBe('a b c');
  });

  it('keeps the full key for reset while truncating only the visible label', () => {
    const key = 'provider:' + 'x'.repeat(100);
    const viewModel = buildResilienceBadgeViewModel({
      circuitBreaker: { incidentMode: false, entries: [{ key, state: 'OPEN', retryAfterMs: 0 }] },
    });
    expect(viewModel.circuits[0].key).toBe(key);
    expect(viewModel.circuits[0].label).toContain('…');
    expect(viewModel.circuits[0].label.length).toBeLessThan(key.length);
    expect(renderResilienceBadgeHtml(viewModel)).toContain('data-circuit-key="' + key + '"');
  });
});

describe('buildResilienceBadgeViewModel — tone precedence', () => {
  it('escalates to critical in circuit incident mode', () => {
    const viewModel = buildResilienceBadgeViewModel({
      circuitBreaker: { incidentMode: true, entries: [{ key: 'p:open', state: 'OPEN', retryAfterMs: 5_000 }] },
      promptCache: cacheSnapshot(),
    });
    expect(viewModel.tone).toBe('critical');
    expect(viewModel.label).toBe('Critical');
    expect(viewModel.circuits[0].tone).toBe('critical');
  });

  it('escalates critical alerts and degrades on warn alerts', () => {
    const critical = buildResilienceBadgeViewModel({
      alerts: [
        { id: 'quota:openai', severity: 'critical', category: 'quota', title: 'Quota exhausted' },
        { id: 'circuit:x', severity: 'warn', category: 'circuit' },
      ],
    });
    expect(critical.tone).toBe('critical');
    expect(critical.metrics.criticalAlerts).toBe(1);
    expect(critical.metrics.warnAlerts).toBe(1);
    expect(critical.summary).toBe('1 critical alert · 1 warning');

    const warn = buildResilienceBadgeViewModel({ alerts: [{ severity: 'warn' }] });
    expect(warn.tone).toBe('warn');
    expect(warn.summary).toBe('1 warning');
  });

  it('degrades on a low recent success rate or a very high p95', () => {
    expect(buildResilienceBadgeViewModel({ providerStats: { alpha: { recentSuccessRate: 0.4 } } }).tone).toBe('warn');
    expect(buildResilienceBadgeViewModel({ providerStats: { alpha: { p95LatencyMs: 13_000 } } }).tone).toBe('warn');
    expect(
      buildResilienceBadgeViewModel({ providerStats: { alpha: { recentSuccessRate: 0.95, p95LatencyMs: 900 } } }).tone,
    ).toBe('ok');
  });

  it('keeps informational alerts in the ok tone', () => {
    const viewModel = buildResilienceBadgeViewModel({ alerts: [{ severity: 'info', category: 'expiring_free' }] });
    expect(viewModel.tone).toBe('ok');
    expect(viewModel.summary).toBe('1 notice');
  });
});

describe('renderResilienceBadgeHtml', () => {
  const openViewModel = () =>
    buildResilienceBadgeViewModel({
      circuitBreaker: {
        incidentMode: false,
        entries: [
          { key: 'openai:gpt-4o', state: 'OPEN', retryAfterMs: 42_000 },
          { key: 'kimi:k2', state: 'HALF_OPEN', probing: true },
        ],
      },
    });

  it('emits one reset button per visible circuit with the documented data attributes', () => {
    const html = renderResilienceBadgeHtml(openViewModel());
    expect(html).toContain('data-action="reset-circuit"');
    expect(html).toContain('data-circuit-key="openai:gpt-4o"');
    expect(html).toContain('data-circuit-state="OPEN"');
    expect(html).toContain('data-circuit-key="kimi:k2"');
    expect(html.match(/data-action="reset-circuit"/g)).toHaveLength(2);
    expect(html).toContain('data-tone="warn"');
    expect(html).toContain('role="status"');
  });

  it('renders label and summary inside one compact pill', () => {
    const html = renderResilienceBadgeHtml(
      buildResilienceBadgeViewModel({
        promptCache: cacheSnapshot(),
        providerStats: { alpha: { p95LatencyMs: 1_200 } },
      }),
    );
    expect(html).toContain('agy-resilience-badge--ok');
    expect(html).toContain('agy-resilience-badge__label">Stable<');
    expect(html).toContain('Cache 72% · $0.14 saved · p95 1.2s');
    expect(html).not.toContain('data-action');
  });

  it('escapes markup in circuit keys and hints (XSS guard)', () => {
    const html = renderResilienceBadgeHtml(
      buildResilienceBadgeViewModel({
        circuitBreaker: {
          incidentMode: false,
          entries: [{ key: '"><img src=x onerror=alert(1)>', state: 'OPEN', retryAfterMs: 1_000 }],
        },
      }),
    );
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
    expect(html).toContain('&quot;&gt;&lt;img');
    expect(html).toContain('data-circuit-key="&quot;&gt;&lt;img src=x onerror=alert(1)&gt;"');
  });

  it('never emits a reset button for CLOSED circuits', () => {
    const html = renderResilienceBadgeHtml(
      buildResilienceBadgeViewModel({
        circuitBreaker: { incidentMode: false, entries: [{ key: 'p:closed', state: 'CLOSED' }] },
        alerts: [{ severity: 'info' }],
      }),
    );
    expect(html).not.toContain('data-action');
    expect(html).toContain('agy-resilience-badge--ok');
  });

  it('returns the hidden placeholder for null or empty view models', () => {
    expect(renderResilienceBadgeHtml(null)).toBe(renderResilienceBadgeHtml(undefined));
    expect(renderResilienceBadgeHtml(null)).toContain('agy-resilience-badge--empty');
    expect(renderResilienceBadgeHtml(null)).toContain('hidden');
  });
});

describe('purity', () => {
  it('does not mutate inputs and is deterministic', () => {
    const entries = [
      { key: 'p:open', state: 'OPEN', retryAfterMs: 5_000 },
      { key: 'p:closed', state: 'CLOSED' },
    ];
    const input: ResilienceBadgeInput = {
      circuitBreaker: { incidentMode: false, entries },
      alerts: [{ id: 'a', severity: 'warn' }],
      promptCache: cacheSnapshot(),
      providerStats: { alpha: { p95LatencyMs: 900, recentSuccessRate: 0.9 } },
    };

    const first = buildResilienceBadgeViewModel(input);
    const second = buildResilienceBadgeViewModel(input);

    expect(second).toEqual(first);
    expect(entries.map((entry) => entry.key)).toEqual(['p:open', 'p:closed']);
    expect(input.alerts).toHaveLength(1);
    expect(renderResilienceBadgeHtml(first)).toBe(renderResilienceBadgeHtml(second));
  });

  it('tolerates sparse snapshots without throwing', () => {
    const viewModel = buildResilienceBadgeViewModel({
      circuitBreaker: { entries: [null, { state: 'CLOSED' }] },
      promptCache: { totals: null },
      alerts: [null],
      providerStats: { alpha: null },
    });
    expect(viewModel.isEmpty).toBe(true);
  });
});
