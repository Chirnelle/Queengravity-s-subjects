import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  WorkerPool,
  assertManifestValid,
  buildRunWaitResult,
  cascadeSkipDownstream,
  checkManifestAgainstTask,
  classifyOrchestratorFault,
  createEmptyRunStats,
  createFileBlackboardStore,
  enforceManifestQuantities,
  getReadyTaskIds,
  hasWriteDomainOverlap,
  normalizeOverlapPath,
  normalizeTaskManifest,
  packManifestDigest,
  pathsOverlap,
  selectReviewerWorker,
  taskConflictsWithRunning,
  topologicalOrder,
  truncateManifestChars,
  validateDagSpec,
  validateWriteDomainPath,
  ORCH_DAG_CYCLE,
  ORCH_DUPLICATE_TASK,
  ORCH_MANIFEST_INVALID,
  ORCH_UNKNOWN_DEP,
  ORCH_WRITE_DOMAIN_INVALID,
  type DagSpec,
  type DagTaskNode,
  type TaskManifest,
  type TaskStateRecord,
  type WorkerSlot,
} from '../hub/orchestrator';

const tempDirs: string[] = [];
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-step1-'));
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

function makeDag(tasks: DagTaskNode[]): DagSpec {
  return { goal: 'test', tasks };
}

function makeWorker(
  workerId: string,
  tier: WorkerSlot['tier'],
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

describe('Plan A Step 1 — DAG validation', () => {
  it('rejects cycles, unknown dependencies, duplicate ids and self dependencies', () => {
    const cycle = makeDag([
      makeTask('a', { dependsOn: ['b'] }),
      makeTask('b', { dependsOn: ['a'] }),
    ]);
    expect(() => validateDagSpec(cycle)).toThrowError(/cycle/i);
    try {
      validateDagSpec(cycle);
    } catch (e) {
      expect((e as { code?: string }).code).toBe(ORCH_DAG_CYCLE);
    }

    const unknown = makeDag([makeTask('a', { dependsOn: ['ghost'] })]);
    try {
      validateDagSpec(unknown);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as { code?: string }).code).toBe(ORCH_UNKNOWN_DEP);
    }

    const dup = makeDag([makeTask('a'), makeTask('a')]);
    try {
      validateDagSpec(dup);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as { code?: string }).code).toBe(ORCH_DUPLICATE_TASK);
    }

    const self = makeDag([makeTask('a', { dependsOn: ['a'] })]);
    try {
      validateDagSpec(self);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as { code?: string }).code).toBe(ORCH_DAG_CYCLE);
    }
  });

  it('rejects path traversal, write-domain escape and disallowed writeDomain paths', () => {
    const traverse = makeDag([makeTask('a', { allowedPaths: ['../escape.txt'] })]);
    try {
      validateDagSpec(traverse);
      throw new Error('expected throw');
    } catch (e) {
      expect((e as { code?: string }).code).toBe(ORCH_WRITE_DOMAIN_INVALID);
    }

    const outputTraverse = makeDag([makeTask('a', { outputUri: 'src/../../etc/passwd' })]);
    expect(() => validateDagSpec(outputTraverse)).toThrowError(/traversal/i);

    const absoluteEscape = makeDag([
      makeTask('a', {
        writeDomain: '/safe/domain',
        allowedPaths: ['/other/domain/file.ts'],
        outputUri: '/safe/domain/out.md',
      }),
    ]);
    expect(() => validateDagSpec(absoluteEscape)).toThrowError(/escapes writeDomain/i);

    expect(validateWriteDomainPath('src/a.ts', '/safe/domain', 'allowedPaths', 't')).toBe('src/a.ts');
    expect(() => validateWriteDomainPath('C:\\x\\y.ts', '/safe/domain', 'allowedPaths', 't')).toThrow();
  });

  it('rejects symlinked output paths when the writeDomain exists on disk', () => {
    const root = tmp();
    const realDir = path.join(root, 'real');
    fs.mkdirSync(realDir, { recursive: true });
    const linkDir = path.join(root, 'link');
    try {
      fs.symlinkSync(realDir, linkDir, 'junction');
    } catch {
      return; // environment cannot create symlinks; skip gracefully
    }
    const dag = makeDag([
      makeTask('a', {
        writeDomain: root,
        allowedPaths: [path.join(linkDir, 'a.ts')],
        outputUri: path.join(realDir, 'out.md'),
      }),
    ]);
    expect(() => validateDagSpec(dag)).toThrowError(/symlink/i);
  });

  it('accepts valid DAGs and computes topological order', () => {
    const dag = validateDagSpec(
      makeDag([
        makeTask('c', { dependsOn: ['a', 'b'] }),
        makeTask('a'),
        makeTask('b', { dependsOn: ['a'] }),
      ]),
    );
    expect(topologicalOrder(dag.tasks)).toEqual(['a', 'b', 'c']);
  });
});

