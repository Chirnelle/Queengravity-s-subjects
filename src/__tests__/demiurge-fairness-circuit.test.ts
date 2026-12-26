/**
 * Demiurge redesign — Ticket 03 fairness admission + per-session circuit breaker.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import { createHubRuntime, type HubRuntime } from '../hub/index';
import { HubStateStore } from '../hub/stateStore';
import { QuotaManager } from '../hub/quota';
import { DemiurgeAdmissionTracker, TaskManager } from '../hub/taskManager';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const dirs: string[] = [];
const runtimes: HubRuntime[] = [];

afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    try {
      await rt.stop();
    } catch {
      /* ignore */
    }
  }
  for (const dir of dirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks();
});

function tmp(prefix = 'demiurge-fair-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe('DemiurgeAdmissionTracker fairness (Ticket 03)', () => {
  it('caps concurrent tasks per session and shares free slots across sessions', () => {
    const tracker = new DemiurgeAdmissionTracker({ maxConcurrent: 4, maxPerSession: 2 });
    expect(tracker.check('s1', 'demiurge')).toEqual({ ok: true });
    tracker.start('s1', 't1');
    tracker.start('s1', 't2');

    const saturated = tracker.check('s1', 'demiurge');
    expect(saturated).toMatchObject({
      ok: false,
      code: 'HUB_SATURATED',
      status: 503,
      details: {
        retryAfterMs: 5000,
        activeTasks: 2,
        activeSessions: 1,
        sessionActive: 2,
        sessionCap: 2,
        suggestedAction: 'solo_or_wait',
      },
    });

    // Another session still gets its fair share while s1 is capped.
    expect(tracker.check('s2', 'demiurge')).toEqual({ ok: true });
    tracker.start('s2', 't3');
    // With two sessions active and 1 free slot left, fair share per active session is 1.
    expect(tracker.check('s2', 'demiurge')).toMatchObject({
      ok: false,
      code: 'HUB_SATURATED',
      details: { activeTasks: 3, activeSessions: 2, sessionActive: 1, sessionCap: 1 },
    });
    expect(tracker.check('s1', 'demiurge')).toMatchObject({
      ok: false,
      code: 'HUB_SATURATED',
      details: { sessionCap: 1 },
    });
    expect(tracker.check('s3', 'demiurge')).toEqual({ ok: true });
    tracker.start('s3', 't4');
    expect(tracker.check('s3', 'demiurge')).toMatchObject({
      ok: false,
      code: 'HUB_SATURATED',
      details: { activeTasks: 4 },
    });

    tracker.finish('s1', 't1');
    tracker.finish('s1', 't2');
    expect(tracker.activeCount('s1')).toBe(0);
    expect(tracker.check('s1', 'demiurge')).toEqual({ ok: true });
  });

  it('opens a 10-minute circuit after 3 consecutive failures and returns solo_fallback', () => {
    let now = 10_000;
    const tracker = new DemiurgeAdmissionTracker({
      circuitOpenMs: 600_000,
      failureWindowMs: 900_000,
      now: () => now,
    });
    expect(tracker.recordOutcome('s1', false).circuitOpened).toBe(false);
    expect(tracker.recordOutcome('s1', false).circuitOpened).toBe(false);
    expect(tracker.getCircuit('s1').open).toBe(false);
    const third = tracker.recordOutcome('s1', false);
    expect(third.circuitOpened).toBe(true);

    const circuit = tracker.getCircuit('s1');
    expect(circuit).toMatchObject({
      open: true,
      consecutiveFailures: 3,
      failuresInWindow: 3,
      totalInWindow: 3,
      failureRate: 1,
    });
    expect(circuit.openUntil).toBe(now + 600_000);
    expect(circuit.openUntilIso).toBe(new Date(now + 600_000).toISOString());

    const denied = tracker.check('s1', 'demiurge');
    expect(denied).toMatchObject({
      ok: false,
      code: 'SESSION_CIRCUIT_OPEN',
      status: 503,
      details: {
        openUntil: now + 600_000,
        consecutiveFailures: 3,
        suggestedAction: 'solo_fallback',
      },
    });
    // Other architecture modes are unaffected by the Demiurge circuit.
    expect(tracker.check('s1', 'orchestrator')).toEqual({ ok: true });

    now += 600_001;
    expect(tracker.getCircuit('s1').open).toBe(false);
    expect(tracker.check('s1', 'demiurge')).toEqual({ ok: true });

    tracker.reset('s1');
    expect(tracker.getCircuit('s1')).toMatchObject({
      open: false,
      consecutiveFailures: 0,
      failuresInWindow: 0,
      totalInWindow: 0,
    });
  });

  it('opens on >50% failures with >=4 samples in the window and resets consecutive on success', () => {
    let now = 20_000;
    const tracker = new DemiurgeAdmissionTracker({
      circuitOpenMs: 600_000,
      failureWindowMs: 900_000,
      now: () => now,
    });
    expect(tracker.recordOutcome('s1', false).circuitOpened).toBe(false);
    expect(tracker.recordOutcome('s1', true).circuitOpened).toBe(false);
    expect(tracker.recordOutcome('s1', false).circuitOpened).toBe(false);
    expect(tracker.getCircuit('s1')).toMatchObject({
      open: false,
      consecutiveFailures: 1,
      failuresInWindow: 2,
      totalInWindow: 3,
    });
    now += 1000;
    expect(tracker.recordOutcome('s1', true).circuitOpened).toBe(false);
    // 2 failures / 4 samples = exactly 50% -> not >50%, so still closed.
    expect(tracker.getCircuit('s1')).toMatchObject({
      open: false,
      consecutiveFailures: 0,
      failuresInWindow: 2,
      totalInWindow: 4,
      failureRate: 0.5,
    });
    now += 1000;
    // Ensures the success did reset consecutive failures; opening is driven by rate >50%.
    expect(tracker.recordOutcome('s1', false).circuitOpened).toBe(true);
  });

  it('prunes outcomes outside the failure window', () => {
    let now = 30_000;
    const tracker = new DemiurgeAdmissionTracker({ failureWindowMs: 900_000, now: () => now });
    tracker.recordOutcome('s1', false);
    tracker.recordOutcome('s1', true);
    tracker.recordOutcome('s1', false);
    expect(tracker.getCircuit('s1')).toMatchObject({ failuresInWindow: 2, totalInWindow: 3 });
    now += 900_001;
    expect(tracker.getCircuit('s1')).toMatchObject({
      open: false,
      failuresInWindow: 0,
      totalInWindow: 0,
    });
  });
});

