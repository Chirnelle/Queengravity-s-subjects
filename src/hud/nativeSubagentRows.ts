/**
 * Native Subagent Rows.
 *
 * Pure, dependency-light render helpers for the sidebar "Subagent Tasks"
 * mirror. Only relative imports are allowed here (bundle-hud.mjs constraint).
 */
import {
  HubPublicSnapshot,
  TaskSnapshot,
  esc,
  providerDisplayLabel,
  shortName,
} from './types';
import { taskTitle } from './taskDrawer';

export interface NativeSubagentRowItem {
  taskId: string;
  title: string;
  status: TaskSnapshot['status'];
  providerLabel: string;
  modelLabel: string;
  badgeText: string;
  contextPct: number | null;
  isRunning: boolean;
  startedAt?: string;
  endedAt?: string;
}

const DEFAULT_CONTEXT_WINDOW = 128000;
const RING_CIRCUMFERENCE = 37.7;

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 100) return 100;
  return value;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function computeTaskContextPct(task: TaskSnapshot): number | null {
  const usage = task.contextUsage;
  if (usage && typeof usage.pct === 'number' && Number.isFinite(usage.pct)) {
    return round1(clampPct(usage.pct));
  }
  if (
    usage &&
    typeof usage.usedTokens === 'number' &&
    typeof usage.limitTokens === 'number' &&
    usage.limitTokens > 0
  ) {
    return round1(clampPct((usage.usedTokens / usage.limitTokens) * 100));
  }
  const input = task.tokens?.input;
  if (typeof input === 'number' && input > 0) {
    return round1(clampPct((input / DEFAULT_CONTEXT_WINDOW) * 100));
  }
  return null;
}

export function toNativeSubagentRowItem(task: TaskSnapshot): NativeSubagentRowItem {
  const providerLabel = task.provider ? providerDisplayLabel(task.provider) : 'Hub';
  const modelLabel = task.model ? shortName(task.model) : '';
  const badgeText =
    modelLabel && modelLabel.toLowerCase() !== providerLabel.toLowerCase()
      ? `${providerLabel} · ${modelLabel}`
      : modelLabel || providerLabel;
  return {
    taskId: task.taskId,
    title: taskTitle(task),
    status: task.status,
    providerLabel,
    modelLabel,
    badgeText,
    contextPct: computeTaskContextPct(task),
    isRunning: task.status === 'running' || task.status === 'queued',
    startedAt: task.startedAt,
    endedAt: task.endedAt,
  };
}

export function renderContextRingSvg(pct: number | null): string {
  const clamped = pct === null ? 0 : clampPct(pct);
  const dash = (clamped / 100) * RING_CIRCUMFERENCE;
  const offset = Math.max(0, RING_CIRCUMFERENCE - dash);
  return (
    `<svg class="agy-native-sa-ring" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">` +
    `<circle cx="8" cy="8" r="6" fill="none" stroke="rgba(148,163,184,0.28)" stroke-width="2"></circle>` +
    `<circle cx="8" cy="8" r="6" fill="none" stroke="#3b82f6" stroke-width="2" stroke-linecap="round" ` +
    `stroke-dasharray="${RING_CIRCUMFERENCE}" stroke-dashoffset="${offset.toFixed(2)}" transform="rotate(-90 8 8)"></circle>` +
    `</svg>`
  );
}

