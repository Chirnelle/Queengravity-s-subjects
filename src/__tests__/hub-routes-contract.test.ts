/**
 * W2-B regression tests: delegate write-contract failure convergence, dirty-write
 * error passthrough, and thin-dispatcher route group coverage after the
 * httpRoutes.ts -> routes/* split.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CONTRACT_VERSION, type TaskPacket } from '../hub/contractV1';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import type { TaskSnapshot } from '../hub/types';

const dirs: string[] = [];
const runtimes: HubRuntime[] = [];

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) {
    try {
      await runtime.stop();
    } catch {
      /* ignore */
    }
  }
  for (const dir of dirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks();
});

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function makeRuntime(): Promise<{ runtime: HubRuntime; dataDir: string; workDir: string }> {
  const dataDir = tmpDir('hub-routes-contract-');
  const workDir = tmpDir('hub-routes-work-');
  const runtime = await createHubRuntime({ dataDir, port: 0, watch: false, cliReady: true, env: {} });
  runtimes.push(runtime);
  return { runtime, dataDir, workDir };
}

async function call(
  runtime: HubRuntime,
  method: string,
  pathname: string,
  body?: unknown,
  token: string | null = runtime.token,
): Promise<{ status: number; json: any; text: string }> {
  const response = await fetch(`http://127.0.0.1:${runtime.port}${pathname}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

function makePacket(workDir: string, overrides: Partial<TaskPacket> = {}): TaskPacket {
  return {
    packetId: `pkt-${Math.random().toString(36).slice(2, 8)}`,
    title: 'Write task',
    objective: 'Implement the requested change',
    writeDomain: workDir,
    permissionMode: 'acceptEdits',
    tool: 'delegate_heavy_subagent',
    allowedPaths: ['src/a.ts'],
    inputRefs: [],
    acceptanceCriteria: ['All checks pass'],
    retry: { envRetries: 2, codeRepairRounds: 2, fallbackOn: ['429'] },
    contractVersion: CONTRACT_VERSION,
    ...overrides,
  };
}

const trailer = (fields: Record<string, unknown>): string =>
  `<subagent_report>${JSON.stringify(fields)}</subagent_report>`;

function seedTask(runtime: HubRuntime, taskId: string, status: TaskSnapshot['status']): void {
  const now = new Date().toISOString();
  runtime.store.upsertTask({
    taskId,
    title: 'seeded task',
    tool: 'delegate_heavy_subagent',
    status,
    provider: 'workbuddy-cn',
    model: 'workbuddy-default',
    startedAt: now,
    updatedAt: now,
    ...(status === 'completed' ? { endedAt: now } : {}),
    logs: [],
  });
}

describe('dispatch write-contract convergence', () => {
  it('rejects a zero-change delegate write (422) and marks the task failed', async () => {
    const { runtime, workDir } = await makeRuntime();
    const taskId = `task-nochange-${Date.now()}`;
    vi.spyOn(runtime.tasks, 'runDelegate').mockImplementation(async () => {
      seedTask(runtime, taskId, 'completed');
      return {
        taskId,
        text: `I did not touch any files.\n${trailer({ status: 'completed', summary: 'nothing changed' })}`,
        provider: 'workbuddy-cn',
        model: 'workbuddy-default',
        spent: '0',
        tokens: { input: 1, output: 1 },
      } as any;
    });

    const res = await call(runtime, 'POST', '/_hub/delegate', { packet: makePacket(workDir) });
    expect(res.status).toBe(422);
    expect(res.json.ok).toBe(false);
    expect(res.json.code).toBe('NO_CHANGES_WRITTEN');
    expect(res.json.report).toMatchObject({
      status: 'failed',
      failure: {
        code: 'NO_CHANGES_WRITTEN',
        kind: 'app-logic',
        terminal: false,
        retryable: true,
      },
    });
    expect(res.json.contract).toMatchObject({ accepted: false });
    expect((res.json.contract.reasons as string[]).join('\n')).toContain('NO_CHANGES_WRITTEN');
    expect(runtime.store.findTask(taskId)?.status).toBe('failed');
    expect(runtime.store.findTask(taskId)?.error).toContain('NO_CHANGES_WRITTEN');
    const detail = await call(runtime, 'GET', `/_hub/tasks/${taskId}`);
    expect(detail.status).toBe(200);
    expect(detail.json.task.status).toBe('failed');
  });

  it('allows a zero-change delegate write when the packet opts into allowNoChanges', async () => {
    const { runtime, workDir } = await makeRuntime();
    const taskId = `task-allowed-${Date.now()}`;
    vi.spyOn(runtime.tasks, 'runDelegate').mockImplementation(async () => {
      seedTask(runtime, taskId, 'completed');
      return {
        taskId,
        text: `No edits needed.\n${trailer({ status: 'completed', summary: 'already done' })}`,
        provider: 'workbuddy-cn',
        model: 'workbuddy-default',
        spent: '0',
        tokens: { input: 1, output: 1 },
      } as any;
    });

    const res = await call(runtime, 'POST', '/_hub/delegate', {
      packet: makePacket(workDir, { allowNoChanges: true }),
    });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.contract).toMatchObject({ accepted: true });
    expect(res.json.report).toMatchObject({ status: 'completed' });
    expect(res.json.report.failure).toBeUndefined();
    expect(runtime.store.findTask(taskId)?.status).toBe('completed');
  });

  it('maps out-of-scope writes to OUT_OF_SCOPE_WRITE and fails the task', async () => {
    const { runtime, workDir } = await makeRuntime();
    const taskId = `task-oos-${Date.now()}`;
    vi.spyOn(runtime.tasks, 'runDelegate').mockImplementation(async () => {
      seedTask(runtime, taskId, 'completed');
      return {
        taskId,
        text: `Done.\n${trailer({ status: 'completed', summary: 'wrote elsewhere', changedPaths: ['src/b.ts'] })}`,
        provider: 'workbuddy-cn',
        model: 'workbuddy-default',
        spent: '0',
        tokens: { input: 1, output: 1 },
      } as any;
    });

    const res = await call(runtime, 'POST', '/_hub/delegate', { packet: makePacket(workDir) });
    expect(res.status).toBe(422);
    expect(res.json.ok).toBe(false);
    expect(res.json.code).toBe('OUT_OF_SCOPE_WRITE');
    expect(res.json.report).toMatchObject({
      status: 'failed',
      failure: {
        code: 'OUT_OF_SCOPE_WRITE',
        kind: 'app-logic',
        terminal: false,
        retryable: true,
      },
    });
    expect(res.json.contract).toMatchObject({ accepted: false });
    expect((res.json.contract.reasons as string[]).join('\n')).toContain('changedPath not allowed');
    expect(runtime.store.findTask(taskId)?.status).toBe('failed');
  });

  it('passes through DIRTY_WRITE_ABORTED structured details', async () => {
    const { runtime, workDir } = await makeRuntime();
    const dirty = Object.assign(
      new Error('Candidate node-1 modified allowed paths before failing; fallback aborted.'),
      {
        code: 'DIRTY_WRITE_ABORTED',
        status: 409,
        details: {
          dirtyPaths: ['src/a.ts'],
          actualChangedPaths: ['src/a.ts'],
          actualDiffHash: 'deadbeef'.repeat(8),
          partialWriteState: 'dirty_modified',
          failed_candidate: 'node-1',
        },
      },
    );
    vi.spyOn(runtime.tasks, 'runDelegate').mockRejectedValue(dirty);

    const res = await call(runtime, 'POST', '/_hub/delegate', { packet: makePacket(workDir) });
    expect(res.status).toBe(409);
    expect(res.json.ok).toBe(false);
    expect(res.json.code).toBe('DIRTY_WRITE_ABORTED');
    expect(res.json.dirtyPaths).toEqual(['src/a.ts']);
    expect(res.json.actualDiffHash).toBe('deadbeef'.repeat(8));
    expect(res.json.partialWriteState).toBe('dirty_modified');
    expect(res.json.report).toMatchObject({ status: 'failed' });
    expect(res.json.contract).toMatchObject({ accepted: false });
  });
});

describe('route group dispatch after the routes/* split', () => {
  it('dispatches UI, auth, health, provider, orchestrator, boss, dispatch and swarm groups', async () => {
    const { runtime } = await makeRuntime();

    // UI page is served without Bearer token; other routes still require auth.
    const ui = await call(runtime, 'GET', '/_hub/ui', undefined, null);
    expect(ui.status).toBe(200);
    expect(ui.text).toContain('<!DOCTYPE html>');
    const unauthorized = await call(runtime, 'GET', '/_hub/state', undefined, null);
    expect(unauthorized.status).toBe(401);

    // healthRoutes
    const health = await call(runtime, 'GET', '/_hub/health');
    expect(health.status).toBe(200);
    expect(health.json).toMatchObject({ ok: true, name: 'subject-harness' });
    const telemetry = await call(runtime, 'POST', '/_hub/telemetry/report', { phase: 'start', id: 'probe' });
    expect(telemetry.status).toBe(200);
    expect(telemetry.json).toMatchObject({ ok: true });

    // providerAuthRoutes
    const snapshot = await call(runtime, 'GET', '/_hub/workbuddy/snapshot');
    expect(snapshot.status).toBe(200);
    expect(snapshot.json.ok).toBe(true);
    const resetDay = await call(runtime, 'POST', '/_hub/workbuddy/free-quota/reset-day', {});
    expect([200, 503]).toContain(resetDay.status);
    if (resetDay.status === 503) expect(resetDay.json.error).toBe('workbuddy_quota_unavailable');
    else expect(resetDay.json.ok).toBe(true);

    // orchestratorRoutes
    const state = await call(runtime, 'GET', '/_hub/state');
    expect(state.status).toBe(200);
    expect(Array.isArray(state.json.tasks ?? state.json.state?.tasks)).toBe(true);
    const reload = await call(runtime, 'POST', '/_hub/config/reload', {});
    expect(reload.status).toBe(200);
    expect(reload.json).toMatchObject({ ok: true });

    // bossRoutes
    const mainAgent = await call(runtime, 'GET', '/_hub/main-agent');
    expect(mainAgent.status).toBe(200);
    expect(mainAgent.json.ok).toBe(true);
    expect(mainAgent.json.mainAgent).toBeTruthy();
    const direct = await call(runtime, 'POST', '/_hub/main-agent/mode', { operatingMode: 'direct' });
    expect(direct.status).toBe(200);
    expect(direct.json.ok).toBe(true);

    // dispatchRoutes (GET tasks branch; POST is covered by the delegate tests above)
    const missingTask = await call(runtime, 'GET', '/_hub/tasks/no-such-task');
    expect(missingTask.status).toBe(404);
    expect(missingTask.json.code).toBe('task_not_found');

    // swarmRoutes
    const swarm = await call(runtime, 'GET', '/_hub/swarm/status');
    expect(swarm.status).toBe(200);
    expect(swarm.json.ok).toBe(true);
    expect(swarm.json.capabilities).toBeTruthy();
  });
});
