import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getProviderModelWhitelist,
  isModelAllowedByWhitelist,
  isProviderDisabled,
  type HubState,
  type ProviderConfig,
} from '../hub/types';
import {
  addProviderToConfigFile,
  ensureHubConfigFiles,
  getEffectiveThinkingMapping,
  getProviderApiKeySlotsPublic,
  getVisibleProviders,
  resolveProviderApiKey,
  resolveProviderApiKeys,
  updateProviderConfigInFile,
} from '../hub/config';
import { applyThinkingLevel } from '../hub/drivers/apiAgent';
import { evaluateProviderReadiness } from '../hub/providerReadiness';
import { resolveRoutingPlan, type RoutingConfigs } from '../hub/routingPlan';
import { ProviderAccountStore } from '../hub/providers/accounts';
import { PROVIDER_IDS } from '../hub/providers/types';
import { acquireIdleCliAccountSlot } from '../hub/execution/qoderTraeExecutor';
import { WorkbuddyProfileLock } from '../hub/workspaceLock';
import { HubStateStore } from '../hub/stateStore';
import { buildOrchestratorWorkerSlots } from '../hub/orchestrator/adapters';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeBaseState(overrides: Partial<HubState> = {}): HubState {
  return {
    version: 1,
    updatedAt: new Date(1_700_000_000_000).toISOString(),
    routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'off', balanceCny: null },
    workbuddy: {
      enabled: false,
      selectedModel: 'workbuddy-default',
      allowAutoModelSwitch: true,
      autoSwitchScope: 'per_task',
      allowedAutoModels: [],
      maxTurns: 10,
      creditFuseLimit: 100,
      officialCredits: null,
      activeTaskSpentCredits: 0,
      expiringSoon: [],
      quotaSource: 'unconfigured',
      lastSyncAt: null,
    },
    providerSettings: {},
    cooldowns: {},
    quotas: {},
    tasks: [],
    ui: { pinnedSlots: [] },
    disabledProviders: [],
    ...overrides,
  };
}

