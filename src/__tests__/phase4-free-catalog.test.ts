import { describe, expect, it } from 'vitest';
import {
  ALL_FREE_PROVIDER_BLUEPRINTS,
  CHEAP_PROVIDER_BLUEPRINTS,
  FREE_PROVIDER_BLUEPRINTS,
  buildSafePoolSummary,
  findFreeProviderBlueprint,
  listBlueprintsByTier,
} from '../hub/freeProviderCatalog';
import type { HubState, ProviderConfig } from '../hub/types';

describe('Phase 4 / Track 4A — free & high-value blueprint pool calibration', () => {
  it('keeps the original 19 free blueprints and their aliases 100% backward compatible', () => {
    expect(FREE_PROVIDER_BLUEPRINTS).toHaveLength(19);

    const ids = FREE_PROVIDER_BLUEPRINTS.map((b) => b.id);
    expect(new Set(ids).size).toBe(ids.length);

    const legacyAliases: Record<string, string> = {
      groq: 'groq_free',
      cerebras: 'cerebras_free',
      openrouter: 'openrouter_free',
      google_ai_studio: 'google_gemini',
      aistudio: 'google_gemini',
      github_models_inference: 'github_models',
      workers_ai: 'cloudflare_workers_ai',
      hugging_face: 'huggingface_router',
      mistral_ai: 'mistral_free',
      silicon_flow: 'siliconflow_free',
      z_ai: 'zai_anthropic',
      model_scope: 'modelscope_free',
      kilo_ai: 'kilo_gateway',
      ai_gateway: 'vercel_ai_gateway',
      mega_nova: 'meganova_free',
      ovh_endpoints: 'ovh_ai_endpoints',
      freeai_com: 'freeai_free',
      opencode_go_v1: 'opencode_go',
    };
    for (const [alias, id] of Object.entries(legacyAliases)) {
      expect(findFreeProviderBlueprint(alias)?.id, alias).toBe(id);
      // every blueprint id still resolves to itself
      expect(findFreeProviderBlueprint(id)?.id).toBe(id);
    }
  });

  it('calibrates the outdated Google AI Studio default model ids', () => {
    const google = findFreeProviderBlueprint('google_gemini')!;
    expect(google.defaultModels.map((m) => m.id)).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro']);
    expect(google.defaultModels.every((m) => m.isFree === true)).toBe(true);
  });

  it('adds the five high-value / free channel blueprints with full declarations', () => {
    expect(CHEAP_PROVIDER_BLUEPRINTS).toHaveLength(5);
    expect(ALL_FREE_PROVIDER_BLUEPRINTS).toHaveLength(FREE_PROVIDER_BLUEPRINTS.length + 5);

    const freeIds = new Set(FREE_PROVIDER_BLUEPRINTS.map((b) => b.id));
    const validTierKinds = new Set(['permanent_free', 'renewing_credits', 'trial_credits']);

    for (const bp of CHEAP_PROVIDER_BLUEPRINTS) {
      expect(freeIds.has(bp.id)).toBe(false); // no id collisions with the original pool
      expect(bp.label.trim().length).toBeGreaterThan(0);
      expect(validTierKinds.has(bp.tierKind)).toBe(true);
      expect(typeof bp.noCardRequired).toBe('boolean');
      expect(bp.protocol).toBe('openai_compatible');
      expect(bp.apiFormat).toBe('openai');
      expect(bp.baseUrl.startsWith('https://')).toBe(true);
      expect(bp.defaultGroup.trim().length).toBeGreaterThan(0);
      expect(bp.defaultModels.length).toBeGreaterThan(0);
      for (const model of bp.defaultModels) {
        expect(model.id.trim().length).toBeGreaterThan(0);
        expect(model.contextWindow).toBeGreaterThan(0);
      }
      expect(bp.authSpec).toBeTruthy();
      expect(bp.authSpec!.consoleUrl.startsWith('https://')).toBe(true);
      expect(bp.authSpec!.steps.length).toBeGreaterThanOrEqual(2);
      expect(bp.authSpec!.steps.length).toBeLessThanOrEqual(3);
    }

    expect(findFreeProviderBlueprint('zhipu_bigmodel')?.defaultModels.map((m) => m.id)).toEqual([
      'glm-4.5-flash',
      'glm-4-flash',
    ]);
    expect(findFreeProviderBlueprint('zhipu_bigmodel')?.tierKind).toBe('permanent_free');
    expect(findFreeProviderBlueprint('zhipu_bigmodel')?.noCardRequired).toBe(true);

    expect(findFreeProviderBlueprint('qwen_dashscope')?.defaultModels.map((m) => m.id)).toEqual([
      'qwen-coder-plus',
      'qwen-plus',
    ]);
    expect(findFreeProviderBlueprint('qwen_dashscope')?.tierKind).toBe('renewing_credits');

    expect(findFreeProviderBlueprint('moonshot_kimi')?.defaultModels.map((m) => m.id)).toEqual([
      'kimi-k2-0905-preview',
      'moonshot-v1-128k',
    ]);
    expect(findFreeProviderBlueprint('moonshot_kimi')?.tierKind).toBe('trial_credits');

    const deepseek = findFreeProviderBlueprint('deepseek_direct')!;
    expect(deepseek.defaultGroup).toBe('cheap-pool');
    expect(deepseek.defaultModels.map((m) => m.id)).toEqual(['deepseek-chat', 'deepseek-reasoner']);

    expect(findFreeProviderBlueprint('chutes_free')?.defaultModels.map((m) => m.id)).toEqual([
      'deepseek-ai/DeepSeek-V3-0324',
    ]);
    expect(findFreeProviderBlueprint('chutes_free')?.tierKind).toBe('permanent_free');
  });

  it('resolves the new blueprints through their aliases', () => {
    const aliases: Record<string, string> = {
      zhipu: 'zhipu_bigmodel',
      bigmodel: 'zhipu_bigmodel',
      dashscope: 'qwen_dashscope',
      qwen: 'qwen_dashscope',
      moonshot: 'moonshot_kimi',
      kimi: 'moonshot_kimi',
      deepseek: 'deepseek_direct',
      deepseek_official: 'deepseek_direct',
      chutes: 'chutes_free',
      chutes_ai: 'chutes_free',
    };
    for (const [alias, id] of Object.entries(aliases)) {
      expect(findFreeProviderBlueprint(alias)?.id, alias).toBe(id);
    }
    expect(findFreeProviderBlueprint('unknown-vendor')).toBeUndefined();
  });

  it('listBlueprintsByTier orders no-card permanent-free > renewing > trial/low-cost', () => {
    const ordered = listBlueprintsByTier();
    expect(ordered).toHaveLength(ALL_FREE_PROVIDER_BLUEPRINTS.length);

    const rank = { permanent_free: 0, renewing_credits: 1, trial_credits: 2 } as const;
    for (let i = 1; i < ordered.length; i += 1) {
      expect(rank[ordered[i].tierKind]).toBeGreaterThanOrEqual(rank[ordered[i - 1].tierKind]);
    }
    // trial/low-cost channels are pushed to the tail
    const firstTrial = ordered.findIndex((b) => b.tierKind === 'trial_credits');
    const lastNonTrial = ordered.reduce(
      (acc, b, i) => (b.tierKind === 'trial_credits' ? acc : i),
      -1,
    );
    expect(firstTrial).toBeGreaterThan(lastNonTrial);

    const permanent = listBlueprintsByTier({ tierKind: 'permanent_free', noCardRequired: true });
    expect(permanent.length).toBeGreaterThan(0);
    expect(permanent.every((b) => b.tierKind === 'permanent_free' && b.noCardRequired)).toBe(true);
    expect(permanent.map((b) => b.id)).toContain('zhipu_bigmodel');
    expect(permanent.map((b) => b.id)).toContain('chutes_free');

    const cheapPool = listBlueprintsByTier({ group: 'cheap-pool' });
    expect(cheapPool.map((b) => b.id)).toEqual(['deepseek_direct']);

    const noCard = listBlueprintsByTier({ noCardRequired: false });
    expect(noCard.map((b) => b.id)).toContain('deepseek_direct');
    expect(noCard.map((b) => b.id)).toContain('opencode_go');
  });

  it('routes built-in cheap providers (deepseek) into the cheap-pool group via aliases', () => {
    const providers = [
      { id: 'deepseek', label: 'DeepSeek', driver: 'api_agent', quota_driver: 'balance_api', models: [] },
    ] as unknown as ProviderConfig[];
    const summary = buildSafePoolSummary(providers, {} as HubState);
    expect(summary.groups['cheap-pool']).toEqual(['deepseek']);
  });
});
