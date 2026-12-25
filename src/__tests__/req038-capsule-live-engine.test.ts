// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  CapsuleFrameCoalescer,
  buildCapsuleLiveFrame,
  computeNextCapsuleDeadlineMs,
  deriveCapsuleSpeedTier,
  type CapsuleLiveFrame,
} from '../hub/capsuleLiveFrame';
import { createCapsuleLiveDriver } from '../hud/capsuleLiveDriver';

function makeFrame(overrides: Partial<CapsuleLiveFrame> = {}): CapsuleLiveFrame {
  return {
    rev: 1,
    phase: 'idle',
    activeCount: 0,
    speedTier: 'slow',
    anomalyLevel: 0,
    anomalyCount: 0,
    primaryId: 'deepseek',
    quotaText: '$12.50',
    rateTps: 0,
    todayTokens: 1200,
    todayCostText: '$0.01',
    capsuleMetric: 'auto',
    nextDeadlineMs: null,
    ts: 10_000,
    ...overrides,
  };
}

describe('REQ-038: Low-power, zero-latency Capsule Live Engine v2', () => {
  it('emits state transitions immediately (0ms), coalesces numeric bursts (100ms), and drops identical frames', () => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    const emitted: CapsuleLiveFrame[] = [];
    const coalescer = new CapsuleFrameCoalescer({
      emit: (f) => emitted.push(f),
      coalesceMs: 100,
      now: () => nowMs,
    });

    // 1. Initial frame -> immediate
    coalescer.push(makeFrame({ rev: 1, phase: 'idle', todayTokens: 100 }));
    expect(emitted).toHaveLength(1);

    // 2. Identical frame -> dropped (0 emits)
    coalescer.push(makeFrame({ rev: 2, phase: 'idle', todayTokens: 100 }));
    expect(emitted).toHaveLength(1);

    // 3. State transition idle -> running -> 0ms immediate emit
    nowMs = 1_010;
    coalescer.push(makeFrame({ rev: 3, phase: 'running', activeCount: 1, rateTps: 25, speedTier: 'mid' }));
    expect(emitted).toHaveLength(2);
    expect(emitted[1].phase).toBe('running');

    // 4. Rapid numeric streaming bursts within 100ms -> coalesced to 1 trailing emit
    nowMs = 1_020;
    coalescer.push(makeFrame({ rev: 4, phase: 'running', activeCount: 1, rateTps: 26, speedTier: 'mid', todayTokens: 200 }));
    nowMs = 1_040;
    coalescer.push(makeFrame({ rev: 5, phase: 'running', activeCount: 1, rateTps: 28, speedTier: 'mid', todayTokens: 350 }));
    expect(emitted).toHaveLength(2);

    nowMs = 1_120;
    vi.advanceTimersByTime(100);
    expect(emitted).toHaveLength(3);
    expect(emitted[2].todayTokens).toBe(350);

    coalescer.dispose();
    vi.useRealTimers();
  });

  it('derives discrete speed tiers and exact nextDeadlineMs (null when idle)', () => {
    expect(deriveCapsuleSpeedTier(5, 1)).toBe('slow');
    expect(deriveCapsuleSpeedTier(25, 1)).toBe('mid');
    expect(deriveCapsuleSpeedTier(70, 1)).toBe('fast');
    expect(deriveCapsuleSpeedTier(10, 3)).toBe('fast');

    const idleDeadline = computeNextCapsuleDeadlineMs(
      { state: { cooldowns: {} }, activeSubagents: [] } as any,
      { phase: 'idle', activeCount: 0, anomalyLevel: 0, anomalyCount: 0, routingLocked: false, hasPendingTodo: false },
      50_000,
    );
    expect(idleDeadline).toBeNull();

    const settledDeadline = computeNextCapsuleDeadlineMs(
      { state: { cooldowns: {} }, activeSubagents: [] } as any,
      { phase: 'settled', activeCount: 0, anomalyLevel: 0, anomalyCount: 0, routingLocked: false, hasPendingTodo: false, settledSeq: 2 },
      50_000,
      { settledAtMs: 50_000 },
    );
    expect(settledDeadline).toBe(50_850);

    const built = buildCapsuleLiveFrame(
      {
        providers: [{ id: 'deepseek' }],
        visualState: {
          phase: 'running',
          activeCount: 1,
          anomalyLevel: 0,
          anomalyCount: 0,
          routingLocked: false,
          hasPendingTodo: false,
        },
        state: { routing: {}, quotas: { deepseek: { balance: 8.5, currency: 'CNY' } }, ui: { capsuleMetric: 'auto' }, cooldowns: {} },
        activeSubagents: [{ providerId: 'deepseek', status: 'running', tokensPerSec: 42, startedAt: new Date(50_000).toISOString() }],
      } as any,
      7,
      51_000,
    );
    expect(built.speedTier).toBe('mid');
    expect(built.quotaText).toBe('¥8.50');
    expect(built.nextDeadlineMs).toBe(62_000);
  });

  it('patches TextNode leaves in place with zero innerHTML rebuilds, uses 0 timers when idle, and pauses cleanly', () => {
    vi.useFakeTimers();
    const capsule = document.createElement('div');
    capsule.className = 'ag-capsule';
    const rateEl = document.createElement('span');
    rateEl.className = 'agy-hub-rate';
    const todayEl = document.createElement('span');
    todayEl.className = 'agy-hub-today';
    capsule.appendChild(rateEl);
    capsule.appendChild(todayEl);

    const onDeadline = vi.fn();
    let nowMs = 10_000;
    const driver = createCapsuleLiveDriver({ onDeadline, now: () => nowMs });
    driver.attach({ capsule, rateEl, todayEl });

    // Idle frame -> 0 timers
    driver.applyFrame(makeFrame({ rev: 1, phase: 'idle', nextDeadlineMs: null, todayTokens: 500 }));
    expect(capsule.getAttribute('data-state')).toBe('idle');
    expect(driver.getStats().hasPendingTimer).toBe(false);
    const rateNodeRef = rateEl.firstChild;

    // Running frame with deadline -> schedules 1 exact one-shot timer; keeps same TextNode instance!
    driver.applyFrame(
      makeFrame({
        rev: 2,
        phase: 'running',
        activeCount: 2,
        speedTier: 'fast',
        rateTps: 65,
        todayTokens: 1500,
        nextDeadlineMs: 10_500,
      }),
    );
    expect(capsule.getAttribute('data-state')).toBe('running');
    expect(capsule.getAttribute('data-speed-tier')).toBe('fast');
    expect(rateEl.firstChild).toBe(rateNodeRef);
    expect(driver.getStats().hasPendingTimer).toBe(true);

    // Pause freezes animations and cancels pending timer
    driver.setPaused(true);
    expect(capsule.getAttribute('data-hud-paused')).toBe('true');
    expect(driver.getStats().hasPendingTimer).toBe(false);

    // Resume re-arms exact deadline timer and fires onDeadline once
    driver.setPaused(false);
    expect(capsule.getAttribute('data-hud-paused')).toBeNull();
    nowMs = 10_500;
    vi.advanceTimersByTime(500);
    expect(onDeadline).toHaveBeenCalledTimes(1);

    driver.destroy();
    vi.useRealTimers();
  });
});
