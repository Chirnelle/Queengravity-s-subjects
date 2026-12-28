import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  acknowledgeProviderAlerts,
  buildFailureDiagnosticsReport,
  classifyProviderFailure,
  DEFAULT_DAILY_QUOTA_SEC,
  DEFAULT_RATE_LIMIT_SEC,
  DEFAULT_WEEKLY_QUOTA_SEC,
  evaluateProviderPreflight,
  getEffectiveProviderAvailability,
  isBusyOccupancyError,
  isExclusiveProvider,
  isProviderBusyInTasks,
  isProviderUnavailable,
  markProviderAvailable,
  markProviderUnavailable,
  MODEL_UNAVAILABLE_COOLDOWN_SEC,
  RECENTLY_HEALTHY_RETRY_SEC,
  TRANSIENT_BACKOFF_SEC,
  wasProviderRecentlyHealthy,
} from '../hub/providerAvailability';
import { evaluateProviderReadiness } from '../hub/providerReadiness';
import { isUnsupportedSubagentModel } from '../hub/routingPlan';
import {
  createOrchestratorService,
  nonRoutableWorkersFromProviders,
  partitionWorkerSlotsByReadiness,
} from '../hub/orchestrator/adapters';
import type { WorkerSlot } from '../hub/orchestrator/types';
import type { HubState, ProviderConfig, VisibleProviderSummary } from '../hub/types';
import type { HubPublicSnapshot, ProviderAvailabilityRecord } from '../hud/types';
import { renderUnavailableProvidersBanner } from '../hud/overviewPanel';
import { renderProviderAvailabilityNotice } from '../hud/providerCards';
// @ts-expect-error ESM plugin hook script
import { evaluatePreInvocation } from '../../plugin/antigravity-subagent-hub/scripts/subagent-reminder-hook.mjs';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ProviderAvailabilityLedger (Phase 1-3)', () => {
  it('classifies membership, login, credits, quota, rate limit, and escalating transient backoff (5m->15m->30m->60m)', () => {
    expect(classifyProviderFailure('Trae CLI is Pro membership only').reason).toBe('membership_required');
    expect(classifyProviderFailure('Error: user not logged in (401)').reason).toBe('not_logged_in');
    expect(classifyProviderFailure('[1113] 余额不足或无可用资源包').reason).toBe('no_credits');

    const daily = classifyProviderFailure('Daily usage limit exceeded');
    expect(daily.reason).toBe('quota_exhausted');
    expect(daily.recoverAfterSec).toBe(DEFAULT_DAILY_QUOTA_SEC);

    const weekly = classifyProviderFailure('Weekly quota exhausted');
    expect(weekly.reason).toBe('quota_exhausted');
    expect(weekly.recoverAfterSec).toBe(DEFAULT_WEEKLY_QUOTA_SEC);

    const rl = classifyProviderFailure('HTTP 429 Too Many Requests');
    expect(rl.reason).toBe('rate_limited');
    expect(rl.recoverAfterSec).toBe(DEFAULT_RATE_LIMIT_SEC);

    // Escalating transient backoff: 5m -> 15m -> 30m -> 60m
    expect(classifyProviderFailure('spawn crashed', { priorFailureCount: 0 }).recoverAfterSec).toBe(TRANSIENT_BACKOFF_SEC[0]);
    expect(classifyProviderFailure('spawn crashed', { priorFailureCount: 1 }).recoverAfterSec).toBe(TRANSIENT_BACKOFF_SEC[1]);
    expect(classifyProviderFailure('spawn crashed', { priorFailureCount: 2 }).recoverAfterSec).toBe(TRANSIENT_BACKOFF_SEC[2]);
    expect(classifyProviderFailure('spawn crashed', { priorFailureCount: 3 }).recoverAfterSec).toBe(TRANSIENT_BACKOFF_SEC[3]);
    expect(classifyProviderFailure('spawn crashed', { priorFailureCount: 8 }).recoverAfterSec).toBe(TRANSIENT_BACKOFF_SEC[3]);
  });

  it('auto-recovers timed unavailability into probing once recoverAt passes and supports preflight checks', () => {
    const map: Record<string, ProviderAvailabilityRecord> = {};
    const t0 = Date.parse('2026-12-27T12:00:00Z');
    markProviderUnavailable(
      map,
      { providerId: 'google_ai_studio', reason: 'rate_limited', recoverAfterSec: 600, detail: 'HTTP 429' },
      t0,
    );
    expect(isProviderUnavailable('google_ai_studio', map, t0 + 300_000)).toBe(true);
    // Once 10m expires, status becomes 'probing' (no longer unavailable -> auto-recovers)
    const eff = getEffectiveProviderAvailability('google_ai_studio', map, t0 + 601_000);
    expect(eff?.status).toBe('probing');
    expect(isProviderUnavailable('google_ai_studio', map, t0 + 601_000)).toBe(false);

    // Preflight catches unlogged-in WorkBuddy and 0-balance DeepSeek
    const wbCheck = evaluateProviderPreflight(
      'workbuddy-intl',
      {
        workbuddySources: {
          'workbuddy-intl': { loggedIn: false, auth: { state: 'disconnected' } },
        } as never,
      },
      t0,
    );
    expect(wbCheck.unavailable).toBe(true);
    expect(wbCheck.reason).toBe('not_logged_in');

    const dsCheck = evaluateProviderPreflight('deepseek', { deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: -0.05 } }, t0);
    expect(dsCheck.unavailable).toBe(true);
    expect(dsCheck.reason).toBe('no_credits');
  });

  it('acknowledging hides Overview yellow banner while keeping provider detail notice until resolved', () => {
    const map: Record<string, ProviderAvailabilityRecord> = {};
    const t0 = Date.parse('2026-12-27T12:00:00Z');
    markProviderUnavailable(
      map,
      { providerId: 'qoder-cn', reason: 'not_logged_in', detail: 'Qoder CN not logged in' },
      t0,
    );
    markProviderUnavailable(
      map,
      { providerId: 'trae-cn', reason: 'membership_required', detail: 'Trae CLI Pro only' },
      t0,
    );

    const snap = { state: { providerAvailability: map } } as unknown as HubPublicSnapshot;
    const bannerBefore = renderUnavailableProvidersBanner(snap, t0 + 1000);
    expect(bannerBefore).toContain('data-agy-unavail-banner="1"');
    expect(bannerBefore).toContain('未登录');
    expect(bannerBefore).toContain('需会员');

    const noticeBefore = renderProviderAvailabilityNotice('qoder-cn', snap, t0 + 1000);
    expect(noticeBefore).toContain('data-agy-provider-status-notice="1"');
    expect(noticeBefore).toContain('立即重检');

    // User acknowledges banner
    expect(acknowledgeProviderAlerts(map, undefined, t0 + 5000)).toBe(2);
    expect(renderUnavailableProvidersBanner(snap, t0 + 6000)).toBe('');
    // Provider detail page STILL shows notice until actually resolved
    expect(renderProviderAvailabilityNotice('qoder-cn', snap, t0 + 6000)).toContain('data-agy-provider-status-notice="1"');

    // Once resolved, provider detail notice disappears
    expect(markProviderAvailable(map, 'qoder-cn')).toBe(true);
    expect(renderProviderAvailabilityNotice('qoder-cn', snap, t0 + 7000)).toBe('');
  });

  it('builds structured diagnostics for hub_diagnose_failures and hides unavailable providers in PreInvocation hook', () => {
    const map: Record<string, ProviderAvailabilityRecord> = {};
    const t0 = Date.parse('2026-12-27T12:00:00Z');
    markProviderUnavailable(
      map,
      { providerId: 'qoder-cn', reason: 'not_logged_in', detail: 'Qoder CN not logged in' },
      t0,
    );

    const report = buildFailureDiagnosticsReport(
      { providerAvailability: map },
      [
        {
          taskId: 't-fail-1',
          provider: 'zhipu',
          model: 'glm-4.5',
          status: 'failed',
          error: '[1113] 无可用资源包',
        } as never,
      ],
      { nowMs: t0 + 1000 },
    );
    expect(report.ok).toBe(true);
    expect(report.unavailableCount).toBe(1);
    expect(report.unavailableProviders[0].providerId).toBe('qoder-cn');
    expect(report.recentFailures[0].reason).toBe('no_credits');

    // PreInvocation hook excludes unavailable qoder-cn from Free Workers Ready
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-avail-hook-'));
    tempDirs.push(dir);
    const hubDir = path.join(dir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    fs.writeFileSync(
      path.join(hubDir, 'hub-state.json'),
      JSON.stringify({ architecture: { mode: 'demiurge' }, providerAvailability: map }),
    );
    fs.writeFileSync(
      path.join(hubDir, 'providers.json'),
      JSON.stringify({
        version: 1,
        providers: [
          { id: 'qoder-cn', models: [{ id: 'DeepSeek-Flash' }] },
          { id: 'freeai_free', models: [{ id: 'auto/coding:free', is_free: true }] },
        ],
      }),
    );
    const out = evaluatePreInvocation({ conversationId: 'conv-avail' }, { dataDir: dir, now: t0 + 2000 });
    expect(out.injectSteps?.[0]?.systemMessage?.systemMessage).toContain('Free Workers Ready: 1 (freeai_free)');
    expect(out.injectSteps?.[0]?.systemMessage?.systemMessage).not.toContain('qoder-cn');
  });

  it('prevents exclusive busy occupancy from triggering long cooldown, grants retry grace to recently healthy providers, and filters allam-2-7b', () => {
    expect(isBusyOccupancyError('CHANNEL_BUSY: worker already running')).toBe(true);
    expect(isExclusiveProvider('qoder-cn', 'cli_subagent')).toBe(true);
    expect(isExclusiveProvider('google_ai_studio', 'api_agent')).toBe(false);

    const runningTasks = [{ taskId: 't-run', provider: 'qoder-cn', status: 'running' } as never];
    expect(isProviderBusyInTasks('qoder-cn', runningTasks)).toBe(true);
    // Once task stops, exclusive provider is immediately open again
    const finishedTasks = [{ taskId: 't-run', provider: 'qoder-cn', status: 'completed', endedAt: '2026-12-27T12:00:00Z' } as never];
    expect(isProviderBusyInTasks('qoder-cn', finishedTasks)).toBe(false);

    const nowMs = Date.parse('2026-12-27T12:05:00Z');
    expect(wasProviderRecentlyHealthy('qoder-cn', finishedTasks, nowMs)).toBe(true);
    // Recently healthy provider gets short 15s retry grace for first 2 transient failures before escalating to 5m+
    expect(classifyProviderFailure('network glitch', { priorFailureCount: 0, recentlyHealthy: true }).recoverAfterSec).toBe(RECENTLY_HEALTHY_RETRY_SEC);
    expect(classifyProviderFailure('network glitch', { priorFailureCount: 1, recentlyHealthy: true }).recoverAfterSec).toBe(RECENTLY_HEALTHY_RETRY_SEC);
    expect(classifyProviderFailure('network glitch', { priorFailureCount: 2, recentlyHealthy: true }).recoverAfterSec).toBe(TRANSIENT_BACKOFF_SEC[0]);

    // Non-tool-calling Groq models (allam-2-7b, orpheus) are filtered out
    expect(isUnsupportedSubagentModel('groq_free', { id: 'allam-2-7b' })).toBeTruthy();
    expect(isUnsupportedSubagentModel('groq_free', { id: 'canopylabs/orpheus-v1-english' })).toBeTruthy();
    expect(isUnsupportedSubagentModel('groq_free', { id: 'openai/gpt-oss-120b' })).toBeNull();
  });

  it('classifies HTTP 404 delisted/no-longer-free models as model_unavailable with a long cooldown instead of a short transient failure', () => {
    const openrouter = classifyProviderFailure(
      new Error('HTTP 404: This model is unavailable for free. The paid version is available now.'),
      { fallbackKind: '503', priorFailureCount: 0, recentlyHealthy: true },
    );
    expect(openrouter.reason as string).toBe('model_unavailable');
    expect(openrouter.reason).not.toBe('transient_failure');
    expect(openrouter.recoverAfterSec).toBe(MODEL_UNAVAILABLE_COOLDOWN_SEC);
    expect(openrouter.recoverAfterSec).toBeGreaterThanOrEqual(6 * 60 * 60);
    expect(openrouter.errorCode).toBe('MODEL_UNAVAILABLE');
    expect(openrouter.actionHint).toMatch(/更换|移除/);
    expect(openrouter.detail).toContain('unavailable for free');

    const notFound = classifyProviderFailure({ status: 404, message: 'HTTP 404: model not found' }, { fallbackKind: '503' });
    expect(notFound.reason as string).toBe('model_unavailable');
    expect(notFound.recoverAfterSec).toBe(MODEL_UNAVAILABLE_COOLDOWN_SEC);

    const shortRetry = classifyProviderFailure('HTTP 404: model `foo` is no longer available', {
      fallbackKind: '503',
      retryAfterSec: 60,
    });
    expect(shortRetry.reason as string).toBe('model_unavailable');
    expect(shortRetry.recoverAfterSec).toBe(MODEL_UNAVAILABLE_COOLDOWN_SEC);

    // A generic 404 without delisted-model semantics still falls back to transient behavior.
    expect(classifyProviderFailure('HTTP 404', { fallbackKind: '503' }).reason).toBe('transient_failure');
  });
});