describe('Plan A Step 1 — readiness, write-domain overlap & cascade skip', () => {
  it('detects parent/child path overlap but not sibling prefix collisions', () => {
    expect(pathsOverlap('src/a', 'src')).toBe(true);
    expect(pathsOverlap('/Repo/Src/A.ts', '/repo/src')).toBe(true);
    expect(pathsOverlap('src/a', 'src2/b')).toBe(false);
    expect(pathsOverlap('./src/./a/', 'src/a')).toBe(true);
    expect(normalizeOverlapPath('.')).toBe('.');
    expect(hasWriteDomainOverlap(['src/a'], ['src/a/b'])).toBe(true);
    expect(hasWriteDomainOverlap([], ['src/a'])).toBe(false);
  });

  it('serializes only overlapping write tasks and lets read-only tasks run concurrently', () => {
    const writerA = makeTask('a', { allowedPaths: ['src/a'] });
    const writerChild = makeTask('b', { allowedPaths: ['src/a/file.ts'] });
    const writerOther = makeTask('c', { allowedPaths: ['docs'] });
    const reader = makeTask('r', { allowedPaths: [] });
    expect(taskConflictsWithRunning(writerChild, [writerA])).toBe(true);
    expect(taskConflictsWithRunning(writerOther, [writerA])).toBe(false);
    expect(taskConflictsWithRunning(reader, [writerA])).toBe(false);
  });

  it('computes ready tasks and cascades SKIPPED only to unstarted downstream tasks', () => {
    const tasks = [
      makeTask('a'),
      makeTask('b', { dependsOn: ['a'] }),
      makeTask('c', { dependsOn: ['b'] }),
      makeTask('done', { dependsOn: ['a'] }),
    ];
    const states: Record<string, TaskStateRecord> = {};
    for (const t of tasks) {
      states[t.taskId] = {
        taskId: t.taskId,
        status: 'PENDING',
        attempts: 0,
        logicFailures: 0,
        reviewRejects: 0,
        workerSwitches: 0,
      };
    }
    expect(getReadyTaskIds(tasks, states)).toEqual(['a']);
    states.a.status = 'DONE';
    expect(getReadyTaskIds(tasks, states)).toEqual(['b', 'done']);
    states.done.status = 'DONE';
    states.b.status = 'RUNNING';
    const skipped = cascadeSkipDownstream('a', tasks, states);
    // b is RUNNING so only c (PENDING) is skipped; downstream of b included.
    expect(skipped).toEqual(['c']);
    expect(states.c.status).toBe('SKIPPED');
    expect(states.b.status).toBe('RUNNING');
  });
});

