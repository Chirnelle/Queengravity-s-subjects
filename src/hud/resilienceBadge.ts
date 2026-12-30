/**
 * Phase 3D — HUD lightweight resilience badge.
 *
 * Pure view-model builder + minimal inline HTML renderer for the compact
 * resilience pill shown in the HUD (circuit state, prompt-cache savings, p95
 * latency and readiness alerts).
 *
 * Design constraints:
 *  - No DOM access, no timers, no I/O and no new dependencies: both exports are
 *    pure functions so the HUD can call them on every live frame.
 *  - Inputs are the *desensitized* snapshots produced by the hub
 *    (`NodeCircuitBreakerSnapshot`, `PromptCacheSnapshot`, readiness alerts and
 *    `ProviderTelemetryStats`); the badge never sees prompts or credentials.
 *  - Every dynamic string is HTML-escaped at render time, so circuit keys and
 *    alert-derived text cannot inject markup into the HUD.
 */
import { esc } from './types';

export type ResilienceBadgeTone = 'ok' | 'warn' | 'critical';

export type ResilienceCircuitStateName = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export type ResilienceAlertSeverityName = 'critical' | 'warn' | 'info';

/** Structural mirror of `NodeCircuitSnapshotEntry` (src/hub/state/circuitBreaker.ts). */
export interface ResilienceCircuitEntryLike {
  key?: string;
  state?: ResilienceCircuitStateName | string;
  consecutiveFailures?: number;
  /** Milliseconds until the next probe is allowed (0 when CLOSED or eligible). */
  retryAfterMs?: number;
  probing?: boolean;
}

/** Structural mirror of `NodeCircuitBreakerSnapshot`. */
export interface ResilienceCircuitSnapshotLike {
  tracked?: number;
  closed?: number;
  open?: number;
  halfOpen?: number;
  incidentMode?: boolean;
  entries?: ReadonlyArray<ResilienceCircuitEntryLike | null> | null;
}

/** Structural mirror of `PromptCacheTotals` (src/hub/quota/cacheMetrics.ts). */
export interface ResilienceCacheTotalsLike {
  requests?: number;
  inputTokens?: number;
  cachedTokens?: number;
  cacheCreationTokens?: number;
  tokensSaved?: number;
  hitRate?: number;
  estimatedUsdSaved?: number;
}

/** Structural mirror of `PromptCacheSnapshot` (only the totals are needed by the badge). */
export interface ResiliencePromptCacheLike {
  providers?: ReadonlyArray<unknown> | null;
  totals?: ResilienceCacheTotalsLike | null;
}

/** Structural mirror of a readiness alert entry (src/hub/observability/readinessAlerts.ts). */
export interface ResilienceAlertLike {
  id?: string;
  severity?: ResilienceAlertSeverityName | string;
  category?: string;
  providerId?: string;
  title?: string;
  detail?: string;
  retryAfterMs?: number;
}

/** Structural mirror of `ProviderTelemetryStats` (src/hub/telemetry.ts). */
export interface ResilienceProviderStatsLike {
  p50LatencyMs?: number;
  p95LatencyMs?: number;
  recentSuccessRate?: number;
  cacheHitRate?: number;
}

export interface ResilienceBadgeInput {
  /** Desensitized `sharedNodeCircuitBreaker.getSnapshot()` payload. */
  circuitBreaker?: ResilienceCircuitSnapshotLike | null;
  /** Desensitized `sharedPromptCacheTracker.getSnapshot()` payload. */
  promptCache?: ResiliencePromptCacheLike | null;
  /** `evaluateReadinessAlerts()` output (already severity-sorted by the hub). */
  alerts?: ReadonlyArray<ResilienceAlertLike | null> | null;
  /** `telemetry.getSnapshot().providerStats` keyed by provider id. */
  providerStats?: Record<string, ResilienceProviderStatsLike | null> | null;
  /** Visible circuit chips cap (defaults to 3, clamped to 0..3). */
  maxCircuitItems?: number;
}

