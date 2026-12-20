import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SubagentTelemetry } from '../hub/telemetry';
import type { HubPublicSnapshot, SubagentActivity, VisibleProviderSummary } from '../hud/types';
import type { ProviderCardDeps } from '../hud/providerCards';
import { renderDeepseekCard } from '../hud/providerCards';
import { renderCapsule, selectCapsuleProvider } from '../hud/capsuleView';
import {
  configureDeepseekMonitor,
  getDeepseekStats,
  noteOrchestrator,
} from '../proxy/deepseekMonitor';

/* ------------------------------------------------------------------ */
/* Shared helpers                                                     */
/* ------------------------------------------------------------------ */

function makeProvider(overrides: Partial<VisibleProviderSummary> = {}): VisibleProviderSummary {
  return {
    id: 'deepseek',
    label: 'DeepSeek',
    driver: 'api_agent',
    quota_driver: 'balance_api',
    configured: true,
    models: [],
    thinkingKinds: 'field',
    hasApiKey: true,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<HubPublicSnapshot> = {}): HubPublicSnapshot {
  return {
    version: 1,
    cliReady: true,
    tiers: {},
    providers: [
      makeProvider({ id: 'deepseek', label: 'DeepSeek', category: 'official' }),
      makeProvider({ id: 'zhipu', label: 'Zhipu', category: 'official' }),
    ],
    state: {
      version: 1,
      updatedAt: new Date(0).toISOString(),
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
      workbuddy: {
        enabled: false,
        selectedModel: 'workbuddy-default',
        allowAutoModelSwitch: true,
        autoSwitchScope: 'per_task',
        allowedAutoModels: [],
        maxTurns: 15,
        creditFuseLimit: 0,
        officialCredits: null,
        activeTaskSpentCredits: 0,
        expiringSoon: [],
        quotaSource: 'unconfigured',
        lastSyncAt: null,
      },
      providerSettings: {},
      cooldowns: {},
      quotas: {},
      tasks: [],
      ui: { pinnedSlots: ['deepseek'] },
    },
    activeSubagents: [],
    errorAgentCount: 0,
    ...overrides,
  };
}

function makeActivity(overrides: Partial<SubagentActivity> = {}): SubagentActivity {
  return {
    id: 'a1',
    source: 'native_subagent',
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
    status: 'running',
    startedAt: 0,
    lastActivityAt: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    totalTokens: 0,
    retryCount: 0,
    ...overrides,
  };
}

function makeDeps(overrides: Partial<ProviderCardDeps> = {}): ProviderCardDeps {
  return {
    stats: null,
    snapshot: makeSnapshot(),
    subagentConfig: null,
    now: 0,
    selectedProviderId: 'deepseek',
    ...overrides,
  };
}

function deepseekStats(isDeepseek: boolean): any {
  const totals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    requests: 0,
  };
  return {
    success: true,
    configured: true,
    balance: null,
    lastRequest: null,
    session: totals,
    today: totals,
    recent: [],
    sessionEffort: 'medium',
    orchestrator: { model: 'DeepSeek-V4-Pro', isDeepseek },
    orchestratorEffort: 'medium',
    subagentEffort: 'high',
    subagentModel: 'deepseek-chat',
  };
}

/* ------------------------------------------------------------------ */
/* 1. renderDeepseekCard — orchestrator effort control                 */
/* ------------------------------------------------------------------ */

describe('req017 renderDeepseekCard orchestrator effort', () => {
  it('shows the Main Agent Effort control before Subagent Effort when the main agent is DeepSeek', () => {
    const html = renderDeepseekCard(makeDeps({ stats: deepseekStats(true) }));

    expect(html).toContain('data-agy-ds-control="orchestrator-effort"');
    expect(html).toContain('Main Agent Effort');

    const orchestratorIdx = html.indexOf('data-agy-ds-control="orchestrator-effort"');
    const subagentIdx = html.indexOf('data-agy-ds-control="subagent-effort"');
    expect(orchestratorIdx).toBeGreaterThan(-1);
    expect(subagentIdx).toBeGreaterThan(-1);
    expect(orchestratorIdx).toBeLessThan(subagentIdx);
  });

  it('hides the orchestrator control but keeps Subagent Effort for a non-DeepSeek main agent', () => {
    const html = renderDeepseekCard(makeDeps({ stats: deepseekStats(false) }));

    expect(html).not.toContain('data-agy-ds-control="orchestrator-effort"');
    expect(html).not.toContain('Main Agent Effort');
    expect(html).toContain('data-agy-ds-control="subagent-effort"');
  });
});

/* ------------------------------------------------------------------ */
/* 2. DeepSeek monitor — orchestrator persistence                      */
/* ------------------------------------------------------------------ */

describe('req017 deepseekMonitor orchestrator persistence', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'req017-ds-monitor-'));
    configureDeepseekMonitor({ dataDirectory: dataDir });
  });

  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('persists noteOrchestrator and restores it after re-initialization', () => {
    noteOrchestrator('DeepSeek-V4-Pro', true);
    expect(getDeepseekStats().orchestrator).toEqual({ model: 'DeepSeek-V4-Pro', isDeepseek: true });

    // Re-init from the same directory simulates a fresh instance loading the file.
    configureDeepseekMonitor({ dataDirectory: dataDir });
    expect(getDeepseekStats().orchestrator).toEqual({ model: 'DeepSeek-V4-Pro', isDeepseek: true });
  });

  it('defaults a legacy persisted file without orchestrator to a safe empty state', () => {
    const totals = {
      inputTokens: 0,
      outputTokens: 0,
      cacheHitTokens: 0,
      cacheMissTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      requests: 0,
    };
    fs.writeFileSync(
      path.join(dataDir, 'deepseek-usage-stats.json'),
      JSON.stringify({
        version: 1,
        day: '2000-01-01',
        today: totals,
        session: totals,
        recent: [],
      }),
    );

    configureDeepseekMonitor({ dataDirectory: dataDir });
    expect(getDeepseekStats().orchestrator).toEqual({ model: null, isDeepseek: false });
  });
});

