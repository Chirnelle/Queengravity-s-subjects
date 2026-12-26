import { describe, expect, it } from 'vitest';
import type { HubPublicSnapshot } from '../hud/types';
import { HUD_CSS } from '../hud/styles';
import {
  renderArchitectureBar,
  renderBossAdvisorBadge,
  renderBossManagerCard,
  renderOverviewPanel,
} from '../hud/overviewPanel';

function makeAdvisor(overrides: Partial<NonNullable<HubPublicSnapshot['advisor']>> = {}) {
  return {
    initialized: true,
    enabled: true,
    connected: true,
    state: 'idle' as const,
    workspaceId: 'ws-hash',
    allowWriteEdits: false,
    maxHops: 4,
    allowUnattendedExecutor: false,
    managerMode: 'main_agent_required' as const,
    consecutiveFailures: 0,
    processedCount: 1,
    activeDirectiveId: null,
    lastError: null,
    lastSnapshotDriftWarning: null,
    lastReport: null,
    lastFactsPushAt: null,
    lastFactsPushError: null,
    facts: null,
    leadActive: true,
    leadScopes: [
      {
        primarySessionId: 'sess-primary-123456',
        allowedSessionIds: ['sess-primary-123456', 'sess-fork-123456'],
        enteredAt: '2026-12-22T00:00:00.000Z',
        workspaceId: 'ws-hash',
      },
    ],
    manager: { pending: 1, claimed: 1, terminal: 0 },
    pendingManagerItems: [
      {
        itemId: 'item-1',
        directiveId: 'dir-11111111',
        chainId: 'chain-1',
        sessionId: 'sess-primary-123456',
        workspaceId: 'ws-hash',
        kind: 'task_packet' as const,
        objective: 'Fix <script>alert(1)</script> & verify',
        acceptanceCriteria: ['npm test exits 0', 'No secret in diff'],
        writeDomain: 'src/hub',
        allowedPaths: ['C:\\Secret\\Absolute\\Path', '.'],
        permissionMode: 'plan' as const,
        snapshotHash: 'snap-hash',
        hopCount: 1,
        maxHops: 4,
        targetDriver: 'api_agent' as const,
        status: 'pending' as const,
        createdAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:00:00.000Z',
        claimedBy: null,
        claimedAt: null,
        factsSha256: null,
        report: null,
        instructions: ['Claim from manager inbox first.'],
      },
      {
        itemId: 'item-2',
        directiveId: 'dir-22222222',
        chainId: 'chain-2',
        sessionId: 'sess-fork-123456',
        workspaceId: 'ws-hash',
        kind: 'task_packet' as const,
        objective: 'Document change log',
        acceptanceCriteria: [],
        writeDomain: 'docs/',
        allowedPaths: ['.'],
        permissionMode: 'plan' as const,
        snapshotHash: 'snap-hash',
        hopCount: 1,
        maxHops: 4,
        targetDriver: 'api_agent' as const,
        status: 'claimed' as const,
        createdAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:00:00.000Z',
        claimedBy: 'sess-fork-123456',
        claimedAt: '2026-12-22T00:01:00.000Z',
        factsSha256: null,
        report: null,
        instructions: ['Report via hub:advisor-manager-report.'],
      },
    ],
    pendingManagerCount: 2,
    ...overrides,
  };
}

function makeSnapshot(mode: string, advisor?: HubPublicSnapshot['advisor']): HubPublicSnapshot {
  return {
    version: 1,
    cliReady: true,
    tiers: {},
    providers: [],
    activeSubagents: [],
    errorAgentCount: 0,
    state: {
      version: 1,
      updatedAt: new Date(0).toISOString(),
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      architecture: { mode },
      providerSettings: {},
      cooldowns: {},
      quotas: {},
      tasks: [],
      ui: { pinnedSlots: [] },
    },
    ...(advisor ? { advisor } : {}),
  } as unknown as HubPublicSnapshot;
}

function makeDeps(snapshot: HubPublicSnapshot) {
  return {
    stats: null,
    snapshot,
    subagentConfig: null,
    now: 1700000000000,
    selectedProviderId: 'overview',
  };
}