describe('Demiurge admission metrics + HTTP 503 wiring', () => {
  it('tracks saturated and solo fallback metrics through TaskManager', () => {
    const dataDir = tmp();
    fs.mkdirSync(path.join(dataDir, 'hub'), { recursive: true });
    const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env: {} });
    const quota = new QuotaManager({ store, hubDir: path.join(dataDir, 'hub') });
    const tracker = new DemiurgeAdmissionTracker({
      maxConcurrent: 1,
      maxPerSession: 1,
      circuitOpenMs: 600_000,
    });
    const tasks = new TaskManager({ store, quota, demiurgeScheduler: tracker });

    expect(tasks.checkDemiurgeAdmission({ sessionId: 's1', architectureMode: 'demiurge' }).ok).toBe(
      true,
    );
    tracker.start('s1', 'task-1');
    expect(tasks.checkDemiurgeAdmission({ sessionId: 's1', architectureMode: 'demiurge' })).toMatchObject({
      ok: false,
      code: 'HUB_SATURATED',
    });
    tracker.finish('s1', 'task-1');
    tracker.recordOutcome('s1', false);
    tracker.recordOutcome('s1', false);
    tracker.recordOutcome('s1', false);
    expect(tasks.checkDemiurgeAdmission({ sessionId: 's1', architectureMode: 'demiurge' })).toMatchObject({
      ok: false,
      code: 'SESSION_CIRCUIT_OPEN',
    });
    expect(tasks.getSessionCircuit('s1').open).toBe(true);
    expect(tasks.getDemiurgeMetrics()).toMatchObject({
      rejectedSaturated: 1,
      soloFallbacks: 1,
    });
    tasks.resetSessionCircuit('s1');
    expect(tasks.checkDemiurgeAdmission({ sessionId: 's1', architectureMode: 'demiurge' }).ok).toBe(
      true,
    );
  });

  it('publishes the Solo window for the direct I/O hook when real failures open the circuit', async () => {
    const dataDir = tmp();
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    fs.writeFileSync(
      path.join(hubDir, 'providers.json'),
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: 'mockapi',
            label: 'Mock API',
            driver: 'api_agent',
            quota_driver: 'balance_api',
            api_format: 'openai_chat',
            base_url: 'https://api.mock.test/v1',
            api_key_ref: 'env:TEST_MOCK_KEY',
            models: [{ id: 'mock-model', label: 'Mock Model', is_free: true }],
          },
        ],
      }),
      'utf8',
    );
    const env = { TEST_MOCK_KEY: 'test-key' } as NodeJS.ProcessEnv;
    const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env });
    store.setArchitectureMode('demiurge');
    const quota = new QuotaManager({ store, hubDir });
    const hang = ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        init?.signal?.addEventListener('abort', abort, { once: true });
      })) as unknown as typeof fetch;
    const tasks = new TaskManager({ store, quota, hubDir, cliReady: true, fetch: hang, resolveDeps: { env } });
    const file = path.join(hubDir, 'solo-fallback.json');
    const sessions = () => JSON.parse(fs.readFileSync(file, 'utf8')).sessions;
    const fail = (sessionId: string) =>
      expect(
        tasks.runDelegate({ prompt: 'x', engine: 'mockapi', stallTimeoutMs: 50, routing_session_id: sessionId } as any),
      ).rejects.toMatchObject({ code: 'STALL_TIMEOUT' });

    await fail('s1');
    await fail('s1');
    expect(fs.existsSync(file)).toBe(false);
    await fail('s1');
    expect(tasks.getSessionCircuit('s1').open).toBe(true);
    expect(sessions()).toEqual({ s1: { until: tasks.getSessionCircuit('s1').openUntil } });

    for (let i = 0; i < 3; i += 1) await fail('s2');
    expect(Object.keys(sessions()).sort()).toEqual(['s1', 's2']);
    tasks.resetSessionCircuit('s1');
    expect(Object.keys(sessions())).toEqual(['s2']);
  });

  it('returns 503 HUB_SATURATED / SESSION_CIRCUIT_OPEN before dispatch on Demiurge routes', async () => {
    const dataDir = tmp();
    const runtime = await createHubRuntime({ dataDir, cliReady: true, watch: false, env: {} });
    runtimes.push(runtime);
    runtime.store.setArchitectureMode('demiurge');
    const delegate = vi.spyOn(runtime.tasks, 'runDelegate').mockResolvedValue({} as any);
    const admission = vi
      .spyOn(runtime.tasks, 'checkDemiurgeAdmission')
      .mockReturnValueOnce({
        ok: false,
        code: 'HUB_SATURATED',
        status: 503,
        details: { retryAfterMs: 5000, suggestedAction: 'solo_or_wait' },
      })
      .mockReturnValueOnce({
        ok: false,
        code: 'SESSION_CIRCUIT_OPEN',
        status: 503,
        details: { suggestedAction: 'solo_fallback', openUntil: 123 },
      });

    const first = await request(runtime, 'POST', '/_hub/delegate', { prompt: 'x' });
    expect(first.status).toBe(503);
    expect(first.json).toMatchObject({
      ok: false,
      code: 'HUB_SATURATED',
      suggestedAction: 'solo_or_wait',
      retryAfterMs: 5000,
    });
    const second = await request(runtime, 'POST', '/_hub/delegate', { prompt: 'x' });
    expect(second.status).toBe(503);
    expect(second.json).toMatchObject({
      ok: false,
      code: 'SESSION_CIRCUIT_OPEN',
      suggestedAction: 'solo_fallback',
    });
    expect(admission).toHaveBeenCalledTimes(2);
    expect(delegate).not.toHaveBeenCalled();
  });
});

function request(
  runtime: HubRuntime,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        host: '127.0.0.1',
        port: runtime.port,
        path: pathname,
        method,
        headers: {
          Authorization: `Bearer ${runtime.token}`,
          ...(payload !== undefined
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) });
          } catch {
            resolve({ status: res.statusCode ?? 0, json: text });
          }
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}