describe('Plan A Step 1 — fault classifier', () => {
  it('classifies worker faults (429/402/5xx/408/timeout/network/profile_busy)', () => {
    const cases: Array<[unknown, string | undefined]> = [
      [{ status: 429, message: 'too many requests' }, 'COOLDOWN_429'],
      [{ status: 402, message: 'payment required' }, 'EXHAUSTED'],
      [{ status: 503, message: 'service unavailable' }, 'ERROR'],
      [{ status: 408, message: 'request timeout' }, 'ERROR'],
      [new Error('request timed out after 30s'), 'ERROR'],
      [new Error('ECONNRESET socket hang up'), 'ERROR'],
      [new Error('profile_busy: workbuddy profile busy'), 'ERROR'],
      [{ code: 'QUOTA_EXHAUSTED', message: 'quota exhausted' }, 'EXHAUSTED'],
    ];
    for (const [input, expectedState] of cases) {
      const c = classifyOrchestratorFault(input);
      expect(c.faultClass).toBe('worker_fault');
      expect(c.nextWorkerState).toBe(expectedState);
    }
  });

  it('classifies task faults (unit test failure, empty output, invalid JSON)', () => {
    expect(classifyOrchestratorFault(new Error('AssertionError: expected 1 to be 2 (vitest unit test failed)'))).toMatchObject({
      faultClass: 'task_fault',
      code: 'TEST_FAILURE',
    });
    expect(classifyOrchestratorFault(new Error('empty output produced'))).toMatchObject({
      faultClass: 'task_fault',
      code: 'EMPTY_OUTPUT',
    });
    expect(classifyOrchestratorFault(new Error('Unexpected token in invalid JSON response'))).toMatchObject({
      faultClass: 'task_fault',
      code: 'INVALID_JSON',
    });
    expect(classifyOrchestratorFault({ code: '429', message: 'rate limit' }, { faultClass: 'task_fault' })).toMatchObject({
      faultClass: 'task_fault',
    });
  });
});