describe('REQ-010 HUD BOSS Gemini lead badge and manager inbox card', () => {
  it('renders the BOSS · Gemini Lead badge only in BOSS mode with an active advisor', () => {
    const bossSnapshot = makeSnapshot('boss', makeAdvisor());
    const bar = renderArchitectureBar(bossSnapshot);
    expect(bar).toContain('data-agy-arch-mode="boss"');
    expect(bar).toContain('data-agy-boss-badge="true"');
    expect(bar).toContain('data-agy-boss-lead="true"');
    expect(bar).toContain('BOSS · Gemini Lead');
    expect(bar).toContain('Leading');
    expect(renderBossAdvisorBadge(bossSnapshot)).toContain('agy-hub-boss-badge--live');

    const soloBar = renderArchitectureBar(makeSnapshot('solo', makeAdvisor()));
    expect(soloBar).not.toContain('data-agy-boss-badge');
    expect(renderBossAdvisorBadge(makeSnapshot('orchestrator', makeAdvisor()))).toBe('');
    expect(renderBossAdvisorBadge(makeSnapshot('boss', undefined))).toBe('');
    expect(
      renderBossAdvisorBadge(
        makeSnapshot(
          'boss',
          makeAdvisor({ initialized: false, leadActive: false, enabled: false, connected: false }),
        ),
      ),
    ).toBe('');
  });

  it('renders the manager inbox card with escaped objective, interactive BOSS controls, and no absolute paths or secrets', () => {
    const snapshot = makeSnapshot('boss', makeAdvisor());
    const card = renderBossManagerCard(snapshot);
    expect(card).toContain('data-agy-boss-manager-card="true"');
    expect(card).toContain('Gemini Lead · Manager Queue');
    expect(card).toContain('Pending 1 · Claimed 1');
    expect(card).toContain('data-agy-boss-item-id="item-1"');
    expect(card).toContain('data-agy-boss-item-status="pending"');
    expect(card).toContain('data-agy-boss-item-status="claimed"');
    expect(card).toContain('Fix &lt;script&gt;alert(1)&lt;/script&gt; &amp; verify');
    expect(card).not.toContain('<script>alert(1)</script>');
    expect(card).toContain('npm test exits 0');
    expect(card).toContain('Permission plan');
    expect(card).toContain('Claimed');
    expect(card).not.toContain('WebSocket');
    expect(card).not.toContain('Secret');
    expect(card).not.toContain('data-agy-hub-control');
    expect(card).toContain('data-agy-boss-actions="true"');
    expect(card).toContain('data-agy-hub-action="advisor-write-edits"');
    expect(card).toContain('data-agy-hub-action="advisor-poll-once"');
    expect(card).toContain('data-agy-hub-action="advisor-emergency-stop"');

    const overview = renderOverviewPanel(makeDeps(snapshot) as never);
    expect(overview).toContain('data-agy-boss-manager-card="true"');
    expect(overview).not.toContain('<iframe');
    expect(HUD_CSS).toContain('.agy-hub-boss-badge{');
    expect(HUD_CSS).toContain('.agy-hub-boss-card{');
    expect(HUD_CSS).toContain('.agy-hub-boss-item{');
  });

  it('omits the manager card outside BOSS mode and shows a safe empty state with no pending items', () => {
    expect(renderBossManagerCard(makeSnapshot('demiurge', makeAdvisor()))).toBe('');
    expect(renderBossManagerCard(makeSnapshot('boss', undefined))).toBe('');
    const emptyCard = renderBossManagerCard(
      makeSnapshot(
        'boss',
        makeAdvisor({ manager: { pending: 0, claimed: 0, terminal: 0 }, pendingManagerItems: [], pendingManagerCount: 0 }),
      ),
    );
    expect(emptyCard).toContain('data-agy-boss-manager-card="true"');
    expect(emptyCard).toContain('No pending directives. New directives arrive via Hub push.');
    expect(emptyCard).not.toContain('data-agy-boss-item=');
  });
});
