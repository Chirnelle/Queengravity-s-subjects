/**
 * REQ-054 Ticket 05 — HUD +group modal eligibility badges and batch dispatch UI.
 */
import { describe, expect, it } from 'vitest';
import { renderOverviewPanel } from '../hud/overviewPanel';
import type {
  GroupJobSnapshot,
  HubPublicSnapshot,
  ProviderEligibility,
  ProviderEligibilityReason,
  ProviderGroupRuntimeSnapshot,
  VisibleProviderSummary,
} from '../hud/types';

function provider(id: string, overrides: Partial<VisibleProviderSummary> = {}): VisibleProviderSummary {
  return {
    id,
    label: id,
    driver: 'api_agent',
    quota_driver: 'api',
    configured: true,
    models: [],
    thinkingKinds: 'none',
    hasApiKey: true,
    ...overrides,
  } as VisibleProviderSummary;
}

function eligibility(
  providerId: string,
  reason: ProviderEligibilityReason,
  eligible: boolean,
): ProviderEligibility {
  return {
    providerId,
    eligible,
    reason,
    tierTag: 'free_api',
    effectiveMaxConcurrency: 1,
  };
}

function job(overrides: Partial<GroupJobSnapshot> = {}): GroupJobSnapshot {
  return {
    jobId: 'grp_job_1',
    groupId: 'free-pool',
    status: 'running',
    total: 4,
    done: 2,
    failed: 0,
    byProvider: {},
    inFlightByProvider: {},
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function makeSnapshot(
  providers: VisibleProviderSummary[],
  runtime?: ProviderGroupRuntimeSnapshot,
): HubPublicSnapshot {
  return {
    providers,
    state: {
      disabledProviders: [],
      providerGroups: {
        'free-pool': {
          id: 'free-pool',
          name: 'free-pool',
          providerIds: providers.map((p) => p.id),
          enabled: true,
          taskScope: 'readonly_and_simple',
          autoBalance: true,
        },
      },
    },
    ...(runtime ? { providerGroupRuntime: runtime } : {}),
  } as unknown as HubPublicSnapshot;
}

describe('REQ-054 Ticket 05 — HUD group modal badges and dispatch section', () => {
  const providers = [
    provider('groq_free', { label: 'Groq Free' }),
    provider('google_gemini', { label: 'Google Gemini' }),
    provider('qoder-cn', { label: 'Qoder CN' }),
    provider('nvidia_nim', { label: 'NVIDIA NIM' }),
    provider('deepseek', { label: 'DeepSeek' }),
    provider('cooling_one', { label: 'Cooling One' }),
    provider('paused_one', { label: 'Paused One' }),
    provider('empty_one', { label: 'Empty One' }),
    provider('disabled_one', { label: 'Disabled One' }),
  ];

  function runtimeWith(jobs?: Partial<ProviderGroupRuntimeSnapshot>): ProviderGroupRuntimeSnapshot {
    return {
      groupsHealth: {},
      eligibility: {
        groq_free: eligibility('groq_free', 'READY', true),
        google_gemini: eligibility('google_gemini', 'READY', true),
        'qoder-cn': eligibility('qoder-cn', 'AUTH_REQUIRED', false),
        nvidia_nim: eligibility('nvidia_nim', 'UNCONFIGURED', false),
        deepseek: eligibility('deepseek', 'DEEPSEEK_FORBIDDEN', false),
        cooling_one: eligibility('cooling_one', 'COOLDOWN_ACTIVE', false),
        paused_one: eligibility('paused_one', 'PAUSED', false),
        empty_one: eligibility('empty_one', 'QUOTA_EXHAUSTED', false),
        disabled_one: eligibility('disabled_one', 'DISABLED', false),
      },
      activeJobs: [],
      recentJobs: [],
      ...jobs,
    };
  }

  function tileSlice(html: string, id: string): string {
    const start = html.indexOf(`data-agy-group-tile="${id}"`);
    expect(start).toBeGreaterThan(-1);
    const end = html.indexOf('</label>', start);
    return html.slice(start, end > start ? end + 8 : start + 2600);
  }

  it('renders eligibility badges with distinct labels per provider state', () => {
    const html = renderOverviewPanel({
      stats: null,
      snapshot: makeSnapshot(providers, runtimeWith()),
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'overview',
      groupModalOpen: true,
      groupSelectedIds: providers.map((p) => p.id),
      groupDraftName: 'free-pool',
    });
    const expectations: Array<[string, string, string]> = [
      ['groq_free', 'READY', 'READY'],
      ['google_gemini', 'READY', 'READY'],
      ['qoder-cn', 'AUTH_REQUIRED', 'AUTH'],
      ['nvidia_nim', 'UNCONFIGURED', 'NO KEY'],
      ['deepseek', 'DEEPSEEK_FORBIDDEN', 'BLOCKED'],
      ['cooling_one', 'COOLDOWN_ACTIVE', 'COOLDOWN'],
      ['paused_one', 'PAUSED', 'PAUSED'],
      ['empty_one', 'QUOTA_EXHAUSTED', 'QUOTA'],
      ['disabled_one', 'DISABLED', 'DISABLED'],
    ];
    for (const [id, reason, label] of expectations) {
      const tile = tileSlice(html, id);
      expect(tile).toContain(`data-agy-group-eligibility="${reason}"`);
      expect(tile).toContain(`>${label}</span>`);
    }
    expect(html).toContain('agy-hub-group-elig-badge--ready');
    expect(html).toContain('agy-hub-group-elig-badge--warn');
    expect(html).toContain('agy-hub-group-elig-badge--bad');
    expect(html).toContain('agy-hub-group-elig-badge--muted');
  });

  it('renders Sync Eligible, batch dispatch input with empty-state disabled hint and scope', () => {
    const html = renderOverviewPanel({
      stats: null,
      snapshot: makeSnapshot(providers, runtimeWith()),
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'overview',
      groupModalOpen: true,
      groupSelectedIds: providers.map((p) => p.id),
      groupDraftName: 'free-pool',
      groupDispatchTasks: '',
    });
    expect(html).toContain('data-action="group-sync-eligible"');
    expect(html).toContain('Sync Eligible');
    expect(html).toContain('data-agy-group-dispatch="true"');
    expect(html).toContain('data-role="group-dispatch-tasks"');
    expect(html).toContain('data-agy-group-scope="true"');
    expect(html).toContain('Scope: readonly_and_simple');
    expect(html).toContain('data-agy-group-dispatch-hint="empty"');
    const startIdx = html.indexOf('data-action="group-dispatch-start"');
    expect(startIdx).toBeGreaterThan(0);
    const startBtnStart = html.lastIndexOf('<button', startIdx);
    const startBtnEnd = html.indexOf('>', startIdx) + 1;
    expect(html.slice(startBtnStart, startBtnEnd)).toContain('disabled');
    expect(html).toContain('Dispatch (0)');

    const readyHtml = renderOverviewPanel({
      stats: null,
      snapshot: makeSnapshot(providers, runtimeWith()),
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'overview',
      groupModalOpen: true,
      groupSelectedIds: providers.map((p) => p.id),
      groupDraftName: 'free-pool',
      groupDispatchTasks: 'first real task\n\n  second real task  ',
    });
    expect(readyHtml).toContain('data-agy-group-dispatch-hint="ready"');
    expect(readyHtml).toContain('Dispatch (2)');
    const startIdx2 = readyHtml.indexOf('data-action="group-dispatch-start"');
    const btnTag = readyHtml.slice(readyHtml.lastIndexOf('<button', startIdx2), readyHtml.indexOf('>', startIdx2) + 1);
    expect(btnTag).not.toContain('disabled');
    expect(readyHtml).toContain('first real task\n\n  second real task  ');
  });

  it('renders active job progress, per-provider chips, and Cancel; recent job has no Cancel', () => {
    const active = job({
      jobId: 'grp_active_9',
      status: 'running',
      total: 4,
      done: 2,
      failed: 0,
      byProvider: { groq_free: 2 },
      inFlightByProvider: { google_gemini: 1 },
    });
    const activeHtml = renderOverviewPanel({
      stats: null,
      snapshot: makeSnapshot(providers, runtimeWith({ activeJobs: [active], recentJobs: [] })),
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'overview',
      groupModalOpen: true,
      groupSelectedIds: providers.map((p) => p.id),
      groupDraftName: 'free-pool',
    });
    expect(activeHtml).toContain('data-agy-group-job="grp_active_9"');
    expect(activeHtml).toContain('data-agy-group-job-status="running"');
    expect(activeHtml).toContain('data-agy-group-job-progress="true"');
    expect(activeHtml).toContain('role="progressbar"');
    expect(activeHtml).toContain('aria-valuenow="2"');
    expect(activeHtml).toContain('aria-valuemax="4"');
    expect(activeHtml).toContain('2 / 4');
    expect(activeHtml).toContain('data-agy-group-job-provider="groq_free" data-agy-group-job-count="2"');
    expect(activeHtml).toContain('data-agy-group-job-provider="google_gemini" data-agy-group-job-count="0" data-agy-group-job-inflight="1"');
    expect(activeHtml).toContain('data-action="group-dispatch-cancel"');
    expect(activeHtml).toContain('data-agy-group-job-id="grp_active_9"');

    const recent = job({
      jobId: 'grp_done_7',
      status: 'completed',
      total: 3,
      done: 3,
      failed: 0,
      byProvider: { groq_free: 2, google_gemini: 1 },
      inFlightByProvider: {},
    });
    const recentHtml = renderOverviewPanel({
      stats: null,
      snapshot: makeSnapshot(providers, runtimeWith({ activeJobs: [], recentJobs: [recent] })),
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'overview',
      groupModalOpen: true,
      groupSelectedIds: providers.map((p) => p.id),
      groupDraftName: 'free-pool',
    });
    expect(recentHtml).toContain('data-agy-group-job="grp_done_7"');
    expect(recentHtml).toContain('data-agy-group-job-status="completed"');
    expect(recentHtml).toContain('3 / 3');
    expect(recentHtml).not.toContain('data-action="group-dispatch-cancel"');
  });

  it('escapes dynamic labels and never leaks credentials or prompt text', () => {
    const malicious = [
      provider('evil_one', { label: '<img src=x onerror=alert(1)>' }),
      provider('groq_free', { label: 'Groq <b>Free</b>' }),
    ];
    const runtime = runtimeWith({
      activeJobs: [
        job({
          jobId: 'grp_<script>alert(1)</script>',
          groupId: 'free-pool',
          byProvider: { '<svg onload=alert(1)>': 1 },
        }),
      ],
    }) as ProviderGroupRuntimeSnapshot & {
      apiKey?: string;
      prompt?: string;
      eligibility: Record<string, unknown>;
    };
    runtime.apiKey = 'sk-super-secret-api-key-value';
    runtime.prompt = 'CONFIDENTIAL_TASK_PROMPT';
    (runtime.eligibility as Record<string, Record<string, unknown>>).evil_one = {
      ...(runtime.eligibility.evil_one as Record<string, unknown>),
      apiKey: 'sk-second-secret',
      token: 'jwt.token.value',
    };
    const html = renderOverviewPanel({
      stats: null,
      snapshot: makeSnapshot(malicious, runtime),
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'overview',
      groupModalOpen: true,
      groupSelectedIds: malicious.map((p) => p.id),
      groupDraftName: 'free-pool<script>alert(2)</script>',
      groupDispatchTasks: 'real task only',
    });
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<svg onload');
    expect(html).not.toContain('sk-super-secret-api-key-value');
    expect(html).not.toContain('sk-second-secret');
    expect(html).not.toContain('jwt.token.value');
    expect(html).not.toContain('CONFIDENTIAL_TASK_PROMPT');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;script&gt;alert(2)&lt;/script&gt;');
  });
});
