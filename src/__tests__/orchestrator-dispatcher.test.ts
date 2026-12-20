import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  OrchestratorKernelCrashError,
  ORCH_DAG_CYCLE,
  ORCH_RESUME_INVALID,
  createFileBlackboardStore,
  createOrchestratorDispatcher,
  type DagSpec,
  type DagTaskNode,
  type TaskManifest,
  type WorkerExecutor,
  type WorkerSlot,
} from '../hub/orchestrator';

const tempDirs: string[] = [];
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-dispatch-'));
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

function makeTask(id: string, overrides: Partial<DagTaskNode> = {}): DagTaskNode {
  return {
    taskId: id,
    title: `Task ${id}`,
    objective: `Do ${id}`,
    dependsOn: [],
    tier: 'tier_standard',
    mode: 'batch_idempotent',
    writeDomain: '.',
    allowedPaths: [],
    inputUris: [],
    outputUri: `out/${id}.md`,
    acceptanceCriteria: ['done'],
    ...overrides,
  };
}

function makeWorker(
  workerId: string,
  tier: WorkerSlot['tier'] = 'tier_standard',
  overrides: Partial<WorkerSlot> = {},
): WorkerSlot {
  return {
    workerId,
    providerId: `provider-${workerId}`,
    accountKey: `acct-${workerId}`,
    tier,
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
    summary: `Completed ${taskId}`,
    changedPaths: [],
    metrics: { tokensUsed: 10, workerId: '', durationMs: 1, attempts: 1 },
    ...overrides,
  };
}

function makeClock(start = 1000) {
  let current = start;
  const sleeps: number[] = [];
  return {
    get now() {
      return current;
    },
    sleeps,
    nowFn: () => current,
    sleepFn: async (ms: number) => {
      sleeps.push(ms);
      current += ms;
    },
  };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor timed out');
    await flush();
  }
}

