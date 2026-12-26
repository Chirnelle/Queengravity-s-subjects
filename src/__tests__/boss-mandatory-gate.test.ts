/**
 * C1/C2 — Mandatory BOSS hard gate (claimed manager directive required) and lead-state persistence.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdvisorCoordinator } from '../hub/bridges/advisorCoordinator';
import { computeWorkspaceId, computeWorkspaceSnapshotHash } from '../hub/bridges/advisorSnapshot';
import { CONTRACT_VERSION, type TaskPacket } from '../hub/contractV1';
import { handleHubRequest } from '../hub/httpRoutes';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import { HubStateStore } from '../hub/stateStore';
import type { DagTaskNode } from '../hub/orchestrator';

const tempDirs: string[] = [];
const servers: http.Server[] = [];
const runtimes: HubRuntime[] = [];

function makeTmp(prefix = 'agy-boss-gate-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** A git repository with one commit: the snapshot hash (like Ask-Neon's) only covers repo roots. */
function makeGitWs(prefix: string): string {
  const dir = makeTmp(prefix);
  const run = (...args: string[]): void => {
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: dir,
      stdio: 'ignore',
    });
  };
  run('init', '-q');
  fs.writeFileSync(path.join(dir, 'README.md'), '# workspace\n', 'utf8');
  run('add', '-A');
  run('commit', '-qm', 'init');
  return dir;
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.stop();
  }
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

function makeNonSoloEnv(): NodeJS.ProcessEnv {
  return { ...process.env, AGY_SOLO: '0', AGY_DELEGATION_DEPTH: '0' };
}

function hubFetch(
  port: number,
  token: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: any; raw: string }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(payload !== undefined
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json: any = raw;
          try {
            json = JSON.parse(raw);
          } catch {
            /* keep raw */
          }
          resolve({ status: res.statusCode ?? 0, json, raw });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function callHubDirect(
  ctx: { store: any; hubDir: string; token: string; orchestrator?: any; advisorCoordinator?: any },
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const req: any = Readable.from(payload ? [Buffer.from(payload)] : []);
  req.method = method;
  req.url = pathname;
  req.headers = {
    authorization: `Bearer ${ctx.token}`,
    'content-type': 'application/json',
  };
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
  handleHubRequest(req, res, {
    store: ctx.store,
    tasks: { abortTask: vi.fn() } as any,
    quota: {} as any,
    token: ctx.token,
    instance: 'test',
    hubDir: ctx.hubDir,
    ...(ctx.orchestrator ? { orchestrator: ctx.orchestrator } : {}),
    ...(ctx.advisorCoordinator ? { advisorCoordinator: ctx.advisorCoordinator } : {}),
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
  return { status, json };
}

async function startMockDaemon(state: { nextDirective: any }) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/v1/directives/facts') {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url?.startsWith('/api/v1/directives/next')) {
        res.end(JSON.stringify({ ok: true, directive: state.nextDirective }));
        return;
      }
      if (req.url?.endsWith('/claim') || req.url?.endsWith('/report')) {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false }));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { port };
}

function makePacket(ws: string, tool: TaskPacket['tool'], packetId: string): TaskPacket {
  return {
    packetId,
    title: 'BOSS gate test task',
    objective: 'Implement the requested change',
    writeDomain: ws,
    permissionMode: 'acceptEdits',
    tool,
    allowedPaths: ['src/allowed'],
    inputRefs: [],
    acceptanceCriteria: ['Requirement is implemented and verified'],
    retry: { envRetries: 2, codeRepairRounds: 2, fallbackOn: ['429'] },
    contractVersion: CONTRACT_VERSION,
  };
}

const trailer = (fields: Record<string, unknown>): string =>
  `<subagent_report>${JSON.stringify(fields)}</subagent_report>`;

function makeFakeTaskResult(tag: string) {
  return {
    taskId: `task-${tag}`,
    sessionId: 'sess-worker',
    text: trailer({ status: 'completed', summary: 'implemented requirement', changedPaths: [], diffHash: '' }),
    provider: 'workbuddy-cn',
    model: 'workbuddy-default',
    spent: '0',
    tokens: { input: 12, output: 7 },
  } as any;
}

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

