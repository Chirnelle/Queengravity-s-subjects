/**
 * Track C (Agent 2B) — rolling multi-turn prompt-cache breakpoints and the
 * prompt-cache savings ledger.
 *
 * Covers injectPromptCacheControl() modes/deterministic routing, the rolling
 * history breakpoint (placement, stale cleanup, maxBreakpoints cap,
 * idempotency) and PromptCacheSavingsTracker / sharedPromptCacheTracker.
 */
import { describe, expect, it } from 'vitest';
import { injectPromptCacheControl } from '../hub/drivers/apiCompat';
import { PromptCacheSavingsTracker, sharedPromptCacheTracker } from '../hub/quota/cacheMetrics';

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Every cache_control breakpoint currently present in a payload. */
function breakpoints(payload: Record<string, any>): Array<{ where: string; type?: string }> {
  const found: Array<{ where: string; type?: string }> = [];
  if (Array.isArray(payload.system)) {
    payload.system.forEach((block: any, index: number) => {
      if (isRecord(block) && block.cache_control) {
        found.push({ where: 'system[' + index + ']', type: block.cache_control.type });
      }
    });
  }
  if (Array.isArray(payload.tools)) {
    payload.tools.forEach((tool: any, index: number) => {
      if (isRecord(tool) && tool.cache_control) {
        found.push({ where: 'tools[' + index + ']', type: tool.cache_control.type });
      }
    });
  }
  if (Array.isArray(payload.messages)) {
    payload.messages.forEach((message: any, index: number) => {
      if (!isRecord(message)) return;
      if (message.cache_control) found.push({ where: 'messages[' + index + ']' });
      if (Array.isArray(message.content)) {
        message.content.forEach((block: any, blockIndex: number) => {
          if (isRecord(block) && block.cache_control) {
            found.push({
              where: 'messages[' + index + '].content[' + blockIndex + ']',
              type: block.cache_control.type,
            });
          }
        });
      }
    });
  }
  return found;
}

function anthropicToolLoop(): Record<string, any> {
  return {
    model: 'claude-x',
    system: 'You are a careful engineer.',
    tools: [
      { name: 'read_file', input_schema: { type: 'object' } },
      { name: 'write_file', input_schema: { type: 'object' } },
    ],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'inspect the repo' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'read_file', input: {} }] },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'src/hub/index.ts body' }],
      },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_2', name: 'read_file', input: {} }] },
    ],
  };
}

function openAiToolLoop(): Record<string, any> {
  return {
    model: 'deepseek-chat',
    messages: [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'inspect the repo' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'src/hub/index.ts body' },
      { role: 'user', content: 'continue' },
    ],
  };
}

describe('injectPromptCacheControl — mode + deterministic routing', () => {
  const payload = () => anthropicToolLoop();

  it('never injects when mode is never or enabled is false', () => {
    const first = payload();
    expect(injectPromptCacheControl(first, 'anthropic', 'workbuddy', { mode: 'never' })).toBe(first);
    expect(injectPromptCacheControl(first, 'anthropic', 'workbuddy', { enabled: false })).toBe(first);
    expect(breakpoints(first)).toEqual([]);
  });

  it('auto mode skips non-deterministic routes (cross-provider cache writes are wasted)', () => {
    const first = payload();
    expect(injectPromptCacheControl(first, 'anthropic', 'workbuddy', { mode: 'auto', deterministicRoute: false })).toBe(
      first,
    );
    expect(breakpoints(first)).toEqual([]);
  });

  it('auto mode (default) injects on deterministic routes', () => {
    const out = injectPromptCacheControl(payload(), 'anthropic', 'workbuddy');
    expect(breakpoints(out).length).toBeGreaterThan(0);
    const explicit = injectPromptCacheControl(payload(), 'anthropic', 'workbuddy', { deterministicRoute: true });
    expect(breakpoints(explicit).length).toBe(breakpoints(out).length);
  });

  it('always mode injects even when the route is not pinned', () => {
    const out = injectPromptCacheControl(payload(), 'anthropic', 'workbuddy', {
      mode: 'always',
      deterministicRoute: false,
    });
    expect(breakpoints(out).length).toBeGreaterThan(0);
  });
});