/** A single clickable circuit node — enough for the HUD to offer a one-click reset. */
export interface ResilienceBadgeCircuitItem {
  /** Full desensitized circuit key; safe to send straight back to the reset endpoint. */
  key: string;
  state: 'OPEN' | 'HALF_OPEN';
  tone: 'warn' | 'critical';
  /** Compact display label, e.g. `openai:gpt-4o · OPEN`. */
  label: string;
  /** `retry in 42s` / `probing` / `probe ready`. */
  hint: string;
  retryAfterMs: number;
}

export interface ResilienceBadgeMetrics {
  openCircuits: number;
  halfOpenCircuits: number;
  totalCircuits: number;
  criticalAlerts: number;
  warnAlerts: number;
  infoAlerts: number;
  /** Prompt-cache hit rate in [0,1] (0 when no cache data). */
  cacheHitRate: number;
  cacheUsdSaved: number;
  /** Worst provider p95 latency in ms (0 when unknown). */
  p95LatencyMs: number;
  /** Worst provider success rate in [0,1], null when no sample exists. */
  successRate: number | null;
}

export interface ResilienceBadgeViewModel {
  tone: ResilienceBadgeTone;
  /** True when there is nothing worth showing — the renderer emits a hidden placeholder. */
  isEmpty: boolean;
  label: string;
  summary: string;
  summaryParts: string[];
  /** At most `MAX_RESILIENCE_BADGE_CIRCUITS` entries, OPEN first. */
  circuits: ResilienceBadgeCircuitItem[];
  metrics: ResilienceBadgeMetrics;
}

export const MAX_RESILIENCE_BADGE_CIRCUITS = 3;

const MAX_SUMMARY_PARTS = 4;
const MAX_DISPLAY_KEY_CHARS = 60;
const HIGH_LATENCY_MS = 12_000;
const LOW_SUCCESS_RATE = 0.6;
const SIGNIFICANT_USD = 0.005;

const EMPTY_BADGE_HTML =
  '<span class="agy-resilience-badge agy-resilience-badge--empty" data-empty="true" hidden aria-hidden="true"></span>';

const TONE_STYLES: Record<ResilienceBadgeTone, { fg: string; bg: string; border: string }> = {
  ok: { fg: '#16a34a', bg: 'rgba(22,163,74,.12)', border: 'rgba(22,163,74,.35)' },
  warn: { fg: '#d97706', bg: 'rgba(217,119,6,.14)', border: 'rgba(217,119,6,.35)' },
  critical: { fg: '#dc2626', bg: 'rgba(220,38,38,.14)', border: 'rgba(220,38,38,.35)' },
};

const TONE_LABELS: Record<ResilienceBadgeTone, string> = {
  ok: 'Stable',
  warn: 'Degraded',
  critical: 'Critical',
};

