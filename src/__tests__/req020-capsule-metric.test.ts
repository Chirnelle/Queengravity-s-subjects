import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HubStateStore } from '../hub/stateStore';
import { renderOverviewPanel } from '../hud/overviewPanel';
import { renderCapsule } from '../hud/capsuleView';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeStore(dataDir: string): HubStateStore {
  return new HubStateStore({ dataDir, watch: false, cliReady: false, env: {} as NodeJS.ProcessEnv });
}

describe('REQ-020 capsule metric setting', () => {
  it('persists capsuleMetric and normalizes invalid values to auto', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-req020-'));
    tempDirs.push(dataDir);
    const store = makeStore(dataDir);
    store.setCapsuleMetric('today_tokens');
    expect(store.getState().ui.capsuleMetric).toBe('today_tokens');
    const reloaded = makeStore(dataDir);
    expect(reloaded.getState().ui.capsuleMetric).toBe('today_tokens');
    store.setCapsuleMetric('bogus');
    expect(store.getState().ui.capsuleMetric).toBe('auto');
  });

  it('renders the Capsule Display metric selector in overview', () => {
    const snap: any = { version: 1, cliReady: true, tiers: {}, providers: [], state: { version: 1, updatedAt: new Date(0).toISOString(), routing: { allowAgentPickEngine: true, lockedTarget: 'auto' }, deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null }, workbuddy: {}, providerSettings: {}, cooldowns: {}, quotas: {}, tasks: [], ui: { pinnedSlots: [], capsuleMetric: 'today_cost' } }, activeSubagents: [], errorAgentCount: 0 };
    const html = renderOverviewPanel({ stats: null, snapshot: snap, subagentConfig: null, now: 1_000_000, selectedProviderId: 'overview' });
    expect(html).toContain('data-agy-hub-control="capsule-metric"');
    expect(html).toContain('<option value="today_cost" selected>');
  });

  function snap(metric: string, extra: Record<string, any> = {}): any {
    return { version: 1, cliReady: true, tiers: {}, providers: [{ id: 'deepseek', label: 'DeepSeek', driver: 'api_agent', quota_driver: 'balance_api', configured: true, models: [], thinkingKinds: 'field', hasApiKey: true }], state: { version: 1, updatedAt: new Date(0).toISOString(), routing: { allowAgentPickEngine: true, lockedTarget: 'auto' }, deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null }, workbuddy: {}, providerSettings: {}, cooldowns: {}, quotas: {}, tasks: [], ui: { pinnedSlots: ['deepseek'], capsuleMetric: metric } }, activeSubagents: [], errorAgentCount: 0, ...extra };
  }

  it('renders rate and quota capsule metrics with data-agy-hub-metric', () => {
    const NOW = 1_000_000;
    const act = { id: 'a1', source: 'native_subagent', providerId: 'deepseek', modelId: 'deepseek-chat', status: 'running', startedAt: 0, lastActivityAt: NOW, lastOutputAt: NOW, inputTokens: 10, outputTokens: 5, cacheHitTokens: 0, cacheMissTokens: 0, totalTokens: 15, retryCount: 0, tokensPerSec: 123 };
    const rateHtml = renderCapsule({ stats: null, snapshot: snap('rate', { activeSubagents: [act] }), flash: null, now: NOW });
    expect(rateHtml).toContain('data-agy-hub-metric="rate"');
    expect(rateHtml).toContain('123 tok/s');
    const quotaSnap = snap('quota');
    quotaSnap.state.quotas.deepseek = { providerId: 'deepseek', driver: 'balance_api', status: 'ok', source: 'balance_api', balance: 42.5, currency: 'CNY' };
    const quotaHtml = renderCapsule({ stats: null, snapshot: quotaSnap, flash: null, now: NOW });
    expect(quotaHtml).toContain('data-agy-hub-metric="quota"');
    expect(quotaHtml).toContain('¥42.50');

  });

  it('renders today tokens/cost, checkin and auto metrics', () => {
    const NOW = 1_000_000;
    const tokensHtml = renderCapsule({ stats: null, snapshot: snap('today_tokens', { windowStats: { byProvider: { deepseek: { today: { tokens: 777 } } } } }), flash: null, now: NOW });
    expect(tokensHtml).toContain('data-agy-hub-metric="today_tokens"');
    expect(tokensHtml).toContain('Day 777');
    const costHtml = renderCapsule({ stats: null, snapshot: snap('today_cost', { windowStats: { byProvider: { deepseek: { today: { tokens: 777, spendLabel: '¥1.23' } } } } }), flash: null, now: NOW });
    expect(costHtml).toContain('data-agy-hub-metric="today_cost"');
    expect(costHtml).toContain('Cost ¥1.23');
    const checkinHtml = renderCapsule({ stats: null, snapshot: snap('checkin', { providerCheckins: { deepseek: { providerId: 'deepseek', loggedIn: true, quota: { remaining: 50, total: 100 } } } }), flash: null, now: NOW });
    expect(checkinHtml).toContain('data-agy-hub-metric="checkin"');
    expect(checkinHtml).toContain('Check-in 50/100');
    const autoHtml = renderCapsule({ stats: null, snapshot: snap('auto'), flash: null, now: NOW });
    expect(autoHtml).not.toContain('data-agy-hub-metric');
    expect(autoHtml).toContain('agy-hub-rate');
    expect(autoHtml).toContain('Day');
  });
});
