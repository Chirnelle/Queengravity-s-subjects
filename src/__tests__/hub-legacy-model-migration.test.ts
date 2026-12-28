import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  DEAD_ENDPOINT_UNAVAILABLE_REASON,
  DEAD_LOCAL_QWEN_BASE_URL,
  DEAD_LOCAL_QWEN_MODEL_ID,
  DEAD_LOCAL_QWEN_PROVIDER_ID,
  DEPRECATED_EXACT_MODEL_IDS,
  DEPRECATED_MODEL_PREFIXES,
  PROVIDER_DEFAULT_MODELS,
  isDeadLegacyQwenProvider,
  isDeprecatedModelId,
  isLegacyCooldownKey,
  migrateLegacyProviderEntry,
  migrateLegacyProvidersConfig,
  normalizeBaseUrl,
  pruneLegacyStateEntries,
} from '../hub/legacyModelMigration';
import { ensureHubConfigFiles, loadHubConfigs } from '../hub/config';
import type { ProviderConfig, ProvidersConfigFile } from '../hub/types';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-legacy-migration-'));
  tempDirs.push(dir);
  return dir;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

function makeProvider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'qwen',
    label: 'Qwen',
    driver: 'api_agent',
    quota_driver: 'rate_limit',
    api_format: 'openai',
    base_url: DEAD_LOCAL_QWEN_BASE_URL,
    models: [{ id: DEAD_LOCAL_QWEN_MODEL_ID, context_window: 32768 }],
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('legacyModelMigration helpers', () => {
  it('exposes read-only deprecated model registry without const-assertion errors', () => {
    expect(DEPRECATED_EXACT_MODEL_IDS.has('antigravity-preview-05-2026')).toBe(true);
    expect(DEPRECATED_EXACT_MODEL_IDS.has('other')).toBe(false);
    expect(DEPRECATED_MODEL_PREFIXES).toEqual(['llama-prompt-guard-2-']);
    expect(PROVIDER_DEFAULT_MODELS.google_gemini.id).toBe('gemini-2.5-pro');
    expect(PROVIDER_DEFAULT_MODELS.google_ai_studio.id).toBe('gemini-2.5-flash');
  });

  it('normalizes base URLs (trim, trailing slash, lowercase)', () => {
    expect(normalizeBaseUrl('  HTTP://127.0.0.1:8080/v1///  ')).toBe('http://127.0.0.1:8080/v1');
    expect(normalizeBaseUrl(undefined)).toBe('');
    expect(normalizeBaseUrl('   ')).toBe('');
  });

  it('detects deprecated model ids by exact match and prefix', () => {
    expect(isDeprecatedModelId('antigravity-preview-05-2026')).toBe(true);
    expect(isDeprecatedModelId('  antigravity-preview-05-2026  ')).toBe(true);
    expect(isDeprecatedModelId('llama-prompt-guard-2-86m')).toBe(true);
    expect(isDeprecatedModelId('gemini-2.5-pro')).toBe(false);
    expect(isDeprecatedModelId('Qwen')).toBe(false);
  });

  it('identifies legacy cooldown keys without touching valid keys', () => {
    expect(isLegacyCooldownKey('qwen:Qwen')).toBe(true);
    expect(isLegacyCooldownKey('google_gemini:antigravity-preview-05-2026')).toBe(true);
    expect(isLegacyCooldownKey('openrouter_free:llama-prompt-guard-2-22m')).toBe(true);
    expect(isLegacyCooldownKey('deepseek:deepseek-chat')).toBe(false);
    expect(isLegacyCooldownKey('qwen:qwen3-coder-plus')).toBe(false);
    expect(isLegacyCooldownKey('malformed')).toBe(false);
  });
});

