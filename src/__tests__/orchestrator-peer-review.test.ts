import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  PeerReviewGate,
  createFileBlackboardStore,
  createOrchestratorDispatcher,
  createPeerReviewGate,
  parsePeerReviewerVerdict,
  type DagTaskNode,
  type PeerReviewPolicy,
  type PeerReviewReviewInput,
  type RunEvent,
  type TaskManifest,
  type WorkerExecutor,
  type WorkerSlot,
} from '../hub/orchestrator';
import { createDefaultPeerReviewPolicy } from '../hub/types';

const tempDirs: string[] = [];
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-review-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length) {
    const d = tempDirs.pop() as string;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

const ENABLED_POLICY: PeerReviewPolicy = {
  enabled: true,
  maxRounds: 1,
  reviewerStrategy: 'different_provider',
  maxReviewCostUsd: 0.1,
  stopOnPassOrNoDiff: true,
  onExhausted: 'escalate',
};

function makePolicy(overrides: Partial<PeerReviewPolicy> = {}): PeerReviewPolicy {
  return { ...ENABLED_POLICY, ...overrides };
}

function makeTask(id: string, overrides: Partial<DagTaskNode> = {}): DagTaskNode {
  return {
    taskId: id,
    title: `Task ${id}`,
    objective: `Do ${id}`,
    dependsOn: [],
    tier: 'tier_standard',
    mode: 'batch_idempotent',
    writeDomain: '.',
    allowedPaths: ['src'],
    inputUris: [],
    outputUri: `out/${id}.md`,
    acceptanceCriteria: ['done'],
    ...overrides,
  };
}

function makeWorker(
  workerId: string,
  overrides: Partial<WorkerSlot> = {},
): WorkerSlot {
  return {
    workerId,
    providerId: `provider-${workerId}`,
    accountKey: `acct-${workerId}`,
    tier: 'tier_standard',
    maxConcurrency: 1,
    inFlight: 0,
    state: 'IDLE',
    routable: true,
    ...overrides,
  };
}

function doneManifest(taskId: string, overrides: Partial<TaskManifest> = {}): TaskManifest {
  return {
    taskId,
    status: 'DONE',
    outputUri: `out/${taskId}.md`,
    diffHash: 'a'.repeat(64),
    summary: `Completed ${taskId}`,
    changedPaths: [`src/${taskId}.ts`],
    metrics: { tokensUsed: 10, workerId: '', durationMs: 1, attempts: 1 },
    ...overrides,
  };
}

describe('REQ-023 — PeerReviewGate deterministic bounded policy (unit)', () => {
  it('is inactive when disabled or in solo mode and skips with explicit reasons', () => {
    const disabled = createPeerReviewGate(createDefaultPeerReviewPolicy(), {
      architectureMode: 'orchestrator',
    });
    expect(disabled.disabledReason()).toBe('DISABLED');
    expect(disabled.isActive()).toBe(false);
    expect(disabled.beginReviewCycle({ logicFailures: 0 })).toMatchObject({
      action: 'skip',
      outcome: 'SKIPPED_DISABLED',
      reason: 'DISABLED',
    });
    expect(disabled.noReviewerDecision()).toMatchObject({
      action: 'skip',
      outcome: 'SKIPPED_DISABLED',
    });

    const solo = createPeerReviewGate(makePolicy(), { architectureMode: 'solo' });
    expect(solo.disabledReason()).toBe('SOLO_DISABLED');
    expect(solo.isActive()).toBe(false);
    expect(solo.beginReviewCycle({ logicFailures: 0 })).toMatchObject({
      action: 'skip',
      outcome: 'SKIPPED_SOLO',
      reason: 'SOLO_DISABLED',
    });
    expect(solo.noReviewerDecision()).toMatchObject({
      action: 'skip',
      outcome: 'SKIPPED_SOLO',
      reason: 'SOLO_DISABLED',
    });

    const active = createPeerReviewGate(makePolicy(), { architectureMode: 'demiurge' });
    expect(active.isActive()).toBe(true);
    expect(active.beginReviewCycle({ logicFailures: 0 })).toMatchObject({
      action: 'review',
      outcome: 'REVIEW',
      reason: 'NONE',
    });
    expect(active.noReviewerDecision()).toMatchObject({
      action: 'skip',
      outcome: 'SKIPPED_NO_REVIEWER',
      reason: 'SKIPPED_NO_REVIEWER',
    });
  });

  it('enforces blockers<=3 and summary<=200, supports REJECT -> repair -> PASS on a changed diffHash, and stops after PASS', () => {
    const gate = createPeerReviewGate(makePolicy({ maxRounds: 2 }), {
      architectureMode: 'demiurge',
    });
    expect(gate.beginReviewCycle({ diffHash: 'h1', logicFailures: 0 }).action).toBe('review');
    const rejected = gate.completeReview({
      rawVerdict: JSON.stringify({
        verdict: 'REJECT',
        blockers: ['b1', 'b2', 'b3', 'b4'],
        summary: 'x'.repeat(250),
        costUsd: 0.02,
      }),
      diffHash: 'h1',
      logicFailures: 0,
    });
    expect(rejected).toMatchObject({
      action: 'repair',
      outcome: 'REJECT_CONTINUE',
      reason: 'NONE',
      verdict: 'REJECT',
      rounds: 1,
      rejects: 1,
    });
    expect(rejected.blockers).toEqual(['b1', 'b2', 'b3']);
    expect(rejected.summary).toHaveLength(200);
    expect(gate.costUsd).toBeCloseTo(0.02);
    expect(gate.snapshot()).toMatchObject({
      rounds: 1,
      rejects: 1,
      passed: false,
      lastVerdict: 'REJECT',
      lastRejectedDiffHash: 'h1',
    });

    // Unchanged diffHash is stopped by the no-diff spin guard.
    expect(gate.beginReviewCycle({ diffHash: 'h1', logicFailures: 0 })).toMatchObject({
      action: 'stop',
      reason: 'NO_DIFF',
      outcome: 'EXHAUSTED_ESCALATE',
    });

    // Changed diffHash gets one more bounded review; PASS ends the gate.
    expect(gate.beginReviewCycle({ diffHash: 'h2', logicFailures: 0 })).toMatchObject({
      action: 'review',
      reason: 'NONE',
    });
    const passed = gate.completeReview({
      rawVerdict: JSON.stringify({ verdict: 'PASS', blockers: [], summary: 'ok', costUsd: 0.03 }),
      diffHash: 'h2',
      logicFailures: 0,
    });
    expect(passed).toMatchObject({
      action: 'pass',
      outcome: 'PASS',
      reason: 'PASS',
      verdict: 'PASS',
      rounds: 2,
      rejects: 1,
    });
    expect(passed.blockers).toEqual([]);
    expect(gate.passed).toBe(true);
    expect(gate.costUsd).toBeCloseTo(0.05);
    expect(gate.beginReviewCycle({ diffHash: 'h3', logicFailures: 0 })).toMatchObject({
      action: 'stop',
      outcome: 'PASS',
      reason: 'PASS',
    });
  });

  it('caps rounds at maxRounds (1 or 2) and maps exhaustion via onExhausted', () => {
    const one = createPeerReviewGate(makePolicy({ maxRounds: 1 }), {
      architectureMode: 'orchestrator',
    });
    expect(one.beginReviewCycle({ diffHash: 'h1', logicFailures: 0 }).action).toBe('review');
    const r1 = one.completeReview({
      rawVerdict: { verdict: 'REJECT', blockers: ['b'], summary: 'no' },
      diffHash: 'h1',
      logicFailures: 0,
    });
    expect(r1).toMatchObject({
      action: 'exhausted',
      outcome: 'EXHAUSTED_ESCALATE',
      reason: 'MAX_ROUNDS',
      rounds: 1,
      rejects: 1,
    });

    const two = createPeerReviewGate(makePolicy({ maxRounds: 2 }), {
      architectureMode: 'orchestrator',
    });
    expect(
      two.completeReview({
        rawVerdict: { verdict: 'REJECT', blockers: ['b1'], summary: 'no' },
        diffHash: 'h1',
        logicFailures: 0,
      }).action,
    ).toBe('repair');
    expect(two.beginReviewCycle({ diffHash: 'h2', logicFailures: 0 }).action).toBe('review');
    const r2 = two.completeReview({
      rawVerdict: { verdict: 'REJECT', blockers: ['b2'], summary: 'still no' },
      diffHash: 'h2',
      logicFailures: 0,
    });
    expect(r2).toMatchObject({
      action: 'exhausted',
      outcome: 'EXHAUSTED_ESCALATE',
      reason: 'MAX_ROUNDS',
      rounds: 2,
      rejects: 2,
    });

    for (const [onExhausted, expectedOutcome] of [
      ['accept_with_warn', 'EXHAUSTED_ACCEPT_WARN'],
      ['fail', 'EXHAUSTED_FAIL'],
      ['escalate', 'EXHAUSTED_ESCALATE'],
    ] as const) {
      const gate = createPeerReviewGate(
        makePolicy({ maxRounds: 1, onExhausted }),
        { architectureMode: 'orchestrator' },
      );
      expect(
        gate.completeReview({
          rawVerdict: { verdict: 'REJECT', blockers: ['b'], summary: 'no' },
          diffHash: 'h1',
          logicFailures: 0,
        }),
      ).toMatchObject({ action: 'exhausted', outcome: expectedOutcome, reason: 'MAX_ROUNDS' });
    }

    const preCapped = createPeerReviewGate(makePolicy({ maxRounds: 2 }), {
      architectureMode: 'orchestrator',
      initial: { rounds: 2 },
    });
    expect(preCapped.beginReviewCycle({ diffHash: 'h', logicFailures: 0 })).toMatchObject({
      action: 'stop',
      reason: 'MAX_ROUNDS',
    });
  });

  it('stops on cost budget and shared fix budget before or after a reject', () => {
    const costly = createPeerReviewGate(makePolicy({ maxRounds: 2, maxReviewCostUsd: 0.1 }), {
      architectureMode: 'orchestrator',
    });
    const costStop = costly.completeReview({
      rawVerdict: { verdict: 'REJECT', blockers: ['b'], summary: 'no', costUsd: 0.11 },
      diffHash: 'h1',
      logicFailures: 0,
    });
    expect(costStop).toMatchObject({
      action: 'exhausted',
      outcome: 'EXHAUSTED_ESCALATE',
      reason: 'COST_BUDGET',
    });

    const preCostly = createPeerReviewGate(makePolicy({ maxRounds: 2, maxReviewCostUsd: 0.1 }), {
      architectureMode: 'orchestrator',
      initial: { costUsd: 0.101 },
    });
    expect(preCostly.beginReviewCycle({ diffHash: 'h', logicFailures: 0 })).toMatchObject({
      action: 'stop',
      reason: 'COST_BUDGET',
    });

    const shared = createPeerReviewGate(makePolicy({ maxRounds: 2 }), {
      architectureMode: 'orchestrator',
      sharedFixBudget: 2,
    });
    const sharedStop = shared.completeReview({
      rawVerdict: { verdict: 'REJECT', blockers: ['b1'], summary: 'no' },
      diffHash: 'h1',
      logicFailures: 2,
    });
    expect(sharedStop).toMatchObject({
      action: 'exhausted',
      outcome: 'EXHAUSTED_ESCALATE',
      reason: 'SHARED_FIX_BUDGET',
      rounds: 1,
      rejects: 1,
    });

    const preShared = createPeerReviewGate(makePolicy({ maxRounds: 2 }), {
      architectureMode: 'orchestrator',
      sharedFixBudget: 2,
    });
    expect(preShared.beginReviewCycle({ diffHash: 'h', logicFailures: 3 })).toMatchObject({
      action: 'stop',
      reason: 'SHARED_FIX_BUDGET',
    });
  });

  it('fails closed on invalid reviewer verdicts and reviewer invocation errors', () => {
    const gate = createPeerReviewGate(makePolicy({ maxRounds: 2 }), {
      architectureMode: 'orchestrator',
    });
    const invalid = gate.completeReview({
      rawVerdict: 'not-json',
      diffHash: 'h1',
      logicFailures: 0,
    });
    expect(invalid).toMatchObject({
      action: 'exhausted',
      outcome: 'EXHAUSTED_ESCALATE',
      reason: 'INVALID_VERDICT',
      rounds: 1,
      rejects: 1,
    });
    expect(invalid.error).toMatch(/not valid json/i);

    const gate2 = createPeerReviewGate(makePolicy({ maxRounds: 2 }), {
      architectureMode: 'orchestrator',
    });
    const failed = gate2.failClosed('REVIEWER_ERROR', 'reviewer exploded');
    expect(failed).toMatchObject({
      action: 'exhausted',
      outcome: 'EXHAUSTED_ESCALATE',
      reason: 'REVIEWER_ERROR',
      error: 'reviewer exploded',
    });

    expect(parsePeerReviewerVerdict('')).toMatchObject({ ok: false });
    expect(parsePeerReviewerVerdict('[]')).toMatchObject({ ok: false });
    expect(parsePeerReviewerVerdict('{"verdict":"MAYBE"}')).toMatchObject({ ok: false });
    expect(parsePeerReviewerVerdict({ verdict: 'pass', blockers: ['a', 'b', 'c', 'd'], summary: 'z'.repeat(220), costUsd: -1 })).toMatchObject({
      ok: true,
      verdict: 'PASS',
      costUsd: 0,
    });
  });

  it('builds an isolated blackboard review payload with no transcript fields', () => {
    const gate = createPeerReviewGate(makePolicy(), { architectureMode: 'orchestrator' });
    const payload = gate.buildReviewPayload({
      taskId: 't1',
      title: 'Write feature',
      outputUri: 'out/t1.md',
      diffHash: 'a'.repeat(64),
      changedPaths: ['src/t1.ts'],
      summary: 'done',
      acceptanceCriteria: ['tests pass'],
    });
    expect(Object.keys(payload).sort()).toEqual(
      [
        'acceptanceCriteria',
        'changedPaths',
        'diffHash',
        'instructions',
        'outputUri',
        'summary',
        'taskId',
        'title',
      ].sort(),
    );
    expect(payload).toMatchObject({
      taskId: 't1',
      title: 'Write feature',
      outputUri: 'out/t1.md',
      diffHash: 'a'.repeat(64),
      changedPaths: ['src/t1.ts'],
      summary: 'done',
      acceptanceCriteria: ['tests pass'],
    });
    expect(payload).not.toHaveProperty('transcript');
    expect(payload).not.toHaveProperty('messages');
  });
});

describe('REQ-023 — OrchestratorDispatcher peer review integration', () => {
  it('runs REJECT -> repair with reviewFeedback -> PASS using a distinct reviewer and records bounded state', async () => {
    const base = tmp();
    const store = createFileBlackboardStore(base);
    const wExec = makeWorker('w-exec', { providerId: 'p1', accountKey: 'a1' });
    const wRev = makeWorker('w-rev', { providerId: 'p2', accountKey: 'a2' });
    let execCalls = 0;
    const feedbacks: Array<{ blockers: string[]; summary?: string }> = [];
    const reviewCalls: Array<{ input: PeerReviewReviewInput; workerId: string }> = [];
    const executor: WorkerExecutor = {
      async run(task, _worker, ctx) {
        execCalls += 1;
        if (ctx.reviewFeedback) feedbacks.push(ctx.reviewFeedback);
        return doneManifest(task.taskId, {
          outputUri: task.outputUri,
          diffHash: execCalls === 1 ? 'a'.repeat(64) : 'b'.repeat(64),
          summary: `implementation pass ${execCalls}`,
        });
      },
      async review(input, worker) {
        reviewCalls.push({ input, workerId: worker.workerId });
        if (reviewCalls.length === 1) {
          return { verdict: 'REJECT', blockers: ['add test'], summary: 'missing test', costUsd: 0.02 };
        }
        return { verdict: 'PASS', blockers: [], summary: 'good', costUsd: 0.03 };
      },
    };
    const events: RunEvent[] = [];
    const dispatcher = createOrchestratorDispatcher({
      executor,
      workers: [wExec, wRev],
      store,
      architectureMode: 'demiurge',
      peerReview: makePolicy({ maxRounds: 2, reviewerStrategy: 'different_provider' }),
      onEvent: (ev) => events.push(ev),
    });
    const result = await dispatcher.run(
      { goal: 'peer review', tasks: [makeTask('t1', { allowedPaths: ['src'] })] },
      { runId: 'run-pr' },
    );

    expect(result.outcome).toBe('ALL_DONE');
    expect(result.stats.done).toBe(1);
    expect(result.stats.reviewRejects).toBe(1);
    expect(result.stats.logicFailures).toBe(0);
    expect(result.stats.workerFaults).toBe(0);
    expect(execCalls).toBe(2);
    expect(feedbacks).toEqual([{ blockers: ['add test'], summary: 'missing test' }]);
    expect(reviewCalls).toHaveLength(2);
    expect(reviewCalls.map((c) => c.workerId)).toEqual(['w-rev', 'w-rev']);
    expect(reviewCalls[0].workerId).not.toBe('w-exec');

    const firstInput = reviewCalls[0].input;
    expect(Object.keys(firstInput).sort()).toEqual(
      [
        'acceptanceCriteria',
        'changedPaths',
        'diffHash',
        'executorWorkerId',
        'outputUri',
        'round',
        'summary',
        'task',
      ].sort(),
    );
    expect(firstInput).toMatchObject({
      executorWorkerId: 'w-exec',
      round: 1,
      diffHash: 'a'.repeat(64),
      changedPaths: ['src/t1.ts'],
      outputUri: 'out/t1.md',
      summary: 'implementation pass 1',
      acceptanceCriteria: ['done'],
    });
    expect(firstInput).not.toHaveProperty('transcript');
    expect(firstInput).not.toHaveProperty('messages');
    expect(reviewCalls[1].input).toMatchObject({
      executorWorkerId: 'w-exec',
      round: 2,
      diffHash: 'b'.repeat(64),
      summary: 'implementation pass 2',
    });

    expect(events.filter((e) => e.type === 'peer_review_reject')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'peer_review_pass')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'peer_review_pass')[0].workerId).toBe('w-rev');
    expect(events.some((e) => e.type === 'task_done')).toBe(true);

    const state = store.loadRun('run-pr')?.taskStates.t1;
    expect(state).toMatchObject({
      status: 'DONE',
      reviewRounds: 2,
      reviewRejects: 1,
      reviewPassed: true,
      reviewVerdict: 'PASS',
    });
    expect(state?.reviewCostUsd).toBeCloseTo(0.05);
  });

  it('disables review in solo mode, skips with SKIPPED_NO_REVIEWER when no distinct reviewer exists, and skips read-only tasks', async () => {
    const wExec = makeWorker('w-exec');
    const wRev = makeWorker('w-rev');
    const writeTask = makeTask('t1', { allowedPaths: ['src'] });

    let soloReviews = 0;
    const soloEvents: RunEvent[] = [];
    const soloExecutor: WorkerExecutor = {
      async run(task) {
        return doneManifest(task.taskId, { outputUri: task.outputUri });
      },
      async review() {
        soloReviews += 1;
        return { verdict: 'PASS', summary: '', costUsd: 0 };
      },
    };
    const soloDispatcher = createOrchestratorDispatcher({
      executor: soloExecutor,
      workers: [wExec, wRev],
      architectureMode: 'solo',
      peerReview: makePolicy(),
      onEvent: (ev) => soloEvents.push(ev),
    });
    const soloResult = await soloDispatcher.run({ goal: 'solo', tasks: [writeTask] });
    expect(soloResult.outcome).toBe('ALL_DONE');
    expect(soloResult.stats.done).toBe(1);
    expect(soloReviews).toBe(0);
    expect(soloEvents.some((e) => e.type === 'peer_review_skipped' && e.detail === 'SOLO_DISABLED')).toBe(
      true,
    );

    let singleReviews = 0;
    const singleEvents: RunEvent[] = [];
    const singleExecutor: WorkerExecutor = {
      async run(task) {
        return doneManifest(task.taskId, { outputUri: task.outputUri });
      },
      async review() {
        singleReviews += 1;
        return { verdict: 'PASS', summary: '', costUsd: 0 };
      },
    };
    const singleDispatcher = createOrchestratorDispatcher({
      executor: singleExecutor,
      workers: [wExec],
      architectureMode: 'orchestrator',
      peerReview: makePolicy(),
      onEvent: (ev) => singleEvents.push(ev),
    });
    const singleResult = await singleDispatcher.run({ goal: 'single', tasks: [writeTask] });
    expect(singleResult.outcome).toBe('ALL_DONE');
    expect(singleResult.stats.done).toBe(1);
    expect(singleReviews).toBe(0);
    expect(
      singleEvents.some(
        (e) => e.type === 'peer_review_skipped' && (e.detail ?? '').includes('SKIPPED_NO_REVIEWER'),
      ),
    ).toBe(true);

    let readOnlyReviews = 0;
    const readOnlyEvents: RunEvent[] = [];
    const readOnlyExecutor: WorkerExecutor = {
      async run(task) {
        return doneManifest(task.taskId, { outputUri: task.outputUri, changedPaths: [] });
      },
      async review() {
        readOnlyReviews += 1;
        return { verdict: 'PASS', summary: '', costUsd: 0 };
      },
    };
    const readOnlyDispatcher = createOrchestratorDispatcher({
      executor: readOnlyExecutor,
      workers: [wExec, wRev],
      architectureMode: 'orchestrator',
      peerReview: makePolicy(),
      onEvent: (ev) => readOnlyEvents.push(ev),
    });
    const readOnlyResult = await readOnlyDispatcher.run({
      goal: 'read-only',
      tasks: [makeTask('r1', { allowedPaths: [] })],
    });
    expect(readOnlyResult.outcome).toBe('ALL_DONE');
    expect(readOnlyReviews).toBe(0);
    expect(readOnlyEvents.some((e) => e.type.startsWith('peer_review_'))).toBe(false);
  });

  it('handles reviewer worker faults by trying another distinct reviewer, or skipping when none remains', async () => {
    const wExec = makeWorker('w-exec', { providerId: 'p1', accountKey: 'a1' });
    const wRev1 = makeWorker('w-rev1', { providerId: 'p2', accountKey: 'a2' });
    const wRev2 = makeWorker('w-rev2', { providerId: 'p3', accountKey: 'a3' });
    const task = makeTask('t1', { allowedPaths: ['src'] });

    const calls: string[] = [];
    const events: RunEvent[] = [];
    const executor: WorkerExecutor = {
      async run(t) {
        return doneManifest(t.taskId, { outputUri: t.outputUri });
      },
      async review(_input, worker) {
        calls.push(worker.workerId);
        if (worker.workerId === 'w-rev1') {
          throw { status: 429, retryAfterSec: 5, message: 'rate limited' };
        }
        return { verdict: 'PASS', summary: 'ok', costUsd: 0.01 };
      },
    };
    const dispatcher = createOrchestratorDispatcher({
      executor,
      workers: [wExec, wRev1, wRev2],
      architectureMode: 'demiurge',
      peerReview: makePolicy({ maxRounds: 2, reviewerStrategy: 'any_other_worker' }),
      onEvent: (ev) => events.push(ev),
    });
    const result = await dispatcher.run({ goal: 'reviewer fault fallback', tasks: [task] });
    expect(result.outcome).toBe('ALL_DONE');
    expect(result.stats.done).toBe(1);
    expect(calls).toEqual(['w-rev1', 'w-rev2']);
    expect(
      events.some((e) => e.type === 'peer_review_worker_fault' && e.workerId === 'w-rev1'),
    ).toBe(true);
    expect(events.some((e) => e.type === 'peer_review_pass' && e.workerId === 'w-rev2')).toBe(true);

    const calls2: string[] = [];
    const events2: RunEvent[] = [];
    const executor2: WorkerExecutor = {
      async run(t) {
        return doneManifest(t.taskId, { outputUri: t.outputUri });
      },
      async review(_input, worker) {
        calls2.push(worker.workerId);
        throw { status: 503, message: 'service unavailable' };
      },
    };
    const dispatcher2 = createOrchestratorDispatcher({
      executor: executor2,
      workers: [wExec, wRev1],
      architectureMode: 'demiurge',
      peerReview: makePolicy({ maxRounds: 2, reviewerStrategy: 'any_other_worker' }),
      onEvent: (ev) => events2.push(ev),
    });
    const result2 = await dispatcher2.run({ goal: 'reviewer fault skip', tasks: [task] });
    expect(result2.outcome).toBe('ALL_DONE');
    expect(result2.stats.done).toBe(1);
    expect(calls2).toEqual(['w-rev1']);
    expect(events2.some((e) => e.type === 'peer_review_worker_fault')).toBe(true);
    expect(
      events2.some(
        (e) => e.type === 'peer_review_skipped' && (e.detail ?? '').includes('SKIPPED_NO_REVIEWER'),
      ),
    ).toBe(true);
  });

  it('fails closed on invalid verdict per onExhausted policy and supports accept_with_warn', async () => {
    const wExec = makeWorker('w-exec', { providerId: 'p1', accountKey: 'a1' });
    const wRev = makeWorker('w-rev', { providerId: 'p2', accountKey: 'a2' });
    const t1 = makeTask('t1', { allowedPaths: ['src'] });
    const t2 = makeTask('t2', { dependsOn: ['t1'], allowedPaths: ['src'] });

    const invalidEvents: RunEvent[] = [];
    let reviewCalls = 0;
    const invalidExecutor: WorkerExecutor = {
      async run(task) {
        return doneManifest(task.taskId, { outputUri: task.outputUri });
      },
      async review() {
        reviewCalls += 1;
        return { verdict: 'MAYBE', blockers: [], summary: 'bad shape', costUsd: 0 };
      },
    };
    const invalidDispatcher = createOrchestratorDispatcher({
      executor: invalidExecutor,
      workers: [wExec, wRev],
      architectureMode: 'orchestrator',
      peerReview: makePolicy({ maxRounds: 2, onExhausted: 'escalate' }),
      onEvent: (ev) => invalidEvents.push(ev),
    });
    const invalidResult = await invalidDispatcher.run({ goal: 'invalid verdict', tasks: [t1, t2] });
    expect(reviewCalls).toBe(1);
    expect(invalidResult.outcome).toBe('ESCALATION');
    expect(invalidResult.stats.escalated).toBe(1);
    expect(invalidResult.stats.skipped).toBe(1);
    expect(invalidResult.stats.reviewRejects).toBe(0);
    expect(invalidResult.escalations[0]).toMatchObject({
      taskId: 't1',
      code: 'PEER_REVIEW_EXHAUSTED',
      detail: 'INVALID_VERDICT',
    });
    expect(invalidResult.manifests.map((m) => [m.taskId, m.status])).toEqual([
      ['t1', 'ESCALATED'],
      ['t2', 'SKIPPED'],
    ]);
    expect(
      invalidEvents.some(
        (e) => e.type === 'peer_review_exhausted' && (e.detail ?? '').includes('INVALID_VERDICT'),
      ),
    ).toBe(true);

    const warnEvents: RunEvent[] = [];
    const warnExecutor: WorkerExecutor = {
      async run(task) {
        return doneManifest(task.taskId, { outputUri: task.outputUri });
      },
      async review() {
        return { verdict: 'REJECT', blockers: ['minor nit'], summary: 'nits', costUsd: 0.01 };
      },
    };
    const warnDispatcher = createOrchestratorDispatcher({
      executor: warnExecutor,
      workers: [wExec, wRev],
      architectureMode: 'orchestrator',
      peerReview: makePolicy({ maxRounds: 1, onExhausted: 'accept_with_warn' }),
      onEvent: (ev) => warnEvents.push(ev),
    });
    const warnResult = await warnDispatcher.run({ goal: 'accept warn', tasks: [t1] });
    expect(warnResult.outcome).toBe('ALL_DONE');
    expect(warnResult.stats.done).toBe(1);
    expect(warnResult.stats.reviewRejects).toBe(1);
    expect(warnResult.manifests[0]).toMatchObject({ taskId: 't1', status: 'DONE' });
    expect(warnEvents.some((e) => e.type === 'peer_review_accepted_with_warning')).toBe(true);
  });

  it('stops the repair loop on unchanged diffHash (NO_DIFF) without a third execution or second review', async () => {
    const wExec = makeWorker('w-exec', { providerId: 'p1', accountKey: 'a1' });
    const wRev = makeWorker('w-rev', { providerId: 'p2', accountKey: 'a2' });
    const sameHash = 'c'.repeat(64);
    let runs = 0;
    let reviews = 0;
    const executor: WorkerExecutor = {
      async run(task) {
        runs += 1;
        return doneManifest(task.taskId, {
          outputUri: task.outputUri,
          diffHash: sameHash,
        });
      },
      async review() {
        reviews += 1;
        return { verdict: 'REJECT', blockers: ['still broken'], summary: 'no change', costUsd: 0.01 };
      },
    };
    const dispatcher = createOrchestratorDispatcher({
      executor,
      workers: [wExec, wRev],
      architectureMode: 'orchestrator',
      peerReview: makePolicy({
        maxRounds: 2,
        stopOnPassOrNoDiff: true,
        onExhausted: 'escalate',
        reviewerStrategy: 'different_provider',
      }),
    });
    const result = await dispatcher.run({
      goal: 'no-diff spin guard',
      tasks: [makeTask('t1', { allowedPaths: ['src'] })],
    });
    expect(runs).toBe(2);
    expect(reviews).toBe(1);
    expect(result.outcome).toBe('ESCALATION');
    expect(result.stats.reviewRejects).toBe(1);
    expect(result.escalations[0]).toMatchObject({
      taskId: 't1',
      code: 'PEER_REVIEW_EXHAUSTED',
      detail: 'NO_DIFF',
    });
    expect(result.manifests[0].status).toBe('ESCALATED');
  });
});
