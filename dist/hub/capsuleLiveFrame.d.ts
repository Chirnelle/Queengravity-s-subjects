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
import { type CapsuleVisualPhase, type HudAnomalyLevel, type HudVisualTelemetry } from './hudVisualState';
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
export declare const CAPSULE_STREAM_COALESCE_MS = 100;
export declare function deriveCapsuleSpeedTier(rateTps: number, activeCount: number): CapsuleSpeedTier;
/**
 * Computes the earliest future timestamp at which capsule visual state will
 * change purely due to elapsed time (waiting threshold, settled exit, flash
 * expiry, or cooldown expiry). Returns `null` when completely static/idle.
 */
export declare function computeNextCapsuleDeadlineMs(snapshot: HubPublicSnapshot | null | undefined, visual: HudVisualTelemetry, nowMs: number, extra?: {
    settledAtMs?: number;
    flashUntilMs?: number;
}): number | null;
/**
 * Builds a compact, self-contained `CapsuleLiveFrame` from a `HubPublicSnapshot`
 * plus optional Proxy live stats.
 */
export declare function buildCapsuleLiveFrame(snapshot: HubPublicSnapshot, rev: number, nowMs?: number, opts?: {
    proxyRateTps?: number;
    proxyTodayTokens?: number;
    settledAtMs?: number;
    flashUntilMs?: number;
}): CapsuleLiveFrame;
export declare function isCapsuleStateTransition(prev: CapsuleLiveFrame | null, next: CapsuleLiveFrame): boolean;
export declare function isCapsuleFrameEqual(prev: CapsuleLiveFrame | null, next: CapsuleLiveFrame): boolean;
/**
 * Coalesces high-frequency capsule updates:
 *  - State transitions emit immediately (0ms).
 *  - Numeric streaming deltas emit at most once per `coalesceMs` (default 100ms, trailing edge).
 *  - Identical frames are silently dropped (0 IPC overhead).
 */
export declare class CapsuleFrameCoalescer {
    private readonly emit;
    private readonly coalesceMs;
    private readonly now;
    private lastEmitted;
    private lastEmitAt;
    private pending;
    private timer;
    private disposed;
    constructor(options: {
        emit: (frame: CapsuleLiveFrame) => void;
        coalesceMs?: number;
        now?: () => number;
    });
    push(frame: CapsuleLiveFrame): void;
    private flushNow;
    getLastFrame(): CapsuleLiveFrame | null;
    dispose(): void;
}
//# sourceMappingURL=capsuleLiveFrame.d.ts.map