describe('ProviderReadiness single source of truth (W1-E)', () => {
  const t0 = Date.parse('2026-12-28T00:00:00Z');
  const models = [
    { id: 'model-a', is_free: true },
    { id: 'model-b', is_free: true },
  ];

  it('follows precedence: disabled -> unavailable -> workbuddy login -> models -> cooldown -> api key', () => {
    expect(
      evaluateProviderReadiness({
        provider: { id: 'openrouter_free', driver: 'api_agent', base_url: 'https://openrouter.ai/api/v1', models: [] },
        disabledProviders: ['OpenRouter_Free'],
        availability: { openrouter_free: { status: 'unavailable', recoverAt: new Date(t0 + 60_000).toISOString() } },
        nowMs: t0,
      }),
    ).toMatchObject({ providerId: 'openrouter_free', ready: false, blockReason: 'disabled' });

    const google = {
      id: 'google_ai_studio',
      driver: 'api_agent',
      base_url: 'https://generativelanguage.googleapis.com/v1beta',
      apiKeyEnc: 'dpapi:key',
      models,
    };
    expect(
      evaluateProviderReadiness({
        provider: google,
        availability: { google_ai_studio: { status: 'unavailable', recoverAt: new Date(t0 + 60_000).toISOString() } },
        nowMs: t0,
      }).blockReason,
    ).toBe('unavailable');
    // Expired recoverAt auto-recovers.
    expect(
      evaluateProviderReadiness({
        provider: google,
        availability: { google_ai_studio: { status: 'unavailable', recoverAt: new Date(t0 - 1).toISOString() } },
        nowMs: t0,
      }),
    ).toEqual({ providerId: 'google_ai_studio', ready: true });
  });

  it('requires WorkBuddy sources to be enabled, logged in, and not disconnected', () => {
    const wbProvider = { id: 'workbuddy-intl', driver: 'cli_subagent', models: [{ id: 'Fast', available: true }] };
    expect(
      evaluateProviderReadiness({
        provider: wbProvider,
        workbuddySources: { 'workbuddy-intl': { enabled: true, loggedIn: false, auth: { state: 'disconnected' } } },
        nowMs: t0,
      }),
    ).toMatchObject({ providerId: 'workbuddy-intl', ready: false, blockReason: 'not_logged_in' });
    expect(
      evaluateProviderReadiness({
        provider: wbProvider,
        workbuddySources: { 'workbuddy-intl': { enabled: false, loggedIn: true, auth: { state: 'connected_verified' } } },
        nowMs: t0,
      }).blockReason,
    ).toBe('not_logged_in');
    expect(
      evaluateProviderReadiness({
        provider: wbProvider,
        workbuddySources: { 'workbuddy-intl': { enabled: true, loggedIn: true, auth: { state: 'connected_verified' } } },
        nowMs: t0,
      }),
    ).toEqual({ providerId: 'workbuddy-intl', ready: true });
    // Missing source cannot satisfy loggedIn === true.
    expect(evaluateProviderReadiness({ provider: wbProvider, nowMs: t0 }).blockReason).toBe('not_logged_in');
  });

  it('detects no_models, all_models_unavailable, wildcard cooldown, and all-model cooldown', () => {
    expect(
      evaluateProviderReadiness({
        provider: { id: 'qwen', driver: 'api_agent', base_url: 'http://127.0.0.1:8080/v1', models: [] },
        nowMs: t0,
      }).blockReason,
    ).toBe('no_models');
    expect(
      evaluateProviderReadiness({
        provider: {
          id: 'qwen',
          driver: 'api_agent',
          base_url: 'http://127.0.0.1:8080/v1',
          models: [
            { id: 'Qwen', available: false },
            { id: 'Qwen2', available: false },
          ],
        },
        nowMs: t0,
      }).blockReason,
    ).toBe('all_models_unavailable');
    expect(
      evaluateProviderReadiness({
        provider: {
          id: 'qwen',
          driver: 'api_agent',
          base_url: 'http://127.0.0.1:8080/v1',
          models: [
            { id: 'Qwen', available: false },
            { id: 'Qwen2', available: true },
          ],
        },
        nowMs: t0,
      }),
    ).toEqual({ providerId: 'qwen', ready: true });

    const provider = {
      id: 'freeai_free',
      driver: 'api_agent',
      base_url: 'https://www.freeai.com/api/v1',
      apiKeyEnc: 'dpapi:key',
      models,
    };
    expect(
      evaluateProviderReadiness({
        provider,
        cooldowns: { 'freeai_free:*': { until: new Date(t0 + 60_000).toISOString() } },
        nowMs: t0,
      }).blockReason,
    ).toBe('provider_cooldown');
    expect(
      evaluateProviderReadiness({
        provider,
        cooldowns: { 'freeai_free:*': { until: new Date(t0 - 60_000).toISOString() } },
        nowMs: t0,
      }),
    ).toEqual({ providerId: 'freeai_free', ready: true });

    expect(
      evaluateProviderReadiness({
        provider,
        cooldowns: {
          'freeai_free:model-a': { until: t0 + 60_000 },
          'freeai_free:model-b': { expiresAt: new Date(t0 + 120_000).toISOString() },
        },
        nowMs: t0,
      }).blockReason,
    ).toBe('provider_cooldown');
    // Only one of two models cooling down keeps the provider ready.
    expect(
      evaluateProviderReadiness({
        provider,
        cooldowns: { 'freeai_free:model-a': { until: t0 + 60_000 } },
        nowMs: t0,
      }).ready,
    ).toBe(true);
  });

  it('requires API keys for remote api_agent providers but allows localhost and keyless whitelist', () => {
    expect(
      evaluateProviderReadiness({
        provider: { id: 'freeai_free', driver: 'api_agent', base_url: 'https://www.freeai.com/api/v1', models },
        nowMs: t0,
      }).blockReason,
    ).toBe('missing_api_key');
    expect(
      evaluateProviderReadiness({
        provider: { id: 'freeai_free', driver: 'api_agent', base_url: 'https://www.freeai.com/api/v1', api_key: 'sk-live', models },
        nowMs: t0,
      }),
    ).toEqual({ providerId: 'freeai_free', ready: true });
    expect(
      evaluateProviderReadiness({
        provider: { id: 'qwen', driver: 'api_agent', base_url: 'http://localhost:8080/v1', models },
        nowMs: t0,
      }),
    ).toEqual({ providerId: 'qwen', ready: true });
    expect(
      evaluateProviderReadiness({
        provider: { id: 'opencode', driver: 'api_agent', base_url: 'https://opencode.ai/inference/openai/v1', models },
        nowMs: t0,
      }),
    ).toEqual({ providerId: 'opencode', ready: true });
    // Missing driver (minimal fixtures) is not key-gated.
    expect(
      evaluateProviderReadiness({
        provider: { id: 'qoder-cn', models: [{ id: 'DeepSeek-Flash' }] },
        nowMs: t0,
      }),
    ).toEqual({ providerId: 'qoder-cn', ready: true });
  });
});