function emptyMetrics(): ResilienceBadgeMetrics {
  return {
    openCircuits: 0,
    halfOpenCircuits: 0,
    totalCircuits: 0,
    criticalAlerts: 0,
    warnAlerts: 0,
    infoAlerts: 0,
    cacheHitRate: 0,
    cacheUsdSaved: 0,
    p95LatencyMs: 0,
    successRate: null,
  };
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clamp01(value: number): number {
  if (value <= 0) return 0;
  return value >= 1 ? 1 : value;
}

/** Collapse control characters/whitespace so snapshot strings cannot break the layout. */
function flattenText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncate(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}

function formatUsd(value: number): string {
  return `$${(Math.round(Math.max(0, value) * 100) / 100).toFixed(2)}`;
}

function formatLatency(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

function formatRetry(retryAfterMs: number): string {
  if (!(retryAfterMs > 0)) return 'probe ready';
  const seconds = Math.ceil(retryAfterMs / 1000);
  if (seconds < 60) return `retry in ${seconds}s`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `retry in ${minutes}m`;
  return `retry in ${Math.round(minutes / 60)}h`;
}

function plural(count: number, singular: string): string {
  const suffix = count === 1 ? singular : `${singular}s`;
  return `${count} ${suffix}`;
}

function circuitCap(value: unknown): number {
  const requested = finiteOrNull(value);
  if (requested === null) return MAX_RESILIENCE_BADGE_CIRCUITS;
  const truncated = Math.trunc(requested);
  if (truncated <= 0) return 0;
  return truncated > MAX_RESILIENCE_BADGE_CIRCUITS ? MAX_RESILIENCE_BADGE_CIRCUITS : truncated;
}

/**
 * Build the compact resilience badge view model.
 *
 * Status precedence: `critical` (incident mode / critical alert) > `warn` (open or
 * half-open circuit, warn alert, p95 above 12s, success rate below 0.6) > `ok`.
 */
export function buildResilienceBadgeViewModel(input: ResilienceBadgeInput = {}): ResilienceBadgeViewModel {
  const source: ResilienceBadgeInput = input ?? {};
  const incidentMode = source.circuitBreaker?.incidentMode === true;
  const circuitTone: 'warn' | 'critical' = incidentMode ? 'critical' : 'warn';

  const entries = Array.isArray(source.circuitBreaker?.entries) ? source.circuitBreaker.entries : [];
  const allCircuits: ResilienceBadgeCircuitItem[] = [];
  let openCircuits = 0;
  let halfOpenCircuits = 0;
  for (const entry of entries) {
    if (!entry) continue;
    const state = entry.state;
    if (state !== 'OPEN' && state !== 'HALF_OPEN') continue;
    const key = flattenText(entry.key) || 'unknown';
    const retryAfterMs = Math.max(0, finiteOrNull(entry.retryAfterMs) ?? 0);
    if (state === 'OPEN') openCircuits += 1;
    else halfOpenCircuits += 1;
    allCircuits.push({
      key,
      state,
      tone: circuitTone,
      label: `${truncate(key, MAX_DISPLAY_KEY_CHARS)} · ${state}`,
      hint: state === 'HALF_OPEN' || entry.probing === true ? 'probing' : formatRetry(retryAfterMs),
      retryAfterMs,
    });
  }
  allCircuits.sort((left, right) => {
    if (left.state !== right.state) return left.state === 'OPEN' ? -1 : 1;
    if (left.retryAfterMs !== right.retryAfterMs) return right.retryAfterMs - left.retryAfterMs;
    return left.key.localeCompare(right.key);
  });
  const totalCircuits = allCircuits.length;
  const circuits = allCircuits.slice(0, circuitCap(source.maxCircuitItems));

  const alerts = Array.isArray(source.alerts) ? source.alerts : [];
  let criticalAlerts = 0;
  let warnAlerts = 0;
  let infoAlerts = 0;
  for (const alert of alerts) {
    if (!alert) continue;
    if (alert.severity === 'critical') criticalAlerts += 1;
    else if (alert.severity === 'warn') warnAlerts += 1;
    else if (alert.severity === 'info') infoAlerts += 1;
  }

  const totals = source.promptCache?.totals;
  const cacheRequests = Math.max(0, finiteOrNull(totals?.requests) ?? 0);
  const cacheHitRate = clamp01(finiteOrNull(totals?.hitRate) ?? 0);
  const cacheUsdSaved = Math.max(0, finiteOrNull(totals?.estimatedUsdSaved) ?? 0);
  const hasCache = Boolean(totals) && cacheRequests > 0;

  let p95LatencyMs = 0;
  let successRate: number | null = null;
  const providerStats = source.providerStats;
  if (providerStats && typeof providerStats === 'object') {
    for (const stats of Object.values(providerStats)) {
      if (!stats) continue;
      const p95 = finiteOrNull(stats.p95LatencyMs);
      if (p95 !== null && p95 > p95LatencyMs) p95LatencyMs = p95;
      const rate = finiteOrNull(stats.recentSuccessRate);
      if (rate !== null && (successRate === null || clamp01(rate) < successRate)) successRate = clamp01(rate);
    }
  }

  let tone: ResilienceBadgeTone = 'ok';
  const degradedByTelemetry =
    warnAlerts > 0 ||
    totalCircuits > 0 ||
    p95LatencyMs > HIGH_LATENCY_MS ||
    (successRate !== null && successRate < LOW_SUCCESS_RATE);
  if (incidentMode || criticalAlerts > 0) tone = 'critical';
  else if (degradedByTelemetry) tone = 'warn';

  const metrics: ResilienceBadgeMetrics = {
    openCircuits,
    halfOpenCircuits,
    totalCircuits,
    criticalAlerts,
    warnAlerts,
    infoAlerts,
    cacheHitRate,
    cacheUsdSaved,
    p95LatencyMs,
    successRate,
  };

  const summaryParts: string[] = [];
  if (hasCache) {
    summaryParts.push(`Cache ${Math.round(cacheHitRate * 100)}%`);
    if (cacheUsdSaved >= SIGNIFICANT_USD) summaryParts.push(`${formatUsd(cacheUsdSaved)} saved`);
  }
  if (p95LatencyMs > 0) summaryParts.push(`p95 ${formatLatency(p95LatencyMs)}`);
  if (totalCircuits > 0) summaryParts.push(`${plural(totalCircuits, 'circuit')} open`);
  if (criticalAlerts > 0) summaryParts.push(plural(criticalAlerts, 'critical alert'));
  if (warnAlerts > 0) summaryParts.push(plural(warnAlerts, 'warning'));
  if (infoAlerts > 0) summaryParts.push(plural(infoAlerts, 'notice'));
  const hiddenCircuits = totalCircuits - circuits.length;
  if (hiddenCircuits > 0 && summaryParts.length < MAX_SUMMARY_PARTS) {
    summaryParts.push(`+${hiddenCircuits} more`);
  }
  const visibleParts = summaryParts.slice(0, MAX_SUMMARY_PARTS);

  const alertCount = criticalAlerts + warnAlerts + infoAlerts;
  const isEmpty = tone === 'ok' && alertCount === 0 && !hasCache && totalCircuits === 0;
  if (isEmpty) {
    return {
      tone: 'ok',
      isEmpty: true,
      label: '',
      summary: '',
      summaryParts: [],
      circuits: [],
      metrics: emptyMetrics(),
    };
  }

  return {
    tone,
    isEmpty: false,
    label: TONE_LABELS[tone],
    summary: visibleParts.join(' · '),
    summaryParts: visibleParts,
    circuits,
    metrics,
  };
}

/**
 * Render the badge as a minimal inline-HTML pill.
 *
 * Every OPEN/HALF_OPEN circuit gets `data-action="reset-circuit"` +
 * `data-circuit-key="..."` so the panel can bind a single delegated click handler
 * (the key is the exact value the reset endpoint expects). All dynamic text is
 * escaped with the shared HUD `esc()` helper.
 */
export function renderResilienceBadgeHtml(viewModel?: ResilienceBadgeViewModel | null): string {
  if (!viewModel || viewModel.isEmpty) return EMPTY_BADGE_HTML;
  const tone = viewModel.tone;
  const style = TONE_STYLES[tone] ?? TONE_STYLES.ok;
  const containerStyle =
    'display:inline-flex;align-items:center;gap:6px;max-width:100%;padding:2px 8px;border-radius:999px;' +
    `border:1px solid ${style.border};background:${style.bg};color:${style.fg};` +
    'font:600 10px/1.6 system-ui,sans-serif;white-space:nowrap;overflow:hidden;';

  const parts: string[] = [
    `<span class="agy-resilience-badge__dot" aria-hidden="true" style="flex:none;width:6px;height:6px;border-radius:50%;background:${style.fg};"></span>`,
    `<span class="agy-resilience-badge__label">${esc(viewModel.label)}</span>`,
  ];
  if (viewModel.summary) {
    parts.push(
      `<span class="agy-resilience-badge__summary" style="font-weight:500;color:var(--agy-muted,#8b8b8b);">${esc(viewModel.summary)}</span>`,
    );
  }
  for (const item of viewModel.circuits) {
    parts.push(
      '<button type="button" class="agy-resilience-badge__circuit" ' +
        `data-action="reset-circuit" data-circuit-key="${esc(item.key)}" data-circuit-state="${esc(item.state)}" ` +
        `title="Reset ${esc(item.label)} · ${esc(item.hint)}" ` +
        'style="border:0;background:transparent;color:inherit;font:inherit;padding:0;margin:0;cursor:pointer;text-decoration:underline;text-underline-offset:2px;">' +
        `${esc(item.label)}</button>`,
    );
  }

  return (
    `<span class="agy-hub-pill agy-resilience-badge agy-resilience-badge--${tone}" data-tone="${tone}" role="status" style="${containerStyle}">` +
    parts.join('') +
    '</span>'
  );
}
