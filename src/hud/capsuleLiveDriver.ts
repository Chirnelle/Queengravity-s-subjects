/**
 * REQ-038 Slice 2 — Zero-reflow capsule live driver.
 *
 * Applies `CapsuleLiveFrame` updates directly onto cached DOM `Text` leaves and
 * root `data-*` attributes without rebuilding capsule HTML:
 *  - Pure numeric changes write `textNode.data` in O(1) (0 `innerHTML`, 0 reflow).
 *  - State changes update `data-state` / `data-speed-tier` / `data-concurrency` /
 *    `data-anomaly` in place so GPU compositor animations transition seamlessly.
 *  - Replaces permanent 1s polling with a single exact one-shot `setTimeout`
 *    driven by `frame.nextDeadlineMs` (0 timers when idle).
 *  - Sets `data-hud-paused="true"` when hidden/blurred to freeze GPU animations.
 */
import {
  SETTLED_DURATION_MS,
  formatTokens,
  resolveVisualState,
  type CapsuleVisualPhase,
  type HubPublicSnapshot,
} from './types';
import { formatTokenSpeed } from './overviewPanel';

export type CapsuleSpeedTier = 'slow' | 'mid' | 'fast';

export interface CapsuleLiveFrame {
  rev: number;
  phase: CapsuleVisualPhase;
  activeCount: number;
  speedTier: CapsuleSpeedTier;
  anomalyLevel: number;
  anomalyCount: number;
  settledSeq?: number;
  primaryId: string;
  quotaText: string;
  rateTps: number;
  todayTokens: number;
  todayCostText: string;
  capsuleMetric: string;
  nextDeadlineMs: number | null;
  ts: number;
}

const WAITING_THRESHOLD_MS = 12_000;

export function buildHudCapsuleFrame(
  snapshot: HubPublicSnapshot,
  rev: number,
  nowMs: number,
  proxyTodayTokens = 0,
): CapsuleLiveFrame {
  const visual = resolveVisualState(snapshot, nowMs);
  const active = (snapshot.activeSubagents ?? []).find(
    (a) => a && (a.status === 'running' || a.status === 'waiting'),
  );
  const locked = snapshot.state?.routing?.lockedTarget;
  const primaryId =
    active?.providerId ||
    (locked && locked !== 'auto' && !locked.startsWith('tier:') ? locked.split(':')[0] : '') ||
    snapshot.providers?.[0]?.id ||
    'deepseek';

  let subRate = 0;
  let nextDeadlineMs: number | null = null;
  const consider = (ts: number | null) => {
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= nowMs) return;
    if (nextDeadlineMs === null || ts < nextDeadlineMs) nextDeadlineMs = ts;
  };

  for (const act of snapshot.activeSubagents ?? []) {
    if (!act || (act.status !== 'running' && act.status !== 'waiting')) continue;
    if (typeof act.tokensPerSec === 'number' && Number.isFinite(act.tokensPerSec) && act.tokensPerSec > 0) {
      subRate += act.tokensPerSec;
    }
    if (act.status === 'running') {
      const startMs = Date.parse(String(act.startedAt ?? ''));
      if (Number.isFinite(startMs) && startMs > 0) consider(startMs + WAITING_THRESHOLD_MS);
    }
  }

  if (visual.phase === 'settled') consider(nowMs + SETTLED_DURATION_MS);
  for (const entry of Object.values(snapshot.state?.cooldowns ?? {})) {
    const until = Date.parse(String((entry as { until?: unknown })?.until ?? ''));
    if (Number.isFinite(until)) consider(until);
  }

  const snapRate =
    typeof snapshot.tokensPerSec === 'number' && Number.isFinite(snapshot.tokensPerSec) && snapshot.tokensPerSec > 0
      ? snapshot.tokensPerSec
      : 0;
  const rateTps = Math.round(Math.max(subRate, snapRate) * 10) / 10;
  const speedTier: CapsuleSpeedTier =
    rateTps >= 60 || visual.activeCount >= 3 ? 'fast' : rateTps >= 18 || visual.activeCount >= 2 ? 'mid' : 'slow';

  const q = snapshot.state?.quotas?.[primaryId];
  const quotaText =
    q && typeof q.balance === 'number' && Number.isFinite(q.balance)
      ? `${q.currency === 'CNY' ? '¥' : '$'}${q.balance.toFixed(2)}`
      : '';

  const fromProvider = snapshot.providerStats?.[primaryId]?.todayTokens ?? 0;
  const fromWindow = snapshot.windowStats?.byProvider?.[primaryId]?.today?.tokens ?? 0;
  const todayTokens = Math.max(fromWindow, fromProvider, proxyTodayTokens || 0);
  const todayCostRaw = snapshot.windowStats?.byProvider?.[primaryId]?.today?.spendLabel;
  const todayCostText = typeof todayCostRaw === 'string' && todayCostRaw.trim() ? todayCostRaw.trim() : '—';

  return {
    rev,
    phase: visual.phase,
    activeCount: visual.activeCount,
    speedTier,
    anomalyLevel: visual.anomalyLevel,
    anomalyCount: visual.anomalyCount,
    ...(typeof visual.settledSeq === 'number' ? { settledSeq: visual.settledSeq } : {}),
    primaryId,
    quotaText,
    rateTps,
    todayTokens,
    todayCostText,
    capsuleMetric: snapshot.state?.ui?.capsuleMetric || 'auto',
    nextDeadlineMs,
    ts: nowMs,
  };
}

