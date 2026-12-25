import { describe, expect, it } from 'vitest';
import {
  buildSafePoolSummary,
  findFreeProviderBlueprint,
  FREE_PROVIDER_BLUEPRINTS,
  parseBatchProviderImport,
} from '../hub/freeProviderCatalog';
import type { HubState } from '../hub/types';

describe('REQ-026 — Universal free AI API catalog, batch import, and safe Agent pool summary', () => {
  it('covers all 4 universal protocol families in the built-in free provider catalog', () => {
    const protocols = new Set(FREE_PROVIDER_BLUEPRINTS.map((b) => b.protocol));
    expect(protocols.has('openai_compatible')).toBe(true);
    expect(protocols.has('anthropic_compatible')).toBe(true);
    expect(protocols.has('google_gemini')).toBe(true);
    expect(protocols.has('template_openai')).toBe(true);
    expect(findFreeProviderBlueprint('groq_free')?.baseUrl).toContain('groq.com');
    expect(findFreeProviderBlueprint('zai_anthropic')?.apiFormat).toBe('anthropic');
    expect(findFreeProviderBlueprint('opencode_go')?.baseUrl).toContain('opencode.ai');
  });

  it('parses multi-line batch import including Cloudflare {accountId} template expansion', () => {
    const raw = [
      '# Free AI API pool batch import',
      'groq_free,tok-groq-1',
      'cerebras_free,tok-cerebras-1,,fast-free',
      'cloudflare_workers_ai,tok-cf-1,acct-12345,free-pool',
      'cloudflare_workers_ai,tok-cf-missing',
      'zai_anthropic,tok-zai-1',
    ].join('\n');

    const parsed = parseBatchProviderImport(raw);
    expect(parsed.items).toHaveLength(4);
    expect(parsed.errors).toHaveLength(1);
    expect(parsed.errors[0]).toContain('accountId');

    const cf = parsed.items.find((i) => i.config.id === 'cloudflare_workers_ai')!;
    expect(cf.config.base_url).toBe('https://api.cloudflare.com/client/v4/accounts/acct-12345/ai/v1');
    const zai = parsed.items.find((i) => i.config.id === 'zai_anthropic')!;
    expect(zai.config.api_format).toBe('anthropic');
    const cerebras = parsed.items.find((i) => i.config.id === 'cerebras_free')!;
    expect(cerebras.group).toBe('fast-free');
  });

  it('builds a secret-free pool summary suitable for Agent-delegated management', () => {
    const parsed = parseBatchProviderImport('groq_free,secret-key-should-not-leak\ngoogle_gemini,secret-key-2');
    const providers = parsed.items.map((i) => ({ ...i.config, api_key_ref: 'env:SECRET_KEY' }));
    const now = Date.now();
    const state = {
      disabledProviders: ['google_gemini'],
      cooldowns: {
        'groq_free:llama-3.3-70b-versatile': {
          until: new Date(now + 60_000).toISOString(),
          reason: 'rate_limit',
        },
      },
    } as unknown as HubState;

    const summary = buildSafePoolSummary(providers, state, now);
    expect(summary.total).toBe(2);
    expect(summary.enabled).toBe(1);
    expect(summary.coolingDown).toBe(1);
    expect(summary.groups['free-pool']).toEqual(['groq_free', 'google_gemini']);
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain('secret-key');
    expect(serialized).not.toContain('SECRET_KEY');
  });
});
