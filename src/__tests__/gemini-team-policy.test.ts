import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyGeminiTaskProfile,
  mapWorkerTierToGeminiTier,
  resolveGeminiTeamCandidate,
} from '../hub/geminiTeamPolicy';
import { runApiAgentTask } from '../hub/drivers/apiAgent';
import { resolveNativeSubagentToCustomModel } from '../hub/nativeSubagentRouter';
import { createDefaultProvidersConfig, createDefaultTiersConfig } from '../hub/config';
import { HubStateStore } from '../hub/stateStore';
import type { HubState, ProviderConfig } from '../hub/types';

const tempDirs: string[] = [];
function makeState(): HubState {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-req009-'));
  tempDirs.push(dir);
  return new HubStateStore({ dataDir: dir }).getState();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('REQ-009: Google AI Team Gemini multi-model policy', () => {
  it('classifies tasks deterministically and separates native vs api_agent capabilities', () => {
    const lite = classifyGeminiTaskProfile({
      channel: 'api_agent',
      tool: 'offload_fast_task',
      role: 'Codebase Explorer',
      estimatedInputTokens: 5_000,
      preferStructuredJson: true,
    });
    expect(lite.tier).toBe('flash_lite');
    expect(lite.thinkingLevel).toBe('off');
    expect(lite.canApplyThinkingBudget).toBe(true);
    expect(lite.canApplyResponseSchema).toBe(true);
    expect(lite.preferStructuredJson).toBe(true);

    const nativePro = classifyGeminiTaskProfile({
      channel: 'native_subagent',
      typeName: 'Reviewer',
      role: 'Security Auditor',
      preferStructuredJson: true,
    });
    expect(nativePro.tier).toBe('pro');
    expect(nativePro.canApplyThinkingBudget).toBe(false);
    expect(nativePro.canApplyResponseSchema).toBe(false);
    expect(nativePro.canApplyCachedContent).toBe(false);
    expect(nativePro.preferStructuredJson).toBe(false);

    expect(mapWorkerTierToGeminiTier('tier_fast')).toBe('flash_lite');
    expect(mapWorkerTierToGeminiTier('tier_standard')).toBe('flash');
    expect(mapWorkerTierToGeminiTier('tier_reasoning')).toBe('pro');
  });

  it('escalates strictly on logic failures and respects budget caps (never escalates on env/429)', () => {
    const noEscalate429 = classifyGeminiTaskProfile({
      tool: 'offload_fast_task',
      role: 'Summarizer',
      failureCount: 2,
      lastFailureKind: 'rate-limited',
    });
    expect(noEscalate429.tier).toBe('flash_lite');
    expect(noEscalate429.escalatedFrom).toBeUndefined();

    const escalateLogic = classifyGeminiTaskProfile({
      tool: 'delegate_heavy_subagent',
      hasWriteDomain: true,
      failureCount: 1,
      lastFailureKind: 'app-logic',
      remainingBudgetUsd: 1.0,
    });
    expect(escalateLogic.tier).toBe('pro');
    expect(escalateLogic.escalatedFrom).toBe('flash');

    const cappedByBudget = classifyGeminiTaskProfile({
      tool: 'delegate_heavy_subagent',
      hasWriteDomain: true,
      failureCount: 1,
      lastFailureKind: 'app-logic',
      remainingBudgetUsd: 0,
    });
    expect(cappedByBudget.tier).toBe('flash');
    expect(cappedByBudget.reason).toContain('budget_capped');
  });

  it('resolves candidates respecting Solo, session overrides, cooldowns, and Google Native Pool / free-first', () => {
    const state = makeState();
    const providers: ProviderConfig[] = [
      {
        id: 'google-cloudcode',
        label: 'Google Native Pool',
        driver: 'api_agent',
        quota_driver: 'none',
        api_format: 'google',
        base_url: 'https://generativelanguage.googleapis.com/v1beta',
        models: [{ id: 'gemini-2.5-flash', is_free: true }],
      },
      {
        id: 'google_gemini',
        label: 'Google Gemini API',
        driver: 'api_agent',
        quota_driver: 'none',
        api_format: 'google',
        base_url: 'https://generativelanguage.googleapis.com/v1beta',
        models: [{ id: 'gemini-2.5-flash', price_per_1m_in: 0.15, price_per_1m_out: 0.6 }],
      },
    ];

    const picked = resolveGeminiTeamCandidate('flash', { state, providers });
    expect(picked?.providerId).toBe('google-cloudcode');
    expect(picked?.source).toBe('google_native_pool');

    // Cooldown native pool -> falls back to official API
    state.cooldowns['google-cloudcode'] = { until: Date.now() + 60_000, reason: 'rate_limit' };
    const fallback = resolveGeminiTeamCandidate('flash', { state, providers });
    expect(fallback?.providerId).toBe('google_gemini');
    expect(fallback?.source).toBe('google_api');

    // Session-level Solo blocks dispatch
    state.sessionSettings = {
      'sess-solo': {
        architecture: { mode: 'solo', previousNonSoloMode: 'demiurge' },
        updatedAt: Date.now(),
      },
    };
    expect(
      resolveGeminiTeamCandidate('flash', { state, providers, sessionId: 'sess-solo' }),
    ).toBeNull();
  });

  it('routes native `gemini_team` selector to optimal tier while obeying Solo guard', () => {
    const state = makeState();
    const configs = {
      providers: createDefaultProvidersConfig(),
      tiers: createDefaultTiersConfig(),
    };
    const resLite = resolveNativeSubagentToCustomModel({
      state,
      configs,
      customModels: [],
      selector: 'gemini_team',
      role: 'Codebase Explorer',
    });
    expect(resLite.allowed).toBe(true);
    expect(resLite.modelName).toBe('flash_lite');

    const resPro = resolveNativeSubagentToCustomModel({
      state,
      configs,
      customModels: [],
      selector: 'gemini_team',
      typeName: 'Reviewer',
    });
    expect(resPro.allowed).toBe(true);
    expect(resPro.modelName).toBe('pro');

    state.architecture = { mode: 'solo', previousNonSoloMode: 'demiurge' };
    const blocked = resolveNativeSubagentToCustomModel({
      state,
      configs,
      customModels: [],
      selector: 'gemini_team',
      role: 'Codebase Explorer',
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.source).toBe('policy_block');
  });

  it('gracefully falls back on HTTP 400 when Google endpoint rejects responseSchema/cachedContent', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fakeFetch = (async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}'));
      bodies.push(parsed);
      if (bodies.length === 1) {
        return new Response('Unknown name "responseSchema" in generationConfig', { status: 400 });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const result = await runApiAgentTask({
      provider: {
        id: 'google_gemini',
        label: 'Google Gemini',
        driver: 'api_agent',
        quota_driver: 'none',
        api_format: 'google',
        base_url: 'https://generativelanguage.googleapis.com/v1beta',
        models: [{ id: 'gemini-2.5-flash' }],
      },
      model: { id: 'gemini-2.5-flash' },
      apiKey: 'dummy-test-key',
      prompt: 'Return ok json',
      responseJsonSchema: { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } } },
      cachedContentName: 'cachedContents/demo-1',
      fetch: fakeFetch,
    });

    expect(result.text).toBe('{"ok":true}');
    expect(bodies).toHaveLength(2);
    expect((bodies[0].generationConfig as Record<string, unknown>).responseSchema).toBeDefined();
    expect(bodies[0].cachedContent).toBe('cachedContents/demo-1');
    expect((bodies[1].generationConfig as Record<string, unknown>).responseSchema).toBeUndefined();
    expect(bodies[1].cachedContent).toBeUndefined();
  });
});
