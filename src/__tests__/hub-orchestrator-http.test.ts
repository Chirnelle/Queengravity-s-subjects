import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { handleHubRequest } from '../hub/httpRoutes';
import { HubStateStore } from '../hub/stateStore';
import { createOrchestratorService } from '../hub/orchestrator/adapters';
import type { DagTaskNode, WorkerExecutor, WorkerSlot } from '../hub/orchestrator';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function makeTask(id: string): DagTaskNode {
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
  };
}

function workerSlot(): WorkerSlot {
  return {
    workerId: 'w1',
    providerId: 'prov-a',
    accountKey: 'default',
    tier: 'tier_standard',
    maxConcurrency: 4,
    inFlight: 0,
    state: 'IDLE',
    routable: true,
  };
}

function fakeStore(architecture: Record<string, unknown> = { mode: 'orchestrator' }) {
  const state: any = {
    routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    architecture,
    peerReview: null,
    providerPriority: { enabled: false, order: [] },
    cooldowns: {},
  };
  const configs: any = { providers: { version: 1, providers: [] }, tiers: { version: 1, tiers: {} } };
  return {
    getState: () => state,
    getConfigs: () => configs,
    getVisibleProviders: () => [],
  } as any;
}

function doneExecutor(): WorkerExecutor {
  return {
    run: async (task, worker, ctx) => ({
      taskId: task.taskId,
      status: 'DONE',
      outputUri: task.outputUri,
      summary: `Completed ${task.taskId}`,
      changedPaths: [],
      metrics: { tokensUsed: 12, workerId: worker.workerId, durationMs: 1, attempts: Math.max(1, ctx.attempt) },
    }),
  };
}

function setup(service?: ReturnType<typeof createOrchestratorService>) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hub-orch-http-'));
  roots.push(root);
  mkdirSync(path.join(root, 'hub'), { recursive: true });
  const store = new HubStateStore({ dataDir: root, watch: false } as any);
  const orchestrator =
    service ??
    createOrchestratorService({
      store: fakeStore(),
      tasks: {} as any,
      workerSlots: [workerSlot()],
      executor: doneExecutor(),
      longPollMaxMs: 1000,
      longPollDefaultMs: 1000,
    });
  return { root, hubDir: path.join(root, 'hub'), store, orchestrator };
}

async function callHub(
  ctx: any,
  method: string,
  pathname: string,
  body?: unknown,
  extra: Record<string, unknown> = {},
  token = 'test-token',
) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const req: any = Readable.from(payload ? [Buffer.from(payload)] : []);
  req.method = method;
  req.url = pathname;
  req.headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...(extra.headers as any || {}) };
  let status = 0;
  let text = '';
  const res: any = {
    writableEnded: false,
    destroyed: false,
    writeHead(code: number) {
      status = code;
      return this;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) text += String(chunk);
      this.writableEnded = true;
    },
    on() {
      return this;
    },
    once() {
      return this;
    },
  };
  const handled = handleHubRequest(req, res, {
    store: ctx.store,
    tasks: { abortTask: vi.fn() } as any,
    quota: {} as any,
    token: 'test-token',
    instance: 'test',
    hubDir: ctx.hubDir,
    orchestrator: ctx.orchestrator,
    ...extra.options,
  });
  const started = Date.now();
  while (!res.writableEnded && Date.now() - started < 3000) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  let json: any;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { handled, status, json, text };
}

