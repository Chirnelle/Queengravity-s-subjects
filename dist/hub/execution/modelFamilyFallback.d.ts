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
export declare function normalizeModelId(modelId: string): string;
export declare const MODEL_FAMILY_RULES: readonly ModelFamilyRule[];
/** Resolve the same-family rule for a model id, or `null` when it has no family. */
export declare function resolveModelFamily(modelId: string): ModelFamilyRule | null;
export declare function resolveModelFamilyId(modelId: string): ModelFamilyId | null;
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
export declare function findSiblingModelsInProvider(provider: ProviderConfig, failedModelId: string, allowedModelFilter?: AllowedModelFilter): ProviderModelSpec[];
//# sourceMappingURL=modelFamilyFallback.d.ts.map