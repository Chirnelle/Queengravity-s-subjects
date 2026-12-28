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
  RECENTLY_HEALTHY_RETRY_SEC,
  TRANSIENT_BACKOFF_SEC,
  wasProviderRecentlyHealthy,
} from '../hub/providerAvailability';
import { isUnsupportedSubagentModel } from '../hub/routingPlan';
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
});