describe('injectPromptCacheControl — rolling history breakpoint (Anthropic)', () => {
  it('marks system, last tool and the second-to-last non-system message', () => {
    const out = injectPromptCacheControl(anthropicToolLoop(), 'anthropic', 'workbuddy');
    const marks = breakpoints(out);
    expect(marks).toEqual([
      { where: 'system[0]', type: 'ephemeral' },
      { where: 'tools[1]', type: 'ephemeral' },
      { where: 'messages[2].content[0]', type: 'ephemeral' },
    ]);
    // The rolling breakpoint sits on the previous turn's tool result.
    const messages = out.messages as Array<Record<string, any>>;
    expect(messages[2].content[0].type).toBe('tool_result');
    expect(messages[2].content[0].cache_control).toEqual({ type: 'ephemeral' });
    // Newest turn stays untouched so the prefix keeps growing.
    expect(breakpoints({ messages: [messages[3]] })).toEqual([]);
    // Input is never mutated.
    expect((anthropicToolLoop().messages[2] as Record<string, any>).content[0].cache_control).toBeUndefined();
  });

  it('clears stale breakpoints from older history messages', () => {
    const payload = anthropicToolLoop();
    (payload.messages[0] as Record<string, any>).content[0].cache_control = { type: 'ephemeral' };
    (payload.messages[1] as Record<string, any>).content[0].cache_control = { type: 'ephemeral' };
    (payload.messages[0] as Record<string, any>).cache_control = { type: 'ephemeral' };

    const out = injectPromptCacheControl(payload, 'anthropic', 'workbuddy');
    const messages = out.messages as Array<Record<string, any>>;
    expect(messages[0].cache_control).toBeUndefined();
    expect(messages[0].content[0].cache_control).toBeUndefined();
    expect(messages[1].content[0].cache_control).toBeUndefined();
    expect(messages[2].content[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(breakpoints(out).filter((mark) => mark.where.startsWith('messages['))).toHaveLength(1);
  });

  it('is idempotent across turns', () => {
    const once = injectPromptCacheControl(anthropicToolLoop(), 'anthropic', 'workbuddy');
    const twice = injectPromptCacheControl(once, 'anthropic', 'workbuddy');
    expect(twice).toEqual(once);
    expect(breakpoints(twice)).toEqual(breakpoints(once));
  });

  it('respects maxBreakpoints and never exceeds it', () => {
    const out = injectPromptCacheControl(anthropicToolLoop(), 'anthropic', 'workbuddy', { maxBreakpoints: 2 });
    const marks = breakpoints(out);
    expect(marks).toHaveLength(2);
    expect(marks.map((mark) => mark.where)).toEqual(['system[0]', 'tools[1]']);
    expect((out.messages as Array<Record<string, any>>)[2].content[0].cache_control).toBeUndefined();

    const capped = injectPromptCacheControl(anthropicToolLoop(), 'anthropic', 'workbuddy', { maxBreakpoints: 1 });
    expect(breakpoints(capped)).toHaveLength(1);
  });

  it('does not add a rolling breakpoint to short histories', () => {
    const out = injectPromptCacheControl(
      {
        system: 'sys',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'hi' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
        ],
      },
      'anthropic',
      'workbuddy',
    );
    expect(breakpoints(out).filter((mark) => mark.where.startsWith('messages['))).toHaveLength(0);
  });
});

describe('injectPromptCacheControl — rolling history breakpoint (OpenAI-compat)', () => {
  it('marks the system message and the previous tool result on cache-capable endpoints', () => {
    const out = injectPromptCacheControl(openAiToolLoop(), 'openai', 'deepseek');
    const marks = breakpoints(out);
    expect(marks).toEqual([
      { where: 'messages[0].content[0]', type: 'ephemeral' },
      { where: 'messages[3].content[0]', type: 'ephemeral' },
    ]);
    const messages = out.messages as Array<Record<string, any>>;
    expect(messages[3].role).toBe('tool');
    expect(messages[4].content).toBe('continue');
  });

  it('clears stale message breakpoints while keeping the two anchors', () => {
    const payload = openAiToolLoop();
    (payload.messages[1] as Record<string, any>).cache_control = { type: 'ephemeral' };
    const out = injectPromptCacheControl(payload, 'openai', 'openrouter-claude');
    const messages = out.messages as Array<Record<string, any>>;
    expect(messages[1].cache_control).toBeUndefined();
    expect(breakpoints(out)).toHaveLength(2);
  });

  it('is idempotent and leaves non-cache-capable / short payloads alone', () => {
    const once = injectPromptCacheControl(openAiToolLoop(), 'openai', 'deepseek');
    expect(injectPromptCacheControl(once, 'openai', 'deepseek')).toEqual(once);

    const plain = openAiToolLoop();
    expect(injectPromptCacheControl(plain, 'openai', 'plain-vendor')).toBe(plain);

    const short = {
      messages: [
        { role: 'system', content: 'SYS' },
        { role: 'user', content: 'hi' },
      ],
    };
    const out = injectPromptCacheControl(short, 'openai', 'deepseek');
    expect(breakpoints(out)).toEqual([{ where: 'messages[0].content[0]', type: 'ephemeral' }]);
  });
});

describe('PromptCacheSavingsTracker', () => {
  it('accumulates hit rate, tokens saved and USD saved per provider', () => {
    const tracker = new PromptCacheSavingsTracker();
    const first = tracker.record({
      providerId: 'p1',
      modelId: 'm1',
      inputTokens: 100,
      cachedTokens: 50,
      pricePer1mIn: 2,
    });
    expect(first).toEqual({
      providerId: 'p1',
      requests: 1,
      inputTokens: 100,
      cachedTokens: 50,
      cacheCreationTokens: 0,
      tokensSaved: 50,
      hitRate: 0.5,
      estimatedUsdSaved: 0.0001,
    });

    const second = tracker.record({
      providerId: 'p1',
      modelId: 'm1',
      inputTokens: 300,
      cachedTokens: 150,
      cacheCreationTokens: 40,
      pricePer1mIn: 2,
    });
    expect(second.requests).toBe(2);
    expect(second.inputTokens).toBe(400);
    expect(second.cachedTokens).toBe(200);
    expect(second.tokensSaved).toBe(200);
    expect(second.cacheCreationTokens).toBe(40);
    expect(second.hitRate).toBe(0.5);
    expect(second.estimatedUsdSaved).toBe(0.0004);

    expect(tracker.getProviderMetrics('p1')).toEqual(second);
  });

  it('remembers the reported input price and falls back to a default', () => {
    const tracker = new PromptCacheSavingsTracker();
    tracker.record({ providerId: 'priced', modelId: 'm', inputTokens: 10, cachedTokens: 10, pricePer1mIn: 5 });
    const remembered = tracker.record({
      providerId: 'priced',
      modelId: 'm',
      inputTokens: 1_000_000,
      cachedTokens: 1_000_000,
    });
    expect(remembered.estimatedUsdSaved).toBe(5.00005);

    const unpriced = tracker.record({ providerId: 'unpriced', modelId: 'm', inputTokens: 0, cachedTokens: 0 });
    expect(unpriced.estimatedUsdSaved).toBe(0);
    const defaulted = tracker.record({ providerId: 'unpriced', inputTokens: 1_000_000, cachedTokens: 1_000_000 });
    expect(defaulted.estimatedUsdSaved).toBe(1);
    expect(defaulted.hitRate).toBe(1);
  });

  it('reports zeroed metrics for an unknown provider', () => {
    const tracker = new PromptCacheSavingsTracker();
    expect(tracker.getProviderMetrics('ghost')).toEqual({
      providerId: 'ghost',
      requests: 0,
      inputTokens: 0,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      tokensSaved: 0,
      hitRate: 0,
      estimatedUsdSaved: 0,
    });
  });

  it('ignores malformed counters and buckets them under unknown', () => {
    const tracker = new PromptCacheSavingsTracker();
    const row = tracker.record({
      providerId: '   ',
      inputTokens: -5 as number,
      cachedTokens: Number.NaN,
      cacheCreationTokens: Number.POSITIVE_INFINITY,
    });
    expect(row.providerId).toBe('unknown');
    expect(row.requests).toBe(1);
    expect(row.inputTokens).toBe(0);
    expect(row.cachedTokens).toBe(0);
    expect(row.hitRate).toBe(0);
    expect(row.estimatedUsdSaved).toBe(0);
  });

  it('returns a sorted, desensitized snapshot with global totals', () => {
    const tracker = new PromptCacheSavingsTracker();
    tracker.record({
      providerId: 'zeta',
      modelId: 'secret-model',
      inputTokens: 200,
      cachedTokens: 100,
      pricePer1mIn: 2,
    });
    tracker.record({
      providerId: 'alpha',
      modelId: 'secret-model',
      inputTokens: 100,
      cachedTokens: 25,
      pricePer1mIn: 4,
    });

    const snapshot = tracker.getSnapshot();
    expect(snapshot.providers.map((row) => row.providerId)).toEqual(['alpha', 'zeta']);
    expect(Object.keys(snapshot)).toEqual(['providers', 'totals']);
    expect(Object.keys(snapshot.providers[0])).toEqual([
      'providerId',
      'requests',
      'inputTokens',
      'cachedTokens',
      'cacheCreationTokens',
      'tokensSaved',
      'hitRate',
      'estimatedUsdSaved',
    ]);
    // No model ids / prices / prompt text leak into the snapshot.
    expect(JSON.stringify(snapshot)).not.toContain('secret-model');
    expect(snapshot.totals).toEqual({
      requests: 2,
      inputTokens: 300,
      cachedTokens: 125,
      cacheCreationTokens: 0,
      tokensSaved: 125,
      hitRate: 0.4167,
      estimatedUsdSaved: 0.0003,
    });
  });

  it('resets every counter', () => {
    const tracker = new PromptCacheSavingsTracker();
    tracker.record({ providerId: 'p1', inputTokens: 10, cachedTokens: 5 });
    tracker.reset();
    expect(tracker.getSnapshot()).toEqual({
      providers: [],
      totals: {
        requests: 0,
        inputTokens: 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        tokensSaved: 0,
        hitRate: 0,
        estimatedUsdSaved: 0,
      },
    });
  });
});

describe('sharedPromptCacheTracker', () => {
  it('is a process-wide singleton fed by the drivers', () => {
    const before = sharedPromptCacheTracker.getProviderMetrics('shared-provider');
    const after = sharedPromptCacheTracker.record({
      providerId: 'shared-provider',
      inputTokens: 1000,
      cachedTokens: 500,
      pricePer1mIn: 2,
    });
    expect(sharedPromptCacheTracker).toBeInstanceOf(PromptCacheSavingsTracker);
    expect(after.requests).toBe(before.requests + 1);
    expect(after.tokensSaved).toBe(before.tokensSaved + 500);
    expect(sharedPromptCacheTracker.getSnapshot().totals.tokensSaved).toBeGreaterThanOrEqual(500);
  });
});