describe('isDeadLegacyQwenProvider red-line checks', () => {
  it('requires both id qwen and the dead local base_url', () => {
    expect(
      isDeadLegacyQwenProvider({
        id: DEAD_LOCAL_QWEN_PROVIDER_ID,
        base_url: DEAD_LOCAL_QWEN_BASE_URL,
        models: [{ id: 'Qwen', context_window: 0 }],
      }),
    ).toBe(true);
    expect(
      isDeadLegacyQwenProvider({
        id: DEAD_LOCAL_QWEN_PROVIDER_ID,
        base_url: 'HTTP://127.0.0.1:8080/v1/',
        models: [],
      }),
    ).toBe(true);

    // Custom remote base_url with id qwen must never be treated as dead.
    expect(
      isDeadLegacyQwenProvider({
        id: DEAD_LOCAL_QWEN_PROVIDER_ID,
        base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        models: [{ id: 'Qwen', context_window: 32768 }],
      }),
    ).toBe(false);
    // Dead base_url with another provider id must also be safe.
    expect(
      isDeadLegacyQwenProvider({
        id: 'dashscope',
        base_url: DEAD_LOCAL_QWEN_BASE_URL,
        models: [{ id: 'Qwen', context_window: 32768 }],
      }),
    ).toBe(false);
    expect(
      isDeadLegacyQwenProvider({
        id: DEAD_LOCAL_QWEN_PROVIDER_ID,
        base_url: undefined,
        models: [{ id: 'Qwen', context_window: 32768 }],
      }),
    ).toBe(false);
  });
});

describe('migrateLegacyProviderEntry', () => {
  it('marks the dead local qwen model unavailable without adding a disabled field', () => {
    const input = deepFreeze(makeProvider());
    const first = migrateLegacyProviderEntry(input);

    expect(first.changed).toBe(true);
    expect(first.disabled).toBe(true);
    expect(first.migratedModels).toEqual([
      { from: DEAD_LOCAL_QWEN_MODEL_ID, to: DEAD_LOCAL_QWEN_MODEL_ID },
    ]);
    expect(first.removedModels).toEqual([]);
    expect(first.provider).not.toBe(input);
    expect(first.provider.models[0]).toMatchObject({
      id: DEAD_LOCAL_QWEN_MODEL_ID,
      available: false,
      unavailableReason: DEAD_ENDPOINT_UNAVAILABLE_REASON,
    });
    expect('disabled' in first.provider).toBe(false);
    // Input stayed untouched despite deep freeze.
    expect(input.models[0]).not.toHaveProperty('available');
    expect(input.models[0]).not.toHaveProperty('unavailableReason');

    const second = migrateLegacyProviderEntry(first.provider);
    expect(second.changed).toBe(false);
    expect(second.disabled).toBe(true);
    expect(second.provider).toBe(first.provider);
    expect(second.migratedModels).toEqual([]);
  });

  it('adds an unavailable Qwen placeholder when dead local qwen has no models', () => {
    const input = deepFreeze(makeProvider({ models: [] }));
    const result = migrateLegacyProviderEntry(input);
    expect(result.changed).toBe(true);
    expect(result.disabled).toBe(true);
    expect(result.provider.models).toEqual([
      {
        id: DEAD_LOCAL_QWEN_MODEL_ID,
        context_window: 0,
        available: false,
        unavailableReason: DEAD_ENDPOINT_UNAVAILABLE_REASON,
      },
    ]);
    expect(input.models).toEqual([]);
    expect(migrateLegacyProviderEntry(result.provider).changed).toBe(false);
  });

  it('never marks a remote custom-base_url qwen provider or its model unavailable', () => {
    const input = deepFreeze(
      makeProvider({
        base_url: 'https://api.example.com/qwen/v1',
        models: [{ id: 'Qwen', context_window: 32768 }],
      }),
    );
    const result = migrateLegacyProviderEntry(input);
    expect(result.changed).toBe(false);
    expect(result.disabled).toBe(false);
    expect(result.provider).toBe(input);
    expect(result.provider.models[0]).toEqual({ id: 'Qwen', context_window: 32768 });
    expect(result.provider.models[0].available).toBeUndefined();
    expect(result.provider.models[0].unavailableReason).toBeUndefined();
    expect('disabled' in result.provider).toBe(false);
  });

  it('replaces deprecated models with provider default without mutating frozen input', () => {
    const input = deepFreeze(
      makeProvider({
        id: 'google_gemini',
        base_url: 'https://generativelanguage.googleapis.com',
        models: [
          { id: 'antigravity-preview-05-2026', context_window: 1048576 },
          { id: 'gemini-2.5-pro', context_window: 1048576 },
        ],
      }),
    );
    const result = migrateLegacyProviderEntry(input);
    expect(result.changed).toBe(true);
    expect(result.disabled).toBe(false);
    expect(result.migratedModels).toEqual([
      { from: 'antigravity-preview-05-2026', to: 'gemini-2.5-pro' },
    ]);
    expect(result.removedModels).toEqual([]);
    expect(result.provider.models.map((m) => m.id)).toEqual(['gemini-2.5-pro']);
    expect(input.models.map((m) => m.id)).toEqual([
      'antigravity-preview-05-2026',
      'gemini-2.5-pro',
    ]);
    expect('disabled' in result.provider).toBe(false);

    const second = migrateLegacyProviderEntry(result.provider);
    expect(second.changed).toBe(false);
    expect(second.provider).toBe(result.provider);
    expect(second.migratedModels).toEqual([]);
    expect(second.removedModels).toEqual([]);
  });

  it('adds the default model once when replacing deprecated models', () => {
    const input = deepFreeze(
      makeProvider({
        id: 'google_ai_studio',
        base_url: 'https://generativelanguage.googleapis.com',
        models: [
          { id: 'llama-prompt-guard-2-22m', context_window: 8192 },
          { id: 'llama-prompt-guard-2-86m', context_window: 8192 },
        ],
      }),
    );
    const result = migrateLegacyProviderEntry(input);
    expect(result.changed).toBe(true);
    expect(result.provider.models.map((m) => m.id)).toEqual(['gemini-2.5-flash']);
    expect(result.migratedModels).toEqual([
      { from: 'llama-prompt-guard-2-22m', to: 'gemini-2.5-flash' },
      { from: 'llama-prompt-guard-2-86m', to: 'gemini-2.5-flash' },
    ]);
    expect(result.removedModels).toEqual([]);
    expect(migrateLegacyProviderEntry(result.provider).changed).toBe(false);
  });

  it('removes deprecated models when the provider has no default model', () => {
    const input = deepFreeze(
      makeProvider({
        id: 'custom_relay',
        base_url: 'https://relay.example.com/v1',
        models: [
          { id: 'keep-me', context_window: 8192 },
          { id: 'antigravity-preview-05-2026', context_window: 8192 },
        ],
      }),
    );
    const result = migrateLegacyProviderEntry(input);
    expect(result.changed).toBe(true);
    expect(result.provider.models.map((m) => m.id)).toEqual(['keep-me']);
    expect(result.removedModels).toEqual(['antigravity-preview-05-2026']);
    expect(result.migratedModels).toEqual([]);
    expect(input.models.map((m) => m.id)).toEqual(['keep-me', 'antigravity-preview-05-2026']);
    expect(migrateLegacyProviderEntry(result.provider).changed).toBe(false);
  });

  it('returns changed:false and the original provider when nothing needs migration', () => {
    const input = deepFreeze(
      makeProvider({
        id: 'deepseek',
        base_url: 'https://api.deepseek.com',
        models: [{ id: 'deepseek-chat', context_window: 65536 }],
      }),
    );
    const result = migrateLegacyProviderEntry(input);
    expect(result.changed).toBe(false);
    expect(result.disabled).toBe(false);
    expect(result.provider).toBe(input);
    expect(result.migratedModels).toEqual([]);
    expect(result.removedModels).toEqual([]);
  });
});

