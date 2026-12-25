import { describe, expect, it } from 'vitest';
import { buildTraeCliArgs } from '../hub/drivers/qoderTraeCli';
import { createDefaultProvidersConfig, getVisibleProviders, type ResolveDeps } from '../hub/config';
import { providerCapabilities } from '../hub/providers/types';
import { buildOrchestratorWorkerSlots } from '../hub/orchestrator/adapters';

describe('A3 remaining — Trae args, CLI configured truth, routability', () => {
  it('maps Trae permission modes without conflicting --permission-mode and -s', () => {
    const base = { providerId: 'trae-cn', prompt: 'hi', cwd: '/w', sessionId: 's1', model: 'm1' };
    for (const mode of ['offload', 'delegate'] as const) {
      const bypass = buildTraeCliArgs({ ...base, mode, permissionMode: 'bypassPermissions' });
      expect(bypass).toContain('--permission-mode');
      expect(bypass).toContain('bypass_permissions');
      expect(bypass).not.toContain('-s');
      const auto = buildTraeCliArgs({ ...base, mode, permissionMode: 'auto' });
      expect(auto).toContain('--permission-mode');
      expect(auto).toContain('auto');
      expect(auto).not.toContain('-s');
    }
    for (const pm of [undefined, 'default', 'acceptEdits'] as const) {
      const offload = buildTraeCliArgs({ ...base, mode: 'offload', permissionMode: pm });
      expect(offload).not.toContain('--permission-mode');
      expect(offload.slice(offload.indexOf('-s'), offload.indexOf('-s') + 2)).toEqual([
        '-s',
        'read-only',
      ]);
      const delegate = buildTraeCliArgs({ ...base, mode: 'delegate', permissionMode: pm });
      expect(delegate).not.toContain('--permission-mode');
      expect(delegate.slice(delegate.indexOf('-s'), delegate.indexOf('-s') + 2)).toEqual([
        '-s',
        'workspace-write',
      ]);
    }
    const t = buildTraeCliArgs({ ...base, mode: 'offload', permissionMode: 'auto' });
    expect(t.slice(0, 5)).toEqual(['exec', 'resume', 's1', '-C', '/w']);
    expect(t).toContain('-m');
    expect(t).toContain('m1');
    expect(t[t.length - 1]).toBe('-');
  });

  it('derives configured for qoder/trae from CLI binary readiness, not WorkBuddy cliReady', () => {
    const cfg = createDefaultProvidersConfig();
    const noBin: ResolveDeps & { cliReady: boolean } = {
      env: {},
      cliReady: true,
      resolveCliBinary: () => ({ available: false }),
    };
    const hidden = getVisibleProviders(cfg, noBin);
    for (const id of ['trae-cn', 'trae-global', 'qoder-cn', 'qoder-global']) {
      expect(hidden.find((p) => p.id === id)?.configured).toBe(false);
    }
    expect(hidden.find((p) => p.id === 'workbuddy-cn')?.configured).toBe(true);
    const withBin = getVisibleProviders(cfg, {
      env: {},
      cliReady: false,
      resolveCliBinary: (family) => ({ available: family === 'trae' }),
    });
    expect(withBin.find((p) => p.id === 'trae-cn')?.configured).toBe(true);
    expect(withBin.find((p) => p.id === 'qoder-cn')?.configured).toBe(false);
    expect(withBin.find((p) => p.id === 'workbuddy-cn')?.configured).toBe(false);
  });

  it('marks qoder/trae routable CLI engines and includes configured ones in worker slots', () => {
    for (const id of ['trae-cn', 'trae-global', 'qoder-cn', 'qoder-global'] as const) {
      expect(providerCapabilities(id)).toMatchObject({ routable: true, engineKind: 'cli' });
    }
    const provider = (id: string) => ({
      id,
      driver: 'cli_subagent' as const,
      quota_driver: 'provider_checkin' as const,
      models: [{ id: `${id}-model`, context_window: 32000 }],
    });
    const store = {
      getState: () => ({
        disabledProviders: [],
        routing: { allowAgentPickEngine: true, lockedTarget: '' },
        providerPriority: { enabled: false, order: [] },
        cooldowns: {},
      }),
      getConfigs: () => ({
        providers: { providers: [provider('trae-cn'), provider('qoder-cn')] },
        tiers: { tiers: {}, defaultTier: 'free_then_cheap', allowAgentPickEngine: true, lockedTarget: '' },
      }),
      getVisibleProviders: () => [
        { id: 'trae-cn', configured: true, driver: 'cli_subagent' },
        { id: 'qoder-cn', configured: false, driver: 'cli_subagent' },
      ],
    } as any;
    const slots = buildOrchestratorWorkerSlots({ store, now: 1_700_000_000_000 });
    const ids = new Set(slots.map((s) => s.providerId));
    expect(ids.has('trae-cn')).toBe(true);
    expect(ids.has('qoder-cn')).toBe(false);
  });
});