export function renderStatusGlyph(status: TaskSnapshot['status']): string {
  if (status === 'running' || status === 'queued') {
    return (
      `<svg class="agy-native-sa-glyph agy-native-sa-spin" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">` +
      `<circle cx="8" cy="8" r="6" fill="none" stroke="rgba(148,163,184,0.3)" stroke-width="2"></circle>` +
      `<path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="#3b82f6" stroke-width="2" stroke-linecap="round"></path>` +
      `</svg>`
    );
  }
  if (status === 'completed') {
    return (
      `<svg class="agy-native-sa-glyph agy-native-sa-ok" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">` +
      `<circle cx="8" cy="8" r="6" fill="none" stroke="#22c55e" stroke-width="1.6"></circle>` +
      `<path d="M5.2 8.2l1.9 1.9 3.7-3.9" fill="none" stroke="#22c55e" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"></path>` +
      `</svg>`
    );
  }
  return (
    `<svg class="agy-native-sa-glyph agy-native-sa-err" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">` +
    `<circle cx="8" cy="8" r="6" fill="none" stroke="#ef4444" stroke-width="1.6"></circle>` +
    `<path d="M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8" fill="none" stroke="#ef4444" stroke-width="1.6" stroke-linecap="round"></path>` +
    `</svg>`
  );
}

export function renderNativeSubagentRow(
  item: NativeSubagentRowItem,
  opts?: { selected?: boolean },
): string {
  const ctxHtml =
    item.contextPct !== null
      ? `<span class="agy-native-sa-ctx">${renderContextRingSvg(item.contextPct)}<span>${item.contextPct.toFixed(1)}%</span></span>`
      : '';
  return (
    `<button type="button" class="agy-native-sa-row${opts?.selected ? ' is-selected' : ''}" ` +
    `data-agy-sa-open="${esc(item.taskId)}" title="${esc(item.title)} (${esc(item.badgeText)})">` +
    `<span class="agy-native-sa-row-left">${renderStatusGlyph(item.status)}` +
    `<span class="agy-native-sa-title">${esc(item.title)}</span></span>` +
    `<span class="agy-native-sa-row-right">${ctxHtml}` +
    `<span class="agy-native-sa-badge">${esc(item.badgeText)}</span></span>` +
    `</button>`
  );
}

export function renderNativeSubagentGroup(opts: {
  groupId: string;
  heading?: string;
  items: NativeSubagentRowItem[];
  expanded: boolean;
  showAll: boolean;
  maxVisible?: number;
  selectedTaskId?: string | null;
}): string {
  const heading = opts.heading && opts.heading.trim() ? opts.heading : 'Subagent Tasks';
  const runningCount = opts.items.filter((item) => item.isRunning).length;
  const runningPill =
    runningCount > 0 ? `<span class="agy-native-sa-running-pill">${runningCount} running</span>` : '';
  const head =
    `<button type="button" class="agy-native-sa-head" ` +
    `data-agy-sa-toggle-group="${esc(opts.groupId)}" aria-expanded="${opts.expanded ? 'true' : 'false'}">` +
    `<span class="agy-native-sa-head-left">${runningCount > 0 ? renderStatusGlyph('running') : ''}` +
    `<span class="agy-native-sa-heading">${esc(heading)}</span>` +
    `<span class="agy-native-sa-count">${opts.items.length}</span>${runningPill}</span>` +
    `<svg class="agy-native-sa-chevron" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">` +
    `<path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"></path>` +
    `</svg></button>`;
  if (!opts.expanded) {
    return `<div class="agy-native-sa-group" data-agy-sa-group="${esc(opts.groupId)}">${head}</div>`;
  }
  const maxVisible = opts.maxVisible ?? 6;
  const visible = opts.showAll ? opts.items : opts.items.slice(0, maxVisible);
  const hiddenCount = opts.items.length - visible.length;
  const rows = visible
    .map((item) =>
      renderNativeSubagentRow(item, {
        selected: opts.selectedTaskId != null && opts.selectedTaskId === item.taskId,
      }),
    )
    .join('');
  const more =
    hiddenCount > 0
      ? `<button type="button" class="agy-native-sa-more" data-agy-sa-show-all="${esc(opts.groupId)}">Show ${hiddenCount} more subagent${hiddenCount === 1 ? '' : 's'}</button>`
      : '';
  return (
    `<div class="agy-native-sa-group" data-agy-sa-group="${esc(opts.groupId)}">` +
    `${head}<div class="agy-native-sa-body">${rows}${more}</div></div>`
  );
}

export type { HubPublicSnapshot };
