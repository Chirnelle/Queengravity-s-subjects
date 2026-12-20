import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  getVisibleProviders,
  updateProviderConfigInFile,
  addProviderToConfigFile,
  deleteProviderFromConfigFile,
  HubConfigError,
  type ProvidersConfigFile,
} from '../hub/config';
import { cleanupProviderState, HubStateStore } from '../hub/stateStore';
import type { HubState, ProviderModelSpec } from '../hub/types';

const hubDirOf = (root: string) => path.join(root, 'hub');

const roots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'hub-life-'));
  mkdirSync(path.join(root, 'hub'), { recursive: true });
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function readProviders(root: string): ProvidersConfigFile {
  return JSON.parse(readFileSync(path.join(root, 'hub', 'providers.json'), 'utf8')) as ProvidersConfigFile;
}

function writeProviders(root: string, cfg: ProvidersConfigFile): void {
  writeFileSync(path.join(root, 'hub', 'providers.json'), JSON.stringify(cfg, null, 2));
}

function readDisabled(root: string): string[] {
  const st = JSON.parse(readFileSync(path.join(root, 'hub', 'hub-state.json'), 'utf8'));
  return st.disabledProviders ?? st.state?.disabledProviders ?? [];
}

function expectConfigError(fn: () => unknown, code: string, status: number): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(HubConfigError);
  const e = caught as { code: string; status: number };
  expect(e.code).toBe(code);
  expect(e.status).toBe(status);
}

function baseProvider(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    label: id,
    driver: 'api_agent',
    quota_driver: 'rate_limit',
    api_key_ref: 'inline:sk-test',
    models: [{ id: `${id}-m`, context_window: 8192 }],
    ...extra,
  };
}

