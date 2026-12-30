/**
 * Phase 2 / Track B — lightweight p50/p95 latency percentiles and
 * recent-window success-rate telemetry (zero new dependencies).
 */
import { describe, expect, it } from 'vitest';

import {
  computePercentile,
  computeStdDev,
  SubagentTelemetry,
} from '../hub/telemetry';

describe('computePercentile — pure linear-interpolated percentiles', () => {
  it('interpolates the median and high percentiles', () => {
    expect(computePercentile([10, 20, 30, 40, 50], 0.5)).toBe(30);
    expect(computePercentile([10, 20, 30, 40, 50], 0.95)).toBeCloseTo(48, 10);
  });

  it('returns the min/max at p=0 and p=1 regardless of input order', () => {
    expect(computePercentile([50, 10, 40, 30, 20], 0)).toBe(10);
    expect(computePercentile([50, 10, 40, 30, 20], 1)).toBe(50);
  });

  it('handles single-sample and empty input', () => {
    expect(computePercentile([42], 0.5)).toBe(42);
    expect(computePercentile([42], 0.95)).toBe(42);
    expect(computePercentile([], 0.5)).toBe(0);
  });

  it('clamps out-of-range p and ignores non-finite values', () => {
    expect(computePercentile([1, 2, 3], -1)).toBe(1);
    expect(computePercentile([1, 2, 3], 2)).toBe(3);
    expect(computePercentile([1, Number.NaN, 3, Number.POSITIVE_INFINITY], 0.5)).toBe(2);
  });

  it('never mutates the caller-supplied array', () => {
    const input = [30, 10, 20];
    computePercentile(input, 0.5);
    expect(input).toEqual([30, 10, 20]);
  });
});

describe('computeStdDev — population standard deviation', () => {
  it('matches a known population stddev', () => {
    expect(computeStdDev([2, 4, 4, 4, 5, 5, 7, 9])).toBeCloseTo(2, 10);
  });

  it('returns 0 for empty and single-sample input', () => {
    expect(computeStdDev([])).toBe(0);
    expect(computeStdDev([7])).toBe(0);
  });

  it('ignores non-finite values', () => {
    expect(computeStdDev([2, Number.NaN, 4, 4, 4, 5, 5, 7, 9])).toBeCloseTo(2, 10);
  });
});

