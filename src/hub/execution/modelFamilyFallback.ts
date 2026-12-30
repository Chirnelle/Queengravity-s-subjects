/**
 * Same-family model failover (Track B / Agent 2).
 *
 * A single model id returning 404 does not prove the whole provider is dead: most
 * providers expose several models of the same family (Claude Sonnet/Opus, Gemini
 * Pro/Flash, GPT-4o/5, DeepSeek V3/R1, Qwen Coder). This module maps model ids
 * onto a tiny static family table and returns same-provider siblings that can take
 * over seamlessly instead of burning the whole provider for one dead model id.
 *
 * Zero dependencies: pure string matching on the model id, no config or network I/O.
 */
import type { ProviderConfig, ProviderModelSpec } from '../types';

export type ModelFamilyId = 'claude' | 'gemini' | 'gpt' | 'deepseek' | 'qwen-coder';

export interface ModelFamilyRule {
  id: ModelFamilyId;
  label: string;
  matches: (normalizedModelId: string) => boolean;
  /** Sub-tier inside the family — same-tier siblings are preferred when rotating. */
  tier: (normalizedModelId: string) => string;
}

export type AllowedModelFilter = readonly string[] | ((model: ProviderModelSpec) => boolean);

/**
 * Canonical form used for every comparison: lower-case, vendor namespace and
 * `:free`/`@version` decorations stripped, so `anthropic/claude-sonnet-4:beta`
 * and `claude-sonnet-4` collapse onto the same key.
 */
export function normalizeModelId(modelId: string): string {
  if (typeof modelId !== 'string') return '';
  return modelId
    .trim()
    .toLowerCase()
    .replace(/^.*\//, '')
    .replace(/@.*$/, '')
    .replace(/:(free|beta|latest|preview|stable|extended)$/g, '')
    .trim();
}

export const MODEL_FAMILY_RULES: readonly ModelFamilyRule[] = [
  {
    id: 'claude',
    label: 'Claude Sonnet/Opus',
    matches: (n) => /claude/.test(n),
    tier: (n) => (/opus/.test(n) ? 'opus' : /sonnet/.test(n) ? 'sonnet' : /haiku/.test(n) ? 'haiku' : 'other'),
  },
  {
    id: 'gemini',
    label: 'Gemini Pro/Flash',
    matches: (n) => /gemini/.test(n),
    tier: (n) => (/flash/.test(n) ? 'flash' : /pro/.test(n) ? 'pro' : 'other'),
  },
  {
    id: 'gpt',
    label: 'GPT-4o/5',
    matches: (n) => /(^|-)gpt-|chatgpt|^o[1-9](-|$)/.test(n),
    tier: (n) => (/gpt-5/.test(n) ? '5' : /4o/.test(n) ? '4o' : 'other'),
  },
  {
    id: 'deepseek',
    label: 'DeepSeek V3/R1',
    matches: (n) => /deepseek/.test(n),
    tier: (n) => (/reasoner|(^|-)r1(-|$)/.test(n) ? 'r1' : /(^|-)v3|chat/.test(n) ? 'v3' : 'other'),
  },
  {
    id: 'qwen-coder',
    label: 'Qwen Coder',
    matches: (n) => /qwen/.test(n) && /coder/.test(n),
    tier: (n) => (/coder/.test(n) ? 'coder' : 'other'),
  },
];

/** Resolve the same-family rule for a model id, or `null` when it has no family. */
export function resolveModelFamily(modelId: string): ModelFamilyRule | null {
  const normalized = normalizeModelId(modelId);
  if (!normalized) return null;
  for (const rule of MODEL_FAMILY_RULES) {
    if (rule.matches(normalized)) return rule;
  }
  return null;
}

export function resolveModelFamilyId(modelId: string): ModelFamilyId | null {
  return resolveModelFamily(modelId)?.id ?? null;
}

function toModelPredicate(filter?: AllowedModelFilter): (model: ProviderModelSpec) => boolean {
  if (!filter) return () => true;
  if (typeof filter === 'function') return filter;
  const allowed = new Set(filter.map((id) => normalizeModelId(id)).filter((id) => id.length > 0));
  return (model) => allowed.has(normalizeModelId(model.id));
}

/**
 * Cheaper-first ranking (same-family degradation): free models first, then known
 * prices ascending, then models without price metadata.
 */
function priceRank(model: ProviderModelSpec): number {
  if (model.is_free) return -1;
  const inPrice = model.price_per_1m_in;
  const outPrice = model.price_per_1m_out;
  if (inPrice === undefined && outPrice === undefined) return Number.POSITIVE_INFINITY;
  return (inPrice ?? 0) + (outPrice ?? 0);
}

/**
 * Same-provider, same-family models that can replace `failedModelId` seamlessly.
 *
 * Exclusions applied before ranking: the failed model itself, duplicate ids,
 * models marked `available: false`, models of another family, and models rejected
 * by `allowedModelFilter` (whitelist of ids, or a predicate).
 *
 * Order: same-tier siblings first, then cheaper (degrading) models, then the
 * provider's declared order — deterministic for callers appending to a queue.
 */
export function findSiblingModelsInProvider(
  provider: ProviderConfig,
  failedModelId: string,
  allowedModelFilter?: AllowedModelFilter,
): ProviderModelSpec[] {
  const family = resolveModelFamily(failedModelId);
  if (!family) return [];
  const failedNormalized = normalizeModelId(failedModelId);
  if (!failedNormalized) return [];
  const failedTier = family.tier(failedNormalized);
  const isAllowed = toModelPredicate(allowedModelFilter);
  const models = Array.isArray(provider?.models) ? provider.models : [];

  const seen = new Set<string>();
  const candidates: Array<{ model: ProviderModelSpec; sameTier: boolean; price: number; index: number }> = [];
  models.forEach((model, index) => {
    const id = model?.id;
    if (typeof id !== 'string' || !id.trim()) return;
    const normalized = normalizeModelId(id);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    if (normalized === failedNormalized) return;
    if (model.available === false) return;
    if (!family.matches(normalized)) return;
    if (!isAllowed(model)) return;
    candidates.push({
      model,
      sameTier: family.tier(normalized) === failedTier,
      price: priceRank(model),
      index,
    });
  });

  candidates.sort((a, b) => {
    if (a.sameTier !== b.sameTier) return a.sameTier ? -1 : 1;
    if (a.price !== b.price) return a.price - b.price;
    return a.index - b.index;
  });

  return candidates.map((entry) => entry.model);
}