async function createBossFixture() {
  const dataDir = makeTmp('agy-boss-data-');
  const ws = makeGitWs('agy-boss-ws-');
  fs.mkdirSync(path.join(ws, 'src', 'allowed'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'src', 'allowed', 'file.ts'), 'export const ok = true;\n', 'utf8');
  const daemonState: { nextDirective: any } = { nextDirective: null };
  const daemon = await startMockDaemon(daemonState);
  const runtimeFilePath = path.join(makeTmp('agy-boss-rt-'), 'runtime.json');
  fs.writeFileSync(
    runtimeFilePath,
    JSON.stringify({ host: '127.0.0.1', port: daemon.port, local_token: 'tok-boss-gate-test' }),
    'utf8',
  );
  const runtime = await createHubRuntime({
    dataDir,
    port: 0,
    host: '127.0.0.1',
    cliReady: false,
    watch: false,
    env: makeNonSoloEnv(),
    loadCustomModels: () => [],
    advisor: { runtimeFilePath, allowWriteEdits: true },
  });
  runtimes.push(runtime);

  const enter = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/advisor/lead/enter', {
    sessionId: 'sess-boss',
    workspacePath: ws,
  });
  expect(enter.status).toBe(200);
  expect(enter.json.architectureMode).toBe('boss');

  daemonState.nextDirective = {
    version: 1,
    directiveId: 'dir-gate-001',
    chainId: 'chain-gate-001',
    hopCount: 1,
    maxHops: 2,
    status: 'RELEASED',
    workspacePath: ws,
    sessionId: 'sess-boss',
    snapshotHash: computeWorkspaceSnapshotHash(ws),
    confirmedByUser: true,
    confirmedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    kind: 'task_packet',
    writeDomain: 'src',
    allowedPaths: ['src/allowed'],
    permissionMode: 'acceptEdits',
    allowShell: false,
    objective: `Add a verified helper under ${ws}/src/allowed`,
    acceptanceCriteria: ['Helper exists under src/allowed'],
  };

  return {
    runtime,
    ws,
    dataDir,
    hubDir: path.join(dataDir, 'hub'),
    daemonState,
  };
}

async function queueAndClaim(fixture: Awaited<ReturnType<typeof createBossFixture>>) {
  const { runtime } = fixture;
  const polled = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/advisor/poll-once', {
    sessionId: 'sess-boss',
  });
  expect(polled.status).toBe(200);
  expect(polled.json).toMatchObject({ handled: true, status: 'DEFERRED', code: 'QUEUED_FOR_MANAGER' });
  const claimed = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/advisor/manager/claim', {
    directiveId: 'dir-gate-001',
    sessionId: 'sess-boss',
  });
  expect(claimed.status).toBe(200);
  expect(claimed.json.item.status).toBe('claimed');
}

