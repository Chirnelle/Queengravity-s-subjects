/**
 * Track 4C (Agent 3) — free-model sync & smart whitelist curator.
 *
 * Verifies non-text filtering, free-only pool enforcement, context/latency/
 * reachability gates, read-only demotion and deterministic quality ranking.
 */
import { describe, expect, it } from 'vitest';
import {
  CURATOR_WEIGHTS,
  DEFAULT_MAX_RECOMMENDED,
  DEFAULT_MIN_CONTEXT_WINDOW,
  EXCLUSION_REASON,
  curateSubagentModels,
  isFreePoolProvider,
  scoreCuratedModel,
} from '../hub/discovery/freeModelCurator';

describe('curateSubagentModels — defaults', () => {
  it('exposes the documented default bounds', () => {
    expect(DEFAULT_MIN_CONTEXT_WINDOW).toBe(16384);
    expect(DEFAULT_MAX_RECOMMENDED).toBe(8);
    expect(CURATOR_WEIGHTS.codeFamily).toBeGreaterThan(CURATOR_WEIGHTS.reasoningFamily);
  });
});

describe('curateSubagentModels — non-text / non-tool filtering', () => {
  it('drops TTS / image / embedding / whisper / guard / moderation / audio / video / robotics', () => {
    const { recommended, excluded } = curateSubagentModels({
      providerId: 'openai',
      models: [
        { id: 'gpt-4o-mini', context_window: 128000 },
        { id: 'gemini-2.5-flash-preview-tts', context_window: 1_000_000 },
        { id: 'gemini-3-pro-image-preview', context_window: 1_000_000 },
        { id: 'text-embedding-3-small', context_window: 8192 },
        { id: 'whisper-large-v3' },
        { id: 'llama-guard-3-8b' },
        { id: 'omni-moderation-latest' },
        { id: 'some-audio-model' },
        { id: 'some-video-model' },
        { id: 'robot-robotics-v1' },
      ],
    });

    expect(recommended.map((entry) => entry.id)).toEqual(['gpt-4o-mini']);
    expect(excluded).toHaveLength(9);
    expect(excluded.every((entry) => entry.reason === EXCLUSION_REASON.nonText)).toBe(true);
    expect(excluded.map((entry) => entry.id)).toContain('whisper-large-v3');
  });
});

describe('curateSubagentModels — free-only enforcement', () => {
  it('keeps only proven-free models in a free pool (is_free / :free / zero price)', () => {
    const { recommended, excluded } = curateSubagentModels({
      providerId: 'openrouter_free',
      models: [
        { id: 'meta-llama/llama-3.3-70b-instruct:free', context_window: 131072 },
        { id: 'qwen/qwen2.5-coder-32b-instruct:free', context_window: 131072 },
        { id: 'deepseek/deepseek-chat-v3', context_window: 64000, price_per_1m_in: 0, price_per_1m_out: 0 },
        {
          id: 'anthropic/claude-4-sonnet',
          context_window: 200000,
          price_per_1m_in: 3,
          price_per_1m_out: 15,
          is_free: true,
        },
        { id: 'openai/gpt-4o', context_window: 128000 },
      ],
    });

    expect(recommended.map((entry) => entry.id)).toEqual([
      'qwen/qwen2.5-coder-32b-instruct:free',
      'meta-llama/llama-3.3-70b-instruct:free',
      'deepseek/deepseek-chat-v3',
    ]);
    expect(excluded.map((entry) => entry.id).sort()).toEqual([
      'anthropic/claude-4-sonnet',
      'openai/gpt-4o',
    ]);
    expect(excluded.every((entry) => entry.reason === EXCLUSION_REASON.notFree)).toBe(true);
  });

  it('auto-detects free pools but leaves normal providers untouched unless freeOnly is set', () => {
    const paid = { id: 'gpt-4o', context_window: 128000 };

    // Normal provider, no freeOnly → paid model survives.
    expect(curateSubagentModels({ providerId: 'openai', models: [paid] }).recommended).toHaveLength(1);

    // freeOnly: true forces the free gate on a normal provider.
    expect(curateSubagentModels({ providerId: 'openai', models: [paid], freeOnly: true }).excluded).toEqual([
      { id: 'gpt-4o', reason: EXCLUSION_REASON.notFree },
    ]);

    // `*_free` providers are treated as free pools automatically.
    expect(curateSubagentModels({ providerId: 'groq_free', models: [paid] }).excluded).toEqual([
      { id: 'gpt-4o', reason: EXCLUSION_REASON.notFree },
    ]);
  });

  it('classifies free-pool provider ids', () => {
    expect(isFreePoolProvider('openrouter_free')).toBe(true);
    expect(isFreePoolProvider('groq-free')).toBe(true);
    expect(isFreePoolProvider('free')).toBe(true);
    expect(isFreePoolProvider('openai')).toBe(false);
    expect(isFreePoolProvider('')).toBe(false);
  });
});

