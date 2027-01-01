import { type ApiFormat, type ProviderApiKeySlot, type ProviderApiKeySlotPublic, type ProviderConfig, type ProviderModelSpec, type ProvidersConfigFile, type ProviderSource, type ThinkingLevel, type ThinkingMapping, type TiersConfigFile, type VisibleProviderSummary } from './types';
import { type ContextCompactionConfig } from './contextCompactor';
import { type QoderTraeFamily } from './drivers/qoderTraeCli';
export { createDefaultCompactionConfig, normalizeCompactionConfig } from './contextCompactor';
export interface CustomModelLike {
    name: string;
    provider?: string;
    apiUrl?: string;
    apiKey?: string;
    enabled?: boolean;
}
export interface ResolveDeps {
    env?: NodeJS.ProcessEnv;
    loadCustomModels?: () => CustomModelLike[];
    /** Managed-account CLI env resolution (profile-aware TRAE_HOME/QODER_CONFIG_DIR). */
    resolveAccountCliEnv?: (providerId: string, accountKey?: string) => {
        configDir?: string;
        traeHome?: string;
        hasProfileAuth?: boolean;
        accountKey?: string;
    };
    /** Testable binary availability seam; defaults to real CLI lookup. */
    resolveCliBinary?: (family: QoderTraeFamily, env: NodeJS.ProcessEnv) => {
        available: boolean;
    };
    /** Optional real login-state check for Qoder/Trae CLI providers (returns false when not logged in). */
    isCliLoggedIn?: (providerId: string) => boolean;
}
export interface UpdateProviderConfigInput {
    apiKey?: string;
    /** Replace the multi-API key slot list. */
    apiKeys?: ProviderApiKeySlot[];
    /** Add a new API key slot to the provider's key pool. */
    addApiKey?: {
        id?: string;
        label?: string;
        apiKey: string;
        enabled?: boolean;
    };
    /** Remove an API key slot by its slot id. */
    removeApiKeyId?: string;
    /** Toggle an API key slot enabled/disabled without deleting it. */
    setApiKeyEnabled?: {
        id: string;
        enabled: boolean;
    };
    /** Rename an imported API key slot (including legacy primary key `default`). */
    renameApiKey?: {
        id: string;
        label: string;
    };
    baseUrl?: string;
    /** REQ-017 §3.4 — API format; additive, defaults to preserved value. */
    apiFormat?: ApiFormat;
    /** REQ-017 §3.4 — fetched model list; overrides a single default model. */
    models?: ProviderModelSpec[];
    mergeMode?: 'replace' | 'merge_preserve_manual';
    /** REQ-017 §4.2 — pricing patch applied to the first model (or all when no models). */
    pricing?: Partial<ProviderModelSpec>;
    /** Default thinking level saved in providers.json (null clears it). */
    thinkingLevel?: ThinkingLevel | null;
    /** Custom thinking_mapping saved in providers.json (null clears it). */
    thinkingMapping?: ThinkingMapping | null;
    /** User-declared real billing profile saved in providers.json (null clears it). */
    billing?: import('./types').ProviderBillingProfile | null;
}
export interface AddProviderInput {
    id?: string;
    label: string;
    kind: 'api' | 'local' | 'ide';
    baseUrl?: string;
    /** REQ-056 — IDE worker adapter type (defaults to `trae` for `kind: 'ide'`). */
    ideType?: string;
    apiKey?: string;
    defaultModel?: string;
    /** REQ-017 §3.4 — no longer hardcoded to `openai`. */
    apiFormat?: ApiFormat;
    /** REQ-017 §3.4 — when non-empty, replaces the single default model. */
    models?: ProviderModelSpec[];
    /** REQ-017 §4.2 — pricing patch applied to the default / first model. */
    pricing?: Partial<ProviderModelSpec>;
}
export declare class HubConfigError extends Error {
    readonly code: string;
    readonly status: number;
    constructor(code: string, message: string, status?: number);
}
export interface DpapiSafeStorageLike {
    isEncryptionAvailable(): boolean;
    encryptString(plainText: string): Buffer;
    decryptString(encrypted: Buffer): string;
}
/** Override the Electron safeStorage adapter for headless tests (pass null to restore auto-detection). */
export declare function setSafeStorageProvider(provider: DpapiSafeStorageLike | null): void;
/** True when Electron's OS-backed safeStorage (Windows DPAPI) is usable. */
export declare function isSafeStorageAvailable(): boolean;
/** Encrypt an API key into the persisted `apiKeyEnc` format (`dpapi:<base64>`). */
export declare function encryptApiKey(plainText: string): string | undefined;
/**
 * Headless Windows OS decryption hooks. Production uses PowerShell ProtectedData
 * (CurrentUser); tests inject a deterministic unprotect function so no real
 * PowerShell or live key material is ever touched.
 */
