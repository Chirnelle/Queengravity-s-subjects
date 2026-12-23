/**
 * REQ-038 Slice 1 — Ultra-lightweight Capsule Live Frame builder & coalescer.
 *
 * Separates high-frequency capsule updates from full HubPublicSnapshot payloads:
 *  - Compact scalar frame (~200-300 bytes) fusing Proxy + Subagent live activity.
 *  - State transitions (`phase`, `activeCount`, `anomalyLevel`, `settledSeq`,
 *    `primaryId`, `capsuleMetric`) emit immediately (0ms delay).
 *  - Streaming numeric deltas (`rateTps`, `todayTokens`, `quotaText`) coalesce on
 *    a trailing 100ms window (<= 10 emits/sec) and emit 0 frames when unchanged.
 *  - Computes exact `nextDeadlineMs` so the renderer uses a single one-shot
 *    timeout instead of a permanent 1s polling loop (0 timers when idle).
 */
import {
  SETTLED_DURATION_MS,
  WAITING_THRESHOLD_MS,
  deriveHudVisualTelemetry,
  type CapsuleVisualPhase,
  type HudAnomalyLevel,
  type HudVisualTelemetry,
} from './hudVisualState';
import type { HubPublicSnapshot } from './types';

export type CapsuleSpeedTier = 'slow' | 'mid' | 'fast';

export interface CapsuleLiveFrame {
  rev: number;
  phase: CapsuleVisualPhase;
  activeCount: number;
  speedTier: CapsuleSpeedTier;
  anomalyLevel: HudAnomalyLevel;
  anomalyCount: number;
  settledSeq?: number;
  primaryId: string;
  quotaText: string;
  rateTps: number;
  todayTokens: number;
  todayCostText: string;
  capsuleMetric: string;
  /** Exact epoch ms of the next time-driven state boundary, or null if idle/static. */
  nextDeadlineMs: number | null;
  ts: number;
}

export const CAPSULE_STREAM_COALESCE_MS = 100;

export function deriveCapsuleSpeedTier(rateTps: number, activeCount: number): CapsuleSpeedTier {
  const tps = Number.isFinite(rateTps) && rateTps > 0 ? rateTps : 0;
  if (tps >= 60 || activeCount >= 3) return 'fast';
  if (tps >= 18 || activeCount >= 2) return 'mid';
  return 'slow';
}

function parseIsoMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return null;
}

/**
 * Computes the earliest future timestamp at which capsule visual state will
 * change purely due to elapsed time (waiting threshold, settled exit, flash
 * expiry, or cooldown expiry). Returns `null` when completely static/idle.
 */
export function computeNextCapsuleDeadlineMs(
  snapshot: HubPublicSnapshot | null | undefined,
  visual: HudVisualTelemetry,
  nowMs: number,
  extra?: { settledAtMs?: number; flashUntilMs?: number },
): number | null {
  let earliest: number | null = null;
  const consider = (ts: number | null | undefined): void => {
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= nowMs) return;
    if (earliest === null || ts < earliest) earliest = ts;
  };

  if (visual.phase === 'settled') {
    const settledAt = extra?.settledAtMs ?? nowMs;
    consider(settledAt + SETTLED_DURATION_MS);
  }

  if (visual.phase === 'running' || visual.phase === 'parallel') {
    for (const act of snapshot?.activeSubagents ?? []) {
      if (!act || act.status !== 'running') continue;
      const lastMs =
        parseIsoMs((act as unknown as Record<string, unknown>).lastOutputAt) ??
        parseIsoMs((act as unknown as Record<string, unknown>).startedAt);
      if (lastMs !== null) {
        consider(lastMs + WAITING_THRESHOLD_MS);
      }
    }
  }

  consider(extra?.flashUntilMs);

  const cooldowns = snapshot?.state?.cooldowns;
  if (cooldowns && typeof cooldowns === 'object') {
    for (const entry of Object.values(cooldowns)) {
      consider(parseIsoMs(entry?.until));
    }
  }

  return earliest;
}

function resolvePrimaryId(snapshot: HubPublicSnapshot): string {
  const active = (snapshot.activeSubagents ?? []).find(
    (a) => a && (a.status === 'running' || a.status === 'waiting'),
  );
  if (active?.providerId) return active.providerId;
  const locked = snapshot.state?.routing?.lockedTarget;
  if (locked && locked !== 'auto' && !locked.startsWith('tier:')) {
    return locked.split(':')[0] || 'overview';
  }
  return snapshot.providers?.[0]?.id || 'deepseek';
}

function resolveQuotaText(snapshot: HubPublicSnapshot, primaryId: string): string {
  const q = snapshot.state?.quotas?.[primaryId];
  if (q && typeof q.balance === 'number' && Number.isFinite(q.balance)) {
    const sym = q.currency === 'CNY' ? '¥' : '$';
    return `${sym}${q.balance.toFixed(2)}`;
  }
  return '';
}

/**
 * Builds a compact, self-contained `CapsuleLiveFrame` from a `HubPublicSnapshot`
 * plus optional Proxy live stats.
 */