describe('curateSubagentModels — context window & reachability gates', () => {
  it('drops known windows below the minimum but keeps unknown windows (down-weighted)', () => {
    const { recommended, excluded } = curateSubagentModels({
      providerId: 'custom',
      models: [
        { id: 'small-ctx-model', context_window: 8192 },
        { id: 'ok-ctx-model', context_window: 16384 },
        { id: 'unknown-ctx-model' },
      ],
    });

    expect(excluded).toEqual([{ id: 'small-ctx-model', reason: EXCLUSION_REASON.contextTooSmall }]);
    expect(recommended.map((entry) => entry.id)).toEqual(['ok-ctx-model', 'unknown-ctx-model']);

    const unknown = recommended[1];
    expect(unknown.contextWindow).toBeNull();
    expect(unknown.reasons).toContain('unknown_context');
    expect(unknown.score).toBeLessThan(recommended[0].score);
  });

  it('accepts a custom minimum context window', () => {
    const { recommended } = curateSubagentModels({
      providerId: 'custom',
      models: [{ id: 'x-model', context_window: 8192 }],
      minContextWindow: 4096,
    });
    expect(recommended).toHaveLength(1);
  });

  it('drops models whose probe explicitly reported reachable === false', () => {
    const { recommended, excluded } = curateSubagentModels({
      providerId: 'groq_free',
      models: [
        { id: 'model-a:free', context_window: 131072 },
        { id: 'model-b:free', context_window: 131072 },
      ],
      probeResults: [
        { modelId: 'model-a:free', reachable: false },
        { modelId: 'model-b:free', reachable: true, latencyMs: 300 },
      ],
    });

    expect(excluded).toEqual([{ id: 'model-a:free', reason: EXCLUSION_REASON.unreachable }]);
    expect(recommended.map((entry) => entry.id)).toEqual(['model-b:free']);
    expect(recommended[0].latencyMs).toBe(300);
    expect(recommended[0].reasons).toContain('latency_fast');
  });
});

describe('curateSubagentModels — read-only demotion', () => {
  it('moves supportsTools === false models to readOnlyCandidates (model + probe sources)', () => {
    const { recommended, readOnlyCandidates } = curateSubagentModels({
      providerId: 'openai',
      models: [
        { id: 'tool-model', context_window: 128000, supportsTools: true },
        { id: 'no-tool-model', context_window: 128000, supportsTools: false },
        { id: 'probe-no-tool', context_window: 128000 },
      ],
      probeResults: [{ modelId: 'probe-no-tool', reachable: true, supportsTools: false }],
    });

    expect(recommended.map((entry) => entry.id)).toEqual(['tool-model']);
    expect(readOnlyCandidates.map((entry) => entry.id).sort()).toEqual(['no-tool-model', 'probe-no-tool']);
    expect(readOnlyCandidates.every((entry) => entry.readOnlyOnly && entry.supportsTools === false)).toBe(true);
  });

  it('lets a positive probe tool flag win over an absent model flag', () => {
    const { recommended } = curateSubagentModels({
      providerId: 'openai',
      models: [{ id: 'probe-tool-model', context_window: 128000 }],
      probeResults: [{ modelId: 'probe-tool-model', reachable: true, supportsTools: true }],
    });
    expect(recommended.map((entry) => entry.id)).toEqual(['probe-tool-model']);
    expect(recommended[0].readOnlyOnly).toBe(false);
  });
});