export interface OsDpapiHooks {
    /** Raw DPAPI unprotect for the CurrentUser scope; undefined on failure. */
    unprotect?: (blob: Buffer) => Buffer | undefined;
}
/** Inject a headless OS DPAPI decrypt seam (null restores the default PowerShell path). */
export declare function setOsDpapiHooks(hooks: OsDpapiHooks | null): void;
/** Decrypt a persisted `apiKeyEnc` value (`dpapi:<base64>`) via OS safeStorage or headless DPAPI. */
export declare function decryptApiKey(encryptedValue: string, env?: NodeJS.ProcessEnv): string | undefined;
export declare function createDefaultProvidersConfig(): ProvidersConfigFile;
export declare function createDefaultTiersConfig(): TiersConfigFile;
export declare function ensureHubConfigFiles(hubDir: string): {
    providersPath: string;
    tiersPath: string;
};
export declare function loadHubConfigs(hubDir: string): {
    providers: ProvidersConfigFile;
    tiers: TiersConfigFile;
    compaction: ContextCompactionConfig;
};
export interface ResolvedProviderApiKeySlot {
    id: string;
    label: string;
    apiKey: string;
}
/**
 * Resolve ALL enabled usable API keys configured for a provider (primary key + multi-key pool).
 * Deduplicates by resolved key value while preserving deterministic slot order.
 */
export declare function resolveProviderApiKeys(provider: ProviderConfig, deps?: ResolveDeps): ResolvedProviderApiKeySlot[];
/**
 * Resolve a provider's API key. Supports `env:<NAME>`, `custom_model:auto:<providerId>`,
 * `custom_model:<exactName>`, and multi-key `apiKeys` pool. Fail-closed: returns undefined when missing/disabled.
 */
export declare function resolveProviderApiKey(provider: ProviderConfig, deps?: ResolveDeps): string | undefined;
/** Mask an API key so only the first few and last few characters are visible. */
export declare function maskApiKeyPreview(rawKey: string | undefined): string | undefined;
/** Sanitized public projection of ALL imported API keys (legacy primary + multi-API pool, never raw secrets). */
export declare function getProviderApiKeySlotsPublic(provider: ProviderConfig, deps?: ResolveDeps): ProviderApiKeySlotPublic[];
/**
 * Effective thinking_mapping for a provider: explicit config in providers.json always wins
 * (including `{ kind: 'none' }` to disable), while OpenCode providers automatically default
 * to OpenAI-compatible `reasoning_effort` so thinking level works out of the box.
 */
export declare function getEffectiveThinkingMapping(provider: Pick<ProviderConfig, 'id' | 'base_url' | 'thinking_mapping'>): ThinkingMapping | undefined;
/**
 * REQ-017 §1.1 / §2.3 — built-in provider ids protected from hard deletion.
 * Only `custom_config` providers (user-created in providers.json) are deletable.
 */
export declare const BUILTIN_PROVIDER_IDS: ReadonlySet<string>;
/** REQ-017 §1.1 — true when `providerId` is a protected built-in provider. */
export declare function isBuiltinProviderId(providerId: string): boolean;
export declare function getVisibleProviders(config: ProvidersConfigFile, deps?: ResolveDeps & {
    cliReady?: boolean;
}): VisibleProviderSummary[];
export declare function updateProviderConfigInFile(hubDir: string, providerId: string, patch: UpdateProviderConfigInput): {
    providers: ProvidersConfigFile;
    provider: ProviderConfig;
};
export declare function addProviderToConfigFile(hubDir: string, input: AddProviderInput): {
    providers: ProvidersConfigFile;
    provider: ProviderConfig;
};
/**
 * REQ-017 §2.3 / §2.4 — options for a provider hard-delete.
 * `source` is the projection from `VisibleProviderSummary` so read-only sources
 * can be rejected explicitly; `force` is accepted for API symmetry with the
 * state layer (running-task guard lives there, never overrides these guards).
 */
export interface DeleteProviderOptions {
    source?: ProviderSource;
    force?: boolean;
}
/**
 * REQ-017 §1.1 / §2.3 — hard-delete a user-created provider from `providers.json`.
 * Built-in / protected ids and `custom_models` pseudo-providers are rejected; the
 * remaining entries and all credential fields are preserved and written atomically.
 */
export declare function deleteProviderFromConfigFile(hubDir: string, providerId: string, opts?: DeleteProviderOptions): {
    providers: ProvidersConfigFile;
    provider: ProviderConfig;
};
export declare function watchHubConfigs(hubDir: string, onReload: () => void, debounceMs?: number): {
    close(): void;
};
//# sourceMappingURL=config.d.ts.map