describe('Batch 2 — orchestrator HTTP routes', () => {
  it('requires bearer auth and rejects foreign origins', async () => {
    const ctx = setup();
    const unauthorized = await callHub(ctx, 'GET', '/_hub/orchestrator/capabilities', undefined, {}, 'wrong');
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.json).toMatchObject({ ok: false, error: 'unauthorized' });

    const foreign = await callHub(ctx, 'GET', '/_hub/orchestrator/capabilities', undefined, {
      headers: { origin: 'http://evil.example' },
    });
    expect(foreign.status).toBe(403);
    expect(foreign.json).toMatchObject({ ok: false, error: 'origin_not_allowed' });
  });

  it('creates a run, long-polls wait, reads a manifest, and keeps responses bounded without leaking the token', async () => {
    const ctx = setup();
    const caps = await callHub(ctx, 'GET', '/_hub/orchestrator/capabilities');
    expect(caps.status).toBe(200);
    expect(caps.json).toMatchObject({
      ok: true,
      architecture: { mode: 'orchestrator', blocked: false },
      workerCount: 1,
      tiers: { tier_standard: 1 },
    });
    expect(caps.text).not.toContain('test-token');

    const created = await callHub(ctx, 'POST', '/_hub/orchestrator/runs', {
      goal: 'HTTP run',
      tasks: [makeTask('t1'), makeTask('t2')],
      maxParallel: 2,
    });
    expect(created.status).toBe(200);
    expect(created.json).toMatchObject({ ok: true, workers: 1 });
    const runId = created.json.runId as string;
    expect(runId).toMatch(/^run-/);

    const waited = await callHub(
      ctx,
      'GET',
      `/_hub/orchestrator/runs/${encodeURIComponent(runId)}/wait?sinceSeq=0&timeoutMs=1000`,
    );
    expect(waited.status).toBe(200);
    expect(waited.json).toMatchObject({ ok: true, runId, status: 'ALL_DONE', outcome: 'ALL_DONE', done: true });
    expect(waited.json.stats.mainWakeups).toBeGreaterThanOrEqual(1);
    expect(waited.json.stats.rpcRounds).toBeLessThanOrEqual(3);
    expect(Buffer.byteLength(waited.text, 'utf8')).toBeLessThanOrEqual(10_000);
    expect(waited.json.stats.bytesReturnedToMain).toBe(Buffer.byteLength(JSON.stringify(waited.json), 'utf8'));
    expect(waited.text).not.toContain('test-token');

    const manifest = await callHub(ctx, 'GET', `/_hub/orchestrator/runs/${encodeURIComponent(runId)}/manifests/t1`);
    expect(manifest.status).toBe(200);
    expect(manifest.json).toMatchObject({
      ok: true,
      runId,
      taskId: 't1',
      manifest: { taskId: 't1', status: 'DONE', summary: 'Completed t1' },
    });
  });

  it('returns precise 400/404/409 errors for invalid queries, missing runs, solo mode, and abort', async () => {
    const ctx = setup();
    const missing = await callHub(ctx, 'GET', '/_hub/orchestrator/runs/missing-run/wait?sinceSeq=0');
    expect(missing.status).toBe(404);
    expect(missing.json).toMatchObject({ ok: false, code: 'ORCH_RUN_NOT_FOUND' });

    const invalidSince = await callHub(ctx, 'GET', '/_hub/orchestrator/runs/missing-run/wait?sinceSeq=abc');
    expect(invalidSince.status).toBe(400);
    expect(invalidSince.json).toMatchObject({ ok: false, error: 'invalid_sinceSeq' });

    const invalidTimeout = await callHub(ctx, 'GET', '/_hub/orchestrator/runs/missing-run/wait?timeoutMs=-1');
    expect(invalidTimeout.status).toBe(400);
    expect(invalidTimeout.json).toMatchObject({ ok: false, error: 'invalid_timeoutMs' });

    const invalidCreate = await callHub(ctx, 'POST', '/_hub/orchestrator/runs', { goal: 'no tasks' });
    expect(invalidCreate.status).toBe(400);
    expect(invalidCreate.json).toMatchObject({ ok: false });

    const missingAbort = await callHub(ctx, 'POST', '/_hub/orchestrator/runs/missing-run/abort', {});
    expect(missingAbort.status).toBe(404);
    expect(missingAbort.json).toMatchObject({ ok: false, code: 'ORCH_RUN_NOT_FOUND' });

    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const hangingCtx = setup(
      createOrchestratorService({
        store: fakeStore(),
        tasks: {} as any,
        workerSlots: [workerSlot()],
        executor: {
          run: (_task, _worker, ctxSignal) =>
            new Promise((_resolve, reject) => {
              started();
              const onAbort = () => reject(Object.assign(new Error('ABORTED'), { name: 'AbortError' }));
              if (ctxSignal.signal.aborted) onAbort();
              else ctxSignal.signal.addEventListener('abort', onAbort, { once: true });
            }),
        },
        longPollMaxMs: 1000,
        longPollDefaultMs: 1000,
      }),
    );
    const created = await callHub(hangingCtx, 'POST', '/_hub/orchestrator/runs', {
      goal: 'hang',
      tasks: [makeTask('t1')],
    });
    expect(created.status).toBe(200);
    await startedPromise;
    const aborted = await callHub(
      hangingCtx,
      'POST',
      `/_hub/orchestrator/runs/${encodeURIComponent(created.json.runId)}/abort`,
      {},
    );
    expect(aborted.status).toBe(200);
    expect(aborted.json).toMatchObject({ ok: true, runId: created.json.runId, status: 'ABORTED' });

    const soloCtx = setup(
      createOrchestratorService({
        store: fakeStore({ mode: 'solo' }),
        tasks: {} as any,
        workerSlots: [workerSlot()],
        executor: doneExecutor(),
      }),
    );
    const soloCaps = await callHub(soloCtx, 'GET', '/_hub/orchestrator/capabilities');
    expect(soloCaps.status).toBe(200);
    expect(soloCaps.json).toMatchObject({ architecture: { mode: 'solo', blocked: true } });
    const blocked = await callHub(soloCtx, 'POST', '/_hub/orchestrator/runs', {
      goal: 'blocked',
      tasks: [makeTask('t1')],
    });
    expect(blocked.status).toBe(409);
    expect(blocked.json).toMatchObject({ ok: false, code: 'SOLO_MODE_ACTIVE' });
  });
});
