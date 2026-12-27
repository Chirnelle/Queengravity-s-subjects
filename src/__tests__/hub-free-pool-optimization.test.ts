import { describe, it, expect } from 'vitest';
import { isUnsupportedSubagentModel, rankCandidates, type EligibleNode } from '../hub/routingPlan';
import type { HubState } from '../hub/types';

describe('Direction 1 — Free Subagent Pool Optimization', () => {
  it('filters paid models out of openrouter_free and non-tool-calling models out of Google providers', () => {
    expect(
      isUnsupportedSubagentModel('openrouter_free', {
        id: 'anthropic/claude-opus-5.6',
        is_free: true,
      }),
    ).toBe('paid_model_in_free_provider');

    expect(
      isUnsupportedSubagentModel('openrouter_free', {
        id: 'meta-llama/llama-3.3-70b-instruct:free',
        is_free: true,
      }),
    ).toBeNull();

    expect(
      isUnsupportedSubagentModel('google_gemini', {
        id: 'gemini-2.5-flash-preview-tts',
      }),
    ).toBe('non_tool_calling_model');

    expect(
      isUnsupportedSubagentModel('google_ai_studio', {
        id: 'gemini-3-pro-image-preview',
      }),
    ).toBe('non_tool_calling_model');

    expect(
      isUnsupportedSubagentModel('google_gemini', {
        id: 'antigravity-preview-05-2026',
      }),
    ).toBe('non_tool_calling_model');

    expect(
      isUnsupportedSubagentModel('google_gemini', {
        id: 'gemini-2.5-pro',
      }),
    ).toBeNull();
  });

  it('keeps free bucket ahead of paid CLI even when requiresLocalFiles is true under free_first', () => {
    const freeApiNode = {
      nodeKey: 'groq_free:llama-3.3-70b-versatile',
      provider: { id: 'groq_free', driver: 'api_agent' },
      model: { id: 'llama-3.3-70b-versatile', context_window: 128000, is_free: true },
      canonicalProviderId: 'groq_free',
      bucket: 0,
      costFamily: 'free',
      nativeCost: 0,
      chainIndex: 1,
    } as unknown as EligibleNode;

    const paidCliNode = {
      nodeKey: 'workbuddy-cn:Hy4',
      provider: { id: 'workbuddy-cn', driver: 'cli_subagent' },
      model: { id: 'Hy4', context_window: 200000 },
      canonicalProviderId: 'workbuddy-cn',
      bucket: 2,
      costFamily: 'credit',
      nativeCost: 1,
      chainIndex: 0,
    } as unknown as EligibleNode;

    const state = {
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      providerPriority: { enabled: true, order: ['workbuddy-cn'] },
    } as unknown as HubState;

    const ranked = rankCandidates([paidCliNode, freeApiNode], 'free_first', state, {
      requiresLocalFiles: true,
    });
    expect(ranked[0].nodeKey).toBe('groq_free:llama-3.3-70b-versatile');
  });
});