export function buildCapsuleLiveFrame(
  snapshot: HubPublicSnapshot,
  rev: number,
  nowMs: number = Date.now(),
  opts?: {
    proxyRateTps?: number;
    proxyTodayTokens?: number;
    settledAtMs?: number;
    flashUntilMs?: number;
  },
): CapsuleLiveFrame {
  const visual = snapshot.visualState ?? deriveHudVisualTelemetry(snapshot, nowMs);
  const primaryId = resolvePrimaryId(snapshot);

  let subagentRate = 0;
  for (const act of snapshot.activeSubagents ?? []) {
    if (!act || (act.status !== 'running' && act.status !== 'waiting')) continue;
    if (typeof act.tokensPerSec === 'number' && Number.isFinite(act.tokensPerSec) && act.tokensPerSec > 0) {
      subagentRate += act.tokensPerSec;
    }
  }
  const snapRate =
    typeof snapshot.tokensPerSec === 'number' && Number.isFinite(snapshot.tokensPerSec) && snapshot.tokensPerSec > 0
      ? snapshot.tokensPerSec
      : 0;
  const proxyRate =
    typeof opts?.proxyRateTps === 'number' && Number.isFinite(opts.proxyRateTps) && opts.proxyRateTps > 0
      ? opts.proxyRateTps
      : 0;
  const rateTps = Math.round(Math.max(subagentRate, snapRate, proxyRate) * 10) / 10;

  const fromProvider = snapshot.providerStats?.[primaryId]?.todayTokens ?? 0;
  const fromWindow = snapshot.windowStats?.byProvider?.[primaryId]?.today?.tokens ?? 0;
  const todayTokens = Math.max(fromWindow, fromProvider, opts?.proxyTodayTokens ?? 0);

  const todayCostRaw = snapshot.windowStats?.byProvider?.[primaryId]?.today?.spendLabel;
  const todayCostText = typeof todayCostRaw === 'string' && todayCostRaw.trim() ? todayCostRaw.trim() : '—';
  const capsuleMetric = snapshot.state?.ui?.capsuleMetric || 'auto';

  const nextDeadlineMs = computeNextCapsuleDeadlineMs(snapshot, visual, nowMs, {
    settledAtMs: opts?.settledAtMs,
    flashUntilMs: opts?.flashUntilMs,
  });

  return {
    rev,
    phase: visual.phase,
    activeCount: visual.activeCount,
    speedTier: deriveCapsuleSpeedTier(rateTps, visual.activeCount),
    anomalyLevel: visual.anomalyLevel,
    anomalyCount: visual.anomalyCount,
    ...(typeof visual.settledSeq === 'number' ? { settledSeq: visual.settledSeq } : {}),
    primaryId,
    quotaText: resolveQuotaText(snapshot, primaryId),
    rateTps,
    todayTokens,
    todayCostText,
    capsuleMetric,
    nextDeadlineMs,
    ts: nowMs,
  };
}

export function isCapsuleStateTransition(prev: CapsuleLiveFrame | null, next: CapsuleLiveFrame): boolean {
  if (!prev) return true;
  return (
    prev.phase !== next.phase ||
    prev.activeCount !== next.activeCount ||
    prev.anomalyLevel !== next.anomalyLevel ||
    prev.anomalyCount !== next.anomalyCount ||
    prev.settledSeq !== next.settledSeq ||
    prev.primaryId !== next.primaryId ||
    prev.capsuleMetric !== next.capsuleMetric ||
    prev.speedTier !== next.speedTier
  );
}

export function isCapsuleFrameEqual(prev: CapsuleLiveFrame | null, next: CapsuleLiveFrame): boolean {
  if (!prev) return false;
  return (
    !isCapsuleStateTransition(prev, next) &&
    prev.quotaText === next.quotaText &&
    prev.rateTps === next.rateTps &&
    prev.todayTokens === next.todayTokens &&
    prev.todayCostText === next.todayCostText &&
    prev.nextDeadlineMs === next.nextDeadlineMs
  );
}

/**
 * Coalesces high-frequency capsule updates:
 *  - State transitions emit immediately (0ms).
 *  - Numeric streaming deltas emit at most once per `coalesceMs` (default 100ms, trailing edge).
 *  - Identical frames are silently dropped (0 IPC overhead).
 */
export class CapsuleFrameCoalescer {
  private readonly emit: (frame: CapsuleLiveFrame) => void;
  private readonly coalesceMs: number;
  private readonly now: () => number;

  private lastEmitted: CapsuleLiveFrame | null = null;
  private lastEmitAt = 0;
  private pending: CapsuleLiveFrame | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(options: {
    emit: (frame: CapsuleLiveFrame) => void;
    coalesceMs?: number;
    now?: () => number;
  }) {
    this.emit = options.emit;
    this.coalesceMs = Math.max(16, options.coalesceMs ?? CAPSULE_STREAM_COALESCE_MS);
    this.now = options.now ?? Date.now;
  }

  push(frame: CapsuleLiveFrame): void {
    if (this.disposed) return;
    if (isCapsuleFrameEqual(this.lastEmitted, frame)) {
      return;
    }

    const immediate = isCapsuleStateTransition(this.lastEmitted, frame);
    const elapsed = this.now() - this.lastEmitAt;

    if (immediate || elapsed >= this.coalesceMs) {
      this.flushNow(frame);
      return;
    }

    this.pending = frame;
    if (this.timer === null) {
      const waitMs = Math.max(1, this.coalesceMs - elapsed);
      this.timer = setTimeout(() => {
        this.timer = null;
        if (this.disposed || !this.pending) return;
        const next = this.pending;
        this.pending = null;
        if (!isCapsuleFrameEqual(this.lastEmitted, next)) {
          this.flushNow(next);
        }
      }, waitMs);
      this.timer.unref?.();
    }
  }

  private flushNow(frame: CapsuleLiveFrame): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = null;
    this.lastEmitted = frame;
    this.lastEmitAt = this.now();
    this.emit(frame);
  }

  getLastFrame(): CapsuleLiveFrame | null {
    return this.lastEmitted;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = null;
  }
}
