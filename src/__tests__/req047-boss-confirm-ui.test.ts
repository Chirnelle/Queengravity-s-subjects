import { describe, it, expect } from 'vitest';
import { renderBossManagerCard } from '../hud/overviewPanel';
import type { HubPublicSnapshot } from '../hud/types';

function makeBossSnapshot(advisorOverrides: Record<string, unknown> = {}): HubPublicSnapshot {
  return {
    state: {
      architecture: { mode: 'boss' },
    },
    providers: [],
    quotas: [],
    advisor: {
      initialized: true,
      enabled: true,
      state: 'idle',
      connected: true,
      consecutiveFailures: 0,
      processedCount: 0,
      activeDirectiveId: null,
      lastError: null,
      allowWriteEdits: false,
      allowUnattendedExecutor: false,
      managerMode: 'main_agent_required',
      maxHops: 2,
      lastSnapshotDriftWarning: null,
      lastReport: null,
      lastFactsPushAt: null,
      lastFactsPushError: null,
      facts: null,
      leadActive: true,
      leadScopes: [],
      manager: { pending: 0, claimed: 0, terminal: 0 },
      pendingManagerItems: [],
      pendingManagerCount: 0,
      pendingConfirmationItems: [],
      ...advisorOverrides,
    },
  } as unknown as HubPublicSnapshot;
}

describe('REQ-047 BOSS pending confirmation visibility & diagnostic empty state', () => {
  it('renders PENDING_LOCAL_CONFIRMATION proposals with one-click Authorize & Release and Reject buttons', () => {
    const html = renderBossManagerCard(
      makeBossSnapshot({
        pendingConfirmationItems: [
          {
            directiveId: 'dir-proposal-001',
            status: 'PENDING_LOCAL_CONFIRMATION',
            objective: 'Fix auth token refresh edge case',
            writeDomain: 'src/auth.ts',
          },
        ],
      }),
    );

    expect(html).toContain('data-agy-boss-proposal="true"');
    expect(html).toContain('Fix auth token refresh edge case');
    expect(html).toContain('Awaiting Auth');
    expect(html).toContain('data-agy-hub-action="advisor-confirm-directive"');
    expect(html).toContain('data-agy-hub-action="advisor-reject-directive"');
    expect(html).toContain('Authorize &amp; Release');
    expect(html).toContain('Auth 1');
  });

  it('shows explicit diagnostic empty states for offline daemon, paused bridge, and idle queue', () => {
    const offlineHtml = renderBossManagerCard(makeBossSnapshot({ connected: false }));
    expect(offlineHtml).toContain('Advisor daemon offline');

    const pausedHtml = renderBossManagerCard(makeBossSnapshot({ state: 'paused_kill_switch' }));
    expect(pausedHtml).toContain('Bridge paused (paused_kill_switch)');

    const idleHtml = renderBossManagerCard(makeBossSnapshot({}));
    expect(idleHtml).toContain('Ask Gemini to propose a task, then click Poll Once');
  });
});