describe('Plan A Step 1 — WorkerPool health, tiers & backoff', () => {
  it('never downgrades high-tier tasks; upgrade only with explicit allowUpgrade', () => {
    const pool = new WorkerPool([
      makeWorker('fast1', 'tier_fast'),
      makeWorker('std1', 'tier_standard'),
    ]);
    const hard = makeTask('hard', { tier: 'tier_reasoning' });
    expect(pool.selectWorker(hard, { now: 0 })).toBeNull();
    expect(pool.evaluateAvailability(hard, 0).fastFailExhausted).toBe(true);

    const stdTask = makeTask('std', { tier: 'tier_standard' });
    expect(pool.selectWorker(stdTask, { now: 0 })?.workerId).toBe('std1');

    const fastTask = makeTask('fast', { tier: 'tier_fast' });
    // downgrade is never possible; std1 is upgrade-only and allowUpgrade defaults false.
    expect(pool.selectWorker(fastTask, { now: 0 })?.workerId).toBe('fast1');
    const pool2 = new WorkerPool([makeWorker('std1', 'tier_standard')]);
    expect(pool2.selectWorker(fastTask, { now: 0 })).toBeNull();
    const fastUpgrade = makeTask('fast-up', { tier: 'tier_fast', allowUpgrade: true });
    expect(pool2.selectWorker(fastUpgrade, { now: 0 })?.workerId).toBe('std1');
  });

  it('prefers same-tier alternate worker on retry before upgrading', () => {
    const pool = new WorkerPool([
      makeWorker('fast-a', 'tier_fast'),
      makeWorker('fast-b', 'tier_fast'),
      makeWorker('std-a', 'tier_standard'),
    ]);
    const task = makeTask('t', { tier: 'tier_fast', allowUpgrade: true });
    const selected = pool.selectWorker(task, {
      now: 0,
      preferDifferentWorkerIds: ['fast-a'],
    });
    expect(selected?.workerId).toBe('fast-b');
  });

  it('applies 429 retryAfterSec and 5s/15s/45s exponential backoff, then recovers after cooldown', () => {
    const pool = new WorkerPool([makeWorker('w1', 'tier_standard')]);
    pool.markWorkerFault('w1', { faultClass: 'worker_fault', code: 'RATE_LIMITED_429', nextWorkerState: 'COOLDOWN_429', retryAfterSec: 2 }, 1000);
    expect(pool.get('w1')?.state).toBe('COOLDOWN_429');
    expect(pool.get('w1')?.cooldownUntilMs).toBe(3000);
    pool.refresh(2999);
    expect(pool.get('w1')?.state).toBe('COOLDOWN_429');
    pool.refresh(3000);
    expect(pool.get('w1')?.state).toBe('IDLE');
    expect(pool.get('w1')?.cooldownUntilMs).toBeUndefined();
    // A successful recovery resets the consecutive-429 counter.
    pool.markSuccess('w1');

    // Fallback backoff sequence (no retryAfterSec): 5s -> 15s -> 45s.
    pool.markWorkerFault('w1', { faultClass: 'worker_fault', code: 'RATE_LIMITED_429', nextWorkerState: 'COOLDOWN_429' }, 10000);
    expect(pool.get('w1')?.cooldownUntilMs).toBe(15000);
    pool.refresh(15000);
    pool.markWorkerFault('w1', { faultClass: 'worker_fault', code: 'RATE_LIMITED_429', nextWorkerState: 'COOLDOWN_429' }, 20000);
    expect(pool.get('w1')?.cooldownUntilMs).toBe(35000);
    pool.refresh(35000);
    pool.markWorkerFault('w1', { faultClass: 'worker_fault', code: 'RATE_LIMITED_429', nextWorkerState: 'COOLDOWN_429' }, 40000);
    expect(pool.get('w1')?.cooldownUntilMs).toBe(85000);
  });

  it('EXHAUSTED stays terminal, ERROR recovers after 30s, and fast-fail vs cooldown-wait are distinguished', () => {
    const pool = new WorkerPool([
      makeWorker('a', 'tier_standard'),
      makeWorker('b', 'tier_standard'),
    ]);
    const task = makeTask('t');
    pool.markWorkerFault('a', { faultClass: 'worker_fault', code: 'QUOTA_EXHAUSTED', nextWorkerState: 'EXHAUSTED' }, 0);
    pool.markWorkerFault('b', { faultClass: 'worker_fault', code: 'HTTP_503', nextWorkerState: 'ERROR' }, 0);
    expect(pool.get('b')?.cooldownUntilMs).toBe(30000);
    // Literal fast-fail when no RUNNING and all eligible are EXHAUSTED/ERROR.
    expect(pool.evaluateAvailability(task, 1000)).toMatchObject({ available: false, fastFailExhausted: true });
    pool.refresh(30000);
    expect(pool.get('b')?.state).toBe('IDLE');
    expect(pool.get('a')?.state).toBe('EXHAUSTED');
    expect(pool.selectWorker(task, { now: 30000 })?.workerId).toBe('b');

    // Cooldown-only pool reports waitMs instead of fast-fail.
    const pool2 = new WorkerPool([makeWorker('c', 'tier_standard')]);
    pool2.markWorkerFault('c', { faultClass: 'worker_fault', code: 'RATE_LIMITED_429', nextWorkerState: 'COOLDOWN_429', retryAfterSec: 5 }, 1000);
    const avail = pool2.evaluateAvailability(task, 2000);
    expect(avail).toMatchObject({ available: false, fastFailExhausted: false, waitMs: 4000 });
  });

  it('tracks in-flight concurrency per worker and reports busy availability', () => {
    const pool = new WorkerPool([makeWorker('w', 'tier_standard', { maxConcurrency: 2 })]);
    const task = makeTask('t');
    pool.acquire('w');
    expect(pool.get('w')?.state).toBe('BUSY');
    pool.acquire('w');
    expect(pool.evaluateAvailability(task, 0)).toMatchObject({ available: false, anyBusy: true });
    expect(() => pool.acquire('w')).toThrowError(/max concurrency/i);
    pool.release('w');
    pool.release('w');
    expect(pool.get('w')?.state).toBe('IDLE');
  });

  it('reviewer selection requires a distinct worker and prefers diverse/higher tiers', () => {
    const executor = makeWorker('exec', 'tier_fast', { providerId: 'p1', accountKey: 'a1' });
    const sameSource = makeWorker('same', 'tier_reasoning', { providerId: 'p1', accountKey: 'a2' });
    const diverse = makeWorker('diverse', 'tier_standard', { providerId: 'p2', accountKey: 'a3' });
    expect(selectReviewerWorker([executor], executor, 'different_provider')).toBeNull();
    expect(selectReviewerWorker([executor, sameSource, diverse], executor, 'different_provider')?.workerId).toBe('diverse');
    expect(selectReviewerWorker([executor, sameSource, diverse], executor, 'higher_tier')?.workerId).toBe('same');
    expect(selectReviewerWorker([executor, sameSource, diverse], executor, 'any_other_worker')?.workerId).toBe('diverse');
  });
});