describe('Plan A Step 1 — OrchestratorDispatcher core execution', () => {
  it('runs a 30-task DAG through 6 injected 429/402/503/timeout/network/profile_busy faults with zero logic failures and a <=10k wait result', async () => {
    const base = tmp();
    const store = createFileBlackboardStore(base);
    const clock = makeClock();
    const tasks = Array.from({ length: 30 }, (_, i) =>
      makeTask(`t${i}`, {
        allowedPaths: ['src'],
        outputUri: `out/t${i}.md`,
      }),
    );
    const faultPlan = new Map<string, unknown>([
      ['t0', { status: 429, retryAfterSec: 5, message: 'rate limited' }],
      ['t5', { status: 402, message: 'payment required quota exhausted' }],
      ['t10', { status: 503, message: 'service unavailable' }],
      ['t15', new Error('request timed out after 30s')],
      ['t20', new Error('ECONNRESET socket hang up')],
      ['t25', new Error('profile_busy: workbuddy profile busy')],
    ]);
    const attempts = new Map<string, number>();
    const executor: WorkerExecutor = {
      async run(task, worker, ctx) {
        const n = (attempts.get(task.taskId) ?? 0) + 1;
        attempts.set(task.taskId, n);
        if (n === 1 && faultPlan.has(task.taskId)) {
          throw faultPlan.get(task.taskId);
        }
        return doneManifest(task.taskId, {
          outputUri: task.outputUri,
          summary: `Completed ${task.taskId} ${'x'.repeat(250)}`,
          changedPaths: [`src/${task.taskId}.ts`],
          metrics: { tokensUsed: 10, workerId: worker.workerId, durationMs: 1, attempts: ctx.attempt },
        });
      },
    };
    const workers = Array.from({ length: 8 }, (_, i) => makeWorker(`w${i}`, 'tier_standard'));
    const dispatcher = createOrchestratorDispatcher({
      executor,
      workers,
      store,
      now: clock.nowFn,
      sleep: clock.sleepFn,
      maxParallel: 3,
    });
    const result = await dispatcher.run(
      { goal: '30 independent write tasks', tasks, maxParallel: 3 },
      { runId: 'run-30' },
    );

    expect(result.runId).toBe('run-30');
    expect(result.outcome).toBe('ALL_DONE');
    expect(result.stats.total).toBe(30);
    expect(result.stats.done).toBe(30);
    expect(result.stats.logicFailures).toBe(0);
    expect(result.stats.workerFaults).toBe(6);
    expect(result.stats.workerSwitches).toBe(6);
    expect(result.stats.reviewRejects).toBe(0);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(10000);
    expect(result.stats.bytesReturnedToMain).toBeGreaterThan(0);
    expect(result.stats.bytesReturnedToMain).toBeLessThanOrEqual(10000);
    expect(result.manifests.length).toBeGreaterThan(0);
    expect(result.manifests.every((m) => m.status === 'DONE')).toBe(true);

    const stored = store.loadRun('run-30');
    expect(stored?.status).toBe('ALL_DONE');
    expect(stored?.stats.done).toBe(30);
    expect(Object.values(stored?.taskStates ?? {}).every((s) => s.status === 'DONE')).toBe(true);
    for (const task of tasks) {
      const manifest = store.loadManifest('run-30', task.taskId);
      expect(manifest?.status).toBe('DONE');
      expect(manifest?.metrics.workerId).toMatch(/^w\d$/);
      expect(Buffer.byteLength(JSON.stringify(manifest), 'utf8')).toBeLessThanOrEqual(1024);
    }
    const events = store.loadEvents('run-30');
    expect(events.filter((e) => e.type === 'worker_fault')).toHaveLength(6);
    expect(events.filter((e) => e.type === 'task_done')).toHaveLength(30);
    expect(events.some((e) => e.type === 'task_escalated')).toBe(false);
    expect(events.some((e) => e.type === 'run_completed')).toBe(true);
    expect(fs.existsSync(path.join(base, 'runs', 'run-30', 'run.json'))).toBe(true);
    expect(fs.existsSync(path.join(base, 'runs', 'run-30', 'events.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(base, 'runs', 'run-30', 'manifests', 't0.json'))).toBe(true);
  });

  it('serializes overlapping write tasks while allowing read-only and disjoint write tasks to run concurrently', async () => {
    const tasks = [
      makeTask('w1', { allowedPaths: ['src/a'] }),
      makeTask('w2', { allowedPaths: ['src/a/b.ts'] }),
      makeTask('w3', { allowedPaths: ['docs'] }),
      makeTask('r1', { allowedPaths: [] }),
    ];
    const started: string[] = [];
    const finished: string[] = [];
    const pending = new Map<string, () => void>();
    let active = 0;
    let maxActive = 0;
    const executor: WorkerExecutor = {
      run(task) {
        started.push(task.taskId);
        active += 1;
        maxActive = Math.max(maxActive, active);
        return new Promise<TaskManifest>((resolve) => {
          pending.set(task.taskId, () => {
            active -= 1;
            finished.push(task.taskId);
            resolve(
              doneManifest(task.taskId, {
                summary: 'src/a and docs updated',
              }),
            );
          });
        });
      },
    };
    const workers = Array.from({ length: 4 }, (_, i) => makeWorker(`w${i}`, 'tier_standard'));
    const dispatcher = createOrchestratorDispatcher({ executor, workers, maxParallel: 4 });
    const runPromise = dispatcher.run({ goal: 'overlap', tasks, maxParallel: 4 });

    await waitFor(() => started.length >= 3);
    expect(started).toEqual(expect.arrayContaining(['w1', 'w3', 'r1']));
    expect(started).not.toContain('w2');
    expect(maxActive).toBe(3);

    pending.get('w1')?.();
    await waitFor(() => started.includes('w2'));
    expect(finished).toContain('w1');

    pending.get('w3')?.();
    pending.get('r1')?.();
    pending.get('w2')?.();
    const result = await runPromise;
    expect(result.outcome).toBe('ALL_DONE');
    expect(result.stats.done).toBe(4);
    expect(started.indexOf('w2')).toBeGreaterThan(started.indexOf('w1'));
    expect(maxActive).toBe(3);
  });

  it('escalates after 2 task-fault logic failures, prefers an alternate same-tier worker on retry, and cascades SKIPPED downstream', async () => {
    const tasks = [makeTask('t1'), makeTask('t2', { dependsOn: ['t1'] })];
    const workerChain: string[] = [];
    let downstreamRuns = 0;
    const executor: WorkerExecutor = {
      async run(task, worker) {
        if (task.taskId === 't1') {
          workerChain.push(worker.workerId);
          throw new Error('AssertionError: expected 1 to be 2 (vitest unit test failed)');
        }
        downstreamRuns += 1;
        return doneManifest(task.taskId);
      },
    };
    const dispatcher = createOrchestratorDispatcher({
      executor,
      workers: [makeWorker('wA'), makeWorker('wB')],
      maxParallel: 1,
    });
    const result = await dispatcher.run({ goal: 'logic failure', tasks }, { maxParallel: 1 });
    expect(result.outcome).toBe('ESCALATION');
    expect(result.stats.logicFailures).toBe(2);
    expect(result.stats.workerFaults).toBe(0);
    expect(result.stats.escalated).toBe(1);
    expect(result.stats.skipped).toBe(1);
    expect(result.stats.done).toBe(0);
    expect(workerChain).toEqual(['wA', 'wB']);
    expect(downstreamRuns).toBe(0);
    expect(result.escalations).toHaveLength(1);
    expect(result.escalations[0]).toMatchObject({ taskId: 't1', code: 'TEST_FAILURE', attempts: 2 });
    const t1Manifest = result.manifests.find((m) => m.taskId === 't1');
    const t2Manifest = result.manifests.find((m) => m.taskId === 't2');
    expect(t1Manifest?.status).toBe('ESCALATED');
    expect(t1Manifest?.failure).toMatchObject({ code: 'TEST_FAILURE', class: 'task_fault' });
    expect(t2Manifest?.status).toBe('SKIPPED');
  });

  it('treats 429 as worker fault, waits retryAfterSec cooldown, then completes without logic failures', async () => {
    const clock = makeClock(1000);
    let calls = 0;
    const executor: WorkerExecutor = {
      async run(task) {
        calls += 1;
        if (calls === 1) throw { status: 429, retryAfterSec: 5, message: 'rate limited' };
        return doneManifest(task.taskId);
      },
    };
    const dispatcher = createOrchestratorDispatcher({
      executor,
      workers: [makeWorker('w1')],
      now: clock.nowFn,
      sleep: clock.sleepFn,
      maxParallel: 1,
    });
    const result = await dispatcher.run({ goal: 'cooldown', tasks: [makeTask('t1')] });
    expect(result.outcome).toBe('ALL_DONE');
    expect(calls).toBe(2);
    expect(clock.sleeps).toEqual([5000]);
    expect(result.stats.done).toBe(1);
    expect(result.stats.workerFaults).toBe(1);
    expect(result.stats.workerSwitches).toBe(1);
    expect(result.stats.logicFailures).toBe(0);
  });

  it('fast-fails with ORCH_TIER_POOL_EXHAUSTED when the only eligible worker is EXHAUSTED (402)', async () => {
    const clock = makeClock(1000);
    let calls = 0;
    const executor: WorkerExecutor = {
      async run() {
        calls += 1;
        throw { status: 402, message: 'payment required quota exhausted' };
      },
    };
    const dispatcher = createOrchestratorDispatcher({
      executor,
      workers: [makeWorker('w1')],
      now: clock.nowFn,
      sleep: clock.sleepFn,
      maxParallel: 1,
    });
    const result = await dispatcher.run({ goal: 'exhausted', tasks: [makeTask('t1')] });
    expect(result.outcome).toBe('ESCALATION');
    expect(calls).toBe(1);
    expect(clock.sleeps).toEqual([]);
    expect(result.stats.workerFaults).toBe(1);
    expect(result.stats.logicFailures).toBe(0);
    expect(result.escalations[0]).toMatchObject({
      taskId: 't1',
      code: 'ORCH_TIER_POOL_EXHAUSTED',
      detail: 'TIER_POOL_EXHAUSTED',
    });
    expect(result.manifests[0]).toMatchObject({
      taskId: 't1',
      status: 'ESCALATED',
      failure: { code: 'ORCH_TIER_POOL_EXHAUSTED', class: 'task_fault' },
    });
  });

  it('aborts promptly on AbortSignal, cancels running and pending tasks, and propagates abort to executors', async () => {
    const tasks = [makeTask('t1'), makeTask('t2')];
    let started = 0;
    let abortObserved = 0;
    const events: string[] = [];
    const executor: WorkerExecutor = {
      run(task, _worker, ctx) {
        started += 1;
        return new Promise<TaskManifest>((resolve) => {
          ctx.signal.addEventListener(
            'abort',
            () => {
              abortObserved += 1;
              resolve(doneManifest(task.taskId));
            },
            { once: true },
          );
        });
      },
    };
    const controller = new AbortController();
    const dispatcher = createOrchestratorDispatcher({
      executor,
      workers: [makeWorker('w1')],
      maxParallel: 1,
      onEvent: (ev) => events.push(ev.type),
    });
    const runPromise = dispatcher.run(
      { goal: 'abort', tasks, maxParallel: 1 },
      { signal: controller.signal },
    );
    await waitFor(() => started === 1);
    controller.abort();
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('abort did not return promptly')), 1000),
    );
    const result = await Promise.race([runPromise, timeout]);
    expect(result.outcome).toBe('ABORTED');
    expect(result.stats.done).toBe(0);
    expect(result.manifests.map((m) => m.status)).toEqual(['CANCELED', 'CANCELED']);
    expect(abortObserved).toBeGreaterThanOrEqual(1);
    expect(events).toContain('run_aborted');
  });

  it('resumes after a simulated crash: resets RUNNING->READY and BUSY->IDLE, preserves DONE work, and finishes remaining tasks', async () => {
    const base = tmp();
    const store = createFileBlackboardStore(base);
    const tasks = [
      makeTask('t1'),
      makeTask('t2', { dependsOn: ['t1'] }),
      makeTask('t3', { dependsOn: ['t2'] }),
    ];
    const crashExecutor: WorkerExecutor = {
      async run(task) {
        if (task.taskId === 't2') throw new OrchestratorKernelCrashError();
        return doneManifest(task.taskId);
      },
    };
    const first = createOrchestratorDispatcher({
      executor: crashExecutor,
      workers: [makeWorker('w1')],
      store,
      maxParallel: 1,
    });
    await expect(first.run({ goal: 'crash', tasks }, { runId: 'run-crash' })).rejects.toThrow(
      /Simulated orchestrator kernel crash/i,
    );

    const afterCrash = store.loadRun('run-crash');
    expect(afterCrash?.status).toBe('RUNNING');
    expect(afterCrash?.taskStates.t1.status).toBe('DONE');
    expect(afterCrash?.taskStates.t2.status).toBe('RUNNING');
    expect(afterCrash?.taskStates.t3.status).toBe('PENDING');
    expect(afterCrash?.workerSnapshots.find((w) => w.workerId === 'w1')?.state).toBe('BUSY');
    const crashEvents = store.loadEvents('run-crash');
    expect(crashEvents.filter((e) => e.type === 'task_done')).toHaveLength(1);
    expect(crashEvents.some((e) => e.type === 'run_completed')).toBe(false);

    const resumedRuns: string[] = [];
    const resumeExecutor: WorkerExecutor = {
      async run(task) {
        resumedRuns.push(task.taskId);
        return doneManifest(task.taskId);
      },
    };
    const second = createOrchestratorDispatcher({
      executor: resumeExecutor,
      workers: [makeWorker('w1')],
      store,
      maxParallel: 1,
    });
    const result = await second.resume('run-crash', {});
    expect(result.outcome).toBe('ALL_DONE');
    expect(resumedRuns).toEqual(['t2', 't3']);
    expect(result.stats.done).toBe(3);
    expect(result.manifests.map((m) => [m.taskId, m.status])).toEqual([
      ['t1', 'DONE'],
      ['t2', 'DONE'],
      ['t3', 'DONE'],
    ]);
    const finalRecord = store.loadRun('run-crash');
    expect(finalRecord?.status).toBe('ALL_DONE');
    expect(finalRecord?.workerSnapshots.find((w) => w.workerId === 'w1')?.state).toBe('IDLE');
    const events = store.loadEvents('run-crash');
    expect(events.some((e) => e.type === 'run_resumed')).toBe(true);
    expect(events.filter((e) => e.type === 'task_done')).toHaveLength(3);
    for (const id of ['t1', 't2', 't3']) {
      expect(fs.existsSync(path.join(base, 'runs', 'run-crash', 'manifests', `${id}.json`))).toBe(
        true,
      );
    }
  });

  it('supports store-less ephemeral runs, validates DAGs before execution, and requires a store for resume', async () => {
    let runs = 0;
    const executor: WorkerExecutor = {
      async run(task) {
        runs += 1;
        return doneManifest(task.taskId);
      },
    };
    const dispatcher = createOrchestratorDispatcher({ executor, workers: [makeWorker('w1')] });
    const result = await dispatcher.run({ goal: 'ephemeral', tasks: [makeTask('t1')] });
    expect(result.outcome).toBe('ALL_DONE');
    expect(runs).toBe(1);
    expect(result.manifests).toEqual([expect.objectContaining({ taskId: 't1', status: 'DONE' })]);

    const cyclic: DagSpec = {
      goal: 'cycle',
      tasks: [
        makeTask('a', { dependsOn: ['b'] }),
        makeTask('b', { dependsOn: ['a'] }),
      ],
    };
    await expect(dispatcher.run(cyclic)).rejects.toMatchObject({ code: ORCH_DAG_CYCLE });
    expect(runs).toBe(1);
    await expect(dispatcher.resume('run-x')).rejects.toMatchObject({ code: ORCH_RESUME_INVALID });
  });
});
