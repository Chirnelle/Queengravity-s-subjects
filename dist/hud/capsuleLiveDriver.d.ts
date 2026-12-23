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
import { type CapsuleVisualPhase, type HubPublicSnapshot } from './types';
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
export declare function buildHudCapsuleFrame(snapshot: HubPublicSnapshot, rev: number, nowMs: number, proxyTodayTokens?: number): CapsuleLiveFrame;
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
export declare function createCapsuleLiveDriver(options?: CapsuleLiveDriverOptions): CapsuleLiveDriver;
//# sourceMappingURL=capsuleLiveDriver.d.ts.map