describe('Plan A Step 1 — manifests, truncation & summary packing', () => {
  it('redacts secrets, truncates summary/paths and enforces 1024-byte manifest cap', () => {
    const secret = 'sk-abcdefghijklmnopqrstuvwxyz123456';
    const raw = {
      taskId: 't1',
      status: 'DONE',
      outputUri: 'out/t1.md',
      summary: `fixed ${secret} Authorization: Bearer abcdefghijklmnopqrstuvwxyz ${'x'.repeat(600)}`,
      changedPaths: Array.from({ length: 40 }, (_, i) => `src/file-${i}.ts`),
      metrics: { tokensUsed: 123, workerId: 'w1', durationMs: 10, attempts: 1 },
    };
    const m = normalizeTaskManifest(raw);
    expect(m.summary).not.toContain(secret);
    expect(m.summary).not.toContain('abcdefghijklmnopqrstuvwxyz');
    expect(m.summary.length).toBeLessThanOrEqual(300);
    expect(m.changedPaths).toHaveLength(20);
    expect(Buffer.byteLength(JSON.stringify(m), 'utf8')).toBeLessThanOrEqual(1024);
    expect(() => assertManifestValid(m)).not.toThrow();
    expect(() => assertManifestValid({ ...m, summary: 'y'.repeat(301) })).toThrowError(/summary exceeds/);
    expect(() => normalizeTaskManifest({ taskId: 't1', status: 'BOGUS' })).toThrowError(/status/i);
    expect(() => normalizeTaskManifest({ taskId: 't1', summary: 'x' }, { taskId: 't2' })).toThrowError(/mismatch/i);

    // Extreme payload still fits 1024 bytes.
    const huge = normalizeTaskManifest({
      taskId: 't2',
      status: 'DONE',
      outputUri: 'o'.repeat(500),
      summary: 's'.repeat(10000),
      changedPaths: Array.from({ length: 100 }, (_, i) => `dir-${i}/` + 'a'.repeat(400)),
      metrics: { tokensUsed: 1, workerId: 'w'.repeat(500), durationMs: 1, attempts: 1 },
      failure: { code: 'E'.repeat(200), class: 'task_fault', message: 'm'.repeat(5000) },
    });
    expect(Buffer.byteLength(JSON.stringify(huge), 'utf8')).toBeLessThanOrEqual(1024);
    expect(truncateManifestChars('abcdef', 4)).toBe('abc…');
    expect(enforceManifestQuantities(huge).taskId).toBe('t2');
  });

  it('validates changedPaths against write domain / allowedPaths / read-only tasks', () => {
    const task = makeTask('t', { allowedPaths: ['src'], writeDomain: '.' });
    const ok = normalizeTaskManifest({
      taskId: 't',
      status: 'DONE',
      summary: 'ok',
      changedPaths: ['src/a.ts'],
      metrics: { tokensUsed: 1, workerId: 'w', durationMs: 1, attempts: 1 },
    });
    expect(checkManifestAgainstTask(ok, task)).toBeNull();
    const bad = normalizeTaskManifest({ ...ok, changedPaths: ['docs/a.md'] });
    expect(checkManifestAgainstTask(bad, task)).toMatchObject({ code: 'CONTRACT_VIOLATION' });
    const reader = makeTask('r', { allowedPaths: [] });
    expect(checkManifestAgainstTask(ok, reader)?.code).toBe('CONTRACT_VIOLATION');
  });

  it('packs manifest digests under 2500 tokens and RunWaitResult under 10k chars with overflow fallback', () => {
    const manifests: TaskManifest[] = Array.from({ length: 30 }, (_, i) =>
      normalizeTaskManifest({
        taskId: `task-${i}`,
        status: 'DONE',
        outputUri: `out/task-${i}.md`,
        diffHash: 'a'.repeat(64),
        summary: 'Detailed summary ' + 'z'.repeat(250),
        changedPaths: ['src/file-a.ts', 'src/file-b.ts', 'src/file-c.ts'],
        metrics: { tokensUsed: 100 + i, workerId: 'worker-1', durationMs: 50, attempts: 1 },
      }),
    );
    const digest = packManifestDigest(manifests);
    expect(digest.length).toBeGreaterThan(0);
    expect(digest.length).toBeLessThan(2500 * 4);

    const run = {
      version: 1 as const,
      runId: 'run-test',
      status: 'ALL_DONE' as const,
      seq: 1,
      createdAt: 0,
      updatedAt: 0,
      dag: { goal: 'g', tasks: manifests.map((m) => makeTask(m.taskId)) },
      taskStates: {},
      workerSnapshots: [],
      escalations: [],
      stats: { ...createEmptyRunStats(30), done: 30 },
    };
    const result = buildRunWaitResult(run, manifests);
    expect(result.manifests).toHaveLength(30);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(10000);
    expect(result.stats.bytesReturnedToMain).toBeGreaterThan(0);
    expect(result.stats.bytesReturnedToMain).toBeLessThanOrEqual(10000);

    const tight = buildRunWaitResult(run, manifests, {
      maxChars: 1500,
      overflowWriter: () => 'runs/run-test/summary.json',
    });
    expect(JSON.stringify(tight).length).toBeLessThanOrEqual(1500);
    expect(tight.overflowUri).toBe('runs/run-test/summary.json');
  });
});