export interface CapsuleLiveTargets {
  capsule: HTMLElement;
  quotaEl?: HTMLElement | null;
  rateEl?: HTMLElement | null;
  todayEl?: HTMLElement | null;
  costEl?: HTMLElement | null;
}

export interface CapsuleLiveDriverOptions {
  onDeadline?: (frame: CapsuleLiveFrame) => void;
  now?: () => number;
}

export interface CapsuleLiveDriverStats {
  framesApplied: number;
  textWrites: number;
  stateTransitions: number;
  deadlineTriggers: number;
  hasPendingTimer: boolean;
  paused: boolean;
}

export interface CapsuleLiveDriver {
  attach(targets: CapsuleLiveTargets | null): void;
  applyFrame(frame: CapsuleLiveFrame): boolean;
  setPaused(paused: boolean): void;
  getLastFrame(): CapsuleLiveFrame | null;
  getStats(): CapsuleLiveDriverStats;
  destroy(): void;
}

function ensureTextLeaf(el: HTMLElement | null | undefined): Text | null {
  if (!el) return null;
  if (el.childNodes.length === 1 && el.firstChild && el.firstChild.nodeType === 3) {
    return el.firstChild as Text;
  }
  const doc = el.ownerDocument;
  if (!doc) return null;
  const leaf = doc.createTextNode(el.textContent ?? '');
  el.textContent = '';
  el.appendChild(leaf);
  return leaf;
}

function writeAttrIfChanged(el: HTMLElement, name: string, value: string | null): boolean {
  const cur = el.getAttribute(name);
  if (value === null) {
    if (cur === null) return false;
    el.removeAttribute(name);
    return true;
  }
  if (cur === value) return false;
  el.setAttribute(name, value);
  return true;
}

