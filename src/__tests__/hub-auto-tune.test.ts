import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HubStateStore } from '../hub/stateStore';
import { buildHubHealthReport, validateAutoTuneChanges } from '../hub/autoTune';
import { renderArchitectureBar } from '../hud/overviewPanel';
import type { HubPublicSnapshot } from '../hud/types';

const tempDirs: string[] = [];

function makeStore(): HubStateStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-autotune-'));
  tempDirs.push(dir);
  return new HubStateStore({ dataDir: dir });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Direction 2 — Authorized Agent Auto-Tune', () => {
  it('hard-forbids security-critical settings with 403 FORBIDDEN_SETTING', () => {
    for (const key of ['architecture', 'strictRestrictions', 'swarm', 'permissionMode', 'apiKey', 'agentAutoTune']) {
      const res = validateAutoTuneChanges({ [key]: true });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.status).toBe(403);
        expect(res.code).toBe('FORBIDDEN_SETTING');
      }
    }
  });

  it('blocks tuning when OFF, queues proposal when APPROVE, and applies with rollback when AUTO_SAFE', () => {
    const store = makeStore();
    // Default OFF
    const blocked = store.proposeOrApplyAutoTune({
      reason: 'Promote healthy free providers',
      changes: { providerPriorityOrder: ['qoder-cn', 'groq_free'] },
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.status).toBe(403);
    expect(blocked.code).toBe('AUTO_TUNE_DISABLED');

    // APPROVE mode -> queues proposal, user applies
    store.setAgentAutoTuneMode('approve');
    const proposed = store.proposeOrApplyAutoTune({
      reason: 'Prioritize qoder-cn and groq_free',
      changes: { providerPriorityOrder: ['qoder-cn', 'groq_free'], clearStaleCooldowns: true },
    });
    expect(proposed.ok).toBe(true);
    expect(proposed.outcome).toBe('proposed');
    expect(proposed.proposalId).toBeTruthy();

    const applyRes = store.reviewAutoTuneProposal(proposed.proposalId!, 'apply');
    expect(applyRes.ok).toBe(true);
    expect(store.getState().providerPriority?.order).toEqual(['qoder-cn', 'groq_free']);

    // AUTO_SAFE mode -> applies immediately and allows rollback
    store.setAgentAutoTuneMode('auto_safe');
    const applied = store.proposeOrApplyAutoTune({
      reason: 'Quarantine bad model',
      changes: {
        providerPriorityOrder: ['groq_free', 'qoder-cn'],
        quarantineModels: [{ nodeKey: 'trae-cn:Additional', durationSec: 3600 }],
      },
    });
    expect(applied.ok).toBe(true);
    expect(applied.outcome).toBe('applied');
    expect(store.getState().providerPriority?.order).toEqual(['groq_free', 'qoder-cn']);
    expect(store.getState().cooldowns?.['trae-cn:Additional']).toBeTruthy();

    const rb = store.rollbackAutoTune(applied.snapshotId);
    expect(rb.ok).toBe(true);
    expect(store.getState().providerPriority?.order).toEqual(['qoder-cn', 'groq_free']);
  });

  it('builds accurate Hub health report and renders HUD Auto-Tune controls + proposals', () => {
    const store = makeStore();
    store.setAgentAutoTuneMode('approve');
    store.proposeOrApplyAutoTune({
      reason: 'Clear stale cooldowns',
      changes: { clearStaleCooldowns: true },
    });
    const report = buildHubHealthReport(store.getState());
    expect(report.autoTuneMode).toBe('approve');
    expect(report.pendingProposals).toBe(1);

    const html = renderArchitectureBar({
      state: {
        architecture: { mode: 'demiurge' },
        agentAutoTune: store.getAgentAutoTuneState(),
      },
      providers: [],
      quotas: [],
    } as unknown as HubPublicSnapshot);
    expect(html).toContain('data-agy-auto-tune-bar="true"');
    expect(html).toContain('data-agy-hub-control="auto-tune-mode"');
    expect(html).toContain('Clear stale cooldowns');
    expect(html).toContain('data-agy-hub-control="auto-tune-apply"');
  });
});