describe('migrateLegacyProvidersConfig', () => {
  it('migrates only dead local qwen, preserves remote qwen, and is immutable + idempotent', () => {
    const deadQwen = makeProvider({
      id: 'qwen',
      base_url: DEAD_LOCAL_QWEN_BASE_URL,
    });
    const remoteQwen = makeProvider({
      id: 'qwen',
      label: 'Remote Qwen',
      base_url: 'https://api.example.com/qwen/v1',
      models: [{ id: 'Qwen', context_window: 32768 }],
    });
    const gemini = makeProvider({
      id: 'google_gemini',
      base_url: 'https://generativelanguage.googleapis.com',
      models: [{ id: 'antigravity-preview-05-2026', context_window: 1048576 }],
    });

    // Test dead vs remote in separate configs since ids collide.
    const deadConfig = deepFreeze<ProvidersConfigFile>({
      version: 1,
      providers: [deadQwen, gemini],
    });
    const first = migrateLegacyProvidersConfig(deadConfig);
    expect(first.changed).toBe(true);
    expect(first.disabledProviderIds).toEqual(['qwen']);
    expect(first.migratedModels).toEqual([
      { from: 'Qwen', to: 'Qwen' },
      { from: 'antigravity-preview-05-2026', to: 'gemini-2.5-pro' },
    ]);
    const migratedDead = first.config.providers[0];
    expect(migratedDead.models[0]).toMatchObject({
      available: false,
      unavailableReason: DEAD_ENDPOINT_UNAVAILABLE_REASON,
    });
    expect('disabled' in migratedDead).toBe(false);
    expect(deadConfig.providers[0].models[0].available).toBeUndefined();
    expect(first.config.providers[1].models.map((m) => m.id)).toEqual(['gemini-2.5-pro']);

    const second = migrateLegacyProvidersConfig(first.config);
    expect(second.changed).toBe(false);
    expect(second.config).toBe(first.config);
    expect(second.migratedModels).toEqual([]);
    expect(second.removedModels).toEqual([]);
    expect(second.disabledProviderIds).toEqual(['qwen']);

    const remoteConfig = deepFreeze<ProvidersConfigFile>({
      version: 1,
      providers: [remoteQwen],
    });
    const remoteResult = migrateLegacyProvidersConfig(remoteConfig);
    expect(remoteResult.changed).toBe(false);
    expect(remoteResult.config).toBe(remoteConfig);
    expect(remoteResult.disabledProviderIds).toEqual([]);
    expect(remoteResult.config.providers[0].models[0].available).toBeUndefined();
    expect(remoteResult.config.providers[0].models[0].unavailableReason).toBeUndefined();
  });

  it('is a no-op for a clean config', () => {
    const config = deepFreeze<ProvidersConfigFile>({
      version: 1,
      providers: [
        makeProvider({
          id: 'deepseek',
          base_url: 'https://api.deepseek.com',
          models: [{ id: 'deepseek-chat', context_window: 65536 }],
        }),
      ],
    });
    const result = migrateLegacyProvidersConfig(config);
    expect(result.changed).toBe(false);
    expect(result.config).toBe(config);
    expect(result.disabledProviderIds).toEqual([]);
    expect(result.migratedModels).toEqual([]);
    expect(result.removedModels).toEqual([]);
  });
});

