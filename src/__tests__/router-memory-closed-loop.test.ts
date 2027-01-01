import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProviderConfig, ProviderModelSpec } from '../hub/types';
import {
  RouterMemoryMiddleware,
  classifyRunFault,
  computeDynamicToolOutputChars,
  evaluateContextBudget,
  isNodeSqliteAvailable,
  isProviderModelRealFree,
  LinUcbPolicy,
  resolveEffectiveBilling,
  ROUTING_CARD_HARD_TOKEN_CAP,
} from '../hub/memory';
import { isModelFree } from '../hub/costRouter';
import { classifyOrchestratorFault } from '../hub/orchestrator/faultClassifier';
import { updateProviderConfigInFile, ensureHubConfigFiles } from '../hub/config';

const tmpDirs: string[] = [];

function makeTmpHubDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-router-mem-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup errors */
    }
  }
});

const SAMPLE_MODEL_SMALL: ProviderModelSpec = {
  id: 'fast-32k',
  context_window: 32_768,
  is_free: true,
};

const SAMPLE_MODEL_LARGE: ProviderModelSpec = {
  id: 'pro-256k',
  context_window: 256_000,
  price_per_1m_in: 0.5,
  price_per_1m_out: 2.0,
};

const SAMPLE_FREE_PROVIDER: ProviderConfig = {
  id: 'groq_free',
  label: 'Groq Free',
  driver: 'api_agent',
  quota_driver: 'rate_limit',
  billing: { userBillingTag: 'free_verified' },
  models: [SAMPLE_MODEL_SMALL],
};

const SAMPLE_PAID_PROVIDER: ProviderConfig = {
  id: 'google_gemini',
  label: 'Gemini Paid',
  driver: 'api_agent',
  quota_driver: 'rate_limit',
  billing: { userBillingTag: 'paid_payg', costSensitivity: 1.0 },
  models: [{ ...SAMPLE_MODEL_LARGE, is_free: true }], // catalog wrongly claims is_free: true
};

describe('User Real-Billing Tag & Cost Utility', () => {
  it('userBillingTag strictly overrides catalog is_free flag', () => {
    // Even though model has is_free: true, user marked provider as paid_payg
    expect(isProviderModelRealFree(SAMPLE_PAID_PROVIDER, SAMPLE_PAID_PROVIDER.models[0])).toBe(false);
    expect(isModelFree(SAMPLE_PAID_PROVIDER, SAMPLE_PAID_PROVIDER.models[0])).toBe(false);

    const paidInfo = resolveEffectiveBilling({
      provider: SAMPLE_PAID_PROVIDER,
      model: SAMPLE_PAID_PROVIDER.models[0],
      taskType: 'coding',
      estInputTokens: 5000,
      expansionRatio: 6,
    });
    expect(paidInfo.tag).toBe('paid_payg');
    expect(paidInfo.isRealPaid).toBe(true);
    expect(paidInfo.isRealFree).toBe(false);
    expect(paidInfo.costUtility).toBeLessThan(1.0);

    const freeInfo = resolveEffectiveBilling({
      provider: SAMPLE_FREE_PROVIDER,
      model: SAMPLE_MODEL_SMALL,
      taskType: 'coding',
      estInputTokens: 5000,
      expansionRatio: 6,
    });
    expect(freeInfo.tag).toBe('free_verified');
    expect(freeInfo.isRealFree).toBe(true);
    expect(freeInfo.costUtility).toBe(1.0);
  });

  it('persists provider billing profile in providers.json without breaking existing keys', () => {
    const hubDir = makeTmpHubDir();
    ensureHubConfigFiles(hubDir);
    const updated = updateProviderConfigInFile(hubDir, 'openrouter_free', {
      billing: { userBillingTag: 'paid_subscription', monthlySubscriptionUsd: 20, note: 'Pro plan' },
    });
    expect(updated.provider.billing?.userBillingTag).toBe('paid_subscription');
    expect(updated.provider.billing?.monthlySubscriptionUsd).toBe(20);
    expect(updated.provider.billing?.note).toBe('Pro plan');
  });
});

