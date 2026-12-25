/**
 * REQ-054 Ticket 06 — HUD click wiring for group Sync Eligible / batch dispatch / cancel.
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { JSDOM } from 'jsdom';
import { createFloatingHub } from '../hud/floatingHub';
import type {
  GroupJobSnapshot,
  HubPublicSnapshot,
  ProviderEligibility,
  ProviderGroupRuntimeSnapshot,
  VisibleProviderSummary,
} from '../hud/types';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function makeProvider(id: string, label: string): VisibleProviderSummary {
  return {
    id,
    label,
    driver: 'api_agent',
    quota_driver: 'rate_limit',
    configured: true,
    models: [{ id: 'm1', context_window: 128000 }],
    thinkingKinds: 'none',
    category: 'official',
    hasApiKey: true,
    ...(id === 'groq_free' || id === 'google_gemini' ? { source: 'free_catalog' } : {}),
  } as VisibleProviderSummary;
}

function makeEligibility(providerId: string): ProviderEligibility {
  return {
    providerId,
    eligible: true,
    reason: 'READY',
    tierTag: 'free_api',
    effectiveMaxConcurrency: 1,
  };
}

function makeRuntime(activeJobs: GroupJobSnapshot[] = []): ProviderGroupRuntimeSnapshot {
  return {
    groupsHealth: {},
    eligibility: {
      groq_free: makeEligibility('groq_free'),
      google_gemini: makeEligibility('google_gemini'),
    },
    activeJobs,
    recentJobs: [],
  };
}

function makeSnapshot(runtime: ProviderGroupRuntimeSnapshot = makeRuntime()): HubPublicSnapshot {
  const providers = [
    makeProvider('groq_free', 'Groq Free'),
    makeProvider('google_gemini', 'Google Gemini'),
  ];
  return {
    version: 1,
    providers,
    activeSubagents: [],
    errorAgentCount: 0,
    providerGroupRuntime: runtime,
    state: {
      version: 1,
      updatedAt: new Date(0).toISOString(),
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: 100 },
      workbuddy: {
        enabled: false,
        selectedModel: 'workbuddy-default',
        allowAutoModelSwitch: true,
        autoSwitchScope: 'per_task',
        allowedAutoModels: [],
        maxTurns: 15,
        creditFuseLimit: 0,
        officialCredits: null,
        activeTaskSpentCredits: 0,
        expiringSoon: [],
        quotaSource: 'unconfigured',
        lastSyncAt: null,
      },
      providerSettings: {},
      providerPriority: { enabled: true, order: [] },
      disabledProviders: [],
      cooldowns: {},
      quotas: {},
      tasks: [],
      ui: { pinnedSlots: [] },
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
    } as unknown as HubPublicSnapshot['state'],
    tiers: {},
    cliReady: true,
  } as unknown as HubPublicSnapshot;
}

function makeDomHub(
  priorityHandler: (payload: Record<string, unknown>) => unknown,
  snapshot = makeSnapshot(),
) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const win = dom.window as unknown as Window & typeof globalThis;
  if (!win.matchMedia) {
    win.matchMedia = (() => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof win.matchMedia;
  }
  Object.defineProperty(dom.window.document, 'hidden', { configurable: true, get: () => false });
  const ipc = {
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
      if (channel === 'hub:set-provider-priority') {
        return priorityHandler((args[0] ?? {}) as Record<string, unknown>);
      }
      if (channel === 'deepseek:get-stats') return { success: false };
      if (channel === 'hub:get-state') return snapshot;
      return { success: true };
    }),
    on: vi.fn(),
    send: vi.fn(),
    removeListener: vi.fn(),
  };
  const hub = createFloatingHub({ ipc: ipc as never, document: dom.window.document, window: win });
  cleanups.push(() => {
    hub.destroy();
    dom.window.close();
  });
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  };
  return { dom, win, ipc, hub, flush };
}

async function openGroupModal(ctx: ReturnType<typeof makeDomHub>) {
  const doc = ctx.dom.window.document;
  await ctx.flush();
  ctx.hub.badge!.click();
  await ctx.flush();
  const keystone = doc.querySelector<HTMLElement>('button.agy-hub-keystone');
  if (keystone) {
    keystone.click();
    await ctx.flush();
  }
  const toggle = doc.querySelector<HTMLElement>('[data-agy-hub-control="toggle-group-select"]');
  expect(toggle).toBeTruthy();
  toggle!.click();
  await ctx.flush();
  expect(doc.querySelector('[data-agy-hub-modal="provider-group"]')).toBeTruthy();
}

describe('REQ-054 Ticket 06 — HUD group modal dispatch wiring', () => {
  it('Sync Eligible invokes sync_eligible, merges added ids and reports status', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const ctx = makeDomHub((payload) => {
      calls.push(payload);
      return {
        ok: true,
        success: true,
        added: ['google_gemini'],
        skipped: [{ id: 'qoder-cn', reason: 'AUTH_REQUIRED' }],
      };
    });
    await openGroupModal(ctx);
    const doc = ctx.dom.window.document;

    doc.querySelector<HTMLElement>('[data-agy-hub-control="select-none-group-members"]')!.click();
    await ctx.flush();
    expect(doc.querySelector<HTMLInputElement>('input[data-agy-hub-value="google_gemini"]')!.checked).toBe(false);

    doc.querySelector<HTMLElement>('[data-agy-hub-control="group-sync-eligible"]')!.click();
    await ctx.flush();

    expect(calls).toContainEqual({ groupAction: 'sync_eligible', groupId: 'free-pool' });
    const status = doc.querySelector('[data-agy-group-batch-status="true"]')?.textContent || '';
    expect(status).toContain('Added 1 eligible: google_gemini');
    expect(status).toContain('1 skipped');
    expect(doc.querySelector<HTMLInputElement>('input[data-agy-hub-value="google_gemini"]')!.checked).toBe(true);
  });

  it('Dispatch sends trimmed non-empty tasks, updates job status and report fields', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const ctx = makeDomHub((payload) => {
      calls.push(payload);
      return {
        ok: true,
        success: true,
        jobId: 'grp_job_42',
        acceptedTasks: 2,
        eligibleProviders: ['groq_free', 'google_gemini'],
        skippedProviders: [{ id: 'deepseek', reason: 'DEEPSEEK_FORBIDDEN' }],
      };
    });
    await openGroupModal(ctx);
    const doc = ctx.dom.window.document;

    const textarea = doc.querySelector<HTMLTextAreaElement>('[data-agy-hub-input="group-dispatch-tasks"]')!;
    textarea.value = ' first real task \n\n  second real task  \n';
    textarea.dispatchEvent(new ctx.dom.window.Event('input', { bubbles: true }));
    await ctx.flush();

    const startBtn = doc.querySelector<HTMLButtonElement>('[data-agy-hub-control="group-dispatch-start"]')!;
    expect(startBtn.disabled).toBe(false);
    expect(startBtn.textContent || '').toContain('Dispatch (2)');
    startBtn.click();
    await ctx.flush();

    const dispatchCall = calls.find((c) => c.groupAction === 'dispatch');
    expect(dispatchCall).toBeTruthy();
    expect(dispatchCall).toMatchObject({
      groupAction: 'dispatch',
      groupId: 'free-pool',
      tasks: ['first real task', 'second real task'],
    });
    const status = doc.querySelector('[data-agy-group-batch-status="true"]')?.textContent || '';
    expect(status).toContain('Dispatched 2 task(s) across 2 provider(s)');
    expect(status).toContain('grp_job_42');
    expect(status).not.toContain('first real task');
  });

  it('Dispatch failure surfaces message and skipped providers without leaking prompts', async () => {
    const ctx = makeDomHub(() => ({
      ok: false,
      success: false,
      error: 'NO_ELIGIBLE_PROVIDERS',
      message: 'No eligible providers in group.',
      skippedProviders: [{ id: 'qoder-cn', reason: 'AUTH_REQUIRED' }],
    }));
    await openGroupModal(ctx);
    const doc = ctx.dom.window.document;
    const textarea = doc.querySelector<HTMLTextAreaElement>('[data-agy-hub-input="group-dispatch-tasks"]')!;
    textarea.value = 'CONFIDENTIAL_PROMPT_VALUE';
    textarea.dispatchEvent(new ctx.dom.window.Event('input', { bubbles: true }));
    await ctx.flush();
    doc.querySelector<HTMLElement>('[data-agy-hub-control="group-dispatch-start"]')!.click();
    await ctx.flush();
    const status = doc.querySelector('[data-agy-group-batch-status="true"]')?.textContent || '';
    expect(status).toContain('Dispatch failed: No eligible providers in group.');
    expect(status).toContain('qoder-cn(AUTH_REQUIRED)');
    expect(status).not.toContain('CONFIDENTIAL_PROMPT_VALUE');
  });

  it('Cancel invokes cancel_job with the active job id and clears active Cancel', async () => {
    const activeJob: GroupJobSnapshot = {
      jobId: 'grp_active_1',
      groupId: 'free-pool',
      status: 'running',
      total: 2,
      done: 1,
      failed: 0,
      byProvider: { groq_free: 2 },
      inFlightByProvider: { google_gemini: 1 },
      createdAt: 1000,
      updatedAt: 2000,
    };
    const calls: Array<Record<string, unknown>> = [];
    const ctx = makeDomHub(
      (payload) => {
        calls.push(payload);
        return { ok: true, success: true, cancelled: true, jobId: payload.jobId };
      },
      makeSnapshot(makeRuntime([activeJob])),
    );
    await openGroupModal(ctx);
    const doc = ctx.dom.window.document;

    const cancel = doc.querySelector<HTMLElement>('[data-agy-hub-control="group-dispatch-cancel"]');
    expect(cancel).toBeTruthy();
    expect(cancel!.getAttribute('data-agy-group-job-id')).toBe('grp_active_1');
    cancel!.click();
    await ctx.flush();

    expect(calls).toContainEqual({ groupAction: 'cancel_job', jobId: 'grp_active_1' });
    const status = doc.querySelector('[data-agy-group-batch-status="true"]')?.textContent || '';
    expect(status).toContain('Cancelled job grp_active_1');
  });

  it('empty dispatch input reports a hint instead of sending IPC', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const ctx = makeDomHub((payload) => {
      calls.push(payload);
      return { ok: true, success: true };
    });
    await openGroupModal(ctx);
    const doc = ctx.dom.window.document;
    const textarea = doc.querySelector<HTMLTextAreaElement>('[data-agy-hub-input="group-dispatch-tasks"]')!;
    textarea.value = '   \n  ';
    textarea.dispatchEvent(new ctx.dom.window.Event('input', { bubbles: true }));
    await ctx.flush();
    const startBtn = doc.querySelector<HTMLButtonElement>('[data-agy-hub-control="group-dispatch-start"]')!;
    expect(startBtn.disabled).toBe(true);
    // Enabled button state can still be forced through the handler via click; disabled buttons
    // do not dispatch click events, so verify the hint stays visible.
    expect(doc.querySelector('[data-agy-group-dispatch-hint="empty"]')).toBeTruthy();
    expect(calls.length).toBe(0);
  });
});