describe('SubagentTelemetry.recordLatency / getLatencyHealthStats', () => {
  it('aggregates a known provider window into p50/p95/stdDev/success-rate', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    const samples: Array<[number, boolean]> = [
      [100, true],
      [200, true],
      [300, true],
      [400, true],
      [500, false],
    ];
    for (const [duration, ok] of samples) {
      telemetry.recordLatency('p', 'm', duration, ok);
      t += 10;
    }
    const stats = telemetry.getLatencyHealthStats('p', 'm');
    expect(stats.sampleCount).toBe(5);
    expect(stats.p50Ms).toBe(300);
    expect(stats.p95Ms).toBeCloseTo(480, 10);
    expect(stats.stdDevMs).toBeCloseTo(computeStdDev([100, 200, 300, 400, 500]), 10);
    expect(stats.recentSuccessRate).toBe(0.8);
  });

  it('keeps provider-level and model-level windows independent', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.recordLatency('p', 'm1', 100, true);
    telemetry.recordLatency('p', 'm2', 300, true);

    const provider = telemetry.getLatencyHealthStats('p');
    expect(provider.sampleCount).toBe(2);
    expect(provider.p50Ms).toBe(200);

    const m1 = telemetry.getLatencyHealthStats('p', 'm1');
    expect(m1.sampleCount).toBe(1);
    expect(m1.p50Ms).toBe(100);

    const m2 = telemetry.getLatencyHealthStats('p', 'm2');
    expect(m2.sampleCount).toBe(1);
    expect(m2.p95Ms).toBe(300);
  });

  it('returns an empty (optimistic) projection for unknown keys', () => {
    const telemetry = new SubagentTelemetry({ now: () => 0 });
    expect(telemetry.getLatencyHealthStats('nope')).toEqual({
      sampleCount: 0,
      p50Ms: 0,
      p95Ms: 0,
      stdDevMs: 0,
      recentSuccessRate: 1,
    });
  });

  it('ignores invalid (non-finite / negative) durations', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.recordLatency('p', 'm', Number.NaN, true);
    telemetry.recordLatency('p', 'm', -5, true);
    telemetry.recordLatency('p', 'm', Number.POSITIVE_INFINITY, true);
    expect(telemetry.getLatencyHealthStats('p', 'm').sampleCount).toBe(0);
    telemetry.recordLatency('p', 'm', 0, true);
    expect(telemetry.getLatencyHealthStats('p', 'm').sampleCount).toBe(1);
  });

  it('bounds the window at capacity 64 (no unbounded memory growth)', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    for (let i = 0; i < 1000; i += 1) {
      telemetry.recordLatency('p', 'm', i, true);
      t += 1;
    }
    const stats = telemetry.getLatencyHealthStats('p', 'm');
    expect(stats.sampleCount).toBe(64);
    // Only the most recent 64 samples (36..999) survive.
    expect(stats.recentSuccessRate).toBe(1);
    const provider = telemetry.getLatencyHealthStats('p');
    expect(provider.sampleCount).toBe(64);
  });

  it('tracks recent-window success rate over a mixed outcome window', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.recordLatency('p', 'm', 10, true);
    telemetry.recordLatency('p', 'm', 10, false);
    telemetry.recordLatency('p', 'm', 10, false);
    telemetry.recordLatency('p', 'm', 10, true);
    expect(telemetry.getLatencyHealthStats('p', 'm').recentSuccessRate).toBe(0.5);
  });
});

describe('SubagentTelemetry.endActivity — automatic latency + outcome recording', () => {
  it('records the completed run duration and counts it as a success', () => {
    let t = 1000;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'p', modelId: 'm' });
    t = 1250;
    telemetry.endActivity('a1', { status: 'completed', totalTokens: 10 });

    const stats = telemetry.getLatencyHealthStats('p', 'm');
    expect(stats.sampleCount).toBe(1);
    expect(stats.p50Ms).toBe(250);
    expect(stats.p95Ms).toBe(250);
    expect(stats.recentSuccessRate).toBe(1);
  });

  it('counts failed and aborted runs as non-successes', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'f', source: 'native_subagent', providerId: 'p', modelId: 'm' });
    t = 100;
    telemetry.endActivity('f', { status: 'failed', errorMessage: 'boom' });
    telemetry.beginActivity({ id: 'a', source: 'native_subagent', providerId: 'p', modelId: 'm' });
    t = 200;
    telemetry.endActivity('a', { status: 'aborted' });

    const stats = telemetry.getLatencyHealthStats('p', 'm');
    expect(stats.sampleCount).toBe(2);
    expect(stats.recentSuccessRate).toBe(0);
  });

  it('projects latency fields into the snapshot providerStats (backward compatible)', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'p', modelId: 'm' });
    t = 400;
    telemetry.endActivity('a1', { status: 'completed', totalTokens: 5 });

    const stat = telemetry.getSnapshot().providerStats?.p;
    expect(stat).toBeDefined();
    expect(stat?.p50LatencyMs).toBe(400);
    expect(stat?.p95LatencyMs).toBe(400);
    expect(stat?.recentSuccessRate).toBe(1);
    // Pre-existing fields are untouched.
    expect(stat?.runTokens).toBe(5);
    expect(stat?.activeCount).toBe(0);
  });

  it('omits latency fields when no samples exist yet (all-optional contract)', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'p', modelId: 'm' });
    const stat = telemetry.getSnapshot().providerStats?.p;
    expect(stat).toBeDefined();
    expect(stat?.p50LatencyMs).toBeUndefined();
    expect(stat?.p95LatencyMs).toBeUndefined();
    expect(stat?.recentSuccessRate).toBeUndefined();
  });
});