describe('get_worker_capabilities readiness truth source (W3-INT)', () => {
  const t0 = Date.parse('2026-12-28T00:00:00Z');
  const baseState = (overrides: Record<string, unknown> = {}) =>
    ({
      routing: { allowAgentPickEngine: false, lockedTarget: 'auto' },
      architecture: { mode: 'demiurge' },
      peerReview: null,
      providerPriority: { enabled: false, order: [] },
      disabledProviders: [],
      providerAvailability: {},
      cooldowns: {},
      workbuddySources: {},
      ...overrides,
    }) as unknown as HubState;

  const provider = (id: string, extra: Partial<ProviderConfig> = {}): ProviderConfig =>
    ({
      id,
      driver: 'api_agent',
      quota_driver: 'rate_limit',
      base_url: 'https://api.example.com/v1',
      models: [{ id: 'm1' }],
      ...extra,
    }) as ProviderConfig;

  const slot = (providerId: string, extra: Partial<WorkerSlot> = {}): WorkerSlot => ({
    workerId: `w-${providerId}`,
    providerId,
    accountKey: 'default',
    tier: 'tier_standard',
    maxConcurrency: 1,
    inFlight: 0,
    state: 'IDLE',
    routable: true,
    ...extra,
  });

  it('moves disconnected, keyless, and cooled-down worker slots into nonRoutableWorkers with blockReason', () => {
    const wb = provider('workbuddy-cn', {
      driver: 'cli_subagent',
      base_url: undefined,
      workbuddySource: 'cn',
      models: [{ id: 'cn-free', is_free: true }],
    });
    const keyless = provider('relay_no_key');
    const cooled = provider('cool_prov', { apiKeyEnc: 'dpapi:key' });
    const ready = provider('ready_prov', { apiKeyEnc: 'dpapi:key' });
    const state = baseState({
      workbuddySources: {
        'workbuddy-cn': { enabled: true, loggedIn: false, auth: { state: 'disconnected' } },
      },
      cooldowns: { 'cool_prov:*': { until: new Date(t0 + 60_000).toISOString(), reason: '429' } },
    });
    const pool = partitionWorkerSlotsByReadiness(
      [slot('wb-cn:default'), slot('relay_no_key'), slot('cool_prov'), slot('ready_prov')],
      { state, providers: [wb, keyless, cooled, ready], nowMs: t0 },
    );
    expect(pool.workers.map((w) => w.providerId)).toEqual(['ready_prov']);
    const byProvider = Object.fromEntries(pool.nonRoutableWorkers.map((w) => [w.providerId, w]));
    expect(byProvider['wb-cn:default']).toMatchObject({ routable: false, blockReason: 'not_logged_in' });
    expect(byProvider.relay_no_key).toMatchObject({ routable: false, blockReason: 'missing_api_key' });
    expect(byProvider.cool_prov).toMatchObject({ routable: false, blockReason: 'provider_cooldown' });
    expect(byProvider.cool_prov.detail).toContain('cooldown');
  });

  it('reports blocked providers that never produced slots (disconnected WorkBuddy / unkeyed / cooldown)', () => {
    const wb = provider('workbuddy-cn', {
      driver: 'cli_subagent',
      base_url: undefined,
      workbuddySource: 'cn',
      models: [{ id: 'cn-free', is_free: true }],
    });
    const wbIntl = provider('workbuddy-intl', {
      driver: 'cli_subagent',
      base_url: undefined,
      workbuddySource: 'intl',
      models: [{ id: 'intl-free', is_free: true }],
    });
    const keyless = provider('relay_no_key');
    const cooled = provider('cool_prov', { apiKeyEnc: 'dpapi:key' });
    const ready = provider('ready_prov', { apiKeyEnc: 'dpapi:key' });
    const visible = [
      { id: 'workbuddy-cn', label: 'WorkBuddy CN', driver: 'cli_subagent', configured: true, models: wb.models, hasApiKey: false },
      { id: 'workbuddy-intl', label: 'WorkBuddy INTL', driver: 'cli_subagent', configured: true, models: wbIntl.models, hasApiKey: false },
      { id: 'relay_no_key', label: 'Relay No Key', driver: 'api_agent', configured: false, models: keyless.models, hasApiKey: false, baseUrl: keyless.base_url },
      { id: 'cool_prov', label: 'Cooled', driver: 'api_agent', configured: true, models: cooled.models, hasApiKey: true, baseUrl: cooled.base_url },
      { id: 'ready_prov', label: 'Ready', driver: 'api_agent', configured: true, models: ready.models, hasApiKey: true, baseUrl: ready.base_url },
    ] as unknown as VisibleProviderSummary[];
    const state = baseState({
      workbuddySources: {
        'workbuddy-cn': { enabled: true, loggedIn: false, auth: { state: 'disconnected' } },
        'workbuddy-intl': { enabled: true, loggedIn: true, auth: { state: 'connected_verified' } },
      },
      // Bare providerId cooldown keys count as provider-wide cooldown.
      cooldowns: { cool_prov: { until: t0 + 60_000, reason: '429' } },
    });
    const blocked = nonRoutableWorkersFromProviders({
      state,
      providers: [wb, wbIntl, keyless, cooled, ready],
      visibleProviders: visible,
      representedProviderIds: new Set(['ready_prov']),
      nowMs: t0,
    });
    const byProvider = Object.fromEntries(blocked.map((w) => [w.providerId, w]));
    expect(byProvider['workbuddy-cn']).toMatchObject({ routable: false, blockReason: 'not_logged_in' });
    expect(byProvider['workbuddy-intl']).toBeUndefined();
    expect(byProvider['relay_no_key']).toMatchObject({ routable: false, blockReason: 'missing_api_key' });
    expect(byProvider['cool_prov']).toMatchObject({ routable: false, blockReason: 'provider_cooldown' });
    expect(byProvider['ready_prov']).toBeUndefined();
  });

  it('getCapabilities partitions live slots and marks cooldown slot states with provider_cooldown', () => {
    const ready = provider('ready_prov', { apiKeyEnc: 'dpapi:key' });
    const keyless = provider('relay_no_key');
    const state = baseState();
    const fakeStore = {
      getState: () => state,
      getEffectiveState: () => state,
      getConfigs: () => ({
        providers: { version: 1, providers: [ready, keyless] },
        tiers: { version: 1, tiers: {} },
      }),
      getVisibleProviders: () => [],
    } as any;
    const service = createOrchestratorService({
      store: fakeStore,
      tasks: {} as any,
      workerSlots: [
        slot('ready_prov'),
        slot('relay_no_key'),
        slot('ready_prov', { workerId: 'w-cooled', state: 'COOLDOWN_429', lastErrorCode: 'HTTP_429' }),
      ],
      now: () => t0,
    });
    const caps = service.getCapabilities();
    expect(caps.workerCount).toBe(1);
    expect(caps.workers.map((w) => w.workerId)).toEqual(['w-ready_prov']);
    expect(caps.tiers).toMatchObject({ tier_standard: 1, tier_reasoning: 0, tier_fast: 0 });
    const byId = Object.fromEntries(caps.nonRoutableWorkers.map((w) => [w.workerId, w]));
    expect(byId['w-relay_no_key']).toMatchObject({ routable: false, blockReason: 'missing_api_key' });
    expect(byId['w-cooled']).toMatchObject({ routable: false, blockReason: 'provider_cooldown' });
  });
});
