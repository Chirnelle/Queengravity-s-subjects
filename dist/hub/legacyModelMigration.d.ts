import type { ProviderConfig, ProviderModelSpec, ProvidersConfigFile } from './types';
export declare const DEAD_LOCAL_QWEN_PROVIDER_ID = "qwen";
export declare const DEAD_LOCAL_QWEN_BASE_URL = "http://127.0.0.1:8080/v1";
export declare const DEAD_LOCAL_QWEN_MODEL_ID = "Qwen";
export declare const DEAD_ENDPOINT_UNAVAILABLE_REASON = "legacy_dead_endpoint:http://127.0.0.1:8080/v1";
export declare const DEPRECATED_EXACT_MODEL_IDS: ReadonlySet<string>;
export declare const DEPRECATED_MODEL_PREFIXES: readonly string[];
export declare const PROVIDER_DEFAULT_MODELS: Readonly<Record<string, ProviderModelSpec>>;
export declare function normalizeBaseUrl(url?: string): string;
export declare function isDeadLegacyQwenProvider(p: Pick<ProviderConfig, 'id' | 'base_url' | 'models'>): boolean;
export declare function isDeprecatedModelId(modelId: string): boolean;
export declare function isLegacyCooldownKey(key: string): boolean;
export interface MigrateLegacyProviderResult {
    provider: ProviderConfig;
    changed: boolean;
    disabled: boolean;
    migratedModels: Array<{
        from: string;
        to: string;
    }>;
    removedModels: string[];
}
export declare function migrateLegacyProviderEntry(provider: ProviderConfig): MigrateLegacyProviderResult;
export interface MigrateLegacyProvidersConfigResult {
    config: ProvidersConfigFile;
    changed: boolean;
    disabledProviderIds: string[];
    migratedModels: Array<{
        from: string;
        to: string;
    }>;
    removedModels: string[];
}
export declare function migrateLegacyProvidersConfig(config: ProvidersConfigFile): MigrateLegacyProvidersConfigResult;
export interface PruneLegacyStateResult<T> {
    state: T;
    changed: boolean;
    prunedCooldownKeys: string[];
    migratedSelectedModels: Record<string, string | undefined>;
}
interface PrunableProviderSetting {
    selectedModel?: string;
    [key: string]: unknown;
}
interface PrunableState {
    cooldowns?: Record<string, unknown>;
    providerSettings?: Record<string, PrunableProviderSetting>;
    disabledProviders?: string[];
}
declare function pruneLegacyStateEntries<T extends PrunableState>(state: T): PruneLegacyStateResult<T>;
export { pruneLegacyStateEntries };
//# sourceMappingURL=legacyModelMigration.d.ts.map