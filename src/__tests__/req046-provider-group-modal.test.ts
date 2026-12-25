import { describe, expect, it } from 'vitest';
import { probeAdHocGroup } from '../hub/providerGroups';
import { HubStateStore } from '../hub/stateStore';
import {
  computeAllGroupProviderIds,
  computeDefaultGroupSelection,
  renderOverviewPanel,
} from '../hud/overviewPanel';
import type { HubPublicSnapshot, VisibleProviderSummary } from '../hud/types';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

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

function snapshotWith(
  providers: VisibleProviderSummary[],
  extra: Partial<HubPublicSnapshot> = {},
): HubPublicSnapshot {
  return {
    providers,
    state: {
      disabledProviders: [],
      providerGroups: { 'free-pool': { id: 'free-pool', name: 'free-pool', providerIds: ['groq_free'], enabled: true, taskScope: 'readonly_and_simple', autoBalance: true } },
    },
    ...extra,
  } as unknown as HubPublicSnapshot;
}

describe('REQ-046: provider group blacklist-mode compact modal', () => {
  const providers = [
    provider('groq_free', { label: 'Groq Free' }),
    provider('deepseek', { label: 'DeepSeek' }),
    provider('trae-cn', { label: 'Trae' }),
    provider('unconfigured_one', { configured: false }),
  ];

  it('renders modal when open with tiles, checked state and no inline row checkboxes', () => {
    const snapshot = snapshotWith(providers, {
      providerCheckins: {
        'trae-cn': { providerId: 'trae-cn', loggedIn: true, status: 'signed', loginStatus: 'logged_in' } as any,
      },
    });
    const html = renderOverviewPanel({
      stats: null,
      snapshot,
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'overview',
      groupModalOpen: true,
      groupSelectedIds: ['groq_free'],
      groupDraftName: 'my-pool',
    });
    expect(html).toContain('data-agy-hub-modal="provider-group"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-label="Provider Group (Blacklist Mode)"');
    expect(html).toContain('Provider Group');
    expect(html).toContain('Blacklist mode');
    expect(html).toContain('data-agy-group-tile="groq_free"');
    expect(html).toContain('data-agy-group-tile="deepseek"');
    expect(html).toContain('checked');
    expect(html).toContain('value="my-pool"');
    // unchecked tile rendered without checked
    const deepseekTile = html.slice(html.indexOf('data-agy-group-tile="deepseek"'));
    expect(deepseekTile.slice(0, 400)).not.toMatch(/checked/);
    // no inline row-level checkboxes outside modal, no inline builder
    const modalStart = html.indexOf('data-agy-hub-modal="provider-group"');
    expect(modalStart).toBeGreaterThan(0);
    expect(html.slice(0, modalStart)).not.toContain('agy-hub-group-chk');
    expect(html).not.toContain('agy-hub-group-builder');
    // group checkbox count equals tiles
    const chkCount = (html.match(/class="agy-hub-group-chk"/g) || []).length;
    expect(chkCount).toBe(4);
  });

  it('filters tiles by query without affecting counter/total', () => {
    const snapshot = snapshotWith(providers);
    const html = renderOverviewPanel({
      stats: null,
      snapshot,
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'overview',
      groupModalOpen: true,
      groupModalQuery: 'groq',
      groupSelectedIds: ['groq_free', 'deepseek'],
    });
    expect(html).toContain('data-agy-group-tile="groq_free"');
    expect(html).not.toContain('data-agy-group-tile="deepseek"');
    expect(html).toContain('2 / 4 selected');
  });

  it('shows counter, controls, disabled batch buttons at zero checked and status line', () => {
    const snapshot = snapshotWith(providers);
    const html = renderOverviewPanel({
      stats: null,
      snapshot,
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'overview',
      groupModalOpen: true,
      groupSelectedIds: [],
      groupBatchStatus: 'Idle status',
    });
    expect(html).toContain('0 / 4 selected');
    expect(html).toContain('4 manual');
    expect(html).toContain('role="status"');
    expect(html).toContain('Idle status');
    for (const control of [
      'select-all-group-members',
      'select-none-group-members',
      'close-group-modal',
    ]) {
      expect(html).toContain(`data-agy-hub-control="${control}"`);
    }
    const controls: Array<[string, string]> = [
      ['save-provider-group', 'Save Group (0)'],
      ['probe-selected-group-members', 'Check Selected (0)'],
      ['enable-selected-providers', 'Enable Selected'],
      ['disable-selected-providers', 'Disable Selected'],
    ];
    for (const [control, label] of controls) {
      expect(html).toContain(label);
      const idx = html.indexOf(`data-agy-hub-control="${control}"`);
      expect(idx).toBeGreaterThan(0);
      const btn = html.slice(idx, idx + 160);
      expect(btn).toContain('disabled');
    }
  });

  it('exposes full provider names via data-agy-group-full-label on every tile including unified families', () => {
    const familyProviders = [
      provider('groq_free', { label: 'Groq Free' }),
      provider('deepseek', { label: 'DeepSeek' }),
      provider('qoder-cn', { label: 'Qoder CN' }),
      provider('qoder-global', { label: 'Qoder Global' }),
      provider('trae-cn', { label: 'Trae CN' }),
      provider('trae-global', { label: 'Trae Global' }),
      provider('workbuddy-cn', { label: 'WorkBuddy CN' }),
      provider('workbuddy-intl', { label: 'WorkBuddy INTL' }),
    ];
    const html = renderOverviewPanel({
      stats: null,
      snapshot: snapshotWith(familyProviders),
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'overview',
      groupModalOpen: true,
      groupSelectedIds: [],
    });
    const tileAttrs = html.match(/data-agy-group-tile="[^"]*"[^>]*data-agy-group-full-label="[^"]*"/g) || [];
    expect(tileAttrs.length).toBe(5);
    expect(html).toContain('data-agy-group-tile="groq_free" data-agy-group-full-label="Groq Free"');
    expect(html).toContain('data-agy-group-tile="deepseek" data-agy-group-full-label="DeepSeek"');
    expect(html).toContain('data-agy-group-tile="qoder-cn" data-agy-group-full-label="Qoder"');
    expect(html).toContain('data-agy-group-tile="trae-cn" data-agy-group-full-label="Trae"');
    expect(html).toContain('data-agy-group-tile="workbuddy-cn" data-agy-group-full-label="WorkBuddy"');
    expect(html).toContain('data-agy-group-full-label="Groq Free"');
    expect(html).toContain('data-agy-group-full-label="Qoder"');
  });

  it('computeDefaultGroupSelection pre-checks healthy majority and excludes disabled/unconfigured/unlogged checkin', () => {
    const providersList = [
      provider('groq_free', { label: 'Groq Free' }),
      provider('deepseek', { label: 'DeepSeek' }),
      provider('local_one', { configured: false, category: 'local', driver: 'cli_subagent' }),
      provider('disabled_one', { label: 'Disabled One' }),
      provider('off_one', { configured: false }),
      provider('trae-cn', { label: 'Trae' }),
      provider('qoder-cn', { label: 'Qoder' }),
      provider('workbuddy-cn', { label: 'WorkBuddy', driver: 'cli_subagent' }),
    ];
    const snapshot = snapshotWith(providersList, {
      providerCheckins: {
        'trae-cn': { providerId: 'trae-cn', loggedIn: false, status: 'auth_required', loginStatus: 'expired' } as any,
        'qoder-cn': { providerId: 'qoder-cn', loggedIn: true, status: 'signed', loginStatus: 'logged_in' } as any,
      },

    });
    snapshot.state!.disabledProviders = ['disabled_one', 'workbuddy'];
    const selected = computeDefaultGroupSelection(snapshot, providersList);
    expect(selected).toContain('groq_free');
    expect(selected).toContain('deepseek');
    expect(selected).toContain('local_one');
    expect(selected).toContain('qoder-cn');
    expect(selected).not.toContain('disabled_one');
    expect(selected).not.toContain('off_one');
    expect(selected).not.toContain('trae-cn');
    expect(selected).not.toContain('workbuddy-cn');
    const all = computeAllGroupProviderIds(snapshot, providersList);
    expect(all).toContain('workbuddy-cn');
    expect(all.length).toBeGreaterThanOrEqual(selected.length);
  });

  it('probeAdHocGroup probes exactly the checked ids without persisting a group', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'req046-'));
    try {
      const store = new HubStateStore({ dataDir: dir });
      store.setProviderGroups({
        existing: { id: 'existing', name: 'existing', providerIds: ['x'], enabled: true, taskScope: 'readonly_and_simple', autoBalance: true, maxConcurrencyPerProvider: 1, maxGroupConcurrency: 4, reconnectBackoffSec: [30, 120, 600], updatedAt: 1 },
      });
      const before = JSON.stringify(store.getProviderGroups());
      const probed: string[] = [];
      const status = await probeAdHocGroup(
        ['groq_free', 'deepseek', 'groq_free'],
        async (pid) => {
          probed.push(pid);
          return pid === 'groq_free' ? { ok: true } : { ok: false, error: 'Not configured' };
        },
        store.getState(),
      );
      expect(probed.sort()).toEqual(['deepseek', 'groq_free']);
      expect(status?.id).toBe('__adhoc__');
      expect(status?.totalMembers).toBe(2);
      expect(status?.healthyCount).toBe(1);
      expect(JSON.stringify(store.getProviderGroups())).toBe(before);
      expect(await probeAdHocGroup([], async () => ({ ok: true }), store.getState())).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