describe('Plan A Step 1 — FileBlackboardStore atomic JSON + JSONL', () => {
  it('persists run/events/manifests/overflow and falls back to .bak on corrupt primary', () => {
    const base = tmp();
    const store = createFileBlackboardStore(base);
    const run = {
      version: 1 as const,
      runId: 'run-a',
      status: 'RUNNING' as const,
      seq: 1,
      createdAt: 1,
      updatedAt: 1,
      dag: { goal: 'g', tasks: [makeTask('t1')] },
      taskStates: {
        t1: {
          taskId: 't1',
          status: 'PENDING' as const,
          attempts: 0,
          logicFailures: 0,
          reviewRejects: 0,
          workerSwitches: 0,
        },
      },
      workerSnapshots: [],
      escalations: [],
      stats: createEmptyRunStats(1),
    };
    store.initRun(run);
    store.saveRun({ ...run, seq: 2 });
    store.appendEvent('run-a', { seq: 2, ts: 5, type: 'task_started', taskId: 't1', workerId: 'w1' });
    store.appendEvent('run-a', { seq: 3, ts: 6, type: 'task_done', taskId: 't1' });
    expect(store.loadEvents('run-a')).toHaveLength(2);
    const loaded = store.loadRun('run-a');
    expect(loaded?.seq).toBe(2);
    // Corrupt primary -> .bak (seq 1) fallback.
    fs.writeFileSync(path.join(base, 'runs', 'run-a', 'run.json'), '{corrupt', 'utf8');
    const fallback = store.loadRun('run-a');
    expect(fallback?.seq).toBe(1);

    const manifest = normalizeTaskManifest({
      taskId: 't1',
      status: 'DONE',
      summary: 'done',
      changedPaths: [],
      metrics: { tokensUsed: 5, workerId: 'w1', durationMs: 2, attempts: 1 },
    });
    store.saveManifest('run-a', manifest);
    expect(store.loadManifest('run-a', 't1')?.summary).toBe('done');
    expect(store.saveOverflow('run-a', { ok: true })).toBe('runs/run-a/summary.json');
    expect(fs.existsSync(path.join(base, 'runs', 'run-a', 'summary.json'))).toBe(true);

    expect(() => store.loadRun('../escape')).toThrow();
    expect(() => store.saveManifest('run-a', { ...manifest, taskId: '../evil' })).toThrow();
    expect(loadMissing(store, 'nope')).toBeNull();
  });
});

function loadMissing(store: ReturnType<typeof createFileBlackboardStore>, id: string): unknown {
  try {
    return store.loadRun(id);
  } catch {
    return null;
  }
}

describe('Plan A Step 1 — extra guard: WorkerPool snapshot & reset', () => {
  it('normalizes BUSY workers on crash resume', () => {
    const pool = new WorkerPool([makeWorker('w', 'tier_standard', { inFlight: 1, state: 'BUSY' })]);
    pool.prepareForResume(100);
    expect(pool.get('w')).toMatchObject({ state: 'IDLE', inFlight: 0 });
    expect(pool.snapshot()).toHaveLength(1);
  });
});