describe('Fault Taxonomy & Orchestrator Fault Classifier Isolation', () => {
  it('separates L1 infra_transient from L2 capability_failure', () => {
    expect(classifyRunFault(new Error('HTTP 429 rate limit exceeded'), { status: 429 }).faultLayer).toBe(
      'infra_transient',
    );
    expect(classifyRunFault(new Error('CLI_NOT_CONFIGURED: WorkBuddy CLI is not available')).faultLayer).toBe(
      'infra_transient',
    );
    expect(classifyRunFault(new Error('maximum context length exceeded')).errorType).toBe('context_overflow');
    expect(classifyRunFault(new Error('maximum context length exceeded')).faultLayer).toBe('capability_failure');
    expect(classifyRunFault(new Error('Repeated identical tool call detected'), { repeatedCallLoop: true }).errorType).toBe(
      'tool_loop',
    );
  });

  it('treats CLI_NOT_CONFIGURED and NO_CANDIDATES as worker_fault in orchestrator faultClassifier', () => {
    const f1 = classifyOrchestratorFault(new Error('WorkBuddy CLI is not available'), { code: 'CLI_NOT_CONFIGURED' });
    expect(f1.faultClass).toBe('worker_fault');
    const f2 = classifyOrchestratorFault(new Error('No eligible provider available'), { code: 'NO_CANDIDATES' });
    expect(f2.faultClass).toBe('worker_fault');
  });
});

describe('Context Budget Guard & Dynamic Tool Output Caps', () => {
  it('rejects predicted overflow above 75% safe line with structured advice', () => {
    const decision = evaluateContextBudget({
      subagentId: 'groq_free:fast-32k',
      taskType: 'retrieval',
      driver: 'api_agent',
      estInputTokens: 4500,
      contextLimit: 32_768,
      expansionEma: 8.0,
      expansionP90Est: 10.0,
    });
    expect(decision.action).toBe('reject_budget');
    expect(decision.rejection?.status).toBe('rejected_budget');
    expect(decision.rejection?.code).toBe('PRECHECK_CONTEXT_OVERFLOW_RISK');
    expect(decision.rejection?.suggested_actions.length).toBeGreaterThan(0);
  });

  it('clamps maxTurns and scales dynamic tool output chars cleanly', () => {
    const clamped = evaluateContextBudget({
      subagentId: 'groq_free:fast-32k',
      taskType: 'coding',
      driver: 'api_agent',
      estInputTokens: 2800,
      contextLimit: 32_768,
      expansionEma: 6.0,
      expansionP90Est: 6.0,
      policyMaxTurnsCap: 12,
    });
    expect(clamped.action).toBe('allow_clamped');
    expect(clamped.maxTurnsBudget).toBeLessThanOrEqual(6);
    expect(computeDynamicToolOutputChars(32_768, 22_000)).toBeGreaterThanOrEqual(2400);
    expect(computeDynamicToolOutputChars(256_000, 10_000)).toBeLessThanOrEqual(24_000);
  });
});