describe('pruneLegacyStateEntries', () => {
  it('prunes legacy cooldowns immutably and preserves non-legacy keys', () => {
    const state = deepFreeze({
      cooldowns: {
        'qwen:Qwen': { until: '2026-01-01T00:00:00.000Z', reason: 'error' },
        'google_gemini:antigravity-preview-05-2026': {
          until: '2026-01-01T00:00:00.000Z',
          reason: 'error',
        },
        'deepseek:deepseek-chat': { until: '2026-01-01T00:00:00.000Z', reason: 'rate_limit' },
      },
      providerSettings: {},
    });
    const result = pruneLegacyStateEntries(state);
    expect(result.changed).toBe(true);
    expect(result.prunedCooldownKeys.sort()).toEqual(
      ['google_gemini:antigravity-preview-05-2026', 'qwen:Qwen'].sort(),
    );
    expect(Object.keys(result.state.cooldowns!)).toEqual(['deepseek:deepseek-chat']);
    // Original map not mutated.
    expect(Object.keys(state.cooldowns)).toHaveLength(3);
    expect(result.state).not.toBe(state);

    const second = pruneLegacyStateEntries(result.state);
    expect(second.changed).toBe(false);
    expect(second.state).toBe(result.state);
    expect(second.prunedCooldownKeys).toEqual([]);
  });

  it('migrates deprecated selectedModel to provider default while preserving other settings', () => {
    const state = deepFreeze({
      providerSettings: {
        google_gemini: {
          selectedModel: 'antigravity-preview-05-2026',
          thinkingLevel: 'high',
          enabledFreeModels: ['gemini-2.5-flash'],
        },
      },
    });
    const result = pruneLegacyStateEntries(state);
    expect(result.changed).toBe(true);
    expect(result.migratedSelectedModels).toEqual({ google_gemini: 'gemini-2.5-pro' });
    expect(result.state.providerSettings.google_gemini).toEqual({
      selectedModel: 'gemini-2.5-pro',
      thinkingLevel: 'high',
      enabledFreeModels: ['gemini-2.5-flash'],
    });
    expect(state.providerSettings.google_gemini.selectedModel).toBe(
      'antigravity-preview-05-2026',
    );
    expect(pruneLegacyStateEntries(result.state).changed).toBe(false);
  });

  it('clears dead legacy qwen and defaultless deprecated selectedModel without losing sibling fields', () => {
    const state = deepFreeze({
      providerSettings: {
        qwen: { selectedModel: 'Qwen', thinkingLevel: 'low' },
        custom_provider: { selectedModel: 'llama-prompt-guard-2-86m' },
        google_ai_studio: { selectedModel: 'antigravity-preview-05-2026' },
      },
    });
    const result = pruneLegacyStateEntries(state);
    expect(result.changed).toBe(true);
    expect(result.migratedSelectedModels).toEqual({
      qwen: undefined,
      custom_provider: undefined,
      google_ai_studio: 'gemini-2.5-flash',
    });
    expect(result.state.providerSettings.qwen).toEqual({ thinkingLevel: 'low' });
    expect(result.state.providerSettings.qwen.selectedModel).toBeUndefined();
    expect(result.state.providerSettings.custom_provider).toEqual({});
    expect(result.state.providerSettings.google_ai_studio).toEqual({
      selectedModel: 'gemini-2.5-flash',
    });
    expect(state.providerSettings.qwen.selectedModel).toBe('Qwen');
    expect(state.providerSettings.custom_provider.selectedModel).toBe(
      'llama-prompt-guard-2-86m',
    );
    expect(pruneLegacyStateEntries(result.state).changed).toBe(false);
  });

  it('never overwrites a legal user selectedModel', () => {
    const state = deepFreeze({
      providerSettings: {
        google_gemini: { selectedModel: 'gemini-2.5-flash' },
        qwen: { selectedModel: 'qwen3-coder-plus' },
        deepseek: { selectedModel: 'deepseek-reasoner' },
      },
    });
    const result = pruneLegacyStateEntries(state);
    expect(result.changed).toBe(false);
    expect(result.state).toBe(state);
    expect(result.migratedSelectedModels).toEqual({});
    expect(result.state.providerSettings.google_gemini.selectedModel).toBe('gemini-2.5-flash');
    expect(result.state.providerSettings.qwen.selectedModel).toBe('qwen3-coder-plus');
    expect(result.state.providerSettings.deepseek.selectedModel).toBe('deepseek-reasoner');
  });

  it('never removes qwen from disabledProviders', () => {
    const state = deepFreeze({
      disabledProviders: ['qwen', 'deepseek'],
      cooldowns: {},
      providerSettings: {},
    });
    const result = pruneLegacyStateEntries(state);
    expect(result.changed).toBe(false);
    expect(result.state).toBe(state);
    expect(result.state.disabledProviders).toEqual(['qwen', 'deepseek']);
    expect(state.disabledProviders).toEqual(['qwen', 'deepseek']);

    const mixed = deepFreeze({
      disabledProviders: ['qwen'],
      cooldowns: { 'qwen:Qwen': { until: '2026-01-01T00:00:00.000Z', reason: 'error' } },
    });
    const mixedResult = pruneLegacyStateEntries(mixed);
    expect(mixedResult.changed).toBe(true);
    expect(mixedResult.state.disabledProviders).toEqual(['qwen']);
    expect(mixed.disabledProviders).toEqual(['qwen']);
    // disabledProviders reference is preserved untouched.
    expect(mixedResult.state.disabledProviders).toBe(mixed.disabledProviders);
  });

  it('returns changed:false and identical state when nothing is legacy', () => {
    const state = deepFreeze({
      cooldowns: { 'deepseek:deepseek-chat': { until: '2026-01-01T00:00:00.000Z', reason: 'error' } },
      providerSettings: { deepseek: { selectedModel: 'deepseek-chat' } },
      disabledProviders: ['qwen'],
      unrelated: { keep: true },
    });
    const result = pruneLegacyStateEntries(state);
    expect(result.changed).toBe(false);
    expect(result.state).toBe(state);
    expect(result.prunedCooldownKeys).toEqual([]);
    expect(result.migratedSelectedModels).toEqual({});
  });
});

