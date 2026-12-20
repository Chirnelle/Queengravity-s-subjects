import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HubStateStore } from '../hub/stateStore';
import {
  normalizeLockedTarget,
  normalizeRoutingTarget,
  parseRoutingTargetInput,
} from '../hub/types';
import {
  evaluateNativeSubagentPolicy,
  evaluatePolicy,
} from '../hub/policyGuard';
import { resolveRoutingPlan } from '../hub/routingPlan';
import {
  activeRoutingMode,
  renderRoutingStrip,
} from '../hud/overviewPanel';
import { formatHubRoutingStatus } from '../../scripts/hub-mcp-schema.mjs';

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-req012-routing-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('REQ-012 routing lock/unlock hardening', () => {
  it('normalizes aliases and treats null/empty/auto as explicit unlock', () => {
    expect(normalizeRoutingTarget(null)).toBe('auto');
    expect(normalizeRoutingTarget('')).toBe('auto');
    expect(normalizeRoutingTarget('  AUTO  ')).toBe('auto');
    expect(normalizeRoutingTarget('workbuddy_cli')).toBe('cheap_workhorse');
    expect(normalizeRoutingTarget('wb-cn')).toBe('workbuddy-cn');
    expect(normalizeRoutingTarget('workbuddy_intl')).toBe('workbuddy-intl');
    expect(normalizeRoutingTarget('tier:free_first')).toBe('free_first');
    expect(normalizeLockedTarget('workbuddy_cli')).toBe('cheap_workhorse');
    expect(parseRoutingTargetInput(null)).toMatchObject({ ok: true, canonical: 'auto', isUnlock: true });
    expect(parseRoutingTargetInput('  ')).toMatchObject({ ok: true, canonical: 'auto', isUnlock: true });
    expect(parseRoutingTargetInput(123)).toMatchObject({
      ok: false,
      error: 'invalid_locked_target',
    });
  });

  it('switches from a locked WorkBuddy source to another WorkBuddy or CLI/API target', () => {
    const store = new HubStateStore({ dataDir: makeTempDir(), watch: false, cliReady: true });
    store.setLockedTarget('workbuddy-intl');
    expect(store.getState().routing).toMatchObject({
      allowAgentPickEngine: false,
      lockedTarget: 'workbuddy-intl',
    });

    store.setLockedTarget('workbuddy-cn');
    expect(store.getState().routing).toMatchObject({
      allowAgentPickEngine: false,
      lockedTarget: 'workbuddy-cn',
    });

    store.setRouting({ lockedTarget: '  wb-intl  ' });
    expect(store.getState().routing.lockedTarget).toBe('workbuddy-intl');

    store.setRouting({ lockedTarget: 'ds' });
    expect(store.getState().routing.lockedTarget).toBe('deepseek');
    store.dispose();
  });

  it('unlocks with null/empty/auto, clears stale targets, and persists across restart', () => {
    const dir = makeTempDir();
    const store = new HubStateStore({ dataDir: dir, watch: false, cliReady: true });
    for (const unlockValue of [null, '', 'auto'] as const) {
      store.setLockedTarget('workbuddy-cn');
      store.setRouting({ lockedTarget: unlockValue });
      expect(store.getState().routing).toMatchObject({
        allowAgentPickEngine: true,
        lockedTarget: 'auto',
      });
    }
    store.setLockedTarget(null);
    store.dispose();

    const reloaded = new HubStateStore({ dataDir: dir, watch: false, cliReady: true });
    expect(reloaded.getState().routing).toMatchObject({
      allowAgentPickEngine: true,
      lockedTarget: 'auto',
    });
    reloaded.dispose();
  });

  it('rejects invalid or unknown targets with structured errors without mutating state', () => {
    const dir = makeTempDir();
    const store = new HubStateStore({ dataDir: dir, watch: false, cliReady: true });
    store.setLockedTarget('workbuddy-intl');
    const before = JSON.stringify(store.getState().routing);

    expect(() => store.setRouting({ lockedTarget: 'ghost-provider' })).toThrowError(
      /Unknown routing target/,
    );
    try {
      store.setRouting({ lockedTarget: 42 as unknown as string });
    } catch (error) {
      const err = error as { code?: string; hint?: string };
      expect(err.code).toBe('invalid_locked_target');
      expect(typeof err.hint).toBe('string');
    }
    expect(JSON.stringify(store.getState().routing)).toBe(before);
    store.dispose();

    // Corrupt persisted lock self-heals to an unlocked state on load.
    const rawPath = path.join(dir, 'hub', 'hub-state.json');
    const raw = JSON.parse(fs.readFileSync(rawPath, 'utf8'));
    raw.routing = { allowAgentPickEngine: false, lockedTarget: 'ghost-lock-typo' };
    fs.writeFileSync(rawPath, JSON.stringify(raw), 'utf8');
    const healed = new HubStateStore({ dataDir: dir, watch: false, cliReady: true });
    expect(healed.getState().routing).toMatchObject({
      allowAgentPickEngine: true,
      lockedTarget: 'auto',
    });
    healed.dispose();
  });

  it('exempts unlocked routing from native policy CLI-lock blocks', () => {
    const store = new HubStateStore({ dataDir: makeTempDir(), watch: false, cliReady: true });
    const configs = store.getConfigs();

    store.setLockedTarget('workbuddy-intl');
    const blocked = evaluateNativeSubagentPolicy(store.getState(), 'self', configs);
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toContain('Routing locked to CLI source');

    // Legacy stale target with Agent Auto already enabled must not block.
    const staleAutoState = {
      ...store.getState(),
      routing: { allowAgentPickEngine: true, lockedTarget: 'workbuddy-intl' },
    };
    expect(evaluateNativeSubagentPolicy(staleAutoState, 'self', configs).allowed).toBe(true);

    store.setLockedTarget(null);
    expect(evaluateNativeSubagentPolicy(store.getState(), 'self', configs).allowed).toBe(true);
    store.dispose();
  });

  it('annotates LOCKED_TARGET_COOLDOWN for locked cooldowns and keeps unlocked requests distinct', () => {
    const store = new HubStateStore({ dataDir: makeTempDir(), watch: false, cliReady: true });
    const configs = store.getConfigs();
    const now = Date.now();
    const lockedState = {
      ...store.getState(),
      routing: { allowAgentPickEngine: false, lockedTarget: 'deepseek' },
      cooldowns: { 'deepseek:*': { until: new Date(now + 600_000).toISOString() } },
    } as ReturnType<HubStateStore['getState']>;

    const plan = resolveRoutingPlan(
      {
        channel: 'hub_mcp',
        tool: 'delegate_heavy_subagent',
        engine: 'deepseek',
        estimatedTokens: 0,
        now,
      },
      lockedState,
      configs,
    );
    expect(plan.allowed).toBe(false);
    expect(plan.decisionMeta.rejectedCode).toBe('LOCKED_TARGET_COOLDOWN');
    expect(plan.decisionMeta.suggestedAction).toBe('unlock_auto');
    expect(plan.decisionMeta.hint).toContain('Unlock routing');

    const policy = evaluatePolicy(lockedState, configs, {
      tool: 'delegate_heavy_subagent',
      engine: 'deepseek',
      now,
    });
    expect(policy.allowed).toBe(false);
    expect(policy.rejectedCode).toBe('LOCKED_TARGET_COOLDOWN');
    expect(policy.suggestedAction).toBe('unlock_auto');

    const unlockedState = {
      ...lockedState,
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    } as ReturnType<HubStateStore['getState']>;
    const unlockedPlan = resolveRoutingPlan(
      {
        channel: 'hub_mcp',
        tool: 'delegate_heavy_subagent',
        engine: 'deepseek',
        estimatedTokens: 0,
        now,
      },
      unlockedState,
      configs,
    );
    expect(unlockedPlan.decisionMeta.rejectedCode).toBe('NO_CANDIDATES');
    store.dispose();
  });

  it('aligns HUD overview and MCP routing status with the canonical unlock state', () => {
    const staleAuto = {
      state: { routing: { allowAgentPickEngine: true, lockedTarget: 'workbuddy-intl' } },
    } as any;
    expect(activeRoutingMode(staleAuto)).toBe('auto');
    const staleStrip = renderRoutingStrip(staleAuto);
    expect(staleStrip).not.toContain('data-agy-locked-target');
    expect(staleStrip).not.toContain('Locked: workbuddy-intl');

    const locked = {
      state: { routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy-intl' } },
    } as any;
    expect(activeRoutingMode(locked)).toBe('locked');
    const lockedStrip = renderRoutingStrip(locked);
    expect(lockedStrip).toContain('data-agy-locked-target="workbuddy-intl"');
    expect(lockedStrip).toContain('Locked: workbuddy-intl');
    expect(lockedStrip).toContain('data-agy-hub-control="routing-unlock"');

    expect(
      formatHubRoutingStatus({ state: { routing: { allowAgentPickEngine: true, lockedTarget: 'auto' } } }),
    ).toBe('[Hub Routing: Agent Auto]');
    expect(
      formatHubRoutingStatus({ state: { routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy-intl' } } }),
    ).toBe('[Hub Routing: Locked -> workbuddy-intl | Agent args ignored]');
  });
});