describe('curateSubagentModels — quality ranking', () => {
  it('ranks code/reasoning families above a plain chat model', () => {
    const { recommended } = curateSubagentModels({
      providerId: 'openrouter_free',
      models: [
        { id: 'meta-llama/llama-3.3-70b-instruct:free', context_window: 131072 },
        { id: 'deepseek/deepseek-r1:free', context_window: 131072 },
        { id: 'qwen/qwen2.5-coder-32b-instruct:free', context_window: 131072 },
      ],
      probeResults: [
        { modelId: 'meta-llama/llama-3.3-70b-instruct:free', reachable: true, latencyMs: 400 },
        { modelId: 'deepseek/deepseek-r1:free', reachable: true, latencyMs: 400 },
        { modelId: 'qwen/qwen2.5-coder-32b-instruct:free', reachable: true, latencyMs: 400 },
      ],
    });

    const ids = recommended.map((entry) => entry.id);
    expect(ids[0]).toBe('qwen/qwen2.5-coder-32b-instruct:free');
    expect(ids.indexOf('deepseek/deepseek-r1:free')).toBeLessThan(
      ids.indexOf('meta-llama/llama-3.3-70b-instruct:free'),
    );
    expect(recommended[0].reasons).toContain('code_family');
  });

  it('prefers lower probe latency between otherwise identical models', () => {
    const { recommended } = curateSubagentModels({
      providerId: 'groq_free',
      models: [
        { id: 'slow-model:free', context_window: 131072 },
        { id: 'fast-model:free', context_window: 131072 },
      ],
      probeResults: [
        { modelId: 'slow-model:free', reachable: true, latencyMs: 9000 },
        { modelId: 'fast-model:free', reachable: true, latencyMs: 250 },
      ],
    });
    expect(recommended[0].id).toBe('fast-model:free');
    expect(recommended[0].score).toBeGreaterThan(recommended[1].score);
  });

  it('scores family + context + latency deterministically', () => {
    const scored = scoreCuratedModel({
      id: 'qwen/qwen2.5-coder-32b:free',
      isFree: true,
      contextWindow: 131072,
      latencyMs: 250,
    });
    expect(scored.reasons).toEqual(['code_family', 'context_128k', 'latency_fast', 'free']);
    expect(scored.score).toBe(CURATOR_WEIGHTS.codeFamily + 20 + 15 + CURATOR_WEIGHTS.freeBonus);
  });
});

describe('curateSubagentModels — caps, determinism, robustness', () => {
  const manyModels = Array.from({ length: 12 }, (_, i) => ({
    id: `model-${i}:free`,
    context_window: 131072,
  }));

  it('caps recommended at 8 by default and honours maxRecommended', () => {
    expect(curateSubagentModels({ providerId: 'openrouter_free', models: manyModels }).recommended).toHaveLength(8);
    expect(
      curateSubagentModels({ providerId: 'openrouter_free', models: manyModels, maxRecommended: 3 }).recommended,
    ).toHaveLength(3);
  });

  it('is deterministic and de-duplicates repeated ids', () => {
    const input = {
      providerId: 'openrouter_free',
      models: [
        { id: 'alpha:free', context_window: 131072 },
        { id: 'alpha:free', context_window: 131072 },
        { id: 'beta:free' },
      ],
    };
    const first = curateSubagentModels(input);
    const second = curateSubagentModels(input);
    expect(first).toEqual(second);
    expect(first.recommended.filter((entry) => entry.id === 'alpha:free')).toHaveLength(1);
  });

  it('never throws on malformed input', () => {
    expect(curateSubagentModels({ providerId: '' }).recommended).toEqual([]);
    expect(curateSubagentModels({ providerId: 'x' })).toEqual({
      recommended: [],
      readOnlyCandidates: [],
      excluded: [],
    });
    expect(
      curateSubagentModels({ providerId: 'x', models: [{ id: '   ' }, { id: 'valid-model', context_window: 65536 }] })
        .excluded,
    ).toEqual([{ id: '', reason: EXCLUSION_REASON.invalidId }]);
  });
});