describe('config.ts integration', () => {
  it('loadHubConfigs migrates dead local qwen once and stays idempotent', () => {
    const hubDir = makeTempDir();
    const { providersPath } = ensureHubConfigFiles(hubDir);
    const raw: ProvidersConfigFile = {
      version: 1,
      providers: [
        {
          id: 'qwen',
          label: 'Local Qwen',
          driver: 'api_agent',
          quota_driver: 'rate_limit',
          api_format: 'openai',
          base_url: DEAD_LOCAL_QWEN_BASE_URL,
          api_key_ref: 'inline:sk-test',
          models: [{ id: DEAD_LOCAL_QWEN_MODEL_ID, context_window: 32768 }],
        },
      ],
    };
    fs.writeFileSync(providersPath, JSON.stringify(raw, null, 2), 'utf8');

    const first = loadHubConfigs(hubDir);
    const qwen = first.providers.providers.find((p) => p.id === 'qwen')!;
    expect(qwen).toBeDefined();
    expect(qwen.models.find((m) => m.id === DEAD_LOCAL_QWEN_MODEL_ID)).toMatchObject({
      available: false,
      unavailableReason: DEAD_ENDPOINT_UNAVAILABLE_REASON,
    });
    expect('disabled' in qwen).toBe(false);

    const firstDisk = fs.readFileSync(providersPath, 'utf8');
    const second = loadHubConfigs(hubDir);
    const secondDisk = fs.readFileSync(providersPath, 'utf8');
    expect(secondDisk).toBe(firstDisk);
    const qwenSecond = second.providers.providers.find((p) => p.id === 'qwen')!;
    expect(qwenSecond.models.find((m) => m.id === DEAD_LOCAL_QWEN_MODEL_ID)).toMatchObject({
      available: false,
      unavailableReason: DEAD_ENDPOINT_UNAVAILABLE_REASON,
    });

    // Direct config-level migration is a no-op once load has migrated the file.
    const legacy = migrateLegacyProvidersConfig(second.providers);
    expect(legacy.changed).toBe(false);
    expect(legacy.disabledProviderIds).toEqual(['qwen']);
  });

  it('loadHubConfigs keeps remote custom-base_url qwen available and untouched', () => {
    const hubDir = makeTempDir();
    const { providersPath } = ensureHubConfigFiles(hubDir);
    const raw: ProvidersConfigFile = {
      version: 1,
      providers: [
        {
          id: 'qwen',
          label: 'Remote Qwen',
          driver: 'api_agent',
          quota_driver: 'rate_limit',
          api_format: 'openai',
          base_url: 'https://api.example.com/qwen/v1',
          api_key_ref: 'inline:sk-test',
          models: [{ id: 'Qwen', context_window: 32768 }],
        },
      ],
    };
    fs.writeFileSync(providersPath, JSON.stringify(raw, null, 2), 'utf8');

    const loaded = loadHubConfigs(hubDir);
    const qwen = loaded.providers.providers.find((p) => p.id === 'qwen')!;
    const model = qwen.models.find((m) => m.id === 'Qwen')!;
    expect(model.available).toBeUndefined();
    expect(model.unavailableReason).toBeUndefined();
    expect('disabled' in qwen).toBe(false);

    const legacy = migrateLegacyProvidersConfig(loaded.providers);
    expect(legacy.changed).toBe(false);
    expect(legacy.disabledProviderIds).toEqual([]);
  });

  it('loadHubConfigs replaces deprecated google_gemini models through the config.ts wiring', () => {
    const hubDir = makeTempDir();
    const { providersPath } = ensureHubConfigFiles(hubDir);
    const raw: ProvidersConfigFile = {
      version: 1,
      providers: [
        {
          id: 'google_gemini',
          label: 'Google Gemini',
          driver: 'api_agent',
          quota_driver: 'rate_limit',
          api_format: 'google',
          base_url: 'https://generativelanguage.googleapis.com',
          api_key_ref: 'inline:sk-test',
          models: [
            { id: 'antigravity-preview-05-2026', context_window: 1048576 },
            { id: 'gemini-2.5-flash-lite', context_window: 1048576 },
          ],
        },
      ],
    };
    fs.writeFileSync(providersPath, JSON.stringify(raw, null, 2), 'utf8');

    const first = loadHubConfigs(hubDir);
    const gemini = first.providers.providers.find((p) => p.id === 'google_gemini')!;
    const ids = gemini.models.map((m) => m.id);
    expect(ids).not.toContain('antigravity-preview-05-2026');
    expect(ids).toContain('gemini-2.5-pro');
    expect(ids).toContain('gemini-2.5-flash-lite');

    const firstDisk = fs.readFileSync(providersPath, 'utf8');
    loadHubConfigs(hubDir);
    expect(fs.readFileSync(providersPath, 'utf8')).toBe(firstDisk);
    expect(migrateLegacyProvidersConfig(loadHubConfigs(hubDir).providers).changed).toBe(false);
  });

  it('loadHubConfigs leaves a clean default providers file untouched', () => {
    const hubDir = makeTempDir();
    const { providersPath } = ensureHubConfigFiles(hubDir);
    const before = fs.readFileSync(providersPath, 'utf8');
    const loaded = loadHubConfigs(hubDir);
    expect(fs.readFileSync(providersPath, 'utf8')).toBe(before);
    const legacy = migrateLegacyProvidersConfig(loaded.providers);
    expect(legacy.changed).toBe(false);
    expect(legacy.disabledProviderIds).toEqual([]);
  });
});
