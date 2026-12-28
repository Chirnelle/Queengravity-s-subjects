import type { ProviderConfig, ProviderModelSpec, ProvidersConfigFile } from './types';

export const DEAD_LOCAL_QWEN_PROVIDER_ID = 'qwen';
export const DEAD_LOCAL_QWEN_BASE_URL = 'http://127.0.0.1:8080/v1';
export const DEAD_LOCAL_QWEN_MODEL_ID = 'Qwen';
export const DEAD_ENDPOINT_UNAVAILABLE_REASON = 'legacy_dead_endpoint:http://127.0.0.1:8080/v1';

export const DEPRECATED_EXACT_MODEL_IDS: ReadonlySet<string> = new Set([
  'antigravity-preview-05-2026',
]);
export const DEPRECATED_MODEL_PREFIXES: readonly string[] = ['llama-prompt-guard-2-'];

export const PROVIDER_DEFAULT_MODELS: Readonly<Record<string, ProviderModelSpec>> = {
  google_gemini: {
    id: 'gemini-2.5-pro',
    context_window: 1048576,
    price_per_1m_in: 1.25,
    price_per_1m_out: 10,
  },
  google_ai_studio: { id: 'gemini-2.5-flash', context_window: 1048576 },
};

export function normalizeBaseUrl(url?: string): string {
  return url?.trim().replace(/\/+$/, '').toLowerCase() ?? '';
}

export function isDeadLegacyQwenProvider(
  p: Pick<ProviderConfig, 'id' | 'base_url' | 'models'>,
): boolean {
  return (
    p.id === DEAD_LOCAL_QWEN_PROVIDER_ID &&
    normalizeBaseUrl(p.base_url) === DEAD_LOCAL_QWEN_BASE_URL &&
    (p.models.length === 0 || p.models.some((m) => m.id === DEAD_LOCAL_QWEN_MODEL_ID))
  );
}