/* ------------------------------------------------------------------ */
/* 3. SubagentTelemetry — output-only live speed                       */
/* ------------------------------------------------------------------ */

describe('req017 SubagentTelemetry live speed', () => {
  const OUTPUT_RATE = 1000 / 30; // 1000 output tokens over 30s ≈ 33.3 tok/s

  it('computes ~33.3 tok/s from output tokens only, never input + output', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });

    t = 30000;
    telemetry.updateActivity('a1', { inputTokens: 100000, outputTokens: 1000 });

    const snap = telemetry.getSnapshot();
    expect(snap.tokensPerSec).toBeCloseTo(OUTPUT_RATE, 1);
    expect(snap.tokensPerSec).not.toBeCloseTo(101000 / 30, 1);
    // Provider stats are output-only too.
    expect(snap.providerStats?.deepseek?.tokensPerSec).toBeCloseTo(OUTPUT_RATE, 1);
  });

  it('reports 0 tok/s after endActivity', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });

    t = 30000;
    telemetry.updateActivity('a1', { outputTokens: 1000 });
    expect(telemetry.getSnapshot().tokensPerSec).toBeCloseTo(OUTPUT_RATE, 1);

    telemetry.endActivity('a1', { status: 'completed' });
    expect(telemetry.getSnapshot().tokensPerSec).toBe(0);
  });

  it('does not count a still-running activity whose output is stale by 60s', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });

    t = 30000;
    telemetry.updateActivity('a1', { outputTokens: 1000 });
    expect(telemetry.getSnapshot().tokensPerSec).toBeCloseTo(OUTPUT_RATE, 1);

    t = 90000; // +60s with no new output
    const snap = telemetry.getSnapshot();
    expect(snap.tokensPerSec).toBe(0);
    expect(snap.activeSubagents.find((a) => a.id === 'a1')?.status).toBe('running');
  });

  it('keeps a recovered activity in activeSubagents but excludes it from live speed', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });

    t = 30000;
    telemetry.updateActivity('a1', { outputTokens: 1000 });
    expect(telemetry.getSnapshot().tokensPerSec).toBeGreaterThan(0);

    const result = telemetry.recoverActivity('a1');
    expect(result.status).toBe('recovered');

    const snap = telemetry.getSnapshot();
    expect(snap.tokensPerSec).toBe(0);
    const recovered = snap.activeSubagents.find((a) => a.id === 'a1');
    expect(recovered).toBeDefined();
    expect(recovered?.status).toBe('recovered');
    expect(recovered?.anomaly).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ */
/* 4. Capsule — per-provider rate isolation                            */
/* ------------------------------------------------------------------ */

describe('req017 capsule provider rate isolation', () => {
  const NOW = 1_000_000;

  it('renders only the selected deepseek rate (100 tok/s), not the summed 1000 tok/s or zhipu 900 tok/s', () => {
    const snap = makeSnapshot({
      // Boost the deepseek selection score above zhipu's live 900. Selection
      // uses providerStats while the rendered rate must use the live activity.
      providerStats: {
        deepseek: { runTokens: 100, todayTokens: 100, tokensPerSec: 1000, activeCount: 1 },
      },
      activeSubagents: [
        makeActivity({ id: 'ds', providerId: 'deepseek', status: 'running', tokensPerSec: 100, lastActivityAt: NOW }),
        makeActivity({ id: 'zp', providerId: 'zhipu', status: 'running', tokensPerSec: 900, lastActivityAt: NOW }),
      ],
    });

    expect(selectCapsuleProvider(snap, NOW)).toBe('deepseek');
    const html = renderCapsule({ stats: null, snapshot: snap, flash: null, now: NOW });
    expect(html).toContain('100 tok/s');
    expect(html).not.toContain('1000 tok/s');
    expect(html).not.toContain('900 tok/s');
  });

  it('renders 900 tok/s when the other provider is selected instead', () => {
    const snap = makeSnapshot({
      activeSubagents: [
        makeActivity({ id: 'ds', providerId: 'deepseek', status: 'running', tokensPerSec: 100, lastActivityAt: NOW }),
        makeActivity({ id: 'zp', providerId: 'zhipu', status: 'running', tokensPerSec: 900, lastActivityAt: NOW }),
      ],
    });

    expect(selectCapsuleProvider(snap, NOW)).toBe('zhipu');
    const html = renderCapsule({ stats: null, snapshot: snap, flash: null, now: NOW });
    expect(html).toContain('900 tok/s');
    expect(html).not.toContain('100 tok/s');
  });

  it('falls back to the snapshot-level token speed (420 tok/s) when there are no activities', () => {
    const snap = makeSnapshot({ tokensPerSec: 420, activeSubagents: [] });
    const html = renderCapsule({ stats: null, snapshot: snap, flash: null, now: NOW });
    expect(html).toContain('420 tok/s');
  });

  it('uses the auto layout (rateHtml + Day) when capsuleMetric is unset', () => {
    const snap = makeSnapshot({
      activeSubagents: [
        makeActivity({ id: 'ds', providerId: 'deepseek', status: 'running', tokensPerSec: 100, lastActivityAt: NOW }),
      ],
    });
    const html = renderCapsule({ stats: null, snapshot: snap, flash: null, now: NOW });
    expect(html).toContain('agy-hub-rate');
    expect(html).toContain('Day');
    expect(html).not.toContain('data-agy-hub-metric=');
  });
});
