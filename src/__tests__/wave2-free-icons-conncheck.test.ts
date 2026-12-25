import { describe, expect, it } from 'vitest';
import { FREE_PROVIDER_BLUEPRINTS, findFreeProviderBlueprint } from '../hub/freeProviderCatalog';
import {
  APPICONS_AI_BASE,
  createIconResolver,
  extractAppIconsImageUrl,
  resolveAppIconsAiPageUrl,
} from '../hub/iconResolver';
import { selectDockProviders } from '../hud/sourceDock';
import { renderOverviewPanel } from '../hud/overviewPanel';
import type { VisibleProviderSummary } from '../hud/types';

function makeProv(id: string, label: string, configured = true): VisibleProviderSummary {
  return {
    id,
    label,
    driver: id.startsWith('qoder') || id.startsWith('trae') ? 'cli_subagent' : 'api_agent',
    configured,
    models: [{ id: 'default' }],
  } as VisibleProviderSummary;
}

describe('Wave 2: REQ-035, REQ-037, REQ-031', () => {
  it('REQ-035: includes all newly requested high-quota free providers in FREE_PROVIDER_BLUEPRINTS', () => {
    expect(FREE_PROVIDER_BLUEPRINTS.length).toBeGreaterThanOrEqual(18);
    for (const id of [
      'google_gemini',
      'nvidia_nim',
      'cloudflare_workers_ai',
      'groq_free',
      'zai_anthropic',
      'openrouter_free',
      'modelscope_free',
      'kilo_gateway',
      'vercel_ai_gateway',
      'meganova_free',
      'ovh_ai_endpoints',
    ]) {
      expect(findFreeProviderBlueprint(id)).toBeDefined();
    }
  });

  it('REQ-035 & REQ-037: renders search bar, top-right Check Connections button, filters providers, and renders failure modal', () => {
    const providers = [
      makeProv('deepseek', 'DeepSeek'),
      makeProv('groq_free', 'Groq (Free)'),
      makeProv('qoder-cn', 'Qoder CN'),
    ];
    const html = renderOverviewPanel({
      stats: null,
      snapshot: { providers, state: {} as any } as any,
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'overview',
      providerSearchQuery: 'groq',
      connectionCheckModal: {
        open: true,
        total: 3,
        okCount: 2,
        failures: [{ providerId: 'groq_free', label: 'Groq (Free)', reason: 'HTTP 401 Invalid API key' }],
      },
    });
    expect(html).toContain('data-agy-hub-input="provider-search"');
    expect(html).toContain('data-agy-hub-control="check-all-connections"');
    expect(html).toContain('Groq (Free)');
    expect(html).not.toContain('data-agy-hub-provider-id="deepseek"');
    expect(html).toContain('data-agy-hub-modal="connection-check"');
    expect(html).toContain('HTTP 401 Invalid API key');
  });

  it('REQ-031: collapses qoder-cn and qoder-global into a single shared Dock button', () => {
    const providers = [
      makeProv('qoder-cn', 'Qoder CN'),
      makeProv('qoder-global', 'Qoder Global'),
      makeProv('deepseek', 'DeepSeek'),
    ];
    const dock = selectDockProviders(providers, ['qoder-cn', 'qoder-global', 'deepseek']);
    expect(dock.filter((p) => p.id.startsWith('qoder')).length).toBe(1);
    expect(dock.length).toBe(2);
  });

  it('REQ-031: resolves qoder and trae icons from https://appicons.co/ai-icons', async () => {
    expect(resolveAppIconsAiPageUrl('qoder-cn')).toBe(`${APPICONS_AI_BASE}/qoder`);
    expect(resolveAppIconsAiPageUrl('trae-global')).toBe(`${APPICONS_AI_BASE}/trae`);

    const imgUrl = extractAppIconsImageUrl(
      '<meta property="og:image" content="https://appicons.co/assets/qoder.svg" />',
      'https://appicons.co/ai-icons/qoder',
    );
    expect(imgUrl).toBe('https://appicons.co/assets/qoder.svg');

    const fakeFetch = (async (url: unknown) => {
      const u = String(url);
      if (u === 'https://appicons.co/ai-icons/qoder') {
        return new Response('<img src="https://appicons.co/icons/qoder.svg" />', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (u === 'https://appicons.co/icons/qoder.svg') {
        return new Response('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle r="10"/></svg>', {
          status: 200,
          headers: { 'content-type': 'image/svg+xml' },
        });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const resolver = createIconResolver({ fetchFn: fakeFetch });
    const dataUrl = await resolver.resolve('qoder-cn');
    expect(dataUrl).toMatch(/^data:image\/svg\+xml;/);
  });
});
