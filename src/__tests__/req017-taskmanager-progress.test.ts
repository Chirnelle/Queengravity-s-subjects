/**
 * REQ-017 — TaskManager converts cumulative WorkBuddy CLI progress totals into
 * per-update deltas for SubagentTelemetry, and finalizes with authoritative
 * per-task usage (not summed progress totals).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { HubStateStore } from '../hub/stateStore';
import { QuotaManager } from '../hub/quota';
import { TaskManager } from '../hub/taskManager';
import { SubagentTelemetry } from '../hub/telemetry';
import type { CliSubagentResult, CliSubagentTaskOptions } from '../hub/drivers/cliSubagent';
import type { ProviderConfig } from '../hub/types';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const tempDirs: string[] = [];

function makeTempDir(prefix = 'agy-req017-progress-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks();
});

function workbuddyProvider(): ProviderConfig {
  return {
    id: 'workbuddy',
    label: 'WorkBuddy CLI',
    driver: 'cli_subagent',
    quota_driver: 'oauth_credits',
    models: [{ id: 'workbuddy-default', context_window: 200000 }],
  };
}

function seedWorkbuddyConfigs(dataDir: string): void {
  const hubDir = path.join(dataDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(
    path.join(hubDir, 'providers.json'),
    JSON.stringify({ version: 1, providers: [workbuddyProvider()] }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(hubDir, 'tiers.json'),
    JSON.stringify({
      version: 1,
      tiers: {
        workbuddy_cli: {
          label: 'WorkBuddy CLI',
          chain: ['workbuddy:active'],
          fallback_on: ['error'],
          timeout_ms: 45_000,
        },
      },
    }),
    'utf8',
  );
}

interface Harness {
  store: HubStateStore;
  quota: QuotaManager;
  telemetry: SubagentTelemetry;
  now: () => number;
}

function makeHarness(): Harness {
  const dataDir = makeTempDir();
  seedWorkbuddyConfigs(dataDir);
  const store = new HubStateStore({
    dataDir,
    watch: false,
    cliReady: true,
    env: {} as NodeJS.ProcessEnv,
  });
  store.setWorkbuddyConfig({
    enabled: true,
    selectedModel: 'workbuddy-default',
    auth: { state: 'unverified_local', verifiedAt: null },
  });
  const quota = new QuotaManager({ store, hubDir: path.join(dataDir, 'hub') });
  // Deterministic, strictly increasing clock so telemetry tokensPerSec is finite.
  let clockMs = 1_700_000_000_000;
  const now = (): number => {
    clockMs += 1_000;
    return clockMs;
  };
  const telemetry = new SubagentTelemetry({ now });
  return { store, quota, telemetry, now };
}

function totals(input: number, output: number, cached: number) {
  return { input, output, cached, reasoning: 0, creditsUsed: 0, costUsd: 0 };
}

describe('REQ-017 — TaskManager cumulative CLI progress -> telemetry deltas', () => {
  it('emits per-update deltas from cumulative totals and finalizes with authoritative usage', async () => {
    const { store, quota, telemetry, now } = makeHarness();
    const updateSpy = vi.spyOn(telemetry, 'updateActivity');

    const runCliTask = vi.fn(async (opts: CliSubagentTaskOptions): Promise<CliSubagentResult> => {
      opts.onProgress?.({ sessionId: 'sess-req017-1', totals: totals(100, 50, 20) });
      opts.onProgress?.({ sessionId: 'sess-req017-1', totals: totals(150, 80, 20) });
      opts.onProgress?.({ sessionId: 'sess-req017-1', totals: totals(200, 120, 30) });
      return {
        text: 'done',
        sessionId: 'sess-req017-1',
        model: 'workbuddy-default',
        usage: totals(200, 120, 30),
        durationMs: 250,
        exitCode: 0,
      };
    });

    const tasks = new TaskManager({ store, quota, cliReady: true, telemetry, now, runCliTask });
    const res = await tasks.runDelegate({ prompt: 'audit', tier: 'workbuddy_cli' });

    expect(runCliTask).toHaveBeenCalledTimes(1);
    expect(res.tokens).toMatchObject({ input: 200, output: 120, cached: 30 });

    const deltas = updateSpy.mock.calls.map(([, delta]) => delta);
    expect(deltas).toHaveLength(3);
    expect(deltas.map((d) => d.inputTokens)).toEqual([100, 50, 50]);
    expect(deltas.map((d) => d.outputTokens)).toEqual([50, 30, 40]);
    expect(deltas.map((d) => d.totalTokens)).toEqual([150, 80, 90]);
    expect(deltas.map((d) => d.cacheHitTokens ?? 0)).toEqual([20, 0, 10]);

    const completed = telemetry.getSnapshot().activeSubagents.find((a) => a.status === 'completed');
    expect(completed).toBeDefined();
    expect(completed!.inputTokens).toBe(200);
    expect(completed!.outputTokens).toBe(120);
    expect(completed!.totalTokens).toBe(320);
    expect(Number.isFinite(completed!.tokensPerSec)).toBe(true);
    expect(completed!.tokensPerSec!).toBeGreaterThanOrEqual(0);
  });

  it('treats a cumulative reset as a fresh attempt with positive deltas', async () => {
    const { store, quota, telemetry, now } = makeHarness();
    const updateSpy = vi.spyOn(telemetry, 'updateActivity');

    const runCliTask = vi.fn(async (opts: CliSubagentTaskOptions): Promise<CliSubagentResult> => {
      opts.onProgress?.({ sessionId: 'sess-req017-2', totals: totals(100, 50, 10) });
      opts.onProgress?.({ sessionId: 'sess-req017-2', totals: totals(30, 10, 0) });
      return {
        text: 'done',
        sessionId: 'sess-req017-2',
        model: 'workbuddy-default',
        usage: totals(30, 10, 0),
        durationMs: 120,
        exitCode: 0,
      };
    });

    const tasks = new TaskManager({ store, quota, cliReady: true, telemetry, now, runCliTask });
    const res = await tasks.runDelegate({ prompt: 'retry', tier: 'workbuddy_cli' });

    expect(res.tokens).toMatchObject({ input: 30, output: 10 });
    const deltas = updateSpy.mock.calls.map(([, delta]) => delta);
    expect(deltas).toHaveLength(2);
    expect(deltas[1]).toMatchObject({ inputTokens: 30, outputTokens: 10 });
    for (const delta of deltas) {
      for (const value of [
        delta.inputTokens,
        delta.outputTokens,
        delta.cacheHitTokens,
        delta.cacheMissTokens,
        delta.totalTokens,
      ]) {
        if (value !== undefined) expect(value).toBeGreaterThan(0);
      }
    }
  });
});