export function createCapsuleLiveDriver(options: CapsuleLiveDriverOptions = {}): CapsuleLiveDriver {
  const nowFn = options.now ?? Date.now;
  let targets: CapsuleLiveTargets | null = null;
  let quotaLeaf: Text | null = null;
  let rateLeaf: Text | null = null;
  let todayLeaf: Text | null = null;
  let costLeaf: Text | null = null;

  let lastFrame: CapsuleLiveFrame | null = null;
  let paused = false;
  let destroyed = false;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  let scheduledDeadlineMs: number | null = null;

  let framesApplied = 0;
  let textWrites = 0;
  let stateTransitions = 0;
  let deadlineTriggers = 0;

  const clearDeadline = (): void => {
    if (deadlineTimer !== null) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
    scheduledDeadlineMs = null;
  };

  const scheduleDeadline = (frame: CapsuleLiveFrame): void => {
    if (destroyed || paused || frame.nextDeadlineMs === null) {
      clearDeadline();
      return;
    }
    if (scheduledDeadlineMs === frame.nextDeadlineMs && deadlineTimer !== null) {
      return;
    }
    clearDeadline();
    const delayMs = Math.max(10, frame.nextDeadlineMs - nowFn());
    scheduledDeadlineMs = frame.nextDeadlineMs;
    deadlineTimer = setTimeout(() => {
      deadlineTimer = null;
      scheduledDeadlineMs = null;
      if (destroyed || paused || !lastFrame) return;
      deadlineTriggers += 1;
      options.onDeadline?.(lastFrame);
    }, delayMs);
    (deadlineTimer as { unref?: () => void }).unref?.();
  };

  const writeLeaf = (leaf: Text | null, next: string): void => {
    if (!leaf) return;
    if (leaf.data === next) return;
    leaf.data = next;
    textWrites += 1;
  };

  return {
    attach(next: CapsuleLiveTargets | null): void {
      targets = next;
      if (!next) {
        quotaLeaf = null;
        rateLeaf = null;
        todayLeaf = null;
        costLeaf = null;
        return;
      }
      quotaLeaf = ensureTextLeaf(next.quotaEl);
      rateLeaf = ensureTextLeaf(next.rateEl);
      todayLeaf = ensureTextLeaf(next.todayEl);
      costLeaf = ensureTextLeaf(next.costEl);
      writeAttrIfChanged(next.capsule, 'data-hud-paused', paused ? 'true' : null);
      if (lastFrame) {
        writeAttrIfChanged(next.capsule, 'data-state', lastFrame.phase);
        writeAttrIfChanged(next.capsule, 'data-speed-tier', lastFrame.speedTier);
        writeAttrIfChanged(next.capsule, 'data-concurrency', String(lastFrame.activeCount));
        writeAttrIfChanged(
          next.capsule,
          'data-anomaly',
          lastFrame.anomalyLevel >= 4 ? 'high' : lastFrame.anomalyLevel > 0 ? 'low' : null,
        );
      }
    },

    applyFrame(frame: CapsuleLiveFrame): boolean {
      if (destroyed) return false;
      if (lastFrame && frame.rev < lastFrame.rev) return false;

      const prev = lastFrame;
      lastFrame = frame;
      framesApplied += 1;

      if (targets?.capsule) {
        const cap = targets.capsule;
        const phaseChanged = writeAttrIfChanged(cap, 'data-state', frame.phase);
        const speedChanged = writeAttrIfChanged(cap, 'data-speed-tier', frame.speedTier);
        const concChanged = writeAttrIfChanged(cap, 'data-concurrency', String(frame.activeCount));
        const anomAttr = frame.anomalyLevel >= 4 ? 'high' : frame.anomalyLevel > 0 ? 'low' : null;
        const anomChanged = writeAttrIfChanged(cap, 'data-anomaly', anomAttr);
        const settledAttr =
          typeof frame.settledSeq === 'number' ? String(frame.settledSeq) : null;
        const settledChanged = writeAttrIfChanged(cap, 'data-settled-seq', settledAttr);
        if (phaseChanged || speedChanged || concChanged || anomChanged || settledChanged) {
          stateTransitions += 1;
        }

        if (!prev || prev.quotaText !== frame.quotaText) {
          writeLeaf(quotaLeaf, frame.quotaText);
        }
        if (!prev || prev.rateTps !== frame.rateTps) {
          writeLeaf(rateLeaf, formatTokenSpeed(frame.rateTps));
        }
        if (!prev || prev.todayTokens !== frame.todayTokens) {
          writeLeaf(todayLeaf, `\u00b7 Day ${formatTokens(frame.todayTokens)}`);
        }
        if (!prev || prev.todayCostText !== frame.todayCostText) {
          writeLeaf(costLeaf, `\u00b7 Cost ${frame.todayCostText}`);
        }
      }

      scheduleDeadline(frame);
      return true;
    },

    setPaused(nextPaused: boolean): void {
      if (paused === nextPaused) return;
      paused = nextPaused;
      if (targets?.capsule) {
        writeAttrIfChanged(targets.capsule, 'data-hud-paused', paused ? 'true' : null);
      }
      if (paused) {
        clearDeadline();
      } else if (lastFrame) {
        scheduleDeadline(lastFrame);
      }
    },

    getLastFrame(): CapsuleLiveFrame | null {
      return lastFrame;
    },

    getStats(): CapsuleLiveDriverStats {
      return {
        framesApplied,
        textWrites,
        stateTransitions,
        deadlineTriggers,
        hasPendingTimer: deadlineTimer !== null,
        paused,
      };
    },

    destroy(): void {
      destroyed = true;
      clearDeadline();
      targets = null;
      quotaLeaf = null;
      rateLeaf = null;
      todayLeaf = null;
      costLeaf = null;
      lastFrame = null;
    },
  };
}