export function isDeprecatedModelId(modelId: string): boolean {
  const trimmed = modelId.trim();
  if (DEPRECATED_EXACT_MODEL_IDS.has(trimmed)) return true;
  return DEPRECATED_MODEL_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

export function isLegacyCooldownKey(key: string): boolean {
  if (key === 'qwen:Qwen') return true;
  const colonIdx = key.indexOf(':');
  if (colonIdx === -1) return false;
  const modelPart = key.substring(colonIdx + 1);
  return isDeprecatedModelId(modelPart);
}

export interface MigrateLegacyProviderResult {
  provider: ProviderConfig;
  changed: boolean;
  disabled: boolean;
  migratedModels: Array<{ from: string; to: string }>;
  removedModels: string[];
}

export function migrateLegacyProviderEntry(provider: ProviderConfig): MigrateLegacyProviderResult {
  const models = provider.models ?? [];
  const migratedModels: Array<{ from: string; to: string }> = [];
  const removedModels: string[] = [];

  if (isDeadLegacyQwenProvider({ id: provider.id, base_url: provider.base_url, models })) {
    let changed = false;
    let qwenFound = false;
    const newModels: ProviderModelSpec[] = models.map((m) => {
      if (m.id !== DEAD_LOCAL_QWEN_MODEL_ID) return m;
      qwenFound = true;
      if (m.available === false && m.unavailableReason === DEAD_ENDPOINT_UNAVAILABLE_REASON) {
        return m;
      }
      changed = true;
      return {
        ...m,
        available: false,
        unavailableReason: DEAD_ENDPOINT_UNAVAILABLE_REASON,
      };
    });
    if (!qwenFound) {
      newModels.push({
        id: DEAD_LOCAL_QWEN_MODEL_ID,
        context_window: 0,
        available: false,
        unavailableReason: DEAD_ENDPOINT_UNAVAILABLE_REASON,
      });
      changed = true;
    }
    if (changed) {
      migratedModels.push({ from: DEAD_LOCAL_QWEN_MODEL_ID, to: DEAD_LOCAL_QWEN_MODEL_ID });
    }
    return {
      provider: changed ? { ...provider, models: newModels } : provider,
      changed,
      disabled: true,
      migratedModels,
      removedModels,
    };
  }

  // Non-dead-qwen provider: replace deprecated models with the provider default
  // (when one exists) or remove them otherwise.
  const defaultModel = PROVIDER_DEFAULT_MODELS[provider.id];
  const hasDefaultAlready = Boolean(defaultModel) && models.some((m) => m.id === defaultModel.id);
  let defaultAdded = hasDefaultAlready;
  const newModels: ProviderModelSpec[] = [];

  for (const m of models) {
    if (!isDeprecatedModelId(m.id)) {
      newModels.push(m);
      continue;
    }
    if (defaultModel && defaultModel.id !== m.id) {
      migratedModels.push({ from: m.id, to: defaultModel.id });
      if (!defaultAdded) {
        newModels.push({ ...defaultModel });
        defaultAdded = true;
      }
    } else {
      removedModels.push(m.id);
    }
  }

  const changed = migratedModels.length > 0 || removedModels.length > 0;
  if (!changed) {
    return { provider, changed: false, disabled: false, migratedModels, removedModels };
  }
  return {
    provider: { ...provider, models: newModels },
    changed: true,
    disabled: false,
    migratedModels,
    removedModels,
  };
}

export interface MigrateLegacyProvidersConfigResult {
  config: ProvidersConfigFile;
  changed: boolean;
  disabledProviderIds: string[];
  migratedModels: Array<{ from: string; to: string }>;
  removedModels: string[];
}

export function migrateLegacyProvidersConfig(
  config: ProvidersConfigFile,
): MigrateLegacyProvidersConfigResult {
  const disabledProviderIds: string[] = [];
  const allMigratedModels: Array<{ from: string; to: string }> = [];
  const allRemovedModels: string[] = [];
  const newProviders: ProviderConfig[] = [];
  let changed = false;

  for (const provider of config.providers) {
    const result = migrateLegacyProviderEntry(provider);
    if (result.disabled) disabledProviderIds.push(provider.id);
    if (result.changed) changed = true;
    allMigratedModels.push(...result.migratedModels);
    allRemovedModels.push(...result.removedModels);
    newProviders.push(result.provider);
  }

  if (!changed) {
    return {
      config,
      changed: false,
      disabledProviderIds,
      migratedModels: [],
      removedModels: [],
    };
  }
  return {
    config: { version: config.version, providers: newProviders },
    changed: true,
    disabledProviderIds,
    migratedModels: allMigratedModels,
    removedModels: allRemovedModels,
  };
}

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

function isLegacySelectedModel(providerId: string, modelId: string): boolean {
  if (isDeprecatedModelId(modelId)) return true;
  return (
    providerId === DEAD_LOCAL_QWEN_PROVIDER_ID &&
    modelId.trim() === DEAD_LOCAL_QWEN_MODEL_ID
  );
}

function pruneLegacyStateEntries<T extends PrunableState>(state: T): PruneLegacyStateResult<T> {
  let changed = false;
  const prunedCooldownKeys: string[] = [];
  const migratedSelectedModels: Record<string, string | undefined> = {};
  const updates: Partial<PrunableState> = {};

  // Prune legacy cooldown keys without mutating the source map.
  if (state.cooldowns) {
    const keys = Object.keys(state.cooldowns);
    const legacyKeys = keys.filter((key) => isLegacyCooldownKey(key));
    if (legacyKeys.length > 0) {
      const nextCooldowns: Record<string, unknown> = {};
      for (const key of keys) {
        if (isLegacyCooldownKey(key)) {
          prunedCooldownKeys.push(key);
        } else {
          nextCooldowns[key] = state.cooldowns[key];
        }
      }
      updates.cooldowns = nextCooldowns;
      changed = true;
    }
  }

  // Only rewrite selectedModel when it actually points at a deprecated/legacy model.
  if (state.providerSettings) {
    let nextProviderSettings: Record<string, PrunableProviderSetting> | undefined;
    for (const providerId of Object.keys(state.providerSettings)) {
      const setting = state.providerSettings[providerId];
      if (!setting || typeof setting !== 'object') continue;
      const selectedModel = setting.selectedModel;
      if (typeof selectedModel !== 'string' || !isLegacySelectedModel(providerId, selectedModel)) {
        continue;
      }
      if (!nextProviderSettings) {
        nextProviderSettings = { ...state.providerSettings };
      }
      const defaultModel = PROVIDER_DEFAULT_MODELS[providerId];
      const migratedId = defaultModel?.id;
      if (migratedId !== undefined) {
        nextProviderSettings[providerId] = { ...setting, selectedModel: migratedId };
        migratedSelectedModels[providerId] = migratedId;
      } else {
        const { selectedModel: _dropped, ...rest } = setting;
        nextProviderSettings[providerId] = rest;
        migratedSelectedModels[providerId] = undefined;
      }
      changed = true;
    }
    if (nextProviderSettings) {
      updates.providerSettings = nextProviderSettings;
    }
  }

  // disabledProviders is user-owned state: never remove `'qwen'` or mutate it.

  if (!changed) {
    return {
      state,
      changed: false,
      prunedCooldownKeys: [],
      migratedSelectedModels,
    };
  }
  return {
    state: { ...state, ...updates },
    changed: true,
    prunedCooldownKeys,
    migratedSelectedModels,
  };
}

export { pruneLegacyStateEntries };