describe('C1: BOSS mandatory manager directive hard gate', () => {
  it('blocks /_hub/offload and /_hub/delegate with 409 BOSS_DIRECTIVE_REQUIRED when no directive is claimed', async () => {
    const fixture = await createBossFixture();
    const { runtime, ws } = fixture;
    const offloadSpy = vi.spyOn(runtime.tasks, 'runOffload').mockResolvedValue(makeFakeTaskResult('offload'));
    const delegateSpy = vi.spyOn(runtime.tasks, 'runDelegate').mockResolvedValue(makeFakeTaskResult('delegate'));

    expect(runtime.advisorCoordinator.hasClaimedManagerDirective('sess-boss')).toBe(false);
    expect(runtime.advisorCoordinator.hasClaimedManagerDirective()).toBe(false);

    const offload = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/offload', {
      sessionId: 'sess-boss',
      packet: makePacket(ws, 'offload_fast_task', 'pkt-offload-1'),
    });
    expect(offload.status).toBe(409);
    expect(offload.json).toMatchObject({
      ok: false,
      error: 'BOSS_DIRECTIVE_REQUIRED',
      code: 'BOSS_DIRECTIVE_REQUIRED',
    });
    expect(offload.json.hint).toContain('boss_manager_claim');

    const delegate = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', {
      sessionId: 'sess-boss',
      packet: makePacket(ws, 'delegate_heavy_subagent', 'pkt-delegate-1'),
    });
    expect(delegate.status).toBe(409);
    expect(delegate.json).toMatchObject({
      ok: false,
      error: 'BOSS_DIRECTIVE_REQUIRED',
      code: 'BOSS_DIRECTIVE_REQUIRED',
    });

    const legacyPrompt = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', {
      sessionId: 'sess-boss',
      prompt: 'implement directly',
    });
    expect(legacyPrompt.status).toBe(409);
    expect(legacyPrompt.json.code).toBe('BOSS_DIRECTIVE_REQUIRED');

    expect(offloadSpy).not.toHaveBeenCalled();
    expect(delegateSpy).not.toHaveBeenCalled();
  });

  it('allows dispatch after a RELEASED directive is queued and claimed, and re-blocks after report completes it', async () => {
    const fixture = await createBossFixture();
    const { runtime, ws } = fixture;
    const offloadSpy = vi.spyOn(runtime.tasks, 'runOffload').mockResolvedValue(makeFakeTaskResult('offload'));
    const delegateSpy = vi.spyOn(runtime.tasks, 'runDelegate').mockResolvedValue(makeFakeTaskResult('delegate'));

    const polled = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/advisor/poll-once', {
      sessionId: 'sess-boss',
    });
    expect(polled.status).toBe(200);
    expect(polled.json).toMatchObject({ handled: true, status: 'DEFERRED', code: 'QUEUED_FOR_MANAGER' });

    const inbox = await hubFetch(
      runtime.port,
      runtime.token,
      'GET',
      '/_hub/advisor/manager/inbox?sessionId=sess-boss',
    );
    expect(inbox.status).toBe(200);
    expect(inbox.json.items.map((item: any) => item.itemId)).toContain('dir-gate-001');
    expect(JSON.stringify(inbox.json)).toContain('BOSS_DIRECTIVE_REQUIRED');

    // Pending (not yet claimed) must still be blocked.
    const beforeClaim = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/offload', {
      sessionId: 'sess-boss',
      packet: makePacket(ws, 'offload_fast_task', 'pkt-offload-pending'),
    });
    expect(beforeClaim.status).toBe(409);
    expect(beforeClaim.json.code).toBe('BOSS_DIRECTIVE_REQUIRED');
    expect(offloadSpy).not.toHaveBeenCalled();

    const claimed = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/advisor/manager/claim', {
      directiveId: 'dir-gate-001',
      sessionId: 'sess-boss',
    });
    expect(claimed.status).toBe(200);
    expect(claimed.json.item.status).toBe('claimed');
    expect(runtime.advisorCoordinator.hasClaimedManagerDirective('sess-boss')).toBe(true);
    expect(runtime.advisorCoordinator.hasClaimedManagerDirective('sess-other')).toBe(false);

    const offload = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/offload', {
      sessionId: 'sess-boss',
      packet: makePacket(ws, 'offload_fast_task', 'pkt-offload-ok'),
    });
    expect(offload.status).toBe(200);
    expect(offload.json.code).not.toBe('BOSS_DIRECTIVE_REQUIRED');
    expect(offloadSpy).toHaveBeenCalledTimes(1);

    const delegate = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', {
      sessionId: 'sess-boss',
      packet: makePacket(ws, 'delegate_heavy_subagent', 'pkt-delegate-ok'),
    });
    expect(delegate.status).toBe(200);
    expect(delegate.json.code).not.toBe('BOSS_DIRECTIVE_REQUIRED');
    expect(delegateSpy).toHaveBeenCalledTimes(1);

    const reported = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/advisor/manager/report', {
      directiveId: 'dir-gate-001',
      sessionId: 'sess-boss',
      status: 'COMPLETED',
      summary: 'Verified helper added',
      modifiedPaths: ['src/allowed/file.ts'],
    });
    expect(reported.status).toBe(200);
    expect(reported.json.item.status).toBe('completed');

    expect(runtime.advisorCoordinator.hasClaimedManagerDirective('sess-boss')).toBe(false);
    const afterReport = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/offload', {
      sessionId: 'sess-boss',
      packet: makePacket(ws, 'offload_fast_task', 'pkt-offload-after'),
    });
    expect(afterReport.status).toBe(409);
    expect(afterReport.json.code).toBe('BOSS_DIRECTIVE_REQUIRED');
    expect(offloadSpy).toHaveBeenCalledTimes(1);
  });

  it('blocks /_hub/orchestrator/runs in BOSS mode until a manager directive is claimed', async () => {
    const fixture = await createBossFixture();
    const { runtime, hubDir } = fixture;
    const createRun = vi.fn(async () => ({ ok: true, runId: 'run-boss' }));
    const ctx = {
      store: runtime.store,
      hubDir,
      token: runtime.token,
      orchestrator: { createRun } as any,
      advisorCoordinator: runtime.advisorCoordinator,
    };

    const blockedBySession = await callHubDirect(ctx, 'POST', '/_hub/orchestrator/runs', {
      sessionId: 'sess-boss',
      goal: 'blocked',
      tasks: [makeTask('t1')],
    });
    expect(blockedBySession.status).toBe(409);
    expect(blockedBySession.json).toMatchObject({
      ok: false,
      error: 'BOSS_DIRECTIVE_REQUIRED',
      code: 'BOSS_DIRECTIVE_REQUIRED',
    });
    expect(createRun).not.toHaveBeenCalled();

    const blockedGlobal = await callHubDirect(ctx, 'POST', '/_hub/orchestrator/runs', {
      goal: 'blocked',
      tasks: [makeTask('t1')],
    });
    expect(blockedGlobal.status).toBe(409);
    expect(blockedGlobal.json.code).toBe('BOSS_DIRECTIVE_REQUIRED');
    expect(createRun).not.toHaveBeenCalled();

    await queueAndClaim(fixture);

    const created = await callHubDirect(ctx, 'POST', '/_hub/orchestrator/runs', {
      sessionId: 'sess-boss',
      goal: 'allowed',
      tasks: [makeTask('t1')],
    });
    expect(created.status).toBe(200);
    expect(created.json).toEqual({ ok: true, runId: 'run-boss' });
    expect(createRun).toHaveBeenCalledTimes(1);
  });

  it('leaves non-BOSS dispatch and orchestrator runs unaffected', async () => {
    const dataDir = makeTmp('agy-nonboss-data-');
    const runtime = await createHubRuntime({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      cliReady: false,
      watch: false,
      env: makeNonSoloEnv(),
      loadCustomModels: () => [],
    });
    runtimes.push(runtime);
    const offloadSpy = vi.spyOn(runtime.tasks, 'runOffload').mockResolvedValue(makeFakeTaskResult('offload-plain'));

    const offload = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/offload', {
      prompt: 'do something plain',
    });
    expect(offload.status).toBe(200);
    expect(offload.json.ok).toBe(true);
    expect(offload.json.code).not.toBe('BOSS_DIRECTIVE_REQUIRED');
    expect(offloadSpy).toHaveBeenCalledTimes(1);

    const createRun = vi.fn(async () => ({ ok: true, runId: 'run-plain' }));
    const created = await callHubDirect(
      {
        store: runtime.store,
        hubDir: path.join(dataDir, 'hub'),
        token: runtime.token,
        orchestrator: { createRun } as any,
        advisorCoordinator: runtime.advisorCoordinator,
      },
      'POST',
      '/_hub/orchestrator/runs',
      { goal: 'plain', tasks: [makeTask('t1')] },
    );
    expect(created.status).toBe(200);
    expect(createRun).toHaveBeenCalledTimes(1);
  });
});

