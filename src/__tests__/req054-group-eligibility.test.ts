import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ProviderGroupManager,
  computeAutoBalanceScore,
  effectiveMaxConcurrencyFor,
  evaluateGroupProviderEligibility,
} from '../hub/providerGroups';
import { HubStateStore } from '../hub/stateStore';

const tempDirs: string[] = [];
function makeStore(): HubStateStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-req054-'));
  tempDirs.push(dir);
  return new HubStateStore({ dataDir: dir });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('REQ-054 Ticket 01: group eligibility, autoBalance and cancellable dispatch', () => {
  it('classifies the live 2026-12-24 eligibility matrix with deterministic reasons', () => {
    const store = makeStore();
    const base = store.getState();
    const disabledState = { ...base, disabledProviders: ['ollama'] };

    expect(
      evaluateGroupProviderEligibility('ollama', {
        hubState: disabledState,
        facts: { hasApiKey: true },
      }),
    ).toMatchObject({ eligible: false, reason: 'DISABLED' });

    expect(
      evaluateGroupProviderEligibility('deepseek', {
        hubState: base,
        facts: { hasApiKey: true, balance: -0.05 },
      }),
    ).toMatchObject({ eligible: false, reason: 'DEEPSEEK_FORBIDDEN' });

    expect(
      evaluateGroupProviderEligibility('qoder-cn', {
        hubState: base,
        facts: { authState: 'no_credential' },
        groupMaxConcurrencyPerProvider: 2,
      }),
    ).toMatchObject({
      eligible: false,
      reason: 'AUTH_REQUIRED',
      tierTag: 'free_cli_credits',
      effectiveMaxConcurrency: 1,
    });

    expect(
      evaluateGroupProviderEligibility('nvidia_nim', {
        hubState: base,
        facts: { hasApiKey: false },
      }),
    ).toMatchObject({ eligible: false, reason: 'UNCONFIGURED', tierTag: 'free_api' });

    expect(
      evaluateGroupProviderEligibility('modelscope_free', {
        hubState: base,
        facts: { hasApiKey: false },
      }),
    ).toMatchObject({ eligible: false, reason: 'UNCONFIGURED' });

    expect(
      evaluateGroupProviderEligibility('groq_free', {
        hubState: base,
        facts: { hasApiKey: true, balance: -0.05 },
      }),
    ).toMatchObject({ eligible: false, reason: 'QUOTA_EXHAUSTED' });

    expect(
      evaluateGroupProviderEligibility('groq_free', {
        hubState: base,
        now: 1_000_000,
        facts: { hasApiKey: true, remaining: 20, limit: 100 },
        health: { status: 'cooldown', cooldownUntil: 1_030_000 },
      }),
    ).toMatchObject({ eligible: false, reason: 'COOLDOWN_ACTIVE' });

    expect(
      evaluateGroupProviderEligibility('groq_free', {
        hubState: base,
        facts: { hasApiKey: true },
        health: { status: 'paused' },
      }),
    ).toMatchObject({ eligible: false, reason: 'PAUSED' });

    expect(
      evaluateGroupProviderEligibility('groq_free', {
        hubState: base,
        facts: { hasApiKey: true, remaining: 25, limit: 100 },
      }),
    ).toMatchObject({
      eligible: true,
      reason: 'READY',
      tierTag: 'free_api',
      remainingRatio: 0.25,
    });

    expect(
      evaluateGroupProviderEligibility('workbuddy-intl', {
        hubState: base,
        facts: { authState: 'ok', remaining: 36.78, limit: 100, accountSlots: 1 },
        groupMaxConcurrencyPerProvider: 2,
      }),
    ).toMatchObject({
      eligible: true,
      reason: 'READY',
      tierTag: 'free_cli_credits',
      effectiveMaxConcurrency: 1,
    });

    expect(
      evaluateGroupProviderEligibility('qoder-global', {
        hubState: base,
        facts: { authState: 'ok', remaining: 776, limit: 900 },
        groupMaxConcurrencyPerProvider: 2,
      }),
    ).toMatchObject({
      eligible: true,
      reason: 'READY',
      tierTag: 'free_cli_credits',
      effectiveMaxConcurrency: 1,
    });

    expect(
      evaluateGroupProviderEligibility('localai', {
        hubState: base,
        facts: {},
        groupMaxConcurrencyPerProvider: 2,
      }),
    ).toMatchObject({
      eligible: true,
      reason: 'READY',
      tierTag: 'local',
      effectiveMaxConcurrency: 2,
    });
  });

  it('clamps CLI single-account concurrency while leaving API sources at group cap', () => {
    expect(effectiveMaxConcurrencyFor('workbuddy-intl', 3)).toBe(1);
    expect(effectiveMaxConcurrencyFor('trae-cn', 2)).toBe(1);
    expect(effectiveMaxConcurrencyFor('qoder-global', 2)).toBe(1);
    expect(effectiveMaxConcurrencyFor('groq_free', 3)).toBe(3);
    expect(effectiveMaxConcurrencyFor('workbuddy-intl', 2, { accountSlots: 2 })).toBe(2);
  });

  it('autoBalance prefers higher remaining quota and expiring credits deterministically', () => {
    const store = makeStore();
    const hubState = store.getState();
    const mgr = new ProviderGroupManager();
    mgr.upsertGroup({
      id: 'free-pool',
      providerIds: ['groq_free', 'google_gemini'],
      maxConcurrencyPerProvider: 1,
      maxGroupConcurrency: 2,
      autoBalance: true,
    });

    const chosen = mgr.selectCandidate('free-pool', {
      hubState,
      facts: {
        groq_free: { hasApiKey: true, remaining: 10, limit: 100 },
        google_gemini: { hasApiKey: true, remaining: 90, limit: 100 },
      },
    });
    expect(chosen).toBe('google_gemini');

    expect(
      computeAutoBalanceScore({
        remainingRatio: 0.2,
        expiringCredit: true,
        inFlight: 0,
        consecutiveFailures: 0,
      }),
    ).toBeGreaterThan(
      computeAutoBalanceScore({
        remainingRatio: 0.4,
        expiringCredit: false,
        inFlight: 0,
        consecutiveFailures: 0,
      }),
    );

    const expiringChosen = mgr.selectCandidate('free-pool', {
      hubState,
      facts: {
        groq_free: { hasApiKey: true, remaining: 20, limit: 100, expiringCredit: true },
        google_gemini: { hasApiKey: true, remaining: 40, limit: 100 },
      },
    });
    expect(expiringChosen).toBe('groq_free');
  });

  it('cancels dispatchBatch promptly via AbortSignal without leaving busy waiters', async () => {
    const store = makeStore();
    const mgr = new ProviderGroupManager();
    mgr.upsertGroup({
      id: 'free-pool',
      providerIds: ['groq_free'],
      maxConcurrencyPerProvider: 1,
      maxGroupConcurrency: 1,
    });

    let called = 0;
    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = mgr.dispatchBatch(
      'free-pool',
      [
        { id: 't1', input: 'scan a' },
        { id: 't2', input: 'scan b' },
      ],
      async () => {
        called += 1;
        return await new Promise<{ ok: boolean; output?: string }>(() => {
          /* intentionally never settles */
        });
      },
      { hubState: store.getState(), signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 20);

    const results = await pending;
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(called).toBe(1);
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.ok === false && r.error === 'CANCELLED')).toBe(true);

    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    const immediate = await mgr.dispatchBatch(
      'free-pool',
      [{ id: 't3', input: 'scan c' }],
      async () => ({ ok: true, output: 'never' }),
      { hubState: store.getState(), signal: alreadyAborted.signal },
    );
    expect(immediate).toEqual([{ id: 't3', ok: false, error: 'CANCELLED' }]);
  });
});