describe.skipIf(!isNodeSqliteAvailable())('RouterMemoryMiddleware SQLite Closed Loop', () => {
  it('records runs, isolates L1 429s from Q/R, triggers L2 circuit on 3 capability failures, extracts pitfalls, and renders <=200-token card', () => {
    const hubDir = makeTmpHubDir();
    let nowMs = 1_767_240_000_000;
    const mw = new RouterMemoryMiddleware({ hubDir, now: () => nowMs });
    expect(mw.isAvailable()).toBe(true);
    expect(fs.existsSync(path.join(hubDir, 'router-memory.sqlite'))).toBe(true);

    // 1. L1 transient 429 must NOT pollute Q/R or L2 circuit
    const l1Run = mw.onRunCompleted({
      sessionId: 's1',
      provider: SAMPLE_FREE_PROVIDER,
      model: SAMPLE_MODEL_SMALL,
      toolName: 'delegate_heavy_subagent',
      prompt: 'implement feature foo in src/a.ts',
      inputTokens: 1200,
      ok: false,
      error: Object.assign(new Error('HTTP 429 rate limited'), { status: 429 }),
      latencyMs: 500,
    });
    expect(l1Run?.faultLayer).toBe('infra_transient');
    expect(l1Run?.qualityScore).toBeNull();
    expect(mw.getSnapshot().openCircuits.length).toBe(0);

    // 2. Three consecutive L2 context_overflow capability failures -> L2 circuit OPEN + pitfall extracted
    for (let i = 0; i < 3; i += 1) {
      nowMs += 5000;
      mw.onRunCompleted({
        sessionId: 's1',
        provider: SAMPLE_FREE_PROVIDER,
        model: SAMPLE_MODEL_SMALL,
        toolName: 'delegate_heavy_subagent',
        prompt: 'implement feature across 10 files',
        inputTokens: 4000,
        peakContextTokens: 31_000,
        ok: false,
        error: new Error('maximum context length exceeded'),
        latencyMs: 4200,
      });
    }

    const snap = mw.getSnapshot({
      providers: [SAMPLE_FREE_PROVIDER, SAMPLE_PAID_PROVIDER],
      modeLabel: 'orchestrator',
    });
    expect(snap.openCircuits.length).toBe(1);
    expect(snap.openCircuits[0].state).toBe('OPEN');
    expect(snap.activePitfalls.length).toBeGreaterThanOrEqual(1);
    expect(snap.routingCard).not.toBeNull();
    expect(snap.routingCard!.estimatedTokens).toBeLessThanOrEqual(ROUTING_CARD_HARD_TOKEN_CAP);

    // Scoring during OPEN circuit applies 0.10 multiplier
    const openScore = mw.scoreCandidate({
      provider: SAMPLE_FREE_PROVIDER,
      model: SAMPLE_MODEL_SMALL,
      taskType: 'coding',
      estInputTokens: 1000,
    });
    expect(openScore?.components.circuitMultiplier).toBe(0.1);

    // 3. After 10 min cooldown -> HALF_OPEN (0.65 multiplier); 1 success -> CLOSED
    nowMs += 11 * 60 * 1000;
    const halfOpenScore = mw.scoreCandidate({
      provider: SAMPLE_FREE_PROVIDER,
      model: SAMPLE_MODEL_SMALL,
      taskType: 'coding',
      estInputTokens: 1000,
    });
    expect(halfOpenScore?.components.circuitMultiplier).toBe(0.65);

    mw.onRunCompleted({
      sessionId: 's1',
      provider: SAMPLE_FREE_PROVIDER,
      model: SAMPLE_MODEL_SMALL,
      toolName: 'delegate_heavy_subagent',
      prompt: 'implement small feature in src/a.ts',
      inputTokens: 800,
      peakContextTokens: 2400,
      ok: true,
      outputText: 'Updated src/a.ts cleanly.',
      modifiedFilesCount: 1,
      verifyStatus: 'passed',
      latencyMs: 3000,
      providersForCard: [SAMPLE_FREE_PROVIDER, SAMPLE_PAID_PROVIDER],
    });
    expect(mw.getSnapshot().openCircuits.length).toBe(0);
    expect(fs.existsSync(path.join(hubDir, 'routing-card-cache.json'))).toBe(true);

    // 4. Retrieval citation delayed signal boosts quality_ema
    mw.onRunCompleted({
      sessionId: 's2',
      provider: SAMPLE_PAID_PROVIDER,
      model: SAMPLE_PAID_PROVIDER.models[0],
      toolName: 'offload_fast_task',
      prompt: 'inspect src/hub/taskManager.ts',
      readOnly: true,
      inputTokens: 600,
      peakContextTokens: 1800,
      ok: true,
      outputText: 'Found core dispatch logic in src/hub/taskManager.ts:521.',
      latencyMs: 2500,
    });
    const beforeCite = mw.getSnapshot().profiles.find((p) => p.subagentId === 'google_gemini:pro-256k')?.qualityEma ?? 0;
    mw.observeMainAgentFollowUp('s2', 'now edit src/hub/taskManager.ts', ['src/hub/taskManager.ts']);
    const afterCite = mw.getSnapshot().profiles.find((p) => p.subagentId === 'google_gemini:pro-256k')?.qualityEma ?? 0;
    expect(afterCite).toBeGreaterThanOrEqual(beforeCite);

    // 5. Phase 3 LinUCB policy smoke test
    const linUcb = new LinUcbPolicy();
    const prof = mw.getSnapshot().profiles[0];
    const billing = resolveEffectiveBilling({ provider: SAMPLE_FREE_PROVIDER, model: SAMPLE_MODEL_SMALL });
    const linScore = linUcb.score(
      { taskType: 'coding', complexity: 'medium', estInputTokens: 1000, fileCount: 1, isWriteTask: true, requiresWeb: false, strategy: 'balanced' },
      prof,
      32_768,
      billing,
      { circuitKey: 'k', state: 'CLOSED', consecutiveCapFailures: 0, openedAtMs: 0, cooldownMs: 600_000, halfOpenProbing: false, updatedAtMs: nowMs },
      { totalTaskSamples: 10, nowMs },
    );
    expect(linScore.weight).toBeGreaterThan(0);

    mw.close();
  });
});