describe('REQ-017 provider lifecycle', () => {
  describe('getVisibleProviders', () => {
    it('projects built-in, custom_config and custom_models sources', () => {
      const cfg = {
        version: 1,
        providers: [
          baseProvider('deepseek'),
          baseProvider('my-custom', { userAdded: true }),
        ],
      } as unknown as ProvidersConfigFile;

      const visible = getVisibleProviders(cfg, {
        loadCustomModels: () => [
          {
            name: 'custom-model-1',
            provider: 'custom-relay',
            apiUrl: 'https://api.example.com/v1',
            apiKey: 'sk-test',
            enabled: true,
          },
        ],
      } as any) as any[];

      const builtin = visible.find((p) => p.id === 'deepseek');
      expect(builtin).toBeDefined();
      expect(builtin.source).toBe('builtin');
      expect(builtin.deletable).toBe(false);

      const custom = visible.find((p) => p.id === 'my-custom');
      expect(custom).toBeDefined();
      expect(custom.source).toBe('custom_config');
      expect(custom.deletable).toBe(true);
      expect(custom.userAdded).toBe(true);

      const pseudo = visible.find((p) => p.source === 'custom_models');
      expect(pseudo).toBeDefined();
      expect(pseudo.deletable).toBe(false);
    });
  });

  describe('addProviderToConfigFile', () => {
    const pricing = {
      price_per_1m_in: 1.5,
      price_per_1m_out: 6,
      price_per_1m_cache_read: 0.1,
      price_currency: 'USD',
      price_raw_in: 15,
      price_raw_out: 60,
      price_source: 'manual',
      price_source_url: 'https://example.com/pricing',
      price_updated_at: '2026-01-01T00:00:00.000Z',
    };

    it('persists explicit id, apiFormat, models and all pricing metadata', () => {
      const root = makeRoot();
      const { provider } = addProviderToConfigFile(hubDirOf(root), {
        id: 'my-relay',
        label: 'My Relay',
        kind: 'api',
        apiFormat: 'anthropic',
        apiKey: 'sk-secret',
        baseUrl: 'https://api.example.com',
        models: [{ id: 'model-a', context_window: 128000 }],
        pricing,
      } as any);

      expect(provider.id).toBe('my-relay');
      expect(provider.userAdded).toBe(true);
      expect(provider.api_format).toBe('anthropic');
      expect(Boolean(provider.apiKeyEnc || provider.api_key_ref)).toBe(true);

      const saved = readProviders(root).providers.find((p) => p.id === 'my-relay')!;
      expect(saved.userAdded).toBe(true);
      expect(saved.api_format).toBe('anthropic');
      expect(Boolean(saved.apiKeyEnc || saved.api_key_ref)).toBe(true);
      const first: ProviderModelSpec = saved.models[0];
      expect(first).toMatchObject({ id: 'model-a', context_window: 128000, ...pricing });
    });

    it('uses default model id/context_window and applies pricing patch to first model', () => {
      const root = makeRoot();
      const { provider } = addProviderToConfigFile(hubDirOf(root), {
        label: 'Fallback Relay',
        kind: 'api',
        baseUrl: 'https://api.example.com/v1',
        pricing: { price_per_1m_in: 9, price_source: 'manual' },
      } as any);

      expect(provider.models[0].id).toBe('default');
      expect(provider.models[0].context_window).toBe(32768);
      expect(provider.models[0].price_per_1m_in).toBe(9);
      expect(provider.models[0].price_source).toBe('manual');

      const saved = readProviders(root).providers.find((p) => p.id === provider.id)!;
      expect(saved.models[0].id).toBe('default');
      expect(saved.models[0].context_window).toBe(32768);
      expect(saved.models[0].price_per_1m_in).toBe(9);
    });

    it('rejects missing label, invalid kind and duplicate id', () => {
      const root = makeRoot();
      expectConfigError(
        () => addProviderToConfigFile(hubDirOf(root), { kind: 'api' } as any),
        'label_required',
        400,
      );
      expectConfigError(
        () => addProviderToConfigFile(hubDirOf(root), { label: 'x', kind: 'bad' } as any),
        'invalid_kind',
        400,
      );
      addProviderToConfigFile(hubDirOf(root), { id: 'dup', label: 'Dup', kind: 'api', baseUrl: 'https://api.example.com/v1' } as any);
      expectConfigError(
        () => addProviderToConfigFile(hubDirOf(root), { id: 'dup', label: 'Dup', kind: 'api', baseUrl: 'https://api.example.com/v1' } as any),
        'provider_exists',
        409,
      );
    });
  });

  describe('updateProviderConfigInFile', () => {
    function seed(root: string): void {
      writeProviders(root, {
        version: 1,
        providers: [
          baseProvider('upd-target', {
            label: 'Upd',
            api_format: 'openai',
            models: [
              { id: 'm1', context_window: 8192, price_per_1m_in: 1, price_source: 'manual' },
              { id: 'm2', context_window: 4096, price_per_1m_in: 3 },
            ],
          }) as any,
        ],
      });
    }

    it('updates apiFormat/baseUrl and applies pricing patch to first model', () => {
      const root = makeRoot();
      seed(root);
      const { provider } = updateProviderConfigInFile(hubDirOf(root), 'upd-target', {
        apiFormat: 'google',
        baseUrl: 'https://new.example.com',
        pricing: { price_per_1m_in: 2.5, price_per_1m_out: 10, price_source: 'manual' },
      } as any);

      expect(provider.api_format).toBe('google');
      expect(provider.base_url).toBe('https://new.example.com');
      expect(provider.models[0].price_per_1m_in).toBe(2.5);
      expect(provider.models[0].price_per_1m_out).toBe(10);
      expect(provider.models[1].price_per_1m_in).toBe(3);

      const saved = readProviders(root).providers.find((p) => p.id === 'upd-target')!;
      expect(saved.api_format).toBe('google');
      expect(saved.models[0].price_per_1m_in).toBe(2.5);
    });

    it('merges incoming models while preserving manual price overrides', () => {
      const root = makeRoot();
      seed(root);
      const { provider } = updateProviderConfigInFile(hubDirOf(root), 'upd-target', {
        models: [
          { id: 'm1', context_window: 9999 },
          { id: 'm3', context_window: 2048 },
        ],
      } as any);

      const m1 = provider.models.find((m) => m.id === 'm1')!;
      expect(m1.price_per_1m_in).toBe(1);
      expect(m1.price_source).toBe('manual');
      expect(provider.models.some((m) => m.id === 'm3')).toBe(true);
    });

    it('replaces models with mergeMode replace', () => {
      const root = makeRoot();
      seed(root);
      const { provider } = updateProviderConfigInFile(hubDirOf(root), 'upd-target', {
        models: [{ id: 'only', context_window: 16384 }],
        mergeMode: 'replace',
      } as any);
      expect(provider.models.map((m) => m.id)).toEqual(['only']);
    });

    it('rejects invalid inputs', () => {
      const root = makeRoot();
      seed(root);
      expectConfigError(
        () => updateProviderConfigInFile(hubDirOf(root), '', { apiFormat: 'openai' } as any),
        'provider_id_required',
        400,
      );
      expectConfigError(
        () => updateProviderConfigInFile(hubDirOf(root), 'upd-target', {} as any),
        'patch_required',
        400,
      );
      expectConfigError(
        () => updateProviderConfigInFile(hubDirOf(root), 'upd-target', { apiFormat: 'bad' } as any),
        'invalid_api_format',
        400,
      );
      expectConfigError(
        () => updateProviderConfigInFile(hubDirOf(root), 'missing', { apiFormat: 'openai' } as any),
        'provider_not_found',
        404,
      );
    });
  });

  describe('deleteProviderFromConfigFile', () => {
    function seed(root: string): void {
      writeProviders(root, {
        version: 1,
        providers: [
          baseProvider('deepseek'),
          baseProvider('workbuddy-cn'),
          baseProvider('del-target', { userAdded: true }),
        ],
      });
    }

    it('rejects empty, control-char and over-long ids', () => {
      const root = makeRoot();
      seed(root);
      expectConfigError(() => deleteProviderFromConfigFile(hubDirOf(root), ''), 'provider_id_required', 400);
      expectConfigError(
        () => deleteProviderFromConfigFile(hubDirOf(root), 'bad\u0000id'),
        'invalid_provider_id',
        400,
      );
      expectConfigError(
        () => deleteProviderFromConfigFile(hubDirOf(root), 'a'.repeat(201)),
        'invalid_provider_id',
        400,
      );
    });

    it('protects built-in ids and aliases', () => {
      const root = makeRoot();
      seed(root);
      expectConfigError(
        () => deleteProviderFromConfigFile(hubDirOf(root), 'deepseek'),
        'builtin_provider_protected',
        403,
      );
      expectConfigError(
        () => deleteProviderFromConfigFile(hubDirOf(root), 'workbuddy-cn'),
        'builtin_provider_protected',
        403,
      );
      expectConfigError(
        () => deleteProviderFromConfigFile(hubDirOf(root), 'workbuddy'),
        'builtin_provider_protected',
        403,
      );
      expectConfigError(
        () => deleteProviderFromConfigFile(hubDirOf(root), 'del-target', { source: 'builtin' }),
        'builtin_provider_protected',
        403,
      );
    });

    it('rejects custom_models source', () => {
      const root = makeRoot();
      seed(root);
      expectConfigError(
        () => deleteProviderFromConfigFile(hubDirOf(root), 'del-target', { source: 'custom_models' }),
        'custom_models_readonly',
        403,
      );
    });

    it('deletes a custom provider and reports not found on repeat', () => {
      const root = makeRoot();
      seed(root);
      const { provider } = deleteProviderFromConfigFile(hubDirOf(root), 'del-target');
      expect(provider.id).toBe('del-target');
      const after = readProviders(root).providers;
      expect(after.find((p) => p.id === 'del-target')).toBeUndefined();
      expect(after.find((p) => p.id === 'deepseek')).toBeDefined();
      expect(after.find((p) => p.id === 'workbuddy-cn')).toBeDefined();
      expectConfigError(
        () => deleteProviderFromConfigFile(hubDirOf(root), 'del-target'),
        'provider_not_found',
        404,
      );
    });
  });

  describe('cleanupProviderState', () => {
    function buildState(): HubState {
      return {
        providerSettings: { victim: { maxTokens: 1 }, keep: { maxTokens: 2 } },
        quotas: { victim: { used: 1 }, keep: { used: 2 } },
        cooldowns: {
          victim: 1,
          'victim:m': 2,
          'victim2:m': 3,
          keep: 4,
        },
        ui: { pinnedSlots: ['victim', 'keep'] },
        disabledProviders: ['victim', 'keep'],
        providerPriority: { order: ['victim', 'keep'] },
        subagentOverrides: {
          a: { target: 'victim' },
          b: { target: 'victim:m' },
          c: { target: 'keep' },
          d: { target: 'victim2:m' },
        },
        routing: { lockedTarget: 'victim:m', allowAgentPickEngine: false },
        workbuddyActiveSource: 'victim',
      } as unknown as HubState;
    }

    it('removes exact references and reports unlock/switch/overrides', () => {
      const state = buildState();
      const s = state as any;
      const result = cleanupProviderState(state, 'victim');

      expect(result.clearedOverrides).toEqual(expect.arrayContaining(['a', 'b']));
      expect(result.clearedOverrides).not.toContain('c');
      expect(result.clearedOverrides).not.toContain('d');
      expect(result.unlockedRouting).toBe(true);
      expect(result.switchedWorkbuddyActiveSource).toBe(true);

      expect(s.providerSettings).not.toHaveProperty('victim');
      expect(s.providerSettings).toHaveProperty('keep');
      expect(s.quotas).not.toHaveProperty('victim');
      expect(s.quotas).toHaveProperty('keep');
      expect(s.cooldowns).not.toHaveProperty('victim');
      expect(s.cooldowns).not.toHaveProperty('victim:m');
      expect(s.cooldowns).toHaveProperty('victim2:m');
      expect(s.cooldowns).toHaveProperty('keep');
      expect(s.ui.pinnedSlots).toEqual(['keep']);
      expect(s.disabledProviders).toEqual(['keep']);
      expect(s.providerPriority.order).toEqual(['keep']);
      expect(s.routing.lockedTarget).toBe('auto');
      expect(s.routing.allowAgentPickEngine).toBe(true);
      expect(s.workbuddyActiveSource).toBe('workbuddy-cn');
      expect(s.subagentOverrides).not.toHaveProperty('a');
      expect(s.subagentOverrides).not.toHaveProperty('b');
      expect(s.subagentOverrides).toHaveProperty('c');
      expect(s.subagentOverrides).toHaveProperty('d');
    });

    it('is a no-op for empty id and idempotent on repeat', () => {
      const state = buildState();
      const before = JSON.stringify(state);
      const empty = cleanupProviderState(state, '');
      expect(empty.clearedOverrides).toEqual([]);
      expect(empty.unlockedRouting).toBe(false);
      expect(empty.switchedWorkbuddyActiveSource).toBe(false);
      expect(JSON.stringify(state)).toBe(before);

      cleanupProviderState(state, 'victim');
      const afterFirst = JSON.stringify(state);
      const second = cleanupProviderState(state, 'victim');
      expect(second.clearedOverrides).toEqual([]);
      expect(second.unlockedRouting).toBe(false);
      expect(second.switchedWorkbuddyActiveSource).toBe(false);
      expect(JSON.stringify(state)).toBe(afterFirst);
    });
  });

  describe('HubStateStore.deleteProvider', () => {
    it('guards protected sources and cleans disk + state for a disabled custom provider', () => {
      const root = makeRoot();
      const store = new HubStateStore({ dataDir: root } as any);
      try {
        expectConfigError(
          () => store.deleteProvider('deepseek'),
          'builtin_provider_protected',
          403,
        );
        expectConfigError(
          () => store.deleteProvider('whatever', { source: 'custom_models' }),
          'custom_models_readonly',
          403,
        );
        expectConfigError(
          () => store.deleteProvider('missing-id'),
          'provider_not_found',
          404,
        );
        expectConfigError(() => store.deleteProvider(''), 'provider_id_required', 400);

        store.addProvider({
          id: 'store-custom',
          label: 'Store Custom',
          kind: 'api',
          apiKey: 'sk-store',
          baseUrl: 'https://api.example.com/v1',
          models: [{ id: 'm', context_window: 4096 }],
        } as any);
        store.setProviderDisabled('store-custom', true);

        expect(readDisabled(root)).toContain('store-custom');

        store.deleteProvider('store-custom');

        const providers = JSON.parse(readFileSync(path.join(root, 'hub', 'providers.json'), 'utf8'));
        expect(providers.providers.find((p: any) => p.id === 'store-custom')).toBeUndefined();
        expect(readDisabled(root)).not.toContain('store-custom');
        expectConfigError(
          () => store.deleteProvider('store-custom'),
          'provider_not_found',
          404,
        );
      } finally {
        (store as any).dispose?.();
      }
    });
  });
});