describe('Subject Harness fixes: disabled providers, multi-API/multi-account, and model whitelist', () => {
  it('isProviderDisabled matches case-insensitively and across canonical aliases', () => {
    const state = makeBaseState({
      disabledProviders: ['Qoder-Global', 'wb-cn', 'ds'],
    });
    expect(isProviderDisabled(state, 'qoder-global')).toBe(true);
    expect(isProviderDisabled(state, 'qoder_global')).toBe(true);
    expect(isProviderDisabled(state, 'qoder-intl')).toBe(true);
    expect(isProviderDisabled(state, 'workbuddy-cn')).toBe(true);
    expect(isProviderDisabled(state, 'workbuddy')).toBe(true);
    expect(isProviderDisabled(state, 'deepseek')).toBe(true);
    expect(isProviderDisabled(state, 'openrouter_free')).toBe(false);
  });

  it('buildOrchestratorWorkerSlots respects session-scoped disabledProviders', () => {
    const dataDir = makeTempDir('hub-session-disabled-');
    const hubDir = path.join(dataDir, 'hub');
    ensureHubConfigFiles(hubDir);
    updateProviderConfigInFile(hubDir, 'openrouter_free', { apiKey: 'sk-or-test-1' });
    updateProviderConfigInFile(hubDir, 'google_gemini', { apiKey: 'sk-gm-test-1' });
    const store = new HubStateStore({ dataDir });
    store.setProviderDisabled('openrouter_free', true, 'sess-alpha');

    const globalSlots = buildOrchestratorWorkerSlots({ store });
    expect(globalSlots.some((s) => s.providerId === 'openrouter_free')).toBe(true);

    const sessionSlots = buildOrchestratorWorkerSlots({ store, sessionId: 'sess-alpha' });
    expect(sessionSlots.some((s) => s.providerId === 'openrouter_free')).toBe(false);
    expect(sessionSlots.some((s) => s.providerId === 'google_gemini')).toBe(true);
  });

  it('supports adding, toggling, removing, and resolving multiple API keys for the same provider', () => {
    const dataDir = makeTempDir('hub-multi-api-');
    const hubDir = path.join(dataDir, 'hub');
    ensureHubConfigFiles(hubDir);
    updateProviderConfigInFile(hubDir, 'openrouter_free', { apiKey: 'sk-primary-1' });
    updateProviderConfigInFile(hubDir, 'openrouter_free', {
      addApiKey: { id: 'backup', label: 'Backup Key', apiKey: 'sk-backup-2' },
    });
    const { provider: withTwo } = updateProviderConfigInFile(hubDir, 'openrouter_free', {
      addApiKey: { id: 'third', label: 'Third Key', apiKey: 'sk-third-3' },
    });

    const resolved = resolveProviderApiKeys(withTwo);
    expect(resolved.map((s) => s.id)).toEqual(['default', 'backup', 'third']);
    expect(resolved.map((s) => s.apiKey)).toEqual(['sk-primary-1', 'sk-backup-2', 'sk-third-3']);

    const publicSlots = getProviderApiKeySlotsPublic(withTwo);
    expect(publicSlots).toEqual([
      { id: 'default', label: 'API #1', enabled: true, configured: true, maskedKey: 'sk-p...ry-1', isPrimary: true },
      { id: 'backup', label: 'Backup Key', enabled: true, configured: true, maskedKey: 'sk-...p-2' },
      { id: 'third', label: 'Third Key', enabled: true, configured: true, maskedKey: 'sk-...d-3' },
    ]);
    expect(JSON.stringify(publicSlots)).not.toContain('sk-primary-1');
    expect(JSON.stringify(publicSlots)).not.toContain('sk-backup-2');

    // Auto-numbering when label omitted + rename + safe deletion of legacy primary key
    const { provider: withAutoNum } = updateProviderConfigInFile(hubDir, 'openrouter_free', {
      addApiKey: { apiKey: 'sk-auto-numbered-9999' },
    });
    const autoSlot = getProviderApiKeySlotsPublic(withAutoNum).find((s) => s.maskedKey === 'sk-a...9999');
    expect(autoSlot?.label).toMatch(/^API #\d+$/);

    const { provider: renamedPrimary } = updateProviderConfigInFile(hubDir, 'openrouter_free', {
      renameApiKey: { id: 'default', label: 'Main Prod Key' },
    });
    expect(getProviderApiKeySlotsPublic(renamedPrimary)[0]?.label).toBe('Main Prod Key');

    const { provider: afterRemovePrimary } = updateProviderConfigInFile(hubDir, 'openrouter_free', {
      removeApiKeyId: 'default',
    });
    expect(resolveProviderApiKeys(afterRemovePrimary).map((s) => s.id)).toContain('backup');
    expect(resolveProviderApiKeys(afterRemovePrimary).map((s) => s.id)).not.toContain('default');

    // Restore primary key for remaining assertions below
    updateProviderConfigInFile(hubDir, 'openrouter_free', { apiKey: 'sk-primary-1' });
    updateProviderConfigInFile(hubDir, 'openrouter_free', { removeApiKeyId: autoSlot!.id });

    // Disable 'backup' slot
    const { provider: withDisabled } = updateProviderConfigInFile(hubDir, 'openrouter_free', {
      setApiKeyEnabled: { id: 'backup', enabled: false },
    });
    expect(resolveProviderApiKeys(withDisabled).map((s) => s.id)).toEqual(['default', 'third']);

    // Clear primary key -> resolveProviderApiKey falls back to enabled pool key
    const { provider: poolOnly } = updateProviderConfigInFile(hubDir, 'openrouter_free', {
      apiKey: '',
    });
    expect(resolveProviderApiKey(poolOnly)).toBe('sk-third-3');
    const readiness = evaluateProviderReadiness({ provider: poolOnly });
    expect(readiness.ready).toBe(true);

    // Orchestrator expands multiple enabled keys into independent worker slots
    const store = new HubStateStore({ dataDir });
    updateProviderConfigInFile(hubDir, 'openrouter_free', {
      apiKey: 'sk-primary-1',
    });
    store.reloadConfigs();
    const slots = buildOrchestratorWorkerSlots({ store });
    const orAccounts = new Set(
      slots.filter((s) => s.providerId === 'openrouter_free').map((s) => s.accountKey),
    );
    expect(orAccounts.has('default')).toBe(true);
    expect(orAccounts.has('third')).toBe(true);
    expect(orAccounts.has('backup')).toBe(false);

    // Remove 'third' slot
    const { provider: afterRemove } = updateProviderConfigInFile(hubDir, 'openrouter_free', {
      removeApiKeyId: 'third',
    });
    expect((afterRemove.apiKeys ?? []).map((s) => s.id)).toEqual(['backup']);
  });

  it('supports multiple isolated accounts for WorkBuddy as well as Qoder/Trae and skips cooled-down CLI accounts', () => {
    const hubDir = makeTempDir('hub-multi-cli-');
    const accountStore = new ProviderAccountStore({ hubDir, managedProviderIds: PROVIDER_IDS });

    const wb2 = accountStore.addAccount({
      providerId: 'workbuddy-cn',
      accountId: 'work2',
      label: 'WorkBuddy Account 2',
    });
    expect(wb2.accountKey).toBe('workbuddy:cn:work2');
    const launch = accountStore.getLaunchDescriptor(wb2.accountKey);
    expect(launch?.commandHint).toBe('workbuddy');
    expect(launch?.env.WORKBUDDY_HOME).toContain(path.join('workbuddy-cn', 'work2'));

    // Add two logged-in qoder-global accounts
    const q2 = accountStore.addAccount({
      providerId: 'qoder-global',
      accountId: 'acct2',
      label: 'Qoder Account 2',
    });
    const defDir = path.join(hubDir, 'profiles', 'qoder-global', 'default', '.auth');
    const acct2Dir = path.join(hubDir, 'profiles', 'qoder-global', 'acct2', '.auth');
    fs.mkdirSync(defDir, { recursive: true });
    fs.mkdirSync(acct2Dir, { recursive: true });
    fs.writeFileSync(path.join(defDir, 'user'), 'token-1');
    fs.writeFileSync(path.join(acct2Dir, 'user'), 'token-2');

    const lock = new WorkbuddyProfileLock();
    const nowMs = Date.now();
    const acquired = acquireIdleCliAccountSlot({
      profileLock: lock,
      providerAccounts: accountStore,
      providerId: 'qoder-global',
      taskId: 't-1',
      cooldowns: {
        'qoder-global:account:qoder:global:default': {
          until: new Date(nowMs + 60_000).toISOString(),
        },
      },
      nowMs,
    });
    expect(acquired.ok).toBe(true);
    if (acquired.ok) {
      expect(acquired.accountKey).toBe(q2.accountKey);
      acquired.lease.release();
    }
  });

  it('enforces per-provider model whitelist and skips unavailable models in routingPlan and readiness', () => {
    const provider: ProviderConfig = {
      id: 'opencode-go',
      label: 'OpenCode Go',
      driver: 'api_agent',
      quota_driver: 'rate_limit',
      api_format: 'openai',
      base_url: 'https://api.opencode.test/v1',
      apiKey: 'sk-oc-test',
      models: [
        { id: 'broken-model', context_window: 128000, is_free: true, available: false, unavailableReason: 'Delisted' },
        { id: 'beam-contributor', context_window: 128000, is_free: true },
        { id: 'good-coder', context_window: 128000, is_free: true },
      ],
    };
    const configs: RoutingConfigs = {
      providers: { version: 1, providers: [provider] },
      tiers: {
        version: 1,
        tiers: {
          free_first: { label: 'Free', chain: ['opencode-go'], fallback_on: ['429', '5xx'] },
          free_then_cheap: { label: 'Free then cheap', chain: ['opencode-go'], fallback_on: ['429', '5xx'] },
          cheap_workhorse: { label: 'Cheap', chain: ['opencode-go'], fallback_on: ['429', '5xx'] },
        },
      },
    };
    const state = makeBaseState({
      providerSettings: {
        'opencode-go': {
          modelWhitelist: ['good-coder'],
        },
      },
    });

    expect(getProviderModelWhitelist(state, 'opencode-go')).toEqual(['good-coder']);
    expect(isModelAllowedByWhitelist(state, 'opencode-go', 'good-coder')).toBe(true);
    expect(isModelAllowedByWhitelist(state, 'opencode-go', 'beam-contributor')).toBe(false);

    const plan = resolveRoutingPlan(
      {
        channel: 'hub_mcp',
        tool: 'offload_fast_task',
        estimatedTokens: 1000,
        visibleProviderIds: new Set(['opencode-go']),
      },
      state,
      configs,
    );
    expect(plan.allowed).toBe(true);
    expect(plan.candidates.map((c) => c.model.id)).toEqual(['good-coder']);
    expect(plan.decisionMeta.skipped.some((s) => s.nodeKey === 'opencode-go:broken-model' && s.reason === 'model_unavailable')).toBe(true);
    expect(plan.decisionMeta.skipped.some((s) => s.nodeKey === 'opencode-go:beam-contributor' && s.reason === 'not_in_model_whitelist')).toBe(true);

    // Readiness blocks provider if whitelist matches only unavailable or missing models
    const blockedReadiness = evaluateProviderReadiness({
      provider,
      modelWhitelist: ['broken-model'],
    });
    expect(blockedReadiness.ready).toBe(false);
    expect(blockedReadiness.blockReason).toBe('all_models_unavailable');
  });

  it('enables thinking level for OpenCode by default and supports editing thinking_level/thinking_mapping in providers.json', () => {
    const dataDir = makeTempDir('hub-opencode-thinking-');
    const hubDir = path.join(dataDir, 'hub');
    ensureHubConfigFiles(hubDir);

    const { providers: afterAdd, provider: added } = addProviderToConfigFile(hubDir, {
      id: 'opencode-go',
      label: 'OpenCode Go',
      kind: 'api',
      baseUrl: 'https://opencode.ai/inference/go/v1',
      apiKey: 'sk-oc-test',
      defaultModel: 'good-coder',
    });

    // OpenCode automatically gets reasoning_effort thinking_mapping even when omitted in providers.json
    const mapping = getEffectiveThinkingMapping(added);
    expect(mapping?.kind).toBe('field');
    const bodyHigh: Record<string, unknown> = {};
    applyThinkingLevel(mapping, 'high', bodyHigh, 'good-coder', 'openai');
    expect(bodyHigh.reasoning_effort).toBe('high');
    const bodyOff: Record<string, unknown> = {};
    applyThinkingLevel(mapping, 'off', bodyOff, 'good-coder', 'openai');
    expect('reasoning_effort' in bodyOff).toBe(false);

    const visibleBefore = getVisibleProviders(afterAdd).find((p) => p.id === 'opencode-go');
    expect(visibleBefore?.thinkingKinds).toBe('field');

    // Persisting thinkingLevel & custom thinkingMapping in providers.json
    const { providers: afterPatch, provider: patched } = updateProviderConfigInFile(
      hubDir,
      'opencode-go',
      {
        thinkingLevel: 'medium',
        thinkingMapping: {
          kind: 'field',
          field: 'reasoning_effort',
          map: { off: 'none', low: 'low', medium: 'medium', high: 'high' },
        },
      },
    );
    expect(patched.thinking_level).toBe('medium');
    const visibleAfter = getVisibleProviders(afterPatch).find((p) => p.id === 'opencode-go');
    expect(visibleAfter?.defaultThinkingLevel).toBe('medium');
    expect(visibleAfter?.thinkingKinds).toBe('field');

    // Explicit { kind: 'none' } in providers.json disables thinking even for OpenCode
    const { providers: afterDisable } = updateProviderConfigInFile(hubDir, 'opencode-go', {
      thinkingLevel: null,
      thinkingMapping: { kind: 'none' },
    });
    const visibleDisabled = getVisibleProviders(afterDisable).find((p) => p.id === 'opencode-go');
    expect(visibleDisabled?.defaultThinkingLevel).toBeUndefined();
    expect(visibleDisabled?.thinkingKinds).toBe('none');
  });

  it('auto-treats unauthenticated CLI and keyless remote API providers as not ready / unconfigured', () => {
    const qoder: ProviderConfig = {
      id: 'qoder-global',
      label: 'Qoder Global',
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
      models: [{ id: 'auto', context_window: 200000 }],
    };
    const readinessUnlogged = evaluateProviderReadiness({
      provider: qoder,
      providerCheckins: {
        'qoder-global': { loggedIn: false, loginStatus: 'missing' },
      },
    });
    expect(readinessUnlogged.ready).toBe(false);
    expect(readinessUnlogged.blockReason).toBe('not_logged_in');

    const readinessLogged = evaluateProviderReadiness({
      provider: qoder,
      providerCheckins: {
        'qoder-global': { loggedIn: true, loginStatus: 'logged_in' },
      },
    });
    expect(readinessLogged.ready).toBe(true);

    // getVisibleProviders marks Qoder/Trae as configured: false when isCliLoggedIn returns false
    const visibleNotLogged = getVisibleProviders(
      { version: 1, providers: [qoder] },
      {
        resolveCliBinary: () => ({ available: true }),
        isCliLoggedIn: () => false,
      },
    ).find((p) => p.id === 'qoder-global');
    expect(visibleNotLogged?.configured).toBe(false);

    const visibleLogged = getVisibleProviders(
      { version: 1, providers: [qoder] },
      {
        resolveCliBinary: () => ({ available: true }),
        isCliLoggedIn: () => true,
      },
    ).find((p) => p.id === 'qoder-global');
    expect(visibleLogged?.configured).toBe(true);

    // Remote API without API key is blocked as missing_api_key
    const remoteNoKey: ProviderConfig = {
      id: 'openrouter_free',
      label: 'OpenRouter',
      driver: 'api_agent',
      quota_driver: 'rate_limit',
      base_url: 'https://openrouter.ai/api/v1',
      models: [{ id: 'qwen/qwen-2.5-72b-instruct:free', context_window: 32768, is_free: true }],
    };
    const remoteReadiness = evaluateProviderReadiness({ provider: remoteNoKey });
    expect(remoteReadiness.ready).toBe(false);
    expect(remoteReadiness.blockReason).toBe('missing_api_key');
  });

  it('persists adaptive concurrency memory and reduces worker maxConcurrency after concurrent errors', () => {
    const dataDir = makeTempDir('hub-concurrency-mem-');
    const hubDir = path.join(dataDir, 'hub');
    ensureHubConfigFiles(hubDir);
    updateProviderConfigInFile(hubDir, 'openrouter_free', { apiKey: 'sk-or-conc-1' });
    const store = new HubStateStore({ dataDir });

    // Before any concurrent error, worker uses defaultMaxConcurrency=4
    const initialSlots = buildOrchestratorWorkerSlots({ store, defaultMaxConcurrency: 4 });
    const initialOr = initialSlots.find((s) => s.providerId === 'openrouter_free');
    expect(initialOr?.maxConcurrency).toBe(4);

    // Concurrent error at 4 in-flight -> reduces cap to 3
    expect(store.recordProviderConcurrencyError('openrouter_free', 4, '429')).toBe(3);
    expect(store.getLearnedMaxConcurrency('openrouter_free')).toBe(3);

    // Another error at 3 -> reduces to 2
    expect(store.recordProviderConcurrencyError('openrouter_free', 3, '429')).toBe(2);

    // Reload store from disk -> learned cap persists
    const reloaded = new HubStateStore({ dataDir });
    expect(reloaded.getLearnedMaxConcurrency('openrouter_free')).toBe(2);
    const cappedSlots = buildOrchestratorWorkerSlots({ store: reloaded, defaultMaxConcurrency: 4 });
    const cappedOr = cappedSlots.find((s) => s.providerId === 'openrouter_free');
    expect(cappedOr?.maxConcurrency).toBe(2);

    // Floor at 1
    expect(reloaded.recordProviderConcurrencyError('openrouter_free', 2, '429')).toBe(1);
    expect(reloaded.recordProviderConcurrencyError('openrouter_free', 1, '429')).toBe(1);
  });
});