describe('C2: persisted Gemini-lead state', () => {
  it('persists lead scopes atomically, restores them while still boss, prunes non-boss sessions, and stores no secrets', async () => {
    const dataDir = makeTmp('agy-lead-persist-data-');
    const hubDir = path.join(dataDir, 'hub');
    const ws = makeTmp('agy-lead-persist-ws-');
    const store = new HubStateStore({ dataDir });
    const coord = new AdvisorCoordinator({
      store,
      hubDir,
      instance: 'inst-persist',
      env: makeNonSoloEnv(),
    });

    await coord.leadEnter({ sessionId: 'sess-p1', workspacePath: ws });
    coord.leadRegisterFork({ parentSessionId: 'sess-p1', forkSessionId: 'sess-p2', workspacePath: ws });
    const stateFile = path.join(hubDir, 'advisor-lead-state.json');
    expect(fs.existsSync(stateFile)).toBe(true);
    const raw = fs.readFileSync(stateFile, 'utf8');
    expect(raw).not.toMatch(/token|secret|bearer/i);
    const persisted = JSON.parse(raw);
    expect(persisted).toMatchObject({ version: 1 });
    expect(persisted.previousGlobalArchitectureMode).toBe('auto');
    expect(persisted.scopes).toHaveLength(1);
    expect(persisted.scopes[0].primarySessionId).toBe('sess-p1');
    expect(persisted.scopes[0].sessionIds.sort()).toEqual(['sess-p1', 'sess-p2']);
    expect(Array.isArray(persisted.scopes[0].previousBySession)).toBe(true);

    // Restart restores the scope while sessions remain effectively boss; bridge enabled without polling.
    const restored = new AdvisorCoordinator({
      store,
      hubDir,
      instance: 'inst-persist-restarted',
      env: makeNonSoloEnv(),
    });
    expect(restored.getSnapshotSummary().leadActive).toBe(true);
    expect(restored.getSnapshotSummary().enabled).toBe(true);
    expect(restored.getSnapshotSummary().workspaceId).toBe(computeWorkspaceId(ws));
    expect(restored.getSnapshotSummary().leadScopes).toHaveLength(1);
    expect(restored.getSnapshotSummary().leadScopes[0].primarySessionId).toBe('sess-p1');
    expect(restored.getSnapshotSummary().leadScopes[0].allowedSessionIds.sort()).toEqual(['sess-p1', 'sess-p2']);

    // Fork switched away from boss is pruned; primary still restored.
    store.setSessionArchitectureOverride('sess-p2', { mode: 'demiurge' });
    const prunedFork = new AdvisorCoordinator({
      store,
      hubDir,
      instance: 'inst-persist-pruned-fork',
      env: makeNonSoloEnv(),
    });
    expect(prunedFork.getSnapshotSummary().leadActive).toBe(true);
    expect(prunedFork.getSnapshotSummary().leadScopes[0].allowedSessionIds).toEqual(['sess-p1']);
    const prunedRaw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    expect(prunedRaw.scopes[0].sessionIds).toEqual(['sess-p1']);

    // Primary switched away from boss => scope not restored and state file removed.
    store.setSessionArchitectureOverride('sess-p1', { mode: 'orchestrator' });
    const prunedAll = new AdvisorCoordinator({
      store,
      hubDir,
      instance: 'inst-persist-pruned-all',
      env: makeNonSoloEnv(),
    });
    expect(prunedAll.getSnapshotSummary().leadActive).toBe(false);
    expect(prunedAll.getSnapshotSummary().leadScopes).toEqual([]);
    expect(fs.existsSync(stateFile)).toBe(false);
  });

  it('ignores corrupt or missing persisted state safely', () => {
    const dataDir = makeTmp('agy-lead-corrupt-data-');
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    fs.writeFileSync(path.join(hubDir, 'advisor-lead-state.json'), '{not valid json', 'utf8');
    const store = new HubStateStore({ dataDir });
    const coord = new AdvisorCoordinator({
      store,
      hubDir,
      instance: 'inst-corrupt',
      env: makeNonSoloEnv(),
    });
    expect(coord.getSnapshotSummary().leadActive).toBe(false);
    expect(coord.getSnapshotSummary().initialized).toBe(false);
  });
});
